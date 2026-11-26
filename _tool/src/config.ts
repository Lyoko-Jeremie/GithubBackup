/**
 * 配置与命令行解析。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { registerSecret } from "./log.ts";

export type Command = "sync" | "list" | "verify" | "new";

export interface Config {
  rootDir: string;
  toolDir: string;
  reposFile: string;
  command: Command;
  token: string | null;
  only: string[];
  includeCode: boolean;
  includeWiki: boolean;
  includeRelease: boolean;
  includeLfs: boolean;
  withPrs: boolean;
  hashAssets: boolean;
  includeDrafts: boolean;
  concurrency: number;
  assetConcurrency: number;
  retries: number;
  dryRun: boolean;
  force: boolean;
  logDir: string;
}

const TOOL_DIR = resolve(import.meta.dir, "..");
/** 项目根：_tool 的上一级 */
const DEFAULT_ROOT = resolve(TOOL_DIR, "..");

function intFlag(value: string | undefined, fallback: number, min: number): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min) return fallback;
  return n;
}

/** 从 GH_TOKEN.txt 里取第一行有效内容 */
function readTokenFile(file: string): string | null {
  try {
    if (!existsSync(file)) return null;
    const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
    for (const line of text.split(/\r?\n/)) {
      const v = line.trim();
      if (!v || v.startsWith("#")) continue;
      return v;
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 优先 gh CLI 的登录态，失败返回 null */
function readGhToken(): string | null {
  try {
    const proc = Bun.spawnSync(["gh", "auth", "token"], {
      stdout: "pipe",
      stderr: "pipe",
      timeout: 5000,
      env: { ...process.env },
    });
    if (proc.exitCode !== 0) return null;
    const out = proc.stdout.toString().trim();
    return out || null;
  } catch {
    return null;
  }
}

/**
 * token 优先级：--token > GH_TOKEN > GITHUB_TOKEN > 根目录 GH_TOKEN.txt > gh auth token
 */
export function resolveToken(explicit: string | null, rootDir: string): string | null {
  if (explicit && explicit.trim()) {
    registerSecret(explicit);
    return explicit.trim();
  }
  for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) {
    const v = process.env[key]?.trim();
    if (v) {
      registerSecret(v);
      return v;
    }
  }
  for (const file of [join(rootDir, "GH_TOKEN.txt"), join(TOOL_DIR, "GH_TOKEN.txt"), join(rootDir, "GH_TOKEN")]) {
    const v = readTokenFile(file);
    if (v) {
      registerSecret(v);
      return v;
    }
  }
  const gh = readGhToken();
  if (gh) {
    registerSecret(gh);
    return gh;
  }
  return null;
}

export function parseArgs(argv: string[]): Config {
  const cfg: Config = {
    rootDir: DEFAULT_ROOT,
    toolDir: TOOL_DIR,
    reposFile: join(DEFAULT_ROOT, "repos.txt"),
    command: "sync",
    token: null,
    only: [],
    includeCode: true,
    includeWiki: true,
    includeRelease: true,
    includeLfs: true,
    withPrs: false,
    hashAssets: false,
    includeDrafts: false,
    concurrency: 1,
    assetConcurrency: 4,
    retries: 3,
    dryRun: false,
    force: false,
    logDir: join(TOOL_DIR, "logs"),
  };

  let explicitToken: string | null = null;
  let explicitRoot: string | null = null;
  let explicitRepos: string | null = null;
  let commandSet = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = (): string => {
      const v = argv[++i];
      if (v === undefined) throw new Error(`参数 ${arg} 缺少取值`);
      return v;
    };

    switch (arg) {
      case "sync":
      case "list":
      case "verify":
      case "new":
        if (!commandSet) {
          cfg.command = arg;
          commandSet = true;
        }
        break;
      case "--repos":
        explicitRepos = next();
        break;
      case "--only":
        for (const item of next().split(",")) {
          const t = item.trim();
          if (t) cfg.only.push(t);
        }
        break;
      case "--token":
        explicitToken = next();
        break;
      case "--root":
        explicitRoot = next();
        break;
      case "--no-code":
        cfg.includeCode = false;
        break;
      case "--no-wiki":
        cfg.includeWiki = false;
        break;
      case "--no-release":
        cfg.includeRelease = false;
        break;
      case "--no-lfs":
        cfg.includeLfs = false;
        break;
      case "--with-prs":
        cfg.withPrs = true;
        break;
      case "--hash":
        cfg.hashAssets = true;
        break;
      case "--include-drafts":
        cfg.includeDrafts = true;
        break;
      case "--concurrency":
        cfg.concurrency = intFlag(next(), 1, 1);
        break;
      case "--asset-concurrency":
        cfg.assetConcurrency = intFlag(next(), 4, 1);
        break;
      case "--retries":
        cfg.retries = intFlag(next(), 3, 0);
        break;
      case "--dry-run":
        cfg.dryRun = true;
        break;
      case "--force":
        cfg.force = true;
        break;
      case "--help":
      case "-h":
        printHelp();
        process.exit(0);
        break;
      default:
        if (arg.startsWith("-")) {
          throw new Error(`未知参数：${arg}（用 --help 查看用法）`);
        }
        // 允许直接传 owner/repo
        if (arg.includes("/")) {
          cfg.only.push(arg);
        } else {
          throw new Error(`无法识别的参数：${arg}`);
        }
    }
  }

  if (explicitRoot) {
    cfg.rootDir = resolve(explicitRoot);
  }
  if (explicitRepos) {
    cfg.reposFile = resolve(cfg.rootDir, explicitRepos);
  }
  cfg.token = resolveToken(explicitToken, cfg.rootDir);
  cfg.logDir = join(cfg.toolDir, "logs");
  return cfg;
}

export function printHelp(): void {
  console.log(`GitHub 抢救性备份工具

用法：
  bun run _tool/src/index.ts [sync|list|verify] [选项]

命令：
  sync     创建/更新备份（默认）
  new      只处理 repos.txt 中尚未备份的新项目，已备份的一律跳过
  list     列出已备份项目及状态
  verify   校验本地文件与 meta 记录是否一致

选项：
  --repos <file>            项目清单，默认 <根>/repos.txt
  --only <owner/repo>       只处理指定项目，可重复或逗号分隔
  --token <token>           直接指定 token（默认读 GH_TOKEN 环境变量 / GH_TOKEN.txt）
  --root <dir>              备份根目录，默认为 _tool 的上一级
  --no-code                 跳过代码仓库
  --no-wiki                 跳过 wiki
  --no-release              跳过 release
  --no-lfs                  跳过 Git LFS 对象
  --with-prs                额外拉取 refs/pull/*（体积可能很大）
  --hash                    同步时总是记录 sha256；verify 时加此项做全量哈希校验
  --include-drafts          包含 draft release（需有权限）
  --concurrency <n>         项目级并发，默认 1
  --asset-concurrency <n>   release 资产并发，默认 4
  --retries <n>             网络重试次数，默认 3
  --dry-run                 只打印计划，不做修改
  --force                   目录已存在但无 meta.json 时强制接管
  -h, --help                显示帮助

示例：
  bun run _tool/src/index.ts sync
  bun run _tool/src/index.ts new
  bun run _tool/src/index.ts sync --only yt-dlp/yt-dlp
  bun run _tool/src/index.ts list
`);
}
