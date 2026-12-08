#!/bin/sh
# Record the actual project QA browser on a private X server inside the project VM.
set -eu
out=$1
shift
if [ -e "$out" ]; then
    echo "Choose an unused recording path" >&2
    exit 2
fi
mkdir -p "$(dirname "$out")"
state=$(mktemp -d "$(dirname "$out")/capture-XXXXXX")
xpid=
encoder=
cleanup() {
    if [ -n "$encoder" ]; then kill -INT "$encoder" 2>/dev/null || true; wait "$encoder" || true; fi
    if [ -n "$xpid" ]; then kill "$xpid" 2>/dev/null || true; wait "$xpid" || true; fi
}
trap cleanup EXIT
Xvfb -displayfd 3 -screen 0 1200x800x24 -nolisten tcp 3>"$state/display" >"$state/x.log" 2>&1 &
xpid=$!
for unused in $(seq 1 100); do
    if [ -s "$state/display" ]; then break; fi
    sleep 0.1
done
test -s "$state/display"
export DISPLAY=:$(cat "$state/display")
export YAHAHA_RECORD_DISPLAY=1
ffmpeg -nostdin -hide_banner -v warning -f x11grab -framerate 10 -video_size 1200x800 -i "$DISPLAY" \
    -c:v libx264 -preset ultrafast -crf 24 -threads 1 -pix_fmt yuv420p -f matroska "$out" >"$state/encoder.log" 2>&1 &
encoder=$!
sleep 1
kill -0 "$encoder"
"$@"
