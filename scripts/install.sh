#!/usr/bin/env bash
# RSIAgent one-click installer (GitHub source, global command).
#
# curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash
# curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- --mirror https://ghproxy.net/https://github.com
# 先 git clone 了仓库时，可以在仓库里运行：bash scripts/install.sh --local
#
# The installer clones a release tag, then runs `npm install -g` from that local
# checkout. It does not need npmjs login or an npm-published package; npm is
# only used to fetch dependencies and create the global `rsi` command.
set -euo pipefail

REPO_DEFAULT="https://github.com/guaidao2/RSIAgent.git"
VERSION="${RSI_VERSION:-latest}"
MIRROR="${RSI_GIT_MIRROR:-}"
REPO_URL="${RSI_REPO_URL:-}"
PREFIX="${RSI_INSTALL_PREFIX:-}"
KEEP_TEMP=0
LOCAL=0

usage() {
  cat <<'EOF'
用法: install.sh [选项]

选项:
  --version <tag|latest>   安装的版本，默认取最新 GitHub Release tag
  --mirror <prefix|url>    Git 镜像源：
                           - 前缀：https://ghproxy.net/https://github.com
                             （会拼接 /guaidao2/RSIAgent.git）
                           - 或完整仓库 URL（含 .git）
  --repo-url <url>         直接指定完整 Git 仓库地址（优先于 --mirror）
  --local                  用当前源码检出（scripts/ 的上一级目录）打包安装，
                           跳过 GitHub 克隆；--version/--mirror/--repo-url 被忽略
  --prefix <dir>           npm 全局安装前缀；默认用 npm 自己的全局前缀
  --keep-temp              保留临时目录（克隆或打包目录，调试用）
  -h, --help               显示本帮助

环境变量: RSI_VERSION, RSI_GIT_MIRROR, RSI_REPO_URL, RSI_INSTALL_PREFIX
示例:
  curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash
  curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- --mirror https://ghproxy.net/https://github.com
  curl -fsSL https://raw.githubusercontent.com/guaidao2/RSIAgent/main/scripts/install.sh | bash -s -- --version v0.1.1 --prefix "$HOME/.local"
  bash scripts/install.sh --local
EOF
}

die() {
  printf '错误：%s\n' "$*" >&2
  exit 1
}

while [ $# -gt 0 ]; do
  case "$1" in
    --version)
      [ $# -ge 2 ] || die "--version 需要参数"
      VERSION="$2"
      shift 2
      ;;
    --mirror)
      [ $# -ge 2 ] || die "--mirror 需要参数"
      MIRROR="$2"
      shift 2
      ;;
    --repo-url)
      [ $# -ge 2 ] || die "--repo-url 需要参数"
      REPO_URL="$2"
      shift 2
      ;;
    --prefix)
      [ $# -ge 2 ] || die "--prefix 需要参数"
      PREFIX="$2"
      shift 2
      ;;
    --keep-temp)
      KEEP_TEMP=1
      shift
      ;;
    --local)
      LOCAL=1
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "未知参数：$1（用 --help 查看用法）"
      ;;
  esac
done

for cmd in node npm; do
  command -v "$cmd" >/dev/null 2>&1 || die "缺少命令 $cmd；请先安装 Git、Node.js >= 22.20.0 和 npm"
done
if [ "$LOCAL" != "1" ]; then
  command -v git >/dev/null 2>&1 || die "缺少命令 git；请先安装 Git、Node.js >= 22.20.0 和 npm"
fi

node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=20)?0:1)' \
  || die "需要 Node.js >= 22.20.0（当前 $(node --version)）"

if [ "$LOCAL" = "1" ]; then
  # Local mode: use the checkout containing this script. When the script is
  # piped from curl (BASH_SOURCE unreadable), fall back to the current directory.
  local_script="${BASH_SOURCE[0]:-}"
  SRC=""
  if [ -n "$local_script" ] && [ -f "$local_script" ]; then
    local_dir="$(cd "$(dirname "$local_script")" && pwd)"
    SRC="$(cd "$local_dir/.." && pwd)"
  fi
  if [ -z "$SRC" ] || [ ! -f "$SRC/package.json" ]; then
    SRC="$PWD"
  fi
  [ -f "$SRC/package.json" ] || die "--local 需要在已克隆的 RSIAgent 源码目录里运行（找不到 package.json）"
  if ! node -e 'const p=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); process.exit(p.name === "@guaidao2/rsiagent" ? 0 : 1)' "$SRC/package.json"; then
    die "--local 指向的目录不是 RSIAgent 源码：$SRC"
  fi
  printf '使用本地源码：%s\n' "$SRC"
else
  # Interactive mirror choice only when no mirror was supplied and stdout is a TTY.
  # Piped stdin (curl | bash) does not prevent reading the terminal via /dev/tty.
  if [ -z "$REPO_URL" ] && [ -z "$MIRROR" ] && [ -t 1 ] && [ -r /dev/tty ] && [ "${RSI_NONINTERACTIVE:-}" != "1" ]; then
    printf '\n选择 Git 源：\n  1) GitHub 官方（默认）\n  2) 自定义 Git 镜像\n输入 1/2 [1]: ' >/dev/tty
    choice=""
    read -r choice < /dev/tty || true
    if [ "$choice" = "2" ]; then
      printf '输入镜像前缀（如 https://ghproxy.net/https://github.com）或完整仓库 URL：' >/dev/tty
      read -r MIRROR < /dev/tty || true
      [ -n "$MIRROR" ] || die "未输入镜像地址"
    fi
  fi

  if [ -n "$REPO_URL" ]; then
    REPO="$REPO_URL"
  elif [ -n "$MIRROR" ]; then
    case "$MIRROR" in
      *RSIAgent.git|*RSIAgent) REPO="$MIRROR" ;;
      *) REPO="${MIRROR%/}/guaidao2/RSIAgent.git" ;;
    esac
  else
    REPO="$REPO_DEFAULT"
  fi

  if [ "$VERSION" = "latest" ]; then
    VERSION="$(git ls-remote --tags --refs --sort=-v:refname "$REPO" 'v*' 2>/dev/null | sed -n '1s#.*refs/tags/##p')"
    [ -n "$VERSION" ] || die "读不到 $REPO 的版本 tag；请检查网络或使用 --mirror / --repo-url"
  fi
  case "$VERSION" in
    v*) ;;
    *) VERSION="v$VERSION" ;;
  esac
fi

TMP_ROOT="${TMPDIR:-/tmp}"
tmp="$(mktemp -d "${TMP_ROOT%/}/rsiagent-install.XXXXXX")"
cleanup() {
  if [ "$KEEP_TEMP" = "1" ]; then
    printf '保留临时目录：%s\n' "$tmp"
  else
    rm -rf "$tmp"
  fi
}
trap cleanup EXIT

if [ "$LOCAL" != "1" ]; then
  SRC="$tmp/RSIAgent"
  printf '从 %s 克隆 %s ...\n' "$REPO" "$VERSION"
  if ! git clone --depth 1 --branch "$VERSION" "$REPO" "$SRC"; then
    die "克隆失败；可换镜像重试：--mirror https://ghproxy.net/https://github.com，或 --repo-url <完整仓库地址>"
  fi
fi

printf '打包并安装依赖，写入全局命令（npm install -g，无需 npm 登录）...\n'
tarball_name="$(npm pack --silent --pack-destination "$tmp" "$SRC" | tail -n 1)"
tarball="$tmp/$tarball_name"
[ -n "$tarball_name" ] && [ -f "$tarball" ] || die "打包失败（npm pack）"
install_global() {
  if [ -n "$1" ]; then
    npm install -g --omit=dev --no-audit --no-fund --prefix "$1" "$tarball"
  else
    npm install -g --omit=dev --no-audit --no-fund "$tarball"
  fi
}

if ! install_global "$PREFIX"; then
  if [ -z "$PREFIX" ]; then
    printf '默认 npm 全局前缀不可写，改用用户目录 %s/.local ...\n' "$HOME"
    PREFIX="$HOME/.local"
    mkdir -p "$PREFIX"
    install_global "$PREFIX" || die "全局安装失败；请检查 npm 网络（registry）或手动指定 --prefix"
  else
    die "全局安装失败；请检查 npm 网络或 --prefix 的权限"
  fi
fi

BIN=""
if [ -n "$PREFIX" ]; then
  for candidate in "$PREFIX/bin/rsi" "$PREFIX/rsi"; do
    if [ -x "$candidate" ]; then BIN="$candidate"; break; fi
  done
else
  BIN="$(command -v rsi 2>/dev/null || true)"
fi
[ -n "$BIN" ] && [ -x "$BIN" ] || die "安装完成但找不到 rsi 可执行文件；请检查 npm 全局 bin 目录是否在 PATH"

printf '已安装：%s\n' "$BIN"
"$BIN" --version
if ! command -v rsi >/dev/null 2>&1; then
  printf '\n提示：%s 不在 PATH；请把它加入 PATH 后重新打开终端。\n' "$(dirname "$BIN")"
fi
printf '\n下一步：\n  rsi setup\n  rsi tui\n'
