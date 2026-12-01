#!/usr/bin/env bash
# Rebuild docs/assets/readme/quickstart.gif from a real `npx @aotter/mantle@0.2.2` quickstart.
# Needs vhs, ttyd, ffmpeg, Node 22.22+, pnpm 9+, and Chrome. No Cloudflare login: local D1 only.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
HERE="$ROOT/docs/assets/readme"
WORK=${WORK:-/tmp/mantle-quickstart-gif}
case "$WORK" in
  /tmp/*) ;;
  *) echo "WORK must be under /tmp (got $WORK)" >&2; exit 1 ;;
esac
export WORK
export PATH="${HOME}/.local/bin:${PATH}"
export NPM_CONFIG_UPDATE_NOTIFIER=false
export CI=true
export CHROME=${CHROME:-/usr/bin/google-chrome}
BUILD="$WORK/build"
export BUILD
export TICKETS_YAML="$WORK/tickets.yaml"

for cmd in vhs ttyd ffmpeg node pnpm npx python3 curl; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "missing $cmd" >&2; exit 1; }
done
[[ -x "$CHROME" ]] || { echo "missing Chrome at $CHROME" >&2; exit 1; }

stop_dev() {
  # Match wrangler.js and workerd. `wrangler dev` does not match `wrangler.js dev`.
  pkill -f "127\\.0\\.0\\.1:8787" >/dev/null 2>&1 || true
}
trap stop_dev EXIT
stop_dev
for _ in $(seq 1 40); do
  if ! curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in; then
    break
  fi
  sleep 0.25
done
if curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in; then
  echo "port 8787 is still in use" >&2
  exit 1
fi

rm -rf "$WORK/my-app" "$BUILD"
mkdir -p "$BUILD" "$WORK"
python3 - "$ROOT/docs/handbook/start/quickstart-worker.md" "$TICKETS_YAML" << 'PY'
import pathlib, sys
source, dest = sys.argv[1:]
text = pathlib.Path(source).read_text()
start = text.index("```yaml\n") + len("```yaml\n")
yaml = text[start:text.index("\n```", start)].strip() + "\n"
for needle in ("kind: Schema", "kind: View", "kind: Procedure", "kind: Trigger", "open-ticket"):
    if needle not in yaml:
        raise SystemExit(f"quickstart yaml missing {needle}")
pathlib.Path(dest).write_text(yaml)
print(f"extracted {dest} ({len(yaml)} bytes)")
PY

echo "recording init"
(cd "$BUILD" && vhs "$HERE/quickstart.tape")
echo "installing"
(cd "$WORK/my-app" && pnpm install)
# Playwright records video with its own ffmpeg build. The system binary is the same tool.
ffmpeg_rev=$(node -e 'const j=require(process.argv[1]); process.stdout.write(String(j.browsers.find(b => b.name === "ffmpeg").revision))' "$WORK/my-app/node_modules/playwright-core/browsers.json")
mkdir -p "${HOME}/.cache/ms-playwright/ffmpeg-${ffmpeg_rev}"
ln -sfn "$(command -v ffmpeg)" "${HOME}/.cache/ms-playwright/ffmpeg-${ffmpeg_rev}/ffmpeg-linux"
echo "recording generate, database, and dev"
(cd "$BUILD" && vhs "$HERE/quickstart-build.tape")
grep -q "commands executed successfully" "$WORK/my-app/db-init.log"
grep -q "Ready on" "$WORK/my-app/dev.log"
for _ in $(seq 1 40); do
  if curl -sf -o /dev/null --max-time 1 http://127.0.0.1:8787/admin/sign-in; then
    break
  fi
  sleep 0.25
done
curl -sf -o /dev/null --max-time 2 http://127.0.0.1:8787/admin/sign-in

echo "recording browser"
node "$HERE/record-browser.mjs"

echo "recording help and describe"
(cd "$BUILD" && vhs "$HERE/quickstart-help.tape")

read -r SPLIT_START SPLIT_END < <(python3 - "$BUILD/marks.json" << 'PY'
import json, sys
marks = json.load(open(sys.argv[1]))
print(f"{marks['splitStart']} {marks['splitEnd']}")
PY
)

fit() {
  ffmpeg -y -loglevel error -i "$1" -an \
    -vf "scale=1200:800:force_original_aspect_ratio=decrease,pad=1200:800:(ow-iw)/2:(oh-ih)/2:color=0x1e1e2e,fps=12" \
    -c:v libx264 -pix_fmt yuv420p "$2"
}

echo "trimming browser at ${SPLIT_START}s .. ${SPLIT_END}s"
ffmpeg -y -loglevel error -i "$BUILD/browser.webm" -ss 0 -to "$SPLIT_START" -an \
  -vf "scale=1200:800,fps=12" -c:v libx264 -pix_fmt yuv420p "$BUILD/browser-a-raw.mp4"
ffmpeg -y -loglevel error -i "$BUILD/browser.webm" -ss "$SPLIT_END" -an \
  -vf "scale=1200:800,fps=12" -c:v libx264 -pix_fmt yuv420p "$BUILD/browser-b-raw.mp4"

fit "$BUILD/terminal.mp4" "$BUILD/01-terminal.mp4"
fit "$BUILD/build.mp4" "$BUILD/01b-build.mp4"
fit "$BUILD/browser-a-raw.mp4" "$BUILD/02-browser-a.mp4"
fit "$BUILD/otp.mp4" "$BUILD/03-otp.mp4"
fit "$BUILD/browser-b-raw.mp4" "$BUILD/04-browser-b.mp4"
fit "$BUILD/help.mp4" "$BUILD/05-help.mp4"

ffmpeg -y -loglevel error -f lavfi -i "color=c=0xF4F7F8:s=1200x800:d=2" \
  -vf "drawtext=fontfile=/usr/share/fonts/truetype/macos/Inter-SemiBold.ttf:text='Schemas   ·   Views   ·   Procedures   ·   Triggers':fontsize=40:fontcolor=0x12343C:x=(w-text_w)/2:y=(h/2)-48,drawtext=fontfile=/usr/share/fonts/truetype/macos/Inter-Medium.ttf:text='https\://github.com/aotter/mantle':fontsize=26:fontcolor=0x0B7285:x=(w-text_w)/2:y=(h/2)+28" \
  -r 12 -pix_fmt yuv420p "$BUILD/06-card.mp4"

python3 - "$BUILD" << 'PY'
import pathlib, sys
build = pathlib.Path(sys.argv[1])
names = [
    "01-terminal.mp4",
    "01b-build.mp4",
    "02-browser-a.mp4",
    "03-otp.mp4",
    "04-browser-b.mp4",
    "05-help.mp4",
    "06-card.mp4",
]
(build / "concat.txt").write_text("".join(f"file '{build / name}'\n" for name in names))
PY

ffmpeg -y -loglevel error -f concat -safe 0 -i "$BUILD/concat.txt" -c copy "$BUILD/all.mp4"

encode_gif() {
  local fps=$1 width=$2 colors=$3
  ffmpeg -y -loglevel error -i "$BUILD/all.mp4" \
    -vf "fps=${fps},scale=${width}:-2:flags=lanczos,palettegen=stats_mode=diff:max_colors=${colors}" \
    "$BUILD/palette.png"
  ffmpeg -y -loglevel error -i "$BUILD/all.mp4" -i "$BUILD/palette.png" \
    -lavfi "fps=${fps},scale=${width}:-2:flags=lanczos[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle" \
    -loop 0 "$HERE/quickstart.gif"
}

encode_gif 8 960 128
bytes=$(wc -c < "$HERE/quickstart.gif")
if (( bytes > 3 * 1024 * 1024 )); then
  echo "gif is ${bytes} bytes; re-encoding smaller"
  encode_gif 6 800 80
  bytes=$(wc -c < "$HERE/quickstart.gif")
fi
duration=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$BUILD/all.mp4")
echo "quickstart.gif ${bytes} bytes, source duration ${duration}s"
if (( bytes > 3 * 1024 * 1024 )); then
  echo "gif exceeds 3 MB" >&2
  exit 1
fi
