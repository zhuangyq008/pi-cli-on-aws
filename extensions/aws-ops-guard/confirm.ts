// 确认框辅助函数（纯函数）：目标账号行、身份切换提示、用户拒绝意见的清洗。
// 账号信息来自 ops-assistant 扩展经事件总线广播的身份（每次 agent run 前刷新）；收到 null 表示查询失败，需清空旧值。

export interface AccountInfo {
  readonly account: string;
  readonly alias?: string;
  /** 查询时间（毫秒时间戳） */
  readonly checkedAt?: number;
}

const FEEDBACK_MAX_CHARS = 1000;
// 命令 / 脚本中切换身份的常见写法：此时实际执行身份可能不是确认框中显示的默认身份
const IDENTITY_SWITCH = new RegExp([
  "--profile\\b", "--role-arn\\b", "assume-?role", "profile_name\\s*=", "role_arn\\s*=",
  "\\bAWS_(DEFAULT_)?PROFILE\\s*=", "\\bAWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN|ROLE_ARN|WEB_IDENTITY_TOKEN_FILE|CONFIG_FILE|SHARED_CREDENTIALS_FILE)\\s*=",
].join("|"), "i");
// 超过该时长的账号信息视为可能过期（确认框中醒目提示）
export const IDENTITY_STALE_MS = 60_000;

// undefined：事件数据非法（保留现状）；null：身份已失效（清空）
export function parseAccountInfo(data: unknown): AccountInfo | null | undefined {
  if (data === null) return null;
  const d = data as { account?: unknown; alias?: unknown; checkedAt?: unknown } | undefined;
  if (typeof d?.account !== "string" || !/^\d{12}$/.test(d.account)) return undefined;
  return {
    account: d.account,
    ...(typeof d.alias === "string" && /^[a-z0-9-]{1,63}$/.test(d.alias) ? { alias: d.alias } : {}),
    ...(typeof d.checkedAt === "number" && Number.isFinite(d.checkedAt) ? { checkedAt: d.checkedAt } : {}),
  };
}

function clock(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number): string => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function targetLines(info: AccountInfo | undefined, opsRegion: string, preview: string, now = Date.now()): string {
  const stale = info?.checkedAt !== undefined && now - info.checkedAt > IDENTITY_STALE_MS;
  const account = info
    ? `${info.account}${info.alias ? `（${info.alias}）` : ""}${info.checkedAt ? `，${clock(info.checkedAt)} 查询` : ""}`
    : "未确认（请核对当前登录身份）";
  const region = opsRegion.replace(/[^\w-]/g, "").slice(0, 32) || "未设置";
  const lines = [`账号：${account}${stale ? "（可能已过期，请核对当前登录身份）" : ""}    默认运维区域：${region}（命令中的 --region 优先）`];
  if (IDENTITY_SWITCH.test(preview)) lines.push("⚠️ 命令中包含身份切换（--profile / assume-role / 内联凭证等），实际执行身份可能不是上面的账号");
  return lines.join("\n");
}

// 用户意见：去掉控制字符（保留换行）、限制长度
export function sanitizeFeedback(text: string | undefined): string {
  return (text ?? "").replace(/[\u0000-\u0009\u000b-\u001f\u007f]+/g, " ").trim().slice(0, FEEDBACK_MAX_CHARS);
}
