#!/usr/bin/env bash
# pi-cli-bedrock 安装器：在 AWS CloudShell / macOS / Linux / Windows（Git Bash，由 install.ps1 调用）上安装
# pi coding agent（默认 Amazon Bedrock + Claude Sonnet 5），并集成 AWS MCP Server、运维 skills 与 AWS 写操作护栏，
# 用于云上运维（成本 / 可观测 / 告警）。幂等；所有文件位于 ${HOME}（CloudShell 重启后保留）。
# 本地环境没有 AWS 凭证时引导配置（aws login / IAM Identity Center / Access Key / 已有 profile）。用法见 --help。
set -euo pipefail
umask 077   # 新建的配置、日志、凭证相关文件仅当前用户可读

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# 记录用户覆盖的版本 / 完整性 / 下载地址（加载默认值之前），安装时醒目提示
SECURITY_OVERRIDES=()
for _v in PI_VERSION PI_PACKAGE PI_PACKAGE_INTEGRITY PI_NODE_VERSION PI_NODE_SHA256 PI_NODE_DIST_BASE PI_UV_VERSION PI_UV_DOWNLOAD_BASE; do
  [ -n "${!_v:-}" ] && SECURITY_OVERRIDES+=("$_v=${!_v}")
done
unset _v
for _lib in common config node pi region mcp mcp-runtime skills models credentials jobs; do
  [ -f "$SCRIPT_DIR/lib/$_lib.sh" ] || { echo "ERROR: 缺少 $SCRIPT_DIR/lib/$_lib.sh，请使用完整的 pi-cli-bedrock 目录运行" >&2; exit 1; }
  # shellcheck source=/dev/null
  . "$SCRIPT_DIR/lib/$_lib.sh"
done
unset _lib
# shellcheck disable=SC2034 # 供 lib/mcp.sh 使用（依赖锁文件位置）
PI_BEDROCK_LIB_SRC="$SCRIPT_DIR/lib"
INSTALL_MARKER=".pi-bedrock-managed"
GUARD_FILES="index.ts confirm.ts classify.ts policy.ts shell.ts strict.ts awscli.ts script.ts ops.ts paths.ts redact.ts runtime.ts awsconfig.mjs awsconfig.d.mts snapshot.mjs"
ASSISTANT_FILES="index.ts identity.ts fallback.ts commands.ts credentials.ts status.ts reports.ts"

MIN_FREE_MB_BASE=350   # Node + pi
MIN_FREE_MB_MCP=600    # + uv、托管 Python、mcp-proxy-for-aws-cli
OPT_REGION=""
OPT_PROBE=1
OPT_BASHRC=1
OPT_MCP=1
OPT_FILTER_MODELS=1

usage() {
  cat <<EOF
用法: bash install.sh [选项]

选项:
  --region REGION     固定 Bedrock 源区域（默认: 自动探测，优先 CloudShell 当前区域）
  --no-probe          不探测区域，pi 直接使用 AWS_REGION
  --model ID          默认模型（默认: ${PI_BEDROCK_MODEL}）
  --fallback-models L 备用模型链，逗号分隔（默认: ${PI_BEDROCK_FALLBACK_MODELS:-无}；none 表示不降级）
                        安装时主模型在所有候选区域都不可用则依次探测；运行时限流 / 模型不可用时依次切换
  --thinking LEVEL    默认思考等级 off|minimal|low|medium|high|xhigh|max（默认: ${PI_BEDROCK_THINKING}）
  --pi-version VER    pi 版本（默认: ${PI_VERSION}，可设为 latest）
  --node MODE         auto|private|system（默认: ${PI_BEDROCK_NODE_MODE}；auto 复用 PATH 中 >= ${PI_MIN_NODE} 的 Node.js）
  --python MODE       MCP 代理的 Python：auto|managed|system（默认: ${PI_MCP_PYTHON_MODE}；auto 复用 PATH 中的 3.11–3.14）
  --no-mcp            不安装 AWS MCP Server（节省约 120–230 MB）
  --skills SET        预装的 AWS 运维 skills：core|full|none（默认: ${PI_BEDROCK_SKILLS}）
                        core  成本、可观测、排障、IAM、告警 / CloudTrail / 网络监控（9 个）
                        full  另含安全、Well-Architected 评审、韧性（19 个）
                        none  不装 skills 与规则文件（同 --no-skills）
  --all-models        /model 显示 pi 内置的全部 Bedrock 模型（默认只启用当前区域可用的模型）
  --no-bashrc         不修改 ~/.bashrc
  -h, --help          显示帮助

示例:
  bash install.sh
  bash install.sh --region ap-southeast-1 --thinking high
EOF
}

# 显式给出的选项（规范化：同一选项只保留最后一次的值），安装成功后写入 install-args 供 pi-bedrock-update 复用
REMEMBER_KEYS=()
REMEMBER_VALS=()
_remember() {
  local key="$1" val="${2-}" i
  for i in ${REMEMBER_KEYS[@]+"${!REMEMBER_KEYS[@]}"}; do
    if [ "${REMEMBER_KEYS[$i]}" = "$key" ]; then REMEMBER_VALS[i]="$val"; return 0; fi
  done
  REMEMBER_KEYS+=("$key")
  REMEMBER_VALS+=("$val")
}

parse_args() {
  while [ $# -gt 0 ]; do
    case "$1" in
      --region) OPT_REGION="${2:?--region 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --no-probe) OPT_PROBE=0; _remember "$1"; shift ;;
      --model) PI_BEDROCK_MODEL="${2:?--model 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --fallback-models) PI_BEDROCK_FALLBACK_MODELS="${2?--fallback-models 需要参数}"; _remember "$1" "${2:-none}"; shift 2 ;;
      --thinking) PI_BEDROCK_THINKING="${2:?--thinking 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --pi-version) PI_VERSION="${2:?--pi-version 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --node) PI_BEDROCK_NODE_MODE="${2:?--node 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --python) PI_MCP_PYTHON_MODE="${2:?--python 需要参数}"; _remember "$1" "$2"; shift 2 ;;
      --no-bashrc) OPT_BASHRC=0; _remember "$1"; shift ;;
      --no-mcp) OPT_MCP=0; _remember "$1"; shift ;;
      --skills) PI_BEDROCK_SKILLS="${2:?--skills 需要参数}"; _remember --skills "$2"; shift 2 ;;
      --no-skills) PI_BEDROCK_SKILLS=none; _remember --skills none; shift ;;
      --all-models) OPT_FILTER_MODELS=0; _remember "$1"; shift ;;
      -h | --help) usage; exit 0 ;;
      *) usage >&2; die "未知参数: $1" ;;
    esac
  done
}

# install-args：每行一个参数（选项与值各占一行），原子写入；只在安装成功写入配置时调用
write_install_args() {
  local file="$PI_BEDROCK_HOME/install-args" i
  {
    printf '# 由 pi-cli-bedrock 安装器生成：上次安装显式使用的选项（每行一个参数），pi-bedrock-update 会复用\n'
    for i in ${REMEMBER_KEYS[@]+"${!REMEMBER_KEYS[@]}"}; do
      printf '%s\n' "${REMEMBER_KEYS[$i]}"
      [ -n "${REMEMBER_VALS[$i]}" ] && printf '%s\n' "${REMEMBER_VALS[$i]}"
    done
  } >"$file.tmp"
  chmod 0600 "$file.tmp"
  mv -f "$file.tmp" "$file"
}

validate_inputs() {
  [ -z "$OPT_REGION" ] || is_valid_region "$OPT_REGION" || die "非法区域: $OPT_REGION"
  is_valid_model_id "$PI_BEDROCK_MODEL" || die "非法模型 ID: $PI_BEDROCK_MODEL"
  [ "$PI_BEDROCK_FALLBACK_MODELS" = none ] && PI_BEDROCK_FALLBACK_MODELS=""
  is_valid_model_list "$PI_BEDROCK_FALLBACK_MODELS" || die "非法的 --fallback-models: ${PI_BEDROCK_FALLBACK_MODELS}（逗号分隔的模型 ID）"
  is_valid_thinking "$PI_BEDROCK_THINKING" || die "非法思考等级: $PI_BEDROCK_THINKING"
  is_valid_pi_version "$PI_VERSION" || die "非法 pi 版本: $PI_VERSION"
  is_valid_skills_profile "$PI_BEDROCK_SKILLS" || die "非法的 --skills: ${PI_BEDROCK_SKILLS}（可选 core|full|none）"
  case "$PI_BEDROCK_NODE_MODE" in auto | private | system) ;; *) die "非法的 --node: ${PI_BEDROCK_NODE_MODE}（可选 auto|private|system）" ;; esac
  case "$PI_MCP_PYTHON_MODE" in auto | managed | system) ;; *) die "非法的 --python: ${PI_MCP_PYTHON_MODE}（可选 auto|managed|system）" ;; esac
  local p
  for p in "$PI_BEDROCK_HOME" "$PI_BIN_DIR" "$PI_CODING_AGENT_DIR"; do
    is_valid_install_path "$p" || die "路径包含不支持的字符（仅允许字母数字 ._/@+-）: ${p}。可设置 PI_BEDROCK_HOME / PI_BIN_DIR / PI_CODING_AGENT_DIR 指定其他目录"
  done
}

preflight() {
  require_cmd curl tar awk mktemp
  os_name >/dev/null || die "不支持的操作系统: $(uname -s)（支持 Linux、macOS 与 Windows（Git Bash），x86_64 / arm64）"
  if is_windows; then
    require_cmd cygpath
    git_bash_path >/dev/null || die "未找到 Git for Windows 的 bin/bash.exe，请使用 install.ps1 安装"
  fi
  node_arch >/dev/null || die "不支持的 CPU 架构: $(uname -m)（支持 x86_64 / arm64）"
  have_sha256 || die "缺少 SHA256 工具（需要 sha256sum、shasum 或 openssl 之一）"
  local avail need=0
  avail="$(df -Pm "$HOME" | awk 'NR==2 {print $4}')"
  [ -d "$PI_BEDROCK_HOME/npm-global" ] || need=$MIN_FREE_MB_BASE
  [ "$OPT_MCP" = 1 ] && [ ! -d "$PI_BEDROCK_HOME/uv" ] && need=$((need + MIN_FREE_MB_MCP - MIN_FREE_MB_BASE))
  if [ "${avail:-0}" -lt "$need" ]; then
    die "\$HOME 剩余空间 ${avail} MB，不足 ${need} MB（CloudShell 上限 1 GB）。请清理后重试，或使用 --no-mcp"
  fi
  local o
  # bash 3.2（macOS 自带）在 set -u 下展开空数组会报错，使用 ${arr[@]+...} 形式
  for o in ${SECURITY_OVERRIDES[@]+"${SECURITY_OVERRIDES[@]}"}; do
    log_warn "检测到覆盖固定版本 / 完整性校验的设置：${o}（请确认来源可信）"
  done
  if is_cloudshell; then
    log_info "检测到 AWS CloudShell（区域 ${AWS_REGION:-未知}，\$HOME 剩余 ${avail} MB）"
  else
    log_info "未检测到 CloudShell，按本地 $(os_name)/$(node_arch) 环境安装（\$HOME 剩余 ${avail} MB）"
  fi
}

# 非 CloudShell（如 macOS）通常不设置 AWS_REGION：从 AWS CLI 配置读取默认区域并记录到 env 文件
detect_default_region() {
  : "${PI_DEFAULT_AWS_REGION:=}"
  [ -n "${AWS_REGION:-}${AWS_DEFAULT_REGION:-}${PI_DEFAULT_AWS_REGION}" ] && return 0
  command -v aws >/dev/null 2>&1 || return 0
  local r
  r="$(AWS_PROFILE="${AWS_PROFILE:-default}" _strip_cr aws configure get region 2>/dev/null || true)"
  if is_valid_region "$r"; then
    PI_DEFAULT_AWS_REGION="$r"
    log_info "未设置 AWS_REGION，使用 AWS CLI 配置中的默认区域 $r"
  else
    log_warn "未设置 AWS_REGION，且 AWS CLI 配置中没有默认区域，将使用 us-east-1（可 export AWS_REGION=... 后重新安装）"
  fi
}

# 输出「模型<TAB>需要固定的 Bedrock 区域」（区域为空表示跟随 AWS_REGION；主模型不可用时按备用模型链降级）
# 源码提交：pi-bedrock-update 传入的 PI_BEDROCK_SRC_REV 优先；否则读取源码目录的 git HEAD
# （只读查询；禁用全局 / 系统 git 配置）。不是 git 仓库时为空
source_revision() {
  local rev="${PI_BEDROCK_SRC_REV:-}"
  if [ -z "$rev" ] && [ -e "$SCRIPT_DIR/.git" ] && command -v git >/dev/null 2>&1; then
    rev="$(GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 git -C "$SCRIPT_DIR" rev-parse HEAD 2>/dev/null || true)"
  fi
  if [[ "$rev" =~ ^[0-9a-f]{40}$ ]]; then printf '%s' "$rev"; fi
  return 0
}

# 上次安装固定的 Bedrock 源区域（env 文件）：本次探测无结论（凭证 / 权限 / 全部失败）时沿用，避免更新后丢失
previous_bedrock_region() {
  local v
  v="$(sed -n 's/^PI_BEDROCK_REGION=//p' "$PI_BEDROCK_HOME/env" 2>/dev/null | head -n1)"
  if is_valid_region "$v"; then printf '%s' "$v"; fi
  return 0
}

previous_region_or_empty() {
  local prev
  prev="$(previous_bedrock_region)"
  [ -n "$prev" ] && log_warn "沿用上次安装固定的 Bedrock 源区域 $prev"
  printf '%s' "$prev"
}

resolve_bedrock_target() {
  local current="${AWS_REGION:-${AWS_DEFAULT_REGION:-${PI_DEFAULT_AWS_REGION:-}}}" target model chosen rc=0
  if [ -n "$OPT_REGION" ]; then
    printf '%s\t%s' "$PI_BEDROCK_MODEL" "$OPT_REGION"
    return 0
  fi
  if [ "$OPT_PROBE" = 0 ]; then
    log_info "跳过区域探测，pi 将使用 AWS_REGION=${current:-未设置}"
    printf '%s\t' "$PI_BEDROCK_MODEL"
    return 0
  fi
  if ! command -v aws >/dev/null 2>&1; then
    log_warn "未找到 aws CLI，跳过区域探测"
    printf '%s\t' "$PI_BEDROCK_MODEL"
    return 0
  fi
  log_info "探测 Bedrock 源区域（模型 ${PI_BEDROCK_MODEL}，每次探测为一次 maxTokens=16 的极小调用）"
  target="$(select_bedrock_target "$PI_BEDROCK_MODEL" "$PI_BEDROCK_FALLBACK_MODELS" "${current:-us-east-1}")" || rc=$?
  case "$rc" in
    0)
      model="${target%%$'\t'*}" chosen="${target#*$'\t'}"
      [ "$model" = "$PI_BEDROCK_MODEL" ] ||
        log_warn "主模型 $PI_BEDROCK_MODEL 在所有候选区域均不可用，默认模型改为备用模型 ${model}（开通 / 提额后重新运行 install.sh 即可恢复）"
      if [ "$chosen" = "$current" ]; then
        log_info "当前区域 $current 可直接调用 $model"
        chosen=""
      else
        log_warn "当前区域 ${current:-未设置} 无法调用 ${model}（多为 TPM 配额为 0），已将 pi 的 Bedrock 源区域固定为 $chosen"
        log_warn "global.* 推理配置文件本身会跨全球商业区域路由，源区域只决定配额与 CloudWatch 指标归属"
      fi
      printf '%s\t%s' "$model" "$chosen"
      ;;
    3)
      log_warn "凭证或 IAM 权限不足，无法调用 Bedrock。安装将继续，请修复权限后运行 pi-bedrock-doctor"
      printf '%s\t%s' "$PI_BEDROCK_MODEL" "$(previous_region_or_empty)"
      ;;
    *)
      log_warn "所有候选区域均无法调用 ${PI_BEDROCK_MODEL}${PI_BEDROCK_FALLBACK_MODELS:+ 及备用模型}（配额为 0 或模型未开放）。安装将继续，请在 Service Quotas 申请提额后运行 pi-bedrock-doctor"
      printf '%s\t%s' "$PI_BEDROCK_MODEL" "$(previous_region_or_empty)"
      ;;
  esac
}

# 生成可执行脚本：替换 __PI_BEDROCK_HOME__ 占位符后原子写入
_install_script() {
  local src="$1" dest="$2" content
  content="$(cat "$src")"
  printf '%s\n' "${content//__PI_BEDROCK_HOME__/$PI_BEDROCK_HOME}" >"$dest.tmp"
  chmod 755 "$dest.tmp"
  mv -f "$dest.tmp" "$dest"
}

# 归属标记：最先写入，使中途失败的安装也能被 uninstall.sh 识别并清理
mark_install_home() {
  mkdir -p "$PI_BEDROCK_HOME"
  printf 'pi-cli-bedrock\n' >"$PI_BEDROCK_HOME/$INSTALL_MARKER"
}

# 运行时文件设为只读（防止 agent 或误操作改写护栏 / 包装器；重新安装时先恢复可写）
_writable() { [ -e "$1" ] && chmod -R u+w "$1" 2>/dev/null; return 0; }
_readonly() { chmod -R a-w "$@" 2>/dev/null; return 0; }

# 扩展 → ~/.pi/agent/extensions/<name>（pi 自动加载）：aws-ops-guard 写操作护栏、ops-assistant 运维体验
install_extension() {
  local name="$1" files="$2"
  local dest="$PI_CODING_AGENT_DIR/extensions/$name"
  local backup="$PI_CODING_AGENT_DIR/.pi-bedrock-backup"
  if [ -d "$dest" ] && [ ! -f "$dest/$INSTALL_MARKER" ]; then
    # 用户自己的同名扩展：备份而不是覆盖
    mkdir -p "$backup"
    mv -f "$dest" "$backup/$name.$(date +%Y%m%d%H%M%S)"
    log_warn "已将原有 $dest 备份到 $backup/"
  fi
  _writable "$dest"
  rm -rf "$dest"
  mkdir -p "$dest"
  local f
  for f in $files; do cp "$SCRIPT_DIR/extensions/$name/$f" "$dest/"; done
  printf 'pi-cli-bedrock\n' >"$dest/$INSTALL_MARKER"
  chmod 0444 "$dest"/* "$dest/$INSTALL_MARKER"
  chmod 0555 "$dest"
}

# Windows：PowerShell / cmd 无法直接执行 bash 脚本，为每个命令生成 .cmd shim（经 Git Bash 运行同名 bash 脚本）
install_windows_shims() {
  is_windows || return 0
  local bash_exe f
  bash_exe="$(git_bash_path)" || die "未找到 Git Bash（bash.exe）"
  for f in pi pi-bedrock-doctor pi-bedrock-login pi-bedrock-update; do
    _writable "$PI_BIN_DIR/$f.cmd"
    printf '@echo off\r\nrem pi-cli-bedrock: %s\r\n"%s" "%s" %%*\r\nexit /b %%ERRORLEVEL%%\r\n' \
      "$f" "$bash_exe" "$(native_path "$PI_BIN_DIR/$f")" >"$PI_BIN_DIR/$f.cmd.tmp"
    mv -f "$PI_BIN_DIR/$f.cmd.tmp" "$PI_BIN_DIR/$f.cmd"
  done
}

# 复制运行时文件：lib → $PI_BEDROCK_HOME/lib，包装器与 doctor → $PI_BIN_DIR
install_runtime_files() {
  _writable "$PI_BEDROCK_HOME/lib"
  _writable "$PI_BEDROCK_HOME/bin"
  _writable "$PI_BEDROCK_HOME/uninstall.sh"
  mkdir -p "$PI_BEDROCK_HOME/lib" "$PI_BEDROCK_HOME/bin" "$PI_BIN_DIR"
  cp -f "$SCRIPT_DIR/lib/"{common,config,region,mcp-runtime,skills,credentials}.sh "$SCRIPT_DIR/lib/"{json-file,merge-settings,merge-mcp}.mjs "$PI_BEDROCK_HOME/lib/"
  cp -f "$SCRIPT_DIR/uninstall.sh" "$PI_BEDROCK_HOME/uninstall.sh"
  if is_windows; then _writable "$PI_BEDROCK_HOME/uninstall.ps1"; cp -f "$SCRIPT_DIR/uninstall.ps1" "$PI_BEDROCK_HOME/uninstall.ps1"; fi
  _install_script "$SCRIPT_DIR/bin/aws-mcp-proxy" "$PI_BEDROCK_HOME/bin/aws-mcp-proxy"
  install_extension aws-ops-guard "$GUARD_FILES"
  install_extension ops-assistant "$ASSISTANT_FILES"
  local f
  for f in pi pi-bedrock-doctor pi-bedrock-login pi-bedrock-update; do
    _writable "$PI_BIN_DIR/$f"
    if [ -e "$PI_BIN_DIR/$f" ] && ! grep -q 'pi-cli-bedrock' "$PI_BIN_DIR/$f" 2>/dev/null; then
      mv -f "$PI_BIN_DIR/$f" "$PI_BIN_DIR/$f.pre-pi-bedrock"
      log_warn "已将原有 $PI_BIN_DIR/$f 备份为 $f.pre-pi-bedrock"
    fi
    _install_script "$SCRIPT_DIR/bin/$f" "$PI_BIN_DIR/$f"
  done
  install_windows_shims
  chmod 0555 "$PI_BEDROCK_HOME/uninstall.sh" "$PI_BIN_DIR/pi" "$PI_BIN_DIR/pi-bedrock-doctor" "$PI_BIN_DIR/pi-bedrock-login" "$PI_BIN_DIR/pi-bedrock-update" "$PI_BEDROCK_HOME/bin/aws-mcp-proxy"
  _readonly "$PI_BEDROCK_HOME/lib" "$PI_BEDROCK_HOME/bin"
}

write_configuration() {
  local region="$1"
  local -a entries=(
    "PI_BEDROCK_MODEL=$PI_BEDROCK_MODEL"
    "PI_BEDROCK_FALLBACK_MODELS=$PI_BEDROCK_FALLBACK_MODELS"
    "PI_BEDROCK_NODE_BIN=$PI_BEDROCK_NODE_BIN"
    "PI_BEDROCK_PI_BIN=$PI_BEDROCK_PI_BIN"
    "PI_BIN_DIR=$PI_BIN_DIR"
    "PI_CODING_AGENT_DIR=$PI_CODING_AGENT_DIR"
  )
  [ -n "$region" ] && entries+=("PI_BEDROCK_REGION=$region")
  [ "$OPT_MCP" = 1 ] && entries+=("PI_AWS_MCP_PROXY_BIN=$PI_AWS_MCP_PROXY_BIN")
  [ -n "${PI_GUARD_RUNTIME_ROOTS:-}" ] && entries+=("PI_GUARD_RUNTIME_ROOTS=$PI_GUARD_RUNTIME_ROOTS")
  [ -n "${PI_DEFAULT_AWS_REGION:-}" ] && entries+=("PI_DEFAULT_AWS_REGION=$PI_DEFAULT_AWS_REGION")
  [ -n "${PI_AWS_PROFILE:-}" ] && entries+=("PI_AWS_PROFILE=$PI_AWS_PROFILE")
  # 安装的源码提交（pi-bedrock-update --check 用于比较）：由 pi-bedrock-update 传入，或从源码目录的 git 读取
  local rev
  rev="$(source_revision)"
  [ -n "$rev" ] && entries+=("PI_BEDROCK_SRC_REV=$rev")
  write_env_file "$PI_BEDROCK_HOME/env" "${entries[@]}"
  write_install_args
  chmod 0400 "$PI_BEDROCK_HOME/env"
  local npm="$PI_BEDROCK_NODE_BIN/npm"
  local -a win_opts=()
  if is_windows; then
    # Windows：pi 的 bash 工具固定使用本次安装所用的 Git Bash；self-update 用 node.exe + npm-cli.js（npm.cmd 不能直接执行）
    npm="$PI_BEDROCK_NODE_BIN/node.exe"
    win_opts=(--shell-path "$(git_bash_path)" --npm-cli "$PI_BEDROCK_NODE_BIN/node_modules/npm/bin/npm-cli.js")
  fi
  merge_settings "$PI_BEDROCK_NODE_BIN/node" "$PI_BEDROCK_HOME/lib" "$PI_CODING_AGENT_DIR/settings.json" \
    "$PI_BEDROCK_PROVIDER" "$PI_BEDROCK_MODEL" "$PI_BEDROCK_THINKING" \
    "$npm" "$PI_BEDROCK_NPM_PREFIX" "$PI_BEDROCK_HOME/settings.orig.json" "${PI_ENABLED_MODELS_JSON:-}" ${win_opts[@]+"${win_opts[@]}"}
  log_info "已更新 $PI_CODING_AGENT_DIR/settings.json（默认 $PI_BEDROCK_PROVIDER/${PI_BEDROCK_MODEL}，thinking=${PI_BEDROCK_THINKING}）"
  local launcher="$PI_BEDROCK_HOME/bin/aws-mcp-proxy"
  if [ "$OPT_MCP" = 1 ]; then
    configure_mcp "$PI_BEDROCK_NODE_BIN/node" "$PI_BEDROCK_HOME/lib" "$PI_CODING_AGENT_DIR/mcp.json" "$launcher"
  else
    # 之前安装过 MCP、这次使用 --no-mcp：移除配置与代理，避免 pi 中出现连接失败的服务器
    remove_mcp_config "$PI_BEDROCK_NODE_BIN/node" "$PI_BEDROCK_HOME/lib" "$PI_CODING_AGENT_DIR/mcp.json" "$launcher"
    rm -rf "$(uv_dir)"
  fi
  if [ "$PI_BEDROCK_SKILLS" != none ]; then
    install_aws_skills "$SCRIPT_DIR/$PI_SKILLS_VENDOR_REL"
    install_agent_rules "$SCRIPT_DIR/templates/ops-rules.md" "$SCRIPT_DIR/$PI_SKILLS_VENDOR_REL"
    log_info "已写入运维规则到 $PI_CODING_AGENT_DIR/AGENTS.md（托管段落）"
  else
    remove_aws_skills
    remove_agent_rules
  fi
  if [ "$OPT_BASHRC" = 1 ]; then
    local rc
    while IFS= read -r rc; do
      write_rc_block "$rc" "$(_path_entry "$PI_BIN_DIR")"
      log_info "已在 ~${rc#"$HOME"} 中确保 $PI_BIN_DIR 在 PATH 中"
    done < <(rc_files)
  fi
}

smoke_test() {
  local v
  v="$("$PI_BIN_DIR/pi" --version 2>&1)" || die "pi 启动失败: $v"
  log_info "pi --version: $v"
}

print_summary() {
  local region="$1" shell_rc ops_region activate
  shell_rc="$(rc_files | tail -n1)"
  shell_rc="~${shell_rc#"$HOME"}"
  activate="source $shell_rc        # 当前终端立即生效（新开的终端标签页自动生效）"
  is_windows && activate="重新打开 PowerShell / 终端窗口   # 使 PATH 生效（Git Bash 中也可 source ~/.bashrc）"
  ops_region="${AWS_REGION:-${AWS_DEFAULT_REGION:-${PI_DEFAULT_AWS_REGION:-us-east-1}}}"
  cat >&2 <<EOF

$(printf '%s' "${_C_GRN}")安装完成$(printf '%s' "${_C_OFF}")
  pi            $PI_BIN_DIR/pi  (pi $PI_VERSION)
  默认模型      $PI_BEDROCK_PROVIDER / $PI_BEDROCK_MODEL
  备用模型      ${PI_BEDROCK_FALLBACK_MODELS:-无}（限流 / 不可用时自动切换）
  Bedrock 区域  ${region:-跟随当前 AWS 区域（${ops_region}）}
  AWS MCP       $([ "$OPT_MCP" = 1 ] && echo "aws-mcp（默认运维区域 = 当前 AWS 区域 ${ops_region}）" || echo "未安装")
  运维 skills   $(if [ "$PI_BEDROCK_SKILLS" != none ]; then printf '%s（%s，%s 个）' "$(skills_dir)" "$PI_BEDROCK_SKILLS" "$(find "$(skills_dir)" -name SKILL.md 2>/dev/null | wc -l | tr -d ' ')"; else echo "未安装"; fi)
  写操作护栏    aws-ops-guard（写操作逐次人工确认；/aws-guard 查看或切换模式）
  运维命令      /cost /alarms /investigate /security-check /report（报告保存到 ~/pi-reports/）
  配置          $PI_BEDROCK_HOME/env, $PI_CODING_AGENT_DIR/{settings,mcp}.json

下一步:
  $activate
  pi-bedrock-doctor         # 端到端自检
  pi-bedrock-login          # 凭证过期时重新登录（--reconfigure 重新选择方式）
  pi-bedrock-update         # 更新本工具与 pi（沿用本次安装的选项；--check 只检查）
  pi                        # 开始使用
  卸载: $(if is_windows; then printf 'powershell -ExecutionPolicy Bypass -File %s/uninstall.ps1' "$PI_BEDROCK_HOME"; else printf 'bash %s/uninstall.sh' "$PI_BEDROCK_HOME"; fi)
EOF
}

# 等待后台的 MCP 代理安装，并合并它需要加入护栏保护的 Python 目录
join_mcp_install() {
  bg_wait mcp "等待后台任务：AWS MCP 代理安装…" || die "AWS MCP 代理安装失败（见上方输出；可使用 --no-mcp 跳过 MCP）"
  local root roots
  roots="$(bg_output mcp)"
  local IFS=:
  for root in $roots; do add_runtime_root "$root"; done
}

main() {
  parse_args "$@"
  validate_inputs
  preflight
  mark_install_home
  ensure_aws_credentials
  detect_default_region
  # 区域探测（只需 aws CLI）与 MCP 代理安装（uv / Python）与 Node.js / pi 互不依赖，放到后台并行
  trap bg_cleanup EXIT
  PI_GUARD_RUNTIME_ROOTS=""
  PI_AWS_MCP_PROXY_BIN=""
  bg_start region resolve_bedrock_target
  if [ "$OPT_MCP" = 1 ]; then
    PI_AWS_MCP_PROXY_BIN="$(mcp_proxy_bin)"
    bg_start mcp install_mcp_stack
  fi
  log_info "后台并行：Bedrock 区域探测$([ "$OPT_MCP" = 1 ] && printf '、AWS MCP 代理安装')（完成后显示日志）"
  ensure_node
  install_pi
  local region target
  bg_wait region "等待后台任务：Bedrock 区域探测…" || die "Bedrock 区域探测失败（见上方输出）"
  target="$(bg_output region)"
  # 「模型<TAB>区域」：主模型不可用时探测结果可能是备用模型
  PI_BEDROCK_MODEL="${target%%$'\t'*}"
  region="${target#*$'\t'}"
  is_valid_model_id "$PI_BEDROCK_MODEL" || die "区域探测返回了非法模型 ID: $PI_BEDROCK_MODEL"
  [ -z "$region" ] || is_valid_region "$region" || die "区域探测返回了非法区域: $region"
  PI_ENABLED_MODELS_JSON=""
  if [ "$OPT_FILTER_MODELS" = 1 ]; then
    configure_model_list "${region:-${AWS_REGION:-${AWS_DEFAULT_REGION:-${PI_DEFAULT_AWS_REGION:-us-east-1}}}}" "$SCRIPT_DIR/lib"
  fi
  [ "$OPT_MCP" = 1 ] && join_mcp_install
  install_runtime_files
  write_configuration "$region"
  smoke_test
  print_summary "$region"
}

# 被 source 时（测试）只加载函数，不执行安装
if [ "${BASH_SOURCE[0]}" = "$0" ]; then main "$@"; fi
