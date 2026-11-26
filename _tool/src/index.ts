#!/usr/bin/env bun
/**
 * CLI 入口：sync / list / verify
 */

import { existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, printHelp, type Config } from "./config.ts";
import {
  checkoutBranch,
  cloneRepo,
  detectDefaultBranch,
  fetchRepo,
  getHead,
  inspectRepo,
  pinHead,
  syncLfs,
  syncSubmodules,
  toCodeRecord,
} from "./git.ts";
import { GitHub, NotFoundError, parseDigest, sha256File, type GhRepo } from "./github.ts";
import { initLog, log } from "./log.ts";
import {
  applyRepoInfo,
  defaultMeta,
  findProjectDirs,
  metaPath,
  parseReposFile,
  readMeta,
  targetsFromScan,
  writeMetaAsync,
} from "./meta.ts";
import { projectFolderName, sanitizeSegment } from "./paths.ts";
import { syncReleases } from "./release.ts";
import type { ProjectMeta, SyncError, Target } from "./types.ts";
import { syncWiki } from "./wiki.ts";

interface SyncResult {
  owner: string;
  repo: string;
  status: "ok" | "partial" | "error" | "gone";
  messages: string[];
  releases: number;
  codeBytes: number;
  releaseBytes: number;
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

function parseOnlyArg(s: string): { owner: string; repo: string } | null {
  const cleaned = s
    .trim()
    .replace(/^https?:\/\/(?:www\.)?github\.com\//i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/, "");
  const parts = cleaned.split("/").filter(Boolean);
  if (parts.length !== 2) return null;
  return { owner: parts[0], repo: parts[1] };
}

function loadTargets(cfg: Config): Target[] {
  const map = new Map<string, Target>();
  const put = (t: Target): void => {
    const key = `${t.owner}/${t.repo}`.toLowerCase();
    const existing = map.get(key);
    if (existing) {
      existing.fromReposFile ||= t.fromReposFile;
      existing.fromScan ||= t.fromScan;
    } else {
      map.set(key, { ...t });
    }
  };

  for (const t of targetsFromScan(cfg.rootDir)) put(t);
  for (const t of parseReposFile(cfg.reposFile)) put(t);
  for (const raw of cfg.only) {
    const parsed = parseOnlyArg(raw);
    if (parsed) put({ owner: parsed.owner, repo: parsed.repo, fromReposFile: false, fromScan: false });
    else log.warn(`--only 参数无法解析为 owner/repo：${raw}`);
  }

  let list = [...map.values()];
  if (cfg.only.length > 0) {
    const only = new Set<string>();
    for (const raw of cfg.only) {
      const parsed = parseOnlyArg(raw);
      if (parsed) only.add(`${parsed.owner}/${parsed.repo}`.toLowerCase());
    }
    list = list.filter((t) => only.has(`${t.owner}/${t.repo}`.toLowerCase()));
  }
  return list.sort((a, b) => `${a.owner}/${a.repo}`.localeCompare(`${b.owner}/${b.repo}`));
}

function computeBytes(meta: ProjectMeta): { code: number; release: number } {
  const code = (meta.code.sizePackKb ?? 0) * 1024;
  const release = meta.release.items.reduce(
    (sum, item) => sum + item.assets.reduce((s, a) => s + (a.localSize ?? 0), 0),
    0,
  );
  return { code, release };
}

function formatBytes(n: number): string {
  if (!n) return "0";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

async function syncOne(cfg: Config, gh: GitHub, target: Target): Promise<SyncResult> {
  const now = () => new Date().toISOString();
  const result: SyncResult = {
    owner: target.owner,
    repo: target.repo,
    status: "ok",
    messages: [],
    releases: 0,
    codeBytes: 0,
    releaseBytes: 0,
  };

  let projectDir = join(cfg.rootDir, projectFolderName(target.owner, target.repo));
  let meta: ProjectMeta | null = existsSync(metaPath(projectDir)) ? readMeta(projectDir) : null;

  if (!meta && existsSync(projectDir) && readdirSync(projectDir).length > 0 && !cfg.force) {
    throw new Error(`目录已存在但缺少 meta.json：${projectDir}（确认接管请加 --force）`);
  }

  let repoInfo: GhRepo | null = null;
  let apiError: Error | null = null;
  try {
    repoInfo = await gh.getRepo(target.owner, target.repo);
  } catch (err) {
    apiError = err instanceof Error ? err : new Error(String(err));
  }

  // 用 API 返回的规范大小写修正目录名
  if (repoInfo) {
    const canonical = join(cfg.rootDir, projectFolderName(repoInfo.owner.login, repoInfo.name));
    if (canonical !== projectDir) {
      if (existsSync(metaPath(canonical))) {
        projectDir = canonical;
        meta = readMeta(projectDir);
      } else if (!meta) {
        projectDir = canonical;
      } else {
        log.warn(`目录名与远程大小写不一致，保留现有目录：${projectDir}`);
      }
    }
  }

  const notFound = apiError instanceof NotFoundError;
  if (!repoInfo) {
    if (meta) {
      if (notFound) {
        meta.flags.gone = true;
        meta.errors = [{ at: now(), stage: "api", message: "仓库不存在或无权访问（可能已删除/转私有）" }];
        await writeMetaAsync(projectDir, meta);
        log.warn("仓库已不可访问，保留现有备份，不再更新");
        return { ...result, status: "gone", messages: ["仓库已不可访问（404）"] };
      }
      log.warn(`API 获取失败，使用本地 meta 继续更新：${apiError?.message}`);
    } else {
      throw new Error(`无法获取仓库信息：${apiError?.message}`);
    }
  }

  if (cfg.dryRun) {
    log.info(`[dry-run] 将同步 ${target.owner}/${target.repo} → ${projectDir}`);
    return { ...result, status: "ok", messages: [] };
  }

  if (!meta) meta = defaultMeta(target.owner, target.repo, repoInfo ?? undefined);
  if (repoInfo) applyRepoInfo(meta, repoInfo);
  mkdirSync(projectDir, { recursive: true });

  const errors: SyncError[] = [];
  if (apiError && !notFound) errors.push({ at: now(), stage: "api", message: apiError.message });

  // ---------- code ----------
  if (cfg.includeCode) {
    const codeDir = join(projectDir, "code");
    try {
      const hasGit = existsSync(join(codeDir, ".git"));
      const oldHead = hasGit ? await getHead(codeDir) : null;

      if (!hasGit) {
        log.info("克隆代码仓库（含全部历史与分支）…");
        await cloneRepo(codeDir, meta.url.git, { projectDir, token: cfg.token });
      } else {
        log.info("更新代码仓库…");
        await fetchRepo(codeDir, { token: cfg.token, withPrs: cfg.withPrs });
      }

      const branch =
        repoInfo?.default_branch ?? meta.code.defaultBranch ?? (await detectDefaultBranch(codeDir));
      let checkoutOk = true;
      if (branch) {
        const co = await checkoutBranch(codeDir, branch, cfg.token);
        if (!co.ok) {
          checkoutOk = false;
          errors.push({
            at: now(),
            stage: "code",
            message:
              co.error ?? `工作区有 ${co.missing} 个文件未能检出（受 Windows 文件名限制），对象库与 index 完整`,
          });
          log.warn(`工作区未完整检出：${co.error ?? `${co.missing} 个文件受 Windows 文件名限制`}`);
        }
      } else {
        log.warn("无法确定默认分支，跳过工作区对齐");
      }

      log.info("更新 submodule…");
      const sub = await syncSubmodules(codeDir, cfg.token);
      const lfs = cfg.includeLfs
        ? await syncLfs(codeDir)
        : { used: false, status: "skipped" as const };

      const info = await inspectRepo(codeDir);
      if (oldHead && info.head && oldHead !== info.head) {
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        await pinHead(codeDir, oldHead, stamp);
        meta.headHistory = [
          ...(meta.headHistory ?? []),
          { at: now(), sha: oldHead },
        ].slice(-50);
      }

      meta.code = toCodeRecord(info, lfs, checkoutOk ? "ok" : "partial");
      meta.submodules = sub;

      if (sub.status === "partial" || sub.status === "error") {
        errors.push({
          at: now(),
          stage: "submodule",
          message: sub.failed.length > 0 ? `未完成：${sub.failed.join(", ")}` : "submodule 更新不完整",
        });
      }
      if (lfs.status === "error" || lfs.status === "partial") {
        errors.push({ at: now(), stage: "lfs", message: lfs.error ?? "LFS 同步不完整" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      errors.push({ at: now(), stage: "code", message: msg });
      meta.code = { ...meta.code, status: "error", lastSyncAt: now(), error: msg };
      log.error(`代码同步失败：${msg}`);
    }
  }

  // ---------- wiki ----------
  if (cfg.includeWiki) {
    const wikiUrl = meta.url.wiki ?? `${meta.url.git.replace(/\.git$/, "")}.wiki.git`;
    meta.url.wiki = wikiUrl;
    meta.wiki = await syncWiki({ projectDir, wikiUrl, token: cfg.token, dryRun: cfg.dryRun });
    if (meta.wiki.status === "error") {
      errors.push({ at: now(), stage: "wiki", message: meta.wiki.error ?? "wiki 同步失败" });
    } else if (meta.wiki.status === "partial") {
      errors.push({ at: now(), stage: "wiki", message: meta.wiki.error ?? "wiki 工作区不完整" });
    } else if (meta.wiki.status === "absent") {
      log.info("该仓库没有 wiki");
    } else if (meta.wiki.status === "ok") {
      log.info("wiki 已同步");
    }
  }

  // ---------- release ----------
  if (cfg.includeRelease) {
    log.info("同步 release…");
    meta.release = await syncReleases({
      projectDir,
      owner: meta.id.owner,
      repo: meta.id.repo,
      gh,
      token: cfg.token,
      isPrivate: meta.flags.private,
      retries: cfg.retries,
      assetConcurrency: cfg.assetConcurrency,
      hash: cfg.hashAssets,
      includeDrafts: cfg.includeDrafts,
      dryRun: cfg.dryRun,
      prev: meta.release,
    });
    result.releases = meta.release.count;
    if (meta.release.status !== "ok") {
      errors.push({ at: now(), stage: "release", message: meta.release.error ?? "release 同步不完整" });
    }
  }

  meta.errors = errors;
  meta.timestamps.lastSyncAt = now();
  await writeMetaAsync(projectDir, meta);

  const bytes = computeBytes(meta);
  result.codeBytes = bytes.code;
  result.releaseBytes = bytes.release;
  result.status =
    errors.length === 0
      ? "ok"
      : meta.code.status === "error" || meta.release.status === "error"
        ? "error"
        : "partial";
  result.messages = errors.map((e) => `${e.stage}: ${e.message}`);
  return result;
}

async function cmdSync(cfg: Config, onlyNew = false): Promise<void> {
  let targets = loadTargets(cfg);
  if (onlyNew) {
    // “已备份” = 根目录下存在 meta.json（findProjectDirs 只收录这类目录）
    const backed = new Set(
      targetsFromScan(cfg.rootDir).map((t) => `${t.owner}/${t.repo}`.toLowerCase()),
    );
    const total = targets.length;
    targets = targets.filter((t) => !backed.has(`${t.owner}/${t.repo}`.toLowerCase()));
    if (total > 0) log.info(`候选 ${total} 个，已备份跳过 ${total - targets.length} 个，本次处理 ${targets.length} 个新项目`);
  }
  if (!cfg.token) {
    log.warn("未检测到 GitHub token（GH_TOKEN / GITHUB_TOKEN / GH_TOKEN.txt），匿名 API 仅 60 次/小时，release 较多时可能被限流");
  }
  if (targets.length === 0) {
    if (onlyNew) {
      log.ok("repos.txt 中的项目都已备份，没有新项目需要处理。");
      return;
    }
    log.warn(`没有可同步的目标。请在 ${cfg.reposFile} 中按每行 owner/repo 填写，或用 --only 指定。`);
    return;
  }

  log.section(`开始同步 ${targets.length} 个项目 → ${cfg.rootDir}`);
  const gh = new GitHub({ token: cfg.token, retries: cfg.retries });
  const results: SyncResult[] = [];

  await runPool(targets, cfg.concurrency, async (target) => {
    log.section(`${target.owner}/${target.repo}`);
    try {
      const r = await syncOne(cfg, gh, target);
      results.push(r);
      if (r.status === "ok") log.ok(`${target.owner}/${target.repo} 同步完成`);
      else if (r.status === "gone") log.warn(`${target.owner}/${target.repo} 已不可访问`);
      else log.warn(`${target.owner}/${target.repo} 完成但有 ${r.messages.length} 个问题`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.error(`${target.owner}/${target.repo} 同步失败：${msg}`);
      results.push({
        owner: target.owner,
        repo: target.repo,
        status: "error",
        messages: [msg],
        releases: 0,
        codeBytes: 0,
        releaseBytes: 0,
      });
    }
  });

  const count = (s: SyncResult["status"]): number => results.filter((r) => r.status === s).length;
  const codeBytes = results.reduce((s, r) => s + r.codeBytes, 0);
  const releaseBytes = results.reduce((s, r) => s + r.releaseBytes, 0);
  const releaseCount = results.reduce((s, r) => s + r.releases, 0);

  log.section("汇总");
  log.info(`项目：${results.length} 个（ok ${count("ok")} / partial ${count("partial")} / error ${count("error")} / gone ${count("gone")}）`);
  log.info(`release：${releaseCount} 个，代码 ${formatBytes(codeBytes)}，资产 ${formatBytes(releaseBytes)}`);
  for (const r of results.filter((x) => x.messages.length > 0)) {
    log.warn(`${r.owner}/${r.repo}: ${r.messages.join("；")}`);
  }

  if (count("error") > 0) process.exitCode = 1;
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "").replace("Z", "");
}

async function cmdList(cfg: Config): Promise<void> {
  const dirs = findProjectDirs(cfg.rootDir);
  if (dirs.length === 0) {
    log.info("还没有任何已备份项目。");
    return;
  }
  const rows: string[][] = [];
  let totalCode = 0;
  let totalRelease = 0;

  for (const dir of dirs) {
    let meta: ProjectMeta;
    try {
      meta = readMeta(dir)!;
    } catch (err) {
      rows.push([dir, "meta 损坏", String(err), "", "", ""]);
      continue;
    }
    if (cfg.only.length > 0) {
      const key = `${meta.id.owner}/${meta.id.repo}`.toLowerCase();
      const only = new Set(
        cfg.only.map((s) => parseOnlyArg(s)).filter(Boolean).map((p) => `${p!.owner}/${p!.repo}`.toLowerCase()),
      );
      if (!only.has(key)) continue;
    }
    const bytes = computeBytes(meta);
    totalCode += bytes.code;
    totalRelease += bytes.release;
    rows.push([
      `${meta.id.owner}/${meta.id.repo}`,
      meta.code.status === "ok" ? (meta.code.head ?? "-").slice(0, 8) : meta.code.status,
      meta.wiki.status,
      String(meta.release.count),
      formatBytes(bytes.code + bytes.release),
      formatTime(meta.timestamps.lastSyncAt),
    ]);
  }

  const headers = ["项目", "code", "wiki", "release", "大小", "最后同步"];
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  for (const row of rows) console.log(line(row));
  console.log(`\n合计：代码 ${formatBytes(totalCode)}，release 资产 ${formatBytes(totalRelease)}`);
}

async function cmdVerify(cfg: Config): Promise<void> {
  const dirs = findProjectDirs(cfg.rootDir);
  const issues: string[] = [];
  const checked: string[] = [];
  let hashed = 0;

  for (const dir of dirs) {
    let meta: ProjectMeta;
    try {
      meta = readMeta(dir)!;
    } catch (err) {
      issues.push(`${dir}: meta.json 无法读取：${String(err)}`);
      continue;
    }
    const name = `${meta.id.owner}/${meta.id.repo}`;
    checked.push(name);

    if (cfg.includeCode) {
      const codeDir = join(dir, "code");
      if (!existsSync(join(codeDir, ".git"))) {
        if (meta.code.status === "ok") issues.push(`${name}: code 目录缺失或不是 git 仓库`);
      } else if (meta.code.status === "ok" && meta.code.head) {
        const head = await getHead(codeDir);
        if (!head) issues.push(`${name}: code 没有 HEAD`);
        else if (head !== meta.code.head) {
          issues.push(`${name}: code HEAD 与 meta 不一致（${head.slice(0, 8)} vs ${meta.code.head.slice(0, 8)}）`);
        }
      }
    }

    if (cfg.includeRelease) {
      for (const item of meta.release.items) {
        for (const asset of item.assets) {
          const file = join(dir, "release", item.folder, sanitizeSegment(asset.name));
          if (!existsSync(file)) {
            issues.push(`${name}: 缺少 release 文件 ${item.tag}/${asset.name}`);
            continue;
          }
          const size = statSync(file).size;
          if (size !== asset.size) {
            issues.push(`${name}: 大小不符 ${item.tag}/${asset.name}（${size} != ${asset.size}）`);
            continue;
          }
          if (cfg.hashAssets) {
            const baseline = parseDigest(asset.digest) ?? asset.sha256 ?? null;
            if (baseline) {
              hashed++;
              const actual = await sha256File(file);
              if (actual !== baseline) issues.push(`${name}: sha256 不符 ${item.tag}/${asset.name}`);
            }
          }
        }
      }
    }
  }

  log.section(`校验完成：${checked.length} 个项目`);
  if (cfg.hashAssets) log.info(`哈希校验：${hashed} 个资产`);
  if (issues.length === 0) {
    log.ok("未发现问题");
  } else {
    for (const issue of issues) log.warn(issue);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printHelp();
    return;
  }
  const cfg = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  initLog(join(cfg.logDir, `${cfg.command}-${stamp}.log`));
  log.info(`日志：${join(cfg.logDir, `${cfg.command}-${stamp}.log`)}`);
  log.info(`token：${cfg.token ? "已加载" : "未加载"}；根目录：${cfg.rootDir}`);

  switch (cfg.command) {
    case "list":
      await cmdList(cfg);
      break;
    case "verify":
      await cmdVerify(cfg);
      break;
    case "sync":
      await cmdSync(cfg);
      break;
    case "new":
      await cmdSync(cfg, true);
      break;
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
