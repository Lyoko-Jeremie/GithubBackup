/**
 * git 操作封装：clone / fetch / 对齐工作区 / submodule / LFS。
 *
 * 设计要点：
 * 1. 备份语义是「只增不删」：fetch 不带 --prune，远程删掉的分支/tag 本地保留。
 * 2. 每次 fetch 前后对比 refs，把被覆盖/删除的旧引用写进 refs/backup/<时间戳>/，
 *    即使用户 force-push 或移动 tag，旧提交也不会被 gc。
 * 3. 所有 git 调用禁用交互式凭据提示，避免脚本卡死或弹窗。
 * 4. clone 使用 --no-checkout，工作区由 checkoutBranch 单独处理：
 *    Windows 不允许的文件名（如 wiki 里的 `C-API:-x.md`）不会导致整个仓库失败，
 *    index 与对象库保持完整，只跳过无法落盘的文件。
 */

import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { log, StreamWriter } from "./log.ts";
import { isWindowsSafePath } from "./paths.ts";
import type { CodeRecord, StageStatus, SubmoduleRecord } from "./types.ts";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface GitOptions {
  cwd?: string;
  token?: string | null;
  timeoutMs?: number;
  /** 是否把输出实时打印到控制台（clone/fetch 等长任务用） */
  progress?: boolean;
  /** 传给子进程 stdin 的内容 */
  input?: string;
}

/** 所有 git 调用公共参数 */
const COMMON_ARGS = [
  "-c",
  "core.longpaths=true",
  "-c",
  "core.quotepath=false",
  "-c",
  "credential.helper=",
  "-c",
  "advice.detachedHead=false",
];

/**
 * 通过环境变量注入 http.extraheader，避免 token 出现在命令行/日志/进程参数里。
 * git >= 2.31 支持 GIT_CONFIG_COUNT 机制。
 */
export function gitAuthEnv(token: string | null): Record<string, string> {
  if (!token) return {};
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  return {
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "http.extraheader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${basic}`,
  };
}

/**
 * 把流的内容同时写到控制台与日志。
 *
 * 打印走 StreamWriter（并发时自动加 `[项目] ` 前缀，`\r` 进度按行首处理）；
 * 返回值保持原始文本，供调用方解析，不受前缀影响。
 */
async function tee(
  stream: ReadableStream<Uint8Array> | undefined | null,
  writer: StreamWriter,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let collected = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      if (text) {
        writer.push(text);
        collected += text;
      }
    }
    const tail = decoder.decode();
    if (tail) {
      writer.push(tail);
      collected += tail;
    }
  } catch {
    /* 流读取异常时保留已收集内容 */
  } finally {
    writer.flush();
  }
  return collected;
}

export async function git(args: string[], opts: GitOptions = {}): Promise<GitResult> {
  const full = [...COMMON_ARGS, ...args];
  log.debug(`git ${full.join(" ")}${opts.cwd ? `  (cwd=${opts.cwd})` : ""}`);

  const proc = Bun.spawn(["git", ...full], {
    cwd: opts.cwd,
    stdin: opts.input !== undefined ? "pipe" : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      ...gitAuthEnv(opts.token ?? null),
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      log.warn(`git 命令超时（${opts.timeoutMs}ms），终止进程：git ${args.slice(0, 3).join(" ")} ...`);
      try {
        proc.kill();
      } catch {
        /* ignore */
      }
    }, opts.timeoutMs);
  }

  const stdinTask =
    opts.input !== undefined
      ? (async () => {
          try {
            const sink = proc.stdin;
            if (sink) {
              sink.write(opts.input!);
              await sink.end();
            }
          } catch {
            /* 子进程提前退出时忽略 */
          }
        })()
      : Promise.resolve();

  let stdout = "";
  let stderr = "";
  if (opts.progress) {
    // 两路流各用一个 writer：进度行的「行首」状态不能互相污染
    [stdout, stderr] = await Promise.all([tee(proc.stdout, new StreamWriter()), tee(proc.stderr, new StreamWriter())]);
  } else {
    [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
  }
  await stdinTask;
  await proc.exited;
  if (timer) clearTimeout(timer);

  return { code: proc.exitCode ?? -1, stdout, stderr };
}

function assertOk(result: GitResult, what: string): void {
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-8).join("\n");
    throw new Error(`${what} 失败（exit ${result.code}）${detail ? `\n${detail}` : ""}`);
  }
}

/** 空目录可安全移除，非空则抛错，避免误删数据 */
function prepareCloneTarget(dir: string): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir);
  if (entries.length === 0) {
    rmSync(dir, { recursive: false });
    return;
  }
  throw new Error(`目标目录已存在且非空：${dir}（如确认可重建，请先手动移走）`);
}

export interface CloneOptions extends GitOptions {
  /** 项目目录（code/ 的父级） */
  projectDir: string;
}

export async function cloneRepo(
  repoDir: string,
  cloneUrl: string,
  opts: CloneOptions,
): Promise<void> {
  prepareCloneTarget(repoDir);
  // --no-checkout：先保证对象库与 index 完整，工作区由 checkoutBranch 负责。
  // 这样遇到 Windows 非法文件名时不会整体失败。
  const result = await git(
    ["clone", "--no-checkout", "--progress", "--origin", "origin", cloneUrl, repoDir],
    { cwd: opts.projectDir, token: opts.token, timeoutMs: opts.timeoutMs, progress: true },
  );
  assertOk(result, "git clone");
}

export interface FetchOptions extends GitOptions {
  /** 额外拉取 PR refs（体积可能很大） */
  withPrs?: boolean;
}

/** 记录当前所有 refs 的 sha */
async function snapshotRefs(repoDir: string): Promise<Map<string, string>> {
  const r = await git(
    ["for-each-ref", "--format=%(objectname) %(refname)", "refs/heads", "refs/remotes", "refs/tags"],
    { cwd: repoDir },
  );
  const map = new Map<string, string>();
  if (r.code !== 0) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const space = line.indexOf(" ");
    if (space < 0) continue;
    map.set(line.slice(space + 1), line.slice(0, space));
  }
  return map;
}

/** 把发生变化前的旧引用写进 refs/backup/<ts>/，保证旧对象不被回收 */
async function preserveChangedRefs(
  repoDir: string,
  before: Map<string, string>,
  after: Map<string, string>,
  stamp: string,
): Promise<number> {
  let saved = 0;
  for (const [ref, oldSha] of before) {
    const newSha = after.get(ref);
    if (newSha === oldSha) continue;
    const safe = ref.replace(/^refs\//, "").replace(/[^\w./-]/g, "_");
    const backupRef = `refs/backup/${stamp}/${safe}`;
    const r = await git(["update-ref", backupRef, oldSha], { cwd: repoDir });
    if (r.code === 0) saved++;
  }
  return saved;
}

export async function fetchRepo(repoDir: string, opts: FetchOptions): Promise<void> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const before = await snapshotRefs(repoDir);

  // --force 允许 tag 被远程移动时更新引用；不 prune，保留已删除的远程分支
  const result = await git(
    ["fetch", "origin", "--tags", "--force", "--progress"],
    { cwd: repoDir, token: opts.token, timeoutMs: opts.timeoutMs, progress: true },
  );
  assertOk(result, "git fetch");

  if (opts.withPrs) {
    const pr = await git(
      ["fetch", "origin", "--force", "+refs/pull/*/head:refs/remotes/origin/pr/*", "--progress"],
      { cwd: repoDir, token: opts.token, timeoutMs: opts.timeoutMs, progress: true },
    );
    if (pr.code !== 0) {
      log.warn(`拉取 PR refs 失败，忽略：${(pr.stderr || "").trim().split(/\r?\n/).slice(-1)[0] ?? ""}`);
    }
  }

  const after = await snapshotRefs(repoDir);
  const saved = await preserveChangedRefs(repoDir, before, after, stamp);
  if (saved > 0) {
    log.info(`已保留 ${saved} 个被覆盖/移动的旧引用到 refs/backup/${stamp}/`);
  }
}

export interface CheckoutResult {
  ok: boolean;
  /** 因文件系统限制未能检出的文件数（Windows 非法文件名等） */
  missing: number;
  error?: string;
}

/**
 * 把工作区对齐到 origin/<branch>。
 *
 * 正常时等价于 checkout -f；遇到 Windows 不允许的文件名（`:` `?` 等）导致
 * checkout 失败时，退化为「填充完整 index + 检出所有合法路径」，
 * 保证 git 对象库、引用与 index 完整，只有少数文件不在工作区。
 */
interface TreeEntry {
  mode: string;
  type: string;
  sha: string;
  path: string;
}

/**
 * 用 ls-tree 直接读取 tree。该命令只读对象库、不触碰工作区，
 * 因此不受 Windows 路径校验影响（read-tree/checkout 会校验并整体失败）。
 */
async function listTreeEntries(repoDir: string, treeish: string): Promise<TreeEntry[] | null> {
  const r = await git(["ls-tree", "-r", "-z", "--full-tree", treeish], { cwd: repoDir });
  if (r.code !== 0) return null;
  const entries: TreeEntry[] = [];
  for (const chunk of r.stdout.split("\0")) {
    if (!chunk) continue;
    const tab = chunk.indexOf("\t");
    if (tab < 0) continue;
    const meta = chunk.slice(0, tab).split(" ");
    const mode = meta[0];
    const type = meta[1];
    const sha = meta[2];
    if (!mode || !type || !sha) continue;
    entries.push({ mode, type, sha, path: chunk.slice(tab + 1) });
  }
  return entries;
}

/**
 * checkout 失败后的兜底：
 * 1. 用 ls-tree 的条目直接写 index（update-index -z --index-info），
 *    完全绕开 read-tree 的路径校验 —— index 保持完整，git status 干净，submodule 也能继续。
 * 2. 只对 Windows 合法的路径执行 checkout-index 落盘。
 * 3. 非法路径跳过并给出数量；其内容仍可从对象库用 `git show <ref>:<path>` 取出。
 */
async function fallbackCheckout(
  repoDir: string,
  branch: string,
  token: string | null,
): Promise<CheckoutResult> {
  const entries = await listTreeEntries(repoDir, branch);
  if (!entries || entries.length === 0) {
    return { ok: false, missing: 0, error: "无法读取 tree（ls-tree 失败），工作区未检出；git 对象库完整" };
  }

  // 1) 直接写 index。`X:` 开头的路径会被 Git 当作盘符拒绝（合法路径不受影响），
  //    因此这里允许非 0 退出，稍后用 ls-files 对比得到真正缺失的条目。
  const indexInfo = entries.map((e) => `${e.mode} ${e.sha}\t${e.path}\0`).join("");
  const ui = await git(["-c", "core.protectNTFS=false", "update-index", "-z", "--index-info"], {
    cwd: repoDir,
    input: indexInfo,
  });
  if (ui.code !== 0) log.debug(`update-index 报告 ${ui.code}（允许，按已写入部分继续）`);

  const lsIdx = await git(["ls-files", "-z"], { cwd: repoDir });
  const indexed = new Set(lsIdx.stdout.split("\0").filter(Boolean));

  const files = entries.filter((e) => e.mode !== "160000");
  const safe = files.filter((e) => isWindowsSafePath(e.path)).map((e) => e.path);
  const unsafe = files.filter((e) => !isWindowsSafePath(e.path));
  const notIndexed = unsafe.filter((e) => !indexed.has(e.path));

  // 2) 对「已进 index 但无法落盘」的路径标记 skip-worktree，避免 git status
  //    把它们显示成误删，也避免后续 checkout 反复报错。
  const skip = unsafe.filter((e) => indexed.has(e.path)).map((e) => e.path);
  for (let i = 0; i < skip.length; i += 100) {
    const batch = skip.slice(i, i + 100);
    const r = await git(
      ["-c", "core.protectNTFS=false", "update-index", "--skip-worktree", "--", ...batch],
      { cwd: repoDir },
    );
    if (r.code !== 0) log.debug(`skip-worktree 部分失败：exit ${r.code}`);
  }

  // 3) 只检出合法的普通文件。
  if (safe.length > 0) {
    const ci = await git(["checkout-index", "--stdin", "-f", "-z"], {
      cwd: repoDir,
      token,
      input: safe.join("\0") + "\0",
    });
    if (ci.code !== 0) {
      log.warn(`checkout-index 部分失败：${(ci.stderr || "").trim().split(/\r?\n/).slice(-3).join("\n")}`);
    }
  }

  const detail =
    unsafe.length > 0
      ? `工作区检出 ${safe.length} 个文件；${unsafe.length} 个文件路径在 Windows 上非法未落盘` +
        (notIndexed.length > 0
          ? `（其中 ${notIndexed.length} 个以盘符形式开头，Git 无法记入 index）`
          : "") +
        `；git 对象库完整，可用 git show <ref>:<文件> 查看内容`
      : `工作区已检出 ${safe.length} 个文件（checkout-index 兜底）`;
  return { ok: false, missing: unsafe.length, error: detail };
}

export async function checkoutBranch(
  repoDir: string,
  branch: string,
  token: string | null,
): Promise<CheckoutResult> {
  const remoteRef = `origin/${branch}`;
  const exists = await git(["rev-parse", "--verify", "--quiet", remoteRef], { cwd: repoDir });
  if (exists.code !== 0) {
    throw new Error(`远程不存在分支 ${branch}（可能已被删除或改名）`);
  }

  await git(["update-ref", `refs/heads/${branch}`, remoteRef], { cwd: repoDir, token });
  await git(["symbolic-ref", "HEAD", `refs/heads/${branch}`], { cwd: repoDir, token });

  const co = await git(["checkout", "-f", branch], { cwd: repoDir, token });
  if (co.code === 0) return { ok: true, missing: 0 };

  log.warn("工作区检出失败（常见于 Windows 不允许的文件名），改用手动索引 + 选择性检出");
  return fallbackCheckout(repoDir, branch, token);
}

/** 解析 .gitmodules 中的 path 列表 */
async function listSubmodulePaths(repoDir: string): Promise<string[]> {
  const r = await git(["config", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"], {
    cwd: repoDir,
  });
  if (r.code !== 0) return [];
  return r.stdout
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/).slice(1).join(" "))
    .filter(Boolean);
}

export async function syncSubmodules(repoDir: string, token: string | null): Promise<SubmoduleRecord> {
  if (!existsSync(join(repoDir, ".gitmodules"))) {
    return { status: "none", count: 0, failed: [], lastSyncAt: new Date().toISOString() };
  }
  const paths = await listSubmodulePaths(repoDir);

  await git(["submodule", "sync", "--recursive"], { cwd: repoDir, token });

  const update = await git(
    ["submodule", "update", "--init", "--recursive", "--progress"],
    { cwd: repoDir, token, progress: true },
  );

  if (update.code === 0) {
    return { status: "ok", count: paths.length, failed: [], lastSyncAt: new Date().toISOString() };
  }

  // 部分失败：列出仍未初始化的子模块
  const status = await git(["submodule", "status", "--recursive"], { cwd: repoDir });
  const failed: string[] = [];
  if (status.code === 0) {
    for (const line of status.stdout.split(/\r?\n/)) {
      // 以 '-' 开头表示未初始化
      const m = line.match(/^\s*-([0-9a-f]+)\s+(\S+)/);
      if (m) failed.push(m[2]);
    }
  }
  const tail = (update.stderr || update.stdout).trim().split(/\r?\n/).slice(-3).join("\n");
  log.warn(`部分 submodule 更新失败（${failed.length}/${paths.length}）：${failed.join(", ") || tail}`);
  return {
    status: failed.length > 0 ? "partial" : "error",
    count: paths.length,
    failed,
    lastSyncAt: new Date().toISOString(),
  };
}

export interface LfsResult {
  used: boolean;
  status: StageStatus;
  error?: string;
}

export async function syncLfs(repoDir: string): Promise<LfsResult> {
  const ls = await git(["lfs", "ls-files", "--all"], { cwd: repoDir });
  if (ls.code !== 0) {
    return { used: false, status: "skipped", error: "git-lfs 不可用或仓库不受支持" };
  }
  const files = ls.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (files.length === 0) return { used: false, status: "none" };

  log.info(`检测到 ${files.length} 个 LFS 文件，开始拉取对象…`);
  const fetch = await git(["lfs", "fetch", "--all", "--prune"], { cwd: repoDir, progress: true });
  if (fetch.code !== 0) {
    return {
      used: true,
      status: "error",
      error: (fetch.stderr || fetch.stdout).trim().split(/\r?\n/).slice(-3).join("\n"),
    };
  }
  const checkout = await git(["lfs", "checkout"], { cwd: repoDir, progress: true });
  if (checkout.code !== 0) {
    return {
      used: true,
      status: "partial",
      error: (checkout.stderr || checkout.stdout).trim().split(/\r?\n/).slice(-3).join("\n"),
    };
  }
  return { used: true, status: "ok" };
}

/** 读取当前 HEAD（无提交时返回 null） */
export async function getHead(repoDir: string): Promise<string | null> {
  const r = await git(["rev-parse", "HEAD"], { cwd: repoDir });
  return r.code === 0 ? r.stdout.trim() || null : null;
}

/**
 * 明确绑定某个仓库的 .git，防止 .git 损坏时 git 向上发现到父级仓库
 * （备份根目录本身常常也是一个 git 仓库，否则会校验错对象）。
 */
export function repoGitArgs(repoDir: string): string[] {
  const dir = repoDir.replace(/\\/g, "/");
  return [`--git-dir=${dir}/.git`, `--work-tree=${dir}`];
}

/** 探测默认分支：origin/HEAD 优先，其次本地 HEAD 指向的分支 */
export async function detectDefaultBranch(repoDir: string): Promise<string | null> {
  const remote = await git(["rev-parse", "--abbrev-ref", "origin/HEAD"], { cwd: repoDir });
  if (remote.code === 0) {
    const b = remote.stdout.trim().replace(/^origin\//, "");
    if (b && b !== "HEAD") return b;
  }
  const local = await git(["symbolic-ref", "--short", "HEAD"], { cwd: repoDir });
  return local.code === 0 ? local.stdout.trim() || null : null;
}

/** 把旧 HEAD 固定到 refs/backup/ 下，避免被 gc */
export async function pinHead(repoDir: string, sha: string, stamp: string): Promise<void> {
  const safe = stamp.replace(/[^\w.-]/g, "-");
  await git(["update-ref", `refs/backup/head-${safe}`, sha], { cwd: repoDir });
}

export interface RepoInfo {
  head: string | null;
  headDate: string | null;
  defaultBranch: string | null;
  branches: number;
  tags: number;
  sizePackKb: number;
}

export async function inspectRepo(repoDir: string): Promise<RepoInfo> {
  const info: RepoInfo = {
    head: null,
    headDate: null,
    defaultBranch: null,
    branches: 0,
    tags: 0,
    sizePackKb: 0,
  };

  const head = await git(["rev-parse", "HEAD"], { cwd: repoDir });
  if (head.code === 0) info.head = head.stdout.trim() || null;

  if (info.head) {
    const date = await git(["log", "-1", "--format=%cI", "HEAD"], { cwd: repoDir });
    if (date.code === 0) info.headDate = date.stdout.trim() || null;
  }

  const branch = await git(["symbolic-ref", "--short", "HEAD"], { cwd: repoDir });
  if (branch.code === 0) info.defaultBranch = branch.stdout.trim() || null;

  const refs = await git(
    ["for-each-ref", "--format=%(refname)", "refs/remotes/origin", "refs/heads"],
    { cwd: repoDir },
  );
  if (refs.code === 0) {
    const names = refs.stdout.split(/\r?\n/).filter(Boolean);
    info.branches = names.filter((n) => !n.endsWith("/HEAD")).length;
  }

  const tags = await git(["tag", "--list"], { cwd: repoDir });
  if (tags.code === 0) info.tags = tags.stdout.split(/\r?\n/).filter(Boolean).length;

  const objects = await git(["count-objects", "-v"], { cwd: repoDir });
  if (objects.code === 0) {
    const m = objects.stdout.match(/^size-pack:\s*(\d+)/m);
    if (m) info.sizePackKb = Number(m[1]);
  }

  return info;
}

/** 组装 CodeRecord */
export function toCodeRecord(info: RepoInfo, lfs: LfsResult, status: StageStatus): CodeRecord {
  return {
    status,
    head: info.head,
    headDate: info.headDate,
    defaultBranch: info.defaultBranch,
    branches: info.branches,
    tags: info.tags,
    sizePackKb: info.sizePackKb,
    lfs,
    lastSyncAt: new Date().toISOString(),
  };
}
