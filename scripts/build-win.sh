#!/usr/bin/env bash
# 打包 Windows 免安装版：release/点歌机-win-x64.zip
# 里面带 Windows 版 node.exe，解压后双击「启动点歌机.bat」即可运行。
# 在 macOS / Linux 上运行，需要 curl、unzip、python3、npm。
set -euo pipefail

NODE_VERSION="${NODE_VERSION:-v26.15.1}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
WORK="$ROOT/dist/.build"
OUT_DIR="$WORK/点歌机"
ZIP="$ROOT/release/点歌机-win-x64.zip"
NODE_ZIP="node-$NODE_VERSION-win-x64.zip"
CACHE="$ROOT/dist/.cache"

rm -rf "$WORK" && mkdir -p "$OUT_DIR/app" "$CACHE" "$(dirname "$ZIP")"

# 1) 下载 Windows 版 Node 并校验 SHA256
if [ ! -f "$CACHE/$NODE_ZIP" ]; then
  echo "下载 $NODE_ZIP …"
  curl -fL --retry 3 -o "$CACHE/$NODE_ZIP.part" "https://nodejs.org/dist/$NODE_VERSION/$NODE_ZIP"
  mv "$CACHE/$NODE_ZIP.part" "$CACHE/$NODE_ZIP"
fi
curl -fsSL "https://nodejs.org/dist/$NODE_VERSION/SHASUMS256.txt" -o "$CACHE/SHASUMS256-$NODE_VERSION.txt"
expected="$(grep " $NODE_ZIP\$" "$CACHE/SHASUMS256-$NODE_VERSION.txt" | awk '{print $1}')"
actual="$(shasum -a 256 "$CACHE/$NODE_ZIP" | awk '{print $1}')"
[ -n "$expected" ] && [ "$expected" = "$actual" ] || { echo "Node 安装包校验失败"; rm -f "$CACHE/$NODE_ZIP"; exit 1; }
unzip -q -j "$CACHE/$NODE_ZIP" "node-$NODE_VERSION-win-x64/node.exe" "node-$NODE_VERSION-win-x64/LICENSE" -d "$OUT_DIR/node"

# 2) 程序文件 + 只装运行需要的依赖（都是纯 JS，跨平台通用）
cp -R "$ROOT/server.js" "$ROOT/package.json" "$ROOT/package-lock.json" "$ROOT/lib" "$ROOT/public" "$ROOT/README.md" "$OUT_DIR/app/"
(cd "$OUT_DIR/app" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund --silent)
rm -f "$OUT_DIR/app/package-lock.json"

# 3) 启动脚本（只用 ASCII，避免不同代码页下乱码；中文提示由 node 输出）
python3 - "$OUT_DIR" <<'PY'
import sys, os
out = sys.argv[1]
bat = r'''@echo off
title BiliSong
cd /d "%~dp0"
set "OPEN_BROWSER=1"
set "DATA_DIR=%~dp0data"
"%~dp0node\node.exe" "%~dp0app\server.js"
echo.
pause
'''
with open(os.path.join(out, '启动点歌机.bat'), 'w', newline='\r\n', encoding='ascii') as f:
    f.write(bat)
readme = '''点歌机 Windows 版

1. 把整个文件夹解压到一个普通位置，比如 D:\\点歌机（不要放在 C:\\Program Files 里，那里没有写入权限）。
2. 双击「启动点歌机.bat」，会弹出一个黑色窗口，并自动打开控制台网页。
   黑色窗口要一直开着，关掉它点歌机就停了。
3. OBS 里添加「浏览器」来源，网址填 http://127.0.0.1:5180/overlay?audio=1
   宽 1920 高 1080，勾选「通过 OBS 控制音频」。

登录信息、规则、队列都保存在 data 文件夹里。换电脑或升级新版本时，把 data 文件夹复制过去即可保留登录。

如果 Windows 提示「已保护你的电脑」，点「更多信息」→「仍要运行」。
详细说明见 app\\README.md。
'''
with open(os.path.join(out, '使用说明.txt'), 'w', newline='\r\n', encoding='utf-8-sig') as f:
    f.write(readme)
PY

# 4) 压缩（python zipfile 会给中文文件名打 UTF-8 标记，Windows 10/11 自带解压能正确显示）
rm -f "$ZIP"
python3 - "$WORK" "$ZIP" <<'PY'
import sys, os, zipfile
src, dst = sys.argv[1], sys.argv[2]
with zipfile.ZipFile(dst, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as z:
    for base, dirs, files in os.walk(src):
        dirs.sort()
        for name in sorted(files):
            full = os.path.join(base, name)
            z.write(full, os.path.relpath(full, src))
PY
rm -rf "$WORK"
echo "完成：$ZIP ($(du -h "$ZIP" | cut -f1))"
