#!/usr/bin/env bash
# Keeps a bot game on doom.lavinmq.com until the epoch in <dir>/deadline.
# A bot is a JS one, or a native one when named native:<name>.
#   run.sh <dir> <title> <host> <guest>...
# <dir> holds the deadline and the logs, one per bot, and optionally:
#   map        the level, E1M1 unless told
#   mode       coop, deathmatch or altdeath, deathmatch unless told
#   monsters   yes or no, no unless told
#   page       the lobby's address, with ?region=<code> for another region
#   broker     for native bots, mqtt[s]://user:pass@host[:port], unless
#              told the page's region's through a bridge, see bridge()
#   botskill   for native bots, 1 to 5, default 5
#   code       the checkout the bots run, this one unless told
# A new game starts when the host or a native bot drops: native Doom can't
# join a game that runs (see doom/src/doom/d_net.c). So it does when a
# co-op level is done: the bots get through few levels, and play this one
# again. A JS guest that drops, or has said nothing for QUIET seconds,
# joins the running game again.
set -u

SITE=https://doom.lavinmq.com
DIR=$1 TITLE=$2
shift 2
BOTS=("$@")
MAP=$(cat "$DIR/map" 2>/dev/null || echo E1M1)
MODE=$(cat "$DIR/mode" 2>/dev/null || echo deathmatch)
MONSTERS=$(cat "$DIR/monsters" 2>/dev/null || echo no)
PAGE=$(cat "$DIR/page" 2>/dev/null || echo "$SITE/")
BOTSKILL=$(cat "$DIR/botskill" 2>/dev/null || echo 5)
TOOLS=$(cd "$(dirname "$0")" && pwd)
CODE=$(cat "$DIR/code" 2>/dev/null || (cd "$TOOLS/../.." && pwd))
NATIVE=$CODE/doom/build/native/doomq-bot
# A guest whose log stays still this long is stuck or hung
QUIET=${QUIET:-600}
cd "$CODE" || exit 1

deadline=$(cat "$DIR/deadline")
pids=()
bridge_pid=""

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
      curl -fsS --compressed -o "web/$f.$$" "$SITE/$f" && mv "web/$f.$$" "web/$f" || return 1
    fi
  done
}

# Native bots speak MQTT over TCP, which the site's brokers take only as
# WebSocket: a bridge of the game's own carries it to the page's region's
# broker, and BROKER is set to it
bridge() {
  local region base url rest port
  region=$(echo "$PAGE" | grep -o 'region=[a-z]*' | cut -d= -f2)
  base=${PAGE%%\?*}
  url=$(curl -fsS "${base%/}/js/config.js" | grep -o "\"${region:-[a-z]*}\": \"wss\?://[^\"]*" | head -1 | cut -d'"' -f4)
  [ -n "$url" ] || return 1
  # The bots log in with the address's user, the bridge needs none
  rest=${url#*://}
  node "$TOOLS/bridge.mjs" 0 "${url%%://*}://${rest#*@}" > "$DIR/bridge.out" 2>&1 &
  bridge_pid=$!
  for _ in $(seq 50); do
    port=$(sed -n 's/^bridge: 127.0.0.1:\([0-9]*\) .*/\1/p' "$DIR/bridge.out")
    [ -n "$port" ] && break
    sleep 0.1
  done
  BROKER="mqtt://${rest%%@*}@127.0.0.1:$port"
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
bridge_pid=""
}
trap 'stop_all; kill "$bridge_pid" 2>/dev/null; exit 0' TERM INT

# The name bot i plays and logs under, and whether it is native
name() { echo "${BOTS[$1]#native:}"; }
native() { [ "${BOTS[$1]}" != "$(name "$1")" ]; }
HOST_LOG=$DIR/$(name 0).log

# Starts bot i as pids[i]: the host when 0, else a guest that joins the
# game as it runs
play() {
  local name log
  name=$(name "$1")
  log=$DIR/$name.log
  if native "$1"; then
    local role=(-connect 1)
    if [ "$1" = 0 ]; then
      role=(-server -title "$TITLE" -nodes "${#BOTS[@]}" -dropin -skill 3 -warp "${MAP:1:1}" "${MAP:3:1}")
      [ "$MODE" != coop ] && role+=("-$MODE")
      [ "$MONSTERS" != yes ] && role+=(-nomonsters)
    fi
    # Doom writes its settings to the working directory
    mkdir -p "$DIR/run/$name"
    (cd "$DIR/run/$name" && exec "$NATIVE" -iwad "$CODE/web/freedoom1.wad" -broker "$BROKER" \
      -game "$game" -pet "$name" -bot "$BOTSKILL" "${role[@]}") >> "$log" 2>&1 &
  elif [ "$1" = 0 ]; then
    local monsters=(--no-monsters)
    [ "$MONSTERS" = yes ] && monsters=()
    node bin/bot.js --host --players "${#BOTS[@]}" --mode "$MODE" "${monsters[@]}" --map "$MAP" \
      --name "$name" --title "$TITLE" "$PAGE" >> "$log" 2>&1 &
  else
    local sep='?'
    [[ "$PAGE" == *\?* ]] && sep='&'
    node bin/bot.js --name "$name" "$PAGE${sep}game=$game" >> "$log" 2>&1 &
  fi
  pids[$1]=$!
}

for i in "${!BOTS[@]}"; do touch "$DIR/$(name "$i").log"; done

while [ "$(date +%s)" -lt "$deadline" ]; do
  stop_all
  sync_build || { log "could not reach $SITE"; sleep 30; continue; }
  if [ -f "$DIR/broker" ]; then
    BROKER=$(cat "$DIR/broker")
  elif [[ " ${BOTS[*]}" == *" native:"* ]] && ! kill -0 "$bridge_pid" 2>/dev/null; then
    bridge || { log "found no broker for native bots"; sleep 30; continue; }
  fi

  # Logs are kept across games, this game's lines come after these
  seen=$(wc -l < "$HOST_LOG")
  # A native host is told the game's id, a JS one makes one up
  game=""
  native 0 && game=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
  play 0
  for _ in $(seq 100); do
    [ -n "$game" ] && break
    game=$(tail -n +$((seen + 1)) "$HOST_LOG" | grep -o "game [0-9a-f]\{12\}" | cut -d' ' -f2)
    sleep 0.2
  done
  if [ -z "$game" ]; then log "host did not start: $(tail -n +$((seen + 1)) "$HOST_LOG" | tail -1)"; sleep 10; continue; fi
  log "game $game on $MAP"

  for ((i = 1; i < ${#BOTS[@]}; i++)); do
    sleep 1.5
    play "$i"
  done

  while [ "$(date +%s)" -lt "$deadline" ]; do
    kill -0 "${pids[0]}" 2>/dev/null || { log "host ended, starting over"; continue 2; }
    if [ "$MODE" = coop ] && tail -n +$((seen + 1)) "$HOST_LOG" | grep -q '^Finished'; then
      log "level done, starting over"
      continue 2
    fi
    for ((i = 1; i < ${#BOTS[@]}; i++)); do
      pid=${pids[$i]}
      quiet=$(( $(date +%s) - $(stat -c %Y "$DIR/$(name "$i").log") ))
      if native "$i" && { ! kill -0 "$pid" 2>/dev/null || [ "$quiet" -ge "$QUIET" ]; }; then
        log "$(name "$i") (native) ended or went quiet, starting over"
        continue 3
      elif ! kill -0 "$pid" 2>/dev/null; then
        log "$(name "$i") ended, joining again"
        play "$i"
      elif [ "$quiet" -ge "$QUIET" ]; then
        log "$(name "$i") quiet for ${quiet}s, joining again"
        stop "$pid"
        play "$i"
      fi
    done
    sleep 5
  done
done

log "time is up"
stop_all
kill "$bridge_pid" 2>/dev/null
