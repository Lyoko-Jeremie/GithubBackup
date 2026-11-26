/**
 * 文件系统命名安全化。
 * Windows 禁止 < > : " / \ | ? * 及控制字符，且名称不能以空格或点结尾、
 * 不能是 CON/PRN/AUX/NUL/COM1-9/LPT1-9 等保留名。
 */

const ILLEGAL = /[\u0000-\u001f<>:"/\\|?*]/g;
const WIN_RESERVED = /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$/i;
/** 单段长度上限，避免 Windows 260 字符路径限制 */
const MAX_SEGMENT = 120;

/**
 * 把任意字符串转成一个安全的单级文件名/目录名。
 * 注意：不同输入可能映射到同一结果，调用方需自行处理冲突。
 */
export function sanitizeSegment(name: string): string {
  let s = name
    .replace(ILLEGAL, "_")
    .replace(/[\u0000-\u001f]/g, "_")
    .replace(/[. ]+$/g, "") // Windows 不允许结尾的点和空格
    .trim();

  if (!s) s = "_";
  if (WIN_RESERVED.test(s)) s = `_${s}`;
  if (s.length > MAX_SEGMENT) s = s.slice(0, MAX_SEGMENT).replace(/[. ]+$/g, "");
  if (!s) s = "_";
  return s;
}

/** 项目文件夹名：<作者>___<项目名> */
export function projectFolderName(owner: string, repo: string): string {
  return `${owner}___${repo}`;
}

/** 相对路径是否安全地留在根目录内（防 ../ 逃逸） */
export function isInside(root: string, candidate: string): boolean {
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  const c = candidate.replace(/\\/g, "/").toLowerCase();
  return c === r || c.startsWith(r + "/");
}

const WIN_ILLEGAL_SEG = /[<>:"|?*\u0000-\u001f]/;

/** 路径在 Windows 上能否落盘（用于跳过 git 里无法检出的文件） */
export function isWindowsSafePath(path: string): boolean {
  for (const seg of path.split("/")) {
    if (WIN_ILLEGAL_SEG.test(seg)) return false;
    if (WIN_RESERVED.test(seg)) return false;
    if (/[. ]$/.test(seg)) return false;
  }
  // 预留目录前缀长度，避免超过 MAX_PATH
  return path.length <= 240;
}
