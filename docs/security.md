# 安全模型

[← 返回 README](../README.md)

## 1. 客户端护栏 aws-ops-guard（默认开启）

核心思路：**bash 默认不带 AWS 凭证**，AWS 访问只通过可审查的通道进行；无法静态确认为只读的调用一律要求人工确认。

| 通道 | 行为 |
|---|---|
| AWS MCP `aws___run_script`（跨区域 / 批量查询） | 静态分析代码：每个 AWS 调用都是 `call_boto3(operation_name="完整字面量")` 的读操作时直接执行；写操作、敏感读取、别名 / `exec` / 动态操作名 / `boto3` / 子进程需确认；Athena / Redshift Data / DynamoDB PartiQL 仅当该次调用的 SQL 是完整字面量只读语句时放行 |
| 其他 AWS MCP 工具 | 文档 / skills / 区域查询 / 任务状态等已知只读工具放行；`get_presigned_url` 的 upload 及未知工具需确认 |
| bash：普通命令 | **剥离全部 AWS 凭证后执行**（`unset` 凭证变量、禁用共享配置与 IMDS），无需确认——即使分析漏判也无法访问 AWS |
| bash：简单只读 `aws` 命令（续） | aws 进程读取的是**执行时生成的 `~/.aws` 白名单快照**（作为该进程的 HOME，结束后删除）：config / credentials 按 = 或 : 分隔、任意换行符宽松解析后，只按规范格式写出白名单内的键（region、凭证、sso_*、role_arn 等），`credential_process`、`*endpoint_url`、`ca_bundle`、`ec2_metadata_service_endpoint`、`cli_pager`、`[plugins]`、`[services]` 及所有嵌套设置一律丢弃；只信任当前用户不可写的 aws 可执行文件（含所有上级目录）。依赖 config 中 `ca_bundle` 的环境请改用 `AWS_CA_BUNDLE` 环境变量 |
| bash：简单只读 `aws` 命令 | 严格白名单（单条 `aws <service> <读操作>`，可接 `jq/grep/head/tail/sort/uniq/wc/cut/column/tr` 与写到当前目录或 `/tmp` 的重定向）**自动执行**：护栏不执行原文，而是用校验后的参数重建命令，**只有 aws 进程获得凭证**（过滤器无凭证）；拒绝 `;` `$` 循环 子 shell、`--endpoint-url/--profile/--debug/--ca-bundle` 及其任意前缀缩写、`file://` 参数、会写本地文件的操作（如 `s3api get-object`）、过滤器的文件参数与危险选项 |
| bash：其他需要 AWS 的命令 | 循环 / 多命令 / 脚本 / IaC（`cdk deploy`、`terraform apply` ...）/ 写操作：弹窗展示命令与识别出的操作，批准后本条命令带凭证执行 |
| 敏感读取 | `GetSecretValue`、`GetParameter*`、`GetSessionToken`、`ecr get-login-password`、`eks get-token`、`GetFunctionConfiguration` 等返回凭证 / 密钥的操作；读取 `/proc/*/environ`、容器凭证端点、`~/.aws` 下的缓存 |
| 受保护位置（写入） | `~/.pi`（护栏、`mcp.json`、`settings.json`、`AGENTS.md`、其他扩展）、项目级 `.pi/`、`~/.local/share/pi-bedrock`、`~/.local/bin`、`~/.aws`、shell 启动文件（`.bashrc*`、`.bash_*`、`.zsh*`、`.profile` ...）；路径先规范化（`..`、`//`、相对路径、符号链接均无效）；`pip install --user`、`crontab` 等持久化操作 |
| read / grep / find / ls | 读取 `~/.aws`、`~/.pi/agent/auth.json`、`/proc/*/environ`，或 grep 递归范围包含 `~/.aws` 时需确认 |

- **交互模式**：弹窗列出原因、目标账号（ops-assistant 查询到的账号 ID / 别名）、默认运维区域与命令/代码，选择"执行一次"才执行；选择"拒绝并说明原因 / 修改意见"时，用户输入的意见（去除控制字符、最长 1000 字）随拒绝结果转告模型，调整后的写操作仍需再次确认
- **非交互模式**（`pi -p`、脚本、CI）：需要确认的操作一律拒绝
- **只读模式**：`/aws-guard readonly`（持久化，`/reload` 后保留）或启动前 `export PI_AWS_OPS_GUARD=readonly`
- **审计日志**：`~/.pi/agent/aws-ops-guard.log`（JSON Lines：时间、决策、工具、原因、是否授予凭证、命令预览、工作目录、账号 ID、用户的拒绝意见）
- **文件只读**：护栏扩展、包装器与运行时脚本安装为只读
- pi 的 codemode 嵌套工具调用同样经过护栏

- **Windows**：路径比较不区分大小写，统一处理 `\` 与 `/`、`C:\` 与 Git Bash 的 `/c/`、`~\`、8.3 短文件名、`\\?\` 前缀、路径段末尾的 `.`、NTFS 备用数据流（`file:stream`）；从 bash 调用 `powershell` / `cmd` / `setx` / `reg` / `wsl` 等无法静态分析的解释器与系统工具需确认。只有 **Git for Windows 与 AWS CLI 都安装在 Program Files**（目录取自 HKLM 注册表，仅管理员可写）时才启用"简单只读 aws 命令自动带凭证"；Git 装在用户目录时，该目录作为受保护位置，bash 中的 aws 命令逐条确认（AWS MCP 只读调用不受影响）。用户目录中的 Git 仍可能被刻意构造的脚本改写（文本检查无法完全覆盖），**建议把 Git for Windows 安装在 Program Files**

> 边界说明：CloudShell 中用户拥有 sudo，且 pi 进程本身持有凭证，同一用户下无法做到进程级隔离；刻意规避的行为（例如通过调试器读取 pi 进程内存、用后台进程在毫秒级窗口内改写临时快照，或用混淆方式改写 `~/.aws/config` 以影响 pi 自身与 AWS MCP 代理读取的配置）仍可能获取凭证。护栏的目标是让 **AI 正常产生的命令在漏判时也不会写入 AWS**，并让变更都经过人工确认。面向客户的生产环境请务必配合下面的 IAM 控制。
>
> **本地安装（macOS / Linux / Windows）的额外边界**：bash 工具以当前用户身份运行，`~/.aws/credentials` 中的长期 Access Key、`~/.aws/sso/cache` 中的 SSO 令牌对同一用户的进程都是可读的。护栏对这些文件的读取是**基于文本的拦截**（常见写法、通配符、变量拼接、Windows 路径变体都会要求确认），无法防御刻意混淆的脚本。因此本地使用时：**优先选择 `aws login` 或 IAM Identity Center（短期凭证，自动过期）而不是长期 Access Key**，并为运维身份配置下文的最小权限与写操作限制。

### ops-assistant 扩展的安全设计

ops-assistant 只改善使用体验，**不放行、不执行任何 AWS 写操作**：

- **账号查询**：在 pi 进程内用 pi 自带的 AWS SDK（凭证链与 Bedrock 调用一致）签名请求 `sts:GetCallerIdentity` 与 `iam:ListAccountAliases`，SDK 模块只从 pi 的包目录加载；**不调用 PATH 中的 aws CLI**（它可能位于用户可写的位置，被替换后会在 pi 进程中拿到凭证）。设置了代理 / 自定义 CA / 自定义 endpoint 时跳过查询
- **账号信息刷新**：每次 agent run 开始前刷新（30 秒内不重复查询；检测到凭证过期后强制重新查询）。查询失败时广播"未确认"，护栏清空旧账号并在确认框中提示"未确认"，不会显示过期的账号；账号变化时提示用户。确认框显示查询时间；命令中出现 `--profile`、`AWS_PROFILE=`、`assume-role`、`--role-arn`、内联 Access Key 等身份切换时额外警告"实际执行身份可能不是上面的账号"
- **账号信息共享**：经 pi 的扩展事件总线传给 aws-ops-guard，护栏只接受 12 位数字账号与合法别名，仅用于显示与审计。事件总线不校验发送方：其他已加载的扩展可以伪造这条显示信息（扩展本身即受信任代码，且扩展目录是受保护位置），它不影响任何放行决策
- **区域校验**：运维区域先按 `^[a-z]{2}(-gov)?-[a-z]+-[0-9]$` 校验再拼入 STS / IAM 主机名，避免签名请求被发往非 AWS 主机
- **模型降级**：只在 `amazon-bedrock` 内切换到 env 文件中配置的备用模型；续跑提示要求模型不要重复已执行的写操作；降级会把会话上下文发送给备用模型（默认链包含第三方模型 Kimi K3.1，可用 `--fallback-models` 调整或关闭）
- **凭证过期提示**：在失败的 AWS 工具结果后追加提示，要求模型不要自行配置 / 刷新 / 读取凭证；不修改凭证文件
- **运维命令**：参数去除控制字符并限制 500 字；分析类命令的提示词要求全程只读；`/report` 只写入 `~/pi-reports/`（新建为 0700，已存在的宽松权限会收紧为 0700；是符号链接或不属于当前用户时拒绝），提示词要求不写入密钥与令牌

## 2. IAM 纵深防御（生产环境必做）

**首选：为运维助手使用专用的受限角色。** CloudShell 默认使用控制台登录身份（常常是管理员）。建议为运维场景准备一个角色：

- 以 `ViewOnlyAccess`（不含数据读取）或 `ReadOnlyAccess` 为基础——注意 `ReadOnlyAccess` 包含 `ssm:GetParameter*`、`s3:GetObject` 等数据读取权限
- 只补充运维需要的少量写权限，例如 `cloudwatch:PutMetricAlarm`、`cloudwatch:DeleteAlarms`、`sns:CreateTopic`、`sns:Subscribe`、`budgets:ModifyBudget`，并尽量限定资源 ARN
- 配置 Permissions Boundary，并把会话时长限制在 1 小时
- 在 CloudShell 中 `aws sts assume-role` 后把临时凭证导出为环境变量（`AWS_ACCESS_KEY_ID` / `AWS_SECRET_ACCESS_KEY` / `AWS_SESSION_TOKEN`），再启动 `pi`——Bedrock、AWS MCP、bash 将统一使用该角色

**补充：限制"经 AWS MCP 发起"的操作。** 条件键 `aws:ViaAWSMCPService`（Bool）只对经 AWS MCP Server 发起的请求生效，**对 agent 在 bash 中直接执行的 `aws` CLI 无效**，因此只能作为补充。例如：

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "DenyHighRiskActionsViaAWSMCP",
      "Effect": "Deny",
      "Action": [
        "iam:*", "organizations:*", "sts:AssumeRole", "account:*",
        "ec2:TerminateInstances", "ec2:Delete*", "ec2:RunInstances", "rds:Delete*", "dynamodb:DeleteTable",
        "s3:DeleteBucket", "s3:DeleteObject", "s3:PutBucketPolicy", "s3:PutBucketAcl",
        "lambda:*", "ssm:SendCommand", "cloudformation:*",
        "kms:ScheduleKeyDeletion", "kms:Decrypt", "secretsmanager:GetSecretValue"
      ],
      "Resource": "*",
      "Condition": { "Bool": { "aws:ViaAWSMCPService": "true" } }
    }
  ]
}
```

参考：[Understanding IAM for managed AWS MCP servers](https://aws.amazon.com/blogs/security/understanding-iam-for-managed-aws-mcp-servers/)。所有经 MCP 的调用均记录在 CloudTrail 中，可据此持续收紧策略。

## 3. 所需权限

| 功能 | 权限 |
|---|---|
| 模型调用（Claude Sonnet 5 及备用模型，Global 跨区域推理） | `bedrock:InvokeModel`、`bedrock:InvokeModelWithResponseStream`（推理配置文件与基础模型 ARN，包含备用模型）；首次使用 Anthropic 模型需在控制台提交使用场景表单；第三方模型（Kimi K3.1）首次使用可能需要 `aws-marketplace:Subscribe` 等权限 |
| 状态栏 / 确认框中的账号信息 | `sts:GetCallerIdentity`（无需授权）；`iam:ListAccountAliases`（可选，没有权限时只显示账号 ID） |
| AWS MCP Server | 下游服务本身的权限（如 `ce:GetCostAndUsage`、`cloudwatch:DescribeAlarms`、`cloudwatch:PutMetricAlarm`） |
| 区域探测 | 与模型调用相同（每个候选区域一次 `maxTokens=16` 的 Converse 调用；主模型不可用时对备用模型重复） |

## 4. 供应链

| 组件 | 版本 | 校验 |
|---|---|---|
| pi `@earendil-works/pi-coding-agent` | 1.7.0（固定） | npm 完整性校验；pi 发布 `npm-shrinkwrap.json` 锁定传递依赖；`--ignore-scripts` 不执行依赖的 install 脚本 |
| Node.js | 24.22.2（固定，仅当 PATH 中没有 >= 22.19 的 Node 或使用 `--node private` 时安装；Windows 始终安装私有 Node） | SHA256 内置在 `lib/node.sh`（Linux / macOS / Windows × x64 / arm64）。复用当前用户可写的 Node（nvm / Homebrew 等）时，其目录加入护栏保护（`PI_GUARD_RUNTIME_ROOTS`，尽力而为的静态检查；强隔离用 `--node private --python managed`） |
| uv | 0.13.7（固定，PATH 中已有 >= 0.5.0 的 uv 时复用；Windows 始终用固定版本） | SHA256 内置在 `lib/mcp.sh`；uv 只在安装时运行，复用本机 uv 时依赖同样以 `--require-hashes` 校验 |
| Git for Windows（仅 Windows 且未安装时） | 2.56.1（固定） | SHA256 内置在 `install.ps1` |
| AWS CLI v2（仅 Windows 且用户同意时） | 最新版 MSI | 校验 Amazon 的 Authenticode 签名 |
| mcp-proxy-for-aws-cli | 1.8.0（固定） | `lib/mcp-proxy-requirements.txt` 锁定全部 81 个依赖的 SHA256，`--require-hashes` 安装；PATH 中有 Python 3.11–3.14 时复用（`--python managed` 改用 uv 下载并校验的 Python 3.12），复用当前用户可写的 Python（pyenv / Homebrew 等）时其目录加入护栏保护 |
| Agent Toolkit skills | commit `00840a0`（固定，内置于 `vendor/agent-toolkit-for-aws`） | 由维护者用 `scripts/sync-aws-skills.sh` 同步并审阅后提交：仅复制选定的 skill 目录与规则文件、删除符号链接与可执行位；`SOURCE` 记录内容清单 SHA256，安装时重新计算并比对，不一致则不安装 skills 与官方规则。安装时只做本地复制，不联网 |
| 本工具源码（`pi-bedrock-update`） | GitHub `main` 分支最新提交（更新时确定 sha，不固定发布版本） | 用 GitHub API 取得分支最新提交的 sha，下载该 sha 的归档（仅 HTTPS，含重定向；限制 50 MB；`PI_BEDROCK_REPO_URL` 只接受 `https://github.com/<owner>/<repo>`），在安装目录下新建的临时目录中解压、拒绝符号链接、校验是本项目源码后运行其中的 `install.sh`，结束后删除。**不使用本地 git 克隆**：克隆目录不在护栏保护范围内，工作区（含 `skip-worktree` 隐藏的修改）、`.git/hooks`、remote、`~/.gitconfig` 都可能被 agent 篡改。解压前检查归档清单，含链接 / 特殊文件、绝对路径或 `..` 时拒绝。**同意由脚本强制**：交互式终端中先显示将要安装的提交与变更对比链接并确认；非交互环境（agent 的 bash 工具没有终端）必须显式 `--yes`，且 `--source` 与仓库 / 分支覆盖只在交互式终端中可用并总是确认（`--yes` 无效）——因此即使 agent 绕过 aws-ops-guard 对命令文本的识别（尽力而为），也只能安装官方仓库 `main` 分支的最新提交。同一用户的进程若刻意伪造终端（如 `script`）仍无法与人区分，属于上文"边界说明"的范围。更新信任的是 GitHub 上的仓库本身：归档没有签名，sha 只保证查询与下载的是同一提交，不证明内容可信；仓库或其所有者账号被攻陷时，下次更新会以当前用户身份执行其代码。新源码中的 pi / Node / uv / MCP 依赖仍按上表校验。保存的安装选项（`install-args`，0600，受保护目录）只接受安全字符，非法内容会拒绝更新 |
