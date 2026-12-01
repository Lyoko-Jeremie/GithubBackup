/**
 * 分组配置：<根>/groups.json。
 *
 * 分组只是界面组织与调度过滤（sync/verify/freeze --group），不参与备份状态，
 * 不写 meta.json：批量改组不会和同一项目的 sync 抢 meta.tmp，清单里尚未备份的
 * 条目也能先归组。key 用 sourceKey()（<host>/<path> 小写），删除清单行不影响归属。
 */

import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const GROUPS_FILENAME = "groups.json";
/** 保留显示名：内部用 null 表示未分组，不允许创建同名分组 */
export const UNGROUPED_LABEL = "未分组";
export const MAX_GROUP_NAME = 40;

export interface GroupsFile {
  version: 1;
  /** sourceKey → 组名；没有条目即未分组 */
  assignments: Record<string, string>;
}

export function groupsPath(rootDir: string): string {
  return join(rootDir, GROUPS_FILENAME);
}

/** 读取分组配置；文件不存在返回空配置，格式损坏抛错（调用方决定降级还是退出） */
export function loadGroups(rootDir: string): GroupsFile {
  const file = groupsPath(rootDir);
  if (!existsSync(file)) return { version: 1, assignments: {} };
  const raw = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new Error(
      `${GROUPS_FILENAME} 不是合法 JSON：${err instanceof Error ? err.message : String(err)}`,
    );
  }
  return normalizeGroups(data, file);
}

/** 读取分组配置；任何错误都降级为空配置并返回错误信息，不阻断 sync/verify */
export function loadGroupsSafe(rootDir: string): { groups: GroupsFile; error: string | null } {
  try {
    return { groups: loadGroups(rootDir), error: null };
  } catch (err) {
    return {
      groups: { version: 1, assignments: {} },
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/** 兼容手工编辑：忽略空 key、空组名、控制字符等无效条目 */
function normalizeGroups(data: unknown, file: string): GroupsFile {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`${file} 顶层必须是对象`);
  }
  const raw = (data as { assignments?: unknown }).assignments;
  const assignments: Record<string, string> = {};
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
      const key = k.trim().toLowerCase();
      const name = normalizeGroupName(v);
      if (!key || !name) continue;
      assignments[key] = name;
    }
  }
  return { version: 1, assignments };
}

export function writeGroups(rootDir: string, groups: GroupsFile): void {
  const file = groupsPath(rootDir);
  const tmp = `${file}.tmp`;
  const text = JSON.stringify(groups, null, 2) + "\n";
  writeFileSync(tmp, text, "utf8");
  // Windows 上 rename 不能覆盖已存在文件，先删再改名
  rmSync(file, { force: true });
  renameSync(tmp, file);
}

/** 组名规范化：去首尾空白、折叠内部空白；空/超长/控制字符/保留名返回 null */
export function normalizeGroupName(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const name = value.trim().replace(/\s+/g, " ");
  if (!name || name.length > MAX_GROUP_NAME) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  if (name === UNGROUPED_LABEL) return null;
  return name;
}

export function validateGroupName(
  value: unknown,
): { ok: true; name: string } | { ok: false; error: string } {
  if (typeof value !== "string" || !value.trim()) return { ok: false, error: "组名不能为空" };
  if (value.includes(",")) return { ok: false, error: "组名不能包含英文逗号" };
  if (value.trim() === UNGROUPED_LABEL) return { ok: false, error: `「${UNGROUPED_LABEL}」是保留名` };
  const name = normalizeGroupName(value);
  if (!name) {
    return { ok: false, error: `组名需为 1~${MAX_GROUP_NAME} 个字符，且不能含控制字符` };
  }
  return { ok: true, name };
}

/** 配置里实际存在的组名（去重、按中文排序） */
export function groupNames(groups: GroupsFile): string[] {
  return [...new Set(Object.values(groups.assignments))].sort((a, b) => a.localeCompare(b, "zh"));
}

/** 大小写不敏感地找已存在的组名，避免出现 Legado / legado 两个组 */
export function findGroupName(groups: GroupsFile, name: string): string | null {
  const lower = name.toLowerCase();
  for (const g of groupNames(groups)) {
    if (g.toLowerCase() === lower) return g;
  }
  return null;
}

export function groupOf(groups: GroupsFile, key: string): string | null {
  return groups.assignments[key.toLowerCase()] ?? null;
}

/**
 * 把若干项目设到某组；group 为 null = 移出分组。
 * 返回实际改动的条数（没有变化时不写盘）。
 */
export function assignGroup(rootDir: string, keys: string[], group: string | null): number {
  const groups = loadGroups(rootDir);
  const normalized = group === null ? null : normalizeGroupName(group);
  if (group !== null && !normalized) throw new Error(`组名不合法：${group}`);
  // 复用已有组名，避免大小写差异产生两个组
  const canonical = normalized ? findGroupName(groups, normalized) ?? normalized : null;
  let changed = 0;
  for (const key of keys) {
    const k = key.trim().toLowerCase();
    if (!k) continue;
    const old = groups.assignments[k] ?? null;
    if (old === canonical) continue;
    if (canonical === null) delete groups.assignments[k];
    else groups.assignments[k] = canonical;
    changed++;
  }
  if (changed > 0) writeGroups(rootDir, groups);
  return changed;
}

/**
 * 项目改名后把归属从旧 key 迁到新 key（新 key 已有归属时保留新归属，只清旧 key）。
 * 返回是否改动。
 */
export function moveAssignment(rootDir: string, fromKey: string, toKey: string): boolean {
  const from = fromKey.trim().toLowerCase();
  const to = toKey.trim().toLowerCase();
  if (!from || !to || from === to) return false;
  const groups = loadGroups(rootDir);
  const group = groups.assignments[from];
  if (!group) return false;
  if (!groups.assignments[to]) groups.assignments[to] = group;
  delete groups.assignments[from];
  writeGroups(rootDir, groups);
  return true;
}

/** 重命名分组（与已有组同名时合并；仅大小写变化也生效）；返回影响的条目数 */
export function renameGroup(rootDir: string, from: string, to: string): number {
  const groups = loadGroups(rootDir);
  const oldName = findGroupName(groups, from);
  if (!oldName) throw new Error(`分组不存在：${from}`);
  const normalized = normalizeGroupName(to);
  if (!normalized) throw new Error(`组名不合法：${to}`);
  const existing = findGroupName(groups, normalized);
  // 目标组存在且不是自己 → 合并；否则用输入的新名字（含只改大小写）
  const finalName = existing && existing !== oldName ? existing : normalized;
  if (finalName === oldName) return 0;
  let changed = 0;
  for (const [k, v] of Object.entries(groups.assignments)) {
    if (v === oldName) {
      groups.assignments[k] = finalName;
      changed++;
    }
  }
  if (changed > 0) writeGroups(rootDir, groups);
  return changed;
}

/** 删除分组：成员退回未分组（不删除任何备份） */
export function removeGroup(rootDir: string, name: string): number {
  const groups = loadGroups(rootDir);
  const oldName = findGroupName(groups, name);
  if (!oldName) throw new Error(`分组不存在：${name}`);
  let changed = 0;
  for (const [k, v] of Object.entries(groups.assignments)) {
    if (v === oldName) {
      delete groups.assignments[k];
      changed++;
    }
  }
  if (changed > 0) writeGroups(rootDir, groups);
  return changed;
}
