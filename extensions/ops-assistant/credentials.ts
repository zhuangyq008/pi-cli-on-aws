// 凭证过期检测：bash / AWS MCP 工具输出或 Bedrock 调用错误中出现凭证过期时，提示用户重新登录，
// 并告诉模型不要自行修改凭证配置。
// 注意：不匹配 "Unable to locate credentials"——aws-ops-guard 默认在不带凭证的环境中执行 bash，
// 该错误多数是护栏设计行为而非凭证过期，提示重新登录会误导用户。

const EXPIRED: readonly RegExp[] = [
  /ExpiredToken(Exception)?/i,
  /security token included in the request is expired/i,
  /Token has expired/i,
  /SSO session .*(has )?expired/i,
  /The SSO session associated with this profile/i,
  /Error when retrieving token from sso/i,
  /refresh failed/i,
  /InvalidClientTokenId/i,
  /UnrecognizedClientException/i,
  /aws login .*expired|login session .*expired/i,
];

// 工具成功退出时（如命令末尾加了 `; echo $?` 或 `| head`）只认 AWS CLI / SDK 特有的错误行格式，
// 避免把查询结果中的数据（如 CloudTrail 事件里的 "errorCode": "ExpiredTokenException"）误判为凭证过期
const CLI_ERROR_LINE: readonly RegExp[] = [
  /An error occurred \((ExpiredToken|ExpiredTokenException|InvalidClientTokenId|UnrecognizedClientException)\) when calling/,
  /Error when retrieving token from sso: Token has expired and refresh failed/,
  /The SSO session associated with this profile has expired or is otherwise invalid/,
];

export function detectExpiredCredentials(text: string, failed = true): boolean {
  return (failed ? EXPIRED : CLI_ERROR_LINE).some((re) => re.test(text));
}

export function reloginAdvice(cloudShell: boolean): string {
  return cloudShell
    ? "刷新 CloudShell 浏览器页面（必要时重新登录 AWS 控制台），然后重新启动 pi"
    : "在另一个终端运行 pi-bedrock-login 重新登录（无需退出 pi），然后让 pi 重试";
}

// 追加到工具结果中，供模型阅读
export function modelHint(cloudShell: boolean): string {
  return [
    "[pi-bedrock] 检测到 AWS 凭证已过期或无效。",
    "不要尝试自行配置、刷新或查找凭证（不要运行 aws configure / aws sso login，也不要读取 ~/.aws）。",
    `请停止后续 AWS 调用，告诉用户：${reloginAdvice(cloudShell)}。`,
  ].join("\n");
}

// 一段时间内只提示一次，避免连续失败的命令刷屏
export function shouldNotify(lastNotifiedAt: number | undefined, now: number, intervalMs = 60_000): boolean {
  return lastNotifiedAt === undefined || now - lastNotifiedAt >= intervalMs;
}
