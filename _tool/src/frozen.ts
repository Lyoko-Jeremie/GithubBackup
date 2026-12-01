/**
 * 待备份项目的冻结名单：<根>/frozen.json。
 *
 * 已备份项目的冻结状态写在 meta.json（frozen 字段，带内容指纹），但 repos.txt
 * 里尚未备份的条目没有目录、没有 meta，无法用同一机制记录。这里只保存这些
 * 待备份条目的冻结状态；sync 时名单与 meta 任一命中都跳过。
 *
 * key 用 sourceKey()（<host>/<path> 小写），与分组保持一致。
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FROZEN_FILENAME = "frozen.json";

export interface FrozenEntry {
  /** 冻结时间（ISO） */
  at: string;
  /** 可选备注 */
  note: string | null;
}

export interface FrozenFile {
  version: 1;
  /** sourceKey → 冻结记录；没有条目即正常跟踪 */
  items: Record<string, FrozenEntry>;
}

export function frozenPath(rootDir: string): string {
  return join(rootDir, FROZEN_FILENAME);
}

/** 读取待备份冻结名单；文件不存在返回空配置，格式损坏抛错 */
export function loadFrozen(rootDir: string): FrozenFile {
  const file = frozenPath(rootDir);
  if (!existsSync(file)) return { version: 1, items: {} };
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${FROZEN_FILENAME} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return normalizeFrozen(data, file);
}

/** 读取待备份冻结名单；任何错误都降级为空名单并返回错误信息，不阻断 sync */
export function loadFrozenSafe(rootDir: string): { frozen: FrozenFile; error: string | null } {
  try {
    return { frozen: loadFrozen(rootDir), error: null };
  } catch (err) {
    return {
      frozen: { version: 1, items: {} },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 兼容手工编辑：忽略空 key、非对象的记录；缺 at 时补当前时间 */
function normalizeFrozen(data: unknown, file: string): FrozenFile {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${file} 顶层必须是对象`);
  }
  const raw = (data as { items?: unknown }).items;
  const items: Record<string, FrozenEntry> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = k.trim().toLowerCase();
      if (!key || !v || typeof v !== "object" || Array.isArray(v)) continue;
      const rec = v as { at?: unknown; note?: unknown };
      const at = typeof rec.at === "string" && rec.at ? rec.at : new Date().toISOString();
      const note = typeof rec.note === "string" && rec.note ? rec.note : null;
      items[key] = { at, note };
    }
  }
  return { version: 1, items };
}

export function writeFrozen(rootDir: string, frozen: FrozenFile): void {
  const file = frozenPath(rootDir);
  const tmp = `${file}.tmp`;
  const text = JSON.stringify(frozen, null, 2) + "\n";
  writeFileSync(tmp, text, "utf8");
  // Windows 上 rename 不能覆盖已存在文件，先删再改名
  rmSync(file, { force: true });
  renameSync(tmp, file);
}

/** 项目改名后迁移冻结记录（新 key 已有记录时保留新记录，只清旧 key）。返回是否改动。 */
export function moveFrozenKey(rootDir: string, fromKey: string, toKey: string): boolean {
  const from = fromKey.trim().toLowerCase();
  const to = toKey.trim().toLowerCase();
  if (!from || !to || from === to) return false;
  const frozen = loadFrozen(rootDir);
  const entry = frozen.items[from];
  if (!entry) return false;
  if (!frozen.items[to]) frozen.items[to] = entry;
  delete frozen.items[from];
  writeFrozen(rootDir, frozen);
  return true;
}

export function isFrozenKey(frozen: FrozenFile, key: string): boolean {
  return Boolean(frozen.items[key.toLowerCase()]);
}

/** 写入或移除一条待备份冻结记录；entry 为 null 表示解冻。返回是否有变化 */
export function setFrozen(rootDir: string, key: string, entry: FrozenEntry | null): boolean {
  const frozen = loadFrozen(rootDir);
  const k = key.trim().toLowerCase();
  if (!k) return false;
  if (entry === null) {
    if (!(k in frozen.items)) return false;
    delete frozen.items[k];
  } else {
    if (frozen.items[k]) return false; // 已冻结：保留原始冻结时间
    frozen.items[k] = entry;
  }
  writeFrozen(rootDir, frozen);
  return true;
}
