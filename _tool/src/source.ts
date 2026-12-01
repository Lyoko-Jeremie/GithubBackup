/**
 * 备份来源解析与命名。
 *
 * 支持两类来源：
 * - github：owner/repo、github.com/owner/repo，走 API（code + wiki + release）；
 * - git：其他任意 git 主机（GitLab、Gitea、git.tartarus.org 等），
 *   只备份 git 仓库代码（含 submodule / LFS），不调用任何平台 API。
 *
 * 目标标识统一为 <host>/<path>（如 git.tartarus.org/simon/putty），
 * 目录名见 sourceFolderName()：GitHub 保持 <owner>___<repo>，
 * 其他来源用 <host>___<path 各段>，避免不同主机的同名仓库互相覆盖。
 */

import { createHash } from "node:crypto";
import { sanitizeSegment } from "./paths.ts";
import type { SourceKind } from "./types.ts";

export interface SourceRef {
  kind: SourceKind;
  /** 主机名（小写，可能带端口） */
  host: string;
  /** 仓库路径（去掉 .git），可含多级 group */
  path: string;
  /** 路径倒数第二段（GitHub 为 owner） */
  owner: string;
  /** 路径最后一段（去掉 .git） */
  repo: string;
  /** clone/fetch 使用的完整 URL */
  gitUrl: string;
}

const GITHUB_HOSTS = new Set(["github.com", "www.github.com"]);

function isGithubHost(host: string): boolean {
  return GITHUB_HOSTS.has(host.toLowerCase().replace(/:\d+$/, ""));
}

/** 把 URL 路径切成 owner/repo 与完整 path（至少两段） */
function splitRepoPath(rawPath: string): { path: string; owner: string; repo: string } | null {
  let s = rawPath.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    /* 非法转义按原样处理 */
  }
  s = s.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "");
  const parts = s.split("/").filter(Boolean);
  if (parts.length < 2) return null;
  return { path: parts.join("/"), owner: parts[parts.length - 2], repo: parts[parts.length - 1] };
}

function finish(hostRaw: string, rawPath: string, gitUrl: string): SourceRef | null {
  const host = hostRaw.trim().replace(/\.$/, "");
  if (!host) return null;

  let rel = rawPath;
  const kind: SourceKind = isGithubHost(host) ? "github" : "git";
  if (kind === "github") {
    // GitHub 仓库路径固定两段，忽略 /tree/main、/issues 等网页后缀
    const parts = rel.replace(/^\/+/, "").split("/").filter(Boolean);
    rel = parts.slice(0, 2).join("/");
  }

  const p = splitRepoPath(rel);
  if (!p) return null;
  return {
    kind,
    host,
    path: p.path,
    owner: p.owner,
    repo: p.repo,
    // GitHub 统一用 https 规范地址；其他来源保留用户给的协议，无协议时补 https
    gitUrl: kind === "github" ? `https://github.com/${p.owner}/${p.repo}.git` : gitUrl,
  };
}

/**
 * 解析一行清单或一个 --only 参数。支持的写法：
 * - owner/repo、github.com/owner/repo、https://github.com/owner/repo(.git)
 * - https://git.tartarus.org/simon/putty.git、ssh://git@host/group/repo.git
 * - git@host:group/repo.git
 * - git.tartarus.org/simon/putty（无协议的 host/path，至少三段）
 */
export function parseSource(raw: string): SourceRef | null {
  const input = raw.trim();
  if (!input || /\s/.test(input)) return null;

  // 1) 带协议：http(s):// git:// ssh:// 等
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      return null;
    }
    if (!u.host) return null;
    return finish(u.host, u.pathname, input);
  }

  // 2) scp 风格：git@host:path（也接受 user@host:path）
  const scp = /^(?:[^@/\s]+@)([^:/\s]+):(.+)$/.exec(input);
  if (scp) {
    return finish(scp[1], scp[2], input);
  }

  // 3) 无协议
  const parts = input.split("/").filter(Boolean);
  if (parts.length === 2) {
    // <owner>/<repo>：GitHub 简写
    return finish("github.com", input, `https://github.com/${input.replace(/\.git$/i, "")}.git`);
  }
  if (parts.length >= 3) {
    // <host>/<path>：第一段视为主机名
    return finish(parts[0], parts.slice(1).join("/"), `https://${parts[0]}/${parts.slice(1).join("/")}`);
  }
  return null;
}

/** 从任意 git URL 里取主机名（用于补齐老 meta 的身份字段） */
export function hostFromGitUrl(url: string): string {
  const m = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/([^/]+)/.exec(url);
  if (m) {
    const host = m[1].replace(/^[^@]*@/, "");
    if (host) return host;
  }
  const scp = /^[^@/\s]+@([^:/\s]+):/.exec(url);
  if (scp) return scp[1];
  return "github.com";
}

/** 目标的唯一键：host/path（不区分大小写），用于清单去重与 --only 过滤 */
export function sourceKey(ref: { host: string; path: string }): string {
  return `${ref.host}/${ref.path}`.toLowerCase();
}

/** 显示名：GitHub 为 owner/repo，其他来源为 host/path */
export function sourceLabel(ref: {
  kind: SourceKind;
  host: string;
  path: string;
  owner: string;
  repo: string;
}): string {
  return ref.kind === "github" ? `${ref.owner}/${ref.repo}` : `${ref.host}/${ref.path}`;
}

// ---------------------------------------------------------------------------
// GitHub 组织/用户主页识别（「添加仓库」时批量展开该 owner 下的公开仓库）
// ---------------------------------------------------------------------------

export interface OwnerRef {
  host: "github.com";
  owner: string;
}

/** GitHub 用户名/组织名：字母数字与连字符，首尾不能是连字符，最长 39 */
const OWNER_NAME_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;

/** github.com 上不是组织/用户的保留路径（避免把功能页当成 owner 去请求 API） */
const GITHUB_RESERVED = new Set([
  "about",
  "account",
  "apps",
  "codesearch",
  "codespaces",
  "collections",
  "contact",
  "customer-stories",
  "dashboard",
  "education",
  "enterprise",
  "explore",
  "features",
  "git-guides",
  "issues",
  "join",
  "login",
  "logout",
  "marketplace",
  "mobile",
  "new",
  "nonprofit",
  "notifications",
  "orgs",
  "organizations",
  "password_reset",
  "pricing",
  "pulls",
  "readme",
  "resources",
  "search",
  "security",
  "session",
  "settings",
  "signin",
  "signout",
  "signup",
  "site",
  "sitemap",
  "sponsors",
  "team",
  "topics",
  "trending",
  "users",
  "favicon.ico",
  "robots.txt",
  "apple-touch-icon.png",
]);

function ownerName(raw: string): string | null {
  const name = raw.trim();
  if (!name || name.length > 39) return null;
  if (!OWNER_NAME_RE.test(name)) return null;
  if (GITHUB_RESERVED.has(name.toLowerCase())) return null;
  return name;
}

/**
 * 识别一行是否为 GitHub 组织/用户主页（而不是具体仓库），是则返回 owner。
 *
 * 支持：
 * - https://github.com/<name>、https://github.com/<name>/?tab=repositories
 * - https://github.com/orgs/<name>（以及 /repositories、/people 等后缀）
 * - github.com/<name>（无协议）
 * - @<name>、org:<name>（显式前缀，便于手输；单段裸名字不识别）
 *
 * 具体仓库（owner/repo 两段路径）一律返回 null，交给 parseSource 处理。
 */
export function parseOwnerRef(raw: string): OwnerRef | null {
  const input = raw.trim();
  if (!input) return null;

  // 显式前缀：@owner / org:owner（避免把普通单词当成 owner 去请求 API）
  const prefix = /^(?:@|org:|user:)([^/\s]+)$/i.exec(input);
  if (prefix) {
    const name = ownerName(prefix[1]);
    return name ? { host: "github.com", owner: name } : null;
  }

  // 带协议：只认 github.com 主页路径
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(input)) {
    let u: URL;
    try {
      u = new URL(input);
    } catch {
      return null;
    }
    if (!isGithubHost(u.host)) return null;
    const parts = u.pathname.split("/").filter(Boolean);
    if (parts[0]?.toLowerCase() === "orgs") {
      const name = parts[1] ? ownerName(parts[1]) : null;
      return name ? { host: "github.com", owner: name } : null;
    }
    if (parts.length === 1) {
      const name = ownerName(parts[0]);
      return name ? { host: "github.com", owner: name } : null;
    }
    return null; // 两段及以上是仓库或其他页面
  }

  // 无协议：github.com/<name>（两段且第一段是 GitHub 主机）
  const parts = input.replace(/[?#].*$/, "").split("/").filter(Boolean);
  if (parts.length === 2 && isGithubHost(parts[0])) {
    const name = ownerName(parts[1]);
    return name ? { host: "github.com", owner: name } : null;
  }
  return null;
}

/** 项目目录名；GitHub 保持原约定，其他来源带主机前缀 */
export function sourceFolderName(ref: {
  kind: SourceKind;
  host: string;
  path: string;
  owner: string;
  repo: string;
}): string {
  if (ref.kind === "github") return `${ref.owner}___${ref.repo}`;

  const segments = [ref.host, ...ref.path.split("/")].map((s) => sanitizeSegment(s));
  let name = segments.join("___");
  if (name.length > 180) {
    // 超长时截断并附短哈希，避免不同仓库映射到同一目录
    const hash = createHash("sha256").update(name).digest("hex").slice(0, 8);
    const head = name.slice(0, 168).replace(/[. _]+$/g, "");
    name = `${head}___${hash}`;
  }
  return name;
}
