// 内置运维命令：降低客户上手门槛，并按场景设置 thinking 档位（命令跑完后恢复原档位）。
// 纯数据 + 纯函数；注册与执行在 index.ts。

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export interface OpsCommand {
  readonly name: string;
  readonly description: string;
  readonly argumentHint: string;
  /** 本命令使用的 thinking 档位：例行查询用 low 更快，排障用 high 更深入 */
  readonly thinking: ThinkingLevel;
  /** 必填参数为空时返回 undefined（由调用方提示用法） */
  readonly prompt: (args: string, env: PromptEnv) => string | undefined;
}

export interface PromptEnv {
  readonly opsRegion: string;
  /** /report 的输出文件前缀（绝对路径，不含扩展名） */
  readonly reportPrefix: string;
}

const READ_ONLY_NOTE = "全程只做只读查询；如果分析后认为需要变更，只给出建议和具体命令，等我确认后再执行。";

export const REPORT_DIR_NAME = "pi-reports";
const MAX_ARGS = 500;

export const OPS_COMMANDS: readonly OpsCommand[] = [
  {
    name: "cost",
    description: "成本分析：本月至今按服务的费用、与上月同期对比、增长最快的项目与优化建议",
    argumentHint: "[时间范围或关注点，如 上月 / EC2 / 按标签 Project]",
    thinking: "low",
    prompt: (args) => [
      "请做一次 AWS 成本分析（Cost Explorer，金额保留两位小数，单位 USD）：",
      `- 范围 / 关注点：${args || "本月至今，按服务分组"}`,
      "- 与上月同期对比，列出费用最高的 10 项与增长最快的 5 项（金额与增幅）",
      "- 指出异常或可疑的费用（如突增、闲置资源、数据传输），给出可落地的优化建议与预计节省",
      READ_ONLY_NOTE,
    ].join("\n"),
  },
  {
    name: "alarms",
    description: "告警巡检：列出 ALARM / INSUFFICIENT_DATA 状态的 CloudWatch 告警并分析相关指标",
    argumentHint: "[区域，默认当前运维区域]",
    thinking: "low",
    prompt: (args, env) => [
      `请巡检区域 ${args || env.opsRegion} 的 CloudWatch 告警：`,
      "- 列出处于 ALARM 与 INSUFFICIENT_DATA 状态的告警（名称、指标、阈值、进入该状态的时间）",
      "- 对 ALARM 状态的告警，查看最近 24 小时相关指标的趋势，判断是持续问题还是偶发抖动",
      "- 按严重程度排序，给出处理建议；发现明显缺失的关键告警（如无告警的生产 RDS / ALB）也一并指出",
      READ_ONLY_NOTE,
    ].join("\n"),
  },
  {
    name: "investigate",
    description: "故障排查：围绕指定资源或现象，结合指标、日志、事件与配置变更定位根因",
    argumentHint: "<资源 ID / 名称或现象描述>",
    thinking: "high",
    prompt: (args) => (args ? [
      `请排查以下问题：${args}`,
      "- 先确认资源及其所在区域、当前状态；再查看最近 1 小时（必要时扩大到 24 小时）的相关指标、日志与错误",
      "- 结合 CloudTrail 中近期的配置变更、相关依赖（网络、权限、下游服务）的状态做关联分析",
      "- 给出根因结论（附证据：具体指标值、日志行、事件时间）、影响范围，以及修复与预防建议",
      READ_ONLY_NOTE,
    ].join("\n") : undefined),
  },
  {
    name: "security-check",
    description: "安全巡检：IAM、S3 公开访问、安全组、加密、日志审计等常见风险",
    argumentHint: "[范围，如 IAM / S3 / 安全组，默认全部]",
    thinking: "medium",
    prompt: (args, env) => [
      `请对本账号做一次安全巡检（区域 ${env.opsRegion}，全局服务除外），范围：${args || "全部常见风险项"}。重点：`,
      "- IAM：root 账号 MFA 与访问密钥、长期未轮换 / 未使用的访问密钥、带 * 权限的策略",
      "- S3：账号级与存储桶级的公开访问阻止设置、存储桶策略中的公开授权",
      "- 网络：对 0.0.0.0/0 开放 22 / 3389 / 数据库端口的安全组",
      "- 加密与审计：EBS 默认加密、RDS 加密、CloudTrail 是否启用多区域跟踪",
      "按 高 / 中 / 低 列出发现的问题（资源 ID 与证据），每项给出修复建议。",
      READ_ONLY_NOTE,
    ].join("\n"),
  },
  {
    name: "report",
    description: "把本次会话的分析结论导出为 Markdown 报告（表格另存 CSV），保存到 ~/pi-reports/",
    argumentHint: "[报告主题，默认本次会话内容]",
    thinking: "low",
    prompt: (args, env) => [
      `请把本次会话中的分析结论整理成一份中文报告${args ? `，主题：${args}` : ""}，用 write 工具保存：`,
      `- Markdown 报告：${env.reportPrefix}.md`,
      "  结构：标题与生成时间、账号与区域、结论摘要（3–5 条）、详细分析（含数据表格）、建议与后续行动",
      `- 报告中的每张数据表另存为 CSV（UTF-8，首行为表头）：${env.reportPrefix}-1.csv、${env.reportPrefix}-2.csv …`,
      "优先使用会话中已经查询到的数据，缺少关键数据时才做只读查询补充；不要写入访问密钥、令牌等敏感信息。",
      "保存后列出生成的文件路径。",
    ].join("\n"),
  },
];

// 参数：去掉控制字符、折叠空白、限制长度（参数会原样进入提示词）
export function sanitizeArgs(raw: unknown): string {
  return String(raw ?? "").replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, MAX_ARGS);
}

// 报告文件前缀：<dir>/<YYYYMMDD-HHMMSS>-<主题>，主题只保留字母数字、中文与连字符
export function reportPrefix(dir: string, topic: string, now: Date): string {
  const pad = (n: number): string => String(n).padStart(2, "0");
  const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const slug = topic.replace(/[^\p{L}\p{N}-]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "report";
  return `${dir.replace(/[\\/]+$/, "")}/${stamp}-${slug}`;
}
