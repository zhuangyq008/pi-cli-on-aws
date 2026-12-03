// 运行时模型降级：pi 自身的重试（retry.maxRetries）用尽后，按备用模型链切换模型并继续当前任务。
// 纯函数，便于单元测试；副作用在 index.ts。

export type ModelFailure = "throttled" | "unavailable" | "credentials" | "other";

// 限流 / 容量不足：换一个模型（独立配额）通常就能继续
const THROTTLED: readonly RegExp[] = [
  /ThrottlingException/i, /ServiceQuotaExceededException/i, /Too many (tokens|requests)/i, /rate.?limit/i,
  /(status(\s*code)?|HTTP)\D{0,3}429\b/i, /ServiceUnavailable(Exception)?/i, /ModelNotReadyException/i, /overloaded/i, /insufficient capacity/i,
];
// 模型在该区域不存在、未开通或无权调用（模型级的 AccessDenied，例如未提交 Anthropic 使用场景表单）
const UNAVAILABLE: readonly RegExp[] = [
  /model identifier is invalid/i, /ResourceNotFoundException/i, /not supported in this region/i,
  /don'?t have access to the model/i, /Model access is denied/i, /use case details/i,
];
// 凭证过期 / 无效：换模型无济于事，提示用户重新登录（见 credentials.ts）
const CREDENTIALS: readonly RegExp[] = [
  /ExpiredToken/i, /security token included in the request is (expired|invalid)/i, /Token has expired/i,
  /SSO session .*(expired|invalid)/i, /UnrecognizedClientException/i, /InvalidClientTokenId/i, /refresh failed/i,
];

export function classifyModelError(message: string | undefined): ModelFailure {
  const text = message ?? "";
  if (CREDENTIALS.some((re) => re.test(text))) return "credentials";
  if (THROTTLED.some((re) => re.test(text))) return "throttled";
  if (UNAVAILABLE.some((re) => re.test(text))) return "unavailable";
  return "other";
}

// 主模型 + 备用模型（逗号分隔），去重、去空，保持顺序
export function modelChain(primary: string | undefined, fallbacks: string | undefined): readonly string[] {
  const ids = [primary ?? "", ...(fallbacks ?? "").split(",")].map((s) => s.trim()).filter(Boolean);
  return [...new Set(ids)];
}

// 当前模型之后、尚未尝试过的第一个模型。当前模型不在链中（用户手动 /model 切换过）时从链首开始
export function nextFallback(chain: readonly string[], current: string | undefined, tried: ReadonlySet<string>): string | undefined {
  const start = current === undefined ? -1 : chain.indexOf(current);
  const ordered = start >= 0 ? [...chain.slice(start + 1), ...chain.slice(0, start)] : chain;
  return ordered.find((id) => id !== current && !tried.has(id));
}

export const FAILURE_LABEL: Readonly<Record<ModelFailure, string>> = {
  throttled: "被限流（配额或容量不足）",
  unavailable: "不可用（未开通或该区域不支持）",
  credentials: "凭证已过期或无效",
  other: "调用失败",
};

export function continuationPrompt(from: string, to: string, failure: ModelFailure): string {
  return [
    `[pi-bedrock] 上一次请求因模型 ${from} ${FAILURE_LABEL[failure]}而中断，已自动切换到 ${to}。`,
    "请从中断处继续完成用户的上一个请求。已经成功执行的操作（尤其是写操作）不要重复执行；如不确定是否已执行，先用只读命令确认。",
  ].join("\n");
}
