/**
 * GitHub REST API 客户端：认证、限流重试、release 列表、资产流式下载。
 */

import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, renameSync, rmSync, statSync } from "node:fs";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { log } from "./log.ts";

const API_ROOT = "https://api.github.com";
const DEFAULT_MAX_WAIT_MS = 120_000;

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly body?: string,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

export class NotFoundError extends GitHubError {
  constructor(message: string) {
    super(message, 404);
    this.name = "NotFoundError";
  }
}

/** /repos/{owner}/{repo} 的子集 */
export interface GhRepo {
  id: number;
  name: string;
  full_name: string;
  owner: { login: string };
  html_url: string;
  clone_url: string;
  git_url: string;
  default_branch: string;
  description: string | null;
  archived: boolean;
  fork: boolean;
  private: boolean;
  license: { spdx_id: string | null; name?: string } | null;
  stargazers_count: number;
  topics?: string[];
  pushed_at: string | null;
  updated_at: string | null;
  size: number;
  has_wiki: boolean;
  homepage: string | null;
  /** public / private / internal（企业版） */
  visibility?: string;
  /** 仓库被禁用（通常无法 clone） */
  disabled?: boolean;
}

export interface GhAsset {
  id: number;
  name: string;
  size: number;
  download_count: number;
  browser_download_url: string;
  url: string;
  content_type: string;
  /** GitHub 新 API 返回，形如 sha256:... */
  digest?: string | null;
  state?: string;
}

export interface GhRelease {
  id: number;
  tag_name: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  assets: GhAsset[];
  /** GitHub 自动生成的源码归档（zip / tar.gz） */
  zipball_url: string;
  tarball_url: string;
}

/** 组织/用户主页展开结果 */
export interface GhOwnerRepos {
  kind: "org" | "user";
  repos: GhRepo[];
  /** 达到分页上限，列表可能不完整 */
  truncated: boolean;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export interface GitHubOptions {
  token: string | null;
  retries: number;
  maxWaitMs?: number;
}

export class GitHub {
  private readonly token: string | null;
  private readonly retries: number;
  private readonly maxWaitMs: number;

  constructor(opts: GitHubOptions) {
    this.token = opts.token;
    this.retries = opts.retries;
    this.maxWaitMs = opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = {
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "github-backup-script",
    };
    if (this.token) h.Authorization = `Bearer ${this.token}`;
    return h;
  }

  private async requestJson<T>(path: string): Promise<T> {
    const url = path.startsWith("http") ? path : `${API_ROOT}${path}`;
    let lastError: Error | null = null;

    for (let attempt = 0; attempt <= this.retries; attempt++) {
      let resp: Response;
      try {
        resp = await fetch(url, { headers: this.headers(), redirect: "follow" });
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (attempt < this.retries) {
          const wait = 1000 * 2 ** attempt;
          log.warn(`请求失败，${wait}ms 后重试（${attempt + 1}/${this.retries}）：${lastError.message}`);
          await sleep(wait);
          continue;
        }
        throw lastError;
      }

      if (resp.ok) {
        if (resp.status === 204) return undefined as T;
        return (await resp.json()) as T;
      }

      if (resp.status === 404) {
        throw new NotFoundError(`GitHub 404：${url}`);
      }

      if (resp.status === 403 || resp.status === 429) {
        const remaining = resp.headers.get("x-ratelimit-remaining");
        const reset = Number(resp.headers.get("x-ratelimit-reset") ?? "0") * 1000;
        const retryAfter = Number(resp.headers.get("retry-after") ?? "0") * 1000;
        const isRateLimit = remaining === "0" || retryAfter > 0 || /rate limit/i.test(await resp.clone().text());

        if (isRateLimit) {
          let waitMs: number;
          if (retryAfter > 0) waitMs = retryAfter + 500;
          else if (remaining === "0" && reset > 0) waitMs = Math.max(0, reset - Date.now()) + 1000;
          else waitMs = 5000 * (attempt + 1);

          if (waitMs > this.maxWaitMs) {
            throw new GitHubError(
              `API 限流，需要等待 ${Math.round(waitMs / 1000)}s 超过上限（${Math.round(this.maxWaitMs / 1000)}s）。` +
                `请在 GH_TOKEN.txt 或 GH_TOKEN 环境变量中配置有效 token（无 token 仅 60 次/小时）。`,
              403,
            );
          }
          if (attempt < this.retries) {
            log.warn(`API 限流，等待 ${Math.round(waitMs / 1000)}s 后重试…`);
            await sleep(waitMs);
            continue;
          }
        }
      }

      if (resp.status >= 500 && attempt < this.retries) {
        const wait = 1000 * 2 ** attempt;
        log.warn(`GitHub ${resp.status}，${wait}ms 后重试（${attempt + 1}/${this.retries}）`);
        await sleep(wait);
        continue;
      }

      const body = (await resp.text()).slice(0, 500);
      throw new GitHubError(`GitHub 请求失败 ${resp.status} ${resp.statusText}：${url}\n${body}`, resp.status, body);
    }

    throw lastError ?? new Error("GitHub 请求失败（未知原因）");
  }

  async getRepo(owner: string, repo: string): Promise<GhRepo> {
    return this.requestJson<GhRepo>(`/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`);
  }

  /** 拉取全部 release（自动分页） */
  async listReleases(owner: string, repo: string): Promise<GhRelease[]> {
    const all: GhRelease[] = [];
    for (let page = 1; page <= 100; page++) {
      const batch = await this.requestJson<GhRelease[]>(
        `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases?per_page=100&page=${page}`,
      );
      if (!Array.isArray(batch) || batch.length === 0) break;
      all.push(...batch);
      if (batch.length < 100) break;
    }
    return all;
  }

  /**
   * 列出组织/用户主页下的全部公开仓库。
   * 先试 /orgs/{owner}，404 再回退 /users/{owner}（组织不是用户，反之亦然）。
   * 分页到不满 100 条为止；达到 maxPages 时标记 truncated，由调用方提示。
   */
  async listOwnerPublicRepos(owner: string, maxPages = 50): Promise<GhOwnerRepos> {
    const enc = encodeURIComponent(owner);
    try {
      const { repos, truncated } = await this.paginateRepos(
        `/orgs/${enc}/repos?per_page=100&type=public&sort=full_name`,
        maxPages,
      );
      return { kind: "org", repos, truncated };
    } catch (err) {
      if (!(err instanceof NotFoundError)) throw err;
    }

    try {
      const { repos, truncated } = await this.paginateRepos(
        `/users/${enc}/repos?per_page=100&type=owner&sort=full_name`,
        maxPages,
      );
      // 用户端点带 token 时可能混入私有仓库，这里再兜底过滤一次
      return { kind: "user", repos: repos.filter((r) => r.private !== true), truncated };
    } catch (err) {
      if (err instanceof NotFoundError) {
        throw new NotFoundError(`GitHub 上不存在公开的组织或用户：${owner}`);
      }
      throw err;
    }
  }

  private async paginateRepos(
    basePath: string,
    maxPages: number,
  ): Promise<{ repos: GhRepo[]; truncated: boolean }> {
    const repos: GhRepo[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const batch = await this.requestJson<GhRepo[]>(`${basePath}&page=${page}`);
      if (!Array.isArray(batch) || batch.length === 0) return { repos, truncated: false };
      repos.push(...batch);
      if (batch.length < 100) return { repos, truncated: false };
    }
    return { repos, truncated: true };
  }
}

// ---------------------------------------------------------------------------
// 资产下载
// ---------------------------------------------------------------------------

/** 确定性错误：重试也不会变（如 300 歧义、4xx 客户端错误），下载器应立即失败 */
class NoRetryError extends Error {}

export interface DownloadOptions {
  token: string | null;
  retries: number;
  /** 下载完成后计算 sha256（默认开启，--no-hash 关闭） */
  hash: boolean;
  /** 期望 sha256（来自 release asset 的 digest 字段），用于比对 */
  expectedSha256?: string | null;
  /** Accept 头；资产默认 application/octet-stream，源码归档端点要求 application/json */
  accept?: string;
  /** 进度回调（节流后调用） */
  onProgress?: (received: number, total: number) => void;
}

export interface DownloadResult {
  localSize: number;
  sha256: string | null;
}

/** 计算文件 sha256 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash("sha256");
  const stream = createReadStream(path);
  for await (const chunk of stream) {
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  const units = ["KB", "MB", "GB", "TB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)}${units[i]}`;
}

/**
 * 流式下载到 dest，支持 .part 断点续传。
 * 成功后把 .part 重命名为 dest；大小不符则删除并抛错。
 */
export async function downloadFile(
  url: string,
  dest: string,
  expectedSize: number,
  opts: DownloadOptions,
): Promise<DownloadResult> {
  const tmp = `${dest}.part`;

  /**
   * 落地：只有大小和（可选的）sha256 都通过后才把 .part 改名为正式文件。
   * 断点续传的“.part 恰好已完整”捷径也走这里，避免绕过校验。
   */
  const finalize = async (): Promise<DownloadResult> => {
    const localSize = statSync(tmp).size;
    if (expectedSize > 0 && localSize !== expectedSize) {
      throw new Error(`大小不符：期望 ${expectedSize}，实际 ${localSize}`);
    }
    let sha: string | null = null;
    if (opts.hash) {
      sha = await sha256File(tmp);
      if (opts.expectedSha256 && sha.toLowerCase() !== opts.expectedSha256.toLowerCase()) {
        // 内容确实是坏的：丢掉残片，让下一轮从头下载
        rmSync(tmp, { force: true });
        throw new Error(`sha256 不符：期望 ${opts.expectedSha256}，实际 ${sha}`);
      }
    }
    rmSync(dest, { force: true });
    renameSync(tmp, dest);
    return { localSize, sha256: sha };
  };

  let start = 0;
  if (existsSync(tmp)) start = statSync(tmp).size;
  if (start > expectedSize && expectedSize > 0) {
    rmSync(tmp, { force: true });
    start = 0;
  }
  // .part 已与远程大小一致：通常是上次校验前被中断，仍需走 finalize 补校验
  if (expectedSize > 0 && start === expectedSize) return await finalize();

  let lastError: Error | null = null;

  for (let attempt = 0; attempt <= opts.retries; attempt++) {
    try {
      const headers: Record<string, string> = {
        "User-Agent": "github-backup-script",
        Accept: opts.accept ?? "application/octet-stream",
      };
      if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
      if (start > 0) headers.Range = `bytes=${start}-`;

      const resp = await fetch(url, { headers, redirect: "follow" });

      if (resp.status === 416) {
        // Range 越界：说明已下载完整
        if (expectedSize > 0 && start === expectedSize) return await finalize();
        rmSync(tmp, { force: true });
        start = 0;
        throw new Error("HTTP 416，重置后重试");
      }

      if (!resp.ok) {
        const body = (await resp.text()).slice(0, 300);
        const detail = `HTTP ${resp.status} ${resp.statusText} ${body}`;
        if (resp.status === 300) {
          throw new NoRetryError(
            `${detail}\n原因：该 tag 与分支同名，GitHub 无法判定下载哪份源码；地址应使用 refs/tags/<tag> 形式显式指定`,
          );
        }
        // 4xx（408 请求超时、429 限流除外）是确定性错误，重试没有意义
        if (resp.status >= 400 && resp.status < 500 && resp.status !== 408 && resp.status !== 429) {
          throw new NoRetryError(detail);
        }
        throw new Error(detail);
      }
      if (!resp.body) throw new Error("响应没有 body");

      const resumed = resp.status === 206 && start > 0;
      if (!resumed) start = 0;

      const file = createWriteStream(tmp, { flags: resumed ? "a" : "w" });
      const nodeStream = Readable.fromWeb(resp.body as unknown as import("node:stream/web").ReadableStream);

      let received = start;
      let lastReport = Date.now();
      nodeStream.on("data", (chunk: Buffer) => {
        received += chunk.length;
        const now = Date.now();
        if (opts.onProgress && now - lastReport >= 3000) {
          lastReport = now;
          opts.onProgress(received, expectedSize || received);
        }
      });

      await pipeline(nodeStream, file);

      return await finalize();
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
      // 确定性错误直接失败，不白白重试
      if (err instanceof NoRetryError) throw err;
      if (attempt < opts.retries) {
        const wait = 1000 * 2 ** attempt;
        log.warn(`下载失败（${lastError.message}），${wait}ms 后重试 ${attempt + 1}/${opts.retries}：${dest}`);
        await sleep(wait);
        // 重新读取已下载大小
        start = existsSync(tmp) ? statSync(tmp).size : 0;
        continue;
      }
      throw lastError;
    }
  }

  throw lastError ?? new Error("下载失败（未知原因）");
}

/** 从 digest 字段解析出 sha256 十六进制值 */
export function parseDigest(digest: string | null | undefined): string | null {
  if (!digest) return null;
  const m = /^sha256:([0-9a-f]{64})$/i.exec(digest.trim());
  return m ? m[1].toLowerCase() : null;
}
