# 安装、更新与卸载

[← 返回 README](../README.md)

## CloudShell

```bash
git clone https://github.com/zhuangyq008/pi-cli-on-aws.git
bash pi-cli-on-aws/install.sh
source ~/.bashrc
pi-bedrock-doctor
pi
```

安装约 1 分钟、占用约 500 MB（CloudShell `$HOME` 上限 1 GB）。安装完成后可以删除源码目录；所有文件都在 `$HOME` 下，CloudShell 重启后保留（CloudShell 的 `$HOME` 按区域独立，120 天未使用会被清理）。

## 支持的平台

| 平台 | x86_64 | arm64 | 入口 |
|---|---|---|---|
| AWS CloudShell / Linux | ✓ | ✓ | `bash install.sh` |
| macOS（bash 3.2 / zsh） | ✓ Intel | ✓ Apple Silicon | `bash install.sh` |
| Windows 10 / 11、Server 2019+（PowerShell 5.1+） | ✓ | ✓（未在 ARM64 真机上验证） | `install.ps1` |

## 本地安装：macOS / Linux

前提：已安装 [AWS CLI v2](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html)，身份有 Bedrock 调用权限。不需要事先配置凭证，安装器会引导配置（见"AWS 凭证引导"）。

```bash
git clone https://github.com/zhuangyq008/pi-cli-on-aws.git
bash pi-cli-on-aws/install.sh
source ~/.zshrc          # bash 用户为 ~/.bashrc
pi-bedrock-doctor
pi
```

- 区域：未设置 `AWS_REGION` 时使用凭证引导中填写的 Region，或 AWS CLI 配置中的默认区域（`aws configure get region`）
- 凭证：pi 使用安装时选定 / 配置的 profile（记录在 env 文件中）。临时改用其他身份可 `export AWS_PROFILE=<name>`（环境变量优先）；pi 需要凭证相关环境变量才会启用 amazon-bedrock，包装器会自动设置 `AWS_PROFILE`

## 本地安装：Windows

在 **PowerShell** 中执行（不需要管理员；没有 git 时用 zip 下载）：

```powershell
Invoke-WebRequest https://github.com/zhuangyq008/pi-cli-on-aws/archive/refs/heads/main.zip -OutFile pi-cli-on-aws.zip
Expand-Archive pi-cli-on-aws.zip -DestinationPath . -Force
powershell -ExecutionPolicy Bypass -File .\pi-cli-on-aws-main\install.ps1
# 重新打开 PowerShell 窗口后：
pi-bedrock-doctor
pi
```

`install.ps1` 的步骤：

1. **Git for Windows**：pi 的 bash 工具与安装逻辑运行在 Git Bash 中。已安装则复用；未安装则从 GitHub 下载官方安装包（版本与 SHA256 固定），静默安装到 `C:\Program Files\Git`（需要管理员授权 / UAC）。拒绝 UAC 或无管理员权限时改为**按当前用户**安装到 `%LOCALAPPDATA%\Programs\Git`；这种情况下 bash 中的只读 aws 命令也需逐条确认（见 [安全模型](security.md)）
2. **AWS CLI v2**：未安装时询问是否安装官方 MSI。会先校验 Amazon 的 Authenticode 签名，安装需要管理员授权（UAC）；`-InstallAwsCli` 跳过询问
3. 在 Git Bash 中运行 `install.sh`：凭证引导、私有 Node.js / pi / MCP 代理 / skills / 护栏，与 Linux 相同
4. 生成 `pi.cmd`、`pi-bedrock-doctor.cmd`、`pi-bedrock-login.cmd`，并把 `%USERPROFILE%\.local\bin` 加入**用户** PATH；在 Git Bash 中直接运行 `pi` 同样可用

参数与 `install.sh` 对应：`-Region`、`-NoProbe`、`-Model`、`-Thinking`、`-NoMcp`、`-NoSkills`、`-Skills core|full|none`、`-AllModels`、`-GitBash <bash.exe 路径>`、`-InstallAwsCli`。

Windows 上的差异：

- 推荐使用 Windows Terminal（中文显示、快捷键更完整）；pi 的换行快捷键为 `Ctrl+Enter`
- 自动带凭证的只读 `aws` 命令只信任 AWS CLI 官方 MSI 的安装位置 `C:\Program Files\Amazon\AWSCLIV2\aws.exe`，且要求 Git for Windows 也位于 Program Files（两者都仅管理员可写）；否则 bash 中的 aws 命令一律需要确认
- 公司网络无法访问证书吊销服务器（80 端口）时，Git 自带 curl 的下载会报 `CRYPT_E_REVOCATION_OFFLINE`：安装器对此使用 `--ssl-revoke-best-effort`（吊销服务器不可达时放过，证书已吊销时仍拒绝；下载内容另有 SHA256 校验）
- pi 的可选 `powershell` 工具（默认关闭）无法剥离凭证，启用后每条命令都需要确认
- 用户名包含空格或中文时，安装路径自动使用 8.3 短路径（如 `C:/Users/ZHANGS~1/...`）；如系统禁用了短路径，请设置 `PI_BEDROCK_HOME`、`PI_BIN_DIR`、`PI_CODING_AGENT_DIR` 为不含空格的目录

## AWS 凭证引导（本地安装）

安装器先用 `aws sts get-caller-identity` 检测现有凭证（环境变量、`AWS_PROFILE`、default profile 等）。检测不到时进入引导，凭证与 Region 均为必填：

```text
未检测到可用的 AWS 凭证，请选择配置方式：
  1) aws login：浏览器登录 AWS 控制台身份（推荐，需要 AWS CLI 2.32+）
  2) IAM Identity Center（SSO）：aws configure sso
  3) Access Key / Secret Key（可选 Session Token）
  4) 使用已有 profile
请输入 1-4 [1]:
AWS Region（必填，例如 us-east-1、ap-northeast-1） [us-east-1]:
```

- 1 / 2 / 3 写入专用 profile **`pi-bedrock`**，不改动 default 等已有 profile；4 直接使用所选 profile
- Access Key 方式：Secret Key 与 Session Token 输入时不回显，只写入 `~/.aws/credentials`（权限 600），不会出现在命令行参数或日志中。`ASIA` 开头的临时凭证必须提供 Session Token
- 配置后立即用 `sts:GetCallerIdentity` 验证，失败可重试（共 3 次）
- 非交互环境（无终端）检测不到凭证时直接报错并给出指引
- 凭证过期后运行 **`pi-bedrock-login`**：会根据 profile 类型选择 `aws sso login` 或 `aws login`，Access Key 方式则重新引导；`pi-bedrock-login --reconfigure` 可重新选择方式
- `/model` 默认只显示当前 Bedrock 源区域中可用的模型（见"模型列表"）
- 自动带凭证的只读 `aws` 命令只信任当前用户不可写的 aws 路径：使用官方 pkg 安装的 AWS CLI（`/usr/local/bin/aws`）时可用；Homebrew 安装（`/opt/homebrew/bin` 归当前用户所有）时，bash 中的 `aws` 命令一律需要确认（AWS MCP 不受影响）

## 安装选项

```text
bash install.sh [选项]
  --region REGION     固定 Bedrock 源区域（默认: 自动探测）
  --no-probe          不探测区域，pi 直接使用 AWS_REGION
  --model ID          默认模型（默认: global.anthropic.claude-sonnet-5）
  --fallback-models L 备用模型链，逗号分隔（默认: global.anthropic.claude-sonnet-5-5,global.moonshotai.kimi-k3.1；none 表示不降级）
  --thinking LEVEL    默认思考等级 off|minimal|low|medium|high|xhigh|max（默认: medium）
  --pi-version VER    pi 版本（默认: 1.7.0，可设为 latest）
  --node MODE         auto|private|system（默认: auto，复用 PATH 中 >= 22.19 的 Node.js）
  --python MODE       MCP 代理的 Python：auto|managed|system（默认: auto，复用 PATH 中的 3.11–3.14）
  --no-mcp            不安装 AWS MCP Server（节省约 120–230 MB）
  --skills SET        预装的 AWS 运维 skills：core|full|none（默认: core）
  --no-skills         同 --skills none（不装 skills 与规则文件）
  --all-models        /model 显示全部内置模型（默认只启用当前区域可用的模型）
  --no-bashrc         不修改 ~/.bashrc
```

Windows 使用 `install.ps1` 的同名参数（见"本地安装：Windows"；`-Skills core|full|none`；备用模型链需加引号：`-FallbackModels 'a,b'`）。Windows 上始终使用私有 Node.js、固定版本的 uv 与托管 Python（不复用本机版本）。

### 复用本机已有的 Node.js / uv / Python

| 组件 | auto（默认）的行为 | 强制隔离 |
|---|---|---|
| Node.js | PATH 中的 `node` >= 22.19 且同目录有 `npm` 时复用（含 nvm / Homebrew / volta 等；版本管理器的 shim 会解析为真实路径），否则下载私有 Node.js（约 30 MB 下载，135 MB 磁盘） | `--node private` |
| uv | PATH 中的 `uv` >= 0.5.0 时复用（Linux / macOS；只在安装时运行，依赖始终 `--require-hashes` 校验），否则下载固定版本（约 17 MB） | — |
| Python（MCP 代理） | PATH 中的 `python3.13` / `3.12` / `3.11` / `3.14` / `python3` 版本在 3.11–3.14 时复用（跳过虚拟环境中的 Python 与 macOS 的 `/usr/bin/python3`），否则由 uv 下载托管 Python（约 30 MB 下载，90 MB 磁盘） | `--python managed` |

pi 以复用的 Node.js 运行、MCP 代理以复用的 Python 运行，两者都持有 AWS 凭证。若它们位于**当前用户可写**的目录（nvm、Homebrew、pyenv 等），安装器会把其安装目录记录到 env 文件的 `PI_GUARD_RUNTIME_ROOTS`，aws-ops-guard 对 agent 写入这些目录、以及用版本管理器安装 / 升级 / 卸载运行时（`brew upgrade`、`nvm uninstall`、`pyenv uninstall` 等）的操作要求人工确认（`pi-bedrock-doctor` 会列出这些目录）。这是**尽力而为**的静态检查（覆盖 cp / mv / ln / tee / 重定向 / `sed -i` / 解释器内联代码、`cd` 后的相对路径、简单变量与通配符），无法覆盖任意脚本或复杂展开；客户生产账号或需要与用户环境完全隔离时，使用 `--node private --python managed`（运行时位于 `~/.local/share/pi-bedrock`，护栏对该目录的任何访问都要求确认）。

复用的 Node.js / Python 之后被卸载或升级到其他位置时，`pi` 与 `pi-bedrock-doctor` 会提示重新运行 `install.sh`。

### 运维 skills

skills 内置在本仓库的 `vendor/agent-toolkit-for-aws/`（[aws/agent-toolkit-for-aws](https://github.com/aws/agent-toolkit-for-aws) 固定 commit，Apache-2.0），安装时不联网。每个 skill 的描述都会进入每轮请求的 system prompt，因此默认只装日常运维需要的 core 集合；其余 skill 可由模型通过 AWS MCP 的 `aws___retrieve_skill` 在线获取。

| 集合 | skills |
|---|---|
| `core`（默认，9 个） | aws-billing-and-cost-management、aws-observability、aws-investigation、aws-iam、operations-skills（CloudWatch 可观测、告警通知、CloudTrail 多区域、网络监控、应用故障排查） |
| `full`（19 个） | core + aws-security、aws-well-architected-review、resilience-skills（Resilience Hub、ARC、FIS 等 7 个） |
| `none` | 不装 skills 与运维规则 |

也可以用 `PI_AWS_SKILLS="core-skills/aws-iam specialized-skills/operations-skills"` 指定 `vendor/agent-toolkit-for-aws/skills/` 下的任意目录组合。

安装器是幂等的：重复运行会跳过已安装组件、重新探测区域并刷新配置；重新运行时加 `--no-mcp` / `--skills none` 会移除之前安装的对应组件，切换 `--skills` 集合会整体替换已装的 skills。

Bedrock 区域探测、MCP 代理安装（uv / Python / 依赖）与 Node.js / pi 安装在后台并行进行，后台任务的日志在完成后统一显示。使用自定义 `PI_BEDROCK_HOME` / `PI_BIN_DIR` / `PI_CODING_AGENT_DIR` 时，路径会记录在 env 文件中，卸载时自动沿用。

## 运行时环境变量

| 变量 | 说明 |
|---|---|
| `PI_BEDROCK_REGION` | 覆盖 Bedrock 源区域（优先于 `~/.local/share/pi-bedrock/env`） |
| `PI_OPS_AWS_REGION` | 覆盖运维区域（AWS MCP 默认操作区域） |
| `PI_AWS_MCP_ENDPOINT_REGION` | 覆盖 AWS MCP Server endpoint 区域（默认按运维区域就近选择 8 个支持区域之一） |
| `PI_AWS_OPS_GUARD` | `confirm`（默认）/ `readonly` / `off` |
| `PI_BEDROCK_FALLBACK_MODELS` | 覆盖运行时的备用模型链（逗号分隔；空串表示不降级） |

## 修改了哪些文件

| 路径 | 内容 | 卸载时 |
|---|---|---|
| `~/.local/bin/pi`、`pi-bedrock-doctor`、`pi-bedrock-login`、`pi-bedrock-update` | 包装器、自检、重新登录与更新脚本 | 删除（若安装前有同名文件则恢复） |
| `~/.local/share/pi-bedrock/` | pi、MCP proxy、env 配置、`install-args`（保存的安装选项）、`settings.orig.json`（安装前的原值）；未复用本机版本时还有私有 Node、uv、托管 Python | 删除（复用的本机 Node / uv / Python 不受影响） |
| `~/.pi/agent/settings.json` | `defaultProvider` / `defaultModel` / `defaultThinkingLevel` / `enabledModels` / `shellCommandPrefix` / `selfUpdateCommand` | 恢复安装前的原值（安装后被用户改过的保留） |
| `~/.pi/agent/mcp.json` | `aws-mcp` 条目（不覆盖用户自建的同名条目） | 删除该条目 |
| `~/.pi/agent/AGENTS.md` | 托管段落（段落外的用户内容不受影响） | 删除该段落 |
| `~/.pi/agent/skills/aws-agent-toolkit/` | 官方 skills（`--skills` 选择的集合） | 删除 |
| `~/.pi/agent/extensions/aws-ops-guard/` | 写操作护栏（只读；原有同名目录备份到 `~/.pi/agent/.pi-bedrock-backup/`） | 删除并恢复备份 |
| `~/.pi/agent/extensions/ops-assistant/` | 状态栏、模型降级、运维命令、凭证过期提示（只读；备份规则同上） | 删除并恢复备份 |
| `~/pi-reports/` | `/report` 导出的报告（首次使用时创建） | **保留**（用户数据） |
| `~/.bashrc` | 托管段落：把 `~/.local/bin` 加到 PATH | 删除该段落 |
| `~/.aws/credentials`、`~/.aws/config` | 仅在凭证引导中选择 1 / 2 / 3 时写入 `[pi-bedrock]` profile | **保留**（可用 `aws configure` 管理） |
| `~/.local/bin/*.cmd`（Windows） | pi / doctor / login 的 cmd shim | 删除 |
| 用户 PATH（Windows，`HKCU\Environment`） | 加入 `%USERPROFILE%\.local\bin` | 移除 |
| `settings.json` 的 `shellPath`（Windows） | 指向安装时使用的 Git Bash | 恢复安装前的原值 |

修改 JSON 文件前会备份为 `*.pi-bedrock.bak`；JSON 不合法时拒绝修改。

## 更新

```bash
pi-bedrock-update            # 拉取最新版本，按上次安装的选项增量更新（含本工具固定的 pi 版本）
pi-bedrock-update --check    # 只检查：本工具的新提交、最新源码固定的 pi 版本（不修改任何文件）
```

Windows 在 PowerShell 中同样运行 `pi-bedrock-update`（经 Git Bash 执行）。更新后需要**重新启动 pi**（已打开的会话仍使用旧版本）。

`pi-bedrock-update` 的流程：

1. **确定版本**：用 GitHub API 查询 `main` 分支最新提交的 sha；交互式终端中显示将要安装的提交与 GitHub 变更对比链接并确认（`--yes` 跳过）。**非交互环境（脚本、agent 的 bash 工具）必须显式给出 `--yes`**，且只能安装默认仓库的 `main` 分支。本地（非 CloudShell）会先检查 AWS 凭证，无效时提示先运行 `pi-bedrock-login`
2. **获取源码**：下载**该 sha** 的归档（约 5 MB，仅 HTTPS，含重定向）到安装目录下新建的临时目录，校验是本项目源码、不含符号链接后使用，结束后删除。**不使用本地 git 克隆**：克隆目录不在护栏保护范围内，agent 可能篡改其中的文件、hooks 或 git 配置
3. **复用选项**：首次安装（以及之后每次安装）显式使用的选项会规范化保存到 `~/.local/share/pi-bedrock/install-args`（如 `--no-mcp`、`--model`、`--thinking`），更新时自动带上；命令行中给出的选项追加在后面并以它为准，同时成为新的保存值
4. **运行新版本的 `install.sh`**：增量更新，已是目标版本的 Node.js / pi / MCP proxy 会跳过；运维规则、skills、两个扩展、包装器与 settings 更新为新版本；安装的提交 sha 记录到 env 文件的 `PI_BEDROCK_SRC_REV`（`--check` 用它比较）
5. **新默认值生效**：模型、备用模型链等不从旧的 env 文件继承，而是取新版本的默认值（或你显式保存的选项）。例如从旧版本（默认 Kimi K3.1）更新后，默认模型变为 Claude Sonnet 5。Bedrock 源区域会重新探测，探测无结论（凭证 / 权限问题、全部被限流）时沿用上次固定的区域

| 用法 | 说明 |
|---|---|
| `pi-bedrock-update --thinking high` | 更新并修改选项（之后的更新会沿用） |
| `pi-bedrock-update --reset-args` | 不复用保存的选项，恢复默认值（可同时给出新选项） |
| `pi-bedrock-update --forget --no-mcp` | 从保存的选项中去掉一项（带值的选项连同值一起去掉），可重复 |
| `pi-bedrock-update --source DIR` | 使用本地源码目录，不下载（离线 / 内网环境）。**仅限交互式终端，且总是确认（`--yes` 无效）**；需要你自行确认该目录可信，例如刚 clone 的官方仓库 |
| `pi-bedrock-update --yes` | 不询问，直接安装默认仓库 `main` 分支的最新提交（非交互环境中必须给出） |
| `PI_BEDROCK_REPO_URL` / `PI_BEDROCK_REPO_BRANCH` | 归档下载的仓库（仅 `https://github.com/<owner>/<repo>`）与分支，默认本仓库 `main`；**覆盖时仅限交互式终端并总是确认** |

### pi 的版本

- pi 固定在本项目验证过的版本（当前见 `lib/common.sh` 的 `PI_VERSION`），安装时校验内置的 tarball sha512 并使用 `--ignore-scripts`。`pi-bedrock-update` 只会把 pi 升级到**新源码中固定的版本**
- 想提前使用其他版本：`pi-bedrock-update --pi-version 1.x.y`（或 `latest`）。未内置哈希的版本只依赖 npm registry 的完整性校验，安装时会提示；该选项会被保存，之后的更新会一直使用它（更新时会提示与新固定版本不同），恢复固定版本用 `--forget --pi-version`
- agent 在会话中运行 `pi-bedrock-update` 时：aws-ops-guard 对常见写法要求人工确认（基于命令文本，尽力而为，变量拼接 / 编码等刻意混淆无法覆盖）；更主要的是脚本自身的限制——agent 的 bash 工具没有终端，`--source` 与仓库 / 分支覆盖一律拒绝，默认流程也必须显式 `--yes`，最多只能安装官方仓库 `main` 分支的最新提交
- pi 自带的 `pi update` 会直接用 npm 安装 pi.dev 上的最新版本（安装器已把它指向本工具的 npm 目录），**不经过本项目的哈希校验与兼容性验证**；面向客户的环境建议统一使用 `pi-bedrock-update`

### 手动更新

不使用 `pi-bedrock-update` 时，获取最新源码后用**与首次安装相同的参数**重新运行安装器：

```bash
git -C pi-cli-on-aws pull        # 源码目录已删除则重新 git clone
bash pi-cli-on-aws/install.sh    # 直接运行 install.sh 时，本次的选项同样会保存到 install-args
```

Windows（PowerShell）：重新下载 zip 并解压（见"本地安装：Windows"），然后运行 `powershell -ExecutionPolicy Bypass -File .\pi-cli-on-aws-main\install.ps1`。

可以运行 `pi-bedrock-doctor` 自检，或用 `grep -c 工具选择 ~/.pi/agent/AGENTS.md` 确认新规则已生效（输出 1）。

## 卸载

```bash
bash ~/.local/share/pi-bedrock/uninstall.sh
```

Windows（PowerShell）：

```powershell
powershell -ExecutionPolicy Bypass -File $env:USERPROFILE\.local\share\pi-bedrock\uninstall.ps1
```

会话、`auth.json` 等用户数据保留在 `~/.pi/agent`，`~/.aws` 中的凭证保留；Windows 上不会卸载 Git for Windows 与 AWS CLI。

---

## 模型与区域

### 模型列表

pi 内置的 Bedrock 模型目录约有 200 个模型，其中多数在某个区域并不存在（例如 `us.*` 推理配置文件在 ap-southeast-1 调用会报 `The provided model identifier is invalid`）。安装时会在 Bedrock 源区域做只读查询（`ListInferenceProfiles`、`ListFoundationModels`、`GetFoundationModelAvailability`，**不调用模型**，因此不会触发第三方模型的 Marketplace 自动订阅），只把"区域内存在 + 已授权 + 已开通 + 协议可用"的模型写入 `enabledModels`：

- `/model` 默认只显示这些模型（按 Tab 可切换到 all 查看全部），`Ctrl+P` 也只在这些模型间切换
- 配额为 0 的模型无法通过只读查询识别，仍可能在调用时限流
- 开通新模型或更换区域后，重新运行 `install.sh` 即可刷新；`--all-models` 可关闭筛选

### 两个"区域"

| 概念 | 默认值 | 作用 |
|---|---|---|
| **运维区域** `PI_OPS_AWS_REGION` | CloudShell 当前区域 | AWS MCP 的默认操作区域；agent 在 bash 中执行的 `aws` 命令也使用它 |
| **Bedrock 源区域** `PI_BEDROCK_REGION` | 安装时自动探测 | 只影响 pi 调用模型（Bedrock）的源区域 |

`global.*` 跨区域推理的 TPM 配额按**源区域**分别计算，有些账号在多数区域默认为 0，此时会一直报 `ThrottlingException`。安装器会先用当前区域做一次极小的探测调用（`maxTokens=16`），失败时并行探测其他区域，选出第一个可用的（同一大洲优先），并**只对 pi 的模型调用**固定该区域；agent 的 bash 工具与 AWS MCP 仍使用 CloudShell 原区域。`global.*` 推理配置文件本身就会在全球商业区域间路由，源区域只决定配额与 CloudWatch 指标的归属。

> 实测中曾遇到账号的 Kimi K3.1（旧版本默认模型，现为最后一级备用模型）Global 配额只在 `ap-southeast-1` / `eu-north-1` / `sa-east-1` 等少数源区域非 0。长期使用建议在 Service Quotas 中为常用区域申请 *Global cross-region model inference tokens per minute for Moonshot AI Kimi K3.1* 提额，然后重新运行 `install.sh`。

### 默认模型与自动降级

默认模型为 `global.anthropic.claude-sonnet-5`（1M 上下文、128K 输出、支持全部 thinking 档位）。备用模型链默认为 `global.anthropic.claude-sonnet-5-5` → `global.moonshotai.kimi-k3.1`，各模型的配额相互独立：

- **安装时**：主模型在所有候选源区域都不可用（限流、未开通、无权限）时，依次探测备用模型，把第一个可用的模型写为默认模型并固定其源区域（日志中会醒目提示）。此时运行时的降级链从该备用模型开始，不再包含原主模型；开通 / 提额后重新运行 `install.sh` 即可恢复
- **会话中**：pi 自身的重试（默认 3 次，指数退避）用尽后仍报限流（`ThrottlingException`、`ServiceUnavailable` 等）或模型不可用（`model identifier is invalid`、模型级 `AccessDenied`）时，ops-assistant 切换到链中的下一个模型，并自动发送一条"从中断处继续，不要重复已执行的写操作"的提示继续当前任务；写操作仍逐次确认。降级 15 分钟后，用户的下一条输入会先尝试切回主模型（仍被限流会再次自动降级）；期间用 `/model` 手动选择的模型不会被自动切换
- 会话中的降级沿用当前 Bedrock 源区域；备用模型在该区域不可用时会被跳过（`pi-bedrock-doctor` 会逐个检查备用模型的可用性）
- 凭证过期导致的失败不会触发降级，而是提示重新登录（CloudShell：刷新页面；本地：`pi-bedrock-login`）
- 降级会把当前会话上下文（可能包含账号 ID、成本数据、安全发现）发送给备用模型；默认链中的 Kimi K3.1 是第三方厂商模型。不希望跨厂商时用 `--fallback-models global.anthropic.claude-sonnet-5-5`，完全关闭用 `--fallback-models none`
- 用 `pi-bedrock-update` 更新时会沿用上次显式给出的 `--model` / `--fallback-models`；直接运行 `install.sh` 时需要自己带上相同参数

首次在账号中使用 Anthropic 模型需要先在 Bedrock 控制台提交一次使用场景表单（Model access / 模型目录中的提示），否则调用会报 `AccessDeniedException`，安装器会自动降级到下一个模型。
