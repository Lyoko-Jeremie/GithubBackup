/**
 * 根目录状态库（SQLite）。
 *
 * meta.json 仍然是每个项目的「内容真相」；状态库只保存列表摘要、运行状态和
 * 冻结/检查时间，用来把启动时「逐个打开几百个 meta.json」降为「读一个 db 文件」。
 *
 * 一致性：
 *   - 同步结束时先写 meta，再把摘要 upsert 进 db（db 落后可由 sync-state 修复）。
 *   - `sync-state` 会扫描所有 meta，按 mtime/size 只重读变化的项目，并删除已消失的行。
 *   - db 缺失、schema 版本变化、根目录/备份目录变化时自动全量重建。
 */

import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { findProjectDirsAny, metaPath, readMeta } from "./meta.ts";
import { sourceKey, sourceLabel } from "./source.ts";
import type { FreezeStage, ProjectMeta, SourceKind, StageStatus, Target } from "./types.ts";

export const STATE_FILENAME = "backup-state.sqlite";
export const STATE_SCHEMA = 1;

/** 单项进度回调：done/total 为当前计数，label 为刚处理完的项目名（可选） */
export type ProgressFn = (done: number, total: number, label?: string) => void;

export interface RewriteBrief {
  at: string;
  forced: number;
  deleted: number;
  refs: string[];
}

/** db 中一行 = 一个项目（列表页/启动时只需要这些摘要） */
export interface StateRow {
  folder: string;
  dir: string;
  name: string;
  key: string;
  group: string | null;
  owner: string;
  repo: string;
  kind: SourceKind;
  host: string;
  path: string;
  gitUrl: string;
  pending: boolean;
  code: {
    status: StageStatus | "error";
    head: string | null;
    branches: number;
    tags: number;
    rewrite: RewriteBrief | null;
  };
  wiki: { status: StageStatus };
  release: {
    status: StageStatus | "error";
    /** 远程仍存在的 release 数（历史上的统计口径） */
    count: number;
    /** 本地保留的 release 条目总数（含作者已删除的）；旧状态库缺省，界面回退到 count */
    total?: number;
  };
  submodules: { status: StageStatus; count: number; failed: number };
  lfs: { used: boolean; status: StageStatus };
  flags: { gone: boolean; archived: boolean; fork: boolean; private: boolean };
  dmca: boolean;
  frozen: { at: string; note: string | null; stages: FreezeStage[] } | null;
  lastSyncAt: string | null;
  /** 最后一次检查远程的时间；meta 没变时只更新它（不写 meta） */
  lastCheckedAt: string | null;
  sizeBytes: number;
  codeBytes: number;
  releaseBytes: number;
  errors: { stage: string; message: string }[];
}

export type EmptyStages = Pick<
  StateRow,
  "code" | "wiki" | "release" | "submodules" | "lfs" | "flags" | "dmca"
>;

export function statePath(rootDir: string): string {
  return join(rootDir, STATE_FILENAME);
}

/** 内容签名：排除每次都会变的「时间」字段，只有实质内容变化才写 meta */
const SIGNATURE_IGNORED = new Set(["lastSyncAt", "metaFetchedAt"]);

export function contentSignature(meta: ProjectMeta): string {
  return JSON.stringify(meta, (key, value) => (SIGNATURE_IGNORED.has(key) ? undefined : value));
}

export function isDmca(meta: ProjectMeta): boolean {
  const text = [meta.code.error ?? "", ...meta.errors.map((e) => e.message)].join("\n");
  return /dmca|takedown/i.test(text);
}

export function emptyStages(): EmptyStages {
  return {
    code: { status: "none", head: null, branches: 0, tags: 0, rewrite: null },
    wiki: { status: "none" },
    release: { status: "none", count: 0, total: 0 },
    submodules: { status: "none", count: 0, failed: 0 },
    lfs: { used: false, status: "none" },
    flags: { gone: false, archived: false, fork: false, private: false },
    dmca: false,
  };
}

/** 从 meta 构造一行摘要（大小口径与界面一致：代码 + wiki + release 资产） */
export function rowFromMeta(dir: string, meta: ProjectMeta, group: string | null = null): StateRow {
  const key = sourceKey(meta.id);
  const codeBytes =
    (meta.code.sizePackKb ?? 0) * 1024 + (meta.wiki.sizePackKb ?? 0) * 1024;
  const releaseBytes = meta.release.items.reduce(
    (sum, item) => sum + item.assets.reduce((s, a) => s + (a.localSize ?? 0), 0),
    0,
  );
  return {
    folder: basename(dir),
    dir,
    name: sourceLabel(meta.id),
    key,
    group,
    owner: meta.id.owner,
    repo: meta.id.repo,
    kind: meta.id.kind,
    host: meta.id.host,
    path: meta.id.path,
    gitUrl: meta.url.git,
    pending: false,
    code: {
      status: meta.code.status,
      head: meta.code.head ?? null,
      branches: meta.code.branches ?? 0,
      tags: meta.code.tags ?? 0,
      rewrite: meta.code.rewrite
        ? {
            at: meta.code.rewrite.at,
            forced: meta.code.rewrite.refs.filter((r) => r.forced).length,
            deleted: meta.code.rewrite.refs.filter((r) => !r.forced).length,
            refs: meta.code.rewrite.refs.slice(0, 8).map((r) => r.ref),
          }
        : null,
    },
    wiki: { status: meta.wiki.status },
    release: {
      status: meta.release.status,
      count: meta.release.count,
      total: meta.release.items.length,
    },
    submodules: {
      status: meta.submodules.status,
      count: meta.submodules.count,
      failed: meta.submodules.failed.length,
    },
    lfs: { used: meta.code.lfs.used, status: meta.code.lfs.status },
    flags: {
      gone: meta.flags.gone,
      archived: meta.flags.archived,
      fork: meta.flags.fork,
      private: meta.flags.private,
    },
    dmca: isDmca(meta),
    frozen: meta.frozen
      ? { at: meta.frozen.at, note: meta.frozen.note ?? null, stages: meta.frozen.stages }
      : null,
    lastSyncAt: meta.timestamps.lastSyncAt ?? meta.code.lastSyncAt ?? null,
    lastCheckedAt: null,
    sizeBytes: codeBytes + releaseBytes,
    codeBytes,
    releaseBytes,
    errors: meta.errors.slice(-8).map((e) => ({ stage: e.stage, message: e.message })),
  };
}

/** meta 损坏/缺失时仍然占一行，界面能显示出来而不是悄悄消失 */
export function brokenRow(dir: string, message: string): StateRow {
  const folder = basename(dir);
  return {
    folder,
    dir,
    name: folder,
    key: `folder:${folder.toLowerCase()}`,
    group: null,
    owner: "",
    repo: "",
    kind: "github",
    host: "github.com",
    path: "",
    gitUrl: "",
    pending: false,
    ...emptyStages(),
    frozen: null,
    lastSyncAt: null,
    lastCheckedAt: null,
    sizeBytes: 0,
    codeBytes: 0,
    releaseBytes: 0,
    errors: [{ stage: "meta", message }],
  };
}

/** db 行还原成同步目标 */
export function targetFromRow(row: StateRow): Target {
  return {
    kind: row.kind,
    host: row.host,
    path: row.path,
    owner: row.owner,
    repo: row.repo,
    gitUrl: row.gitUrl,
    fromReposFile: false,
    fromScan: true,
  };
}

function safeMetaStat(dir: string): { mtimeMs: number; size: number } | null {
  try {
    const st = statSync(metaPath(dir));
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return null;
  }
}

export interface RebuildResult {
  total: number;
  broken: number;
  elapsedMs: number;
}

export interface SyncStateResult {
  added: number;
  updated: number;
  unchanged: number;
  removed: number;
  broken: number;
  total: number;
  elapsedMs: number;
}

interface ProjectRecord {
  key: string;
  folder: string;
  name: string;
  dir: string;
  data: string;
  meta_mtime_ms: number | null;
  meta_size: number | null;
  last_checked_at: string | null;
  synced_at: string;
}

const UPSERT_SQL = `
INSERT INTO projects (key, folder, name, dir, data, meta_mtime_ms, meta_size, last_checked_at, synced_at)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
ON CONFLICT(key) DO UPDATE SET
  folder = excluded.folder,
  name = excluded.name,
  dir = excluded.dir,
  data = excluded.data,
  meta_mtime_ms = excluded.meta_mtime_ms,
  meta_size = excluded.meta_size,
  last_checked_at = excluded.last_checked_at,
  synced_at = excluded.synced_at
`;

export class StateStore {
  readonly rootDir: string;
  readonly file: string;
  private readonly db: Database;

  constructor(rootDir: string) {
    this.rootDir = rootDir;
    this.file = statePath(rootDir);
    this.db = new Database(this.file, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA synchronous = NORMAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS projects (
        key TEXT PRIMARY KEY,
        folder TEXT NOT NULL,
        name TEXT NOT NULL,
        dir TEXT NOT NULL,
        data TEXT NOT NULL,
        meta_mtime_ms REAL,
        meta_size INTEGER,
        last_checked_at TEXT,
        synced_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_projects_folder ON projects(folder);
      CREATE TABLE IF NOT EXISTS state (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  close(): void {
    try {
      this.db.close();
    } catch {
      /* 已关闭 */
    }
  }

  getState(key: string): string | null {
    const row = this.db.query("SELECT v FROM state WHERE k = ?").get(key) as
      | { v: string }
      | null;
    return row?.v ?? null;
  }

  setState(key: string, value: string): void {
    this.db
      .query("INSERT INTO state (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v")
      .run(key, value);
  }

  isReady(backupDir: string): boolean {
    return (
      this.getState("schema") === String(STATE_SCHEMA) &&
      this.getState("root_dir") === this.rootDir &&
      this.getState("backup_dir") === backupDir &&
      this.getState("rebuilt_at") !== null
    );
  }

  count(): number {
    const row = this.db.query("SELECT COUNT(*) AS n FROM projects").get() as { n: number } | null;
    return row?.n ?? 0;
  }

  /** 状态库里是否已有该项目（改名重定向时用来判断新 key 是否另有任务在跟进） */
  has(key: string): boolean {
    const row = this.db.query("SELECT 1 AS x FROM projects WHERE key = ?").get(key) as
      | { x: number }
      | null;
    return row !== null;
  }

  rows(): StateRow[] {
    const records = this.db
      .query("SELECT data FROM projects ORDER BY name COLLATE NOCASE")
      .all() as Array<{ data: string }>;
    const rows: StateRow[] = [];
    for (const rec of records) {
      try {
        const row = JSON.parse(rec.data) as StateRow;
        if (row && row.key) rows.push(row);
      } catch {
        /* 单行损坏就跳过，下一次 sync-state 会重写 */
      }
    }
    return rows;
  }

  /** 写入/更新一行；st 为 meta.json 的 stat（未写 meta 时传 null，保留旧值） */
  upsert(row: StateRow, st?: { mtimeMs: number; size: number } | null, checkedAt?: string | null): void {
    const now = checkedAt ?? new Date().toISOString();
    row.lastCheckedAt = now;
    this.db
      .query(UPSERT_SQL)
      .run(
        row.key,
        row.folder,
        row.name,
        row.dir,
        JSON.stringify(row),
        st ? st.mtimeMs : null,
        st ? st.size : null,
        now,
        now,
      );
  }

  remove(key: string): void {
    this.db.query("DELETE FROM projects WHERE key = ?").run(key);
  }

  /** 全量重建：扫描 backup 与旧布局根目录，逐个项目读 meta（带进度回调） */
  rebuild(backupDir: string, onProgress?: ProgressFn): RebuildResult {
    const started = Date.now();
    const dirs = findProjectDirsAny(this.rootDir, backupDir);
    const total = dirs.length;
    let broken = 0;
    const stmt = this.db.prepare(UPSERT_SQL);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM projects");
      dirs.forEach((dir, index) => {
        const st = safeMetaStat(dir);
        let row: StateRow;
        try {
          const meta = readMeta(dir);
          if (!meta) throw new Error("meta.json 不存在");
          row = rowFromMeta(dir, meta);
        } catch (err) {
          broken++;
          row = brokenRow(dir, `meta.json 无法读取：${err instanceof Error ? err.message : String(err)}`);
        }
        const now = new Date().toISOString();
        stmt.run(
          row.key,
          row.folder,
          row.name,
          row.dir,
          JSON.stringify(row),
          st ? st.mtimeMs : null,
          st ? st.size : null,
          now,
          now,
        );
        onProgress?.(index + 1, total, row.name);
      });
      this.setState("schema", String(STATE_SCHEMA));
      this.setState("root_dir", this.rootDir);
      this.setState("backup_dir", backupDir);
      this.setState("rebuilt_at", new Date().toISOString());
      this.db.exec("COMMIT");
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* 事务未开启 */
      }
      throw err;
    }
    return { total, broken, elapsedMs: Date.now() - started };
  }

  /**
   * 增量同步：只重读 mtime/size 变化的 meta，删除磁盘上已消失的项目。
   * 用于手动「同步状态」，以及 freeze / migrate-backup 之后的修正。
   */
  syncFromMeta(backupDir: string, onProgress?: ProgressFn): SyncStateResult {
    const started = Date.now();
    const dirs = findProjectDirsAny(this.rootDir, backupDir);
    const total = dirs.length;
    const existing = new Map<string, ProjectRecord>();
    for (const rec of this.db.query(
      "SELECT key, folder, name, dir, data, meta_mtime_ms, meta_size, last_checked_at, synced_at FROM projects",
    ).all() as ProjectRecord[]) {
      existing.set(rec.folder, rec);
    }
    const keep = new Set<string>();
    let added = 0;
    let updated = 0;
    let unchanged = 0;
    let broken = 0;
    const stmt = this.db.prepare(UPSERT_SQL);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      dirs.forEach((dir, index) => {
        const folder = basename(dir);
        const rec = existing.get(folder);
        const st = safeMetaStat(dir);
        if (
          rec &&
          st &&
          rec.meta_mtime_ms === st.mtimeMs &&
          rec.meta_size === st.size &&
          rec.dir === dir
        ) {
          unchanged++;
          keep.add(rec.key);
          onProgress?.(index + 1, total, rec.name);
          return;
        }
        try {
          const meta = readMeta(dir);
          if (!meta) throw new Error("meta.json 不存在");
          const row = rowFromMeta(dir, meta);
          const now = new Date().toISOString();
          stmt.run(
            row.key,
            row.folder,
            row.name,
            row.dir,
            JSON.stringify(row),
            st ? st.mtimeMs : null,
            st ? st.size : null,
            now,
            now,
          );
          keep.add(row.key);
          if (rec) updated++;
          else added++;
        } catch (err) {
          broken++;
          // 读失败时保留旧行，避免因为临时 IO 问题把项目从列表里删掉
          if (rec) keep.add(rec.key);
          const row = brokenRow(
            dir,
            `meta.json 无法读取：${err instanceof Error ? err.message : String(err)}`,
          );
          if (!rec) {
            const now = new Date().toISOString();
            stmt.run(
              row.key,
              row.folder,
              row.name,
              row.dir,
              JSON.stringify(row),
              st ? st.mtimeMs : null,
              st ? st.size : null,
              now,
              now,
            );
            keep.add(row.key);
          }
        }
        onProgress?.(index + 1, total, folder);
      });

      // 删除磁盘上已经不存在的行（包括改名后遗留的旧 key）
      let removed = 0;
      const allKeys = this.db.query("SELECT key FROM projects").all() as Array<{ key: string }>;
      for (const { key } of allKeys) {
        if (keep.has(key)) continue;
        this.remove(key);
        removed++;
      }

      this.setState("schema", String(STATE_SCHEMA));
      this.setState("root_dir", this.rootDir);
      this.setState("backup_dir", backupDir);
      this.setState("rebuilt_at", new Date().toISOString());
      this.setState("last_sync_state_at", new Date().toISOString());
      this.db.exec("COMMIT");
      return { added, updated, unchanged, removed, broken, total, elapsedMs: Date.now() - started };
    } catch (err) {
      try {
        this.db.exec("ROLLBACK");
      } catch {
        /* 事务未开启 */
      }
      throw err;
    }
  }
}

/** 打开状态库；不可用（缺失/schema 变化/根目录或备份目录变化）时全量重建 */
export function ensureState(rootDir: string, backupDir: string, onProgress?: ProgressFn): StateStore {
  const store = new StateStore(rootDir);
  if (!store.isReady(backupDir)) {
    store.rebuild(backupDir, onProgress);
  }
  return store;
}

/** 该目录是否已经有一个只读的状态库（供 UI/脚本判断是否需要提示） */
export function stateFileExists(rootDir: string): boolean {
  return existsSync(statePath(rootDir));
}
