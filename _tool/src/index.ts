#!/usr/bin/env bun
/**
 * CLI 入口：sync / list / verify
 */

import { cpSync, existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs, printHelp, type Config } from "./config.ts";
import {
  BudgetExceededError,
  checkoutBranch,
  cloneRepo,
  detectDefaultBranch,
  EmptyRepositoryError,
  fetchRepo,
  getHead,
  git,
  inspectRepo,
  pinHead,
  repoGitArgs,
  repoProgress,
  syncLfs,
  syncPhase,
  syncSubmodules,
  toCodeRecord,
  type FetchOutcome,
} from "./git.ts";
import { GitHub, NotFoundError, parseDigest, sha256File, type GhRepo } from "./github.ts";
import { initLog, log, withLabel } from "./log.ts";
import { chooseRate, formatRate, planForRate } from "./netspeed.ts";
import {
  applyRepoInfo,
  defaultMeta,
  findProjectDirs,
  findProjectDirsAny,
  freezeFingerprint,
  isFullyFrozen,
  isStageFrozen,
  metaPath,
  parseReposFile,
  projectDirFor,
  readMeta,
  replaceReposEntry,
  writeMetaAsync,
} from "./meta.ts";
import {
  contentSignature,
  ensureState,
  rowFromMeta,
  statePath,
  StateStore,
  targetFromRow,
  type StateRow,
} from "./state.ts";
import { sanitizeSegment } from "./paths.ts";
import { syncReleases } from "./release.ts";
import {
  findGroupName,
  groupNames,
  groupOf,
  loadGroupsSafe,
  moveAssignment,
  normalizeGroupName,
  UNGROUPED_LABEL,
  type GroupsFile,
} from "./groups.ts";
import { isFrozenKey, loadFrozenSafe, moveFrozenKey, setFrozen } from "./frozen.ts";
import { parseSource, sourceFolderName, sourceKey, sourceLabel } from "./source.ts";
import type { FreezeFingerprint, ProjectMeta, SyncError, Target } from "./types.ts";
import { syncWiki } from "./wiki.ts";

/** 本地路径 / file:// 的传输速度不代表网络状况，不写入历史 */
function isNetworkUrl(url: string): boolean {
  if (url.startsWith("file:")) return false;
  if (/^[a-zA-Z]:[\\/]/.test(url)) return false;
  if (url.startsWith("/") || url.startsWith("./") || url.startsWith("../")) return false;
  return true;
}

interface SyncResult {
  label: string;
  status: "ok" | "partial" | "error" | "gone" | "frozen" | "skipped" | "empty";
  messages: string[];
  releases: number;
  codeBytes: number;
  releaseBytes: number;
}

async function runPool<T>(
  items: T[],
  limit: number,
  worker: (item: T, index: number) => Promise<void>,
): Promise<void> {
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  const runners = Array.from({ length: count }, async () => {
    for (;;) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index], index);
    }
  });
  await Promise.all(runners);
}

/** 把 --only 参数解析成目标身份（支持 GitHub 简写与任意 git URL） */
function parseOnlyArg(s: string): Target | null {
  const src = parseSource(s);
  if (!src) return null;
  return { ...src, fromReposFile: false, fromScan: false };
}

interface GroupFilter {
  names: Set<string>;
  /** 是否包含「未分组」项目 */
  ungrouped: boolean;
}

/** 把 --group 解析成实际组名集合；null 表示不做分组过滤 */
function resolveGroupFilter(cfg: Config, groups: GroupsFile): GroupFilter | null {
  if (cfg.groups.length === 0) return null;
  const names = new Set<string>();
  let ungrouped = false;
  for (const raw of cfg.groups) {
    if (raw === UNGROUPED_LABEL) {
      ungrouped = true;
      continue;
    }
    const normalized = normalizeGroupName(raw);
    if (!normalized) {
      log.warn(`--group 组名不合法，已忽略：${raw}`);
      continue;
    }
    const canonical = findGroupName(groups, normalized);
    if (!canonical) log.warn(`--group 分组不存在：${raw}（不会匹配到项目）`);
    names.add(canonical ?? normalized);
  }
  if (names.size === 0 && !ungrouped) return null;
  return { names, ungrouped };
}

function inGroupFilter(filter: GroupFilter, groups: GroupsFile, key: string): boolean {
  const group = groupOf(groups, key);
  return group === null ? filter.ungrouped : filter.names.has(group);
}

function loadTargets(cfg: Config, rows: StateRow[]): Target[] {
  const map = new Map<string, Target>();
  const put = (t: Target): void => {
    const key = sourceKey(t);
    const existing = map.get(key);
    if (existing) {
      existing.fromReposFile ||= t.fromReposFile;
      existing.fromScan ||= t.fromScan;
    } else {
      map.set(key, { ...t });
    }
  };

  // 已备份项目来自根目录状态库（不再逐个打开 meta.json）
  for (const row of rows) put(targetFromRow(row));
  for (const t of parseReposFile(cfg.reposFile)) put(t);

  const onlyKeys = new Set<string>();
  for (const raw of cfg.only) {
    const parsed = parseOnlyArg(raw);
    if (parsed) {
      onlyKeys.add(sourceKey(parsed));
      put(parsed);
    } else {
      log.warn(`--only 参数无法解析为 GitHub 项目或 git URL：${raw}`);
    }
  }

  let list = [...map.values()];
  if (cfg.groups.length > 0) {
    const { groups, error } = loadGroupsSafe(cfg.rootDir);
    if (error) log.warn(`分组配置读取失败，按未分组处理：${error}`);
    const filter = resolveGroupFilter(cfg, groups);
    if (filter) {
      const before = list.length;
      list = list.filter((t) => inGroupFilter(filter, groups, sourceKey(t)));
      log.info(`分组过滤：${cfg.groups.join("、")} → ${list.length} 个项目（候选 ${before} 个）`);
    }
  }
  if (onlyKeys.size > 0) list = list.filter((t) => onlyKeys.has(sourceKey(t)));
  return list.sort((a, b) => sourceKey(a).localeCompare(sourceKey(b)));
}

function computeBytes(meta: ProjectMeta): { code: number; release: number } {
  const code = (meta.code.sizePackKb ?? 0) * 1024;
  const release = meta.release.items.reduce(
    (sum, item) => sum + item.assets.reduce((s, a) => s + (a.localSize ?? 0), 0),
    0,
  );
  return { code, release };
}

/** 把项目最新摘要写进状态库（meta 写盘后调用；失败只告警，不影响同步） */
function saveStateRow(store: StateStore | null, dir: string, meta: ProjectMeta): void {
  if (!store) return;
  try {
    const st = statSync(metaPath(dir));
    store.upsert(rowFromMeta(dir, meta), { mtimeMs: st.mtimeMs, size: st.size });
  } catch (err) {
    log.warn(`状态库更新失败（忽略，可用 sync-state 修复）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/** 状态库里的行是否整仓冻结（stages 含 all，或 code/wiki/release 全冻结） */
function isRowFullyFrozen(row: StateRow | undefined): boolean {
  const stages = row?.frozen?.stages ?? [];
  return (
    stages.includes("all") ||
    (stages.includes("code") && stages.includes("wiki") && stages.includes("release"))
  );
}

function formatBytes(n: number): string {
  if (!n) return "0";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let v = n;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(i === 0 ? 0 : 1)}${units[i]}`;
}

// repos.txt 的写入串行化：并发 worker 同时遇到改名时避免互相覆盖
let reposWriteChain: Promise<unknown> = Promise.resolve();
function queueReposWrite<T>(fn: () => T | Promise<T>): Promise<T> {
  const next = reposWriteChain.then(fn, fn);
  reposWriteChain = next.then(() => undefined, () => undefined);
  return next;
}

/**
 * 仓库改名后把本机记录里的旧 key 迁到新 key：分组归属、待备份冻结名单。
 * 两者都是「显示/调度用」的附属信息，迁移失败只告警，不影响同步本身。
 */
function migrateIdentityKeys(rootDir: string, fromKey: string, toKey: string): void {
  try {
    if (moveAssignment(rootDir, fromKey, toKey)) {
      log.info(`分组归属已从 ${fromKey} 迁移到 ${toKey}`);
    }
  } catch (err) {
    log.warn(`分组归属迁移失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    if (moveFrozenKey(rootDir, fromKey, toKey)) {
      log.info(`冻结记录已从 ${fromKey} 迁移到 ${toKey}`);
    }
  } catch (err) {
    log.warn(`冻结记录迁移失败（忽略）：${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * 判断缺少 meta.json 的非空项目目录，是否是当前仓库「上次被中断的半成品」。
 * 场景：llvm-project 这类超大仓库，clone/渐进式拉取跑到一半被杀，meta 还没写出；
 * 下次同步若只认 meta，就会被「目录已存在但缺少 meta.json」永久挡住。
 * 这里用 code/.git 的 origin 与本仓库源标识比对，一致才允许接管（不会误吞别的仓库）。
 */
async function isSameRepoPartialDir(projectDir: string, target: Target): Promise<boolean> {
  const codeDir = join(projectDir, "code");
  const codeEntries = existsSync(codeDir) ? readdirSync(codeDir) : [];
  // clone 刚建完空目录就被中断：code/ 里什么都没有
  if (codeEntries.length === 0) return true;
  if (!existsSync(join(codeDir, ".git"))) return false;
  const r = await git(["remote", "get-url", "origin"], { cwd: codeDir });
  if (r.code !== 0) return false;
  const parsed = parseSource(r.stdout.trim());
  return parsed !== null && sourceKey(parsed) === sourceKey(target);
}

async function syncOne(
  cfg: Config,
  gh: GitHub,
  target: Target,
  store: StateStore,
): Promise<SyncResult> {
  const now = () => new Date().toISOString();
  const label = sourceLabel(target);
  const result: SyncResult = {
    label,
    status: "ok",
    messages: [],
    releases: 0,
    codeBytes: 0,
    releaseBytes: 0,
  };

  let projectDir = projectDirFor(cfg.rootDir, cfg.backupDir, sourceFolderName(target));
  let meta: ProjectMeta | null = existsSync(metaPath(projectDir)) ? readMeta(projectDir) : null;

  if (!meta && existsSync(projectDir) && readdirSync(projectDir).length > 0 && !cfg.force) {
    if (await isSameRepoPartialDir(projectDir, target)) {
      log.warn(`检测到上次中断的备份目录（origin 与当前仓库一致），自动接管继续：${projectDir}`);
    } else {
      throw new Error(`目录已存在但缺少 meta.json：${projectDir}（确认接管请加 --force）`);
    }
  }

  // 整仓冻结：在调用任何远程接口之前返回，连 GitHub API 都不碰
  if (meta && isFullyFrozen(meta)) {
    log.warn(`项目已冻结（${meta.frozen?.at ?? "-"}），跳过全部阶段，未访问远程；如需恢复更新请先执行 unfreeze`);
    return { ...result, status: "frozen", messages: ["已冻结，跳过"] };
  }

  let repoInfo: GhRepo | null = null;
  let apiError: Error | null = null;
  let notFound = false;

  if (target.kind === "github") {
    try {
      repoInfo = await gh.getRepo(target.owner, target.repo);
    } catch (err) {
      apiError = err instanceof Error ? err : new Error(String(err));
    }
    notFound = apiError instanceof NotFoundError;

    // 用 API 返回的规范大小写修正目录名
    if (repoInfo) {
      const canonicalOwner = repoInfo.owner.login;
      const canonicalName = repoInfo.name;
      const canonical = join(
        dirname(projectDir),
        sourceFolderName({
          kind: "github",
          host: "github.com",
          path: `${canonicalOwner}/${canonicalName}`,
          owner: canonicalOwner,
          repo: canonicalName,
        }),
      );
      const renamed =
        canonicalOwner.toLowerCase() !== target.owner.toLowerCase() ||
        canonicalName.toLowerCase() !== target.repo.toLowerCase();
      if (canonical !== projectDir) {
        if (existsSync(metaPath(canonical))) {
          const canonicalMeta = readMeta(canonical)!;
          const sameRepo =
            canonicalMeta.id.number !== null && canonicalMeta.id.number === repoInfo.id;
          if (renamed && sameRepo) {
            const newLabel = `${canonicalOwner}/${canonicalName}`;
            const newKey = sourceKey({ host: "github.com", path: newLabel });
            const reposTargets = parseReposFile(cfg.reposFile);
            // 清单或状态库里已有新名字的条目：让新条目负责同步，本条目跳过。
            // 否则两个 target 会同时处理同一个目录（旧条目经改名重定向后也指向它），
            // 并发写 meta.json 曾导致 rename ENOENT 且 meta.json 被删。
            const hasNew =
              reposTargets.some((t) => sourceKey(t) === newKey) || store.has(newKey);
            const hasOld = reposTargets.some((t) => sourceKey(t) === sourceKey(target));
            if (hasNew) {
              // 状态库里的旧 key 行已指向被接管的目录，删掉避免下次又被当成独立目标
              if (sourceKey(target) !== newKey) store.remove(sourceKey(target));
              log.warn(
                `仓库已改名为 ${newLabel}，备份由新条目 ${newLabel}（目录 ${basename(canonical)}）继续；` +
                  `本条目与清单或状态库中的新条目重复，本次跳过。旧目录 ${basename(projectDir)} 不会自动删除`,
              );
              return {
                ...result,
                status: "skipped",
                messages: [`仓库已改名，由 ${newLabel} 继续备份`],
              };
            }
            // 清单里只有旧条目：把旧行同步改成新条目，避免下次继续用旧名字
            if (hasOld && !cfg.dryRun) {
              const updated = await queueReposWrite(() =>
                replaceReposEntry(cfg.reposFile, sourceKey(target), newLabel),
              );
              if (updated) {
                log.ok(`仓库已改名为 ${newLabel}，repos.txt 中的旧条目已同步更新为新条目`);
              } else {
                log.warn(`仓库已改名为 ${newLabel}，但 repos.txt 中未找到旧条目，请手动添加 ${newLabel}`);
              }
            } else if (hasOld) {
              log.info(`[dry-run] 将把 repos.txt 中的旧条目更新为新条目 ${newLabel}`);
            } else {
              log.warn(
                `仓库已改名为 ${newLabel}，但清单中没有该仓库条目；如需按新名字跟踪，请把 ${newLabel} 加入 repos.txt`,
              );
            }
            log.warn(
              `本次同步写入 ${basename(canonical)} 目录；旧目录 ${basename(projectDir)} 不再更新，可确认后删除`,
            );
          }
          projectDir = canonical;
          meta = canonicalMeta;
        } else if (!meta) {
          projectDir = canonical;
        } else if (renamed && meta.id.number !== null && meta.id.number === repoInfo.id) {
          // 同一仓库改名后首次同步（规范目录尚不存在）：把旧目录迁到规范名，
          // 避免下次按 repos.txt 新条目重新 clone，造成同一仓库两份备份。
          if (cfg.dryRun) {
            log.info(`[dry-run] 将把备份目录 ${basename(projectDir)} 迁移为 ${basename(canonical)}`);
          } else {
            moveProjectDir(projectDir, canonical);
            log.ok(`仓库已改名为 ${canonicalOwner}/${canonicalName}，备份目录已迁移为 ${basename(canonical)}`);
          }
          projectDir = canonical;
        } else {
          log.warn(`目录名与远程大小写不一致，保留现有目录：${projectDir}`);
        }
      }
    }

    if (!repoInfo) {
      if (meta) {
        if (notFound) {
          meta.flags.gone = true;
          meta.errors = [{ at: now(), stage: "api", message: "仓库不存在或无权访问（可能已删除/转私有）" }];
          await writeMetaAsync(projectDir, meta);
          saveStateRow(store, projectDir, meta);
          log.warn("仓库已不可访问，保留现有备份，不再更新");
          return { ...result, status: "gone", messages: ["仓库已不可访问（404）"] };
        }
        log.warn(`API 获取失败，使用本地 meta 继续更新：${apiError?.message}`);
      } else if (notFound) {
        throw new Error(`无法获取仓库信息：${apiError?.message}`);
      } else {
        // 新项目且 API 失败（限流/断网/超时）：平台信息拿不到也要先试 git 克隆。
        // 代码与 wiki 只依赖 git，release 需要 API，会在自己的阶段单独报错。
        log.warn(
          `API 获取失败（${apiError?.message}），仍继续尝试 git 克隆代码/wiki；` +
            `release 依赖 API，将在该阶段单独判定`,
        );
      }
    }
  }

  if (cfg.dryRun) {
    log.info(`[dry-run] 将同步 ${label} → ${projectDir}`);
    return { ...result, status: "ok", messages: [] };
  }

  if (!meta) meta = defaultMeta(target, repoInfo ?? undefined);
  const beforeSig = contentSignature(meta);
  if (repoInfo) {
    // GitHub 改名/转移后 API 返回当前名字：跟随更新 meta 身份，并把分组、
    // 待备份冻结名单里的旧 key 一起迁到新 key（否则界面会一直显示「待备份」）
    const beforeKey = sourceKey(meta.id);
    applyRepoInfo(meta, repoInfo);
    const afterKey = sourceKey(meta.id);
    if (afterKey !== beforeKey) {
      migrateIdentityKeys(cfg.rootDir, beforeKey, afterKey);
      log.ok(`仓库已改名为 ${meta.id.owner}/${meta.id.repo}，分组与冻结名单已同步迁移`);
    }
  }
  // 非 GitHub 来源：没有平台 API，身份与 clone 地址以清单为准
  if (target.kind === "git") {
    meta.id.kind = "git";
    meta.id.host = target.host;
    meta.id.path = target.path;
    meta.url.git = target.gitUrl;
    meta.url.wiki = null;
  }
  mkdirSync(projectDir, { recursive: true });

  const errors: SyncError[] = [];
  if (apiError && !notFound) errors.push({ at: now(), stage: "api", message: apiError.message });
  // GitHub token 只用于 GitHub：避免把它发给第三方 git 主机
  const gitToken = target.kind === "github" ? cfg.token : null;
  // 按目标主机选速：显式参数 > 历史实测中位数 > 配置 > 默认
  const choice = chooseRate({
    override: cfg.netSpeed,
    history: cfg.speedHistory,
    speeds: cfg.netSpeeds,
    host: target.host,
  });
  const plan = planForRate(choice.rate);
  const deepenStep = cfg.deepenStep ?? plan.deepenStep;

  // ---------- code ----------
  const codeDir = join(projectDir, "code");
  if (cfg.includeCode && !isStageFrozen(meta, "code")) {
    try {
      const hasGit = existsSync(join(codeDir, ".git"));
      const oldHead = hasGit ? await getHead(codeDir) : null;
      const cloneUrl = meta.url.git || target.gitUrl;
      let fetchOutcome: FetchOutcome | null = null;
      const budgetMs = cfg.timeBudgetSec > 0 ? cfg.timeBudgetSec * 1000 : 0;
      log.info(
        `网络假设：${target.host} ≈ ${formatRate(choice.rate)}/s（来源 ${choice.source}${choice.samples > 0 ? `，历史 ${choice.samples} 次` : ""}；${plan.tier}，${plan.filterLimits.length} 档，deepen ${deepenStep}）`,
      );
      const netOpts = {
        token: gitToken,
        budgetMs,
        partial: cfg.partial,
        deepenStep,
        deepenStepExplicit: typeof cfg.deepenStep === "number",
        progressive: cfg.progressive,
        filterLimits: plan.filterLimits,
        retries: cfg.retries,
        speedHistoryFile: cfg.speedHistoryFile,
        host: target.host,
        recordSpeed: isNetworkUrl(cloneUrl),
      };

      if (!hasGit) {
        log.info("克隆代码仓库（渐进式：先结构后内容，可中断续跑）…");
        await cloneRepo(codeDir, cloneUrl, { projectDir, ...netOpts });
      } else {
        log.info("更新代码仓库…");
        fetchOutcome = await fetchRepo(codeDir, {
          ...netOpts,
          withPrs: cfg.withPrs && target.kind === "github",
        });
      }

      // 非 GitHub 没有平台 API，用 remote set-head 让 origin/HEAD 跟随远程默认分支
      if (target.kind === "git" && hasGit) {
        const setHead = await git(["remote", "set-head", "origin", "--auto"], { cwd: codeDir });
        if (setHead.code !== 0) log.debug(`remote set-head 失败（忽略）：${setHead.stderr.trim()}`);
      }

      // partial clone 未补齐时跳过 checkout：否则 checkout 会对每个缺失 blob
      // 单独发起一次按需下载，在弱网下等于雪崩
      const phase = await syncPhase(codeDir);
      const infoPre = await repoProgress(codeDir);
      const incomplete = phase !== "done";
      if (infoPre.partial && incomplete) {
        log.warn("对象尚未补齐（阶段 " + phase + "），本次跳过工作区检出；下次运行继续补齐");
      }

      const branch =
        repoInfo?.default_branch ??
        (await detectDefaultBranch(codeDir)) ??
        meta.code.defaultBranch;
      let checkoutOk = true;
      if (branch && !(infoPre.partial && incomplete)) {
        const co = await checkoutBranch(codeDir, branch, gitToken);
        if (!co.ok) {
          checkoutOk = false;
          errors.push({
            at: now(),
            stage: "code",
            message:
              co.error ?? `工作区有 ${co.missing} 个文件未能检出（受 Windows 文件名限制），对象库与 index 完整`,
          });
          log.warn(`工作区未完整检出：${co.error ?? `${co.missing} 个文件受 Windows 文件名限制`}`);
        }
      } else if (!branch) {
        log.warn("无法确定默认分支，跳过工作区对齐");
      }

      if (incomplete) {
        log.warn("代码备份尚未完成（弱网渐进式拉取进行中），submodule/LFS 本次跳过");
      } else {
        log.info("更新 submodule…");
        // submodule 可能指向第三方主机：token 只发给父仓库所在主机（GitHub）
        const sub = await syncSubmodules(
          codeDir,
          gitToken,
          gitToken ? [`https://${target.host}/`] : undefined,
        );
        const lfs = cfg.includeLfs
          ? await syncLfs(codeDir)
          : { used: false, status: "skipped" as const };

        const info = await inspectRepo(codeDir);
        if (oldHead && info.head && oldHead !== info.head) {
          const stamp = new Date().toISOString().replace(/[:.]/g, "-");
          await pinHead(codeDir, oldHead, stamp);
          meta.headHistory = [
            ...(meta.headHistory ?? []),
            { at: now(), sha: oldHead },
          ].slice(-50);
        }

        meta.code = toCodeRecord(info, lfs, checkoutOk ? "ok" : "partial");
        if (fetchOutcome && fetchOutcome.rewrites.length > 0) {
          meta.code.rewrite = { at: now(), refs: fetchOutcome.rewrites };
          const forced = fetchOutcome.rewrites.filter((r) => r.forced);
          if (forced.length > 0) {
            errors.push({
              at: now(),
              stage: "code",
              message: `历史被回退（force push）：${forced.map((r) => r.ref).join(", ")}；旧提交已保留在 refs/backup/`,
            });
          }
        }
        meta.submodules = sub;

        if (sub.status === "partial" || sub.status === "error") {
          errors.push({
            at: now(),
            stage: "submodule",
            message: sub.failed.length > 0 ? `未完成：${sub.failed.join(", ")}` : "submodule 更新不完整",
          });
        }
        if (lfs.status === "error" || lfs.status === "partial") {
          errors.push({ at: now(), stage: "lfs", message: lfs.error ?? "LFS 同步不完整" });
        }
      }

      if (incomplete) {
        const info = await inspectRepo(codeDir);
        meta.code = {
          ...toCodeRecord(info, meta.code.lfs, "partial"),
          error: `渐进式拉取未完成（阶段 ${phase}），进度已保存，下次运行继续`,
        };
      }
    } catch (err) {
      if (err instanceof BudgetExceededError) {
        const prog = await repoProgress(codeDir).catch(() => null);
        meta.code = {
          ...meta.code,
          status: "partial",
          lastSyncAt: now(),
          shallow: prog?.shallow,
          partial: prog?.partial,
          commits: prog?.commits,
          error: "本次运行已到时间预算，进度已保存，下次运行从断点继续",
        };
        log.warn("已到时间预算：代码备份未完成，进度已保存；下次运行会从断点继续");
      } else if (err instanceof EmptyRepositoryError) {
        // 空仓库不是错误：没有可备份的内容，重试也不会变
        meta.code = { ...meta.code, status: "empty", lastSyncAt: now(), error: undefined };
        log.info("远程仓库为空（没有任何分支或 tag），跳过代码备份");
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ at: now(), stage: "code", message: msg });
        meta.code = { ...meta.code, status: "error", lastSyncAt: now(), error: msg };
        log.error(`代码同步失败：${msg}`);
      }
    }
  }

  // ---------- wiki（仅 GitHub：wiki 是 github.com 的 <repo>.wiki.git 约定） ----------
  // 三段（code/wiki/release）互相独立：本段抛错只记 wiki 失败，release 照常执行
  if (cfg.includeWiki && target.kind === "github" && !isStageFrozen(meta, "wiki")) {
    const wikiUrl = meta.url.wiki ?? `${meta.url.git.replace(/\.git$/, "")}.wiki.git`;
    meta.url.wiki = wikiUrl;
    try {
      meta.wiki = await syncWiki({
        projectDir,
        wikiUrl,
        token: cfg.token,
        dryRun: cfg.dryRun,
        budgetMs: cfg.timeBudgetSec > 0 ? cfg.timeBudgetSec * 1000 : 0,
        partial: cfg.partial,
        deepenStep,
        deepenStepExplicit: typeof cfg.deepenStep === "number",
        progressive: cfg.progressive,
        filterLimits: plan.filterLimits,
        retries: cfg.retries,
        speedHistoryFile: cfg.speedHistoryFile,
        host: target.host,
        recordSpeed: true,
      });
      if (meta.wiki.status === "error") {
        errors.push({ at: now(), stage: "wiki", message: meta.wiki.error ?? "wiki 同步失败" });
      } else if (meta.wiki.status === "partial") {
        errors.push({ at: now(), stage: "wiki", message: meta.wiki.error ?? "wiki 工作区不完整" });
      } else if (meta.wiki.status === "absent") {
        log.info("该仓库没有 wiki");
      } else if (meta.wiki.status === "ok") {
        log.info("wiki 已同步");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      meta.wiki = { ...meta.wiki, status: "error", lastSyncAt: now(), error: msg };
      errors.push({ at: now(), stage: "wiki", message: msg });
      log.error(`wiki 同步失败（不影响 release 阶段）：${msg}`);
    }
  }

  // ---------- release（仅 GitHub：其他来源没有统一的 release API） ----------
  if (cfg.includeRelease && target.kind === "github" && !isStageFrozen(meta, "release")) {
    log.info("同步 release…");
    try {
      meta.release = await syncReleases({
        projectDir,
        owner: meta.id.owner,
        repo: meta.id.repo,
        gh,
        token: cfg.token,
        isPrivate: meta.flags.private,
        retries: cfg.retries,
        assetConcurrency: cfg.assetConcurrency,
        includeDrafts: cfg.includeDrafts,
        dryRun: cfg.dryRun,
        prev: meta.release,
      });
      result.releases = meta.release.count;
      if (meta.release.status !== "ok") {
        errors.push({ at: now(), stage: "release", message: meta.release.error ?? "release 同步不完整" });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // 保留上一轮记录与已落盘的资产，只把状态标成 error
      meta.release = {
        ...(meta.release ?? { status: "error", count: 0, items: [] }),
        status: "error",
        lastSyncAt: now(),
        error: msg,
      };
      result.releases = meta.release.count;
      errors.push({ at: now(), stage: "release", message: msg });
      log.error(`release 同步失败（不影响已完成的 code/wiki）：${msg}`);
    }
  }

  meta.errors = errors;
  // 只有实质内容变化才写 meta；否则保留原文件的 mtime，避免下次启动又被杀软扫描。
  // lastSyncAt 也只在内容变化时前移，保证 db 摘要与 meta 的「最后同步」一致。
  const changed = contentSignature(meta) !== beforeSig;
  if (changed) {
    meta.timestamps.lastSyncAt = now();
    await writeMetaAsync(projectDir, meta);
  } else {
    log.debug("内容无变化，跳过写 meta");
  }
  saveStateRow(store, projectDir, meta);

  const bytes = computeBytes(meta);
  result.codeBytes = bytes.code;
  result.releaseBytes = bytes.release;
  // 只完成了部分阶段（如弱网渐进式拉取未补完、wiki 部分失败）不能被当成 ok，
  // 否则界面上看不出「还要再跑」。
  const anyPartial =
    meta.code.status === "partial" || meta.wiki.status === "partial" || meta.release.status === "partial";
  result.status =
    errors.length === 0
      ? meta.code.status === "empty"
        ? "empty"
        : anyPartial
          ? "partial"
          : "ok"
      : meta.code.status === "error" || meta.release.status === "error"
        ? "error"
        : "partial";
  result.messages = errors.map((e) => `${e.stage}: ${e.message}`);
  return result;
}

async function cmdSync(cfg: Config, onlyNew = false): Promise<void> {
  const startedAt = Date.now();
  const store = ensureState(cfg.rootDir, cfg.backupDir, (done, total) => {
    if (done === total || done % 25 === 0) log.progress(`扫描状态库 ${done}/${total}…`);
  });
  const stateRows = store.rows();
  log.info(
    `状态库：${stateRows.length} 个项目（${statePath(cfg.rootDir)}，加载 ${Date.now() - startedAt}ms）`,
  );
  const rowByKey = new Map(stateRows.map((r) => [r.key, r]));

  let targets = loadTargets(cfg, stateRows);
  if (onlyNew) {
    // “已备份” = 状态库中已有该项目（meta 存在）
    const backed = new Set(stateRows.map((r) => r.key));
    const total = targets.length;
    targets = targets.filter((t) => !backed.has(sourceKey(t)));
    if (total > 0) log.info(`候选 ${total} 个，已备份跳过 ${total - targets.length} 个，本次处理 ${targets.length} 个新项目`);
  }

  // 冻结项目不进队列：不占并发、不消耗时间预算，也不会发出任何网络请求
  const { frozen: frozenList, error: frozenError } = loadFrozenSafe(cfg.rootDir);
  if (frozenError) log.warn(`待备份冻结名单读取失败，按空名单处理：${frozenError}`);
  const frozenTargets: Target[] = [];
  const activeTargets: Target[] = [];
  for (const t of targets) {
    if (isRowFullyFrozen(rowByKey.get(sourceKey(t))) || isFrozenKey(frozenList, sourceKey(t))) {
      frozenTargets.push(t);
    } else {
      activeTargets.push(t);
    }
  }
  if (frozenTargets.length > 0) {
    log.info(`已冻结跳过 ${frozenTargets.length} 个（不访问远程）：${frozenTargets.map((t) => sourceLabel(t)).join(", ")}`);
  }
  targets = activeTargets;

  if (!cfg.token) {
    log.warn("未检测到 GitHub token（GH_TOKEN / GITHUB_TOKEN / GH_TOKEN.txt），匿名 API 仅 60 次/小时，release 较多时可能被限流");
  }
  if (targets.length === 0) {
    if (frozenTargets.length > 0) {
      log.ok(`本次目标全部已冻结（${frozenTargets.length} 个），未做任何网络请求；如需更新请先执行 unfreeze。`);
      store.close();
      return;
    }
    if (onlyNew) {
      log.ok("repos.txt 中的项目都已备份，没有新项目需要处理。");
      store.close();
      return;
    }
    log.warn(`没有可同步的目标。请在 ${cfg.reposFile} 中按每行 owner/repo 或 git URL 填写，或用 --only 指定。`);
    store.close();
    return;
  }

  log.section(`开始同步 ${targets.length} 个项目 → ${cfg.backupDir}`);
  const gh = new GitHub({ token: cfg.token, retries: cfg.retries });
  // 按目标下标预分配：并发完成顺序随机，汇总仍按原清单顺序输出
  const results: Array<SyncResult | null> = new Array(targets.length).fill(null);
  let finished = 0;

  await runPool(targets, cfg.concurrency, async (target, index) => {
    const label = sourceLabel(target);
    // 整个项目任务放进标签作用域：并发时日志与 git 进度都自动带 [项目] 前缀
    await withLabel(label, async () => {
      log.section(label);
      if (target.kind === "git") log.info("非 GitHub 来源：只备份 git 仓库代码");
      try {
        const r = await syncOne(cfg, gh, target, store);
        results[index] = r;
        if (r.status === "ok") log.ok("同步完成");
        else if (r.status === "empty") log.info("空仓库（无分支/tag），跳过");
        else if (r.status === "gone") log.warn("已不可访问");
        else if (r.status === "frozen") log.info("已冻结，跳过");
        else if (r.status === "skipped") log.info("重复条目（仓库已改名），跳过");
        else if (r.status === "partial")
          log.warn(
            r.messages.length > 0
              ? `部分完成（${r.messages.length} 个问题）：${r.messages[0]}`
              : "部分完成，进度已保存；再次运行会从断点继续",
          );
        else log.warn(`完成但有 ${r.messages.length} 个问题`);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        log.error(`同步失败：${msg}`);
        results[index] = {
          label,
          status: "error",
          messages: [msg],
          releases: 0,
          codeBytes: 0,
          releaseBytes: 0,
        };
      }
    });
    finished++;
    if (finished === targets.length || finished % 10 === 0) {
      log.info(`同步进度 ${finished}/${targets.length}`);
    }
  });

  store.close();

  const done = results.filter((r): r is SyncResult => r !== null);
  const count = (s: SyncResult["status"]): number => done.filter((r) => r.status === s).length;
  const codeBytes = done.reduce((s, r) => s + r.codeBytes, 0);
  const releaseBytes = done.reduce((s, r) => s + r.releaseBytes, 0);
  const releaseCount = done.reduce((s, r) => s + r.releases, 0);

  log.section("汇总");
  const skippedCount = count("skipped");
  const emptyCount = count("empty");
  log.info(
    `项目：${done.length} 个（ok ${count("ok")} / partial ${count("partial")} / error ${count("error")} / gone ${count("gone")}${emptyCount > 0 ? ` / 空仓库 ${emptyCount}` : ""}${skippedCount > 0 ? ` / 跳过 ${skippedCount}` : ""}）`,
  );
  if (skippedCount > 0) log.info(`${skippedCount} 个条目因仓库改名与清单中的新条目重复而跳过，可从 repos.txt 删除旧行`);
  log.info(`release：${releaseCount} 个，代码 ${formatBytes(codeBytes)}，资产 ${formatBytes(releaseBytes)}`);
  if (frozenTargets.length > 0) log.info(`另有 ${frozenTargets.length} 个已冻结项目被跳过（不访问远程）`);
  for (const r of done.filter((x) => x.messages.length > 0)) {
    log.warn(`${r.label}: ${r.messages.join("；")}`);
  }

  if (count("error") > 0) process.exitCode = 1;
}

/**
 * 冻结 / 解冻：只改本地 meta.json，不做任何网络请求。
 * 冻结只影响调度（sync 不再访问该项目），备份内容与 verify 都不受影响。
 */
/** 移动一个项目目录：同盘直接 rename；跨盘先复制校验证再删源（失败保留源） */
function moveProjectDir(src: string, dst: string): void {
  try {
    renameSync(src, dst);
    return;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
  }

  const tmp = `${dst}.migrating-${Date.now()}`;
  try {
    cpSync(src, tmp, { recursive: true, preserveTimestamps: true, errorOnExist: true, force: false });
    if (!existsSync(metaPath(tmp))) throw new Error("复制后缺少 meta.json");
    renameSync(tmp, dst);
  } catch (err) {
    try {
      rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* 清理失败就保留现场，避免误删 */
    }
    throw err;
  }
  try {
    rmSync(src, { recursive: true, force: true });
  } catch (err) {
    log.warn(
      `源目录删除失败，请手动确认：${src}（${err instanceof Error ? err.message : String(err)}）`,
    );
  }
}

/** 把旧布局（根目录下）的项目目录移入备份目录；可重复执行，已迁移的跳过 */
async function cmdMigrateBackup(cfg: Config): Promise<void> {
  const rootDir = resolve(cfg.rootDir);
  const backupDir = resolve(cfg.backupDir);
  if (backupDir === rootDir) {
    log.ok(`备份目录就是根目录（${rootDir}），无需迁移。`);
    return;
  }

  const dirs = findProjectDirs(rootDir);
  if (dirs.length === 0) {
    log.ok("根目录下没有待迁移的项目目录。");
    return;
  }
  log.section(`迁移 ${dirs.length} 个项目 → ${backupDir}`);
  if (!cfg.dryRun) mkdirSync(backupDir, { recursive: true });

  let moved = 0;
  let skipped = 0;
  let failed = 0;
  for (const src of dirs) {
    const name = basename(src);
    const dst = join(backupDir, name);
    if (existsSync(dst)) {
      let same = false;
      try {
        const a = readMeta(src);
        const b = readMeta(dst);
        same = Boolean(a && b && sourceKey(a.id) === sourceKey(b.id));
      } catch {
        /* 读不了就按不同项目处理，不覆盖 */
      }
      skipped++;
      if (!same) log.warn(`目标已存在同名目录，跳过：${name}`);
      else log.info(`已迁移过，跳过：${name}`);
      continue;
    }
    if (cfg.dryRun) {
      moved++;
      log.info(`[dry-run] ${name} → ${dst}`);
      continue;
    }
    try {
      moveProjectDir(src, dst);
      moved++;
      log.ok(`已迁移 ${name}`);
    } catch (err) {
      failed++;
      log.error(`迁移失败 ${name}：${err instanceof Error ? err.message : String(err)}`);
    }
  }
  log.section(`迁移完成：成功 ${moved}，跳过 ${skipped}，失败 ${failed}`);
  if (!cfg.dryRun && moved > 0) {
    // 目录位置变了，状态库里的 dir 需要跟着更新（只重读 mtime/size 变化的项目）
    const store = new StateStore(cfg.rootDir);
    try {
      const r = store.syncFromMeta(cfg.backupDir, (done, total) => {
        if (done === total || done % 25 === 0) log.progress(`同步状态库 ${done}/${total}…`);
      });
      log.info(`状态库已更新：${r.total} 个项目`);
    } catch (err) {
      log.warn(`迁移后更新状态库失败（可运行 sync-state 修复）：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      store.close();
    }
  }
  if (failed > 0) process.exitCode = 1;
}

async function cmdFreeze(cfg: Config, unfreeze = false): Promise<void> {
  const onlyKeys = new Set(
    cfg.only.map((s) => parseSource(s)).filter((s) => s !== null).map((s) => sourceKey(s)),
  );
  const { groups, error: groupsError } = loadGroupsSafe(cfg.rootDir);
  if (groupsError) log.warn(`分组配置读取失败，按未分组处理：${groupsError}`);
  const { frozen, error: frozenError } = loadFrozenSafe(cfg.rootDir);
  if (frozenError) log.warn(`待备份冻结名单读取失败，按空名单处理：${frozenError}`);
  const groupFilter = resolveGroupFilter(cfg, groups);
  if (onlyKeys.size === 0 && !groupFilter) {
    log.error(
      `请用 --only 或 --group 指定要${unfreeze ? "解冻" : "冻结"}的项目（owner/repo、git URL，或分组名）`,
    );
    process.exitCode = 1;
    return;
  }

  const store = new StateStore(cfg.rootDir);

  const dirs = findProjectDirsAny(cfg.rootDir, cfg.backupDir);
  const matched = new Set<string>();
  const backedKeys = new Set<string>();
  let changed = 0;
  let failed = 0;

  for (const dir of dirs) {
    let meta: ProjectMeta;
    try {
      meta = readMeta(dir)!;
    } catch (err) {
      log.warn(`跳过无法读取的项目 ${dir}：${err instanceof Error ? err.message : String(err)}`);
      failed++;
      continue;
    }
    const key = sourceKey({ host: meta.id.host, path: meta.id.path });
    backedKeys.add(key);
    const matchesOnly = onlyKeys.size === 0 || onlyKeys.has(key);
    const matchesGroup = !groupFilter || inGroupFilter(groupFilter, groups, key);
    if (!matchesOnly || !matchesGroup) continue;
    matched.add(key);
    const label = sourceLabel(meta.id);

    if (unfreeze) {
      const listed = isFrozenKey(frozen, key);
      if (!meta.frozen && !listed) {
        log.info(`${label} 未冻结，无需解冻`);
        continue;
      }
      if (cfg.dryRun) {
        log.info(
          `[dry-run] 将解冻 ${label}（${meta.frozen ? `冻结于 ${meta.frozen.at}` : "待备份冻结"}）`,
        );
        continue;
      }
      if (meta.frozen) {
        meta.frozen = null;
        await writeMetaAsync(dir, meta);
        saveStateRow(store, dir, meta);
      }
      if (listed) setFrozen(cfg.rootDir, key, null);
      log.ok(`${label} 已解冻，下次 sync 恢复更新`);
      changed++;
      continue;
    }

    if (meta.frozen) {
      log.info(`${label} 已于 ${meta.frozen.at} 冻结，跳过`);
      continue;
    }

    // 待备份时冻结、后来手动备份出来的项目：把冻结状态转写进 meta，并清掉名单
    if (isFrozenKey(frozen, key)) {
      if (cfg.dryRun) {
        log.info(`[dry-run] 将冻结 ${label}（从待备份名单转写 meta）`);
        continue;
      }
      meta.frozen = {
        at: frozen.items[key]?.at ?? new Date().toISOString(),
        stages: ["all"],
        note: cfg.freezeNote,
        fingerprint: freezeFingerprint(meta),
      };
      await writeMetaAsync(dir, meta);
      saveStateRow(store, dir, meta);
      setFrozen(cfg.rootDir, key, null);
      log.ok(`${label} 已冻结：sync 不再访问该仓库（备份与 verify 不受影响）`);
      changed++;
      continue;
    }
    if (meta.code.status !== "ok" && !cfg.allowIncomplete) {
      log.error(
        `${label} 代码备份尚未完整（code.status=${meta.code.status}），冻结会封存不完整数据；确认请加 --allow-incomplete`,
      );
      failed++;
      continue;
    }
    if (cfg.dryRun) {
      log.info(`[dry-run] 将冻结 ${label}`);
      continue;
    }
    meta.frozen = {
      at: new Date().toISOString(),
      stages: ["all"],
      note: cfg.freezeNote,
      fingerprint: freezeFingerprint(meta),
    };
    await writeMetaAsync(dir, meta);
    saveStateRow(store, dir, meta);
    log.ok(`${label} 已冻结：sync 不再访问该仓库（备份与 verify 不受影响）`);
    changed++;
  }

  // 清单里尚未备份的条目：没有 meta.json，冻结状态记在 frozen.json
  for (const t of parseReposFile(cfg.reposFile)) {
    const key = sourceKey(t);
    if (backedKeys.has(key)) continue;
    const matchesOnly = onlyKeys.size === 0 || onlyKeys.has(key);
    const matchesGroup = !groupFilter || inGroupFilter(groupFilter, groups, key);
    if (!matchesOnly || !matchesGroup) continue;
    matched.add(key);
    const label = sourceLabel(t);

    if (unfreeze) {
      if (!isFrozenKey(frozen, key)) {
        log.info(`${label} 未冻结，无需解冻`);
        continue;
      }
      if (cfg.dryRun) {
        log.info(`[dry-run] 将解冻待备份 ${label}`);
        continue;
      }
      setFrozen(cfg.rootDir, key, null);
      log.ok(`${label} 已解冻（待备份），下次 sync 会正常拉取`);
      changed++;
      continue;
    }

    if (isFrozenKey(frozen, key)) {
      log.info(`${label} 已于 ${frozen.items[key]?.at ?? "-"} 冻结，跳过`);
      continue;
    }
    if (cfg.dryRun) {
      log.info(`[dry-run] 将冻结待备份 ${label}`);
      continue;
    }
    setFrozen(cfg.rootDir, key, { at: new Date().toISOString(), note: cfg.freezeNote });
    log.ok(`${label} 已冻结（待备份）：sync 不会 clone 该仓库`);
    changed++;
  }

  for (const key of onlyKeys) {
    if (matched.has(key)) continue;
    log.warn(`${key}：未找到该项目（已备份目录与 repos.txt 中都没有）`);
    failed++;
  }
  if (onlyKeys.size === 0 && groupFilter && matched.size === 0) {
    log.warn(`分组 ${cfg.groups.join("、")} 下没有匹配的项目`);
    failed++;
  }

  log.section(unfreeze ? "解冻汇总" : "冻结汇总");
  log.info(`${unfreeze ? "解冻" : "冻结"} ${changed} 个${failed > 0 ? `，${failed} 个未处理` : ""}`);
  store.close();
  if (failed > 0) process.exitCode = 1;
}

/**
 * 手动状态同步：扫描所有 meta.json，把列表摘要同步进根目录状态库。
 * 只重读 mtime/size 变化的项目，并删除磁盘上已不存在的行；meta 仍是内容真相。
 */
async function cmdSyncState(cfg: Config): Promise<void> {
  const started = Date.now();
  const store = new StateStore(cfg.rootDir);
  log.info(`状态库：${statePath(cfg.rootDir)}`);
  if (store.count() === 0 || !store.isReady(cfg.backupDir)) {
    log.info("状态库为空或与当前根目录/备份目录不匹配，本次会全量扫描…");
  }
  const result = store.syncFromMeta(cfg.backupDir, (done, total) => {
    if (done === total || done % 25 === 0) log.progress(`同步状态 ${done}/${total}…`);
  });
  store.close();
  log.section("状态同步完成");
  log.info(
    `共 ${result.total} 个项目：新增 ${result.added}，更新 ${result.updated}，未变 ${result.unchanged}，移除 ${result.removed}` +
      `${result.broken > 0 ? `，读取失败 ${result.broken}` : ""}（${Date.now() - started}ms）`,
  );
  if (result.broken > 0) log.warn("部分 meta.json 无法读取，已保留原状态；请先检查这些项目");
}

function formatTime(iso: string | null | undefined): string {
  if (!iso) return "-";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "").replace("Z", "");
}

async function cmdList(cfg: Config): Promise<void> {
  const store = ensureState(cfg.rootDir, cfg.backupDir, (done, total) => {
    if (done === total || done % 25 === 0) log.progress(`扫描状态库 ${done}/${total}…`);
  });
  const rows = store.rows();
  store.close();
  if (rows.length === 0) {
    log.info("还没有任何已备份项目。");
    return;
  }
  const { groups, error: groupsError } = loadGroupsSafe(cfg.rootDir);
  if (groupsError) log.warn(`分组配置读取失败，按未分组显示：${groupsError}`);
  const groupFilter = resolveGroupFilter(cfg, groups);
  const buckets = new Map<string | null, string[][]>();
  let totalCode = 0;
  let totalRelease = 0;
  let frozenCount = 0;
  const onlyKeys = new Set(
    cfg.only.map((s) => parseSource(s)).filter((s) => s !== null).map((s) => sourceKey(s)),
  );

  const push = (group: string | null, cells: string[]): void => {
    if (!buckets.has(group)) buckets.set(group, []);
    buckets.get(group)!.push(cells);
  };

  for (const row of rows) {
    const key = row.key;
    if (onlyKeys.size > 0 && !onlyKeys.has(key)) continue;
    if (groupFilter && !inGroupFilter(groupFilter, groups, key)) continue;
    if (row.frozen) frozenCount++;
    totalCode += row.codeBytes;
    totalRelease += row.releaseBytes;
    const broken = row.errors.some((e) => e.stage === "meta");
    push(groupOf(groups, key), [
      row.name + (row.frozen ? " [冻结]" : ""),
      row.kind === "github" ? "GitHub" : "git",
      broken ? "meta 损坏" : row.code.status === "ok" ? (row.code.head ?? "-").slice(0, 8) : row.code.status,
      row.wiki.status,
      (() => {
        const local = row.release.total || row.release.count;
        return String(row.release.count) + (local > row.release.count ? "/" + local : "");
      })(),
      formatBytes(row.sizeBytes),
      formatTime(row.lastSyncAt),
    ]);
  }

  // 组顺序：配置里实际有行的组按名称排序，未分组固定最后
  const ordered: Array<string | null> = groupNames(groups).filter((g) => buckets.has(g));
  if (buckets.has(null)) ordered.push(null);

  const headers = ["项目", "来源", "code", "wiki", "release", "大小", "最后同步"];
  const allRows = ordered.flatMap((g) => buckets.get(g)!);
  const widths = headers.map((h, i) => Math.max(h.length, ...allRows.map((r) => (r[i] ?? "").length)));
  const line = (cells: string[]): string => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(headers));
  console.log(widths.map((w) => "-".repeat(w)).join("  "));
  // 没有分组且没按组筛选时保持原来的平铺输出；否则每组前加标题
  const showGroupTitle = ordered.some((g) => g !== null) || cfg.groups.length > 0;
  for (const group of ordered) {
    const rows = buckets.get(group)!;
    if (showGroupTitle) console.log(`\n[${group ?? UNGROUPED_LABEL}] ${rows.length} 个`);
    for (const row of rows) console.log(line(row));
  }
  console.log(`\n合计：代码 ${formatBytes(totalCode)}，release 资产 ${formatBytes(totalRelease)}${frozenCount > 0 ? `；已冻结 ${frozenCount} 个（sync 不再访问）` : ""}`);
}

interface VerifyContext {
  issues: string[];
  warnings: string[];
  assets: number;
  hashed: number;
  noBaseline: number;
}

/** 冻结项目：内容指纹漂移说明冻结后又被改动过（同步、手工 fetch、meta 被旧版工具改写等） */
function checkFrozenDrift(
  name: string,
  meta: ProjectMeta,
  frozen: FreezeFingerprint,
  ctx: VerifyContext,
): void {
  const current = freezeFingerprint(meta);
  if (frozen.codeHead && meta.code.head && frozen.codeHead !== meta.code.head) {
    ctx.warnings.push(
      `${name}: 冻结后代码 HEAD 发生变化（冻结时 ${frozen.codeHead.slice(0, 8)}，当前 ${meta.code.head.slice(0, 8)}）`,
    );
  }
  if (frozen.codeSizePackKb !== current.codeSizePackKb) {
    ctx.warnings.push(`${name}: 冻结后代码体积变化（${frozen.codeSizePackKb} → ${current.codeSizePackKb} KiB）`);
  }
  if (frozen.releaseCount !== current.releaseCount) {
    ctx.warnings.push(`${name}: 冻结后 release 数量变化（${frozen.releaseCount} → ${current.releaseCount}）`);
  }
  if (frozen.releaseBytes !== current.releaseBytes) {
    ctx.warnings.push(
      `${name}: 冻结后 release 资产总大小变化（${frozen.releaseBytes} → ${current.releaseBytes} 字节）`,
    );
  }
}

/** 校验一个 git 仓库：.git 存在且可识别、HEAD 与记录一致、对象库 fsck */
async function verifyGitRepo(
  label: string,
  repoDir: string,
  expectHead: string | null | undefined,
  cfg: Config,
  ctx: VerifyContext,
): Promise<void> {
  if (!existsSync(join(repoDir, ".git"))) {
    ctx.issues.push(`${label}: 目录缺失或不是 git 仓库（${repoDir}）`);
    return;
  }
  const bound = repoGitArgs(repoDir);
  // 先确认 .git 能被 git 识别：损坏的 .git 会让 git 向上发现到父级仓库
  const probe = await git([...bound, "rev-parse", "--git-dir"], { cwd: repoDir });
  if (probe.code !== 0) {
    const detail = `${probe.stderr}${probe.stdout}`.trim().split(/\r?\n/)[0] ?? "";
    ctx.issues.push(`${label}: .git 已损坏，git 无法识别（${detail || `exit ${probe.code}`}）`);
    return;
  }
  const headR = await git([...bound, "rev-parse", "HEAD"], { cwd: repoDir });
  const head = headR.code === 0 ? headR.stdout.trim() || null : null;
  if (!head) {
    ctx.issues.push(`${label}: 读不到 HEAD（空仓库或引用损坏）`);
  } else if (expectHead && head !== expectHead) {
    ctx.issues.push(`${label}: HEAD 与记录不一致（本地 ${head.slice(0, 8)}，记录 ${expectHead.slice(0, 8)}）`);
  }
  // 浅克隆 = 历史尚未拉全（弱网渐进式拉取进行中），按警告提示而非损坏
  const shallowR = await git([...bound, "rev-parse", "--is-shallow-repository"], { cwd: repoDir });
  if (shallowR.code === 0 && shallowR.stdout.trim() === "true") {
    ctx.warnings.push(`${label}: 仓库为浅克隆（历史未拉全），下次 sync 会从断点继续加深`);
  }
  if (!cfg.fsck) return;
  log.progress(`git fsck${cfg.deep ? " --full" : ""}…`);
  const r = await git(
    [...bound, "fsck", "--no-dangling", "--no-progress", cfg.deep ? "--full" : "--connectivity-only"],
    { cwd: repoDir, timeoutMs: cfg.deep ? 600_000 : 120_000 },
  );
  const out = `${r.stdout}\n${r.stderr}`.trim();
  if (r.code !== 0) {
    ctx.issues.push(
      `${label}: git fsck 失败（exit ${r.code}）${out ? `：${out.split(/\r?\n/).slice(0, 3).join(" | ")}` : ""}`,
    );
  } else if (out) {
    ctx.issues.push(`${label}: git fsck 报告异常：${out.split(/\r?\n/).slice(0, 3).join(" | ")}`);
  }
}

/** 深度校验 code：工作区缺失文件、submodule、LFS 对象 */
async function verifyDeepCode(
  name: string,
  codeDir: string,
  meta: ProjectMeta,
  ctx: VerifyContext,
): Promise<void> {
  const bound = repoGitArgs(codeDir);
  const deleted = await git([...bound, "ls-files", "--deleted"], { cwd: codeDir });
  if (deleted.code === 0) {
    const files = deleted.stdout.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (files.length > 0) {
      const msg = `${name}: 工作区有 ${files.length} 个 index 中的文件未落盘（如 ${files[0]}）`;
      // partial 本来就是“因 Windows 文件名限制未完整检出”的已知状态
      if (meta.code.status === "ok") ctx.issues.push(msg);
      else ctx.warnings.push(`${msg}，记录状态为 ${meta.code.status}`);
    }
  }

  if ((meta.submodules?.count ?? 0) > 0) {
    const sub = await git([...bound, "submodule", "status", "--recursive"], { cwd: codeDir });
    if (sub.code !== 0) {
      ctx.issues.push(`${name}: git submodule status 失败：${(sub.stderr || sub.stdout).trim().slice(0, 200)}`);
    } else {
      const missing = sub.stdout.split(/\r?\n/).filter((l) => l.trimStart().startsWith("-"));
      if (missing.length > 0) ctx.issues.push(`${name}: ${missing.length} 个 submodule 尚未初始化`);
    }
  }

  if (meta.code.lfs?.used) {
    const lfs = await git([...bound, "lfs", "fsck"], { cwd: codeDir });
    const out = `${lfs.stdout}${lfs.stderr}`.trim();
    if (lfs.code === 129 || /not a git command/i.test(out)) {
      ctx.warnings.push(`${name}: git-lfs 不可用，跳过 LFS 对象校验`);
    } else if (lfs.code !== 0) {
      ctx.issues.push(`${name}: git lfs fsck 失败：${out.split(/\r?\n/).slice(0, 3).join(" | ")}`);
    }
  }
}

/** 校验 release：目录/说明/资产存在性、大小、sha256、未记录的额外文件 */
async function verifyRelease(
  projectDir: string,
  name: string,
  meta: ProjectMeta,
  cfg: Config,
  ctx: VerifyContext,
): Promise<void> {
  const releaseDir = join(projectDir, "release");
  if (!existsSync(releaseDir)) {
    if ((meta.release.items?.length ?? 0) > 0) ctx.issues.push(`${name}: release 目录缺失`);
    return;
  }

  // 资产级进度：sha256 是最耗时的部分，按项目一行刷新，界面底部能看出推进
  const totalAssets = (meta.release.items ?? []).reduce((n, item) => n + (item.assets?.length ?? 0), 0);
  const showProgress = cfg.hashAssets && totalAssets > 0;
  let checked = 0;
  if (showProgress) log.progress(`sha256 0/${totalAssets}`);

  for (const item of meta.release.items ?? []) {
    const itemDir = join(releaseDir, item.folder);
    const recorded = new Set((item.assets ?? []).map((a) => sanitizeSegment(a.name)));

    if (!existsSync(itemDir)) {
      if ((item.assets?.length ?? 0) > 0) ctx.issues.push(`${name}: release 目录缺失 ${item.tag}（${item.folder}）`);
      continue;
    }
    if (item.notesFile) {
      if (!existsSync(join(releaseDir, item.notesFile))) {
        ctx.issues.push(`${name}: 缺少 release 说明 ${item.tag}/${item.notesFile}`);
      }
    }

    for (const asset of item.assets ?? []) {
      const file = join(itemDir, sanitizeSegment(asset.name));
      if (asset.state !== "ok") {
        ctx.issues.push(
          `${name}: 记录状态不是 ok：${item.tag}/${asset.name}（${asset.state}${asset.error ? `：${asset.error}` : ""}）`,
        );
      }
      if (!existsSync(file)) {
        ctx.issues.push(`${name}: 缺少 release 文件 ${item.tag}/${asset.name}`);
        continue;
      }
      const size = statSync(file).size;
      // 源码归档的早期记录 size=0，用 localSize 兜底
      const expected = asset.size > 0 ? asset.size : (asset.localSize ?? asset.size);
      if (size !== expected) {
        ctx.issues.push(`${name}: 大小不符 ${item.tag}/${asset.name}（本地 ${size}，记录 ${expected}）`);
        continue;
      }
      ctx.assets++;
      checked++;
      if (showProgress && (checked % 10 === 0 || checked === totalAssets)) {
        log.progress(`sha256 ${checked}/${totalAssets}`);
      }
      if (!cfg.hashAssets) continue;
      const baseline = parseDigest(asset.digest ?? null) ?? asset.sha256 ?? null;
      if (!baseline) {
        ctx.noBaseline++;
        continue;
      }
      ctx.hashed++;
      const actual = await sha256File(file);
      if (actual !== baseline.toLowerCase()) {
        ctx.issues.push(
          `${name}: sha256 不符 ${item.tag}/${asset.name}（本地 ${actual.slice(0, 12)}…，记录 ${baseline.slice(0, 12)}…）`,
        );
      }
    }

    for (const entry of readdirSync(itemDir)) {
      if (entry.endsWith(".part")) ctx.warnings.push(`${name}: 未完成的下载片段 ${item.tag}/${entry}`);
      else if (!recorded.has(entry)) ctx.warnings.push(`${name}: 未记录的额外文件 ${item.tag}/${entry}`);
    }
  }
}

async function cmdVerify(cfg: Config): Promise<void> {
  const dirs = findProjectDirsAny(cfg.rootDir, cfg.backupDir);
  const { groups, error: groupsError } = loadGroupsSafe(cfg.rootDir);
  if (groupsError) log.warn(`分组配置读取失败，按未分组处理：${groupsError}`);
  const groupFilter = resolveGroupFilter(cfg, groups);
  const onlyKeys = new Set(
    cfg.only.map((s) => parseSource(s)).filter((s) => s !== null).map((s) => sourceKey(s)),
  );

  // 读 meta 是本地小文件，先串行筛出任务；真正的校验（fsck / sha256）按项目并行。
  // 每个项目只读自己的目录，互不干扰；结果按项目顺序合并，输出顺序与串行时一致。
  const jobs: Array<{ dir: string; meta: ProjectMeta; name: string }> = [];
  const loadIssues: string[] = [];
  let loadDone = 0;
  for (const dir of dirs) {
    loadDone++;
    if (loadDone === dirs.length || loadDone % 25 === 0) {
      log.progress(`读取 meta ${loadDone}/${dirs.length}…`);
    }
    let meta: ProjectMeta;
    try {
      meta = readMeta(dir)!;
    } catch (err) {
      loadIssues.push(`${dir}: meta.json 无法读取：${String(err)}`);
      continue;
    }
    const key = sourceKey({ host: meta.id.host, path: meta.id.path });
    if (onlyKeys.size > 0 && !onlyKeys.has(key)) continue;
    if (groupFilter && !inGroupFilter(groupFilter, groups, key)) continue;
    jobs.push({ dir, meta, name: sourceLabel(meta.id) });
  }

  const slots: VerifyContext[] = new Array(jobs.length);
  let finished = 0;
  await runPool(jobs, cfg.concurrency, async (job, index) => {
    const ctx: VerifyContext = { issues: [], warnings: [], assets: 0, hashed: 0, noBaseline: 0 };
    const { dir, meta, name } = job;
    try {
      await withLabel(name, async () => {
        // 冻结项目：对比冻结瞬间的指纹，发现"冻结后又被外部改动"
        const fp = meta.frozen?.fingerprint;
        if (fp) {
          checkFrozenDrift(name, meta, fp, ctx);
        }
        // ---------- code ----------
        if (cfg.includeCode && meta.code.status !== "none") {
          log.info("校验 code…");
          const codeDir = join(dir, "code");
          await verifyGitRepo(`${name} code`, codeDir, meta.code.head, cfg, ctx);
          if (cfg.deep && cfg.fsck && existsSync(join(codeDir, ".git"))) {
            await verifyDeepCode(name, codeDir, meta, ctx);
          }
        }

        // ---------- wiki ----------
        if (cfg.includeWiki) {
          const wikiDir = join(dir, "wiki");
          const recorded = meta.wiki.status === "ok" || meta.wiki.status === "partial";
          if (recorded) {
            log.info("校验 wiki…");
            await verifyGitRepo(`${name} wiki`, wikiDir, meta.wiki.head, cfg, ctx);
          } else if (existsSync(join(wikiDir, ".git"))) {
            ctx.warnings.push(`${name}: 存在未记录的 wiki 目录（meta.wiki.status=${meta.wiki.status}）`);
          }
        }

        // ---------- release ----------
        if (cfg.includeRelease) {
          log.info("校验 release…");
          await verifyRelease(dir, name, meta, cfg, ctx);
        }

        finished++;
        log.ok(`校验完成（${finished}/${jobs.length}）`);
      });
    } catch (err) {
      // 单个项目异常不影响其他项目：记为本项目的问题
      ctx.issues.push(`${name}: 校验时异常：${err instanceof Error ? err.message : String(err)}`);
    }
    slots[index] = ctx;
  });

  const ctx: VerifyContext = {
    issues: [...loadIssues],
    warnings: [],
    assets: 0,
    hashed: 0,
    noBaseline: 0,
  };
  for (const slot of slots) {
    if (!slot) continue;
    ctx.issues.push(...slot.issues);
    ctx.warnings.push(...slot.warnings);
    ctx.assets += slot.assets;
    ctx.hashed += slot.hashed;
    ctx.noBaseline += slot.noBaseline;
  }

  log.section(`校验完成：${jobs.length} 个项目`);
  log.info(
    `release 资产：${ctx.assets} 个${cfg.hashAssets ? `，sha256 校验 ${ctx.hashed} 个` : "（已跳过 sha256）"}`,
  );
  if (ctx.noBaseline > 0) {
    log.warn(`${ctx.noBaseline} 个资产没有可比对的 sha256 基准（再同步一次即可补齐）`);
  }
  for (const w of ctx.warnings) log.warn(w);
  if (ctx.issues.length === 0) {
    log.ok("未发现完整性问题");
  } else {
    for (const issue of ctx.issues) log.error(issue);
    log.section(`共发现 ${ctx.issues.length} 个问题`);
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--help") || process.argv.includes("-h")) {
    printHelp();
    return;
  }
  const cfg = parseArgs(process.argv.slice(2));
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  initLog(join(cfg.logDir, `${cfg.command}-${stamp}.log`));
  log.info(`日志：${join(cfg.logDir, `${cfg.command}-${stamp}.log`)}`);
  log.info(`token：${cfg.token ? "已加载" : "未加载"}；根目录：${cfg.rootDir}；备份目录：${cfg.backupDir}`);

  switch (cfg.command) {
    case "list":
      await cmdList(cfg);
      break;
    case "verify":
      await cmdVerify(cfg);
      break;
    case "sync":
      await cmdSync(cfg);
      break;
    case "new":
      await cmdSync(cfg, true);
      break;
    case "freeze":
      await cmdFreeze(cfg);
      break;
    case "unfreeze":
      await cmdFreeze(cfg, true);
      break;
    case "sync-state":
      await cmdSyncState(cfg);
      break;
    case "migrate-backup":
      await cmdMigrateBackup(cfg);
      break;
  }
}

main().catch((err) => {
  log.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exitCode = 1;
});
