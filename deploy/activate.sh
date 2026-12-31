#!/usr/bin/env bash
# Runs on the VM. Unpacks a finished release beside the running one, switches to it, and goes back to the
# previous one if the API does not answer. Nothing is installed or built here.
#
#   activate.sh <commit> <sha256 of incoming/release.tar.gz>
#   activate.sh --rollback        go back to the previous release by hand
#
# ~/evosense-client-web-api       holds .env, and the version from before releases existed. Keep it.
# ~/evosense-releases/<commit>    one complete release each; `current` points at the one that runs
#
# Exit codes: 0 new release runs; 1 failed, the previous release still runs or was restored; 2 the API is down.
set -euo pipefail

SERVICE=evosense-client-web-api
APP_DIR="${APP_DIR:-$HOME/evosense-client-web-api}"
RELEASES="${RELEASES:-$HOME/evosense-releases}"
UNIT="${UNIT:-/etc/systemd/system/$SERVICE.service}"
HEALTH_URL="${HEALTH_URL:-http://127.0.0.1:3000/api/overview}"
HEALTH_TRIES="${HEALTH_TRIES:-45}"
HEALTH_PAUSE="${HEALTH_PAUSE:-2}"
KEEP=3

[ -z "${DEPLOY_LOG:-}" ] || exec >"$DEPLOY_LOG" 2>&1
say() { echo "[deploy] $*"; }
fail() { say "FAILED: $*"; exit 1; }

mkdir -p "$RELEASES"
exec 9>"$RELEASES/.lock"
flock -n 9 || fail "another deploy is running"

# Three good answers in a row, so that a server that starts and then crashes does not pass.
# 401 is the normal answer without a sign-in; it is only given after the database was read.
healthy() {
  local good=0 code
  for ((i = 0; i < HEALTH_TRIES; i++)); do
    code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' "$HEALTH_URL" || true)
    if [ "$code" = 401 ] || [ "$code" = 200 ]; then good=$((good + 1)); else good=0; fi
    [ "$good" -ge 3 ] && return 0
    sleep "$HEALTH_PAUSE"
  done
  say "no steady answer from the API (last: $code)"
  return 1
}

# The link is replaced in one step, so `current` never points at nothing.
point_to() { ln -sfn "$2" "$RELEASES/.$1.new" && mv -Tf "$RELEASES/.$1.new" "$RELEASES/$1"; }
restart() { sudo systemctl daemon-reload && sudo systemctl restart "$SERVICE"; }

running="$APP_DIR"
[ ! -L "$RELEASES/current" ] || running=$(readlink -f "$RELEASES/current")
# Left behind when the VM went down before a new release was proven: go back to the one before it, not to that one.
previous="$running"
[ ! -s "$RELEASES/.unproven" ] || previous=$(cat "$RELEASES/.unproven")

if [ "${1:-}" = --rollback ]; then
  [ -L "$RELEASES/previous" ] || fail "there is no previous release"
  target=$(readlink -f "$RELEASES/previous")
  [ -f "$target/services/worker/dist/server.js" ] || fail "$target is not complete"
else
  commit="${1:-}"
  [[ "$commit" =~ ^[0-9a-f]{40}$ ]] || fail "not a commit: '$commit'"
  archive="$RELEASES/incoming/release.tar.gz"
  target="$RELEASES/$commit"

  # Up to the switch below nothing touches the running API.
  [ -f "$APP_DIR/.env" ] || fail "$APP_DIR/.env is missing"
  echo "${2:-}  $archive" | sha256sum -c --status - || fail "the archive did not arrive complete"
  if [ "$target" != "$running" ] && [ "$target" != "$previous" ]; then
    rm -rf "$RELEASES/.unpack"
    mkdir "$RELEASES/.unpack"
    tar -xzf "$archive" -C "$RELEASES/.unpack" || fail "could not unpack"
    [ "$(cat "$RELEASES/.unpack/RELEASE")" = "$commit" ] || fail "the archive is of another commit"
    ln -s "$APP_DIR/.env" "$RELEASES/.unpack/.env"
    rm -rf "$target"
    mv "$RELEASES/.unpack" "$target"
  fi
  rm -f "$archive"
fi

if [ ! -s "$RELEASES/.unproven" ]; then
  [ ! -f "$UNIT" ] || cp "$UNIT" "$RELEASES/.unit.before"
  echo "$previous" > "$RELEASES/.unproven"
fi

switch_to_target() {
  point_to current "$target" || return 1
  if [ -f "$target/evosense-client-web-api.service" ]; then
    sed -e "s|/opt/evosense-client-web-api|$RELEASES/current|g" \
      -e "s|User=ubuntu|User=$(id -un)|g" \
      -e "s|/usr/bin/node|$(command -v node)|g" \
      "$target/evosense-client-web-api.service" | sudo tee "$UNIT" >/dev/null || return 1
  fi
  restart
}

say "switching from $previous to $target"
if switch_to_target && healthy; then
  [ "$target" = "$previous" ] || point_to previous "$previous"
  rm -f "$RELEASES/.unproven"
  say "OK: $target is running"
  # Old releases go, except the running one and the one to go back to.
  { ls -1dt "$RELEASES"/*/ || true; } | sed 's|/$||' | { grep -E '/[0-9a-f]{40}$' || true; } | tail -n +$((KEEP + 1)) | while read -r old; do
    [ "$old" = "$target" ] || [ "$old" = "$previous" ] || rm -rf "$old"
  done
  exit 0
fi

sudo journalctl -u "$SERVICE" --no-pager -n 40 || true
say "the new release does not work; going back to $previous"
point_to current "$previous" || true
[ ! -f "$RELEASES/.unit.before" ] || sudo cp "$RELEASES/.unit.before" "$UNIT" || true
restart || true
if healthy; then
  rm -f "$RELEASES/.unproven"
  say "FAILED: the previous release was restored and is running"
  exit 1
fi
say "FAILED: THE API IS DOWN, the previous release does not answer either"
exit 2
