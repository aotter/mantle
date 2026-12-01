#!/usr/bin/env bash
# Rebuild docs/assets/readme/quickstart.gif from a real `npx @aotter/mantle@0.2.2` quickstart.
# The app is ~/my-app. Scratch video stays under /tmp. Needs vhs, ttyd, ffmpeg, Node 22.22+, pnpm 9+, Chrome.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
HERE="$ROOT/docs/assets/readme"
APP="$HOME/my-app"
BUILD=/tmp/mantle-quickstart-gif/out
export BUILD
export PATH="${HOME}/.local/bin:${PATH}"
export MANTLE_RC="$HERE/record-bashrc"
export NPM_CONFIG_UPDATE_NOTIFIER=false
export CI=true
export CHROME=${CHROME:-/usr/bin/google-chrome}
WIDTH=1040
HEIGHT=640

for cmd in vhs ttyd ffmpeg node pnpm npx python3 curl jq; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing $cmd" >&2; exit 1; }
done
[[ -x "$CHROME" ]] || { echo "missing Chrome at $CHROME" >&2; exit 1; }
if [[ -e "$APP" ]]; then
  name=$(node -e 'try{process.stdout.write(require(process.argv[1]).name)}catch{process.exit(1)}' "$APP/package.json" 2>/dev/null || true)
  if [[ -e "$APP" && "$name" != "mantle-app" ]]; then
    echo "~/my-app exists and is not a mantle-app package; refusing to replace it" >&2
    exit 1
  fi
fi

stop_dev() {
  pkill -f "127\\.0\\.0\\.1:8787" >/dev/null 2>&1 || true
}
trap stop_dev EXIT
stop_dev
for _ in $(seq 1 40); do
  curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in || break
  sleep 0.25
done
if curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in; then
  echo "port 8787 is still in use" >&2
  exit 1
fi

rm -rf "$APP" "$BUILD"
mkdir -p "$BUILD" "$HOME"
python3 - "$ROOT/docs/handbook/start/quickstart-worker.md" "$BUILD/tickets.yaml" << 'PY'
import pathlib, sys
source, dest = sys.argv[1:]
text = pathlib.Path(source).read_text()
start = text.index("```yaml\n") + len("```yaml\n")
yaml = text[start:text.index("\n```", start)].strip() + "\n"
for needle in ("kind: Schema", "kind: View", "kind: Procedure", "kind: Trigger", "open-ticket"):
    if needle not in yaml:
        raise SystemExit(f"quickstart yaml missing {needle}")
pathlib.Path(dest).write_text(yaml)
print(f"extracted tickets manifest ({len(yaml.splitlines())} lines)")
PY

run_vhs() {
  (cd "$BUILD" && vhs "$1")
}

echo "recording init"
run_vhs "$HERE/quickstart.tape"
echo "installing"
(cd "$APP" && pnpm install)
cp "$BUILD/tickets.yaml" "$APP/manifests/tickets.yaml"
ffmpeg_rev=$(node -e 'const j=require(process.argv[1]); process.stdout.write(String(j.browsers.find(b => b.name === "ffmpeg").revision))' "$APP/node_modules/playwright-core/browsers.json")
mkdir -p "${HOME}/.cache/ms-playwright/ffmpeg-${ffmpeg_rev}"
ln -sfn "$(command -v ffmpeg)" "${HOME}/.cache/ms-playwright/ffmpeg-${ffmpeg_rev}/ffmpeg-linux"

echo "recording generate, database, and dev"
run_vhs "$HERE/quickstart-build.tape"
grep -q 'CREATE TABLE IF NOT EXISTS "tickets"' "$APP/generated/schema.sql"
grep -q "commands executed successfully" "$APP/db-init.log"
grep -q "Ready on http://127.0.0.1:8787" "$APP/dev.log"
for _ in $(seq 1 40); do
  curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in && break
  sleep 0.25
done
curl -sf -o /dev/null --max-time 2 http://127.0.0.1:8787/admin/sign-in

echo "recording browser"
node "$HERE/record-browser.mjs"
[[ -s "$APP/.demo-cookie" ]]

INSPECTOR_VERSION=2.17.0
grep -q "@modelcontextprotocol/inspector@${INSPECTOR_VERSION}" "$HERE/quickstart-mcp.tape"
echo "warming inspector ${INSPECTOR_VERSION}"
npx --yes "@modelcontextprotocol/inspector@${INSPECTOR_VERSION}" --version
# Session cookies from the Admin sign-in. No spaces, so the typed Cookie header stays one word.
export MANTLE_COOKIE
MANTLE_COOKIE=$(tr -d '\n ' < "$APP/.demo-cookie")
[[ -n "$MANTLE_COOKIE" ]]
echo "recording mcp"
run_vhs "$HERE/quickstart-mcp.tape"

read -r SPLIT_START SPLIT_END < <(python3 - "$BUILD/marks.json" << 'PY'
import json, sys
marks = json.load(open(sys.argv[1]))
print(f"{marks['splitStart']} {marks['splitEnd']}")
PY
)

fit() {
  ffmpeg -y -loglevel error -i "$1" -an \
    -vf "scale=${WIDTH}:${HEIGHT}:force_original_aspect_ratio=decrease,pad=${WIDTH}:${HEIGHT}:(ow-iw)/2:(oh-ih)/2:color=0x1e1e2e,fps=12" \
    -c:v libx264 -pix_fmt yuv420p "$2"
}

echo "trimming browser at ${SPLIT_START}s .. ${SPLIT_END}s"
ffmpeg -y -loglevel error -i "$BUILD/browser.webm" -ss 0 -to "$SPLIT_START" -an \
  -vf "scale=${WIDTH}:${HEIGHT},fps=12" -c:v libx264 -pix_fmt yuv420p "$BUILD/browser-a.mp4"
ffmpeg -y -loglevel error -i "$BUILD/browser.webm" -ss "$SPLIT_END" -an \
  -vf "scale=${WIDTH}:${HEIGHT},fps=12" -c:v libx264 -pix_fmt yuv420p "$BUILD/browser-b.mp4"

fit "$BUILD/terminal.mp4" "$BUILD/01-terminal.mp4"
fit "$BUILD/build.mp4" "$BUILD/02-build.mp4"
fit "$BUILD/browser-a.mp4" "$BUILD/03-browser-a.mp4"
fit "$BUILD/otp.mp4" "$BUILD/04-otp.mp4"
fit "$BUILD/browser-b.mp4" "$BUILD/05-browser-b.mp4"
fit "$BUILD/mcp.mp4" "$BUILD/06-mcp.mp4"

ffmpeg -y -loglevel error -f lavfi -i "color=c=0xF4F7F8:s=${WIDTH}x${HEIGHT}:d=2" \
  -vf "drawtext=fontfile=/usr/share/fonts/truetype/macos/Inter-SemiBold.ttf:text='Schemas   ·   Views   ·   Procedures   ·   Triggers':fontsize=36:fontcolor=0x12343C:x=(w-text_w)/2:y=(h/2)-40,drawtext=fontfile=/usr/share/fonts/truetype/macos/Inter-Medium.ttf:text='https\://github.com/aotter/mantle':fontsize=24:fontcolor=0x0B7285:x=(w-text_w)/2:y=(h/2)+24" \
  -r 12 -pix_fmt yuv420p "$BUILD/07-card.mp4"

python3 - "$BUILD" << 'PY'
import pathlib, sys
build = pathlib.Path(sys.argv[1])
names = [
    "01-terminal.mp4",
    "02-build.mp4",
    "03-browser-a.mp4",
    "04-otp.mp4",
    "05-browser-b.mp4",
    "06-mcp.mp4",
    "07-card.mp4",
]
(build / "concat.txt").write_text("".join(f"file '{build / name}'\n" for name in names))
PY

ffmpeg -y -loglevel error -f concat -safe 0 -i "$BUILD/concat.txt" -c copy "$BUILD/all.mp4"

encode_gif() {
  local fps=$1 colors=$2
  ffmpeg -y -loglevel error -i "$BUILD/all.mp4" \
    -vf "fps=${fps},scale=${WIDTH}:-2:flags=lanczos,palettegen=stats_mode=diff:max_colors=${colors}" \
    "$BUILD/palette.png"
  ffmpeg -y -loglevel error -i "$BUILD/all.mp4" -i "$BUILD/palette.png" \
    -lavfi "fps=${fps},scale=${WIDTH}:-2:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle" \
    -loop 0 "$HERE/quickstart.gif"
  if command -v gifsicle >/dev/null 2>&1; then
    gifsicle -O3 --colors "$colors" -o "$BUILD/quickstart-opt.gif" "$HERE/quickstart.gif"
    mv "$BUILD/quickstart-opt.gif" "$HERE/quickstart.gif"
  fi
}

encode_gif 8 96
bytes=$(wc -c < "$HERE/quickstart.gif")
if (( bytes > 3 * 1024 * 1024 )); then
  echo "gif is ${bytes} bytes; re-encoding smaller"
  encode_gif 6 64
  bytes=$(wc -c < "$HERE/quickstart.gif")
fi
duration=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$BUILD/all.mp4")
echo "quickstart.gif ${bytes} bytes, source duration ${duration}s"
if (( bytes > 3 * 1024 * 1024 )); then
  echo "gif exceeds 3 MB" >&2
  exit 1
fi
python3 - "$duration" << 'PY'
import sys
seconds = float(sys.argv[1])
if seconds > 60.5:
    raise SystemExit(f"duration {seconds:.1f}s is over 60s")
print(f"duration {seconds:.1f}s")
PY
