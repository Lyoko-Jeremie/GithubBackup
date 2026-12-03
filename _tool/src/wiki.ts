/**
 * wiki 同步。
 * GitHub wiki 是独立 git 仓库：https://github.com/<owner>/<repo>.wiki.git
 * 不存在时 clone 会报 "repository not found"，记录为 absent，不视为失败。
 */

import { existsSync } from "node:fs";
import { join } from "node:path";
import { checkoutBranch, cloneRepo, fetchRepo, git, inspectRepo } from "./git.ts";
import { log } from "./log.ts";
import type { WikiRecord } from "./types.ts";

export interface WikiSyncOptions {
  projectDir: string;
  wikiUrl: string;
  token: string | null;
  dryRun: boolean;
  /** 渐进式拉取参数（与 code 共用）：弱网下 wiki 也分段 */
  budgetMs?: number;
  partial?: "auto" | "on" | "off";
  deepenStep?: number;
  deepenStepExplicit?: boolean;
  progressive?: boolean;
  filterLimits?: string[];
  retries?: number;
  speedHistoryFile?: string;
  host?: string;
  recordSpeed?: boolean;
}

/** 用 ls-remote 探测 wiki 是否存在 */
async function probeWiki(wikiUrl: string, token: string | null): Promise<boolean> {
  const r = await git(["ls-remote", "--heads", wikiUrl], { token });
  if (r.code === 0) {
    return r.stdout.trim().length > 0;
  }
  const text = `${r.stderr}${r.stdout}`.toLowerCase();
  if (text.includes("not found") || text.includes("could not read username") || text.includes("repository not found")) {
    return false;
  }
  // 网络等其他错误：向上抛，由调用方记录
  throw new Error(`探测 wiki 失败：${(r.stderr || r.stdout).trim().split(/\r?\n/).slice(-3).join("\n")}`);
}

/** 取 wiki 仓库的默认分支（通常是 master） */
async function wikiDefaultBranch(wikiDir: string, wikiUrl: string, token: string | null): Promise<string> {
  const r = await git(["ls-remote", "--symref", wikiUrl, "HEAD"], { token });
  if (r.code === 0) {
    const m = /ref:\s+refs\/heads\/(\S+)\s+HEAD/.exec(r.stdout);
    if (m) return m[1];
  }
  return "master";
}

export async function syncWiki(opts: WikiSyncOptions): Promise<WikiRecord> {
  const wikiDir = join(opts.projectDir, "wiki");
  const hasLocal = existsSync(join(wikiDir, ".git"));
  const now = new Date().toISOString();

  if (opts.dryRun) {
    return { status: "ok", lastSyncAt: now };
  }

  let remoteExists: boolean;
  try {
    remoteExists = await probeWiki(opts.wikiUrl, opts.token);
  } catch (err) {
    return {
      status: "error",
      lastSyncAt: now,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!remoteExists) {
    if (hasLocal) {
      log.info("远程 wiki 已不存在，本地保留，不做改动");
      const info = await inspectRepo(wikiDir);
      return {
        status: "ok",
        head: info.head,
        sizePackKb: info.sizePackKb,
        lastSyncAt: now,
      };
    }
    return { status: "absent", lastSyncAt: now };
  }

  if (!hasLocal) {
    log.info("克隆 wiki…");
    try {
      await cloneRepo(wikiDir, opts.wikiUrl, {
        projectDir: opts.projectDir,
        token: opts.token,
        budgetMs: opts.budgetMs,
        partial: opts.partial,
        deepenStep: opts.deepenStep,
        deepenStepExplicit: opts.deepenStepExplicit,
        progressive: opts.progressive,
        filterLimits: opts.filterLimits,
        retries: opts.retries,
        speedHistoryFile: opts.speedHistoryFile,
        host: opts.host,
        recordSpeed: opts.recordSpeed,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 探测说有，clone 却失败，视为错误
      return { status: "error", lastSyncAt: now, error: msg };
    }
  } else {
    try {
      await fetchRepo(wikiDir, {
        token: opts.token,
        budgetMs: opts.budgetMs,
        partial: opts.partial,
        deepenStep: opts.deepenStep,
        deepenStepExplicit: opts.deepenStepExplicit,
        progressive: opts.progressive,
        filterLimits: opts.filterLimits,
        retries: opts.retries,
        speedHistoryFile: opts.speedHistoryFile,
        host: opts.host,
        recordSpeed: opts.recordSpeed,
      });
    } catch (err) {
      return {
        status: "error",
        lastSyncAt: now,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  try {
    const branch = await wikiDefaultBranch(wikiDir, opts.wikiUrl, opts.token);
    const co = await checkoutBranch(wikiDir, branch, opts.token);
    const info = await inspectRepo(wikiDir);
    return {
      status: co.ok ? "ok" : "partial",
      head: info.head,
      sizePackKb: info.sizePackKb,
      lastSyncAt: now,
      error: co.ok
        ? undefined
        : co.error ?? `工作区有 ${co.missing} 个文件未能检出（受 Windows 文件名限制），对象库完整`,
    };
  } catch (err) {
    log.warn(`wiki 分支对齐失败（保留已有内容）：${err instanceof Error ? err.message : String(err)}`);
  }

  const info = await inspectRepo(wikiDir);
  return {
    status: "ok",
    head: info.head,
    sizePackKb: info.sizePackKb,
    lastSyncAt: now,
  };
}
