import { MqttClient } from "./mqtt.js";
import {
  BOTS,
  BOT_SKILLS,
  MAPS,
  MAX_GAMES,
  MODES,
  RECONNECT_FOR,
  SKILLS,
  brokerRegions,
  brokerUrl,
  canJoin,
  deleteReplay,
  deleteSave,
  isGameId,
  link,
  newGameId,
  parseListing,
  parseReplay,
  parseSave,
  region,
  reloadOnDeploy,
  regionName,
  regions,
  setStatus,
  show,
  topics,
  view,
} from "./doomq.js";
import { downloads, watchProgress } from "./files.js";
import { burn } from "./fire.js";
import { data, messages, pings, toggleStats } from "./stats.js";

// Hosts refresh their listing every 5 s, so a quiet one is gone
const STALE_AFTER = 15_000;
// Saves are for picking a game up again later today, not for keeping, and
// so are replays for watching it again
const KEEP_FOR = 24 * 60 * 60_000;
const MAX_SAVES_SHOWN = 20;
const MAX_REPLAYS_SHOWN = 20;
// The replay of a game that ended in less, if it ever started
const MIN_REPLAY_TICS = 30 * 35;

const $ = (selector) => document.querySelector(selector);
// Every region's broker has games of its own, and the lobby lists them all
const lobbies = brokerRegions.map((code) => ({
  region: code,
  games: new Map(), // id -> { game, seen }
  saves: new Map(), // id -> save summary
  replays: new Map(), // id -> replay summary
  status: "Connecting…",
}));
const regional = lobbies.length > 1;
const resumes = new Map(); // "<region>/<save id>" -> id of the game that resumes it
const fire = burn($(".hero .fire"));
let leaving = false; // a game opened in this page
// A game has the code it started with, the lobby gets a deploy's
const stopReloading = reloadOnDeploy();

function keep(known, id, value) {
  if (known.has(id) || known.size < MAX_GAMES) known.set(id, value);
}

function element(tag, text, attrs = {}) {
  const el = Object.assign(document.createElement(tag), attrs);
  if (text !== undefined) el.textContent = text;
  return el;
}

function fillSelect(select, options, selected) {
  for (const [value, label] of options) select.append(element("option", label, { value, selected: String(value) === String(selected) }));
}

function row(cells, ...actions) {
  const tr = element("tr");
  tr.append(...cells.map((cell) => (cell instanceof Node ? cell : element("td", cell))), element("td"));
  tr.lastChild.append(...actions);
  return tr;
}

// What there is of a kind in every region, as [lobby, id, value]
const all = (kind) => lobbies.flatMap((lobby) => [...lobby[kind]].map(([id, value]) => [lobby, id, value]));
const players = (count) => `${count} ${count === 1 ? "player" : "players"}`;

// A game's title, with its region where there is more than one, and under
// it whose it is, what, and one more thing to know about it
function gameCell(lobby, { title, host, mode, map }, more) {
  const td = element("td", title.slice(0, 40), { className: "game" });
  if (regional) td.append(element("span", regionName(lobby.region), { className: "region" }));
  td.append(element("span", `${host.slice(0, 20)}'s ${MODES[mode].toLowerCase()} on ${map}, ${more}`, { className: "details" }));
  return td;
}
// To the region's broker
const linkIn = (lobby, query) => link("./", { ...query, region: lobby.region });

// Join while there's room, and once the game runs if its host lets players
// join then. Spectate in game, and watch from above once it runs, unless the
// host keeps the game to the players.
function gameActions(lobby, id, game) {
  const watchable = game.spectators !== false;
  const button = (text, query, className = "button in-page") => element("a", text, { href: linkIn(lobby, query), className });
  const actions = [];
  if (canJoin(game)) actions.push(button("Join", { game: id }));
  if (watchable) actions.push(button("Spectate", { game: id, spectate: 1 }, "button watch in-page"));
  if (watchable && game.state === "playing") actions.push(button("Watch", { watch: id }, "button watch in-page"));
  if (!actions.length) return [element("span", game.state === "waiting" ? "Full" : "Playing", { className: "muted" })];
  const list = element("div", undefined, { className: "links" });
  list.append(...actions);
  return [list];
}

// Leaves the rows alone unless they changed, as listings come again every
// 5 s, so that a click on one isn't lost. What goes through the broker for
// a game changes with each, it goes into the rows after, see render.
const rendered = new WeakMap(); // tbody -> its rows' HTML
function replaceRows(tbody, rows) {
  const html = rows.map((tr) => tr.outerHTML).join("");
  if (rendered.get(tbody) === html) return;
  tbody.replaceChildren(...rows);
  rendered.set(tbody, html);
}

function ago(time) {
  const minutes = Math.floor((Date.now() - time) / 60_000);
  if (minutes < 1) return "just now";
  return minutes < 60 ? `${minutes} min ago` : `${Math.floor(minutes / 60)} h ago`;
}

function length(tics) {
  const seconds = Math.floor(tics / 35);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

function render() {
  const stats = new Map(); // region/game -> what goes through the broker for it
  const gameRows = all("games")
    .sort(([, , a], [, , b]) => a.game.title.localeCompare(b.game.title))
    .map(([lobby, id, { game }]) => {
      const cells = [gameCell(lobby, game, SKILLS[game.skill - 1]), `${game.players}/${game.maxPlayers}`];
      if (game.state === "playing" && game.stats) {
        const key = `${lobby.region}/${id}`;
        stats.set(key, [messages(game.stats), data(game.stats), pings(game.stats)].filter(Boolean).join(" · "));
        const span = element("span", undefined, { className: "stats" });
        span.dataset.game = key;
        cells[0].append(span);
      }
      return row(cells, ...gameActions(lobby, id, game));
    });
  replaceRows($("#games tbody"), gameRows);
  for (const span of document.querySelectorAll("#games td.game .stats")) span.textContent = stats.get(span.dataset.game);
  $("#empty").hidden = gameRows.length > 0;

  // A game that is still running, or already being resumed, can't be resumed
  const busy = new Set(all("games").flatMap(([lobby, id, { game }]) => [id, game.resumedFrom].map((of) => `${lobby.region}/${of}`)));
  const saveRows = all("saves")
    .filter(([lobby, id]) => !busy.has(`${lobby.region}/${id}`))
    .sort(([, , a], [, , b]) => b.savedAt - a.savedAt)
    .slice(0, MAX_SAVES_SHOWN)
    .map(([lobby, id, save]) => {
      const key = `${lobby.region}/${id}`;
      if (!resumes.has(key)) resumes.set(key, newGameId());
      const resume = element("a", "Resume", {
        href: linkIn(lobby, { game: resumes.get(key), host: 1, resume: id }),
        className: "button in-page",
      });
      return row([gameCell(lobby, save, players(save.players)), ago(save.savedAt)], resume);
    });
  replaceRows($("#saves tbody"), saveRows);
  $("#saved").hidden = saveRows.length === 0;

  const replayRows = all("replays")
    .filter(([, , replay]) => replay.tics >= MIN_REPLAY_TICS)
    .sort(([, , a], [, , b]) => b.savedAt - a.savedAt)
    .slice(0, MAX_REPLAYS_SHOWN)
    .map(([lobby, id, replay]) => {
      const watch = element("a", "Watch", { href: linkIn(lobby, { game: id, replay: 1 }), className: "button watch in-page" });
      const played = lobby.games.get(id)?.game.state === "playing" ? "now" : ago(replay.savedAt);
      return row([gameCell(lobby, replay, players(replay.players)), length(replay.tics), played], watch);
    });
  replaceRows($("#replays tbody"), replayRows);
  $("#replayed").hidden = replayRows.length === 0;
}

const name = $("#name");
name.value = localStorage.getItem("doomq:name") ?? "";
name.addEventListener("input", () => localStorage.setItem("doomq:name", name.value.trim()));

// New games start in the region picked here, and so does the next visit,
// where watching all games is
const pick = $("#region");
fillSelect(pick, regions.map((code) => [code, regionName(code)]), region());
$("#regions").hidden = regions.length < 2;
const watchAll = () => ($("#watch-all").href = link("./", { watch: "", region: pick.value }));
pick.addEventListener("change", () => {
  localStorage.setItem("doomq:region", pick.value);
  watchAll();
});
watchAll();

// What goes through the broker for each running game, on request
toggleStats($(".games .stats-toggle"), () => {});

const form = $("#create");
const fields = form.elements;
fillSelect(fields.mode, Object.entries(MODES), "deathmatch");
fillSelect(fields.skill, SKILLS.map((label, i) => [i + 1, label]), 3);
fillSelect(fields.map, MAPS.map((m) => [m, m]), "E1M1");
fillSelect(fields.bots, BOTS.map((n) => [n, n === 0 ? "None" : n]), 0);
fillSelect(fields.botskill, BOT_SKILLS.map((label, i) => [i + 1, label]), 3);
form.addEventListener("submit", (event) => {
  event.preventDefault();
  open(link("./", {
    region: pick.value,
    game: newGameId(),
    host: 1,
    title: fields.title.value.trim() || `${name.value.trim() || "Marine"}'s game`,
    mode: fields.mode.value,
    skill: fields.skill.value,
    map: fields.map.value,
    monsters: fields.monsters.checked ? 1 : 0,
    bots: fields.bots.value,
    botskill: fields.botskill.value,
    spectators: fields.spectators.checked ? 1 : 0,
    joinmidgame: fields.joinmidgame.checked ? 1 : 0,
  }));
});

// Games open in this page, where Doom is downloading or already downloaded,
// and so do spectators' views, which draw maps from Doom's files
function open(href) {
  history.pushState(null, "", href);
  leaving = true;
  fire.stop();
  stopReloading();
  for (const { pruning, mqtt } of lobbies) {
    clearInterval(pruning);
    if (!mqtt) continue;
    mqtt.onclose = () => {};
    mqtt.close();
  }
  scrollTo(0, 0);
  show(view());
}

document.addEventListener("click", (event) => {
  const a = event.target.closest("a.in-page");
  // Other clicks open a new tab as usual
  if (!a || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
  event.preventDefault();
  open(a.href);
});

// Starts a game right away, with the settings in the form for new games
$("#quick").addEventListener("submit", (event) => {
  event.preventDefault();
  form.requestSubmit();
});

// Doom downloads while people look around, games start right away after
const preload = $("#preload");
const [preloadText, preloadBar] = preload.children;
const unwatch = watchProgress(({ received, total, downloading }) => {
  if (!downloading) return;
  preload.className = "downloading";
  preloadText.textContent = `Downloading Doom: ${(received / 1e6).toFixed(1)}${total ? ` of ${(total / 1e6).toFixed(1)}` : ""} MB`;
  if (total) Object.assign(preloadBar, { max: total, value: received });
});
downloads.then(
  () => {
    unwatch();
    preloadText.textContent = "Doom is ready to play";
    preload.className = "ready";
  },
  () => {
    unwatch();
    preloadText.textContent = "Doom didn't download, reload the page to try again";
    preload.className = "failed";
  },
);

// The header tells of brokers that aren't connected, by region where there
// is more than one
function showStatus() {
  if (lobbies.some(({ status }) => status === "Connecting…")) return setStatus("Connecting…");
  const troubled = lobbies.filter(({ status }) => status !== "Connected");
  if (!troubled.length) return setStatus("Connected", true);
  setStatus(troubled.map(({ region, status }) => (regional ? `${regionName(region)}: ${status}` : status)).join(" · "));
}

async function listen(lobby) {
  const { games, saves, replays } = lobby;
  const status = (text) => {
    lobby.status = text;
    showStatus();
  };
  const mqtt = await MqttClient.connect(brokerUrl(lobby.region), { retry: RECONNECT_FOR });
  if (leaving) return mqtt.close();
  lobby.mqtt = mqtt;
  // A broker that restarts sends what it retained again
  mqtt.ondrop = () => status("Reconnecting…");
  mqtt.onreconnect = () => status("Connected");
  mqtt.onclose = () => status("Disconnected from broker, reload to retry");

  // Every visitor helps keep the broker tidy
  const expire = (id, save) => {
    if (Date.now() - save.savedAt < KEEP_FOR) return false;
    saves.delete(id);
    deleteSave(mqtt, id);
    return true;
  };
  const expireReplay = (id, replay) => {
    if (Date.now() - replay.savedAt < KEEP_FOR) return false;
    replays.delete(id);
    deleteReplay(mqtt, id, replay.segments);
    return true;
  };

  mqtt.onmessage = (topic, payload) => {
    fire.flare(); // fed by the broker
    const [, kind, id] = topic.split("/");
    if (!isGameId(id)) return;
    if (kind === "lobby") {
      const game = parseListing(payload);
      if (game) keep(games, id, { game, seen: performance.now() });
      else games.delete(id);
    } else if (kind === "replays") {
      const replay = parseReplay(payload);
      if (replay && !expireReplay(id, replay)) keep(replays, id, replay);
      else replays.delete(id);
    } else {
      const save = parseSave(payload);
      if (save && !expire(id, save)) keep(saves, id, save);
      else saves.delete(id);
    }
    render();
  };
  await Promise.all([topics.lobby, topics.saves, topics.replays].map((filter) => mqtt.subscribe(filter)));
  if (leaving) return;
  status("Connected");

  // Clear listings whose host vanished without its last will firing,
  // e.g. when the broker restarted
  lobby.pruning = setInterval(() => {
    for (const [id, { seen }] of games) {
      if (performance.now() - seen < STALE_AFTER) continue;
      games.delete(id);
      mqtt.publish(topics.listing(id), "", { retain: true });
    }
    for (const [id, save] of saves) expire(id, save);
    for (const [id, replay] of replays) expireReplay(id, replay);
    render();
  }, 5_000);
}

for (const lobby of lobbies) {
  listen(lobby).catch((error) => {
    if (leaving) return;
    lobby.status = error.message;
    showStatus();
  });
}
render();

// The contour lines go on up behind the top menu, see #lobby .hero in
// style.css
new ResizeObserver(([bar]) => document.documentElement.style.setProperty("--bar-height", `${bar.borderBoxSize[0].blockSize}px`)).observe(
  document.querySelector(".bar"),
);
