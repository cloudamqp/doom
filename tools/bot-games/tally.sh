#!/usr/bin/env bash
# Frags and deaths per bot of a game directory, and per team for JS and
# native bots. JS bots log their own frags and deaths. Native Doom logs
# every frag in the game as "doom: 14, player <killer> fragged player
# <victim>", and its own number as "player <n> of <total>" when it joins.
#   tally.sh <dir> [from]   counts lines after the first one matching <from>
DIR=$1 FROM=${2:-.}
cd "$DIR" || exit 1
mapfile -t players < players
for bot in "${players[@]:1}"; do
  name=${bot#native:}
  lines=$(sed -n "/$FROM/,\$p" "$name.log")
  if [ "$bot" != "$name" ]; then
    read -r frags deaths < <(echo "$lines" | awk '
      /^player [0-9]+ of/ { me = $2 }
      /^doom: 14,/ { k = $4; v = $7; if (k == me && v != me) f++; if (v == me) d++ }
      END { print f + 0, d + 0 }')
    team=native
  else
    frags=$(echo "$lines" | grep -c '^Fragged')
    deaths=$(echo "$lines" | grep -c '^Died')
    team=JS
  fi
  printf '%s %s %s %s\n' "$team" "$name" "$frags" "$deaths"
done | sort -k1,1 -k3,3nr | awk '{ printf "%-7s %-11s %6d frags %6d deaths\n", $1, $2, $3, $4; t[$1] += $3 }
  END { for (k in t) printf "%-7s total %d frags\n", k, t[k] }'
