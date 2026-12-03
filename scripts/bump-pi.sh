#!/usr/bin/env bash
# 维护者脚本：把固定的 pi 版本升级到指定版本。
#   1. 从 npm registry 读取该版本的 dist.integrity，并下载 tarball 本地复算 sha512 交叉校验
#   2. 更新 lib/common.sh（PI_VERSION 默认值）、lib/pi.sh（内置完整性哈希）、文档中的版本号
#   3. 运行 npm test 与 npm run lint
# 之后请手动运行端到端测试（会产生少量真实 Bedrock / AWS 只读调用）并审阅 CHANGELOG：
#   npm run test:e2e          # CloudShell 模拟（必做）
#   npm run test:e2e:macos    # 可选
# 用法: bash scripts/bump-pi.sh <版本>   例如 bash scripts/bump-pi.sh 1.7.0
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
PACKAGE="@earendil-works/pi-coding-agent"
VERSION="${1:-}"

die() { printf 'bump-pi: %s\n' "$*" >&2; exit 1; }
[[ "$VERSION" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "用法: bash scripts/bump-pi.sh <x.y.z>（只接受确定的版本号，不接受 latest）"
command -v npm >/dev/null 2>&1 || die "需要 npm"

# shellcheck disable=SC2016 # 匹配 lib/common.sh 中字面的 ${PI_VERSION:=x.y.z}
current="$(sed -n 's/^: "${PI_VERSION:=\([0-9.]*\)}".*/\1/p' "$REPO_ROOT/lib/common.sh")"
[ -n "$current" ] || die "无法从 lib/common.sh 读取当前版本"
[ "$current" != "$VERSION" ] || die "当前已是 $VERSION"

integrity="$(npm view "$PACKAGE@$VERSION" dist.integrity 2>/dev/null)" || die "npm registry 中没有 $PACKAGE@$VERSION"
[[ "$integrity" =~ ^sha512-[A-Za-z0-9+/]+=*$ ]] || die "意外的 integrity: $integrity"

# 下载 tarball 本地复算，确认 registry 元数据与实际内容一致
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
tarball="$(cd "$work" && npm pack "$PACKAGE@$VERSION" --silent --cache "$work/cache" | tail -n1)"
actual="sha512-$(openssl dgst -sha512 -binary "$work/$tarball" | openssl base64 -A)"
[ "$actual" = "$integrity" ] || die "tarball 实际哈希 $actual 与 registry 的 $integrity 不一致"
engines="$(tar -xzOf "$work/$tarball" package/package.json | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(JSON.parse(s).engines?.node??""))')"
printf 'bump-pi: %s %s → %s（integrity 已交叉校验；engines.node %s）\n' "$PACKAGE" "$current" "$VERSION" "${engines:-未声明}"

# 原地替换（保持其余内容不变）
sed -i.bak "s|^: \"\${PI_VERSION:=$current}\"|: \"\${PI_VERSION:=$VERSION}\"|" "$REPO_ROOT/lib/common.sh"
sed -i.bak "s|^    @earendil-works/pi-coding-agent@$current) printf '[^']*' ;;|    @earendil-works/pi-coding-agent@$VERSION) printf '$integrity' ;;|" "$REPO_ROOT/lib/pi.sh"
sed -i.bak "s|pi 版本（默认: $current，|pi 版本（默认: $VERSION，|" "$REPO_ROOT/docs/installation.md"
# 表格行含 |，改用 # 作分隔符
sed -i.bak "s#^| pi \`@earendil-works/pi-coding-agent\` | $current（固定）#| pi \`@earendil-works/pi-coding-agent\` | $VERSION（固定）#" "$REPO_ROOT/docs/security.md"
rm -f "$REPO_ROOT/lib/common.sh.bak" "$REPO_ROOT/lib/pi.sh.bak" "$REPO_ROOT/docs/installation.md.bak" "$REPO_ROOT/docs/security.md.bak"

grep -q "PI_VERSION:=$VERSION}" "$REPO_ROOT/lib/common.sh" || die "lib/common.sh 未更新"
grep -qF "pi-coding-agent@$VERSION) printf '$integrity'" "$REPO_ROOT/lib/pi.sh" || die "lib/pi.sh 未更新"
grep -qF "| $VERSION（固定）" "$REPO_ROOT/docs/security.md" || die "docs/security.md 未更新"

printf 'bump-pi: 已更新文件，运行单元测试与 lint…\n'
if ! (cd "$REPO_ROOT" && npm test >"$work/test.log" 2>&1 && npm run -s lint >>"$work/test.log" 2>&1); then
  tail -n 30 "$work/test.log" >&2
  die "测试或 lint 失败（见上方输出；git diff 查看改动）"
fi
cat <<EOF
bump-pi: 完成。后续步骤：
  1. 审阅上游 CHANGELOG（$current → $VERSION）中的 Breaking Changes 与扩展 API 变化
  2. npm run test:e2e        # CloudShell 模拟端到端（安装 → 对话 → 护栏 → ops-assistant → doctor → 卸载）
  3. git diff 审阅后提交：chore: 升级 pi 到 $VERSION
EOF
