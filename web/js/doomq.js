// What the lobby and the games share: the broker, links and the page around
// them. protocol.js has what they share with every other peer.

import config from "./config.js";
import { BOTS, BOT_SKILLS, MAPS, MODES } from "./protocol.js";

export * from "./protocol.js";

const params = new URLSearchParams(location.search);

// Every region has a broker, and games, of its own, see config.js. ?region=
// picks one by its code and sticks to links, so a game's address takes
// everyone to its broker. Without it, the region picked last in the lobby,
// else the first. The lobby opens games of every region in the page, so
// the address is read again each time.
export const regions = Object.keys(config.brokers);
export const regionName = (code) => config.names?.[code] ?? code;

export function region() {
  const asked = new URLSearchParams(location.search).get("region") ?? localStorage.getItem("doomq:region");
  return regions.includes(asked) ? asked : regions[0];
}

// ?broker=wss://user:pass@host/mqtt overrides config.js where that allows
// it, and sticks to links
const brokerFromAddress = config.brokerFromAddress ? params.get("broker") : null;
export const brokerUrl = (code = region()) => brokerFromAddress ?? config.brokers[code];
// The regions whose brokers the lobby lists games from: the one there is
// when the address picks it
export const brokerRegions = brokerFromAddress ? [region()] : regions;

// Buttons to a page in each region, the one shown pressed. None with one.
export function regionButtons(nav, path, params = {}) {
  if (brokerRegions.length < 2) return;
  const buttons = regions.map((code) => {
    const here = code === region();
    const a = Object.assign(document.createElement("a"), {
      href: link(path, { ...params, region: code }),
      textContent: regionName(code),
      className: here ? "button" : "button watch",
    });
    if (here) a.ariaCurrent = "true";
    return a;
  });
  nav.replaceChildren(...buttons);
  nav.hidden = false;
}

export function link(path, query = {}) {
  const url = new URL(path, location.href);
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value);
  if (regions.length < 2) url.searchParams.delete("region");
  else if (!url.searchParams.has("region")) url.searchParams.set("region", region());
  if (brokerFromAddress !== null) url.searchParams.set("broker", brokerFromAddress);
  return url.href;
}

// The page shows the lobby, a game, or games for spectators, by its address.
// Returns the view's name, which is also its element's id and its script.
export function view(search = location.search) {
  const params = new URLSearchParams(search);
  return params.has("game") ? "game" : params.has("watch") ? "watch" : "lobby";
}

export function show(name) {
  for (const main of document.querySelectorAll("body > main")) main.hidden = main.id !== name;
  return import({ lobby: "./lobby.js", game: "./play.js", watch: "./watch.js" }[name]);
}

// A deploy writes the commit it is of to commit.txt. Pages that hold no game
// load again once it changes, so that the games they open run the new code.
// Returns a function that stops it.
const DEPLOY_CHECK_EVERY = 60_000;

export function reloadOnDeploy() {
  let timer;
  let stopped = false;
  const deployed = () =>
    fetch("commit.txt", { cache: "no-store" })
      .then(async (response) => {
        const commit = (await response.text()).trim();
        return response.ok && /^[0-9a-f]{7,40}$/.test(commit) ? commit : null;
      })
      .catch(() => null);
  // Without a commit, as in development, there's nothing to wait for
  deployed().then((loaded) => {
    if (!loaded || stopped) return;
    timer = setInterval(async () => {
      const commit = await deployed();
      // Not with a field half filled in: the next check
      const busy = document.activeElement?.matches("input, select, textarea");
      if (commit && commit !== loaded && !busy && !stopped) location.reload();
    }, DEPLOY_CHECK_EVERY);
  });
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

// The broker connection, in the page header
export function setStatus(text, ok = false) {
  const status = document.querySelector("#status");
  status.textContent = text;
  status.classList.toggle("ok", ok);
}

// Settings travel as query parameters from the lobby form to the host page
export function settingsFromQuery(query) {
  const mode = query.get("mode");
  const skill = Number(query.get("skill"));
  const map = query.get("map");
  return {
    title: (query.get("title") || "Untitled").slice(0, 40),
    mode: mode in MODES ? mode : "coop",
    skill: skill >= 1 && skill <= 5 ? skill : 3,
    map: MAPS.includes(map) ? map : "E1M1",
    monsters: query.get("monsters") !== "0",
    bots: BOTS.includes(Number(query.get("bots"))) ? Number(query.get("bots")) : 0,
    botSkill: BOT_SKILLS[Number(query.get("botskill")) - 1] ? Number(query.get("botskill")) : 3,
    spectators: query.get("spectators") !== "0",
    joinMidGame: query.get("joinmidgame") !== "0",
  };
}
