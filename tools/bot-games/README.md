# Bot games

Keeps bot deathmatches running on doom.lavinmq.com for days, open for
people to join. Each game has its own folder under `games/`, which git
ignores. The bots log there too.

    run.sh <dir> <title> <host> <guest>...   one game until its deadline
    ensure.sh                                starts and restarts every game in games/, run it each minute
    tally.sh <dir>                           frags and deaths per bot, and per team
    bridge.mjs <port> <wss://host/mqtt>      MQTT over TCP on localhost, carried over WebSocket

## A game's folder

| File | Contents |
| --- | --- |
| `start`, `deadline` | Epoch seconds: `ensure.sh` starts the game at `start`, `run.sh` stops it at `deadline` |
| `players` | One per line: the title, the host, then the guests. A guest named `native:<name>` is a native bot |
| `map` | The level, E1M1 unless given |
| `page` | The lobby's address, with `?region=<code>` for another region |
| `broker` | For native bots: `mqtt://user:pass@host:port` |
| `botskill` | For native bots: 1 to 5, 5 unless given |
| `code` | The checkout the bots run: this one unless given |

`examples/` holds two: four JS bots in Sydney, and JS bots against native bots.

    mkdir -p games/syd && cp examples/syd/* games/syd/
    date +%s > games/syd/start
    date -d '+1 week' +%s > games/syd/deadline
    while sleep 60; do ./ensure.sh; done

The host and the JS guests run `bin/bot.js`, which needs `npm install`. Native
bots run `doom/build/native/doomq-bot`, built with `make -C doom native`.

## What happens when something drops

- `run.sh` fetches `doom.js`, `doom.wasm` and the WAD from the site when they
  change, because a bot must run the site's exact build.
- If the host or a native bot drops, the game starts over. Native Doom can't
  join a game that is already running.
- If a JS guest drops, or logs nothing for 600 seconds (`QUIET`), it joins
  the running game again.
- `ensure.sh` starts the game over when none of its bots has logged anything
  for 300 seconds. That means the lockstep is waiting on a packet that never
  comes.
- Scores add up across restarts, because the logs are kept.

## Native bots behind a proxy

Native bots speak MQTT over TCP. If the broker can only be reached on 443, put
its `wss://` address in `bridge.url`. `ensure.sh` then keeps `bridge.mjs`
listening on 127.0.0.1:1884, and the game's `broker` should point there:
`mqtt://user:pass@127.0.0.1:1884`.
