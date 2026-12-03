// /report 输出目录：~/pi-reports（报告可能包含账号 ID、成本与安全发现，目录只允许当前用户访问）
import { chmodSync, lstatSync, mkdirSync } from "node:fs";

// 返回错误描述；undefined 表示目录可用
export function ensureReportDir(dir: string): string | undefined {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    // 符号链接可能指向受保护位置或他人目录：拒绝而不是跟随
    if (!st.isDirectory()) return `${dir} 不是普通目录（可能是符号链接），请删除后重试`;
    if (typeof process.getuid === "function" && st.uid !== process.getuid()) return `${dir} 不属于当前用户`;
    // 已存在的目录可能是 0755 等宽松权限：收紧为 0700（Windows 上 mode 无意义，跳过）
    if (process.platform !== "win32" && (st.mode & 0o077) !== 0) chmodSync(dir, 0o700);
    return undefined;
  } catch (error: unknown) {
    return error instanceof Error ? error.message : String(error);
  }
}
