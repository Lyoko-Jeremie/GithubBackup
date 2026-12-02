/**
 * release 同步：列出全部 release，按 tag 建文件夹，流式下载资产。
 *
 * 语义：
 * - 已存在且大小一致的文件跳过；
 * - 作者删除的 release，本地文件夹保留（remote=false）；
 * - 失败只影响单个资产/单个 release，不中断整体。
 */

import { existsSync, mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { downloadFile, formatBytes, parseDigest, sha256File, type GhRelease, type GitHub } from "./github.ts";
import { log } from "./log.ts";
import { sanitizeSegment } from "./paths.ts";
import type { AssetRecord, ReleaseRecord, ReleaseStageRecord } from "./types.ts";

export interface ReleaseSyncOptions {
  projectDir: string;
  owner: string;
  repo: string;
  gh: GitHub;
  token: string | null;
  isPrivate: boolean;
  retries: number;
  assetConcurrency: number;
  includeDrafts: boolean;
  dryRun: boolean;
  prev?: ReleaseStageRecord;
}

interface DownloadTask {
  /** 远程名：普通附件为原始文件名，源码归档为本地固定名 */
  name: string;
  /** 远程大小；0 表示未知（源码归档没有预知大小） */
  size: number;
  digest?: string | null;
  /** 该请求需要的 Accept 头；源码归档端点要求 application/json */
  accept?: string;
  record: AssetRecord;
  releaseTag: string;
  url: string;
  dest: string;
}

async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

/**
 * GitHub release 的 zipball_url / tarball_url 用的是**裸 tag 名**，
 * 形如 https://api.github.com/repos/o/r/zipball/v1.0.0。
 * 若仓库同时存在同名分支，GitHub 无法判定要 branch 还是 tag，直接返回
 * HTTP 300 Multiple Choices，源码归档必然下载失败（fetch 不会跟随 300）。
 * 这里把 ref 段显式换成 refs/tags/<tag> 消歧（实测返回 303，可正常跟随）。
 */
function archiveUrlWithTagRef(url: string | undefined, tag: string): string | undefined {
  if (!url) return undefined;
  if (url.includes("/refs/tags/")) return url;
  const m = /^(.+?\/(?:zipball|tarball))\//i.exec(url);
  if (!m) return url;
  return `${m[1]}/refs/tags/${encodeURIComponent(tag)}`;
}

/** 给 tag 分配一个本地唯一的文件夹名 */
function allocateFolder(tag: string, used: Map<string, string>): string {
  const base = sanitizeSegment(tag) || "_";
  let candidate = base === "_notes" ? "_notes_tag" : base;
  if (!used.has(candidate) || used.get(candidate) === tag) {
    used.set(candidate, tag);
    return candidate;
  }
  for (let i = 2; i < 1000; i++) {
    const next = `${candidate}-${i}`;
    if (!used.has(next) || used.get(next) === tag) {
      used.set(next, tag);
      return next;
    }
  }
  throw new Error(`无法为 tag 分配文件夹名：${tag}`);
}

function prevAsset(prev: ReleaseStageRecord | undefined, tag: string, assetName: string): AssetRecord | undefined {
  const item = prev?.items.find((i) => i.tag === tag);
  return item?.assets.find((a) => a.name === assetName);
}

export async function syncReleases(opts: ReleaseSyncOptions): Promise<ReleaseStageRecord> {
  const now = new Date().toISOString();
  const releaseDir = join(opts.projectDir, "release");
  const notesDir = join(releaseDir, "_notes");
  mkdirSync(releaseDir, { recursive: true });
  mkdirSync(notesDir, { recursive: true });

  let remote: GhRelease[];
  try {
    remote = await opts.gh.listReleases(opts.owner, opts.repo);
  } catch (err) {
    return {
      status: "error",
      lastSyncAt: now,
      count: opts.prev?.count ?? 0,
      items: opts.prev?.items ?? [],
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const usable = remote.filter((r) => opts.includeDrafts || !r.draft);
  log.info(`远程 release 数量：${usable.length}（含 draft 过滤前 ${remote.length}）`);

  const usedFolders = new Map<string, string>();
  const records: ReleaseRecord[] = [];
  const downloads: DownloadTask[] = [];

  for (const rel of usable) {
    const folder = allocateFolder(rel.tag_name, usedFolders);
    const itemDir = join(releaseDir, folder);
    mkdirSync(itemDir, { recursive: true });

    const noteFile = `_notes/${folder}.md`;
    const noteAbs = join(releaseDir, noteFile);
    if (rel.body && rel.body.trim()) {
      mkdirSync(join(releaseDir, "_notes"), { recursive: true });
      await Bun.write(noteAbs, rel.body);
    }

    const assets: AssetRecord[] = [];
    for (const asset of rel.assets ?? []) {
      const localName = sanitizeSegment(asset.name);
      const dest = join(itemDir, localName);
      const old = prevAsset(opts.prev, rel.tag_name, asset.name);

      if (existsSync(dest) && statSync(dest).size === asset.size) {
        // 首次补齐基准哈希；之后复用，避免每次同步都重算大文件
        const localSha = old?.sha256 ?? (await sha256File(dest));
        const remoteDigest = parseDigest(asset.digest ?? null);
        if (remoteDigest && localSha && remoteDigest !== localSha.toLowerCase()) {
          // 大小没变但远程内容换了（作者重传同名同大小资产），必须重下
          log.warn(`  ${rel.tag_name}/${asset.name} 远程 digest 变化（大小相同），重新下载`);
        } else {
          assets.push({
            name: asset.name,
            size: asset.size,
            state: "ok",
            kind: "asset",
            etag: asset.digest ? null : (old?.etag ?? null),
            digest: asset.digest ?? old?.digest ?? null,
            sha256: localSha,
            localSize: asset.size,
            downloadedAt: old?.downloadedAt ?? now,
          });
          continue;
        }
      }

      const record: AssetRecord = {
        name: asset.name,
        size: asset.size,
        state: "partial",
        kind: "asset",
        digest: asset.digest ?? null,
        etag: old?.etag ?? null,
      };
      assets.push(record);

      // 公开仓库优先用 browser_download_url，不消耗 API 限额；私有仓库走 API
      const url = opts.isPrivate ? asset.url : asset.browser_download_url;
      downloads.push({
        name: asset.name,
        size: asset.size,
        digest: asset.digest,
        record,
        releaseTag: rel.tag_name,
        url,
        dest,
      });
    }

    // GitHub 网页上的 “Source code (zip) / (tar.gz)”：API 的 zipball/tarball
    // 注意：release 返回的地址是裸 tag 名，tag 与分支同名时 GitHub 返回 300，必须显式 refs/tags
    const sourceArchives: Array<{
      name: string;
      url: string | undefined;
      kind: "source-zip" | "source-tar";
    }> = [
      {
        name: "source-code.zip",
        url: archiveUrlWithTagRef(rel.zipball_url, rel.tag_name),
        kind: "source-zip",
      },
      {
        name: "source-code.tar.gz",
        url: archiveUrlWithTagRef(rel.tarball_url, rel.tag_name),
        kind: "source-tar",
      },
    ];
    for (const arc of sourceArchives) {
      if (!arc.url) continue;
      const dest = join(itemDir, arc.name);
      const old = prevAsset(opts.prev, rel.tag_name, arc.name);
      // dest 只在下载完整后由 .part 改名而来，存在即完整；tag 不变则内容不变，直接跳过
      if (existsSync(dest)) {
        const size = statSync(dest).size;
        assets.push({
          name: arc.name,
          size,
          state: "ok",
          kind: arc.kind,
          etag: null,
          digest: null,
          sha256: old?.sha256 ?? (await sha256File(dest)),
          localSize: size,
          downloadedAt: old?.downloadedAt ?? now,
        });
        continue;
      }
      const record: AssetRecord = {
        name: arc.name,
        size: 0,
        state: "partial",
        kind: arc.kind,
        etag: null,
        digest: null,
      };
      assets.push(record);
      downloads.push({
        name: arc.name,
        size: 0,
        digest: null,
        accept: "application/json",
        record,
        releaseTag: rel.tag_name,
        url: arc.url,
        dest,
      });
    }

    records.push({
      tag: rel.tag_name,
      folder,
      name: rel.name,
      publishedAt: rel.published_at,
      createdAt: rel.created_at,
      prerelease: rel.prerelease,
      draft: rel.draft,
      notesFile: rel.body && rel.body.trim() ? noteFile : null,
      assets,
      remote: true,
    });
  }

  // 合并「远程已删除」的历史 release：保留本地记录与文件
  if (opts.prev) {
    const remoteTags = new Set(usable.map((r) => r.tag_name));
    const gone = opts.prev.items.filter((old) => !remoteTags.has(old.tag));
    for (const old of gone) {
      records.push({ ...old, remote: false });
    }
    // 只有「上一轮还在远程、这一轮消失」才提示；此前已标记 remote=false 的不再每轮刷屏
    const firstGone = gone.filter((old) => old.remote !== false);
    for (const old of firstGone) log.info(`release ${old.tag} 已从远程消失，本地保留`);
    const repeated = gone.length - firstGone.length;
    if (repeated > 0) {
      log.debug(`另有 ${repeated} 个已删除 release 本地保留（此前已记录）`);
    }
  }

  if (opts.dryRun) {
    log.info(`[dry-run] 待下载 ${downloads.length} 个资产`);
    return { status: "ok", lastSyncAt: now, count: usable.length, items: records };
  }

  let failed = 0;
  let done = 0;

  await runPool(downloads, opts.assetConcurrency, async (task) => {
    const percent = { last: -25 };
    try {
      const result = await downloadFile(task.url, task.dest, task.size, {
        token: opts.token,
        retries: opts.retries,
        // 默认就记录 sha256：GitHub 的 digest 可即时校验，没有 digest 也留下本地基准
        hash: true,
        expectedSha256: parseDigest(task.digest ?? null),
        accept: task.accept,
        onProgress: (received, total) => {
          if (total <= 0) return;
          const pct = Math.floor((received / total) * 100);
          if (pct >= percent.last + 25) {
            percent.last = pct;
            log.info(`  ↓ ${task.releaseTag}/${task.name} ${pct}% (${formatBytes(received)}/${formatBytes(total)})`);
          }
        },
      });
      task.record.state = "ok";
      task.record.size = result.localSize;
      task.record.localSize = result.localSize;
      task.record.sha256 = result.sha256 ?? undefined;
      task.record.downloadedAt = new Date().toISOString();
      delete task.record.error;
      done++;
      log.ok(`  ${task.releaseTag}/${task.name} (${formatBytes(result.localSize)})`);
    } catch (err) {
      failed++;
      task.record.state = "error";
      task.record.error = err instanceof Error ? err.message : String(err);
      log.error(`  ${task.releaseTag}/${task.name} 下载失败：${task.record.error}`);
    }
  });

  const status = failed === 0 ? "ok" : done > 0 ? "partial" : "error";
  return {
    status,
    lastSyncAt: new Date().toISOString(),
    count: usable.length,
    items: records,
    error: failed > 0 ? `${failed}/${downloads.length} 个资产下载失败` : undefined,
  };
}
