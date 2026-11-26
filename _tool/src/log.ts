/**
 * 极简日志：控制台 + 追加写入文件。
 * 所有消息先脱敏，避免 token 落盘。
 */

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

let logFile: string | null = null;
let secrets: string[] = [];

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

function write(level: string, msg: string): void {
  const line = `[${new Date().toISOString()}] [${level}] ${redact(msg)}`;
  if (logFile) {
    try {
      appendFileSync(logFile, line + "\n", "utf8");
    } catch {
      /* 日志写失败不影响主流程 */
    }
  }
}

export const log = {
  info(msg: string): void {
    console.log(redact(msg));
    write("INFO", msg);
  },
  warn(msg: string): void {
    console.warn(`⚠ ${redact(msg)}`);
    write("WARN", msg);
  },
  error(msg: string): void {
    console.error(`✗ ${redact(msg)}`);
    write("ERROR", msg);
  },
  ok(msg: string): void {
    console.log(`✓ ${redact(msg)}`);
    write("OK", msg);
  },
  /** 原始输出（git 进度等），不加前缀、不换行 */
  raw(chunk: string): void {
    process.stdout.write(redact(chunk));
  },
  /** 控制台原样输出（用于 git 进度里的 \r 刷新） */
  consoleWrite(text: string): void {
    process.stdout.write(redact(text));
  },
  /** 只把完整行写进日志，避免进度片段刷屏 */
  logRawLines(text: string): void {
    for (const seg of text.split(/[\r\n]+/)) {
      if (seg.trim()) write("RAW", seg);
    }
  },
  section(title: string): void {
    const line = `\n=== ${title} ===`;
    console.log(line);
    write("INFO", line);
  },
  debug(msg: string): void {
    if (process.env.GB_DEBUG) {
      console.log(`· ${redact(msg)}`);
    }
    write("DEBUG", msg);
  },
};
