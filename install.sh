#!/bin/bash
# Copyright (c) 2025-2026 Huawei Technologies Co., Ltd.
# This program is free software: you can redistribute it and/or modify it under the terms and conditions of
# CANN Open Software License Agreement Version 2.0 (the "License").
# Please refer to the License for details. You may not use this file except in compliance with the License.
# THIS SOFTWARE IS PROVIDED ON AN "AS IS" BASIS, WITHOUT WARRANTIES OF ANY KIND, EITHER EXPRESS OR IMPLIED,
# INCLUDING BUT NOT LIMITED TO NON-INFRINGEMENT, MERCHANTABILITY, OR FITNESS FOR A PARTICULAR PURPOSE.
# See LICENSE in the root of the software repository for the full text of the License.
#
# install.sh — standalone cpx installer（源码安装；npm 装法见 README）。
# Idempotent; re-run safe. CPX_BINDIR overrides the wrapper target dir
# (expert/tests: skips PATH/.bashrc modification).
set -e
SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "$0")")" && pwd)"
cd "$SCRIPT_DIR"

# Node.js version check (>= 20.0.0; tsx and the proxy server require it).
NODE_MAJOR=$(node -e "console.log(process.versions.node.split('.')[0])" 2>/dev/null || echo "0")
if [ "$NODE_MAJOR" -lt 20 ]; then
  NODE_VERSION=$(node -v 2>/dev/null || echo "unknown")
  echo "[cpx-install] Node.js $NODE_VERSION is not supported. Requires >= 20.0.0." >&2
  # Try auto-switch via nvm if available (same behavior as insight start.sh)
  if command -v nvm &>/dev/null || [ -s "$HOME/.nvm/nvm.sh" ]; then
    [ -s "$HOME/.nvm/nvm.sh" ] && source "$HOME/.nvm/nvm.sh"
    NVM_LTS=$(nvm ls-remote --lts=20 2>/dev/null | tail -1 | awk '{print $1}')
    if [ -n "$NVM_LTS" ]; then
      echo "[cpx-install] Found nvm — installing Node.js $NVM_LTS..."
      nvm install "$NVM_LTS" && nvm use "$NVM_LTS"
      NODE_MAJOR=$(node -e "console.log(process.versions.node.split('.')[0])")
      if [ "$NODE_MAJOR" -ge 20 ]; then
        echo "[cpx-install] Switched to Node.js $(node -v) ✓"
      else
        echo "[cpx-install] nvm install failed, please run: nvm install 20 && nvm use 20" >&2
        exit 1
      fi
    else
      echo "[cpx-install] nvm found but no Node 20 LTS available. Run: nvm install 20" >&2
      exit 1
    fi
  else
    echo "[cpx-install] No nvm detected. Install Node 20+: https://nodejs.org" >&2
    exit 1
  fi
fi

UPDATE=false
while getopts "u" opt; do
  case $opt in
    u) UPDATE=true ;;
    *) echo "Usage: $0 [-u]  (-u: force dependency update)" >&2; exit 1 ;;
  esac
done

# 1) Dependencies (tsx/fzstd/undici in this repo's node_modules — standalone,
#    the cpx runtime never requires any other project's node_modules).
# Install when missing as well as on explicit updates: covers existing
# checkouts whose node_modules predates a package.json change.
# npm install 失败时如实处理：依赖其实完整（例如 -u 更新时网络抖了一下）就
# 沿用现有 node_modules 继续；依赖不完整则报错退出——此前提示「运行时回退到
# npx tsx」并以 0 退出，但离线时 npx 同样装不到 tsx，装出来的 cpx 根本跑不起来。
deps_complete() {
  node -e '
    const fs = require("fs"), path = require("path");
    const deps = Object.keys(JSON.parse(fs.readFileSync("package.json", "utf8")).dependencies || {});
    const missing = deps.filter((d) => !fs.existsSync(path.join("node_modules", d)));
    if (missing.length) { console.error("missing deps: " + missing.join(" ")); process.exit(1); }
  '
}
PROXY_DEPS_READY=false
if [ -d node_modules ] && npm ls --omit=dev --depth=0 >/dev/null 2>&1; then
  PROXY_DEPS_READY=true
fi
if [ "$UPDATE" = true ] || [ "$PROXY_DEPS_READY" = false ]; then
  echo "[cpx-install] Installing proxy dependencies..."
  if npm install --silent; then
    echo "[cpx-install] proxy deps installed ✓"
  elif [ -x node_modules/.bin/tsx ] && deps_complete; then
    echo "[cpx-install] npm install 失败，但现有 node_modules 已完整——沿用现有依赖继续安装" >&2
  else
    echo "[cpx-install] proxy npm install 失败，且依赖不完整：cpx 无法运行（运行时回退 npx tsx 同样需要联网下载）。请检查网络 / registry（可加 --registry=https://registry.npmmirror.com）后重跑。" >&2
    exit 1
  fi
fi

# 目标位置已有的 `cpx` 是否属于本包（可以安全替换）：
#   · symlink 指向本仓的 cpx-cli（上次本安装器的产物）
#   · symlink 落在 node_modules/{context-cpx,cannbot-proxy}/ 下（npm 装法的同一工具）
#   · 普通文件且内容提到 cpx-cli（更早版本安装器生成的 wrapper 脚本）
# 其余一律视为别的工具，绝不覆盖——机器上装有同名 cpx 时，直接 ln -sfn
# 会把它悄悄换掉。
cpx_owned_by_this_package() {
  local target="$1"
  if [ -L "$target" ]; then
    local resolved
    resolved="$(readlink -f "$target" 2>/dev/null || true)"
    [ "$resolved" = "$SCRIPT_DIR/cpx-cli" ] && return 0
    case "$resolved" in
      */node_modules/context-cpx/*|*/node_modules/cannbot-proxy/*) return 0 ;;
    esac
    return 1
  fi
  if [ -f "$target" ]; then
    grep -q 'cpx-cli' "$target" 2>/dev/null && return 0
    return 1
  fi
  return 0  # 不存在：随便装
}

# 2) Wrapper on PATH: symlink to the in-repo cpx-cli wrapper, which
#    resolves its own location and prefers its own node_modules/.bin/tsx
#    (falls back to npx) — runs with or without insight.
# 候选目录按 /usr/local/bin → ~/.local/bin → ~/bin 取第一个可写、且 `cpx`
# 位置未被别的工具占用的；全部不可用则报错退出，由用户决定（换目录用
# CPX_BINDIR，或自行处理现有文件）。显式 CPX_BINDIR 下遇到别人的 cpx
# 同样不覆盖、直接报错。
BINDIR="${CPX_BINDIR:-}"
if [ -z "$BINDIR" ]; then
  for d in /usr/local/bin "$HOME/.local/bin" "$HOME/bin"; do
    [ -d "$d" ] && [ -w "$d" ] && cpx_owned_by_this_package "$d/cpx" && BINDIR="$d" && break
  done
  if [ -z "$BINDIR" ] && { [ ! -d "$HOME/.local/bin" ] || cpx_owned_by_this_package "$HOME/.local/bin/cpx"; }; then
    BINDIR="$HOME/.local/bin"
    mkdir -p "$BINDIR"
  fi
  if [ -z "$BINDIR" ]; then
    echo "[cpx-install] 未找到可用的安装目录：候选位置上已有不属于本包的 cpx：" >&2
    for d in /usr/local/bin "$HOME/.local/bin" "$HOME/bin"; do
      [ -e "$d/cpx" ] && echo "[cpx-install]   $d/cpx → $(readlink -f "$d/cpx" 2>/dev/null || echo '(普通文件)')" >&2
    done
    echo "[cpx-install] 不覆盖它。请用 CPX_BINDIR=<其他在 PATH 上的目录> 重新运行，或先自行移走现有的 cpx。" >&2
    exit 1
  fi
  case ":$PATH:" in
    *":$BINDIR:"*) ;;
    *)
      if [ -f "$HOME/.bashrc" ]; then
        grep -q "$BINDIR" "$HOME/.bashrc" 2>/dev/null || echo "export PATH=\"$BINDIR:\$PATH\"" >> "$HOME/.bashrc"
        echo "[cpx-install] added $BINDIR to PATH via ~/.bashrc — open a new terminal or: source ~/.bashrc"
      fi
      ;;
  esac
else
  mkdir -p "$BINDIR"
  if [ -e "$BINDIR/cpx" ] && ! cpx_owned_by_this_package "$BINDIR/cpx"; then
    echo "[cpx-install] $BINDIR/cpx 已存在且不属于本包（$(readlink -f "$BINDIR/cpx" 2>/dev/null || echo '普通文件')），不覆盖。" >&2
    echo "[cpx-install] 请换一个目录：CPX_BINDIR=<其他在 PATH 上的目录> $0，或先自行移走现有文件。" >&2
    exit 1
  fi
fi

# Replace any previous artifact owned by this package (old generated script
# or stale symlink). ln -sfn never follows an existing symlink, so the
# tracked repo file cpx-cli is never clobbered (the hazard the old `cat >` had).
chmod +x "$SCRIPT_DIR/cpx-cli"
rm -f "$BINDIR/cpx"
ln -sfn "$SCRIPT_DIR/cpx-cli" "$BINDIR/cpx"
echo "[cpx-install] cpx installed → $BINDIR/cpx ✓"

# 3) Tab 补全开箱即用（best-effort，绝不阻断安装）：与 npm 装法走同一条代码——
#    `cpx completion --install` 按用户环境装配：bash 写用户级 bash-completion
#    自动加载目录，zsh 用户装配 ~/.zfunc + fpath。npm 包不带安装钩子（npm 12 起
#    默认不运行安装脚本），改在用户首次运行 cpx 时自动装配；这里装完立刻装配一次。
if command -v node >/dev/null 2>&1; then
  "$SCRIPT_DIR/cpx-cli" completion --install || true
fi
echo '[cpx-install] 捕获无需 insight；`cpx list` 查看捕获清单，导入走 insight Web UI「Import Session → JSONL」（insight 在运行时捕获退出即自动导入）'
