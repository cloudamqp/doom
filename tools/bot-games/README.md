# Bot games

Keeps bot games running on doom.lavinmq.com for days, open for people to
join. Each game has its own folder under `games/`, which git ignores. The
bots log there too.

    run.sh <dir> <title> <host> <guest>...   one game until its deadline
    ensure.sh                                starts and restarts every game in games/, run it each minute
    tally.sh <dir>                           frags and deaths per bot, and per team
    bridge.mjs <port> <wss://host/mqtt>      MQTT over TCP on localhost, carried over WebSocket

## A game's folder

| File | Contents |
| --- | --- |
| `start`, `deadline` | Epoch seconds: `ensure.sh` starts the game at `start`, `run.sh` stops it at `deadline` |
| `players` | One per line: the title, the host, then the guests. A bot named `native:<name>` is a native bot |
| `map` | The level, E1M1 unless given |
| `mode` | `coop`, `deathmatch` or `altdeath`, deathmatch unless given |
| `monsters` | `yes` or `no`, no unless given |
| `page` | The lobby's address, with `?region=<code>` for another region |
| `broker` | For native bots: `mqtt[s]://user:pass@host[:port]`, the page's region's from the site unless given |
| `botskill` | For native bots: 1 to 5, 5 unless given |
| `code` | The checkout the bots run: this one unless given |

`examples/` holds some, all in Sydney:

| Folder | Game |
| --- | --- |
| `syd` | Deathmatch of four JS bots on E1M7 |
| `coop` | Four JS bots against the monsters of E1M2 |
| `easy`, `hard` | Altdeath of six native bots of skill 1, or 5, on E3M4, or E4M8 |
| `battle` | Altdeath of two JS bots against two native ones on E1M5 |

    mkdir -p games/syd && cp examples/syd/* games/syd/
    date +%s > games/syd/start
    date -d '+1 week' +%s > games/syd/deadline
    while sleep 60; do ./ensure.sh; done

The host and the JS guests run `bin/bot.js`, which needs `npm install`. Native
bots run `doom/build/native/doomq-bot`, built with `make -C doom native`.

## On AWS

`aws/stack.yaml` runs games of `examples/` on a spot instance, an arm64
`t4g.small` unless told. A JS bot takes about 7% of a vCPU and 200 MB, a
native one 3% and 20 MB: `coop`, `easy`, `hard` and `battle` together want
a `t4g.medium`. The instance clones this branch, builds the native bot,
keeps `ensure.sh` going each minute, takes no connections, and terminates
itself an hour after the deadline. Run it in the region nearest the games'
broker, Sydney for `?region=syd`:

    aws cloudformation create-stack --region ap-southeast-2 --stack-name doomq-bots \
      --template-body file://aws/stack.yaml --capabilities CAPABILITY_IAM --parameters \
      'ParameterKey=Games,ParameterValue="coop,easy,hard,battle"' \
      ParameterKey=Hours,ParameterValue=216 ParameterKey=InstanceType,ParameterValue=t4g.medium \
      ParameterKey=VpcId,ParameterValue=<vpc> ParameterKey=SubnetId,ParameterValue=<subnet>

`aws/ssm.sh` runs a command there, the scores for one:

    aws/ssm.sh doomq-bots 'cd /home/doomq/doom/tools/bot-games && ./tally.sh games/hard'

Delete the stack once the games are over, which takes the role and the
security group with it.

## What happens when something drops

- `run.sh` fetches `doom.js`, `doom.wasm` and the WAD from the site when they
  change, because a bot must run the site's exact build.
- If the host or a native bot drops, the game starts over. Native Doom can't
  join a game that is already running.
- A co-op game starts over when its level is done: the JS bots get through
  few levels.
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
