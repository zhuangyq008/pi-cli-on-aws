// footer 状态栏：常驻显示当前操作的账号、运维区域、模型与护栏模式，避免在多账号环境中操作错账号。

export interface Identity {
  readonly account: string;
  readonly arn: string;
  readonly alias?: string;
}

export interface StatusInput {
  readonly identity?: Identity;
  readonly identityError?: string;
  readonly opsRegion: string;
  readonly model?: string;
  readonly bedrockRegion?: string;
  readonly guardMode?: string;
}

export function formatAccount(identity: Identity | undefined): string {
  if (!identity) return "未知";
  return identity.alias ? `${identity.account}（${identity.alias}）` : identity.account;
}

// global.anthropic.claude-sonnet-5 → claude-sonnet-5（去掉跨区域前缀与厂商前缀，保持简短）
export function shortModel(id: string | undefined): string {
  if (!id) return "未选择";
  const tail = id.includes("/") ? id.slice(id.lastIndexOf("/") + 1) : id;
  return tail.replace(/^(global|us|eu|apac|jp|au|ca|in|us-gov)\./, "").replace(/^[a-z0-9-]+\./, "");
}

// 角色会话名里常有邮箱 / 用户名，状态栏只显示角色或用户名
export function principalName(arn: string): string {
  const m = /:(?:assumed-role|user|role)\/([^/]+)/.exec(arn);
  return m ? m[1] : arn.endsWith(":root") ? "root" : "";
}

export function formatStatus(s: StatusInput): string {
  const account = s.identity
    ? `${formatAccount(s.identity)}${principalName(s.identity.arn) ? ` ${principalName(s.identity.arn)}` : ""}`
    : s.identityError ? `未知（${s.identityError}）` : "查询中…";
  const model = `${shortModel(s.model)}${s.bedrockRegion ? `@${s.bedrockRegion}` : ""}`;
  const guard = s.guardMode ? ` · 护栏 ${s.guardMode}` : "";
  return `账号 ${account} · 区域 ${s.opsRegion} · 模型 ${model}${guard}`;
}
