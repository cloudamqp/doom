# DooMQ

Multiplayer Doom in the browser with LavinMQ as the network: every packet
between players is an MQTT message over WebSocket.

## Run it

    docker compose up --build

Open http://localhost:8080 in two browser windows, create a game in one, join
it from the other, then press Space in the host's waiting room.

## How it works

[Chocolate Doom][1] runs as WebAssembly (based on Cloudflare's [doom-wasm][2]).
Its UDP network layer is replaced by `doom/src/net_mqtt.c`, which hands packets
to `web/js/play.js`. The player who creates a game runs the Doom server in
their tab.

| Topic                            | Retained | Published by                                         |
|----------------------------------|----------|------------------------------------------------------|
| `doomq/lobby/<game>`             | yes      | the host every 5 s: title, mode, map, players, state |
| `doomq/games/<game>/<to>/<from>` | no       | every peer, one Doom packet per message              |
| `doomq/saves/<game>`             | yes      | the host on every save: title, mode, map, players    |
| `doomq/savedata/<game>`          | yes      | the host on every save: the gzipped savegame         |
| `doomq/join/<game>/<peer>`       | no       | the host, for a peer who joins a running game        |
| `doomq/replays/<game>`           | yes      | the host every 30 s: title, mode, map, length        |
| `doomq/replaydata/<game>/<n>`    | yes      | the host every 30 s: 2 minutes of the game, gzipped  |

- The lobby subscribes to `doomq/lobby/+`, retained messages list running games
  to new visitors at once.
- The host connects with a last will that clears its lobby topic, so a crashed
  tab takes its game with it.
- Peers subscribe to `doomq/games/<game>/<self>/+`, the server is peer 1. The
  sender is the last topic level, so payloads are plain Doom packets.
- Doom runs in lockstep at 35 tics per second, about 35 messages per second
  per player and direction. QoS 0 is enough: TCP keeps them in order and Doom
  resends what goes missing.

`web/js/mqtt.js` is a small MQTT 3.1.1 client with just what this needs.

### Regions

Every player's packets go through the broker, so a game plays best on a
broker near its players. `web/js/config.js` can list a broker per region,
each with games, saves and replays of its own. A region goes by the airport
code of a city nearby in addresses, and by its name in the lobby. With more
than one, the lobby connects to every region's broker and lists them all,
with their regions, and new games start in the region picked: the first, or
the one picked last. A game's address carries its region (`?region=ams`), so
everyone who follows it gets to the same broker. Bots go by the address too,
and so does watching all games, which shows a region's and switches to the
others'.

### When the broker restarts

A game carries on, if the broker is back within 8 seconds: Doom drops a peer
it hasn't heard from for 10.

- Every player's client connects again and subscribes as before
  (`web/js/mqtt.js`). The game stands still meanwhile, and Doom sends again
  what went missing.
- A broker that shuts down publishes everyone's last will on its way out. The
  host's clears its listing, so the host announces the game again once it is
  back, and guests give a listing that went away 10 seconds to return.
- A guest that hears nothing from the host for 10 seconds, for its own
  connection or the host's, ends its game and says so: it can't go on
  without the host. A player can join again where the game lets them.
- A guest's will is Doom's disconnect packet to the host. The host holds such
  a packet for a moment before Doom gets it, and forgets it if its own
  connection drops: that was the broker leaving, not the guest
  (`web/js/goodbyes.js`).

Retained messages, the listings and the saves, are kept by LavinMQ across the
restart.

The lobby and the games share `web/index.html`. A game opens in place, so the
download of Doom (31 MB, mostly the Freedoom WAD) that starts with the lobby
carries on, or is already done (`web/js/files.js`).

`web/how.html`, linked from the top of every page, follows one game from the
lobby to the spectators with the MQTT messages each step sends.
`web/why-mqtt.html` makes the longer case for MQTT: how Doom maps onto it, and
what DooMQ uses in MQTT and LavinMQ. Both show live counts from the lobby's
retained messages.

`web/flow.html`, also linked from the top of every page, shows the messages
going through the broker as they go: a map of the broker with every game's
players around it, dots on their way from publisher to subscriber, the rate
of each kind of message over the last minute, each game's share, and the
latest messages. It subscribes to every topic like one more client
(`web/js/flow.js`), so it gets a copy of every Doom packet: each open page
doubles what the broker sends for the games.

Spectators watch games from above, one or all at once, with the scores
(`?watch=<game>`, or `?watch=` for all). The host publishes where the players
and monsters are to `doomq/watch/<game>` nine times a second, read from Doom
by `doom/src/doom/d_watch.c`, and the page draws the maps from the WAD the
way Doom's automap does (`web/js/watch.js`, `web/js/wad.js`).

Spectators can also watch in Doom itself: Spectate, in the lobby, joins as
one of Doom's drones (`-drone`), and Space, a click or F12 switches between
players, in deathmatch too. They all get the game on one topic,
`doomq/games/<game>/0/1`: the host's Doom server publishes each tic there once
and the broker copies it to every spectator. The server doesn't wait for
spectators, so a slow one only falls behind itself. Doom keeps 128 tics
that are yet to run, about 4 seconds: the rest wait in the spectator's
inbox while it catches up. A host can turn spectators off, from above and
in Doom, when creating the game.

For a screen at a booth, spectators can put a QR code over the game, for a
phone to open it with: to spectate, or to play while the game has room, and
to spectate once it hasn't. The QR code buttons choose it, or the address
from the start, `?watch=<game>&qr=play` or `?game=<game>&spectate&qr=spectate`.
F takes the QR code along to full screen. The page draws the code itself
(`web/js/qr.js`, `web/js/invite.js`).

The Stats button shows what goes through the broker for a running game: in
the lobby under the game, over the game for spectators, and each player's
round trip with the scores. It stays on in that browser, and `?stats=on` or
`?stats=off` sets it too. The host counts them in Doom, `D_Stats` in
`doom/src/doom/d_watch.c`: the messages a second and their bytes that it
sends and receives, which are all the players' moves, and each player's
round trip, from a tic the server sends to the player's acknowledgement of
it. They come with the game's listing every five seconds (`web/js/stats.js`).

### Joining a running game

Players can join a game that runs, unless its host unticked Join mid-game.
Spectators can always, unless the host turned them off. Classic Doom can't:
its lockstep only ever runs a game that every peer has had from the first
tic. Doom + Doom II from 2024 replaced that netcode to let players drop in.
DooMQ keeps the lockstep, and gives a newcomer the game as it is:

- Doom's server (`doom/src/net_server.c`, `-dropin`) takes the newcomer at
  the first tic that no one has been sent yet. A player gets a free player
  number, the lowest, also one that someone left. Everyone's Doom gives them
  a marine at that tic, at a spot where it fits (`G_PlayerJoined` in
  `doom/src/doom/g_game.c`).
- The host's Doom saves the game just before that tic runs, and sends it to
  the newcomer on `doomq/join/<game>/<peer>`, gzipped: 4 to 75 KB depending
  on the map, 28 KB on average. Between levels it waits for the next one.
- Meanwhile the newcomer gets the tics like everyone else. It loads the game,
  runs the tics it missed as fast as it can, and plays. Until its first
  moves arrive in time, the server makes up empty ones for it, so the others
  never wait for the newcomer: they see its marine stand still for a moment.
- A savegame wouldn't do: Doom loads one on every peer at once, so it leaves
  out what they all make up the same way, like whom a monster chases, where
  the random numbers are, and in which order things are in the world, which
  decides what a move bumps into first. A newcomer must have it all, or the
  game goes another way on its screen. So it's a snapshot of everything
  (`P_ArchiveSnapshot` in `doom/src/doom/p_saveg.c`).
- Moves travel whole, not as changes to the last ones: the newcomer has no
  last ones. That makes a packet a few bytes bigger.

`-hash` prints a hash of the game every second, the same on every peer that
is in step, and `-snapshottest <tic>` makes the host save the game at a tic
and go on from what it loads. The tests compare the hashes of players who
joined and of those who were there from the start.

The lobby plays Freedoom's E1M1 from the first click or key press until the
game starts, at Doom's music volume. `bin/build.sh` renders it from the WAD
the way the game plays it, with `doom/tools/oplrender.c`, and encodes it with
LAME.

### Saved games

- The host autosaves every 2 minutes, and players can save from Doom's menu.
  The request travels with that player's input, so every player saves the
  same tic. The host shares its copy, each game keeps only its latest save.
- The lobby lists saved games whose game has ended. Resume hosts a new game
  that loads the save on every player's side.
- A savegame records which of the eight player slots were in use. A resumed
  game starts by itself once that many players have joined. The host can
  start it earlier with fewer, and the missing players' marines leave the
  game. More can't join before it starts: Doom would have no marine for
  them. Once it runs, players who join get a new marine, up to that many.
- Saves expire after 24 hours, the lobby deletes expired ones it sees. A
  resumed game's first save replaces the save it was resumed from.
- A save is 17 to 300 KB depending on the map, 120 KB on average across
  Freedoom's 36 maps, and a fifth of that gzipped: up to 60 KB per game.
- Anyone with the credentials can publish a save, so players' browsers stop
  unpacking one at 1 MB (`web/js/gzip.js`): a few KB of gzip can expand to
  gigabytes.
- Doom finds its way around a level with what a save says: which sector a
  door is in, which state a monster is in. It checks those as it reads them
  (`doom/src/doom/p_saveg.c`), and refuses a save that points outside the
  game.
- A save has to be for the map, skill and number of players that the lobby
  showed for it, or it isn't loaded.

### Replays

Games that let spectators watch can be watched again from the lobby's
Replays, for a day after they end, or from the start while they still run.

- The host's Doom records the game (`-recordreplay <dir>`,
  `doom/src/doom/d_replay.c`) in segments of two minutes: a snapshot of the
  game as the segment starts, as for a player who joins, and every player's
  moves from there. A segment plays on its own, so a replay gets anywhere by
  running at most two minutes of the game, which takes a moment.
- Every 30 s the host publishes the segment it's on, gzipped and retained, to
  `doomq/replaydata/<game>/<n>`, then a summary to `doomq/replays/<game>`.
  That's about 50 KB per two minutes of a four player deathmatch, 90 KB with
  eight. Browsers, `bin/bot.js` and native hosts with `-title` all record.
- The viewer subscribes to the segments one at a time, as all at once could
  be more than the 1 MiB a session may queue. Doom plays them as a spectator
  without a network (`-playreplay <dir>`): Space switches players, and the
  page pauses, plays 1 to 8 times as fast, and seeks. A running game's
  replay follows it about 30 s behind.
- Moves are stored as changes to each player's last ones, without the byte
  peers check each other's moves with: the replay fills it in from the game,
  as peers do. A replay comes out the same as the game, tic by tic, and the
  tests compare its hashes with the host's. `-singletics` plays one as fast
  as it goes.
- Replays expire 24 hours after their last segment, the lobby deletes
  expired ones it sees.

## Phones and tablets

On a touch screen Doom fills the screen and is played with the thumbs: the
left half is a stick to move, a drag anywhere else turns, and there are
buttons to fire, use and change weapon. A thumb on Fire aims too. The host
starts the game with Start, in place of Space.

The screen answers Doom with the player's moves each tic, as a bot does
(`web/js/touch.js`), so nothing pretends to be a keyboard or a mouse. The
page keeps the screen awake. Fullscreen is offered where the browser has
it. iPhones don't: there, add the page to the home screen to lose the
browser around it.

## Bots

    bin/bot.js http://localhost:8080/                   # joins the first game that players can join
    bin/bot.js <a game's address>                       # or this one, as copied from the browser
    bin/bot.js --host http://localhost:8080/            # starts a game of its own
    bin/bot.js --host --bots 3 http://localhost:8080/   # with 3 more bots in it
    bin/bot.js --host --start-now --bots 3 --map random http://localhost:8080/
    bin/bot.js --solo E1M1                              # practice alone, as fast as the machine goes

A bot is one more player on the broker: it finds a game in the lobby's
retained listings, subscribes to its own packet topic and publishes its moves
to the host's. It works in co-op games, where it heads for the exit, and in
deathmatches, where it heads for the other marines. Given a page's address it
reads the brokers from the page's `js/config.js`, as browsers do, and looks
for the game in every region, unless the address names one (`?region=`).
`--broker` or `$BROKER_URL` name a broker without a page, `--name` names the
bot and `--verbose` shows what it is up to. Each bot plays one game and exits
when it is over.

With `--host` a bot starts a game instead: it runs Doom's server and lists the
game in the lobby, for people and other bots to join, in the nearest region
(the broker that answers first) unless the address names one. Without a
screen there is no waiting room to press Space in, so the game starts once
`--players` are in, the bot included. `--bots <n>` brings n more bots, each a
process of its own that a crash doesn't take the game with. They have the
names of classic bots, Quake III Arena's and Unreal Tournament's mixed, or
one game's with `--names quake` or `--names unreal`. The game then starts as they are in, unless
`--players` asks for more, and they leave with the host. `--start-now` starts it at once instead, and the
bots join while it runs. Either way there is room for more to join while it runs, up to 8 (4 in co-op),
unless `--no-join-mid-game`. `--mode`, `--map` (`random` for any), `--skill`, `--title`, `--no-monsters`,
`--no-spectators` and `--no-join-mid-game` are the lobby's form. Spectators can watch a bot's game as
any other. It is not saved, so it can't be resumed.

Bots need Node 22 and the build in `web/`, see Development.

It does not look at the screen or press keys. Doom's packets only carry what
each player does, a ticcmd per tic: run, strafe, turn, fire, use. Every player
works out the rest by running the same game, and so does the bot: the same
build of Doom, in Node, without a window (`bot/doom.js`). Each tic Doom asks it
for a ticcmd, and it reads the world from the game: the sectors, the lines and
the things, with whether it has them in sight (`doom/src/doom/b_bot.c`,
`bot/world.js`).

- `bot/nav.js` finds ways on a grid of 16 unit cells, by Doom's own rules for
  where a player fits. Floors and ceilings move, so it takes their heights anew
  every tic.
- `bot/goals.js` picks what to do: get the keys and what it is short of, leave
  by the exit once there is a way to it, and until then press the switches and
  cross the lines it has tried the least, and go where it has not been. It
  knows the map, as players who have run it often do, but not what the
  switches do.
- `bot/combat.js` picks the enemy, the weapon, where to aim and where to stand.
  Zombies first, as their shots can't be dodged. Missiles are dodged, and sent
  to where a moving target will be.
- `bot/steer.js` turns that into ticcmds. A ticcmd turns by any angle at once,
  so the bot never misses its aim, and it runs forward and sideways together as
  speedrunners do, 41% faster than forward alone.
- `bot/brain.js` puts it together, opens doors, rides lifts and gets unstuck.

It plays by a player's limits: the game clamps its pushes to a running
player's, and it only knows what the game tells every player's machine.

Alone, it leaves Freedoom's E1M1 after 37 seconds, and gets through five of the
36 maps: E1M1, E1M2, E1M4, E1M8 and E3M1. On the others it runs out of ideas
or of health, and is glad of human company.

## Native bots

There is a second bot, written in C inside Doom: Doom built as a plain
program without screen, sound or Node (`doom/native/`, 800 KB, about 17 MB
of memory), that plays deathmatches by itself and connects to the broker
over TCP. It comes in five skills, and a service of them keeps the lobby
populated. Host a game in the browser, then
send a bot into its waiting room before you start it:

    bin/native-bot.sh http://localhost:8080/?game=5f0c2a9be113&host   # or just the id
    bin/native-bot.sh 5f0c2a9be113 5 Cyber                            # skill 1-5, name

Or let bots join by themselves: the form for new games has Bots and Bot
skill, and the host's listing in the lobby carries them. A bot service
watches the lobby and sends that many bots into every waiting game that
asks for them, each a process of its own. Start it next to the broker:

    doom/build/native/doomq-bot -iwad web/freedoom1.wad -lobby -broker mqtt://user:pass@host:port

It runs at most 16 bots at a time, 3 per game. Without it, the two fields
do nothing. A bot leaves when the host does.

With `-arena 2`, the service also keeps a game of 2 bots waiting in the
lobby, the "Bot arena", so there is always someone to play with. It starts
10 seconds after the first player joined, lasts 10 minutes or until the
last player left, and the next one is put up as soon as it starts.
Players can join it while it runs too.
`-arenaskill` sets the skill of its bots, 3 unless told. The levels are
ones that the bots know well.

A game that a bot hosts has spectators like any other: Spectate before it
starts, to see it in Doom through a player's eyes, or Watch from above once
it runs.

`docker compose up` starts the service as `bots`. For a broker elsewhere,
run its image on a machine close to the broker, since every packet of a bot
goes through it:

    docker build --target bots -t doomq-bots .
    docker run -d --restart unless-stopped doomq-bots mqtts://user:pass@broker.example.com -arena 2

The URL is the one in `web/js/config.js` with `mqtts://` for `wss://` and
without `/mqtt`.

Set `BROKER_URL=mqtt://user:pass@host:port` for another broker than the one
of `docker compose`, or `mqtts://` for one with TLS, port 8883 unless told.
Its certificate has to be one that the system trusts for that host name.
The script builds the bot with `make -C doom native`, which needs a C
compiler, OpenSSL (3 or newer) and zlib, found with pkg-config, and
`web/freedoom1.wad` from `bin/build.sh`.

The bot (`doom/src/doom/b_native.c`) decides the player's input each tic in
place of keyboard and mouse, the rest of the game is the same as in the
browser, so the players stay in step. The same code is in the Wasm build,
`-bot <skill>` turns it on.

- It fights the players it sees, from within 1024 units: Doom aims up and
  down by itself only that far.
- Skill 1 to 5 sets how fast it turns, how soon it fires, how far off it
  aims, and from 3 up whether it sidesteps. From 4 it picks its weapon for
  the distance and aims rockets and plasma ahead of a moving player.
- From skill 2, it goes for the weapons it has not got, and for health
  when it is low.
- With none in sight it goes to where it last saw one, and otherwise from
  one deathmatch start to another.
- It finds its way with the level's BSP tree: the leaves are areas without
  walls inside, `b_map.c` works out where players can cross from one to the
  next (doors, lifts, teleporters, steps of 24 units at most, room for a
  player 32 wide), and `b_nav.c` finds the shortest route over them. When
  floors and ceilings move, it works that out again.
- A crossing that it got stuck at for 7 seconds is avoided from then on.

It knows some levels better than others. Freedoom's levels are made for one
player, with parts that open by switches the bot knows nothing of.
`-routes` prints how many of the routes between deathmatch starts it finds:
all of them on E3M4, E3M9, E4M6 and E4M8, most on E1M1, E1M5, E4M1 and
E4M4, and few or none on a third of the levels. `-bottrace` prints what the
bot is up to, once a second:

    doom/build/native/doomq-bot -iwad web/freedoom1.wad -bot 3 -routes -bottrace -deathmatch -warp 3 4

To work on the bot, let bots play each other in one process, without a
network and as fast as it goes: `-sim` takes a skill for each, and a
5 minute deathmatch is over in a quarter of a second. The same `-seed`
gives the same game again.

    doom/build/native/doomq-bot -iwad web/freedoom1.wad -sim 5,1 -seed 7 -simtime 300 -deathmatch -warp 3 4
    doom: 16, player 1 skill 5 frags 70 deaths 10
    doom: 16, player 2 skill 1 frags 10 deaths 70

A bot can take on new code while it plays. Started with
`-botlib doom/build/native/bot.so`, it plays with the bot in that library
and loads it anew whenever the file changes: edit `b_*.c`, run
`make -C doom botlib`, and the bots in a game have the change within a
second. That is safe in the middle of a game, since a bot only makes its
player's input. What it had in mind is gone with the old code, it finds its
way around the level again. Changes to the rest of Doom need a new start.

To see whether a change to the bot is for the better, make it depend on
`bot->trial` and let a bot with it play one without, `-trial 1` or
`-trial 2`, over many seeds and levels. Changes that looked right have lost
that way, like fighting back at monsters.

    make -C doom test    # unit tests of the bot's own logic
    node --test test/native.test.js test/native-bot.test.js

## Development

    docker compose up -d lavinmq         # broker, MQTT over WebSocket on :15672
    bin/build.sh                         # doom.js, doom.wasm, freedoom1.wad into web/
    python3 -m http.server -d web 8080

`bin/build.sh` installs what it needs: build tools with apt-get, and
Emscripten in `~/emsdk` unless `emcc` is already on `PATH`, as in the
[emsdk image][4].

    npm install
    npm test    # needs the broker and the web app on :8080, and a display
                # for the hidden tab test, e.g. xvfb-run npm test

`test/bot.test.js` only needs the build, and what a bot does on a map shows
with `bin/bot.js --solo E1M3 --verbose`.

Add `?broker=wss://user:pass@host/mqtt` to the lobby URL to use another broker.
`brokerFromAddress` in `web/js/config.js` allows that. The config written for
a real broker leaves it out, see below.

## Production

Set up the broker with an administrator's AMQP URL:

    node bin/configure-broker.js amqps://admin:secret@broker.example.com

Or a broker per region, by its code and the name the lobby shows, the first
where players start:

    node bin/configure-broker.js ams:Amsterdam=amqps://admin:secret@ams.example.com syd:Sydney=amqps://admin:secret@syd.example.com

It writes the `wss://` URLs for the web app to `web/js/config.js`, after
checking that MQTT over WebSocket works with each. Then build the image and
host it anywhere, or set the URL when the container starts with
`-e BROKER_URL=wss://...`. Serving `web/` from another web server, send
`Cache-Control: no-cache`: without it, browsers may mix cached files from
an old deploy with new ones. The script expects the HTTP API at `https://host`
for `amqps://` and `http://host:15672` for `amqp://`.

Either way the config no longer lets `?broker=` in an address pick the
broker: with it, a link to your site could take players to anyone's broker.

A deploy that writes its commit hash to `commit.txt` next to `index.html`
gets the code to the open lobbies: they check it every minute, and load
again once it changes, unless someone is filling in a field. So do pages
watching games. Games carry on with the code they started with.

Every player gets the credentials, so the setup limits what they allow:

- A `doomq` vhost of its own, with at most 500 connections.
- A `doomq` user that can only use MQTT, on DooMQ's topic patterns only.
  Other topics are dropped.
- A policy that drops the oldest messages once 1 MB is queued for a client
  that stopped reading.

Every run sets this up in place: running games and saves stay. Without
`DOOMQ_PASSWORD`, it also sets a new random password, so give it the same
one on every run to keep the web app's URLs the same.

`--reset` starts over: it deletes and recreates the vhost on every broker,
which ends running games and clears all saves, along with anything someone
stored there. Run it daily or weekly to clear out abuse:

    DOOMQ_PASSWORD=... node bin/configure-broker.js --reset amqps://admin:secret@broker.example.com

LavinMQ has no limit on retained messages, so between resets, someone with the
credentials can fill the disk with retained messages on topics like
`doomq/saves/<anything>`. Two broker settings bound that:

- `[mqtt] max_packet_size = 262144` caps every message at 256 KB, four times
  the biggest gzipped save.
- `[main] free_disk_min` sets how much free disk LavinMQ keeps, it refuses
  publishes below that. Without it, the floor is three segments (24 MB).

They can also publish listings and saves for games that don't exist. The
pages keep track of 100 games and 100 saves, and show 24 games to spectators
at once, so a flood of them doesn't grow a player's tab without end. It still
hides the real games until the next reset.

## Limitations

- Hidden tabs keep playing: browsers stop animation frames there and throttle
  timers, so a Web Worker's timer runs the game instead. Browsers that suspend
  background tabs entirely, like on phones, pause the game for everyone, and
  after 10 s that player is dropped, or the game ends if it was the host.
- A broker that is away for more than 8 seconds ends its games.
- 8 players at most in deathmatch, 4 in co-op, bots included: co-op maps
  have four player starts.
- Native bots can't join a game that runs: the game is too big for their
  MQTT client. They can host one that players join.
- Sound starts on the first click or key press.

## License

DooMQ is MIT licensed, see `LICENSE`, except for two parts under the GNU
General Public License, version 2:

- `doom/` is Doom itself: [Chocolate Doom][1] by way of [doom-wasm][2], with
  DooMQ's changes. See `doom/COPYING.md`.
- The bot, `bot/` and `bin/bot.js`, which plays by what it knows of Doom's
  insides. See `bot/LICENSE`.

The game as built into `web/` has Doom in it, `doom.js` and `doom.wasm`, and
so goes out under the GPL as a whole.

The game data is [Freedoom][3] (BSD), downloaded at build time. Its license
is served with it, as `web/freedoom-COPYING.txt`. The fonts in `web/fonts/`
come with theirs (OFL).

[1]: https://www.chocolate-doom.org
[2]: https://github.com/cloudflare/doom-wasm
[3]: https://freedoom.github.io
[4]: https://hub.docker.com/r/emscripten/emsdk
