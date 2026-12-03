// pi-cli-bedrock: ops-assistant —— 运维助手使用体验（安装到 ~/.pi/agent/extensions/ops-assistant/）：
//   1. footer 状态栏：账号（别名）· 运维区域 · 模型@Bedrock 源区域 · 护栏模式；账号信息经事件总线共享给 aws-ops-guard 的确认框，
//      每次 agent run 前刷新（30 秒内不重复查询），查询失败时广播 null，护栏随之清空旧账号
//   2. 运行时模型降级：pi 重试用尽后仍被限流 / 模型不可用时，按 PI_BEDROCK_FALLBACK_MODELS 切换模型并自动继续；
//      降级 15 分钟后，用户的下一条输入会先尝试切回主模型
//   3. 运维命令 /cost /alarms /investigate /security-check /report：内置提示词 + 按场景的 thinking 档位（跑完恢复）
//   4. 凭证过期提示：AWS 工具或 Bedrock 调用报凭证过期时提示重新登录，并告诉模型不要自行处理凭证
// 本扩展不放行、不执行任何 AWS 写操作；写操作仍由 aws-ops-guard 逐次确认。
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { homedir } from "node:os";
import { join } from "node:path";
import { OPS_COMMANDS, REPORT_DIR_NAME, reportPrefix, sanitizeArgs, type OpsCommand, type ThinkingLevel } from "./commands.ts";
import { detectExpiredCredentials, modelHint, reloginAdvice, shouldNotify } from "./credentials.ts";
import { classifyModelError, continuationPrompt, FAILURE_LABEL, modelChain, nextFallback } from "./fallback.ts";
import { lookupIdentity, type LookupResult } from "./identity.ts";
import { ensureReportDir } from "./reports.ts";
import { formatStatus, type StatusInput } from "./status.ts";

const PROVIDER = "amazon-bedrock";
const STATUS_KEY = "pi-bedrock";
// 与 aws-ops-guard 约定的事件总线频道
const IDENTITY_EVENT = "pi-bedrock:identity";
const IDENTITY_REQUEST_EVENT = "pi-bedrock:identity-request";
const GUARD_MODE_EVENT = "pi-bedrock:guard-mode";
const AWS_TOOL = /^(bash|powershell)$|(^|__)aws___/;
const FALLBACK_MESSAGE_TYPE = "pi-bedrock-fallback";
const IDENTITY_TTL_MS = 30_000;
const PRIMARY_RETRY_MS = 15 * 60_000;

interface ModelError {
  readonly provider: string;
  readonly model: string;
  readonly message: string;
}

interface AssistantLike {
  readonly role?: string;
  readonly stopReason?: string;
  readonly errorMessage?: string;
  readonly provider?: string;
  readonly model?: string;
}

interface TextLike {
  readonly type: string;
  readonly text?: string;
}

function lastModelError(messages: readonly unknown[]): ModelError | undefined {
  const last = [...messages].reverse().find((m) => (m as AssistantLike)?.role === "assistant") as AssistantLike | undefined;
  if (last?.stopReason !== "error") return undefined;
  return { provider: last.provider ?? "", model: last.model ?? "", message: last.errorMessage ?? "" };
}

function exitCode(structured: unknown): number {
  const code = (structured as { exit_code?: unknown } | null)?.exit_code;
  return typeof code === "number" ? code : 0;
}

function contentText(content: readonly TextLike[]): string {
  return content.filter((c) => c.type === "text" && typeof c.text === "string").map((c) => c.text).join("\n");
}

export default function opsAssistant(pi: ExtensionAPI): void {
  const cloudShell = process.env.AWS_EXECUTION_ENV === "CloudShell";
  // 包装器在改写 AWS_REGION（Bedrock 源区域）之前把运维区域保存在 PI_OPS_AWS_REGION
  const opsRegion = process.env.PI_OPS_AWS_REGION ?? process.env.PI_SHELL_AWS_REGION ?? process.env.AWS_REGION ?? "us-east-1";
  const chain = modelChain(process.env.PI_BEDROCK_MODEL, process.env.PI_BEDROCK_FALLBACK_MODELS);
  const primary = chain[0];

  let status: StatusInput = { opsRegion, bedrockRegion: process.env.AWS_REGION };
  let ui: ExtensionContext["ui"] | undefined;
  // 会话替换（/new /resume /reload）后旧运行时的 ctx 与 pi 失效：异步回调不得再使用
  let disposed = false;
  const abort = new AbortController();
  let identityCheckedAt: number | undefined;
  let identityInflight = false;
  // 查询进行中又收到强制刷新（如检测到凭证过期）：本次结束后再查一次，避免旧结果覆盖
  let identityRerun = false;
  let lastError: ModelError | undefined;
  let tried: ReadonlySet<string> = new Set();
  let fallbackSince: number | undefined;
  let switchingModel = false;
  // 命令临时设置的 thinking：original 为命令前的档位，target 为命令要求的档位，applied 为模型钳制后的实际档位
  let thinkingRestore: { readonly original: ThinkingLevel; readonly target: ThinkingLevel; readonly applied: ThinkingLevel } | undefined;
  let lastCredentialNotice: number | undefined;

  const render = (): void => {
    if (!disposed) ui?.setStatus(STATUS_KEY, formatStatus(status));
  };
  const update = (patch: Partial<StatusInput>): void => {
    status = { ...status, ...patch };
    render();
  };

  const applyIdentity = (result: LookupResult): void => {
    const previous = status.identity?.account;
    identityCheckedAt = Date.now();
    update(result.identity ? { identity: result.identity, identityError: undefined } : { identity: undefined, identityError: result.error });
    pi.events.emit(IDENTITY_EVENT, result.identity ? { ...result.identity, checkedAt: identityCheckedAt } : null);
    if (previous && result.identity && previous !== result.identity.account) {
      ui?.notify(`当前 AWS 账号已从 ${previous} 变为 ${result.identity.account}，后续操作将在新账号执行`, "warning");
    }
  };

  // 刷新账号信息：不阻塞调用方；TTL 内不重复查询（force 时忽略 TTL）
  const refreshIdentity = (force = false, maxAgeMs = IDENTITY_TTL_MS): void => {
    if (disposed) return;
    if (identityInflight) {
      if (force) identityRerun = true;
      return;
    }
    if (!force && identityCheckedAt !== undefined && Date.now() - identityCheckedAt < maxAgeMs) {
      // 护栏在等待：仍然广播当前结果，让它立即弹框
      if (status.identity) pi.events.emit(IDENTITY_EVENT, { ...status.identity, checkedAt: identityCheckedAt });
      return;
    }
    identityInflight = true;
    lookupIdentity(opsRegion, abort.signal)
      .then((result) => {
        if (!disposed) applyIdentity(result);
      })
      .catch(() => undefined)
      .finally(() => {
        identityInflight = false;
        if (identityRerun && !disposed) {
          identityRerun = false;
          refreshIdentity(true);
        }
      });
  };

  const notifyCredentials = (ctx: ExtensionContext): void => {
    refreshIdentity(true); // 用户重新登录后可能换了身份
    const now = Date.now();
    if (!ctx.hasUI || !shouldNotify(lastCredentialNotice, now)) return;
    lastCredentialNotice = now;
    ctx.ui.notify(`AWS 凭证已过期或无效：${reloginAdvice(cloudShell)}`, "warning");
  };

  // 命令结束后恢复原 thinking 档位（期间用户手动改过档位则不覆盖）
  const restoreThinking = (): void => {
    const pending = thinkingRestore;
    thinkingRestore = undefined;
    if (pending && pi.getThinkingLevel() === pending.applied) pi.setThinkingLevel(pending.original);
  };

  const setModelQuietly = async (ctx: ExtensionContext, id: string): Promise<boolean> => {
    const model = ctx.modelRegistry.find(PROVIDER, id);
    if (!model) return false;
    switchingModel = true;
    try {
      return await pi.setModel(model);
    } finally {
      switchingModel = false;
    }
  };

  const offGuardMode = pi.events.on(GUARD_MODE_EVENT, (data) => {
    if (typeof data === "string") update({ guardMode: data });
  });
  // 护栏弹出确认框前请求最新身份
  const offIdentityRequest = pi.events.on(IDENTITY_REQUEST_EVENT, (data) => {
    const maxAge = (data as { maxAgeMs?: unknown } | null)?.maxAgeMs;
    refreshIdentity(false, typeof maxAge === "number" && maxAge >= 1000 ? maxAge : IDENTITY_TTL_MS);
  });

  pi.on("session_start", async (_event, ctx) => {
    ui = ctx.hasUI ? ctx.ui : undefined;
    update({ model: ctx.model?.id });
    refreshIdentity(true);
  });

  pi.on("session_shutdown", async () => {
    try {
      restoreThinking();
    } catch {
      // 运行时已在销毁：档位恢复失败不影响退出
    }
    disposed = true;
    abort.abort();
    offGuardMode();
    offIdentityRequest();
    ui = undefined;
  });

  pi.on("before_agent_start", async () => {
    refreshIdentity();
    return undefined;
  });

  pi.on("model_select", async (event) => {
    update({ model: event.model?.id });
    if (!switchingModel) fallbackSince = undefined; // 用户手动切换模型：不再自动切回
  });

  // 用户的新输入开启新一轮任务：重置已尝试过的降级模型；降级一段时间后先尝试切回主模型
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return undefined;
    tried = new Set();
    if (fallbackSince !== undefined && primary && Date.now() - fallbackSince >= PRIMARY_RETRY_MS && ctx.model?.id !== primary) {
      fallbackSince = undefined;
      if (await setModelQuietly(ctx, primary) && ctx.hasUI) ctx.ui.notify(`已切回主模型 ${primary}（如仍被限流会再次自动降级）`, "info");
    }
    return undefined;
  });

  // pi 自动重试时每次尝试都会触发 agent_end：以最后一次为准
  pi.on("agent_end", async (event) => {
    lastError = lastModelError(event.messages);
  });

  pi.on("agent_settled", async (event, ctx) => {
    const error = lastError;
    lastError = undefined;
    if (event.aborted || !error) {
      restoreThinking();
      return;
    }
    const failure = classifyModelError(error.message);
    if (failure === "credentials") {
      notifyCredentials(ctx);
    } else if ((failure === "throttled" || failure === "unavailable") && error.provider === PROVIDER) {
      if (await switchToFallback(ctx, error, failure)) return;
    }
    restoreThinking();
  });

  async function switchToFallback(ctx: ExtensionContext, error: ModelError, failure: "throttled" | "unavailable"): Promise<boolean> {
    tried = new Set([...tried, error.model]);
    const next = nextFallback(chain, error.model, tried);
    if (!next || !(await setModelQuietly(ctx, next))) {
      if (ctx.hasUI) {
        ctx.ui.notify(`模型 ${error.model} ${FAILURE_LABEL[failure]}，备用模型（${chain.join("、") || "未配置"}）均不可用。请稍后重试，或在 Service Quotas 申请提额`, "error");
      }
      return false;
    }
    fallbackSince = Date.now();
    // setModel 会按新模型重置 thinking 档位：命令运行中则重新应用命令要求的档位
    if (thinkingRestore) {
      pi.setThinkingLevel(thinkingRestore.target);
      thinkingRestore = { ...thinkingRestore, applied: pi.getThinkingLevel() as ThinkingLevel };
    }
    if (ctx.hasUI) ctx.ui.notify(`模型 ${error.model} ${FAILURE_LABEL[failure]}，已自动切换到 ${next} 并继续（可用 /model 切回）`, "warning");
    pi.sendMessage({ customType: FALLBACK_MESSAGE_TYPE, content: continuationPrompt(error.model, next, failure), display: true }, { triggerTurn: true });
    return true;
  }

  pi.on("tool_result", async (event, ctx) => {
    if (!AWS_TOOL.test(event.toolName)) return undefined;
    // 失败的结果用宽松匹配；成功的结果只认 CLI 错误行格式（查询结果中的数据也可能出现这些字样）
    const failed = event.isError === true || exitCode(event.structuredContent) > 0;
    if (!detectExpiredCredentials(contentText(event.content as readonly TextLike[]), failed)) return undefined;
    notifyCredentials(ctx);
    return { content: [...event.content, { type: "text" as const, text: modelHint(cloudShell) }], structuredContent: event.structuredContent };
  });

  const runCommand = async (command: OpsCommand, rawArgs: unknown, ctx: ExtensionContext): Promise<void> => {
    if (!ctx.isIdle()) {
      ctx.ui.notify("当前任务仍在进行，请等它结束（或按 Esc 中断）后再使用该命令", "warning");
      return;
    }
    const args = sanitizeArgs(rawArgs);
    let prefix = "";
    if (command.name === "report") {
      const dir = join(homedir(), REPORT_DIR_NAME);
      const problem = ensureReportDir(dir);
      if (problem) {
        ctx.ui.notify(`报告目录不可用：${problem}`, "error");
        return;
      }
      prefix = reportPrefix(dir, args, new Date());
    }
    const text = command.prompt(args, { opsRegion, reportPrefix: prefix });
    if (!text) {
      ctx.ui.notify(`用法：/${command.name} ${command.argumentHint}`, "warning");
      return;
    }
    const current = pi.getThinkingLevel() as ThinkingLevel;
    if (current !== command.thinking) {
      pi.setThinkingLevel(command.thinking);
      thinkingRestore = { original: thinkingRestore?.original ?? current, target: command.thinking, applied: pi.getThinkingLevel() as ThinkingLevel };
    }
    tried = new Set();
    if (command.name === "report") {
      ctx.ui.notify(`报告将保存到 ${prefix}.md${cloudShell ? "（CloudShell：右上角 Actions → Download file 下载）" : ""}`, "info");
    }
    try {
      pi.sendUserMessage(text);
    } catch (error: unknown) {
      restoreThinking();
      ctx.ui.notify(`命令启动失败：${error instanceof Error ? error.message : String(error)}`, "error");
    }
  };

  for (const command of OPS_COMMANDS) {
    pi.registerCommand(command.name, {
      description: `${command.description}（thinking: ${command.thinking}）`,
      handler: async (args, ctx) => runCommand(command, args, ctx),
    });
  }
}
