/**
 * 极简日志：控制台 + 追加写入文件。
 * 所有消息先脱敏，避免 token 落盘。
 *
 * 并发归属：项目级并发时用 AsyncLocalStorage 记录「当前项目」标签，
 * syncOne 在 withLabel 里执行，期间所有日志（含 git 的进度流）自动带
 * `[项目] ` 前缀，控制台、日志文件与界面都能看出这行属于哪个项目。
 * 标签只影响显示，不改变任何被解析的 stdout/stderr 原文。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

let logFile: string | null = null;
let secrets: string[] = [];

const labelStore = new AsyncLocalStorage<string>();

/** 在标签作用域内执行：该异步调用链上的所有日志都会自动加前缀 */
export function withLabel<T>(label: string, fn: () => Promise<T>): Promise<T> {
  return labelStore.run(label, fn);
}

/** 当前异步上下文的项目标签（主流程为 null） */
export function currentLabel(): string | null {
  return labelStore.getStore() ?? null;
}

function labelPrefix(): string {
  const label = labelStore.getStore();
  return label ? `[${label}] ` : "";
}

export function registerSecret(value: string | undefined | null): void {
  if (!value) return;
  const v = value.trim();
  if (v.length >= 8) secrets.push(v);
}

function redact(input: string): string {
  let out = input;
  for (const s of secrets) {
    if (!s) continue;
    out = out.split(s).join("***");
  }
  return out;
}

export function initLog(file: string): void {
  logFile = file;
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, `\n===== ${new Date().toISOString()} =====\n`, "utf8");
}

/** 多行内容逐行加前缀（空行保持空行），避免错误堆栈的后续行无法归属 */
function stamp(msg: string): string {
  const pre = labelPrefix();
  if (!pre) return msg;
  return msg
    .split("\n")
    .map((line) => (line ? pre + line : line))
    .join("\n");
}

/** 当前是否停留在一条未换行的进度行上：普通日志前先换行，避免被 \r 覆盖 */
let progressActive = false;

function endProgress(): void {
  if (!progressActive) return;
  progressActive = false;
  process.stdout.write("\n");
}

function write(level: string, msg: string, withPrefix = true): void {
  const body = withPrefix ? stamp(msg) : msg;
  const line = `[${new Date().toISOString()}] [${level}] ${redact(body)}`;
  if (logFile) {
    try {
      appendFileSync(logFile, line + "\n", "utf8");
    } catch {
      /* 日志写失败不影响主流程 */
    }
  }
}

export const log = {
  /** 行内进度（\r 刷新，不写日志文件）：CLI 显示同一行，界面按项目分槽 */
  progress(msg: string): void {
    process.stdout.write(`\r${redact(stamp(msg))}`);
    progressActive = true;
  },
  info(msg: string): void {
    endProgress();
    console.log(redact(stamp(msg)));
    write("INFO", msg);
  },
  warn(msg: string): void {
    endProgress();
    console.warn(redact(stamp(`⚠ ${msg}`)));
    write("WARN", msg);
  },
  error(msg: string): void {
    endProgress();
    console.error(redact(stamp(`✗ ${msg}`)));
    write("ERROR", msg);
  },
  ok(msg: string): void {
    endProgress();
    console.log(redact(stamp(`✓ ${msg}`)));
    write("OK", msg);
  },
  /** 原始输出（不带前缀），保留给一次性写入的场景 */
  raw(chunk: string): void {
    endProgress();
    process.stdout.write(redact(chunk));
  },
  section(title: string): void {
    endProgress();
    // 标题本身就是项目名（并发时也能归属），不再叠加标签前缀
    const line = `\n=== ${title} ===`;
    console.log(line);
    write("INFO", line, false);
  },
  debug(msg: string): void {
    if (process.env.GB_DEBUG) {
      endProgress();
      console.log(redact(stamp(`· ${msg}`)));
    }
    write("DEBUG", msg);
  },
};

/**
 * git 进度流（`\r` 刷新行）的带标签输出器。
 *
 * 每个流一个实例：按 `\r` / `\n` 维护「是否在行首」，只在该加的时候加
 * `[项目] ` 前缀，因此不会把一个进度行拆成多段、每段都重复前缀。
 * 同时把完整行写进日志文件，避免进度片段刷屏。
 */
export class StreamWriter {
  private readonly label: string | null;
  private line = "";
  private atLineStart = true;

  constructor() {
    this.label = labelStore.getStore() ?? null;
  }

  push(text: string): void {
    if (!text) return;
    let out = "";
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (this.atLineStart) {
        if (this.label) out += `[${this.label}] `;
        this.atLineStart = false;
      }
      if (ch === "\r" || ch === "\n") {
        out += ch;
        if (ch === "\r" && text[i + 1] === "\n") {
          out += "\n";
          i++;
        }
        this.atLineStart = true;
        this.flushLine();
      } else {
        out += ch;
        this.line += ch;
      }
    }
    if (out) {
      process.stdout.write(redact(out));
      // 以 \r 结尾（尚未换行）时，后续普通日志需要先换行，避免被进度行覆盖
      if (out.endsWith("\r")) progressActive = true;
    }
  }

  /** 流结束时收尾：把没有换行结尾的最后一行输出出去 */
  flush(): void {
    if (!this.line && !this.atLineStart) return;
    if (this.line) this.flushLine();
  }

  private flushLine(): void {
    const text = this.line;
    this.line = "";
    if (!text.trim()) return;
    const pre = this.label ? `[${this.label}] ` : "";
    write("RAW", pre + text, false);
  }
}
