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

import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { log, StreamWriter } from "./log.ts";
import { parseTransferSpeed, recordTransferSpeed } from "./netspeed.ts";
import { isWindowsSafePath } from "./paths.ts";
import type { CodeRecord, RefRewrite, StageStatus, SubmoduleRecord } from "./types.ts";

export interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
  /** 是否因 timeoutMs 被本工具主动终止（未完成） */
  timedOut?: boolean;
}

/** 本次运行的时间预算用尽：已完成的段落已落盘，下次可继续 */
export class BudgetExceededError extends Error {
  constructor(message = "已达到本次运行的时间预算，已完成部分已保留，可再次运行继续") {
    super(message);
    this.name = "BudgetExceededError";
  }
}

/** 远程仓库是空的（没有任何分支/tag）：git fetch 会静默 exit 1，重试无意义 */
export class EmptyRepositoryError extends Error {
  constructor(message = "远程仓库为空（没有任何分支或 tag）") {
    super(message);
    this.name = "EmptyRepositoryError";
  }
}

interface GitOptions {
  cwd?: string;
  token?: string | null;
  /** 只给这些 URL 前缀挂 token（子模块跨主机时用）；省略=所有请求都挂 */
  tokenHosts?: string[];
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
  // 弱网假死检测：连续 120 秒低于 1KB/s 视为连接已死，让 git 自己失败并重试，
  // 避免一个 fetch 无限挂住（正常弱网几十 KB/s 不受影响）
  "-c",
  "http.lowSpeedLimit=1000",
  "-c",
  "http.lowSpeedTime=120",
  // 禁用自动 gc：备份依赖 refs/backup/ 保旧提交，不依赖 gc；而 fetch 后自动 gc
  // 在超大仓库上耗时不可控，后台 gc 还会与下一次 fetch 撞锁。需要整理时手动执行。
  "-c",
  "gc.auto=0",
  "-c",
  "maintenance.auto=false",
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
 * 只对指定 URL 前缀挂 Authorization 头（Git 支持 http.<url>.extraheader）。
 * 子模块可能指向任意主机：把 GitHub token 发给 gitlab.freedesktop.org /
 * chromium.googlesource.com 会被当成错误凭据（400/401），必须按主机限定。
 */
export function gitAuthEnvScoped(token: string | null, urlPrefixes: string[]): Record<string, string> {
  if (!token || urlPrefixes.length === 0) return {};
  const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");
  const env: Record<string, string> = { GIT_CONFIG_COUNT: String(urlPrefixes.length) };
  urlPrefixes.forEach((prefix, i) => {
    env[`GIT_CONFIG_KEY_${i}`] = `http.${prefix}.extraheader`;
    env[`GIT_CONFIG_VALUE_${i}`] = `Authorization: Basic ${basic}`;
  });
  return env;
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
      ...(opts.tokenHosts && opts.tokenHosts.length > 0
        ? gitAuthEnvScoped(opts.token ?? null, opts.tokenHosts)
        : gitAuthEnv(opts.token ?? null)),
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  if (opts.timeoutMs && opts.timeoutMs > 0) {
    timer = setTimeout(() => {
      timedOut = true;
      log.warn(`git 命令超时（${opts.timeoutMs}ms），终止进程：git ${args.slice(0, 3).join(" ")} ...`);
      // Windows 上 git 会派生子进程（git-remote-https/curl），只杀父进程会留下孤儿并
      // 一直占着管道，导致读取永远不结束。用 taskkill /T 杀整棵进程树。
      try {
        if (process.platform === "win32") {
          Bun.spawnSync(["taskkill", "/PID", String(proc.pid), "/T", "/F"], {
            stdout: "ignore",
            stderr: "ignore",
          });
        } else {
          proc.kill("SIGKILL");
        }
      } catch {
        /* ignore */
      }
      try {
        proc.kill("SIGKILL");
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

  return { code: proc.exitCode ?? -1, stdout, stderr, timedOut };
}

function assertOk(result: GitResult, what: string): void {
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split(/\r?\n/).slice(-8).join("\n");
    throw new Error(`${what} 失败（exit ${result.code}）${detail ? `\n${detail}` : ""}`);
  }
}

/**
 * 准备 clone 目标目录。
 * - 已有 .git：视为上次中断的半成品，直接复用（渐进式 fetch 会接着拉）
 * - 空目录：删除后重建
 * - 非空且无 .git：报错，避免误删用户数据
 */
function prepareCloneTarget(dir: string): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir);
  if (entries.length === 0) {
    rmSync(dir, { recursive: false });
    return;
  }
  if (existsSync(join(dir, ".git"))) return;
  throw new Error(`目标目录已存在且非空：${dir}（如确认可重建，请先手动移走）`);
}

type ObjectFormat = "sha1" | "sha256";

/**
 * 探测远端仓库的对象哈希格式。
 *
 * git 的 ls-remote 只给出 ref 的哈希，长度即对象格式：sha1=40 位，sha256=64 位。
 * 网络失败或远端为空（没有任何 ref）时无法判断，返回 null（调用方按默认 sha1 走）。
 */
async function detectRemoteObjectFormat(
  url: string,
  token: string | null,
  tokenHosts?: string[],
): Promise<ObjectFormat | null> {
  const r = await git(["ls-remote", url], { token, tokenHosts });
  if (r.code !== 0) return null;
  for (const line of r.stdout.split(/\r?\n/)) {
    // 输出格式：<sha>\t<ref>；peeled tag 的 ^{} 行同样适用
    const m = /^([0-9a-f]{40}|[0-9a-f]{64})[ \t]/.exec(line);
    if (m) return m[1].length === 64 ? "sha256" : "sha1";
  }
  return null;
}

/** 本地仓库当前的对象格式（git < 2.29 没有该命令时按 sha1 处理） */
async function repoObjectFormat(repoDir: string): Promise<ObjectFormat> {
  const r = await git(["rev-parse", "--show-object-format"], { cwd: repoDir });
  return r.code === 0 && r.stdout.trim() === "sha256" ? "sha256" : "sha1";
}

/** 按指定对象格式初始化空仓库并绑定 origin（不下载对象） */
async function initRepoWithFormat(repoDir: string, cloneUrl: string, format: ObjectFormat): Promise<void> {
  mkdirSync(repoDir, { recursive: true });
  const args = ["init", "-q"];
  if (format === "sha256") args.push("--object-format=sha256");
  assertOk(await git(args, { cwd: repoDir }), "git init");
  assertOk(await git(["remote", "add", "origin", cloneUrl], { cwd: repoDir }), "git remote add origin");
  await git(["config", "remote.origin.fetch", HEAD_REFSPEC], { cwd: repoDir });
}

/**
 * 初始化空仓库并绑定 origin（不下载对象）。
 *
 * 注意：git init 默认固定为 sha1，而 git clone 会自动跟随远端的对象格式。
 * 对 SHA-256 仓库（GitHub 新仓库可选）若按 sha1 init，第一次 fetch 就会
 * 直接报 "mismatched algorithms: client sha1; server sha256"，重试也不会成功。
 * 因此这里先探测远端 ref 的哈希长度再决定 init 参数；探测失败按 sha1 走，
 * 后续 fetch 阶段仍有兜底重建（见 fetchProgressive 的 !hasRefs 分支）。
 */
async function initRepo(
  repoDir: string,
  cloneUrl: string,
  opts: { token?: string | null; tokenHosts?: string[] } = {},
): Promise<void> {
  const format = (await detectRemoteObjectFormat(cloneUrl, opts.token ?? null, opts.tokenHosts)) ?? "sha1";
  if (format === "sha256") log.info("远端仓库使用 SHA-256 对象格式，按 sha256 初始化本地仓库");
  await initRepoWithFormat(repoDir, cloneUrl, format);
}

/**
 * 本地空仓库与远端对象格式不一致时原地重建 .git。
 * 只允许在没有任何引用/提交时执行；已有备份对象时拒绝，避免静默丢数据。
 */
async function rebuildRepoWithFormat(repoDir: string, format: ObjectFormat): Promise<void> {
  const originRes = await git(["remote", "get-url", "origin"], { cwd: repoDir });
  const origin = originRes.code === 0 ? originRes.stdout.trim() : "";
  if (!origin) throw new Error("对象格式不一致，且无法读取 origin 地址，不能自动重建仓库");
  const refs = await git(["for-each-ref", "--format=%(refname)"], { cwd: repoDir });
  const refCount = refs.code === 0 ? refs.stdout.split(/\r?\n/).filter((v) => v.trim()).length : 0;
  const commits = await countCommits(repoDir);
  if (refCount > 0 || commits > 0) {
    throw new Error(
      `本地仓库已有 ${refCount} 个引用/${commits} 个提交，但对象格式与远端（${format}）不一致；` +
        "无法自动转换，请手动移走该仓库的 .git 后重试",
    );
  }
  log.warn(`本地仓库为空但对象格式与远端不一致，按 ${format} 重建 .git…`);
  rmSync(join(repoDir, ".git"), { recursive: true, force: true });
  await initRepoWithFormat(repoDir, origin, format);
}

/** 复用已存在的 origin；URL 变化时更新 */
async function ensureOrigin(repoDir: string, cloneUrl: string): Promise<void> {
  const cur = await git(["remote", "get-url", "origin"], { cwd: repoDir });
  if (cur.code === 0) {
    if (cur.stdout.trim() !== cloneUrl) {
      log.warn(`远程地址已变化，更新 origin：${cur.stdout.trim()} → ${cloneUrl}`);
      await git(["remote", "set-url", "origin", cloneUrl], { cwd: repoDir });
    }
    return;
  }
  await git(["remote", "add", "origin", cloneUrl], { cwd: repoDir });
  await git(["config", "remote.origin.fetch", HEAD_REFSPEC], { cwd: repoDir });
}

export interface CloneOptions extends FetchOptions {
  /** 项目目录（code/ 的父级） */
  projectDir: string;
}

export async function cloneRepo(
  repoDir: string,
  cloneUrl: string,
  opts: CloneOptions,
): Promise<void> {
  prepareCloneTarget(repoDir);
  if (existsSync(join(repoDir, ".git"))) {
    log.info("检测到上次未完成的仓库，复用已下载对象继续（不再重新 clone）");
    await ensureOrigin(repoDir, cloneUrl);
  } else {
    await initRepo(repoDir, cloneUrl, { token: opts.token ?? null, tokenHosts: opts.tokenHosts });
  }
  await fetchProgressive(repoDir, opts);
}

export interface FetchOptions extends GitOptions {
  /** 额外拉取 PR refs（体积可能很大） */
  withPrs?: boolean;
  /** 本次运行的时间预算（毫秒），0/undefined 表示不限 */
  budgetMs?: number;
  /** 网络失败重试次数，默认 3 */
  retries?: number;
  /** partial clone 策略：auto/on 先拉结构再按 blob 大小补内容；off 只做浅克隆加深 */
  partial?: "auto" | "on" | "off";
  /** 初次 deepen 的提交步长，默认 200 */
  deepenStep?: number;
  /** deepenStep 是否来自用户显式指定（--deepen）：否则只作为首次运行的起点，已有进度沿用保存的步长 */
  deepenStepExplicit?: boolean;
  /** blob:limit 分档序列，默认 FILTER_LIMITS；由调用方按预期网络速率选择 */
  filterLimits?: string[];
  /** 测速历史文件；与 host 同时提供时记录每段实际传输速度 */
  speedHistoryFile?: string;
  /** 仓库主机名，测速样本按它归档 */
  host?: string;
  /** 是否记录传输速度（本地 file:// 应设为 false） */
  recordSpeed?: boolean;
  /** 是否使用渐进式拉取（分批 deepen + 按 blob 分档）；false 时一次性全量拉取（--no-progressive） */
  progressive?: boolean;
}

// ---------------- 渐进式拉取：把一次大传输拆成多次可重试的小段 ----------------

/** 每段最多下载的单个 blob 大小；逐档提高，最后补齐全部（git 的 filter 上限约 1g） */
const FILTER_LIMITS = ["10k", "100k", "1m", "10m", "100m", "1g"];
const HEAD_REFSPEC = "+refs/heads/*:refs/remotes/origin/*";
const DEFAULT_STEP = 200;
const MIN_STEP = 10;
const MAX_STEP = 2000;
/**
 * 单次 deepen 覆盖的分支数。
 * 超大仓库（如 llvm-project 有 50+ 分支）一次性 deepen 全部分支会生成超大 pack，
 * 弱网/长连接下极易被服务端断流（curl 56）或本地 index-pack 失败；
 * 按批切分把单包压小，失败只影响一批。
 */
const DEEPEN_BATCH = 12;
/** 同一段连续失败多少次后放弃本次运行（fetchPhase 内部已重试过，这里防无限转圈） */
const MAX_PHASE_FAILURES = 6;

interface SyncState {
  version: number;
  phase: "structure" | "content" | "done";
  /** 下一次 deepen 的步长（提交数） */
  step: number;
  /** 内容分档已完成的档位下标 */
  limitIndex: number;
  /** 本次内容阶段使用的档位序列；续跑时沿用，避免配置变化导致下标错位 */
  limits: string[];
  /** 是否使用 partial clone filter */
  filter: boolean;
  /** 结构阶段本轮已完成的 deepen 批次下标；中断后从下一批继续 */
  batchIndex?: number;
  updatedAt: string;
}

function statePath(repoDir: string): string {
  return join(repoDir, ".git", "gb-sync.json");
}

async function readSyncState(repoDir: string): Promise<SyncState | null> {
  try {
    const file = statePath(repoDir);
    if (!existsSync(file)) return null;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SyncState>;
    const limits = Array.isArray(raw.limits)
      ? raw.limits.filter((v): v is string => typeof v === "string" && v.length > 0)
      : [];
    return {
      version: 1,
      phase: raw.phase === "content" || raw.phase === "done" ? raw.phase : "structure",
      step: typeof raw.step === "number" && raw.step > 0 ? raw.step : DEFAULT_STEP,
      limitIndex: typeof raw.limitIndex === "number" ? raw.limitIndex : 0,
      limits,
      filter: raw.filter !== false,
      batchIndex:
        typeof raw.batchIndex === "number" && raw.batchIndex >= 0 ? Math.floor(raw.batchIndex) : 0,
      updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

async function writeSyncState(repoDir: string, state: SyncState): Promise<void> {
  state.updatedAt = new Date().toISOString();
  try {
    writeFileSync(statePath(repoDir), JSON.stringify(state, null, 2), "utf8");
  } catch (err) {
    log.debug(`写进度状态失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
  }
}

async function isShallowRepo(repoDir: string): Promise<boolean> {
  const r = await git(["rev-parse", "--is-shallow-repository"], { cwd: repoDir });
  return r.code === 0 && r.stdout.trim() === "true";
}

/** 是否配置了 promisor（partial clone） */
async function hasPromisor(repoDir: string): Promise<boolean> {
  const r = await git(["config", "--get", "remote.origin.promisor"], { cwd: repoDir });
  return r.code === 0 && r.stdout.trim() === "true";
}

async function countCommits(repoDir: string): Promise<number> {
  const r = await git(["rev-list", "--count", "--all"], { cwd: repoDir });
  return r.code === 0 ? Number(r.stdout.trim()) || 0 : 0;
}

async function hasRemoteRefs(repoDir: string): Promise<boolean> {
  const r = await git(["for-each-ref", "--format=%(refname)", "refs/remotes/origin"], { cwd: repoDir });
  return r.code === 0 && r.stdout.trim().length > 0;
}

function filterUnsupported(text: string): boolean {
  return /filtering not recognized|does not support filter|filter not supported|unable to apply filter/i.test(text);
}

/** 确定性错误（重试不会成功），直接放弃该段的重试 */
function permanentError(text: string): boolean {
  return /invalid filter-spec|unknown option|unrecognized option|not a git repository|does not appear to be a git repository|Authentication failed|Invalid username or password|Permission denied \(publickey\)/i.test(
    text,
  );
}

/**
 * 是否是与「单段 pack 太大」相关的错误。
 * 这类错误减小 deepen 步长确实有帮助；而 TLS/域名解析/连接被重置等瞬时故障
 * 与步长无关，减步长只会让超大仓库永远爬不完。
 */
function oversizeError(text: string): boolean {
  return /index-pack|bad pack header|early EOF|unexpected eof|RPC failed|curl 56|pack too large|remote end hung up|timed out|fetch-pack: invalid/i.test(
    text,
  );
}

/** 清理被强杀留下的临时 pack（只删 30 分钟前的，正在写的不会被误删） */
function cleanupTmpPacks(repoDir: string): void {
  const dir = join(repoDir, ".git", "objects", "pack");
  if (!existsSync(dir)) return;
  const cutoff = Date.now() - 30 * 60_000;
  for (const name of readdirSync(dir)) {
    if (!name.startsWith("tmp_pack_")) continue;
    const file = join(dir, name);
    try {
      if (statSync(file).mtimeMs > cutoff) continue;
      rmSync(file, { force: true });
      log.info(`清理中断残留的临时 pack：${name}`);
    } catch {
      /* 被占用时忽略，下次再清 */
    }
  }
}

/**
 * 远程仍存在的分支对应的 refspec 列表（用于分批 deepen）。
 * 必须用 ls-remote 取真实的远程分支：本地 refs/remotes 会保留已删除分支（不 prune），
 * 若把已删除分支的 refspec 交给 fetch，整批都会因 "couldn't find remote ref" 失败。
 * ls-remote 不可用时返回空数组，调用方回退到通配符 refspec。
 */
async function listBranchRefspecs(
  repoDir: string,
  token: string | null,
  tokenHosts?: string[],
): Promise<string[]> {
  const r = await git(["ls-remote", "--heads", "origin"], { cwd: repoDir, token, tokenHosts });
  if (r.code !== 0) return [];
  const names: string[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const ref = line.slice(tab + 1).trim();
    if (ref.startsWith("refs/heads/")) names.push(ref.slice("refs/heads/".length));
  }
  return [...new Set(names)].map((name) => `+refs/heads/${name}:refs/remotes/origin/${name}`);
}

function chunkArray<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return [];
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
}

async function enableFilterConfig(repoDir: string): Promise<void> {
  await git(["config", "remote.origin.promisor", "true"], { cwd: repoDir });
  await git(["config", "remote.origin.partialclonefilter", "blob:none"], { cwd: repoDir });
}

/** 服务器忽略 filter 时清掉 promisor 标记，避免误判为「对象缺失」 */
async function disableFilterConfig(repoDir: string): Promise<void> {
  await git(["config", "--unset-all", "remote.origin.promisor"], { cwd: repoDir });
  await git(["config", "--unset-all", "remote.origin.partialclonefilter"], { cwd: repoDir });
}

interface ProgressiveContext {
  token: string | null;
  /** 绝对截止时间（毫秒），0 表示不限 */
  deadline: number;
  retries: number;
}

/**
 * 单段 fetch：带重试与时间预算。
 * - 到预算：抛 BudgetExceededError（已完成段落已落盘）
 * - 网络失败：指数退避重试；重试用尽后返回最后一次结果
 */
async function fetchPhase(
  repoDir: string,
  args: string[],
  ctx: ProgressiveContext,
  what: string,
  noBudget = false,
): Promise<GitResult> {
  let attempt = 0;
  let delay = 2000;
  for (;;) {
    if (!noBudget && ctx.deadline > 0 && Date.now() >= ctx.deadline) {
      log.info("已到本次时间预算，保存进度后退出（当前段不会被打断）");
      throw new BudgetExceededError();
    }
    // 预算只决定是否「启动新段」；已启动的段让它跑完，否则弱网下永远卡在同一段。
    // 额外宽限 10 分钟，真正假死由 http.lowSpeedLimit/lowSpeedTime 处理。
    const timeoutMs = noBudget ? undefined : ctx.deadline > 0 ? Math.max(60_000, ctx.deadline - Date.now() + 600_000) : undefined;
    const r = await git(["fetch", ...args], {
      cwd: repoDir,
      token: ctx.token,
      timeoutMs,
      progress: true,
    });
    if (r.code === 0) return r;
    if (r.timedOut) throw new BudgetExceededError();
    const detail = `${r.stderr}\n${r.stdout}`;
    if (attempt >= ctx.retries || permanentError(detail)) return r;
    attempt++;
    const tail = (r.stderr || r.stdout).trim().split(/\r?\n/).slice(-1)[0] ?? "";
    log.warn(`${what} 失败（exit ${r.code}）${tail ? `：${tail}` : ""}；${Math.round(delay / 1000)}s 后重试 ${attempt}/${ctx.retries}`);
    await sleep(delay);
    delay = Math.min(delay * 2, 30_000);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * 渐进式拉取（断点续传）。
 *
 * 阶段 1（结构）：--depth=1 拿各分支最新快照，再用 --deepen 逐步加深到全历史。
 *   每段成功后对象落盘；失败只重试该段。partial 模式下结构阶段带 --filter=blob:none，
 *   单段只有 commit/tree（极小），适合几十 KB/s 的弱网。
 * 阶段 2（内容）：--refetch --filter=blob:limit=X 逐档补 blob，每档可独立重试。
 * 状态写入 .git/gb-sync.json，进程重启后从上次阶段继续。
 */
export async function fetchProgressive(repoDir: string, opts: FetchOptions): Promise<void> {
  const retries = opts.retries ?? 3;
  const budgetMs = opts.budgetMs ?? 0;
  const ctx: ProgressiveContext = {
    token: opts.token ?? null,
    deadline: budgetMs > 0 ? Date.now() + budgetMs : 0,
    retries,
  };
  const mode = opts.partial ?? "auto";

  // 每段成功后从 git 进度里取实际速率，记到按域名归档的历史里，供下次选分档
  const speedFile = opts.speedHistoryFile;
  const speedHost = opts.host;
  const recordSpeed = opts.recordSpeed !== false && Boolean(speedFile) && Boolean(speedHost);
  const fetchAndNote = async (args: string[], what: string, noBudget = false): Promise<GitResult> => {
    const r = await fetchPhase(repoDir, args, ctx, what, noBudget);
    if (recordSpeed && r.code === 0) {
      const sample = parseTransferSpeed(`${r.stderr}\n${r.stdout}`);
      if (sample) await recordTransferSpeed(speedFile!, speedHost!, sample.bps, sample.bytes);
    }
    return r;
  };

  let hasRefs = await hasRemoteRefs(repoDir);
  // 被强杀/断网时 git 会留下 tmp_pack_*，既占空间又可能干扰后续 fetch；先清掉陈旧的
  cleanupTmpPacks(repoDir);
  // 空仓库（远程没有任何 refs）：git fetch 会静默 exit 1，重试也不会成功。
  // 只在本地区间为空时多探一次 ls-remote，正常仓库不增加额外请求。
  if (!hasRefs) {
    const remoteRefs = await listRemoteRefs(repoDir, ctx.token, opts.tokenHosts);
    if (remoteRefs !== null && remoteRefs.size === 0) throw new EmptyRepositoryError();
    // 远端是 SHA-256 仓库、本地却仍按 sha1 建的空仓库（旧版本 init 未探测格式，
    // 或探测时网络失败）：fetch 会直接报 "mismatched algorithms"，重试毫无意义。
    // 此时本地没有任何引用/提交，重建 .git 是安全的；若有对象则 rebuild 会抛错。
    if (remoteRefs !== null && remoteRefs.size > 0) {
      const remoteFormat: ObjectFormat = [...remoteRefs.values()][0].length === 64 ? "sha256" : "sha1";
      if (remoteFormat !== (await repoObjectFormat(repoDir))) {
        await rebuildRepoWithFormat(repoDir, remoteFormat);
        hasRefs = await hasRemoteRefs(repoDir);
      }
    }
  }
  const shallow = await isShallowRepo(repoDir);
  const promisor = await hasPromisor(repoDir);

  // 没有进度文件时按实际状态推断：已有完整仓库不应重新分档拉一遍
  const saved = await readSyncState(repoDir);
  const planLimits = opts.filterLimits && opts.filterLimits.length > 0 ? opts.filterLimits : FILTER_LIMITS;
  // 内容阶段一旦开始就沿用当时的档位序列：配置改了也不会让 limitIndex 错位。
  // 老版本状态文件没有 limits，按原 6 档语义继续。
  const limits =
    saved?.phase === "content" ? (saved.limits.length > 0 ? saved.limits : FILTER_LIMITS) : planLimits;
  const state: SyncState = saved ?? {
    version: 1,
    phase: !hasRefs || shallow ? "structure" : promisor ? "content" : "done",
    step: opts.deepenStep ?? DEFAULT_STEP,
    limitIndex: 0,
    limits,
    filter: mode !== "off",
    batchIndex: 0,
    updatedAt: new Date().toISOString(),
  };
  // 结构阶段可以按最新配置更新档位；内容阶段保持原序列
  if (state.phase !== "content" || state.limits.length === 0) state.limits = limits;
  // 步长只在首次运行或用户显式 --deepen 时按网络假设设定；已有进度沿用保存值，
  // 否则每次运行都会把上次翻倍的成果打回小步长，永远爬不上去。
  if (opts.deepenStep && state.phase === "structure" && (!saved || opts.deepenStepExplicit)) {
    state.step = opts.deepenStep;
  }

  // ---- 临时关闭渐进式（--no-progressive）：一次性全量拉取 ----
  // 不做分批 deepen、不按 blob 分档。单次大传输中途无法停，因此时间预算不生效；
  // 弱网下可能断流，失败由 git 自身重试（或下次运行重新拉）。
  if (opts.progressive === false) {
    // 仓库已完整时，关闭渐进式也应像普通 git 仓库一样只做增量更新。
    // --refetch 不做公共提交协商（re-fetch without negotiating common commits），
    // 若每次都走它，即使远程没有更新也会把全部对象重下一遍。
    if (!shallow && saved?.phase === "done") {
      const args = ["--tags", "--force", "--progress", ...(promisor ? ["--no-filter"] : []), "origin"];
      log.info("仓库已完整，按普通增量方式更新（关闭渐进式不影响已完成仓库的增量拉取）…");
      const r = await fetchAndNote(args, "更新仓库", true);
      assertOk(r, "git fetch");
      return;
    }
    log.info(
      `一次性全量拉取（已关闭渐进式${shallow ? "，解除浅克隆" : ""}${promisor ? "，补全全部 blob" : ""}；本次不受时间预算限制）…`,
    );
    if (shallow) {
      const r = await fetchAndNote(
        ["--unshallow", "--tags", "--force", "--progress", "origin", HEAD_REFSPEC],
        "解除浅克隆",
        true,
      );
      assertOk(r, "git fetch --unshallow");
    }
    if (promisor) {
      const r = await fetchAndNote(
        ["--refetch", "--no-filter", "--tags", "--force", "--progress", "origin", HEAD_REFSPEC],
        "补全全部 blob",
        true,
      );
      assertOk(r, "git fetch --refetch");
    }
    if (!shallow && !promisor) {
      const r = await fetchAndNote(
        ["--tags", "--force", "--progress", "origin", HEAD_REFSPEC],
        "全量更新仓库",
        true,
      );
      assertOk(r, "git fetch");
    }
    // 标记完成：之后恢复渐进式也走增量更新，而不是重新分档
    await writeSyncState(repoDir, {
      version: 1,
      phase: "done",
      step: DEFAULT_STEP,
      limitIndex: 0,
      limits,
      filter: false,
      batchIndex: 0,
      updatedAt: new Date().toISOString(),
    });
    return;
  }

  // ---- 已完整（或 partial 已补完）：只做一次增量 fetch ----
  if (hasRefs && !shallow && state.phase === "done") {
    // promisor 仓库要加 --no-filter：否则新提交只拉结构，blob 又会缺失
    const args = ["--tags", "--force", "--progress", ...(promisor ? ["--no-filter"] : []), "origin"];
    const r = await fetchAndNote(args, "更新仓库");
    assertOk(r, "git fetch");
    return;
  }

  // ---- 阶段 1：结构（最新快照 + 逐步加深 + tag） ----
  if (!hasRefs || (state.phase !== "content" && state.phase !== "done")) {
    if (!hasRefs) {
      log.info("阶段 1/2：拉取各分支最新快照…");
      const filterArgs = state.filter ? ["--filter=blob:none"] : [];
      let r = await fetchAndNote(
        ["--depth=1", "--no-tags", ...filterArgs, "origin", HEAD_REFSPEC],
        "拉取最新快照",
      );
      if (r.code !== 0 && state.filter && filterUnsupported(r.stderr + r.stdout)) {
        log.warn("服务器不支持 filter，回退为完整对象拉取（单段会更大，但仍可重试）");
        state.filter = false;
        await writeSyncState(repoDir, state);
        await disableFilterConfig(repoDir);
        r = await fetchAndNote(["--depth=1", "--no-tags", "origin", HEAD_REFSPEC], "拉取最新快照");
      }
      if (r.code === 0 && state.filter && filterUnsupported(r.stderr + r.stdout)) {
        log.warn("服务器忽略 filter（fetch 仍成功），后续按完整对象拉取");
        state.filter = false;
        await writeSyncState(repoDir, state);
        await disableFilterConfig(repoDir);
      }
      assertOk(r, "拉取最新快照");
      if (state.filter) await enableFilterConfig(repoDir);
    }

    // 分批加深：大仓库一次 deepen 全部 50+ 分支会生成超大 pack，极易断流；
    // 按 DEEPEN_BATCH 切分后单包更小，失败也只影响一批。batchIndex 记录本轮断点。
    let lastCommits = await countCommits(repoDir);
    let noProgressRounds = 0;
    let phaseFailures = 0;
    // ls-remote 失败时沿用上次成功拿到的分支列表，避免退化成一次性 deepen 全部分支
    let cachedRefspecs: string[] = [];

    while (await isShallowRepo(repoDir)) {
      const step = Math.max(MIN_STEP, Math.min(MAX_STEP, state.step));
      const filterArgs = state.filter ? ["--filter=blob:none"] : [];
      const listed = await listBranchRefspecs(repoDir, ctx.token, opts.tokenHosts);
      if (listed.length > 0) cachedRefspecs = listed;
      const batches = chunkArray(cachedRefspecs.length > 0 ? cachedRefspecs : [HEAD_REFSPEC], DEEPEN_BATCH);
      const startBatch = Math.min(Math.max(0, state.batchIndex ?? 0), batches.length - 1);
      let roundOk = true;

      for (let bi = startBatch; bi < batches.length; bi++) {
        log.info(
          `阶段 1/2：加深历史（deepen=${step}` +
            (batches.length > 1 ? `，批次 ${bi + 1}/${batches.length}` : "") +
            `）…`,
        );
        const r = await fetchAndNote(
          [`--deepen=${step}`, "--no-tags", ...filterArgs, "origin", ...batches[bi]],
          "加深历史",
        );
        if (r.code !== 0) {
          roundOk = false;
          const detail = `${r.stderr}\n${r.stdout}`;
          if (permanentError(detail)) assertOk(r, "git fetch --deepen");
          phaseFailures++;
          const next = Math.max(MIN_STEP, Math.floor(step / 2));
          if (oversizeError(detail) && next < step) {
            // 单段 pack 太大：缩小步长有效，整轮从第一批重来以对齐各分支深度
            log.warn(`deepen=${step} 单段过大/被断流，步长降为 ${next} 后重试`);
            state.step = next;
            state.batchIndex = 0;
            await writeSyncState(repoDir, state);
          } else if (phaseFailures >= MAX_PHASE_FAILURES) {
            // 与步长无关的故障（TLS/断网/exit 58 等）反复出现：结束本次，保留进度
            assertOk(r, "git fetch --deepen");
          } else {
            log.warn(
              `deepen=${step} 失败（exit ${r.code}），保持步长重试（本段累计 ${phaseFailures}/${MAX_PHASE_FAILURES}）`,
            );
            state.batchIndex = bi;
            await writeSyncState(repoDir, state);
            await sleep(2000);
          }
          break;
        }
        phaseFailures = 0;
        // 成功一批即记断点：即使进程被杀，下次也从下一批接着加深
        state.batchIndex = bi + 1 >= batches.length ? 0 : bi + 1;
        await writeSyncState(repoDir, state);
        if (state.filter && filterUnsupported(r.stderr + r.stdout)) {
          log.warn("服务器忽略 filter（加深历史环节），后续按完整对象拉取");
          state.filter = false;
          await disableFilterConfig(repoDir);
        }
      }

      if (!roundOk) continue;

      // 整轮完成：提交数有增长才翻倍步长；连续无增长则收敛并最终报错，避免无限转圈
      const n = await countCommits(repoDir);
      if (n > lastCommits) {
        lastCommits = n;
        noProgressRounds = 0;
        state.step = Math.min(MAX_STEP, Math.max(MIN_STEP, step * 2));
      } else {
        noProgressRounds++;
        if (noProgressRounds >= MAX_PHASE_FAILURES) {
          throw new Error(
            `连续 ${noProgressRounds} 轮 deepen 没有新增提交（已拉取 ${n} 个，仍为浅克隆）；` +
              `可能是网络持续异常，进度已保存，下次运行会从断点继续`,
          );
        }
        state.step = Math.max(MIN_STEP, Math.floor(step / 2));
        log.warn(`本轮 deepen 没有新增提交（连续 ${noProgressRounds} 次），步长降为 ${state.step}`);
      }
      state.batchIndex = 0;
      await writeSyncState(repoDir, state);

      if (await isShallowRepo(repoDir)) {
        log.info(`已拉取 ${n} 个提交，仍为浅仓库；下一段步长 ${state.step}`);
      } else {
        log.info(`全历史已拉完（${n} 个提交）`);
      }
    }

    log.info("阶段 1/2：拉取 tag…");
    const tagArgs = state.filter ? ["--tags", "--force", "--filter=blob:none", "origin"] : ["--tags", "--force", "origin"];
    const tagR = await fetchAndNote(tagArgs, "拉取 tag");
    if (tagR.code === 0 && state.filter && filterUnsupported(tagR.stderr + tagR.stdout)) {
      log.warn("服务器忽略 filter（拉取 tag 环节），后续按完整对象拉取");
      state.filter = false;
      await disableFilterConfig(repoDir);
    }
    assertOk(tagR, "git fetch --tags");

    state.phase = state.filter ? "content" : "done";
    if (!state.filter) state.limitIndex = state.limits.length;
    await writeSyncState(repoDir, state);
  }

  // ---- 阶段 2：内容（按 blob 大小分档补齐） ----
  if (state.filter && state.phase !== "done") {
    for (let i = state.limitIndex; i < state.limits.length; i++) {
      const limit = state.limits[i];
      log.info(`阶段 2/2：补齐内容 blob≤${limit}（第 ${i + 1}/${state.limits.length} 档）…`);
      const r = await fetchAndNote(
        ["--refetch", `--filter=blob:limit=${limit}`, "--tags", "--force", "origin", HEAD_REFSPEC],
        `补齐内容 ${limit}`,
      );
      if (r.code !== 0 && /unknown option|unrecognized option|--refetch/i.test(r.stderr + r.stdout)) {
        log.warn("当前 git 不支持 --refetch，跳过内容分档（请升级到 git 2.36+）");
        state.phase = "done";
        await writeSyncState(repoDir, state);
        return;
      }
      assertOk(r, `git fetch --refetch --filter=blob:limit=${limit}`);
      state.limitIndex = i + 1;
      await writeSyncState(repoDir, state);
    }
    state.phase = "done";
    await writeSyncState(repoDir, state);
  }
}

/** 读取仓库的完整性进度（供 meta/UI 展示） */
export async function repoProgress(repoDir: string): Promise<{
  shallow: boolean;
  partial: boolean;
  commits: number;
}> {
  const shallow = await isShallowRepo(repoDir);
  const phase = await syncPhase(repoDir);
  // 只有「有 promisor 配置且内容阶段未完成」才算对象可能缺失
  const partial = (await hasPromisor(repoDir)) && phase !== "done";
  const commits = await countCommits(repoDir);
  return { shallow, partial, commits };
}

/** 读取渐进式拉取所处阶段，用于判断对象是否已完整 */
export async function syncPhase(repoDir: string): Promise<"structure" | "content" | "done"> {
  const state = await readSyncState(repoDir);
  if (state) return state.phase;
  // 无进度文件（老仓库或被强杀在首次 fetch 前）：按实际状态推断
  const hasRefs = await hasRemoteRefs(repoDir);
  const shallow = await isShallowRepo(repoDir);
  if (!hasRefs || shallow) return "structure";
  return (await hasPromisor(repoDir)) ? "content" : "done";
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

/** 本地 ref 对应的远程 ref 名；known=false 表示无法对应（如 origin/HEAD） */
function remoteNameFor(ref: string): { known: boolean; name: string | null } {
  const origin = "refs/remotes/origin/";
  if (ref.startsWith(origin)) {
    const rest = ref.slice(origin.length);
    // origin/HEAD 是符号引用，其目标分支会由 origin/<branch> 单独覆盖
    if (rest === "HEAD") return { known: false, name: null };
    if (rest.startsWith("pr/")) return { known: true, name: `refs/pull/${rest.slice(3)}/head` };
    return { known: true, name: `refs/heads/${rest}` };
  }
  if (ref.startsWith("refs/heads/")) return { known: true, name: ref };
  if (ref.startsWith("refs/tags/")) return { known: true, name: ref };
  return { known: false, name: null };
}

/**
 * 读取远程 refs 列表；失败返回 null（不阻断 fetch，调用方回退到 fetch 后对比）。
 * 提前读取的意义：在 fetch 改本地引用之前，就知道哪些 ref 将被覆盖或删除。
 */
async function listRemoteRefs(
  repoDir: string,
  token: string | null,
  tokenHosts?: string[],
): Promise<Map<string, string> | null> {
  const r = await git(["ls-remote", "origin"], { cwd: repoDir, token, tokenHosts });
  if (r.code !== 0) return null;
  const map = new Map<string, string>();
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith("ref:")) continue;
    const tab = line.indexOf("\t");
    if (tab < 0) continue;
    const sha = line.slice(0, tab).trim();
    const name = line.slice(tab + 1).trim();
    if (/^[0-9a-f]{40,64}$/.test(sha) && name) map.set(name, sha);
  }
  return map;
}

/** refs/backup/<ts>/ 下的安全名（同一 ref 在各时间戳目录里名字一致） */
function backupRefName(ref: string): string {
  return ref.replace(/^refs\//, "").replace(/[^\w./-]/g, "_");
}

/**
 * 读取 refs/backup/* 已归档的「安全 ref 名 → 旧 sha 集合」。
 * 用于判断某个旧值是否已被历史快照固定：已固定的旧值再 pin 一次没有意义，
 * 只会让 refs/backup 的条目随同步次数线性膨胀。
 */
async function archivedRefs(repoDir: string): Promise<Map<string, Set<string>>> {
  const map = new Map<string, Set<string>>();
  const r = await git(["for-each-ref", "--format=%(objectname) %(refname)", "refs/backup"], {
    cwd: repoDir,
  });
  if (r.code !== 0) return map;
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const space = line.indexOf(" ");
    if (space < 0) continue;
    const sha = line.slice(0, space);
    const m = /^refs\/backup\/[^/]+\/(.+)$/.exec(line.slice(space + 1));
    if (!m) continue;
    let set = map.get(m[1]);
    if (!set) map.set(m[1], (set = new Set()));
    set.add(sha);
  }
  return map;
}

/** 把旧引用写进 refs/backup/<ts>/，保证旧对象不被 gc */
async function pinRef(repoDir: string, stamp: string, ref: string, sha: string): Promise<boolean> {
  const safe = backupRefName(ref);
  const r = await git(["update-ref", `refs/backup/${stamp}/${safe}`, sha], { cwd: repoDir });
  return r.code === 0;
}

/** 仅当该旧值尚未被任何 refs/backup 条目固定时才 pin（避免重复归档） */
async function pinRefOnce(
  repoDir: string,
  stamp: string,
  ref: string,
  sha: string,
  archived: Map<string, Set<string>>,
): Promise<boolean> {
  const safe = backupRefName(ref);
  if (archived.get(safe)?.has(sha)) return false;
  if (!(await pinRef(repoDir, stamp, ref, sha))) return false;
  let set = archived.get(safe);
  if (!set) archived.set(safe, (set = new Set()));
  set.add(sha);
  return true;
}

/** fetch 后兜底：有变化的旧引用写进 refs/backup/<ts>/（skip 为 fetch 前已 pin 的 ref） */
async function preserveChangedRefs(
  repoDir: string,
  before: Map<string, string>,
  after: Map<string, string>,
  stamp: string,
  skip: Set<string>,
  archived: Map<string, Set<string>>,
): Promise<number> {
  let saved = 0;
  for (const [ref, oldSha] of before) {
    if (skip.has(ref)) continue;
    const newSha = after.get(ref);
    if (newSha === oldSha) continue;
    if (await pinRefOnce(repoDir, stamp, ref, oldSha, archived)) saved++;
  }
  return saved;
}

export interface PrePinResult {
  /** 实际写入 refs/backup 的旧引用数量 */
  pinned: number;
  /** 实际写入 refs/backup 的 ref 名（供 fetch 后去重计数） */
  pinnedRefs: string[];
  /** 远程已删除或 sha 变化的引用（forced 待 fetch 后判定） */
  rewrites: RefRewrite[];
}

/**
 * fetch 前提前保护：用 ls-remote 对比远程现状，把「远程已删除或 sha 不同」的本地 ref
 * 立即写入 refs/backup/<stamp>/。
 *
 * 这是对「fetch 成功但进程在 preserveChangedRefs 前被 kill」窗口的修补：
 * 旧提交在 fetch 之前就已经有 ref 指向，不再依赖 fetch 之后才执行的逻辑。
 * ls-remote 不可用时返回 null，fetch 后仍由 preserveChangedRefs 兜底。
 */
export async function prePinRefs(
  repoDir: string,
  stamp: string,
  token: string | null,
  tokenHosts?: string[],
  archived?: Map<string, Set<string>>,
): Promise<PrePinResult | null> {
  const remote = await listRemoteRefs(repoDir, token, tokenHosts);
  if (!remote) return null;
  const seen = archived ?? (await archivedRefs(repoDir));
  const before = await snapshotRefs(repoDir);
  const pinnedRefs: string[] = [];
  const rewrites: RefRewrite[] = [];
  for (const [ref, oldSha] of before) {
    const { known, name } = remoteNameFor(ref);
    if (!known || !name) continue;
    const isTag = ref.startsWith("refs/tags/");
    if (remote.has(name)) {
      const newSha = remote.get(name)!;
      if (newSha === oldSha) continue;
      if (await pinRefOnce(repoDir, stamp, ref, oldSha, seen)) pinnedRefs.push(ref);
      // 新对象尚未下载，分支是否快进要等 fetch 后用 merge-base 判定；
      // tag 被移动没有祖先关系可判，直接视为改写。
      // 本地 refs/heads/* 只保护不告警：它由 checkout 对齐，不代表远程历史变化。
      if (ref.startsWith("refs/remotes/origin/") || isTag) {
        rewrites.push({ ref, oldSha, newSha, forced: isTag });
      }
    } else {
      // 远程已不存在：先把本地旧值固定住，再记录为「远程删除」
      if (await pinRefOnce(repoDir, stamp, ref, oldSha, seen)) pinnedRefs.push(ref);
      if (ref.startsWith("refs/remotes/origin/") || isTag) {
        rewrites.push({ ref, oldSha, newSha: null, forced: false });
      }
    }
  }
  return { pinned: pinnedRefs.length, pinnedRefs, rewrites };
}

/** fetch 后判定 origin 分支的变化是否非快进（force push / 回退） */
async function detectRewrites(
  repoDir: string,
  before: Map<string, string>,
  after: Map<string, string>,
): Promise<RefRewrite[]> {
  const out: RefRewrite[] = [];
  for (const [ref, oldSha] of before) {
    if (!ref.startsWith("refs/remotes/origin/") || ref.endsWith("/HEAD")) continue;
    const newSha = after.get(ref);
    if (!newSha || newSha === oldSha) continue;
    const ancestor = await git(["merge-base", "--is-ancestor", oldSha, newSha], { cwd: repoDir });
    // 0 = 快进；1 = 非快进；其他（对象缺失等）保守地按非快进处理
    out.push({ ref, oldSha, newSha, forced: ancestor.code !== 0 });
  }
  return out;
}

/** 合并提前检测与 fetch 后检测的结果，按 ref 去重（forced 取或，newSha 取更具体值） */
function mergeRewrites(pre: RefRewrite[], post: RefRewrite[]): RefRewrite[] {
  const map = new Map<string, RefRewrite>();
  for (const r of [...pre, ...post]) {
    const prev = map.get(r.ref);
    if (!prev) {
      map.set(r.ref, r);
      continue;
    }
    map.set(r.ref, {
      ref: r.ref,
      oldSha: prev.oldSha,
      newSha: r.newSha ?? prev.newSha,
      forced: prev.forced || r.forced,
    });
  }
  return [...map.values()];
}

export interface FetchOutcome {
  /** 写入 refs/backup 的旧引用数量 */
  preserved: number;
  /** 检测到的历史回退 / 远程删除 */
  rewrites: RefRewrite[];
  /** 是否在 fetch 前完成了提前保护（ls-remote 可用） */
  prePinned: boolean;
  /** 结构是否仍为浅克隆（历史未拉完） */
  shallow: boolean;
  /** 是否为 partial clone（对象可能尚未补齐） */
  partial: boolean;
  /** 当前已有提交数 */
  commits: number;
}

export async function fetchRepo(repoDir: string, opts: FetchOptions): Promise<FetchOutcome> {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const before = await snapshotRefs(repoDir);
  // 已归档的旧值集合：同一旧值不再重复 pin（否则 refs/backup 会随同步次数线性膨胀）
  const archived = await archivedRefs(repoDir);

  // ---- 1) fetch 前提前 pin：消除「fetch 成功但 preserve 前被 kill」的窗口 ----
  const pre = await prePinRefs(repoDir, stamp, opts.token ?? null, opts.tokenHosts, archived);
  let preserved = pre?.pinned ?? 0;
  const prePinned = new Set(pre?.pinnedRefs ?? []);

  // 分段渐进式拉取（--force 允许 tag 被远程移动时更新引用；不 prune，保留已删除的远程分支）
  await fetchProgressive(repoDir, opts);

  if (opts.withPrs) {
    const pr = await git(
      ["fetch", "origin", "--force", "+refs/pull/*/head:refs/remotes/origin/pr/*", "--progress"],
      { cwd: repoDir, token: opts.token, timeoutMs: opts.timeoutMs, progress: true },
    );
    if (pr.code !== 0) {
      log.warn(`拉取 PR refs 失败，忽略：${(pr.stderr || "").trim().split(/\r?\n/).slice(-1)[0] ?? ""}`);
    }
  }

  // ---- 2) fetch 后兜底：ls-remote 不可用，或 fetch 结果与预期不一致时仍能保护 ----
  const after = await snapshotRefs(repoDir);
  preserved += await preserveChangedRefs(repoDir, before, after, stamp, prePinned, archived);

  // ---- 3) 判定非快进覆盖（merge-base 需要新对象已下载，所以放在 fetch 之后） ----
  const rewrites = mergeRewrites(pre?.rewrites ?? [], await detectRewrites(repoDir, before, after))
    // 只保留真正的改写（回退/移动）或远程删除；快进变化不算告警
    .filter((r) => r.forced || r.newSha === null)
    // 只关心远程分支与 tag；本地 refs/heads 由 checkout 对齐，不算远程历史改写
    .filter((r) => (r.ref.startsWith("refs/remotes/origin/") || r.ref.startsWith("refs/tags/")) && !r.ref.endsWith("/HEAD"));
  if (preserved > 0) {
    log.info(`已保留 ${preserved} 个被覆盖/移动的旧引用到 refs/backup/${stamp}/`);
  }
  const forced = rewrites.filter((r) => r.forced);
  if (forced.length > 0) {
    log.warn(
      `检测到历史被回退（force push）：${forced.slice(0, 5).map((r) => r.ref).join(", ")}` +
        (forced.length > 5 ? ` 等 ${forced.length} 个引用` : ""),
    );
  }
  const deleted = rewrites.filter((r) => !r.forced && r.newSha === null);
  // 只报告本次真正新增了归档的删除；历史已归档过的删除不再每轮重复刷屏
  const deletedNew = deleted.filter((r) => prePinned.has(r.ref));
  if (deletedNew.length > 0) {
    log.info(`远程已删除 ${deletedNew.length} 个引用，本地旧值已保留`);
  } else if (deleted.length > 0) {
    log.debug(`远程已删除 ${deleted.length} 个引用（历史已归档，本次无需重复保留）`);
  }

  const progress = await repoProgress(repoDir);
  return { preserved, rewrites, prePinned: pre !== null, ...progress };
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

export async function syncSubmodules(
  repoDir: string,
  token: string | null,
  tokenHosts?: string[],
): Promise<SubmoduleRecord> {
  if (!existsSync(join(repoDir, ".gitmodules"))) {
    return { status: "none", count: 0, failed: [], lastSyncAt: new Date().toISOString() };
  }
  const paths = await listSubmodulePaths(repoDir);

  await git(["submodule", "sync", "--recursive"], { cwd: repoDir, token, tokenHosts });

  // submodule update 会 fetch 并强制移动子模块的 origin/*，这些引用不经过 fetchRepo。
  // 若不提前 pin，子模块远程被删/回退时旧提交会失去引用（只能靠 reflog 兜底）。
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  let pinnedSubs = 0;
  for (const rel of paths) {
    const subDir = join(repoDir, rel);
    if (!existsSync(join(subDir, ".git"))) continue;
    try {
      // 子模块同样按「已归档旧值」去重，避免每次同步把同一批旧引用重复写进 refs/backup
      const pre = await prePinRefs(subDir, stamp, token, tokenHosts, await archivedRefs(subDir));
      if (pre) pinnedSubs += pre.pinned;
    } catch (err) {
      log.debug(`子模块 ${rel} 提前保护失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (pinnedSubs > 0) log.info(`子模块已提前保留 ${pinnedSubs} 个旧引用到各自 refs/backup/`);

  // token 只发给 GitHub：子模块常指向 gitlab.freedesktop.org / chromium.googlesource.com
  // 等第三方主机，全局 header 会被它们当成错误凭据（400/401）直接拒绝
  const update = await git(
    ["submodule", "update", "--init", "--recursive", "--progress"],
    { cwd: repoDir, token, tokenHosts, progress: true },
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

/**
 * `git lfs ls-files --all` 的探测超时。
 * 部分大仓库（如 AnyPS5，partial clone + 上千文件）上该命令会长时间无输出地卡住
 * （CPU 0、无子进程，实测同类命令 `git lfs env`/`git ls-files` 却秒回），
 * 不设上限会把整个 code 阶段挂死。超时后跳过统计，直接拉取对象。
 */
const LFS_PROBE_TIMEOUT_MS = 120_000;
/** 廉价预检查超时：只读 .gitattributes，正常仓库毫秒级 */
const LFS_ATTR_TIMEOUT_MS = 30_000;

/**
 * 仓库是否声明了 LFS 过滤规则（index 里的 .gitattributes 含 filter=lfs）。
 * 没有声明的仓库完全不必召唤 git-lfs —— 那正是会卡住的调用。
 */
async function declaresLfs(repoDir: string): Promise<boolean> {
  const r = await git(
    ["grep", "--cached", "-l", "-I", "-e", "filter=lfs", "--", "*gitattributes"],
    { cwd: repoDir, timeoutMs: LFS_ATTR_TIMEOUT_MS },
  );
  if (r.code === 0) return true;
  if (r.code === 1) return false; // 1 = 有路径但无匹配
  // 超时或异常：保守认为可能有 LFS，交给后面的慢路径判断
  return true;
}

/** 拉取全部 LFS 对象并检出（fetch 自带进度输出；无 LFS 的仓库秒回） */
async function fetchAllLfs(repoDir: string): Promise<LfsResult> {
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

export async function syncLfs(repoDir: string): Promise<LfsResult> {
  if (!(await declaresLfs(repoDir))) return { used: false, status: "none" };

  const ls = await git(["lfs", "ls-files", "--all"], { cwd: repoDir, timeoutMs: LFS_PROBE_TIMEOUT_MS });
  if (ls.timedOut) {
    log.warn(
      `git lfs ls-files 超过 ${LFS_PROBE_TIMEOUT_MS / 1000}s 未响应（已终止），跳过文件统计，直接拉取 LFS 对象`,
    );
    return await fetchAllLfs(repoDir);
  }
  if (ls.code !== 0) {
    return { used: false, status: "skipped", error: "git-lfs 不可用或仓库不受支持" };
  }

  const files = ls.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (files.length === 0) return { used: false, status: "none" };

  log.info(`检测到 ${files.length} 个 LFS 文件，开始拉取对象…`);
  return await fetchAllLfs(repoDir);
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
  /** 历史是否只拉了浅层（未完成全历史） */
  shallow: boolean;
  /** 是否为 partial clone（部分对象可能未下载） */
  partial: boolean;
  /** 当前已有提交数 */
  commits: number;
}

export async function inspectRepo(repoDir: string): Promise<RepoInfo> {
  const info: RepoInfo = {
    head: null,
    headDate: null,
    defaultBranch: null,
    branches: 0,
    tags: 0,
    sizePackKb: 0,
    shallow: false,
    partial: false,
    commits: 0,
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

  const progress = await repoProgress(repoDir);
  info.shallow = progress.shallow;
  info.partial = progress.partial;
  info.commits = progress.commits;

  return info;
}

// ---------------------------------------------------------------- 分支 / 提交历史查看

/** 供控制台「详情」抽屉展示的分支信息 */
export interface GitBranchInfo {
  ref: string;
  name: string;
  kind: "local" | "remote";
  sha: string;
  date: string | null;
  author: string | null;
  subject: string | null;
  isHead: boolean;
}

export interface GitCommitInfo {
  sha: string;
  short: string;
  author: string;
  email: string;
  date: string;
  subject: string;
}

export interface GitTagInfo {
  ref: string;
  name: string;
  sha: string;
  date: string | null;
  subject: string | null;
}

export interface GitHistoryInfo {
  head: string | null;
  headBranch: string | null;
  defaultBranch: string | null;
  shallow: boolean;
  partial: boolean;
  branches: GitBranchInfo[];
  branchesTruncated: boolean;
  tags: GitTagInfo[];
  tagsTruncated: boolean;
  backups: { ref: string; sha: string; date: string | null }[];
  commits: {
    ref: string;
    total: number;
    items: GitCommitInfo[];
    hasMore: boolean;
  };
}

const MAX_BRANCHES = 500;
const MAX_TAGS = 500;
const MAX_BACKUPS = 200;
const REF_FMT = "%(refname)%00%(objectname)%00%(committerdate:iso-strict)%00%(authorname)%00%(subject)";
const LOG_FMT = "%H%x00%an%x00%ae%x00%cI%x00%s";

/**
 * 只读地读取本地备份仓库的分支、tag 与提交历史。
 * 不联网、不改任何 ref；用于控制台详情抽屉。
 */
export async function inspectGitHistory(
  repoDir: string,
  opts: { ref?: string | null; limit?: number; skip?: number } = {},
): Promise<GitHistoryInfo> {
  if (!existsSync(join(repoDir, ".git"))) {
    throw new Error("code/.git 不存在（可能尚未备份，或备份目录被删除）");
  }
  const limit = Math.min(100, Math.max(1, Math.floor(opts.limit ?? 30)));
  const skip = Math.max(0, Math.floor(opts.skip ?? 0));
  const base = repoGitArgs(repoDir);
  const gitOpts = { cwd: repoDir, timeoutMs: 20000 };

  const refRes = await git(
    [...base, "for-each-ref", `--format=${REF_FMT}`, "refs/heads", "refs/remotes", "refs/tags", "refs/backup"],
    gitOpts,
  );
  if (refRes.code !== 0) {
    throw new Error(`读取引用失败：${(refRes.stderr || refRes.stdout).trim() || `exit ${refRes.code}`}`);
  }

  const branches: GitBranchInfo[] = [];
  const tags: GitTagInfo[] = [];
  const backups: { ref: string; sha: string; date: string | null }[] = [];
  for (const line of refRes.stdout.split(/\r?\n/)) {
    if (!line) continue;
    const [ref, sha, date, author, subject] = line.split("\0");
    if (!ref || !sha) continue;
    if (ref.startsWith("refs/heads/")) {
      branches.push({
        ref,
        name: ref.slice("refs/heads/".length),
        kind: "local",
        sha,
        date: date || null,
        author: author || null,
        subject: subject || null,
        isHead: false,
      });
    } else if (ref.startsWith("refs/remotes/")) {
      const name = ref.slice("refs/remotes/".length);
      if (name.endsWith("/HEAD")) continue; // symbolic ref，避免重复条目
      branches.push({
        ref,
        name,
        kind: "remote",
        sha,
        date: date || null,
        author: author || null,
        subject: subject || null,
        isHead: false,
      });
    } else if (ref.startsWith("refs/tags/")) {
      tags.push({ ref, name: ref.slice("refs/tags/".length), sha, date: date || null, subject: subject || null });
    } else if (ref.startsWith("refs/backup/")) {
      backups.push({ ref, sha, date: date || null });
    }
  }

  const headRes = await git([...base, "rev-parse", "--verify", "HEAD"], gitOpts);
  const head = headRes.code === 0 ? headRes.stdout.trim() || null : null;
  const branchRes = await git([...base, "symbolic-ref", "--short", "HEAD"], gitOpts);
  const headBranch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
  for (const b of branches) b.isHead = b.kind === "local" && b.name === headBranch;

  const defaultBranch = (await detectDefaultBranch(repoDir)) ?? headBranch;
  const prog = await repoProgress(repoDir);

  // 选提交列表对应的 ref：显式指定 > HEAD 分支 > 默认分支 > 第一个本地分支 > HEAD
  const want = (opts.ref ?? "").trim();
  let chosen: string | null = null;
  if (want) {
    const found =
      branches.find((b) => b.ref === want || b.name === want) ?? tags.find((t) => t.ref === want || t.name === want);
    if (!found) throw new Error(`分支或 tag 不存在：${want}`);
    chosen = found.ref;
  } else if (headBranch && branches.some((b) => b.ref === `refs/heads/${headBranch}`)) {
    chosen = `refs/heads/${headBranch}`;
  } else if (defaultBranch && branches.some((b) => b.ref === `refs/heads/${defaultBranch}`)) {
    chosen = `refs/heads/${defaultBranch}`;
  } else if (branches.some((b) => b.kind === "local")) {
    chosen = branches.find((b) => b.kind === "local")!.ref;
  } else if (head) {
    chosen = "HEAD";
  }

  let total = 0;
  const items: GitCommitInfo[] = [];
  let hasMore = false;
  if (chosen) {
    const countRes = await git([...base, "rev-list", "--count", chosen], gitOpts);
    if (countRes.code === 0) total = Number(countRes.stdout.trim()) || 0;
    const logRes = await git(
      [...base, "log", `--format=${LOG_FMT}`, "--date=iso-strict", "-n", String(limit + 1), "--skip", String(skip), chosen],
      gitOpts,
    );
    if (logRes.code !== 0) {
      throw new Error(`读取提交历史失败：${(logRes.stderr || logRes.stdout).trim() || `exit ${logRes.code}`}`);
    }
    for (const line of logRes.stdout.split(/\r?\n/)) {
      if (!line) continue;
      const [sha, author, email, date, subject] = line.split("\0");
      if (!sha) continue;
      items.push({
        sha,
        short: sha.slice(0, 8),
        author: author || "",
        email: email || "",
        date: date || "",
        subject: subject || "",
      });
    }
    if (items.length > limit) {
      items.length = limit;
      hasMore = true;
    }
  }

  branches.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "local" ? -1 : 1));
  tags.sort((a, b) => a.name.localeCompare(b.name));
  backups.sort((a, b) => b.ref.localeCompare(a.ref));

  return {
    head,
    headBranch,
    defaultBranch: defaultBranch ?? null,
    shallow: prog.shallow,
    partial: prog.partial,
    branches: branches.slice(0, MAX_BRANCHES),
    branchesTruncated: branches.length > MAX_BRANCHES,
    tags: tags.slice(0, MAX_TAGS),
    tagsTruncated: tags.length > MAX_TAGS,
    backups: backups.slice(0, MAX_BACKUPS),
    commits: { ref: chosen ?? "", total, items, hasMore },
  };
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
    shallow: info.shallow,
    partial: info.partial,
    commits: info.commits,
    lfs,
    lastSyncAt: new Date().toISOString(),
  };
}
