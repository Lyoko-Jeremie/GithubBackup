/**
 * meta.json 的读写与扫描。
 * meta.json 是唯一真相：脚本靠它判断项目是否已备份、上次同步到哪。
 */

import {
  copyFileSync,
  existsSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { GhRepo } from "./github.ts";
import { hostFromGitUrl, parseSource, sourceKey } from "./source.ts";
import type { FreezeFingerprint, ProjectMeta, Target } from "./types.ts";

export const SCHEMA_VERSION = 1;
export const META_FILENAME = "meta.json";

export function metaPath(projectDir: string): string {
  return join(projectDir, META_FILENAME);
}

export function readMeta(projectDir: string): ProjectMeta | null {
  const file = metaPath(projectDir);
  if (!existsSync(file)) return null;
  try {
    const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    const data = JSON.parse(raw) as ProjectMeta;
    if (!data || typeof data !== "object" || !data.id?.owner || !data.id?.repo) {
      throw new Error("缺少 id.owner / id.repo");
    }
    return normalizeMeta(data);
  } catch (err) {
    throw new Error(`读取 ${file} 失败：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 补齐老版本/手工编辑缺失的字段，避免后续代码到处判空 */
function normalizeMeta(m: ProjectMeta): ProjectMeta {
  m.schemaVersion = m.schemaVersion ?? SCHEMA_VERSION;
  m.id.number = m.id.number ?? null;
  m.url = m.url ?? { html: "", git: "", wiki: null };
  // 老 meta 没有来源字段：按 GitHub 处理，host/path 从 git URL 推导
  const kind = m.id.kind === "git" ? "git" : "github";
  m.id.kind = kind;
  m.id.host = m.id.host ?? (kind === "github" ? "github.com" : hostFromGitUrl(m.url.git));
  m.id.path = m.id.path ?? `${m.id.owner}/${m.id.repo}`;
  m.flags = m.flags ?? { archived: false, fork: false, private: false, gone: false };
  m.about = m.about ?? { description: null, license: null, stars: null, topics: [], homepage: null };
  m.timestamps = m.timestamps ?? {
    repoPushedAt: null,
    repoUpdatedAt: null,
    metaFetchedAt: new Date().toISOString(),
    lastSyncAt: null,
  };
  m.code = m.code ?? { status: "none", lfs: { used: false, status: "none" } };
  m.code.lfs = m.code.lfs ?? { used: false, status: "none" };
  m.submodules = m.submodules ?? { status: "none", count: 0, failed: [] };
  m.wiki = m.wiki ?? { status: "none" };
  m.release = m.release ?? { status: "none", count: 0, items: [] };
  // 老 meta 没有 frozen 字段：视为正常跟踪
  m.frozen = m.frozen ?? null;
  m.errors = m.errors ?? [];
  return m;
}

export function writeMeta(projectDir: string, meta: ProjectMeta): void {
  writeTextAtomic(metaPath(projectDir), JSON.stringify(meta, null, 2) + "\n");
}

export async function writeMetaAsync(projectDir: string, meta: ProjectMeta): Promise<void> {
  // 写盘是同步原子替换；保留 async 签名给现有 await 调用点
  writeMeta(projectDir, meta);
}

/**
 * 原子写文本文件：先写同目录唯一临时文件，再替换目标。
 *
 * - 临时文件名带 pid + 随机串：多个进程/任务同时写同一目标时各写各的临时文件，
 *   不会互抢。旧实现固定用 `<file>.tmp`，并发时一个写者的 rename 会把另一个
 *   写者的临时文件移走，另一个随后 rename 报 ENOENT。
 * - 绝不「先删目标再改名」：替换失败时目标必须保持可用。旧实现先 rmSync(file)
 *   再 renameSync，rename 一旦失败（被占用/临时文件已被并发写者移走）meta.json
 *   就永久丢失。这里先用 rename 原位替换（Windows 上 libuv 用
 *   MOVEFILE_REPLACE_EXISTING，可覆盖），只有被占用等异常才退回
 *   「备份 → 删除 → 改名」，且任一步失败都会用备份把目标恢复回去。
 */
export function writeTextAtomic(file: string, text: string): void {
  const tmp = `${file}.${process.pid}-${Math.random().toString(36).slice(2, 10)}.tmp`;
  try {
    writeFileSync(tmp, text, "utf8");
    replaceFileAtomic(tmp, file);
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** 用 src 替换 dst，任何失败都不让 dst 消失 */
function replaceFileAtomic(src: string, dst: string): void {
  try {
    renameSync(src, dst);
    return;
  } catch {
    /* 目标被占用（杀软/编辑器/索引器）时走下面的兜底 */
  }
  const backup = `${dst}.bak`;
  const hadTarget = existsSync(dst);
  if (hadTarget) {
    try {
      copyFileSync(dst, backup);
    } catch (err) {
      throw new Error(
        `写入 ${dst} 失败（无法备份原文件）：${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  try {
    rmSync(dst, { force: true });
    renameSync(src, dst);
  } catch (err) {
    // 回滚：目标缺失时用备份恢复，避免留下「目标没了」的中间态
    try {
      if (hadTarget && !existsSync(dst)) copyFileSync(backup, dst);
    } catch {
      /* 恢复失败时保留 .bak 供人工处理 */
    }
    throw err instanceof Error ? err : new Error(`写入 ${dst} 失败：${String(err)}`);
  }
  if (hadTarget) rmSync(backup, { force: true });
}

export function defaultMeta(target: Target, info?: GhRepo): ProjectMeta {
  const now = new Date().toISOString();
  const isGithub = target.kind === "github";
  const wikiUrl = info && isGithub ? `${info.clone_url.replace(/\.git$/, "")}.wiki.git` : null;
  return {
    schemaVersion: SCHEMA_VERSION,
    id: {
      owner: target.owner,
      repo: target.repo,
      number: info?.id ?? null,
      kind: target.kind,
      host: target.host,
      path: target.path,
    },
    url: {
      html: info?.html_url ?? (isGithub ? `https://github.com/${target.owner}/${target.repo}` : ""),
      git: info?.clone_url ?? target.gitUrl,
      wiki: wikiUrl,
    },
    flags: {
      archived: info?.archived ?? false,
      fork: info?.fork ?? false,
      private: info?.private ?? false,
      gone: false,
    },
    about: {
      description: info?.description ?? null,
      license: info?.license?.spdx_id ?? null,
      stars: info?.stargazers_count ?? null,
      topics: info?.topics ?? [],
      homepage: info?.homepage ?? null,
    },
    timestamps: {
      repoPushedAt: info?.pushed_at ?? null,
      repoUpdatedAt: info?.updated_at ?? null,
      metaFetchedAt: now,
      lastSyncAt: null,
    },
    code: { status: "none", lfs: { used: false, status: "none" } },
    submodules: { status: "none", count: 0, failed: [] },
    wiki: { status: "none" },
    release: { status: "none", count: 0, items: [] },
    frozen: null,
    headHistory: [],
    errors: [],
  };
}

/** 用 API 返回刷新元信息（保留同步阶段记录） */
export function applyRepoInfo(meta: ProjectMeta, info: GhRepo): void {
  // GitHub 改名/转移后 API 返回的是当前名字。同一仓库（number 相同）跟随更新，
  // 否则目录名与 url 已是新名、meta.id 却停在旧名，扫描时 sourceKey 对不上
  // repos.txt 的新条目，界面会一直判成「待备份」。
  const sameRepo = meta.id.number === null || meta.id.number === info.id;
  if (sameRepo) {
    meta.id.owner = info.owner.login;
    meta.id.repo = info.name;
    meta.id.path = `${info.owner.login}/${info.name}`;
  }
  meta.id.number = info.id;
  meta.url.html = info.html_url;
  meta.url.git = info.clone_url;
  meta.url.wiki = `${info.clone_url.replace(/\.git$/, "")}.wiki.git`;
  meta.flags.archived = info.archived;
  meta.flags.fork = info.fork;
  meta.flags.private = info.private;
  meta.flags.gone = false;
  meta.about.description = info.description;
  meta.about.license = info.license?.spdx_id ?? null;
  meta.about.stars = info.stargazers_count;
  meta.about.topics = info.topics ?? [];
  meta.about.homepage = info.homepage;
  meta.timestamps.repoPushedAt = info.pushed_at;
  meta.timestamps.repoUpdatedAt = info.updated_at;
  meta.timestamps.metaFetchedAt = new Date().toISOString();
}

/** 扫描根目录下所有含 meta.json 的项目目录 */
export function findProjectDirs(rootDir: string): string[] {
  if (!existsSync(rootDir)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(rootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith(".")) continue;
    const dir = join(rootDir, entry.name);
    if (existsSync(metaPath(dir))) result.push(dir);
  }
  return result;
}

/** 从已备份目录恢复出目标列表 */
export function targetsFromScan(rootDir: string): Target[] {
  return targetsFromDirs(findProjectDirs(rootDir));
}

function targetsFromDirs(dirs: string[]): Target[] {
  const targets: Target[] = [];
  for (const dir of dirs) {
    try {
      const meta = readMeta(dir);
      if (!meta) continue;
      const kind = meta.id.kind;
      const host = meta.id.host || (kind === "github" ? "github.com" : hostFromGitUrl(meta.url.git));
      const path = meta.id.path || `${meta.id.owner}/${meta.id.repo}`;
      targets.push({
        kind,
        host,
        path,
        owner: meta.id.owner,
        repo: meta.id.repo,
        gitUrl:
          meta.url.git ||
          (kind === "github" ? `https://github.com/${meta.id.owner}/${meta.id.repo}.git` : ""),
        fromReposFile: false,
        fromScan: true,
      });
    } catch {
      /* 损坏的 meta 由 sync 报错 */
    }
  }
  return targets;
}

/**
 * 兼容新旧两种布局：新布局扫描 <root>/backup，旧布局项目仍在根目录。
 * 两处同名项目以 backup 为准，去重后合并。
 */
export function findProjectDirsAny(rootDir: string, backupDir: string): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const dir of [...findProjectDirs(backupDir), ...findProjectDirs(rootDir)]) {
    const name = basename(dir).toLowerCase();
    if (seen.has(name)) continue;
    seen.add(name);
    result.push(dir);
  }
  return result;
}

/** 合并新旧布局扫描出的目标 */
export function targetsFromScanAny(rootDir: string, backupDir: string): Target[] {
  return targetsFromDirs(findProjectDirsAny(rootDir, backupDir));
}

/**
 * 某个项目的实际目录：优先 backup 中已存在的，其次旧布局根目录下的；
 * 都没有则返回新布局路径（首次创建）。
 */
export function projectDirFor(rootDir: string, backupDir: string, folder: string): string {
  const inBackup = join(backupDir, folder);
  if (existsSync(metaPath(inBackup))) return inBackup;
  const inRoot = join(rootDir, folder);
  if (existsSync(metaPath(inRoot))) return inRoot;
  return inBackup;
}

/**
 * 解析 repos.txt：支持空行、# 注释。
 * 每行可以是 GitHub 的 owner/repo，也可以是任意 git URL
 * （如 https://git.tartarus.org/simon/putty.git、git@host:path.git）。
 */
export function parseReposFile(file: string): Target[] {
  if (!existsSync(file)) return [];
  const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  const targets: Target[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) continue;
    const src = parseSource(line);
    if (!src) continue;
    targets.push({ ...src, fromReposFile: true, fromScan: false });
  }
  return targets;
}

/**
 * 把 repos.txt 中指向 oldKey 的条目行替换为 newLine（保持其余行与换行风格）。
 * 同一仓库的重复行会一并去掉；找不到 oldKey 时返回 false、不改文件。
 */
export function replaceReposEntry(file: string, oldKey: string, newLine: string): boolean {
  if (!existsSync(file)) return false;
  const raw = readFileSync(file, "utf8");
  const crlf = raw.includes("\r\n");
  const lines = raw.split(/\r?\n/);
  let replaced = false;
  const out: string[] = [];
  for (const line of lines) {
    const cleaned = line.replace(/#.*$/, "").trim();
    const src = cleaned ? parseSource(cleaned) : null;
    if (src && sourceKey(src) === oldKey) {
      if (!replaced) {
        out.push(newLine);
        replaced = true;
      }
      continue; // 重复行直接丢弃
    }
    out.push(line);
  }
  if (!replaced) return false;
  const text = out.join(crlf ? "\r\n" : "\n");
  writeTextAtomic(file, text);
  return true;
}

/** 可单独冻结的同步阶段（"all" 表示整仓，见 types.ts 的 FreezeStage） */
export const SYNC_STAGES = ["code", "wiki", "release"] as const;
export type SyncStage = (typeof SYNC_STAGES)[number];

/** 判断某个同步阶段是否被冻结 */
export function isStageFrozen(meta: ProjectMeta, stage: SyncStage): boolean {
  const f = meta.frozen;
  if (!f || !Array.isArray(f.stages)) return false;
  return f.stages.includes("all") || f.stages.includes(stage);
}

/** 整仓冻结：三个同步阶段都不再更新 */
export function isFullyFrozen(meta: ProjectMeta): boolean {
  return SYNC_STAGES.every((s) => isStageFrozen(meta, s));
}

/** 冻结瞬间的内容指纹：直接抄自 meta，不需要额外读盘 */
export function freezeFingerprint(meta: ProjectMeta): FreezeFingerprint {
  const releaseBytes = meta.release.items.reduce(
    (sum, item) => sum + item.assets.reduce((s, a) => s + (a.localSize ?? 0), 0),
    0,
  );
  return {
    codeHead: meta.code.head ?? null,
    codeSizePackKb: meta.code.sizePackKb ?? 0,
    releaseCount: meta.release.count,
    releaseBytes,
  };
}
