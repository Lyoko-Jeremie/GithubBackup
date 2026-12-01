/**
 * 统一的数据结构定义。meta.json 的 schema 是脚本遍历与增量的唯一真相。
 */

/** 备份来源：GitHub 走平台 API，其他 git 主机只备份代码 */
export type SourceKind = "github" | "git";

/** 单个 release 资产的备份状态 */
export interface AssetRecord {
  /** 远程原始文件名 */
  name: string;
  /** 远程报告的大小（字节） */
  size: number;
  state: "ok" | "partial" | "error";
  /** 远程 ETag，可用于弱校验 */
  etag?: string | null;
  /** 远程 digest（如 sha256:...），新 API 才有 */
  digest?: string | null;
  /** 本地记录的 sha256（默认计算，--no-hash 时不记录） */
  sha256?: string | null;
  /** 本地实际落盘大小 */
  localSize?: number;
  downloadedAt?: string;
  error?: string;
  /** 来源：普通 release 附件，或 GitHub 自动生成的源码归档 */
  kind?: "asset" | "source-zip" | "source-tar";
}

/** 单个 release 的备份记录 */
export interface ReleaseRecord {
  /** 远程原始 tag，保留原样 */
  tag: string;
  /** 本地 release 子目录名（已做文件系统安全化） */
  folder: string;
  name?: string | null;
  publishedAt?: string | null;
  createdAt?: string | null;
  prerelease?: boolean;
  draft?: boolean;
  /** release 说明文本的本地相对路径 */
  notesFile?: string | null;
  assets: AssetRecord[];
  /** 远程是否仍存在该 release；false 表示作者已删除，本地保留 */
  remote: boolean;
}

export type StageStatus = "ok" | "partial" | "error" | "absent" | "none" | "skipped" | "empty";

/** 一个被覆盖/移动/消失的引用，来自 fetch 前后对比或 ls-remote */
export interface RefRewrite {
  /** 原 ref 名，如 refs/remotes/origin/master */
  ref: string;
  oldSha: string;
  /** null 表示远程已不存在该 ref（分支/tag 被删） */
  newSha: string | null;
  /** true = 非快进覆盖（force push / 回退）；false = 远程删除 */
  forced: boolean;
}

/** 最近一次检测到的历史改写（force push / 回退 / 远程删除） */
export interface RewriteRecord {
  at: string;
  refs: RefRewrite[];
}

export interface CodeRecord {
  status: StageStatus;
  head?: string | null;
  headDate?: string | null;
  defaultBranch?: string | null;
  branches?: number;
  tags?: number;
  /** git count-objects -v 的 size-pack，单位 KiB */
  sizePackKb?: number;
  /** 历史是否仍为浅克隆（渐进式拉取未完成时） */
  shallow?: boolean;
  /** 是否为 partial clone（部分 blob 可能未下载） */
  partial?: boolean;
  /** 当前已有提交数 */
  commits?: number;
  lfs: { used: boolean; status: StageStatus; error?: string };
  lastSyncAt?: string;
  error?: string;
  /** 历史被回退/清空的告警（旧提交已 pin 到 refs/backup/） */
  rewrite?: RewriteRecord | null;
}

export interface SubmoduleRecord {
  status: StageStatus;
  count: number;
  failed: string[];
  lastSyncAt?: string;
}

export interface WikiRecord {
  status: StageStatus;
  head?: string | null;
  sizePackKb?: number;
  lastSyncAt?: string;
  error?: string;
}

export interface ReleaseStageRecord {
  status: StageStatus;
  lastSyncAt?: string;
  count: number;
  items: ReleaseRecord[];
  error?: string;
}

export interface SyncError {
  at: string;
  stage: string;
  message: string;
}

/** 冻结粒度：all=整仓；其余按阶段单独冻结 */
export type FreezeStage = "all" | "code" | "wiki" | "release";

/** 冻结瞬间的内容指纹，后续用于发现"冻结后又被改动" */
export interface FreezeFingerprint {
  codeHead: string | null;
  codeSizePackKb: number;
  releaseCount: number;
  releaseBytes: number;
}

/**
 * 冻结记录：只影响调度（sync 不再碰这个项目），不代表删除，
 * 也不改变 code/wiki/release 的真实状态字段。
 */
export interface FreezeRecord {
  at: string;
  /** ["all"] 表示整仓冻结；也可只冻结某个阶段 */
  stages: FreezeStage[];
  note?: string | null;
  fingerprint?: FreezeFingerprint | null;
}

/** 每个项目目录下的 meta.json */
export interface ProjectMeta {
  schemaVersion: number;
  id: {
    owner: string;
    repo: string;
    /** GitHub 数字 ID，用于防同名/改名错配；非 GitHub 为 null */
    number: number | null;
    /** 来源类型；老版本 meta 缺省为 github */
    kind: SourceKind;
    /** 主机名，如 github.com / git.tartarus.org */
    host: string;
    /** 仓库路径（可含多级 group），如 simon/putty */
    path: string;
  };
  url: {
    html: string;
    git: string;
    wiki: string | null;
  };
  flags: {
    archived: boolean;
    fork: boolean;
    private: boolean;
    /** 确认远程已删除或无权限访问 */
    gone: boolean;
  };
  about: {
    description: string | null;
    license: string | null;
    stars: number | null;
    topics: string[];
    homepage: string | null;
  };
  timestamps: {
    repoPushedAt: string | null;
    repoUpdatedAt: string | null;
    metaFetchedAt: string;
    lastSyncAt: string | null;
  };
  code: CodeRecord;
  submodules: SubmoduleRecord;
  wiki: WikiRecord;
  release: ReleaseStageRecord;
  /** 冻结记录；null/缺省=正常跟踪 */
  frozen?: FreezeRecord | null;
  /** 最近 N 次 HEAD 变化，配合 refs/backup/* 防止旧提交被 gc */
  headHistory?: { at: string; sha: string }[];
  errors: SyncError[];
}

/** 清单里的一行 / 扫描到的一个目标 */
export interface Target {
  kind: SourceKind;
  /** 主机名，如 github.com / git.tartarus.org（可能带端口） */
  host: string;
  /** 仓库路径（去掉 .git），如 simon/putty */
  path: string;
  owner: string;
  repo: string;
  /** clone/fetch 使用的完整 URL */
  gitUrl: string;
  fromReposFile: boolean;
  fromScan: boolean;
}
