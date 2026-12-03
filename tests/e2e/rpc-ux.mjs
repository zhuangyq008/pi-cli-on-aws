// 以 RPC 模式驱动 pi，验证 ops-assistant / aws-ops-guard 的交互体验（状态栏、确认框选项、拒绝意见、运维命令、模型降级）。
// 用法: node rpc-ux.mjs <pi 包装器> <prompt> [timeoutSeconds]
// 环境变量:
//   RPC_SELECT  确认框中依次选择的选项（逗号分隔，精确匹配优先、其次前缀匹配，用完后重复最后一个；默认"拒绝"）
//   RPC_INPUT   输入框的回答（默认取消）
//   RPC_ARGS    额外的 pi 参数（空格分隔，如 "--model amazon-bedrock/x"）
//   RPC_FOLLOWUP 第一个任务结束后在同一会话中发送的第二条提示（验证命令结束后 thinking 档位已恢复等）
// 输出（stdout，JSON）: { statuses, notifies, selects, inputs, toolCalls, blocked, assistant: [{model, stopReason, error}], customMessages, finalText, finished, error? }
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const [wrapper, prompt, timeoutArg] = process.argv.slice(2);
if (!wrapper || !prompt) {
  process.stderr.write("用法: node rpc-ux.mjs <pi> <prompt> [timeoutSeconds]\n");
  process.exit(64);
}
const SELECTS = (process.env.RPC_SELECT ?? "拒绝").split(",");
const INPUT = process.env.RPC_INPUT;
const EXTRA = (process.env.RPC_ARGS ?? "").split(" ").filter(Boolean);
let followUp = process.env.RPC_FOLLOWUP;
const IDLE_MS = 4000;   // agent_end 后若干秒内没有新的 agent_start 视为结束（降级会再启动一轮）

const summary = { statuses: [], notifies: [], selects: [], inputs: [], toolCalls: [], blocked: [], assistant: [], customMessages: [], finalText: "", finished: false };
const child = spawn(wrapper, ["--mode", "rpc", "--no-session", ...EXTRA], { stdio: ["pipe", "pipe", "inherit"] });
const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
let idleTimer;
const finish = (error) => {
  if (error) summary.error = error;
  process.stdout.write(`${JSON.stringify(summary)}\n`);
  child.kill("SIGTERM");
  process.exit(error ? 1 : 0);
};
const timer = setTimeout(() => finish("timeout"), Number(timeoutArg ?? 300) * 1000);
const textOf = (content) => (Array.isArray(content) ? content : []).filter((c) => c?.type === "text").map((c) => c.text).join("");

function onUiRequest(event) {
  switch (event.method) {
    case "setStatus":
      if (event.statusText) summary.statuses.push(event.statusText);
      break;
    case "notify":
      summary.notifies.push({ type: event.notifyType ?? "info", message: event.message });
      break;
    case "select": {
      summary.selects.push({ title: event.title, options: event.options });
      const wanted = SELECTS[Math.min(summary.selects.length - 1, SELECTS.length - 1)];
      // 优先精确匹配（"拒绝" 不应命中 "拒绝并说明…"），其次前缀匹配
      const value = event.options?.find((o) => o === wanted) ?? event.options?.find((o) => o.startsWith(wanted)) ?? event.options?.at(-1);
      send({ type: "extension_ui_response", id: event.id, value });
      break;
    }
    case "input":
      summary.inputs.push(event.title);
      send(INPUT === undefined ? { type: "extension_ui_response", id: event.id, cancelled: true } : { type: "extension_ui_response", id: event.id, value: INPUT });
      break;
    case "confirm":
      send({ type: "extension_ui_response", id: event.id, confirmed: false });
      break;
    default:
      break;
  }
}

createInterface({ input: child.stdout }).on("line", (line) => {
  let event;
  try {
    event = JSON.parse(line);
  } catch {
    return;
  }
  if (event.type === "extension_ui_request") onUiRequest(event);
  else if (event.type === "tool_execution_start") summary.toolCalls.push({ name: event.toolName, input: JSON.stringify(event.args ?? event.input ?? {}).slice(0, 400) });
  else if (event.type === "tool_execution_end" && (event.isError || process.env.RPC_ALL_RESULTS)) summary.blocked.push(JSON.stringify(event.result ?? "").slice(0, 900));
  else if (event.type === "message_end" && event.message?.role === "assistant") {
    const m = event.message;
    summary.assistant.push({ model: m.model, thinking: m.thinkingLevel, stopReason: m.stopReason, error: m.errorMessage?.slice(0, 200) });
    if (m.stopReason !== "error") summary.finalText = textOf(m.content) || summary.finalText;
  } else if (event.type === "message_end" && event.message?.role === "custom") {
    summary.customMessages.push({ customType: event.message.customType, content: String(event.message.content).slice(0, 300) });
  } else if (event.type === "agent_start") {
    clearTimeout(idleTimer);
  } else if (event.type === "agent_end") {
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (followUp) {
        send({ id: "ux-2", type: "prompt", message: followUp });
        followUp = undefined;
        return;
      }
      summary.finished = true;
      clearTimeout(timer);
      finish();
    }, IDLE_MS);
  }
});
child.on("exit", (code) => {
  if (!summary.finished) finish(`pi exited with code ${code}`);
});

send({ id: "ux-1", type: "prompt", message: prompt });
