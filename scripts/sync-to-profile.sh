#!/bin/sh
# 把本目录同步成 profile 里的真实安装副本。
#
# 为什么需要这步：bundle 是以 `link:` 装进 profile 的，Node 解析软链会回到
# 工作区路径，而 DSH 的运行时包解析只覆盖 profile 目录内的模块，插件里的
# `import '@deepseek-ai/dsh-tools'` 因此解析失败，preset 挂载时报
# "never started"。复制成真实目录后，导入落在 profile 内，解析正常。
set -eu
here=$(cd "$(dirname "$0")/.." && pwd)
dst="${HOME}/.dsh/profiles/desktop/node_modules/@local/dsh-learnharness"
mkdir -p "$dst"
rsync -a --delete --exclude node_modules --exclude .git "$here/" "$dst/"
echo "synced $here -> $dst"
