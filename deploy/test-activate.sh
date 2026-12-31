#!/usr/bin/env bash
# Tests activate.sh in a temporary folder with stand-ins for systemd and the API. Touches no real service.
set -euo pipefail
export MSYS=winsymlinks:sys # lets Git Bash on Windows make links
here=$(cd "$(dirname "$0")" && pwd)
T=$(mktemp -d)
trap 'rm -rf "$T"' EXIT
export T APP_DIR="$T/app" RELEASES="$T/releases" UNIT="$T/unit" HEALTH_TRIES=6 HEALTH_PAUSE=0

mkdir -p "$T/bin" "$RELEASES/incoming" "$APP_DIR/services/worker/dist"
stub() { printf '#!/usr/bin/env bash\n%s\n' "$2" > "$T/bin/$1"; chmod +x "$T/bin/$1"; }
stub sudo 'exec "$@"'
stub journalctl 'echo "(service log)"'
stub node ':'
command -v flock >/dev/null || stub flock ':'
# A restart runs whatever folder the installed unit names, as systemd does.
stub systemctl '[ "$1" = restart ] || exit 0
readlink -f "$(sed -n "s/^WorkingDirectory=//p" "$UNIT")" > "$T/running"; echo 0 > "$T/asked"'
# The folder that runs decides the answer: good, broken (never answers), dberror, or crashes (answers once).
stub curl 'n=$(($(cat "$T/asked") + 1)); echo $n > "$T/asked"
case "$(cat "$(cat "$T/running")/behaviour")" in
  good) printf 401 ;; dberror) printf 500 ;;
  crashes) if [ $n = 1 ]; then printf 401; else printf 000; exit 7; fi ;;
  killed) kill -9 $PPID; kill -9 "$(cat "$T/deploy.pid")" ;;
  *) printf 000; exit 7 ;;
esac'
export PATH="$T/bin:$PATH"

echo SECRET=1 > "$APP_DIR/.env"; echo good > "$APP_DIR/behaviour"; touch "$APP_DIR/services/worker/dist/server.js"
sed "s|/opt/evosense-client-web-api|$APP_DIR|" "$here/../evosense-client-web-api.service" > "$UNIT"
cp "$UNIT" "$T/unit.original"
systemctl restart x

commit() { printf "%040d" "$1"; }
pack() { # number, behaviour
  rm -rf "$T/src"; mkdir -p "$T/src/services/worker/dist"
  commit "$1" > "$T/src/RELEASE"; echo "$2" > "$T/src/behaviour"; touch "$T/src/services/worker/dist/server.js"
  cp "$here/../evosense-client-web-api.service" "$T/src/"
  tar -czf "$RELEASES/incoming/release.tar.gz" -C "$T/src" .
  sum=$(sha256sum "$RELEASES/incoming/release.tar.gz" | cut -d' ' -f1)
}
activate() { code=0; bash -c 'echo $$ > "$T/deploy.pid"; exec bash "$@"' _ "$here/activate.sh" "$@" > "$T/out" 2>&1 || code=$?; }
check() { # name, expected exit code, expected running folder
  if [ "$code" = "$2" ] && [ "$(cat "$T/running")" = "$(readlink -f "$3")" ]; then echo "ok   $1"
  else echo "FAIL $1: exit $code, running $(cat "$T/running")"; cat "$T/out"; exit 1; fi
}
r() { echo "$RELEASES/$(commit "$1")"; }

pack 1 broken;  activate "$(commit 1)" "$sum"; check "first deploy is broken: old folder restored" 1 "$APP_DIR"
cmp -s "$UNIT" "$T/unit.original" || { echo "FAIL the old unit file was not restored"; exit 1; }
pack 2 good;    activate "$(commit 2)" "$sum"; check "good deploy runs" 0 "$(r 2)"
[ "$(cat "$(r 2)/.env")" = SECRET=1 ] || { echo "FAIL .env not linked"; exit 1; }
pack 3 crashes; activate "$(commit 3)" "$sum"; check "starts, then crashes: rolled back" 1 "$(r 2)"
pack 4 dberror; activate "$(commit 4)" "$sum"; check "cannot read the database: rolled back" 1 "$(r 2)"
pack 5 good; truncate -s 100 "$RELEASES/incoming/release.tar.gz"
                activate "$(commit 5)" "$sum"; check "upload cut short: running API untouched" 1 "$(r 2)"
activate "not-a-commit" "$sum";                check "bad commit refused" 1 "$(r 2)"
pack 6 killed;  activate "$(commit 6)" "$sum"
[ "$(cat "$T/running")" = "$(readlink -f "$(r 6)")" ] && [ "$code" != 0 ] || { echo "FAIL the kill did not happen"; cat "$T/out"; exit 1; }
pack 7 broken;  activate "$(commit 7)" "$sum"; check "deploy killed, next one broken: last proven release restored" 1 "$(r 2)"
pack 8 good;    activate "$(commit 8)" "$sum"; check "next good deploy runs" 0 "$(r 8)"
activate --rollback;                           check "rollback by hand" 0 "$(r 2)"
for n in 9 10 11 12; do pack $n good; activate "$(commit $n)" "$sum"; check "good deploy $n" 0 "$(r $n)"; done
[ -d "$(r 11)" ] && [ ! -d "$(r 2)" ] || { echo "FAIL old releases not tidied"; exit 1; }
[ "$(cat "$APP_DIR/.env")" = SECRET=1 ] || { echo "FAIL .env was changed"; exit 1; }
echo broken > "$(r 12)/behaviour"; pack 13 broken
                activate "$(commit 13)" "$sum"; check "nothing works: reported as down" 2 "$(r 12)"
echo "all deploy tests passed"
