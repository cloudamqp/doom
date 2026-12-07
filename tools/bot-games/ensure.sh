#!/usr/bin/env bash
# Starts the supervisors of the games whose start time has come, unless they
# run or their deadline has passed. Each game is a directory under games/
# with start, deadline (epochs) and players (title, host, guests, a line).
# A game whose bots have logged nothing for STALL seconds has stalled: its
# lockstep waits on a packet that never comes. It is started over.
DM=$(cd "$(dirname "$0")" && pwd)
STALL=300
now=$(date +%s)

shopt -s nullglob
for dir in "$DM"/games/*/; do
  dir=${dir%/}
  name=$(basename "$dir")
  if [ "$now" -lt "$(cat "$dir/start")" ]; then echo "$name: not yet"; continue; fi
  if [ "$now" -ge "$(cat "$dir/deadline")" ]; then echo "$name: over"; continue; fi
  if pgrep -f "run.sh $dir " >/dev/null; then
    newest=$(stat -c %Y "$dir"/*.log | sort -n | tail -1)
    if [ $((now - newest)) -lt "$STALL" ]; then echo "$name: running"; continue; fi
    echo "$(date -u +%H:%M:%S) stalled since $(date -u -d @"$newest" +%H:%M:%S), starting over" >> "$dir/supervisor.log"
    pkill -f "run.sh $dir "
    while pgrep -f "run.sh $dir " >/dev/null; do sleep 1; done
  fi
  mapfile -t args < "$dir/players"
  setsid nohup "$DM/run.sh" "$dir" "${args[@]}" >> "$dir/run.out" 2>&1 < /dev/null &
  echo "$name: started until $(date -u -d @"$(cat "$dir/deadline")")"
done
