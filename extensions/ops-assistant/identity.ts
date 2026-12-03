// 查询当前 AWS 身份（sts:GetCallerIdentity）与账号别名（iam:ListAccountAliases，可选）。
// 不调用 PATH 中的 aws CLI：它可能位于当前用户可写的位置（如 Homebrew），被 agent 替换后会在 pi 进程中拿到凭证。
// 改为从 pi 自身安装目录加载 AWS SDK 的凭证链与 SigV4 签名器（与 pi 调用 Bedrock 时的凭证一致），
// 并且只接受位于 pi 包目录内的模块（与 lib/bedrock-models.mjs 相同的约束）。
import { createHash, createHmac, type Hash, type Hmac } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { Identity } from "./status.ts";

const REQUEST_TIMEOUT_MS = 6_000;

interface SignRequest {
  method: string;
  protocol: string;
  hostname: string;
  path: string;
  headers: Record<string, string>;
  body: string;
}
interface Signer {
  sign(request: SignRequest): Promise<{ headers: Record<string, string> }>;
}
interface Sdk {
  readonly defaultProvider: () => unknown;
  readonly SignatureV4: new (options: { service: string; region: string; credentials: unknown; sha256: unknown }) => Signer;
}

class Sha256 {
  private readonly hash: Hash | Hmac;
  constructor(secret?: string | Uint8Array) { this.hash = secret ? createHmac("sha256", secret) : createHash("sha256"); }
  update(data: string | Uint8Array): void { this.hash.update(typeof data === "string" ? Buffer.from(data, "utf8") : data); }
  async digest(): Promise<Uint8Array> { return new Uint8Array(this.hash.digest()); }
}

// ---- 纯函数（单元测试覆盖）---------------------------------------------------

export function parseCallerIdentity(xml: string): { account: string; arn: string } | undefined {
  const account = /<Account>(\d{12})<\/Account>/.exec(xml)?.[1];
  const arn = /<Arn>(arn:[^<]{1,2048})<\/Arn>/.exec(xml)?.[1];
  return account && arn ? { account, arn } : undefined;
}

export function parseAccountAlias(xml: string): string | undefined {
  const alias = /<AccountAliases>\s*<member>([a-z0-9-]{1,63})<\/member>/.exec(xml)?.[1];
  return alias;
}

export interface Endpoint {
  readonly hostname: string;
  readonly region: string;
}

export function stsEndpoint(region: string): Endpoint {
  return { hostname: region.startsWith("cn-") ? `sts.${region}.amazonaws.com.cn` : `sts.${region}.amazonaws.com`, region };
}

// IAM 是全局服务：商业区签名区域为 us-east-1；中国区为 cn-north-1；GovCloud 不查询别名
export function iamEndpoint(region: string): Endpoint | undefined {
  if (region.startsWith("cn-")) return { hostname: "iam.cn-north-1.amazonaws.com.cn", region: "cn-north-1" };
  if (region.startsWith("us-gov-")) return undefined;
  return { hostname: "iam.amazonaws.com", region: "us-east-1" };
}

// pi 的 npm 包根目录（…/node_modules/@earendil-works/pi-coding-agent）
export function piPackageRoot(entry: string | undefined): string | undefined {
  if (!entry) return undefined;
  const m = /^(.*?\/node_modules\/@earendil-works\/pi-coding-agent)(\/|$)/.exec(entry.replace(/\\/g, "/"));
  return m ? m[1] : undefined;
}

// ---- 副作用 ----------------------------------------------------------------

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

export function loadSdk(entry: string | undefined): Sdk | undefined {
  const root = piPackageRoot(entry ? realpathOr(entry) : undefined);
  if (!root) return undefined;
  const inside = (p: string): boolean => realpathOr(p).replace(/\\/g, "/").startsWith(`${root}/`);
  const bases = [join(root, "package.json")];
  const piAi = join(root, "node_modules", "@earendil-works", "pi-ai", "package.json");
  if (existsSync(piAi)) bases.push(piAi);
  for (const base of bases) {
    try {
      const req = createRequire(base);
      const extra: string[] = [];
      try { extra.push(req.resolve("@aws-sdk/client-bedrock-runtime")); } catch { /* 用包目录解析 */ }
      for (const from of [base, ...extra]) {
        const r = createRequire(from);
        const paths = ["@aws-sdk/credential-provider-node", "@smithy/signature-v4"].map((m) => r.resolve(m));
        if (!paths.every(inside)) continue;
        const { defaultProvider } = r(paths[0]) as { defaultProvider?: unknown };
        const { SignatureV4 } = r(paths[1]) as { SignatureV4?: unknown };
        if (typeof defaultProvider === "function" && typeof SignatureV4 === "function") {
          return { defaultProvider: defaultProvider as Sdk["defaultProvider"], SignatureV4: SignatureV4 as Sdk["SignatureV4"] };
        }
      }
    } catch {
      // 尝试下一个位置
    }
  }
  return undefined;
}

async function queryApi(sdk: Sdk, credentials: unknown, service: string, endpoint: Endpoint, body: string, signal?: AbortSignal): Promise<string> {
  const signer = new sdk.SignatureV4({ service, region: endpoint.region, credentials, sha256: Sha256 });
  const headers = { host: endpoint.hostname, "content-type": "application/x-www-form-urlencoded; charset=utf-8" };
  const signed = await signer.sign({ method: "POST", protocol: "https:", hostname: endpoint.hostname, path: "/", headers, body });
  const sendHeaders = Object.fromEntries(Object.entries(signed.headers).filter(([k]) => k.toLowerCase() !== "host"));
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const res = await fetch(`https://${endpoint.hostname}/`, {
    method: "POST", headers: sendHeaders, body, redirect: "error",
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  const text = await res.text();
  if (!res.ok) {
    const code = /<Code>([^<]{1,100})<\/Code>/.exec(text)?.[1] ?? `HTTP ${res.status}`;
    throw new Error(code);
  }
  return text;
}

export interface LookupResult {
  readonly identity?: Identity;
  readonly error?: string;
}

// 代理 / 自定义 CA / 自定义 endpoint：Node fetch 与 aws CLI 行为不同，跳过查询（状态栏显示"未知"）
function unsupportedEnv(env: NodeJS.ProcessEnv): string | undefined {
  const keys = ["HTTPS_PROXY", "https_proxy", "AWS_CA_BUNDLE", "AWS_ENDPOINT_URL", "AWS_ENDPOINT_URL_STS", "AWS_USE_FIPS_ENDPOINT"];
  const hit = keys.find((k) => Boolean(env[k]));
  return hit ? `设置了 ${hit}，跳过查询` : undefined;
}

// 区域会拼进 endpoint 主机名：先校验格式，避免签名请求（含会话令牌）被发往非 AWS 主机
export const isRegion = (region: string): boolean => /^[a-z]{2}(-gov)?-[a-z]+-[0-9]$/.test(region);

export async function lookupIdentity(region: string, signal?: AbortSignal): Promise<LookupResult> {
  if (!isRegion(region)) return { error: `非法区域 ${region.slice(0, 30)}` };
  const skip = unsupportedEnv(process.env);
  if (skip) return { error: skip };
  const sdk = loadSdk(process.env.PI_BEDROCK_PI_BIN ?? process.argv[1]);
  if (!sdk) return { error: "未找到 pi 自带的 AWS SDK" };
  try {
    const credentials = sdk.defaultProvider();
    const caller = parseCallerIdentity(await queryApi(sdk, credentials, "sts", stsEndpoint(region),
      "Action=GetCallerIdentity&Version=2011-06-15", signal));
    if (!caller) return { error: "无法解析 GetCallerIdentity 响应" };
    const iam = iamEndpoint(region);
    let alias: string | undefined;
    if (iam) {
      try {
        alias = parseAccountAlias(await queryApi(sdk, credentials, "iam", iam, "Action=ListAccountAliases&Version=2010-05-08", signal));
      } catch {
        // 没有 iam:ListAccountAliases 权限很常见：只显示账号 ID
      }
    }
    return { identity: { ...caller, ...(alias ? { alias } : {}) } };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: message.length > 60 ? `${message.slice(0, 60)}…` : message };
  }
}
