import { MqttClient } from "./mqtt.js";
import {
  HOST_TIMEOUT,
  MAX_REPLAY_BYTES,
  MODES,
  RECONNECT_FOR,
  SAVE_FORMAT,
  SERVER_ID,
  SPECTATORS,
  brokerUrl,
  canJoin,
  deleteSave,
  doomArgs,
  isGameId,
  isPeerId,
  isSpectator,
  link,
  maxPlayersFor,
  modeArgs,
  newPeerId,
  parseListing,
  parseReplay,
  parseSave,
  publishReplay,
  readReplayHeader,
  readSaveHeader,
  saveMatches,
  setStatus,
  settingsFromQuery,
  topics,
} from "./doomq.js";
import { downloads, watchProgress } from "./files.js";
import { burn } from "./fire.js";
import { GOODBYE, holdGoodbyes } from "./goodbyes.js";
import { gunzip, gzip } from "./gzip.js";
import { chooseInvites, invite } from "./invite.js";
import { showHud, toggleStats } from "./stats.js";
import { stopMusic } from "./music.js";
import { onTouchScreen, touchControls } from "./touch.js";

// Doom peers send a keepalive at least every 2 s
const PRESENCE_WINDOW = 5_000;
const ANNOUNCE_INTERVAL = 5_000;
const AUTOSAVE_INTERVAL = 120_000;
// Doom's settings (volume, keys, mouse, ...), kept between visits
const SETTINGS = ["default.cfg", "doomq.cfg"];
// Every player loads a resumed game from this slot, -loadgame 0
const RESUME_FILE = "saves/doomsav0.dsg";
// Where Doom writes the segments of its replay, and reads them, see
// doom/src/doom/d_replay.c
const REPLAY_DIR = "replay";
const TICRATE = 35;

const $ = (selector) => document.querySelector(selector);
const query = new URLSearchParams(location.search);
const gameId = query.get("game");
const hosting = query.has("host");
const replaying = !hosting && query.has("replay");
const spectating = !hosting && !replaying && query.has("spectate");
const resumeId = query.get("resume");
const playerName = (localStorage.getItem("doomq:name") || "Marine").slice(0, 20);
const peerId = hosting ? SERVER_ID : newPeerId(spectating);

// Spectators get the game itself where they all listen, the rest on their own
const inboxes = [peerId, ...(spectating ? [SPECTATORS] : [])].map((to) => topics.packet(gameId, to, ""));

const inbox = [];
// See goodbyes.js: guests whose goodbye the broker said as it shut down
const goodbyes = holdGoodbyes((packet) => inbox.push(packet));
let hostLeft; // timer, from when the host's listing went away
const lastSeen = new Map(); // peer -> time of its last packet, the host counts players with it
const waiting = new Map(); // topic -> callback for its retained message
const follows = new Map(); // topic -> callback for each of its messages
let error = "The game crashed.";
let listed = null; // the game, as its host lists it

let fire = burn($("#loading .fire"));

// Shown over the screen until Doom draws on it
function loaded() {
  $("#loading").hidden = true;
  fire.stop();
}

// And again while a player who joins a running game gets it
function joining() {
  loading("Joining the game…");
  if (!$("#loading").hidden) return;
  $("#loading").hidden = false;
  fire = burn($("#loading .fire"));
}

function fail(message) {
  $("#message").textContent = message;
  $("#overlay").hidden = false;
  loaded();
  document.exitPointerLock?.();
}

function loading(text, done, total) {
  $("#loading-text").textContent = text;
  const bar = $("#loading progress");
  if (total) Object.assign(bar, { max: total, value: done });
  else bar.removeAttribute("value");
}

const megabytes = (bytes) => `${(bytes / 1e6).toFixed(1)} MB`;

function describe(game) {
  listed = game;
  $("#title").textContent = game.title;
  $("#details").textContent = `${MODES[game.mode]} · ${game.map} · ${game.players}/${game.maxPlayers} players`;
  if (!spectating) return;
  invite($(".screen .invite"), gameId, game);
  showHud($(".screen .hud"), game.stats, { players: true });
}

// The running game, from the host as we join it. Doom loads it from there,
// see LoadSnapshot in doom/src/doom/d_net.c.
async function arrived(payload) {
  try {
    Module.FS.writeFile("join.dsg", await gunzip(payload));
  } catch {
    fail("The game arrived damaged.");
  }
}

function receive(topic, payload) {
  waiting.get(topic)?.(payload);
  follows.get(topic)?.(payload);
  if (replaying) return;
  if (topic === topics.join(gameId, peerId)) {
    arrived(payload);
  } else if (topic === topics.listing(gameId)) {
    // Guests follow the host's listing
    const game = parseListing(payload);
    clearTimeout(hostLeft);
    if (game) describe(game);
    // A broker that restarts clears the listing too, with the host's last
    // will. The host puts it back as soon as it is connected again.
    else hostLeft = setTimeout(fail, HOST_TIMEOUT, "The host left the game.");
  } else {
    const prefix = inboxes.find((inbox) => topic.startsWith(inbox));
    const from = prefix && Number(topic.slice(prefix.length));
    if (!isPeerId(from)) return;
    goodbyes.receive({ from, data: payload });
    if (!isSpectator(from)) lastSeen.set(from, performance.now());
  }
}

// The savegame of a game as described, with that many players. Anyone can
// publish one, so it isn't taken for more than it is.
async function unpack(data, game, players) {
  const save = await gunzip(data).catch(() => null);
  if (!save || !saveMatches(save, game, players)) throw new Error("The saved game is damaged.");
  return save;
}

// The retained message on a topic, or null if there is none
function retained(mqtt, topic, timeout = 5_000) {
  return new Promise((resolve) => {
    const done = (payload) => {
      clearTimeout(timer);
      waiting.delete(topic);
      resolve(payload?.length ? payload : null);
    };
    const timer = setTimeout(done, timeout, null);
    waiting.set(topic, done);
    mqtt.subscribe(topic).catch(() => done(null));
  });
}

async function host(mqtt) {
  let settings = settingsFromQuery(query);
  let maxPlayers = maxPlayersFor(settings.mode);
  let resumedFrom;
  let args = doomArgs(settings);
  const files = {};

  if (resumeId) {
    const [summary, data] = await Promise.all([
      retained(mqtt, topics.save(resumeId)),
      retained(mqtt, topics.saveData(resumeId)),
    ]);
    const save = summary && parseSave(summary);
    if (!save || !data) throw new Error("The saved game is gone.");
    files[RESUME_FILE] = await unpack(data, save, save.players);
    const { title, mode, skill, map, monsters, spectators = true, joinMidGame = true, players } = save;
    settings = { title, mode, skill, map, monsters, spectators, joinMidGame };
    maxPlayers = players;
    resumedFrom = resumeId;
    // Doom starts by itself once as many players as saved have joined.
    // With fewer, the missing players' marines leave the game.
    args = [...modeArgs(settings), "-loadgame", "0", "-nodes", String(players)];
  }
  // Doom records the game for a replay, see doom/src/doom/d_replay.c, when
  // anyone may watch it
  if (settings.spectators) args.push("-recordreplay", REPLAY_DIR);
  const replaySettings = { ...settings, host: playerName };

  let state = "waiting";
  let stats; // what goes through the broker, see D_Stats in doom/src/doom/d_watch.c
  let announcing;
  const players = () => {
    for (const [peer, seen] of lastSeen) {
      if (performance.now() - seen > PRESENCE_WINDOW) lastSeen.delete(peer);
    }
    return 1 + lastSeen.size;
  };
  // Now, and again every few seconds from then on
  const announce = () => {
    clearTimeout(announcing);
    announcing = setTimeout(announce, ANNOUNCE_INTERVAL);
    const game = { ...settings, host: playerName, players: players(), maxPlayers, state, resumedFrom, stats };
    describe(game);
    mqtt.publish(topics.listing(gameId), JSON.stringify(game), { retain: true });
  };

  announce();
  addEventListener("pagehide", () => {
    mqtt.publish(topics.listing(gameId), "", { retain: true });
    mqtt.close();
  });

  return {
    args: ["-server", "-servername", settings.title, ...args],
    // What spectators see from above, see doom/src/doom/d_watch.c and watch.js
    onWatch: settings.spectators ? (watch) => mqtt.publish(topics.watch(gameId), JSON.stringify(watch)) : undefined,
    // The lobby shows them as they come
    onStats(latest) {
      stats = latest;
      announce();
    },
    files,
    hint: resumeId
      ? `The game starts once ${maxPlayers} players have joined, or press Space to start now.`
      : "Press Space in the waiting room once everyone has joined.",
    started() {
      state = "playing";
      announce();
      setInterval(() => Module._G_AutoSave(), AUTOSAVE_INTERVAL);
    },
    // The broker cleared the listing as the connection went
    reconnected: announce,
    replayed: (segment, data) => publishReplay(mqtt, gameId, segment, data, replaySettings),
    // Every player saved the same tic, the host shares its copy
    async saved(data) {
      const header = readSaveHeader(data);
      if (!header) return;
      settings = { ...settings, skill: header.skill, map: header.map };
      const summary = { ...settings, host: playerName, players: header.players, savedAt: Date.now(), format: SAVE_FORMAT };
      mqtt.publish(topics.saveData(gameId), await gzip(data), { retain: true });
      mqtt.publish(topics.save(gameId), JSON.stringify(summary), { retain: true });
      // The resumed game carries on from here
      if (resumedFrom) deleteSave(mqtt, resumedFrom);
      resumedFrom = undefined;
      announce();
    },
  };
}

async function guest(mqtt) {
  const listing = await retained(mqtt, topics.listing(gameId));
  const game = listing && parseListing(listing);
  if (!game) throw new Error("No such game.");
  if (spectating && game.spectators === false) throw new Error("This game's host doesn't let anyone watch.");
  if (!spectating && !canJoin(game)) {
    throw new Error(game.players >= game.maxPlayers ? "The game is full." : "The game has already started.");
  }
  const running = game.state === "playing";

  const files = {};
  // Who joins a running game gets it as it is from the host
  if (game.resumedFrom && !running) {
    const data = await retained(mqtt, topics.saveData(game.resumedFrom));
    if (!data) throw new Error("The saved game is gone.");
    files[RESUME_FILE] = await unpack(data, game, game.maxPlayers);
  }
  if (spectating) {
    return {
      args: ["-connect", String(SERVER_ID), "-drone"],
      files,
      hint: running ? "You're spectating." : "You're spectating. The host starts the game once everyone has joined.",
      playingHint: "You're spectating.",
    };
  }
  return { args: ["-connect", String(SERVER_ID)], files, hint: running ? "" : "The host starts the game once everyone has joined." };
}

const clock = (tics) => {
  const seconds = Math.floor(tics / TICRATE);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

// A replay, see doom/src/doom/d_replay.c. Its segments are retained and
// come one by one: all at once could be more than the broker queues for a
// client. Those of a game that runs come again as it goes on.
async function replay(mqtt) {
  const found = await retained(mqtt, topics.replay(gameId));
  let summary = found && parseReplay(found);
  if (!summary) throw new Error("No such replay.");
  // Its host lists the game in the lobby until it is over
  let running = false;
  const describeReplay = () => {
    $("#title").textContent = summary.title;
    const what = running ? "Replay of a running game" : "Replay";
    $("#details").textContent = `${what} · ${MODES[summary.mode]} · ${summary.map} · ${summary.players} players`;
  };
  describeReplay();
  follows.set(topics.listing(gameId), (payload) => {
    running = parseListing(payload) !== null;
    describeReplay();
  });
  mqtt.subscribe(topics.listing(gameId));

  const bar = $("#replay");
  const [pause, at, seek, length] = [".pause", ".at", ".seek", ".length"].map((selector) => bar.querySelector(selector));
  const segments = []; // their headers, by number
  const files = {};
  let doom; // the module, once Doom has its files
  let [first, end] = [0, 0];

  async function store(segment, payload) {
    const data = await gunzip(payload, MAX_REPLAY_BYTES).catch(() => null);
    const header = data && readReplayHeader(data);
    // Damaged, or no more than what came before
    if (!header || header.tics <= (segments[segment]?.tics ?? -1)) return;
    segments[segment] = header;
    const path = `${REPLAY_DIR}/${segment}`;
    if (doom) doom.FS.writeFile(path, data);
    else files[path] = data;
    first = segments[0]?.start ?? 0;
    end = Math.max(...segments.filter(Boolean).map(({ start, tics }) => start + tics));
    Object.assign(seek, { min: first, max: end });
    length.textContent = clock(end);
  }

  // The retained segment, and every time its host publishes it again
  const follow = (segment) =>
    new Promise((resolve) => {
      const topic = topics.replayData(gameId, segment);
      const timer = setTimeout(resolve, 5_000);
      follows.set(topic, (payload) =>
        store(segment, payload).then(() => {
          clearTimeout(timer);
          resolve();
        }),
      );
      mqtt.subscribe(topic).catch(resolve);
    });
  let followed = 1;
  let following;
  const followAll = () =>
    (following ??= (async () => {
      while (followed < summary.segments) await follow(followed++);
      following = undefined;
    })());

  await follow(0);
  if (!segments[0]) throw new Error("The replay is gone.");
  followAll();
  follows.set(topics.replay(gameId), (payload) => {
    summary = parseReplay(payload) ?? summary;
    describeReplay();
    followAll();
  });

  let [speed, paused, dragging] = [1, false, false];
  const play = () => doom?._D_ReplaySpeed(paused ? 0 : speed);
  // The page's controls take no keys from Doom
  const done = () => $("#canvas").focus();
  pause.onclick = () => {
    paused = !paused;
    pause.textContent = paused ? "Play" : "Pause";
    // Once more from the start
    if (!paused && !running && doom?._D_ReplayTic() >= end) doom._D_ReplaySeek(first);
    play();
    done();
  };
  for (const button of bar.querySelectorAll("[data-speed]")) {
    button.onclick = () => {
      speed = Number(button.dataset.speed);
      for (const other of bar.querySelectorAll("[data-speed]")) other.ariaPressed = String(other === button);
      play();
      done();
    };
  }
  seek.oninput = () => {
    dragging = true;
    at.textContent = clock(seek.value);
  };
  seek.onchange = () => {
    dragging = false;
    doom?._D_ReplaySeek(Number(seek.value));
    done();
  };

  return {
    args: ["-playreplay", REPLAY_DIR],
    files,
    hint: "",
    playingHint: "",
    ready(Module) {
      doom = Module;
    },
    started() {
      bar.hidden = false;
      setInterval(() => {
        const tic = doom._D_ReplayTic();
        if (!dragging) {
          seek.value = tic;
          at.textContent = clock(tic);
        }
        // The end of a game that is over, with every segment there
        if (!paused && !running && segments.length >= summary.segments && tic >= end) pause.click();
      }, 250);
    },
  };
}

function restoreSettings(FS) {
  for (const file of SETTINGS) {
    try {
      const text = localStorage.getItem(`doomq:${file}`);
      if (text) FS.writeFile(file, text);
    } catch {}
  }
  if (!FS.analyzePath("default.cfg").exists) FS.createPreloadedFile("/", "default.cfg", "default.cfg", true, true);
}

// Doom itself only writes its settings when it quits
function storeSettings(FS) {
  for (const file of SETTINGS) {
    try {
      localStorage.setItem(`doomq:${file}`, FS.readFile(file, { encoding: "utf8" }));
    } catch {}
  }
}

function startDoom(mqtt, role, { js, wasm, wad }) {
  let running = false;
  // On a phone the player's moves come from the screen, see touch.js
  const touch = !spectating && !replaying && onTouchScreen() ? touchControls($("#touch"), () => window.Module) : undefined;
  $("#game").classList.toggle("touch", Boolean(touch));
  // Doom's waiting room starts the game with Space
  $("#touch [data-action=start]").hidden = !hosting;
  const saveSettings = () => {
    if (!running) return; // before Doom has read them, this would reset them
    Module._M_SaveDefaults();
    storeSettings(Module.FS);
  };
  addEventListener("visibilitychange", () => document.hidden && saveSettings());
  addEventListener("pagehide", saveSettings);
  $("#hint").textContent = touch && hosting ? "Tap Start once everyone has joined." : role.hint;
  loading("Starting Doom…");

  window.Module = {
    arguments: [
      ...["-iwad", "freedoom1.wad", "-config", "default.cfg", "-extraconfig", "doomq.cfg", "-savedir", "saves"],
      ...["-window", "-nogui", "-pet", playerName, ...role.args],
    ],
    canvas: $("#canvas"),
    bot: touch,
    onWatch: role.onWatch,
    onStats: role.onStats,
    // Whom a spectator watches, see G_Watching in doom/src/doom/g_game.c
    onWatching: spectating || replaying ? (name) => ($("#hint").textContent = `Watching ${name}.`) : undefined,
    // A segment of the replay that Doom records, see doom/src/doom/d_replay.c
    onReplay(segment, path) {
      const data = Module.FS.readFile(path);
      Module.FS.unlink(path);
      role.replayed?.(segment, data);
    },
    // Compiled by files.js while the page waited
    instantiateWasm(imports, receive) {
      WebAssembly.instantiate(wasm, imports).then((instance) => receive(instance, wasm));
      return {};
    },
    preRun: [
      () => {
        const { FS } = Module;
        FS.writeFile("freedoom1.wad", wad, { canOwn: true });
        restoreSettings(FS);
        FS.mkdir("saves");
        for (const [path, data] of Object.entries(role.files)) {
          const dir = path.slice(0, path.lastIndexOf("/"));
          if (dir) FS.mkdirTree(dir);
          FS.writeFile(path, data);
        }
        role.ready?.(Module);
      },
    ],
    // Doom reports progress as "doom: <code>, <text>" lines on stdout
    print(line) {
      console.log(line);
      // Next comes the waiting room
      if (line.startsWith("NET_Init:")) loaded();
      // The game runs already, see D_CheckNetGame in doom/src/doom/d_net.c
      if (line.startsWith("doom: 17,")) joining();
      if (line.startsWith("doom: 10,")) {
        loaded();
        running = true;
        stopMusic(); // Doom plays its own
        $("#touch [data-action=start]").hidden = true;
        $("#hint").textContent = role.playingHint ?? "";
        $("#hint").hidden = !role.playingHint;
        role.started?.();
      }
      const saved = line.match(/^doom: 13, saved (.+)$/);
      if (saved) role.saved?.(Module.FS.readFile(saved[1]));
    },
    printErr: (line) => console.warn(line),
    // Called by I_Error, see doom/src/i_system.c
    onError(message) {
      error = message.replace(/^doom: \d+, /, "").trim();
    },
    onExit: (status) => {
      // Quitting saved the settings, an error didn't
      if (status === 0) storeSettings(Module.FS);
      running = false;
      fail(status === 0 ? "You left the game." : error);
    },
    // Used by doom/src/net_mqtt.c
    net: {
      connected: () => mqtt.connected,
      send: (to, data) => mqtt.publish(topics.packet(gameId, to, peerId), data),
      recv: () => inbox.shift(),
      // The running game, for a peer who joins it
      snapshot: async (to, data) => mqtt.publish(topics.join(gameId, to), await gzip(data)),
    },
  };
  document.body.append(Object.assign(document.createElement("script"), { text: `${js}\n//# sourceURL=doom.js` }));
}

for (const a of document.querySelectorAll(".back")) a.href = link("./");
$("#game").classList.toggle("spectating", spectating || replaying);
// What a spectator can put over the game, see invite.js and stats.js
$("#game .tools").hidden = !spectating;
if (spectating) {
  chooseInvites(document.querySelectorAll("#game .qr-choice button"), () => invite($(".screen .invite"), gameId, listed));
  toggleStats($("#game .stats-toggle"), () => showHud($(".screen .hud"), listed?.stats, { players: true }));
}
// Leaving the page leaves the game, so the page's other links open beside it
for (const a of document.querySelectorAll(".bar a:not(.back), footer a")) a.target = "_blank";

if (!isGameId(gameId) || (resumeId !== null && !isGameId(resumeId))) {
  fail("No such game.");
} else {
  try {
    const unwatch = watchProgress(({ received, total, downloading }) => {
      if (!downloading || received === total) return; // done in the lobby, or kept from a visit before
      loading(`Downloading Doom… ${megabytes(received)}${total ? ` of ${megabytes(total)}` : ""}`, received, total);
    });
    // The broker publishes this when the connection drops without a goodbye,
    // as when the tab closes. The host's clears its listing, a guest's tells
    // the Doom server that the guest left, before the others wait 10 s for
    // the guest to time out.
    const will = hosting
      ? { topic: topics.listing(gameId), payload: "", retain: true }
      : replaying
        ? undefined
        : { topic: topics.packet(gameId, SERVER_ID, peerId), payload: GOODBYE };
    // A broker that restarts is back within seconds: the game stands still
    // meanwhile, and Doom sends again what went missing
    const mqtt = await MqttClient.connect(brokerUrl(), { will, retry: RECONNECT_FOR });
    let role;
    mqtt.onmessage = receive;
    setStatus("Connected", true);
    mqtt.ondrop = () => {
      setStatus("Reconnecting…");
      goodbyes.forget();
    };
    mqtt.onreconnect = () => {
      setStatus("Connected", true);
      role?.reconnected?.();
    };
    mqtt.onclose = () => {
      setStatus("Disconnected");
      fail("Lost connection to the broker.");
    };
    if (!replaying) {
      for (const to of [peerId, ...(spectating ? [SPECTATORS] : [])]) await mqtt.subscribe(topics.inbox(gameId, to));
      // A game may be running by the time Doom joins it
      if (!hosting) await mqtt.subscribe(topics.join(gameId, peerId));
    }
    role = await (hosting ? host(mqtt) : replaying ? replay(mqtt) : guest(mqtt));
    const doom = await downloads;
    unwatch();
    startDoom(mqtt, role, doom);
    $("#canvas").focus();
  } catch (error) {
    fail(error.message);
  }
}
