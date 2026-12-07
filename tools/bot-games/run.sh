#!/usr/bin/env bash
# Keeps a no-monsters bot deathmatch on doom.lavinmq.com until the epoch
# in <dir>/deadline. The host is a JS bot; guests are JS bots, or native
# ones when named native:<name>.
#   run.sh <dir> <title> <host> <guest>...
# <dir> holds the deadline and the logs, one per bot, and optionally:
#   map        the level, E1M1 unless told
#   page       the lobby's address, with ?region=<code> for another region
#   broker     for native bots, mqtt://user:pass@host:port
#   botskill   for native bots, 1 to 5, default 5
#   code       the checkout the bots run, this one unless told
# A new game starts when the host or a native bot drops: native Doom can't
# join a game that runs (see doom/src/doom/d_net.c). A JS guest that drops,
# or has said nothing for QUIET seconds, joins the running game again.
set -u

SITE=https://doom.lavinmq.com
DIR=$1 TITLE=$2 HOST=$3
shift 3
GUESTS=("$@")
PLAYERS=$(( ${#GUESTS[@]} + 1 ))
MAP=$(cat "$DIR/map" 2>/dev/null || echo E1M1)
PAGE=$(cat "$DIR/page" 2>/dev/null || echo "$SITE/")
BOTSKILL=$(cat "$DIR/botskill" 2>/dev/null || echo 5)
CODE=$(cat "$DIR/code" 2>/dev/null || (cd "$(dirname "$0")/../.." && pwd))
NATIVE=$CODE/doom/build/native/doomq-bot
# A guest whose log stays still this long is stuck or hung
QUIET=${QUIET:-600}
cd "$CODE" || exit 1

deadline=$(cat "$DIR/deadline")
pids=()

log() { echo "$(date -u +%H:%M:%S) $*" >> "$DIR/supervisor.log"; }

# The bots must run the site's exact build, or they fall out of step. Only
# fetched while no game of the other supervisors uses it would be nicer,
# but node has read the files by the time a game runs.
sync_build() {
  local remote want have
  remote=$(curl -fsS "$SITE/files.json") || return 1
  for f in doom.js doom.wasm freedoom1.wad; do
    want=$(echo "$remote" | grep -o "\"$f\": {[^}]*}" | grep -o '"hash": "[0-9a-f]*"' | cut -d'"' -f4)
    have=$(sha256sum "web/$f" | cut -c1-16)
    if [ "$want" != "$have" ]; then
      log "fetching new $f"
      curl -fsS --compressed -o "web/$f.part" "$SITE/$f" && mv "web/$f.part" "web/$f" || return 1
    fi
  done
}

# Ends a bot, also one that is stuck
stop() {
  kill "$1" 2>/dev/null
  for _ in 1 2 3 4 5; do kill -0 "$1" 2>/dev/null || return; sleep 1; done
  kill -9 "$1" 2>/dev/null
}

stop_all() {
  for pid in "${pids[@]}"; do kill "$pid" 2>/dev/null; done
  pids=()
}
trap 'stop_all; exit 0' TERM INT

# The name a guest plays and logs under
name() { echo "${GUESTS[$1]#native:}"; }

# Starts guest i, joining the game as it runs, as pids[i + 1]
join() {
  local name
  name=$(name "$1")
  if [ "${GUESTS[$1]}" != "$name" ]; then
    # Doom writes its settings to the working directory
    mkdir -p "$DIR/run/$name"
    (cd "$DIR/run/$name" && exec "$NATIVE" -iwad "$CODE/web/freedoom1.wad" -broker "$(cat "$DIR/broker")" \
      -game "$game" -connect 1 -pet "$name" -bot "$BOTSKILL") >> "$DIR/$name.log" 2>&1 &
  else
    local sep='?'
    [[ "$PAGE" == *\?* ]] && sep='&'
    node bin/bot.js --name "$name" "$PAGE${sep}game=$game" >> "$DIR/$name.log" 2>&1 &
  fi
  pids[$1 + 1]=$!
}

while [ "$(date +%s)" -lt "$deadline" ]; do
  stop_all
  sync_build || { log "could not reach $SITE"; sleep 30; continue; }

  # Logs are kept across games, the new game's id comes after this line
  touch "$DIR/$HOST.log"
  seen=$(wc -l < "$DIR/$HOST.log")
  node bin/bot.js --host --players "$PLAYERS" --mode deathmatch --no-monsters --map "$MAP" \
    --name "$HOST" --title "$TITLE" "$PAGE" >> "$DIR/$HOST.log" 2>&1 &
  pids=($!)

  game=""
  for _ in $(seq 100); do
    game=$(tail -n +$((seen + 1)) "$DIR/$HOST.log" | grep -o "game [0-9a-f]\{12\}" | cut -d' ' -f2)
    [ -n "$game" ] && break
    sleep 0.2
  done
  if [ -z "$game" ]; then log "host did not start: $(tail -n +$((seen + 1)) "$DIR/$HOST.log" | tail -1)"; sleep 10; continue; fi
  log "game $game on $MAP"

  for i in "${!GUESTS[@]}"; do
    join "$i"
    sleep 1.5
  done

  while [ "$(date +%s)" -lt "$deadline" ]; do
    kill -0 "${pids[0]}" 2>/dev/null || { log "host ended, starting over"; continue 2; }
    for i in "${!GUESTS[@]}"; do
      pid=${pids[$((i + 1))]}
      quiet=$(( $(date +%s) - $(stat -c %Y "$DIR/$(name "$i").log") ))
      if [ "${GUESTS[$i]}" != "$(name "$i")" ] && { ! kill -0 "$pid" 2>/dev/null || [ "$quiet" -ge "$QUIET" ]; }; then
        log "$(name "$i") (native) ended or went quiet, starting over"
        continue 3
      elif ! kill -0 "$pid" 2>/dev/null; then
        log "$(name "$i") ended, joining again"
        join "$i"
      elif [ "$quiet" -ge "$QUIET" ]; then
        log "$(name "$i") quiet for ${quiet}s, joining again"
        stop "$pid"
        join "$i"
      fi
    done
    sleep 5
  done
done

log "time is up"
stop_all
