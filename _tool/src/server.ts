#!/usr/bin/env bun
/**
 * 本地 Web 控制台（只负责简化操作，不重写同步逻辑）。
 *
 * 页面上的每个动作都会拼成一条 `bun run src/index.ts <cmd> [参数]` 子进程，
 * 服务端只做三件事：
 *   1. 扫描根目录、读 meta.json，返回项目列表；
 *   2. 把子进程的 stdout/stderr 按行转成 SSE 推给浏览器；
 *   3. 读写 repos.txt。
 * 因此 git / release / wiki 的核心代码一行未改，命令行用法照常有效。
 *
 * 用法：bun run src/server.ts [--no-open] [--port 39471] [--backup-dir <dir>]
 */

import {
  closeSync,
  existsSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { resolveToken } from "./config.ts";
import {
  assignGroup,
  groupNames,
  groupOf,
  loadGroupsSafe,
  normalizeGroupName,
  removeGroup,
  renameGroup,
  UNGROUPED_LABEL,
  validateGroupName,
  type GroupsFile,
} from "./groups.ts";
import { inspectGitHistory, type GitHistoryInfo } from "./git.ts";
import { loadFrozenSafe } from "./frozen.ts";
import { GitHub, type GhRepo } from "./github.ts";
import { findProjectDirsAny, parseReposFile, readMeta } from "./meta.ts";
import { isInside } from "./paths.ts";
import { resolveBackupDir } from "./config.ts";
import { parseOwnerRef, parseSource, sourceKey, sourceLabel, type SourceRef } from "./source.ts";
import type { ProjectMeta, SourceKind, StageStatus } from "./types.ts";

const TOOL_DIR = resolve(import.meta.dir, "..");
const ROOT_DIR = resolve(TOOL_DIR, "..");
const UI_FILE = join(import.meta.dir, "ui.html");
const INDEX_TS = join(TOOL_DIR, "src", "index.ts");
const REPOS_FILE = join(ROOT_DIR, "repos.txt");
const HOST = "127.0.0.1";
/** 项目备份目录（默认 <根>/backup；可用 --backup-dir 指向其他磁盘） */
const BACKUP_DIR = resolveBackupDir(ROOT_DIR, argValue("--backup-dir"));

/** 启动时探测一次 token，避免每次列项目都去 spawn gh（gh auth token 有 5s 超时） */
const TOKEN = resolveToken(null, ROOT_DIR);
const TOKEN_LOADED = Boolean(TOKEN);

// ---------------------------------------------------------------- 项目列表

interface ProjectRow {
  folder: string;
  dir: string;
  name: string;
  /** sourceKey（<host>/<path> 小写），分组等持久化映射用它 */
  key: string;
  /** 分组名；null=未分组 */
  group: string | null;
  owner: string;
  repo: string;
  kind: SourceKind;
  host: string;
  pending: boolean;
  code: {
    status: StageStatus | "error";
    head: string | null;
    branches: number;
    tags: number;
    /** 历史回退/清空告警（最近一次） */
    rewrite: { at: string; forced: number; deleted: number; refs: string[] } | null;
  };
  wiki: { status: StageStatus };
  release: { status: StageStatus | "error"; count: number };
  submodules: { status: StageStatus; count: number; failed: number };
  lfs: { used: boolean; status: StageStatus };
  flags: { gone: boolean; archived: boolean; fork: boolean; private: boolean };
  /** GitHub 因 DMCA takedown 拒绝访问：仓库页/元数据可能仍在，但 git 拉取被 403 */
  dmca: boolean;
  /** 冻结记录；null=正常跟踪 */
  frozen: { at: string; note: string | null } | null;
  lastSyncAt: string | null;
  sizeBytes: number;
  errors: { stage: string; message: string }[];
}

/** 错误文本里带 takedown 说明即视为 DMCA 下架（GitHub 的 git 访问返回 403） */
function isDmca(meta: ProjectMeta): boolean {
  const text = [meta.code.error ?? "", ...meta.errors.map((e) => e.message)].join("\n");
  return /dmca|takedown/i.test(text);
}

function emptyStages(): Pick<
  ProjectRow,
  "code" | "wiki" | "release" | "submodules" | "lfs" | "flags" | "dmca"
> {
  return {
    code: { status: "none", head: null, branches: 0, tags: 0, rewrite: null },
    wiki: { status: "none" },
    release: { status: "none", count: 0 },
    submodules: { status: "none", count: 0, failed: 0 },
    lfs: { used: false, status: "none" },
    flags: { gone: false, archived: false, fork: false, private: false },
    dmca: false,
  };
}

function metaSize(meta: ProjectMeta): number {
  const code = (meta.code.sizePackKb ?? 0) * 1024 + (meta.wiki.sizePackKb ?? 0) * 1024;
  const release = meta.release.items.reduce(
    (sum, item) => sum + item.assets.reduce((s, a) => s + (a.localSize ?? 0), 0),
    0,
  );
  return code + release;
}

function rowFromMeta(dir: string, meta: ProjectMeta, groups: GroupsFile): ProjectRow {
  const key = sourceKey(meta.id);
  return {
    folder: basename(dir),
    dir,
    name: sourceLabel(meta.id),
    key,
    group: groupOf(groups, key),
    owner: meta.id.owner,
    repo: meta.id.repo,
    kind: meta.id.kind,
    host: meta.id.host,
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
    release: { status: meta.release.status, count: meta.release.count },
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
    lastSyncAt: meta.timestamps.lastSyncAt ?? meta.code.lastSyncAt ?? null,
    sizeBytes: metaSize(meta),
    frozen: meta.frozen ? { at: meta.frozen.at, note: meta.frozen.note ?? null } : null,
    errors: meta.errors.slice(-8).map((e) => ({ stage: e.stage, message: e.message })),
    dmca: isDmca(meta),
  };
}

function listProjects(): {
  projects: ProjectRow[];
  root: string;
  backupDir: string;
  tokenLoaded: boolean;
  reposFile: string;
  groups: string[];
  groupsError: string | null;
} {
  const rows: ProjectRow[] = [];
  const backed = new Set<string>();
  const { groups, error: groupsError } = loadGroupsSafe(ROOT_DIR);
  const { frozen } = loadFrozenSafe(ROOT_DIR);

  for (const dir of findProjectDirsAny(ROOT_DIR, BACKUP_DIR)) {
    let meta: ProjectMeta | null = null;
    try {
      meta = readMeta(dir);
    } catch {
      /* 下面按损坏处理 */
    }
    if (!meta) {
      rows.push({
        folder: basename(dir),
        dir,
        name: basename(dir),
        key: `folder:${basename(dir)}`,
        group: null,
        owner: "",
        repo: "",
        kind: "github",
        host: "github.com",
        pending: false,
        ...emptyStages(),
        frozen: null,
        lastSyncAt: null,
        sizeBytes: 0,
        errors: [{ stage: "meta", message: "meta.json 无法读取（可能损坏）" }],
      });
      continue;
    }
    backed.add(sourceKey(meta.id));
    const row = rowFromMeta(dir, meta, groups);
    // 待备份时冻结、后来手动备份出来的项目：meta 里没有 frozen，名单里还有
    if (!row.frozen) row.frozen = frozen.items[row.key] ?? null;
    rows.push(row);
  }

  // repos.txt 里还没备份的条目：显示为「待备份」，方便一键补跑
  const pending: ProjectRow[] = [];
  const seen = new Set<string>();
  for (const t of parseReposFile(REPOS_FILE)) {
    const key = sourceKey(t);
    if (backed.has(key) || seen.has(key)) continue;
    seen.add(key);
    pending.push({
      folder: "",
      dir: "",
      name: sourceLabel(t),
      key,
      group: groupOf(groups, key),
      owner: t.owner,
      repo: t.repo,
      kind: t.kind,
      host: t.host,
      pending: true,
      ...emptyStages(),
      frozen: frozen.items[key] ?? null,
      lastSyncAt: null,
      sizeBytes: 0,
      errors: [],
    });
  }

  rows.sort((a, b) => a.name.localeCompare(b.name));
  pending.sort((a, b) => a.name.localeCompare(b.name));

  return {
    projects: [...pending, ...rows],
    root: ROOT_DIR,
    backupDir: BACKUP_DIR,
    tokenLoaded: TOKEN_LOADED,
    reposFile: REPOS_FILE,
    groups: groupNames(groups),
    groupsError: groupsError ?? null,
  };
}

// ---------------------------------------------------------------- 子进程 + SSE

type SpawnedProc = {
  exited: Promise<number>;
  kill: () => void;
  stdout: ReadableStream<Uint8Array>;
  stderr: ReadableStream<Uint8Array>;
};

interface RunOptions {
  code: boolean;
  wiki: boolean;
  release: boolean;
  lfs: boolean;
  hash: boolean;
  deep: boolean;
  /** 目录已存在但没有 meta.json 时强制接管 */
  force: boolean;
  /** freeze 时允许封存尚未同步完整的项目（--allow-incomplete） */
  allowIncomplete: boolean;
  /** 项目级并发（1~8） */
  concurrency: number;
}

interface Subscriber {
  send(ev: unknown): void;
  close(): void;
}

let runSeq = 0;
let current: RunState | null = null;
let lastResult: { cmd: string; exitCode: number; durationMs: number; finishedAt: string } | null = null;

class RunState {
  readonly id: number;
  readonly cmd: string;
  readonly only: string[];
  readonly groups: string[];
  readonly startedAt = Date.now();
  finishedAt: number | null = null;
  exitCode: number | null = null;
  /** 用户点了「停止」，用于前端区分「失败」和「主动中断」 */
  stopped = false;
  proc: SpawnedProc | null = null;
  readonly buffer: unknown[] = [];
  readonly subscribers = new Set<Subscriber>();

  constructor(cmd: string, only: string[], groups: string[]) {
    this.id = ++runSeq;
    this.cmd = cmd;
    this.only = only;
    this.groups = groups;
  }

  get running(): boolean {
    return this.finishedAt === null;
  }

  emit(ev: unknown): void {
    this.buffer.push(ev);
    // 并发后日志量成倍增加：缓冲调大，刷新页面回放时不至于丢掉开头
    if (this.buffer.length > 2000) this.buffer.shift();
    for (const sub of this.subscribers) sub.send(ev);
  }

  closeAll(): void {
    for (const sub of this.subscribers) sub.close();
    this.subscribers.clear();
  }
}

/** 拆出子进程日志行开头的 `[项目] ` 前缀；没有前缀时 label 为空串 */
function splitLabel(line: string): { label: string; text: string } {
  const m = /^\[([^\]]{1,120})\] (.*)$/.exec(line);
  return m ? { label: m[1], text: m[2] } : { label: "", text: line };
}

interface ProgressSlot {
  text: string;
  timer: ReturnType<typeof setTimeout> | null;
}

/** 把 chunk 切成行：`\r` 结尾视为进度刷新，`\n` / `\r\n` 视为普通换行 */
class LineSink {
  private buf = "";
  /** 每个项目一个进度槽：并发时各自的进度互不覆盖，前端按 label 分行显示 */
  private readonly pending = new Map<string, ProgressSlot>();

  constructor(private readonly run: RunState) {}

  push(text: string): void {
    this.buf += text;
    for (;;) {
      const m = /([^\r\n]*)(\r\n|\r|\n)/.exec(this.buf);
      if (!m) break;
      const line = m[1];
      const sep = m[2];
      this.buf = this.buf.slice(m[0].length);
      if (!line.trim()) continue;
      const { label, text: body } = splitLabel(line);
      if (sep === "\r") this.progress(label, body);
      else this.line(label, body);
    }
    // 没有换行的超长片段（罕见）直接当一行发掉，避免无限膨胀
    if (this.buf.length > 8192) {
      const { label, text: body } = splitLabel(this.buf);
      this.line(label, body, true);
      this.buf = "";
    }
  }

  flush(): void {
    if (this.buf.trim()) {
      const { label, text } = splitLabel(this.buf);
      this.line(label, text, true);
    }
    this.buf = "";
    // 收尾时把每个项目最后的进度刷出去（前端在流结束时会统一清空）
    for (const [label, slot] of this.pending) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
      if (slot.text) this.run.emit({ type: "progress", label: label || null, text: slot.text });
    }
    this.pending.clear();
  }

  private progress(label: string, line: string): void {
    let slot = this.pending.get(label);
    if (!slot) {
      slot = { text: "", timer: null };
      this.pending.set(label, slot);
    }
    slot.text = line;
    if (slot.timer) return;
    slot.timer = setTimeout(() => {
      slot.timer = null;
      const text = slot.text;
      slot.text = "";
      if (text) this.run.emit({ type: "progress", label: label || null, text });
    }, 200);
  }

  private line(label: string, text: string, raw = false): void {
    // 该项目出现普通行时清掉它自己的进度；其他项目的进度不受影响
    const slot = this.pending.get(label);
    if (slot) {
      if (slot.timer) clearTimeout(slot.timer);
      slot.timer = null;
      if (slot.text) {
        slot.text = "";
        this.run.emit({ type: "progress", label: label || null, text: "" });
      }
    }
    const trimmed = text.trimEnd();
    if (trimmed.startsWith("===")) {
      this.run.emit({ type: "section", text: trimmed.replace(/^=+\s*/, "").replace(/\s*=+$/, "") });
      return;
    }
    this.run.emit({ type: raw ? "raw" : "line", text: trimmed, label: label || null });
  }
}

function buildArgs(cmd: string, only: string[], groups: string[], opts: RunOptions): string[] {
  const args = ["run", INDEX_TS, cmd];
  if (only.length > 0) args.push("--only", only.join(","));
  if (groups.length > 0) args.push("--group", groups.join(","));
  // 冻结/解冻只改 meta：不需要阶段开关、哈希、深校验或强制接管
  const isFreeze = cmd === "freeze" || cmd === "unfreeze";
  if (isFreeze) {
    // 界面上的「强制冻结」：允许封存 code.status≠ok 的残缺备份
    if (cmd === "freeze" && opts.allowIncomplete) args.push("--allow-incomplete");
  } else {
    if (!opts.code) args.push("--no-code");
    if (!opts.wiki) args.push("--no-wiki");
    if (!opts.release) args.push("--no-release");
    if (!opts.lfs) args.push("--no-lfs");
    if (cmd === "verify") {
      if (!opts.hash) args.push("--no-hash");
      if (opts.deep) args.push("--deep");
    } else if (opts.force) {
      args.push("--force");
    }
  }
  // 界面的「并发」只对项目级生效；资产并发沿用 CLI 默认值
  args.push("--concurrency", String(opts.concurrency));
  return args;
}

function startRun(cmd: string, only: string[], groups: string[], opts: RunOptions): RunState {
  const run = new RunState(cmd, only, groups);
  const args = buildArgs(cmd, only, groups, opts);
  run.emit({ type: "start", cmd, only, groups, args: args.join(" ").split(INDEX_TS).join("src/index.ts") });

  let proc: SpawnedProc;
  try {
    // 第一个参数必须是 bun 自身的路径：直接写 "run" 会被当成 PATH 里的同名程序
    proc = Bun.spawn([process.execPath, ...args], {
      cwd: TOOL_DIR,
      env: { ...process.env, FORCE_COLOR: "0", NO_COLOR: "1" },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    }) as unknown as SpawnedProc;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    run.emit({ type: "error", message: `无法启动子进程：${message}` });
    run.finishedAt = Date.now();
    run.exitCode = -1;
    run.closeAll();
    return run;
  }

  run.proc = proc;
  void pump(run, proc);
  return run;
}

async function pump(run: RunState, proc: SpawnedProc): Promise<void> {
  const dec = new TextDecoder("utf-8");
  const out = new LineSink(run);
  const errSink = new LineSink(run);

  const read = async (stream: ReadableStream<Uint8Array>, sink: LineSink): Promise<void> => {
    const reader = stream.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        sink.push(dec.decode(value, { stream: true }));
      }
    } catch {
      /* 流被中断时按已收到的内容收尾 */
    } finally {
      sink.flush();
    }
  };

  let code = -1;
  try {
    const [exitCode] = await Promise.all([proc.exited, read(proc.stdout, out), read(proc.stderr, errSink)]);
    code = exitCode;
  } catch (err) {
    run.emit({ type: "error", message: `子进程异常：${err instanceof Error ? err.message : String(err)}` });
  }

  run.exitCode = code;
  run.finishedAt = Date.now();
  const durationMs = run.finishedAt - run.startedAt;
  lastResult = { cmd: run.cmd, exitCode: code, durationMs, finishedAt: new Date(run.finishedAt).toISOString() };
  run.emit({ type: "done", exitCode: code, durationMs, stopped: run.stopped });
  run.closeAll();
  if (current === run) current = null;
}

function runEventResponse(run: RunState): Response {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const enc = new TextEncoder();
      let closed = false;
      const send = (ev: unknown): void => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(`data: ${JSON.stringify(ev)}\n\n`));
        } catch {
          closed = true;
        }
      };
      const heartbeat = setInterval(() => {
        if (closed) return;
        try {
          controller.enqueue(enc.encode(": keep-alive\n\n"));
        } catch {
          closed = true;
        }
      }, 15000);

      const close = (): void => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        run.subscribers.delete(sub);
        try {
          controller.close();
        } catch {
          /* 已关闭 */
        }
      };
      const sub: Subscriber = { send, close };
      run.subscribers.add(sub);

      // 回放缓冲：页面刷新后能接上正在跑的任务
      for (const ev of run.buffer) send(ev);
      if (!run.running) close();
    },
  });

  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    },
  });
}

// ---------------------------------------------------------------- repos.txt

function readReposFile(): { text: string; path: string; exists: boolean } {
  const exists = existsSync(REPOS_FILE);
  return { text: exists ? readFileSync(REPOS_FILE, "utf8") : "", path: REPOS_FILE, exists };
}

/** 校验每行：空行 / # 注释 / owner/repo / 任意 git URL */
function validateReposText(text: string): string[] {
  const bad: string[] = [];
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.replace(/#.*$/, "").trim();
    if (!line) return;
    if (!parseSource(line)) bad.push(`第 ${i + 1} 行：${raw.trim().slice(0, 80)}`);
  });
  return bad;
}

function saveReposText(text: string): { ok: true } | { ok: false; error: string } {
  const bad = validateReposText(text);
  if (bad.length > 0) return { ok: false, error: `有 ${bad.length} 行格式不对：\n${bad.join("\n")}` };
  try {
    const tmp = `${REPOS_FILE}.tmp`;
    Bun.write(tmp, text.endsWith("\n") ? text : `${text}\n`);
    rmSync(REPOS_FILE, { force: true });
    renameSync(tmp, REPOS_FILE);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

// ---------------------------------------------------------------- 组织/用户仓库展开

/** 组织仓库列表缓存：输入过程中会反复预览，避免每次都打 GitHub API */
const OWNER_CACHE_TTL = 10 * 60 * 1000;
/** 分页上限：100 条/页 × 50 页 = 5000 个仓库，超过时明确提示 */
const OWNER_MAX_PAGES = 50;

interface OwnerRepos {
  kind: "org" | "user";
  repos: GhRepo[];
  truncated: boolean;
}

const ownerReposCache = new Map<string, { at: number; data: OwnerRepos }>();
const ownerReposInflight = new Map<string, Promise<OwnerRepos>>();

/** 失败不缓存，避免一次网络抖动导致十分钟内都看不到结果 */
async function getOwnerRepos(owner: string): Promise<OwnerRepos> {
  const key = owner.toLowerCase();
  const hit = ownerReposCache.get(key);
  if (hit && Date.now() - hit.at < OWNER_CACHE_TTL) return hit.data;

  const pending = ownerReposInflight.get(key);
  if (pending) return pending;

  const task = (async () => {
    const gh = new GitHub({ token: TOKEN, retries: 2 });
    const data = await gh.listOwnerPublicRepos(owner, OWNER_MAX_PAGES);
    ownerReposCache.set(key, { at: Date.now(), data });
    return data;
  })().finally(() => ownerReposInflight.delete(key));

  ownerReposInflight.set(key, task);
  return task;
}

// ---------------------------------------------------------------- 添加仓库

type AddStatus = "new" | "exists" | "backed" | "invalid";

interface AddPreviewItem {
  /** 用户原始输入行 */
  input: string;
  /** 写入 repos.txt 的规范行；invalid 时为 null */
  line: string | null;
  /** 规范化 key（sourceKey）；invalid 时为 null */
  key: string | null;
  /** 显示名：GitHub 为 owner/repo，其他来源为 host/path */
  name: string | null;
  kind: SourceKind | null;
  status: AddStatus;
  error?: string;
  /** 由组织/用户主页展开而来时记录 owner（预览按它分组） */
  via?: string | null;
  /** 仓库是否 fork / 已归档（展开项才有） */
  fork?: boolean;
  archived?: boolean;
}

/** 组织/用户主页展开汇总，预览顶部按 owner 显示一行统计 */
interface AddOwnerSummary {
  input: string;
  owner: string;
  kind: "org" | "user" | null;
  /** API 返回的公开仓库总数（过滤前） */
  total: number;
  /** 过滤后参与添加的仓库数 */
  matched: number;
  added: number;
  listed: number;
  backed: number;
  /** 因私有/禁用/fork/归档被跳过的数量 */
  skipped: number;
  /** 达到分页上限，列表可能不完整 */
  truncated: boolean;
  error?: string;
}

interface AddPlan {
  items: AddPreviewItem[];
  /** 需要追加到 repos.txt 的行 */
  newLines: string[];
  owners: AddOwnerSummary[];
}

interface AddPlanOptions {
  /** 是否包含 fork 仓库（默认包含） */
  includeForks?: boolean;
  /** 是否包含已归档仓库（默认包含） */
  includeArchived?: boolean;
}

/**
 * 解析粘贴进「添加仓库」对话框的文本（一行一个链接），规划要写入清单的条目。
 * 已有的清单条目、已备份的项目都不重复写；同一批里重复的只取第一个。
 * 组织/用户主页会先展开成该 owner 下的全部公开仓库，再逐条去重。
 */
async function planAddRepos(text: string, options: AddPlanOptions = {}): Promise<AddPlan> {
  const includeForks = options.includeForks !== false;
  const includeArchived = options.includeArchived !== false;
  const listed = new Set(parseReposFile(REPOS_FILE).map((t) => sourceKey(t)));
  const backed = new Set<string>();
  for (const dir of findProjectDirsAny(ROOT_DIR, BACKUP_DIR)) {
    try {
      const meta = readMeta(dir);
      if (meta) backed.add(sourceKey(meta.id));
    } catch {
      /* 损坏目录只影响「已备份」判断，不阻塞添加 */
    }
  }

  const items: AddPreviewItem[] = [];
  const newLines: string[] = [];
  const owners: AddOwnerSummary[] = [];
  const seen = new Set<string>();

  /** 把一个具体仓库加入预览；返回它的去重状态 */
  const pushRepo = (line: string, src: SourceRef, extra: Partial<AddPreviewItem> = {}): AddStatus => {
    const key = sourceKey(src);
    const base = { input: line, line, key, name: sourceLabel(src), kind: src.kind, ...extra };
    if (seen.has(key) || listed.has(key)) {
      items.push({ ...base, status: "exists" });
      return "exists";
    }
    if (backed.has(key)) {
      items.push({ ...base, status: "backed" });
      return "backed";
    }
    seen.add(key);
    newLines.push(line);
    items.push({ ...base, status: "new" });
    return "new";
  };

  for (const raw of text.split(/\r?\n/)) {
    const input = raw.trim();
    if (!input || input.startsWith("#")) continue;

    // 组织/用户主页：展开成该 owner 的公开仓库
    const ownerRef = parseOwnerRef(input);
    if (ownerRef) {
      const summary: AddOwnerSummary = {
        input,
        owner: ownerRef.owner,
        kind: null,
        total: 0,
        matched: 0,
        added: 0,
        listed: 0,
        backed: 0,
        skipped: 0,
        truncated: false,
      };
      try {
        const data = await getOwnerRepos(ownerRef.owner);
        summary.kind = data.kind;
        summary.total = data.repos.length;
        summary.truncated = data.truncated;
        for (const repo of data.repos) {
          if (repo.private || repo.disabled) {
            summary.skipped++;
            continue;
          }
          if (!includeForks && repo.fork) {
            summary.skipped++;
            continue;
          }
          if (!includeArchived && repo.archived) {
            summary.skipped++;
            continue;
          }
          // 用 API 返回的规范全名再走一次本地解析，保证写入 repos.txt 的行格式一致
          const src = parseSource(repo.full_name);
          if (!src) {
            summary.skipped++;
            continue;
          }
          summary.matched++;
          const status = pushRepo(repo.full_name, src, {
            via: ownerRef.owner,
            fork: repo.fork,
            archived: repo.archived,
          });
          if (status === "new") summary.added++;
          else if (status === "exists") summary.listed++;
          else summary.backed++;
        }
      } catch (err) {
        summary.error = err instanceof Error ? err.message : String(err);
      }
      owners.push(summary);
      continue;
    }

    const src = parseSource(input);
    if (!src) {
      items.push({
        input,
        line: null,
        key: null,
        name: null,
        kind: null,
        status: "invalid",
        error: "无法识别为 GitHub 项目、组织/用户主页或 git 地址",
      });
      continue;
    }
    const key = sourceKey(src);
    const line = src.kind === "github" ? `${src.owner}/${src.repo}` : src.gitUrl;
    if (!line) {
      items.push({
        input,
        line: null,
        key,
        name: null,
        kind: null,
        status: "invalid",
        error: "无法得到可用的 git 地址",
      });
      continue;
    }
    pushRepo(line, src);
  }

  return { items, newLines, owners };
}

/** 原子追加若干行到 repos.txt，沿用文件现有的换行风格 */
function appendReposLines(lines: string[]): void {
  const current = existsSync(REPOS_FILE) ? readFileSync(REPOS_FILE, "utf8") : "";
  const eol = current.includes("\r\n") ? "\r\n" : "\n";
  let text = current;
  if (text && !text.endsWith("\n")) text += eol;
  text += lines.join(eol) + eol;
  const tmp = `${REPOS_FILE}.tmp`;
  writeFileSync(tmp, text, "utf8");
  rmSync(REPOS_FILE, { force: true });
  renameSync(tmp, REPOS_FILE);
}

// ---------------------------------------------------------------- README 预览

const README_MAX_BYTES = 256 * 1024;

/** README 文件名排序：README.md 优先，其次其他 markdown/rst/txt/adoc */
function readmeRank(name: string): number {
  const lower = name.toLowerCase();
  if (lower === "readme.md") return 0;
  if (lower === "readme.markdown") return 1;
  if (lower === "readme.rst") return 2;
  if (lower === "readme.txt") return 3;
  if (lower === "readme.adoc") return 4;
  if (lower === "readme") return 5;
  if (lower.endsWith(".md")) return 6;
  if (lower.endsWith(".markdown")) return 7;
  if (lower.endsWith(".rst")) return 8;
  if (lower.endsWith(".txt")) return 9;
  if (lower.endsWith(".adoc")) return 10;
  return 11;
}

/** 在项目目录里找 README：优先 code/ 工作区，其次项目根目录；只认 README 类文件名 */
function findReadme(dir: string): string | null {
  for (const base of [join(dir, "code"), dir]) {
    if (!existsSync(base)) continue;
    try {
      if (!statSync(base).isDirectory()) continue;
    } catch {
      continue;
    }
    let names: string[];
    try {
      names = readdirSync(base);
    } catch {
      continue;
    }
    const hits: Array<{ name: string; file: string }> = [];
    for (const name of names) {
      if (!/^readme([._-].*)?$/i.test(name)) continue;
      const file = join(base, name);
      try {
        if (statSync(file).isFile()) hits.push({ name, file });
      } catch {
        /* 无权限/坏链接，跳过 */
      }
    }
    if (hits.length === 0) continue;
    hits.sort((a, b) => readmeRank(a.name) - readmeRank(b.name) || a.name.localeCompare(b.name));
    return hits[0].file;
  }
  return null;
}

/** 只读文件开头一段，避免超大 README 把内存打满 */
function readHead(file: string, maxBytes: number): { text: string; size: number; truncated: boolean } {
  const size = statSync(file).size;
  const len = Math.min(size, maxBytes);
  const buf = Buffer.alloc(len);
  const fd = openSync(file, "r");
  try {
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    return {
      text: buf.subarray(0, off).toString("utf8").replace(/^\uFEFF/, ""),
      size,
      truncated: size > maxBytes,
    };
  } finally {
    closeSync(fd);
  }
}

// ---------------------------------------------------------------- git 详情查询

const GIT_INFO_TTL = 15_000;
const GIT_INFO_MAX = 200;
const gitInfoCache = new Map<string, { at: number; value: GitHistoryInfo }>();
let gitQueryActive = 0;
const gitQueryQueue: (() => void)[] = [];

/** 同一时刻最多 4 个 git 只读查询，避免开窗瞬间打满磁盘 */
async function withGitSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (gitQueryActive >= 4) {
    await new Promise<void>((resolve) => gitQueryQueue.push(resolve));
  }
  gitQueryActive++;
  try {
    return await fn();
  } finally {
    gitQueryActive--;
    gitQueryQueue.shift()?.();
  }
}

// ---------------------------------------------------------------- HTTP

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

function parseRunQuery(
  url: URL,
): { cmd: string; only: string[]; groups: string[]; opts: RunOptions } | { error: string } {
  const cmd = url.searchParams.get("cmd") ?? "sync";
  if (!["sync", "new", "verify", "freeze", "unfreeze"].includes(cmd)) return { error: `未知命令：${cmd}` };
  const only = (url.searchParams.get("only") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const item of only) {
    if (!parseSource(item)) return { error: `--only 参数不合法：${item}` };
  }
  const groups = (url.searchParams.get("group") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  for (const group of groups) {
    if (group === UNGROUPED_LABEL) continue;
    if (!normalizeGroupName(group)) return { error: `--group 名称不合法：${group}` };
  }
  const flag = (key: string, fallback: boolean): boolean => {
    const v = url.searchParams.get(key);
    return v === null ? fallback : v === "1";
  };
  const concNum = Number(url.searchParams.get("concurrency") ?? "");
  const concurrency = Number.isInteger(concNum) && concNum >= 1 && concNum <= 8 ? concNum : 8;
  const opts: RunOptions = {
    code: flag("code", true),
    wiki: flag("wiki", true),
    release: flag("release", true),
    lfs: flag("lfs", true),
    hash: flag("hash", true),
    deep: flag("deep", false),
    force: flag("force", false),
    allowIncomplete: flag("allowIncomplete", false),
    concurrency,
  };
  return { cmd, only, groups, opts };
}

function handleRequest(req: Request): Response | Promise<Response> {
  const url = new URL(req.url);
  const path = url.pathname;

  if (path === "/" || path === "/index.html") {
    if (!existsSync(UI_FILE)) return new Response("缺少 ui.html", { status: 500 });
    return new Response(Bun.file(UI_FILE), {
      headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
    });
  }

  if (path === "/api/projects") return json(listProjects());

  if (path === "/api/state") {
    return json({
      running: Boolean(current?.running),
      run: current
        ? {
            id: current.id,
            cmd: current.cmd,
            only: current.only,
            groups: current.groups,
            startedAt: new Date(current.startedAt).toISOString(),
            elapsedMs: Date.now() - current.startedAt,
          }
        : null,
      lastResult,
      // 前端据此判断服务端是否支持新按钮；旧进程没有该字段，刷新页面后会提示重启
      features: { forceFreeze: true, orgExpand: true },
    });
  }

  if (path === "/api/run") {
    // 页面刷新后接续正在跑的任务：回放缓冲，不再起新进程
    if (url.searchParams.get("attach") === "1") {
      if (!current) return json({ ok: false, error: "没有可接续的任务" }, 404);
      return runEventResponse(current);
    }
    if (current?.running) return json({ ok: false, error: "已有任务在运行，请等它结束或先点「停止」。" }, 409);
    const parsed = parseRunQuery(url);
    if ("error" in parsed) return json({ ok: false, error: parsed.error }, 400);
    current = startRun(parsed.cmd, parsed.only, parsed.groups, parsed.opts);
    return runEventResponse(current);
  }

  if (path === "/api/stop") {
    if (req.method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
    if (!current?.running) return json({ ok: false, error: "当前没有正在运行的任务。" });
    current.stopped = true;
    current.proc?.kill();
    return json({ ok: true });
  }

  if (path === "/api/groups") {
    if (req.method === "GET") {
      const { groups, error } = loadGroupsSafe(ROOT_DIR);
      return json({ ok: true, groups: groupNames(groups), assignments: groups.assignments, error });
    }
    if (req.method === "POST") {
      return (async () => {
        const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;
        if (!body || typeof body.op !== "string") return json({ ok: false, error: "缺少 op 字段" }, 400);
        try {
          let changed = 0;
          if (body.op === "assign") {
            const keys = Array.isArray(body.keys) ? body.keys.filter((k): k is string => typeof k === "string") : [];
            if (keys.length === 0) return json({ ok: false, error: "缺少 keys" }, 400);
            const raw = body.group;
            let group: string | null = null;
            if (typeof raw === "string" && raw.trim() !== "") {
              const check = validateGroupName(raw);
              if (!check.ok) return json({ ok: false, error: check.error }, 400);
              group = check.name;
            } else if (raw !== null && raw !== undefined && raw !== "") {
              return json({ ok: false, error: "group 字段不合法" }, 400);
            }
            changed = assignGroup(ROOT_DIR, keys, group);
          } else if (body.op === "rename") {
            const from = typeof body.from === "string" ? body.from : "";
            const to = typeof body.to === "string" ? body.to : "";
            if (!from.trim() || !to.trim()) return json({ ok: false, error: "缺少 from/to" }, 400);
            changed = renameGroup(ROOT_DIR, from, to);
          } else if (body.op === "delete") {
            const name = typeof body.name === "string" ? body.name : "";
            if (!name.trim()) return json({ ok: false, error: "缺少 name" }, 400);
            changed = removeGroup(ROOT_DIR, name);
          } else {
            return json({ ok: false, error: `未知操作：${body.op}` }, 400);
          }
          const next = loadGroupsSafe(ROOT_DIR);
          return json({
            ok: true,
            changed,
            groups: groupNames(next.groups),
            assignments: next.groups.assignments,
            error: next.error,
          });
        } catch (err) {
          return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 400);
        }
      })();
    }
    return json({ ok: false, error: "不支持的方法" }, 405);
  }

  if (path === "/api/repos") {
    if (req.method === "GET") return json(readReposFile());
    if (req.method === "POST") {
      return (async () => {
        const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
        if (typeof body?.text !== "string") return json({ ok: false, error: "缺少 text 字段" }, 400);
        return json(saveReposText(body.text));
      })();
    }
    return json({ ok: false, error: "不支持的方法" }, 405);
  }

  if (path === "/api/repos/add") {
    if (req.method !== "POST") return json({ ok: false, error: "请用 POST" }, 405);
    return (async () => {
      const body = (await req.json().catch(() => null)) as
        | { text?: unknown; dryRun?: unknown; group?: unknown; includeForks?: unknown; includeArchived?: unknown }
        | null;
      if (typeof body?.text !== "string") return json({ ok: false, error: "缺少 text 字段" }, 400);
      let group: string | null = null;
      if (typeof body.group === "string" && body.group.trim() !== "") {
        const check = validateGroupName(body.group);
        if (!check.ok) return json({ ok: false, error: check.error }, 400);
        group = check.name;
      } else if (body.group !== undefined && body.group !== null && body.group !== "") {
        return json({ ok: false, error: "group 字段不合法" }, 400);
      }
      const plan = await planAddRepos(body.text, {
        includeForks: body.includeForks !== false,
        includeArchived: body.includeArchived !== false,
      });
      // dryRun：对话框实时预览，只解析不落盘
      if (body.dryRun === true) return json({ ok: true, dryRun: true, ...plan });
      if (plan.newLines.length === 0) return json({ ok: true, added: [], ...plan });
      try {
        appendReposLines(plan.newLines);
        // 新条目顺带归组；已有条目不会被这里改动
        if (group) {
          const keys = plan.items
            .filter((item) => item.status === "new" && item.key)
            .map((item) => item.key as string);
          assignGroup(ROOT_DIR, keys, group);
        }
      } catch (err) {
        return json(
          { ok: false, error: `写入 repos.txt 失败：${err instanceof Error ? err.message : String(err)}` },
          500,
        );
      }
      // 同步任务启动时已读过清单，运行中添加的条目不会进当前这轮
      const note = current?.running ? "当前任务已读取过清单，新条目下一轮生效" : "";
      return json({ ok: true, added: plan.newLines, note, ...plan });
    })();
  }

  if (path === "/api/git-info") {
    return (async () => {
      if (req.method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
      const dirRaw = url.searchParams.get("dir") ?? "";
      if (!dirRaw) return json({ ok: false, error: "缺少 dir" }, 400);
      const dir = resolve(dirRaw);
      if (!isInside(ROOT_DIR, dir) && !isInside(BACKUP_DIR, dir)) return json({ ok: false, error: "只能查询备份根目录内的项目" }, 400);
      if (!existsSync(join(dir, "meta.json"))) return json({ ok: false, error: "项目不存在" }, 404);
      const repoDir = join(dir, "code");
      if (!existsSync(repoDir)) return json({ ok: false, error: "该项目还没有代码备份（code 目录不存在）" }, 404);
      const ref = url.searchParams.get("ref");
      const limitRaw = Number(url.searchParams.get("limit") ?? "30");
      const skipRaw = Number(url.searchParams.get("skip") ?? "0");
      const limit = Number.isFinite(limitRaw) ? Math.min(100, Math.max(1, Math.floor(limitRaw))) : 30;
      const skip = Number.isFinite(skipRaw) ? Math.max(0, Math.floor(skipRaw)) : 0;
      const key = `${dir}|${ref ?? ""}|${limit}|${skip}`;
      const hit = gitInfoCache.get(key);
      if (hit && Date.now() - hit.at < GIT_INFO_TTL) return json({ ok: true, cached: true, ...hit.value });
      try {
        const value = await withGitSlot(() => inspectGitHistory(repoDir, { ref, limit, skip }));
        gitInfoCache.set(key, { at: Date.now(), value });
        if (gitInfoCache.size > GIT_INFO_MAX) {
          const oldest = [...gitInfoCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
          if (oldest) gitInfoCache.delete(oldest[0]);
        }
        return json({ ok: true, ...value });
      } catch (err) {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
      }
    })();
  }

  if (path === "/api/readme") {
    if (req.method !== "GET") return json({ ok: false, error: "请用 GET" }, 405);
    const target = url.searchParams.get("path") ?? "";
    if (!target) return json({ ok: false, error: "缺少 path" }, 400);
    if (!isInside(ROOT_DIR, target) && !isInside(BACKUP_DIR, target)) return json({ ok: false, error: "只能读取备份根目录内的项目" }, 400);
    if (!existsSync(target)) return json({ ok: false, error: "项目目录不存在" }, 404);
    try {
      if (!statSync(target).isDirectory()) return json({ ok: false, error: "不是目录" }, 400);
    } catch {
      return json({ ok: false, error: "无法访问项目目录" }, 400);
    }
    const file = findReadme(target);
    if (!file) {
      return json({ ok: false, error: "未找到 README（code/ 下没有 README.md / README.rst / README.txt 等）" }, 404);
    }
    try {
      const { text, size, truncated } = readHead(file, README_MAX_BYTES);
      return json({ ok: true, name: basename(file), size, truncated, text });
    } catch (err) {
      return json({ ok: false, error: `读取失败：${err instanceof Error ? err.message : String(err)}` }, 500);
    }
  }

  if (path === "/api/open") {
    const target = url.searchParams.get("path") ?? "";
    if (!target || !existsSync(target)) return json({ ok: false, error: "路径不存在" }, 400);
    if (!isInside(ROOT_DIR, target) && !isInside(BACKUP_DIR, target)) return json({ ok: false, error: "只能打开备份根目录内的路径" }, 400);
    if (!statSync(target).isDirectory()) return json({ ok: false, error: "不是目录" }, 400);
    try {
      Bun.spawn(["explorer.exe", resolve(target)], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
      return json({ ok: true });
    } catch (err) {
      return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
    }
  }

  return new Response("Not Found", { status: 404 });
}

// ---------------------------------------------------------------- 启动

function argValue(name: string): string | null {
  const i = process.argv.indexOf(name);
  return i >= 0 ? (process.argv[i + 1] ?? null) : null;
}

const explicitPort = argValue("--port") ?? process.env.GB_UI_PORT ?? null;
const basePort = Number(explicitPort ?? 39471);
const openBrowser = !process.argv.includes("--no-open") && process.env.GB_NO_OPEN !== "1";

let server: ReturnType<typeof Bun.serve> | null = null;
for (let p = basePort; p < basePort + 5; p++) {
  try {
    server = Bun.serve({
      port: p,
      hostname: HOST,
      idleTimeout: 255,
      fetch: handleRequest,
      error(err) {
        return json({ ok: false, error: err instanceof Error ? err.message : String(err) }, 500);
      },
    });
    break;
  } catch (err) {
    if (p === basePort + 4) {
      console.error(`无法监听 ${HOST}:${basePort}~${basePort + 4}：${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }
}

const url = `http://${HOST}:${server!.port}`;
console.log(`代码仓库备份控制台已启动：${url}`);
console.log(`  根目录：${ROOT_DIR}`);
console.log(`  备份目录：${BACKUP_DIR}`);
console.log(`  token：${TOKEN_LOADED ? "已加载" : "未加载（匿名 API 限 60 次/小时）"}`);
console.log("  按 Ctrl+C 结束服务（关闭窗口不影响已完成的备份）");

if (openBrowser && process.platform === "win32") {
  try {
    Bun.spawn(["cmd", "/c", "start", "", url], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
  } catch {
    /* 打不开浏览器不影响服务 */
  }
}

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    console.log("\n已停止服务。");
    current?.proc?.kill();
    server?.stop(true);
    process.exit(0);
  });
}
