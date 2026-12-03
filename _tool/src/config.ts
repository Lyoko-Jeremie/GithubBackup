/**
 * 配置与命令行解析。
 */

import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GROUPS_FILENAME } from "./groups.ts";
import { FROZEN_FILENAME } from "./frozen.ts";
import { registerSecret } from "./log.ts";
import { loadNetSpeeds, loadSpeedHistory, parseRate, type NetSpeeds, type SpeedHistory } from "./netspeed.ts";

export type Command =
  | "sync"
  | "list"
  | "verify"
  | "new"
  | "freeze"
  | "unfreeze"
  | "sync-state"
  | "migrate-backup";

export interface Config {
  rootDir: string;
  /** 项目备份目录（默认 <root>/backup；旧布局可指向根目录） */
  backupDir: string;
  toolDir: string;
  reposFile: string;
  command: Command;
  token: string | null;
  only: string[];
  /** 只处理指定分组（可多个；"未分组" 表示未归组项目），与 --only 取交集 */
  groups: string[];
  /** groups.json 的绝对路径 */
  groupsFile: string;
  /** frozen.json 的绝对路径（清单里尚未备份项目的冻结名单） */
  frozenFile: string;
  includeCode: boolean;
  includeWiki: boolean;
  includeRelease: boolean;
  includeLfs: boolean;
  withPrs: boolean;
  /** 单次运行的时间预算（秒），0 表示不限。到点保存进度后退出，下次继续 */
  timeBudgetSec: number;
  /** partial clone 策略：auto=先结构后内容；on=强制；off=只做浅克隆加深 */
  partial: "auto" | "on" | "off";
  /** 每段 deepen 的初始提交步长；null=按预期网络速率自动选择 */
  deepenStep: number | null;
  /** 覆盖所有主机的预期速率（字节/秒）；null=按 net-speeds.json 或默认值 */
  netSpeed: number | null;
  /** 速率配置文件路径 */
  netConfigFile: string;
  /** 已加载的速率表 */
  netSpeeds: NetSpeeds;
  /** 历史测速文件路径 */
  speedHistoryFile: string;
  /** 已加载的历史测速数据 */
  speedHistory: SpeedHistory;
  /** verify 时是否做 sha256 全量校验（默认开启，--no-hash 关闭） */
  hashAssets: boolean;
  /** verify 时做全量 git fsck（默认只做连通性检查） */
  deep: boolean;
  /** verify 时是否检查 git 对象库（--no-fsck 关闭） */
  fsck: boolean;
  includeDrafts: boolean;
  concurrency: number;
  assetConcurrency: number;
  retries: number;
  dryRun: boolean;
  force: boolean;
  /** 是否使用渐进式拉取（分批 deepen + 按 blob 分档）；--no-progressive 临时关闭 */
  progressive: boolean;
  /** freeze 时写入 meta 的备注（原因/来源） */
  freezeNote: string | null;
  /** freeze 时允许封存尚未同步完整的项目 */
  allowIncomplete: boolean;
  logDir: string;
}

const TOOL_DIR = resolve(import.meta.dir, "..");
/** 项目根：_tool 的上一级 */
const DEFAULT_ROOT = resolve(TOOL_DIR, "..");

/** 解析项目备份目录：显式参数按 rootDir 解析，否则默认 <root>/backup */
export function resolveBackupDir(rootDir: string, explicit: string | null): string {
  return explicit ? resolve(rootDir, explicit) : join(rootDir, "backup");
}

function intFlag(value: string | undefined, fallback: number, min: number, max = Number.MAX_SAFE_INTEGER): number {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < min || n > max) return fallback;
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
    backupDir: join(DEFAULT_ROOT, "backup"),
    toolDir: TOOL_DIR,
    reposFile: join(DEFAULT_ROOT, "repos.txt"),
    command: "sync",
    token: null,
    only: [],
    groups: [],
    groupsFile: "",
    frozenFile: "",
    includeCode: true,
    includeWiki: true,
    includeRelease: true,
    includeLfs: true,
    withPrs: false,
    timeBudgetSec: 0,
    partial: "auto",
    deepenStep: null,
    netSpeed: null,
    netConfigFile: "",
    netSpeeds: { defaultRate: 2 * 1024 * 1024, hosts: [] },
    speedHistoryFile: "",
    speedHistory: { version: 1, hosts: {} },
    hashAssets: true,
    deep: false,
    fsck: true,
    includeDrafts: false,
    concurrency: 2,
    assetConcurrency: 4,
    retries: 3,
    dryRun: false,
    force: false,
    progressive: true,
    freezeNote: null,
    allowIncomplete: false,
    logDir: join(TOOL_DIR, "logs"),
  };

  let explicitToken: string | null = null;
  let explicitRoot: string | null = null;
  let explicitBackupDir: string | null = null;
  let explicitRepos: string | null = null;
  let explicitNetConfig: string | null = null;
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
      case "freeze":
      case "unfreeze":
      case "sync-state":
      case "migrate-backup":
        if (!commandSet) {
          cfg.command = arg;
          commandSet = true;
        }
        break;
      case "--backup-dir":
        explicitBackupDir = next();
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
      case "--group":
        for (const item of next().split(",")) {
          const t = item.trim();
          if (t) cfg.groups.push(t);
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
      case "--time-budget":
        cfg.timeBudgetSec = intFlag(next(), 0, 0);
        break;
      case "--partial":
        {
          const v = next();
          if (v !== "auto" && v !== "on" && v !== "off") {
            throw new Error(`--partial 只接受 auto / on / off，收到：${v}`);
          }
          cfg.partial = v;
        }
        break;
      case "--deepen-step":
        {
          const v = intFlag(next(), -1, 10, 2000);
          if (v < 0) throw new Error(`--deepen-step 需要 10~2000 的整数`);
          cfg.deepenStep = v;
        }
        break;
      case "--net-speed":
        {
          const v = next();
          const rate = parseRate(v);
          if (!rate) throw new Error(`--net-speed 无法解析：${v}（示例：200KB、1.5MB）`);
          cfg.netSpeed = rate;
        }
        break;
      case "--net-config":
        explicitNetConfig = next();
        break;
      case "--hash":
        cfg.hashAssets = true;
        break;
      case "--no-hash":
        cfg.hashAssets = false;
        break;
      case "--deep":
        cfg.deep = true;
        break;
      case "--no-fsck":
        cfg.fsck = false;
        break;
      case "--include-drafts":
        cfg.includeDrafts = true;
        break;
      case "--concurrency":
        cfg.concurrency = intFlag(next(), 2, 1, 8);
        break;
      case "--asset-concurrency":
        cfg.assetConcurrency = intFlag(next(), 4, 1, 16);
        break;
      case "--retries":
        cfg.retries = intFlag(next(), 3, 0, 10);
        break;
      case "--dry-run":
        cfg.dryRun = true;
        break;
      case "--force":
        cfg.force = true;
        break;
      case "--no-progressive":
        cfg.progressive = false;
        break;
      case "--reason":
        cfg.freezeNote = next();
        break;
      case "--allow-incomplete":
        cfg.allowIncomplete = true;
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
  cfg.backupDir = resolveBackupDir(cfg.rootDir, explicitBackupDir);
  if (explicitRepos) {
    cfg.reposFile = resolve(cfg.rootDir, explicitRepos);
  } else if (explicitRoot) {
    // --root 换根目录时，默认清单也跟着换到新根目录，避免仍读默认根目录的 repos.txt
    cfg.reposFile = join(cfg.rootDir, "repos.txt");
  }
  cfg.netConfigFile = explicitNetConfig
    ? resolve(cfg.rootDir, explicitNetConfig)
    : join(cfg.rootDir, "net-speeds.json");
  cfg.netSpeeds = loadNetSpeeds(cfg.netConfigFile);
  cfg.speedHistoryFile = join(cfg.rootDir, "net-speed-history.json");
  cfg.groupsFile = join(cfg.rootDir, GROUPS_FILENAME);
  cfg.frozenFile = join(cfg.rootDir, FROZEN_FILENAME);
  cfg.speedHistory = loadSpeedHistory(cfg.speedHistoryFile);
  cfg.token = resolveToken(explicitToken, cfg.rootDir);
  cfg.logDir = join(cfg.toolDir, "logs");
  return cfg;
}

export function printHelp(): void {
  console.log(`代码仓库抢救性备份工具（GitHub / 其他 git 源）

用法：
  bun run _tool/src/index.ts [sync|list|verify|new|freeze|unfreeze] [选项]

命令：
  sync     创建/更新备份（默认）
  new      只处理 repos.txt 中尚未备份的新项目，已备份的一律跳过
  list     列出已备份项目及状态
  verify   校验备份完整性：文件存在、大小、sha256、git 对象库（fsck）、
           wiki/submodule、release 记录与落盘一致性
  freeze   冻结项目：之后 sync 不再访问它（连 API 都不调），备份原样保留
  unfreeze 解冻项目：恢复跟踪，下次 sync 继续更新
  sync-state 扫描各项目 meta.json，把列表摘要同步进根目录状态库
           backup-state.sqlite（启动/列表只读这个库；meta 仍是内容真相）
  migrate-backup 把根目录下已有的项目目录移入备份目录（默认 <根>/backup）

支持的来源：
  - GitHub：owner/repo、github.com/owner/repo、https://github.com/owner/repo
    备份 code + wiki + release（走 GitHub API）。
  - 其他 git 主机：任意 git URL，如
      https://git.tartarus.org/simon/putty.git
      https://gitlab.com/group/sub/repo.git
      git@git.example.com:group/repo.git
    只备份 git 仓库代码（全历史/全分支/tag/submodule/LFS），不调用平台 API。

选项：
  --repos <file>            项目清单，默认 <根>/repos.txt
  --only <target>           只处理指定项目：owner/repo 或 git URL，可重复或逗号分隔
  --group <name>            只处理指定分组（可重复或逗号分隔）；"未分组" 表示未归组项目，
                            与 --only 同时给出时取交集。分组配置见 <根>/groups.json
  --token <token>           直接指定 GitHub token（默认读 GH_TOKEN 环境变量 / GH_TOKEN.txt）
  --root <dir>              备份根目录，默认为 _tool 的上一级
  --backup-dir <dir>        项目备份目录，默认 <根>/backup；可指向其他磁盘，
                            相对路径按 <根> 解析（旧布局可设为根目录本身）
  --no-code                 跳过代码仓库
  --no-wiki                 跳过 wiki（仅 GitHub）
  --no-release              跳过 release（仅 GitHub）
  --no-lfs                  跳过 Git LFS 对象
  --with-prs                额外拉取 refs/pull/*（仅 GitHub，体积可能很大）
  --time-budget <秒>        单次运行的时间预算，默认 0（不限）。到点后不再启动新段、
                            保存进度并退出，下次从断点继续；已启动的段会跑完
  --partial <mode>          partial clone 策略：auto（默认，先拉结构再按大小补内容）、
                            on（强制）、off（只做浅克隆逐步加深）
  --deepen-step <n>         浅克隆每次加深的提交数（10~2000），默认按预期网络速率自动选择
  --net-speed <rate>        覆盖本次运行的预期网络速率，如 200KB、1.5MB/s
  --net-config <file>       速率配置文件，默认 <根>/net-speeds.json
  --hash                    兼容旧用法（现默认记录 sha256，用 --no-hash 关闭）
  --no-hash                 verify 时跳过 sha256 校验，只查存在性与大小
  --deep                    verify 时做全量 git fsck，并检查 LFS、submodule、工作区缺失文件
  --no-fsck                 verify 时跳过 git fsck（只查引用与落盘文件）
  --include-drafts          包含 draft release（需有权限）
  --concurrency <n>         项目级并发，默认 2（1~8）
  --asset-concurrency <n>   release 资产并发，默认 4（1~16）
  --retries <n>             网络重试次数，默认 3
  --dry-run                 只打印计划，不做修改
  --force                   目录已存在但无 meta.json 时强制接管
  --no-progressive          临时关闭渐进式拉取（一次性全量拉取，时间预算不生效）
  --reason <文本>           freeze 时写入 meta 的备注（冻结原因，可省略）
  --allow-incomplete        freeze 时允许封存尚未同步完整的项目（默认拒绝）
  -h, --help                显示帮助

网络速率配置（默认 <根>/net-speeds.json）：
  {
    "default": "2MB",
    "hosts": { "github.com": "200KB", "*.example.com": "50KB" }
  }
  速率单位支持 B/KB/MB/GB（1024 进制），可带 /s；hosts 里可用 *. 通配后缀。
  速率越低，blob 分档越密、每次 deepen 的提交数越小，单段传得更短更稳；
  速率越高，档位越粗，减少反复协商的往返开销。

示例：
  bun run _tool/src/index.ts sync
  bun run _tool/src/index.ts new
  bun run _tool/src/index.ts sync --only yt-dlp/yt-dlp
  bun run _tool/src/index.ts sync --group legado
  bun run _tool/src/index.ts verify --group 未分组
  bun run _tool/src/index.ts sync --only git.tartarus.org/simon/putty
  bun run _tool/src/index.ts list
  bun run _tool/src/index.ts freeze --only yt-dlp/yt-dlp --reason "作者已弃坑"
  bun run _tool/src/index.ts unfreeze --only yt-dlp/yt-dlp
`);
}
