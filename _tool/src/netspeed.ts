/**
 * 按域名配置预期网络速率，并据此决定渐进式拉取的分块参数。
 *
 * 配置文件（默认 <根目录>/net-speeds.json，可用 --net-config 指定）：
 * {
 *   "default": "2MB",
 *   "hosts": {
 *     "github.com": "200KB",
 *     "gitlab.com": "500KB",
 *     "*.example.com": "50KB"
 *   }
 * }
 *
 * 单位支持 B/KB/MB/GB（1024 进制，也接受 KiB/MiB/GiB 与简写 K/M/G），可带 /s。
 * 速率越低，blob 分档越密、每次 deepen 的提交数越小，尽量让单段传得更短；
 * 速率越高，档位越粗，减少反复协商的往返开销。
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { log } from "./log.ts";

const KB = 1024;
const MB = 1024 * 1024;
const GB = 1024 * 1024 * 1024;

/** 没有配置时的保守假设：2MB/s */
const DEFAULT_RATE = 2 * MB;

export type RateTier = "slow" | "medium" | "standard" | "fast";

export interface RatePlan {
  tier: RateTier;
  /** blob:limit 档位，从低到高 */
  filterLimits: string[];
  /** 每段 deepen 的提交数 */
  deepenStep: number;
}

export interface NetSpeedEntry {
  /** 主机名模式，支持精确匹配或 *.example.com */
  pattern: string;
  /** 字节/秒 */
  rate: number;
}

export interface NetSpeeds {
  defaultRate: number;
  hosts: NetSpeedEntry[];
}

/** 解析 "200KB"、"1.5MB/s"、"50k" 之类的速率，返回字节/秒 */
export function parseRate(text: string): number | null {
  const m = /^\s*([\d.]+)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib)?\s*(?:\/\s*s|ps|p\/s)?\s*$/i.exec(text);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  const unit = (m[2] ?? "b").toLowerCase();
  const mul = unit === "b" ? 1 : unit.startsWith("g") ? GB : unit.startsWith("m") ? MB : KB;
  return Math.max(1, Math.round(n * mul));
}

/** 把字节/秒格式化成便于日志阅读的形式 */
export function formatRate(bytesPerSec: number): string {
  if (bytesPerSec >= GB) return `${(bytesPerSec / GB).toFixed(1)}GB`;
  if (bytesPerSec >= MB) return `${(bytesPerSec / MB).toFixed(1)}MB`;
  if (bytesPerSec >= KB) return `${Math.round(bytesPerSec / KB)}KB`;
  return `${Math.round(bytesPerSec)}B`;
}

export function loadNetSpeeds(file: string): NetSpeeds {
  const fallback: NetSpeeds = { defaultRate: DEFAULT_RATE, hosts: [] };
  if (!existsSync(file)) return fallback;
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as {
      default?: string;
      hosts?: Record<string, string>;
    };
    const def = raw.default ? parseRate(raw.default) : null;
    if (raw.default && def === null) {
      log.warn(`net-speeds.json 的 default 无法解析：${raw.default}，使用默认 2MB/s`);
    }
    const hosts: NetSpeedEntry[] = [];
    for (const [pattern, value] of Object.entries(raw.hosts ?? {})) {
      const rate = parseRate(String(value));
      if (rate) {
        hosts.push({ pattern: pattern.trim().toLowerCase(), rate });
      } else {
        log.warn(`net-speeds.json 中 ${pattern} 的速率无法解析：${value}`);
      }
    }
    return { defaultRate: def ?? DEFAULT_RATE, hosts };
  } catch (err) {
    log.warn(`读取 ${file} 失败，使用默认速率：${err instanceof Error ? err.message : String(err)}`);
    return fallback;
  }
}

function normalizeHost(host: string): string {
  return host
    .trim()
    .toLowerCase()
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "");
}

/** 按主机名查配置里的速率：精确匹配优先，其次是最长的通配后缀，没匹配返回 null */
export function matchHostRate(speeds: NetSpeeds, host: string): number | null {
  const h = normalizeHost(host);
  if (!h) return null;
  let best: { specificity: number; rate: number } | null = null;
  for (const entry of speeds.hosts) {
    const p = entry.pattern;
    let match = false;
    let specificity = 0;
    if (p.startsWith("*.")) {
      const suffix = p.slice(1); // ".example.com"
      const root = p.slice(2);
      if (h === root || h.endsWith(suffix)) {
        match = true;
        specificity = suffix.length;
      }
    } else if (h === p) {
      match = true;
      // 精确匹配永远优先于通配
      specificity = p.length + 10_000;
    }
    if (match && (!best || specificity > best.specificity)) {
      best = { specificity, rate: entry.rate };
    }
  }
  return best?.rate ?? null;
}

/** 按主机名查预期速率：配置匹配优先，否则回落到 default */
export function rateForHost(speeds: NetSpeeds, host: string): number {
  return matchHostRate(speeds, host) ?? speeds.defaultRate;
}

/**
 * 按速率选分档密度与 deepen 步长。
 * - slow（<512KB/s）：档位最密，单段尽量小
 * - medium（<4MB/s）：中等
 * - standard（<8MB/s）：默认 6 档
 * - fast（≥8MB/s）：5 档，减少往返
 */
export function planForRate(bytesPerSec: number): RatePlan {
  if (bytesPerSec < 512 * KB) {
    return {
      tier: "slow",
      filterLimits: ["10k", "30k", "100k", "300k", "600k", "1m", "3m", "10m", "30m", "100m", "1g"],
      deepenStep: 50,
    };
  }
  if (bytesPerSec < 4 * MB) {
    return {
      tier: "medium",
      filterLimits: ["10k", "100k", "300k", "1m", "3m", "10m", "30m", "100m", "1g"],
      deepenStep: 100,
    };
  }
  if (bytesPerSec < 8 * MB) {
    return {
      tier: "standard",
      filterLimits: ["10k", "100k", "1m", "10m", "100m", "1g"],
      deepenStep: 200,
    };
  }
  return {
    tier: "fast",
    filterLimits: ["100k", "1m", "10m", "100m", "1g"],
    deepenStep: 500,
  };
}

// ---------------- 历史测速：用实际传输速度代替凭感觉写的预期值 ----------------

export interface SpeedSample {
  at: string;
  /** 字节/秒 */
  bps: number;
  /** 本次传输的字节数，0 表示未知 */
  bytes: number;
}

export interface SpeedHistory {
  version: number;
  hosts: Record<string, { samples: SpeedSample[] }>;
}

/** 每个域名最多保留多少条样本（足够算中位数，又不会让文件膨胀） */
const HISTORY_MAX_SAMPLES = 20;
/** 估算时只看最近多少条，避免很久以前的网络环境干扰 */
const HISTORY_WINDOW = 10;

export function loadSpeedHistory(file: string): SpeedHistory {
  const empty: SpeedHistory = { version: 1, hosts: {} };
  try {
    if (!existsSync(file)) return empty;
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<SpeedHistory>;
    const hosts: SpeedHistory["hosts"] = {};
    for (const [key, value] of Object.entries(raw.hosts ?? {})) {
      const samples = Array.isArray(value?.samples)
        ? value.samples
            .filter(
              (s): s is SpeedSample =>
                !!s && typeof s.bps === "number" && Number.isFinite(s.bps) && s.bps > 0,
            )
            .map((s) => ({
              at: typeof s.at === "string" ? s.at : new Date().toISOString(),
              bps: Math.round(s.bps),
              bytes: typeof s.bytes === "number" && s.bytes > 0 ? Math.round(s.bytes) : 0,
            }))
            .slice(-HISTORY_MAX_SAMPLES)
        : [];
      if (samples.length > 0) hosts[normalizeHost(key)] = { samples };
    }
    return { version: 1, hosts };
  } catch (err) {
    log.debug(`读取测速历史失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    return empty;
  }
}

/** 某主机的历史样本数 */
export function historySampleCount(history: SpeedHistory, host: string): number {
  return history.hosts[normalizeHost(host)]?.samples.length ?? 0;
}

/** 最近 N 条样本的中位数；没有样本返回 null */
export function estimateFromHistory(history: SpeedHistory, host: string): number | null {
  const entry = history.hosts[normalizeHost(host)];
  if (!entry || entry.samples.length === 0) return null;
  const recent = entry.samples
    .slice(-HISTORY_WINDOW)
    .map((s) => s.bps)
    .sort((a, b) => a - b);
  const mid = Math.floor(recent.length / 2);
  return recent.length % 2 === 1 ? recent[mid] : Math.round((recent[mid - 1] + recent[mid]) / 2);
}

/** 写入串行化：并发项目同时结束一段时也不会互相覆盖 */
let writeQueue: Promise<void> = Promise.resolve();

/** 记录一次实际传输速度（按域名归档，自动裁剪旧样本） */
export function recordTransferSpeed(file: string, host: string, bps: number, bytes: number): Promise<void> {
  const h = normalizeHost(host);
  if (!h || !Number.isFinite(bps) || bps <= 0) return Promise.resolve();
  writeQueue = writeQueue
    .then(() => {
      const history = loadSpeedHistory(file);
      const entry = history.hosts[h] ?? { samples: [] };
      entry.samples.push({
        at: new Date().toISOString(),
        bps: Math.round(bps),
        bytes: Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0,
      });
      entry.samples = entry.samples.slice(-HISTORY_MAX_SAMPLES);
      history.hosts[h] = entry;
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, JSON.stringify(history, null, 2), "utf8");
    })
    .catch((err) => {
      log.debug(`写测速历史失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
    });
  return writeQueue;
}

/**
 * 从 git 的进度输出里取实际传输速度。
 * 形如：Receiving objects: 100% (123/123), 50.20 MiB | 1.20 MiB/s, done.
 * 同一段输出可能出现多次（fetch 多路），取最后一次。
 */
export function parseTransferSpeed(text: string): { bps: number; bytes: number } | null {
  const re =
    /Receiving objects:\s+100%\s+\(\d+\/\d+\),\s+([\d.]+)\s+(B|[KMGT]iB)\s+\|\s+([\d.]+)\s+(B|[KMGT]iB)\/s/gi;
  let last: RegExpExecArray | null = null;
  for (let m = re.exec(text); m; m = re.exec(text)) last = m;
  if (!last) return null;
  const bytes = unitToBytes(Number(last[1]), last[2]);
  const bps = unitToBytes(Number(last[3]), last[4]);
  if (!Number.isFinite(bps) || bps <= 0) return null;
  return { bps: Math.round(bps), bytes: Number.isFinite(bytes) ? Math.round(bytes) : 0 };
}

function unitToBytes(n: number, unit: string): number {
  const u = unit.toLowerCase();
  if (u === "b") return n;
  const pow = u.startsWith("k") ? 1 : u.startsWith("m") ? 2 : u.startsWith("g") ? 3 : 4;
  return n * 1024 ** pow;
}

export type RateSource = "override" | "history" | "config" | "default";

/** 选速优先级：--net-speed 显式参数 > 该域名历史中位数 > 配置文件匹配 > 配置 default */
export function chooseRate(opts: {
  override: number | null;
  history: SpeedHistory;
  speeds: NetSpeeds;
  host: string;
}): { rate: number; source: RateSource; samples: number } {
  const samples = historySampleCount(opts.history, opts.host);
  if (opts.override) return { rate: opts.override, source: "override", samples };
  const hist = estimateFromHistory(opts.history, opts.host);
  if (hist) return { rate: hist, source: "history", samples };
  const matched = matchHostRate(opts.speeds, opts.host);
  if (matched) return { rate: matched, source: "config", samples };
  return { rate: opts.speeds.defaultRate, source: "default", samples };
}
