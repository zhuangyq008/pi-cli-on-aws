#!/usr/bin/env bats
# pi-bedrock-update 与 install-args：curl 桩模拟 GitHub（API / 归档 / raw），install.sh 桩记录收到的参数与环境
load helpers

SHA_NEW=1111111111111111111111111111111111111111
SHA_OLD=2222222222222222222222222222222222222222

# 生成一份 pi-cli-on-aws 源码（GitHub 归档格式：顶层目录 pi-cli-on-aws-<sha>/），install.sh 桩写 $INSTALL_LOG
make_archive() {
  local out="$1" pin="${2:-1.7.0}" top="$SANDBOX/archive-src/pi-cli-on-aws-$SHA_NEW"
  rm -rf "$SANDBOX/archive-src"
  mkdir -p "$top/lib"
  cat >"$top/install.sh" <<'SH'
#!/usr/bin/env bash
# pi-cli-bedrock 安装器（测试桩）
{
  printf 'ARGS:'; printf ' [%s]' "$@"; printf '\n'
  printf 'MODEL=%s\nPROFILE=%s\nREV=%s\nBIN=%s\nSRC=%s\n' "${PI_BEDROCK_MODEL-<unset>}" "${AWS_PROFILE-<unset>}" "${PI_BEDROCK_SRC_REV-<unset>}" "${PI_BIN_DIR-}" "$(cd "$(dirname "$0")" && pwd)"
} >>"$INSTALL_LOG"
SH
  printf ': "${PI_VERSION:=%s}"\n' "$pin" >"$top/lib/common.sh"
  [ "${3:-}" = symlink ] && ln -s /etc/passwd "$top/lib/evil"
  tar -czf "$out" -C "$SANDBOX/archive-src" "pi-cli-on-aws-$SHA_NEW"
}

setup() {
  setup_sandbox
  export INSTALL_LOG="$SANDBOX/install.log" CURL_LOG="$SANDBOX/curl.log"
  local h="$PI_BEDROCK_HOME"
  mkdir -p "$h/lib" "$h/npm-global/lib/node_modules/@earendil-works/pi-coding-agent"
  cp "$REPO_ROOT/lib/"{common,config}.sh "$h/lib/"
  # 与真实 pi 的 package.json 一样使用 tab 缩进
  printf '{\n\t"name": "@earendil-works/pi-coding-agent",\n\t"version": "1.5.2"\n}\n' >"$h/npm-global/lib/node_modules/@earendil-works/pi-coding-agent/package.json"
  source "$REPO_ROOT/lib/config.sh"
  write_env_file "$h/env" "PI_BEDROCK_MODEL=global.moonshotai.kimi-k3.1" "PI_BEDROCK_SRC_REV=$SHA_OLD" "PI_AWS_PROFILE=pi-bedrock" \
    "PI_BIN_DIR=$PI_BIN_DIR" "PI_CODING_AGENT_DIR=$PI_CODING_AGENT_DIR"
  printf '# header\n--thinking\nhigh\n--no-mcp\n' >"$h/install-args"
  make_archive "$SANDBOX/main.tar.gz"
  # curl 桩：按 URL 返回 API sha / 归档 / raw 文件；CURL_FAIL=1 模拟网络不通
  make_stub curl "
printf '%s\n' \"\$*\" >>'$CURL_LOG'
[ \"\${CURL_FAIL:-0}\" = 1 ] && exit 6
out=''; url=''
while [ \$# -gt 0 ]; do case \"\$1\" in -o) out=\"\$2\"; shift 2 ;; -H|--proto|--proto-redir|--max-filesize|--retry) shift 2 ;; -*) shift ;; *) url=\"\$1\"; shift ;; esac; done
case \"\$url\" in
  https://api.github.com/repos/*/commits/*) printf '%s' \"\${API_SHA:-$SHA_NEW}\" ;;
  https://github.com/*/archive/*.tar.gz) cat \"\${ARCHIVE:-$SANDBOX/main.tar.gz}\" >\"\$out\" ;;
  https://raw.githubusercontent.com/*/lib/common.sh) printf ': \"\${PI_VERSION:=1.8.0}\"\n' ;;
  *) exit 22 ;;
esac"
  make_stub aws 'exit "${AWS_FAIL:-0}"'
  export PATH="$STUB_BIN:$PATH"
  UPDATE="$SANDBOX/pi-bedrock-update"
  sed "s|__PI_BEDROCK_HOME__|$h|" "$REPO_ROOT/bin/pi-bedrock-update" >"$UPDATE"
  chmod +x "$UPDATE"
  HOME_DIR="$h"
  unset PI_BEDROCK_HOME AWS_PROFILE AWS_EXECUTION_ENV
}
teardown() { teardown_sandbox; }

# run_tty ANSWER CMD...：在伪终端中运行（stdin / stderr 为 TTY），ANSWER 作为键盘输入；兼容 util-linux 与 BSD script
run_tty() {
  local answer="$1" cmd
  shift
  cmd="$(printf '%q ' "$@")"
  if script --version 2>/dev/null | grep -q util-linux; then
    run bash -c "printf '%s\n' \"\$1\" | script -qec \"\$2\" /dev/null" _ "$answer" "$cmd"
  else
    run bash -c "printf '%s\n' \"\$1\" | script -q /dev/null bash -c \"\$2\"" _ "$answer" "$cmd"
  fi
}

@test "update: 下载最新提交的归档，用保存的选项 + 命令行选项运行新版本 install.sh" {
  run "$UPDATE" --yes --model global.anthropic.claude-sonnet-5-5 </dev/null
  echo "$output"
  [ "$status" -eq 0 ]
  grep -q "https://api.github.com/repos/zhuangyq008/pi-cli-on-aws/commits/main" "$CURL_LOG"
  grep -q "https://github.com/zhuangyq008/pi-cli-on-aws/archive/$SHA_NEW.tar.gz" "$CURL_LOG"
  grep -q -- "--proto =https --proto-redir =https" "$CURL_LOG"
  grep -qx 'ARGS: \[--thinking\] \[high\] \[--no-mcp\] \[--model\] \[global.anthropic.claude-sonnet-5-5\]' "$INSTALL_LOG"
  grep -qx "REV=$SHA_NEW" "$INSTALL_LOG"
  [[ "$output" == *"当前 1.5.2 → 新源码固定 1.7.0"* ]]
  # 临时源码目录已清理
  [ -z "$(find "$HOME_DIR" -maxdepth 1 -name '.update.*')" ]
}

@test "update: 不把 env 文件中的模型传给 install.sh（新版本默认值才能生效），但传递 profile 与安装路径" {
  run "$UPDATE" --yes </dev/null
  [ "$status" -eq 0 ]
  grep -qx 'MODEL=<unset>' "$INSTALL_LOG"
  grep -qx 'PROFILE=pi-bedrock' "$INSTALL_LOG"
  grep -qx "BIN=$PI_BIN_DIR" "$INSTALL_LOG"
}

@test "update --reset-args: 不复用保存的选项" {
  run "$UPDATE" --yes --reset-args --skills full </dev/null
  [ "$status" -eq 0 ]
  grep -qx 'ARGS: \[--skills\] \[full\]' "$INSTALL_LOG"
}

@test "update: 保存的 --pi-version 与新固定版本不同时警告；--forget 去掉该选项及其值" {
  printf -- '--pi-version\n1.5.2\n--no-mcp\n' >"$HOME_DIR/install-args"
  run "$UPDATE" --yes </dev/null
  [ "$status" -eq 0 ]
  [[ "$output" == *"保存的选项中有 --pi-version 1.5.2"* ]]
  : >"$INSTALL_LOG"
  run "$UPDATE" --yes --forget --pi-version </dev/null
  [ "$status" -eq 0 ]
  grep -qx 'ARGS: \[--no-mcp\]' "$INSTALL_LOG"
  [[ "$output" != *"保存的选项中有 --pi-version"* ]]
}

@test "update: install-args 含非法内容或 --help 时拒绝，且不联网、不运行 install.sh" {
  printf -- '--model\n$(touch /tmp/pwned-update)\n' >"$HOME_DIR/install-args"
  run "$UPDATE" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"非法内容"* ]]
  printf -- '--help\n' >"$HOME_DIR/install-args"
  run "$UPDATE" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"非法选项"* ]]
  [ ! -e "$INSTALL_LOG" ] && [ ! -e "$CURL_LOG" ] && [ ! -e /tmp/pwned-update ]
}

@test "update --check: 显示变更链接与新的固定 pi 版本，不下载归档、不运行安装" {
  run "$UPDATE" --check
  echo "$output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"有新版本 2222222 → 1111111"* ]]
  [[ "$output" == *"compare/$SHA_OLD...$SHA_NEW"* ]]
  [[ "$output" == *"最新版本固定的 pi：1.8.0"* ]]
  [[ "$output" == *"pi 1.5.2"* ]]
  ! grep -q '/archive/' "$CURL_LOG"
  [ ! -e "$INSTALL_LOG" ]
  API_SHA="$SHA_OLD" run "$UPDATE" --check
  [[ "$output" == *"本工具已是最新"* ]]
}

@test "update --check: 网络不通时给出提示并正常退出（不静默中止）" {
  CURL_FAIL=1 run "$UPDATE" --check
  echo "$output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"无法查询"* ]]
}

@test "update: 网络不通或 API 返回非法 sha 时失败，不运行 install.sh" {
  CURL_FAIL=1 run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"无法查询"* ]]
  API_SHA="not-a-sha; rm -rf /" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]
  [ ! -e "$INSTALL_LOG" ]
}

@test "update: 归档不是本项目源码或包含符号链接时拒绝，并清理临时目录" {
  mkdir -p "$SANDBOX/evil/x"
  printf 'echo hi\n' >"$SANDBOX/evil/x/install.sh"
  tar -czf "$SANDBOX/evil.tar.gz" -C "$SANDBOX/evil" x
  ARCHIVE="$SANDBOX/evil.tar.gz" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"不是 pi-cli-on-aws 源码"* ]]
  make_archive "$SANDBOX/link.tar.gz" 1.7.0 symlink
  ARCHIVE="$SANDBOX/link.tar.gz" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"链接或特殊文件"* ]]
  # 硬链接同样拒绝（解压前检查清单）
  make_archive "$SANDBOX/plain.tar.gz"
  ln "$SANDBOX/archive-src/pi-cli-on-aws-$SHA_NEW/install.sh" "$SANDBOX/archive-src/pi-cli-on-aws-$SHA_NEW/lib/hard"
  tar -czf "$SANDBOX/hard.tar.gz" -C "$SANDBOX/archive-src" "pi-cli-on-aws-$SHA_NEW"
  ARCHIVE="$SANDBOX/hard.tar.gz" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"链接或特殊文件"* ]]
  [ ! -e "$INSTALL_LOG" ]
  [ -z "$(find "$HOME_DIR" -maxdepth 1 -name '.update.*')" ]
}

@test "update: 清单很大且第一个条目就是链接时也会拒绝（pipefail + grep -q 回归）" {
  local top="$SANDBOX/big/pi-cli-on-aws-$SHA_NEW"
  make_archive "$SANDBOX/tmp.tar.gz"
  mkdir -p "$SANDBOX/big" && cp -R "$SANDBOX/archive-src/pi-cli-on-aws-$SHA_NEW" "$SANDBOX/big/"
  mkdir -p "$top/pad"
  local i
  for i in $(seq 1 3000); do : >"$top/pad/file-with-a-long-name-to-fill-the-pipe-buffer-$i"; done
  ln -s /etc/passwd "$SANDBOX/big/aaa-link"
  # 链接作为第一个成员，其后是超过管道缓冲区的大量条目
  tar -czf "$SANDBOX/big.tar.gz" -C "$SANDBOX/big" aaa-link "pi-cli-on-aws-$SHA_NEW"
  ARCHIVE="$SANDBOX/big.tar.gz" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"链接或特殊文件"* ]]
  [ ! -e "$INSTALL_LOG" ]
}

@test "update --check: 不依赖保存的选项（install-args 损坏时仍可检查）" {
  printf -- '--model\n$(id)\n' >"$HOME_DIR/install-args"
  run "$UPDATE" --check
  [ "$status" -eq 0 ]
  [[ "$output" == *"有新版本"* ]]
}

@test "update: 拒绝非 GitHub 的仓库地址与带 .. 的分支" {
  PI_BEDROCK_REPO_URL="https://evil.example.com/x/y" run "$UPDATE" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"非法的 PI_BEDROCK_REPO_URL"* ]]
  PI_BEDROCK_REPO_BRANCH="../../x" run "$UPDATE" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"非法的 PI_BEDROCK_REPO_BRANCH"* ]]
}

@test "update --source: 仅限交互式终端且总是确认（--yes 无效），确认后使用本地源码、不联网" {
  make_archive "$SANDBOX/local.tar.gz" 1.9.0
  mkdir -p "$SANDBOX/local" && tar -xzf "$SANDBOX/local.tar.gz" -C "$SANDBOX/local"
  local dir="$SANDBOX/local/pi-cli-on-aws-$SHA_NEW"
  # 非交互（如 agent 的 bash 工具）：即使 --yes 也拒绝
  run "$UPDATE" --source "$dir" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"必须在交互式终端中运行"* ]]
  [ ! -e "$INSTALL_LOG" ]
  # 交互式终端中回答 n：取消
  run_tty n "$UPDATE" --source "$dir" --yes
  [ "$status" -ne 0 ]; [[ "$output" == *"已取消"* ]]
  [ ! -e "$INSTALL_LOG" ]
  # 回答 y：安装
  run_tty y "$UPDATE" --source "$dir"
  echo "$output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"非默认来源"* ]]
  [ ! -e "$CURL_LOG" ]
  grep -qx 'REV=<unset>' "$INSTALL_LOG"
  [[ "$output" == *"新源码固定 1.9.0"* ]]
  run "$UPDATE" --source "$SANDBOX" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"不是 pi-cli-on-aws 源码目录"* ]]
}

@test "update: 非交互环境必须显式 --yes；交互式终端中确认后安装" {
  run "$UPDATE" </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"需要显式给出 --yes"* ]]
  ! grep -q '/archive/' "$CURL_LOG"
  run_tty n "$UPDATE"
  [ "$status" -ne 0 ]; [[ "$output" == *"已取消"* ]]
  [ ! -e "$INSTALL_LOG" ]
  run_tty y "$UPDATE"
  echo "$output"
  [ "$status" -eq 0 ]
  [[ "$output" == *"compare/$SHA_OLD...$SHA_NEW"* ]]
  grep -qx "REV=$SHA_NEW" "$INSTALL_LOG"
}

@test "update: 覆盖仓库 / 分支只在交互式终端中可用并总是确认" {
  PI_BEDROCK_REPO_URL="https://github.com/someone/fork" run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"必须在交互式终端中运行"* ]]
  PI_BEDROCK_REPO_BRANCH=dev run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"必须在交互式终端中运行"* ]]
  [ ! -e "$INSTALL_LOG" ]
  PI_BEDROCK_REPO_URL="https://github.com/someone/fork" run_tty y "$UPDATE" --yes
  [ "$status" -eq 0 ]
  [[ "$output" == *"非默认来源"*"someone/fork"* ]]
  grep -q "https://github.com/someone/fork/archive/$SHA_NEW.tar.gz" "$CURL_LOG"
}

@test "update: 本地凭证无效时提示 pi-bedrock-login，不下载、不安装；CloudShell 跳过检查" {
  AWS_FAIL=255 run "$UPDATE" --yes </dev/null
  [ "$status" -ne 0 ]; [[ "$output" == *"pi-bedrock-login"* ]]
  [ ! -e "$INSTALL_LOG" ]
  AWS_FAIL=255 AWS_EXECUTION_ENV=CloudShell run "$UPDATE" --yes </dev/null
  [ "$status" -eq 0 ]
}

# ---------- install.sh：记录显式选项、源码提交、沿用源区域 ----------
@test "install.sh write_install_args: 规范化记录显式选项（同名取最后一次，--no-skills 记为 --skills none）" {
  export PI_BEDROCK_HOME="$HOME_DIR"
  source "$REPO_ROOT/install.sh"
  parse_args --model a.b.c --no-mcp --model x.y.z --no-skills --fallback-models "" --thinking low
  write_install_args
  run grep -v '^#' "$PI_BEDROCK_HOME/install-args"
  [ "$output" = $'--model\nx.y.z\n--no-mcp\n--skills\nnone\n--fallback-models\nnone\n--thinking\nlow' ]
  [ "$(stat -c %a "$PI_BEDROCK_HOME/install-args" 2>/dev/null || stat -f %Lp "$PI_BEDROCK_HOME/install-args")" = 600 ]
  parse_args
  REMEMBER_KEYS=() REMEMBER_VALS=()
  write_install_args
  [ -z "$(grep -v '^#' "$PI_BEDROCK_HOME/install-args")" ]
}

@test "install.sh source_revision: 优先使用传入的提交，其次读取源码目录的 git HEAD，非法值忽略" {
  export PI_BEDROCK_HOME="$HOME_DIR"
  source "$REPO_ROOT/install.sh"
  PI_BEDROCK_SRC_REV="$SHA_NEW"; [ "$(source_revision)" = "$SHA_NEW" ]
  PI_BEDROCK_SRC_REV="bad"; SCRIPT_DIR="$SANDBOX/nogit"; mkdir -p "$SCRIPT_DIR"; [ -z "$(source_revision)" ]
  unset PI_BEDROCK_SRC_REV
  SCRIPT_DIR="$SANDBOX/repo"; mkdir -p "$SCRIPT_DIR"
  git -C "$SCRIPT_DIR" init -q && git -C "$SCRIPT_DIR" -c user.email=t@t -c user.name=t commit -q --allow-empty -m x
  [ "$(source_revision)" = "$(git -C "$SCRIPT_DIR" rev-parse HEAD)" ]
}

@test "install.sh previous_bedrock_region: 读取上次固定的源区域，非法值忽略" {
  export PI_BEDROCK_HOME="$HOME_DIR"
  source "$REPO_ROOT/install.sh"
  write_env_file "$PI_BEDROCK_HOME/env" PI_BEDROCK_REGION=ap-southeast-1
  [ "$(previous_bedrock_region)" = ap-southeast-1 ]
  printf 'PI_BEDROCK_REGION=evil;id\n' >"$PI_BEDROCK_HOME/env"
  [ -z "$(previous_bedrock_region)" ]
  rm -f "$PI_BEDROCK_HOME/env"
  [ -z "$(previous_bedrock_region)" ]
}
