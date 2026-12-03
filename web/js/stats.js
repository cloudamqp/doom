// What goes through the broker for a game, as its host lists it, see
// validStats in protocol.js. Shown once asked for, with a Stats button or
// ?stats=on, and from then on in this browser, until ?stats=off or the
// button again.

const KEY = "doomq:stats";
const asked = new URLSearchParams(location.search).get("stats");

function load() {
  try {
    return localStorage.getItem(KEY) === "on";
  } catch {
    return false;
  }
}

function store(on) {
  try {
    if (on) localStorage.setItem(KEY, "on");
    else localStorage.removeItem(KEY);
  } catch {}
}

if (asked === "on" || asked === "off") store(asked === "on");
let shown = asked ? asked === "on" : load();

export const statsShown = () => shown;

// The page's Stats button. Calls back to show them, or not.
export function toggleStats(button, changed) {
  const press = () => {
    button.ariaPressed = String(shown);
    document.body.classList.toggle("stats", shown);
  };
  button.addEventListener("click", () => {
    shown = !shown;
    store(shown);
    press();
    changed();
  });
  press();
}

const number = new Intl.NumberFormat("en");
// A number and its unit stay on one line
const NBSP = "\u00a0";

export const messages = (stats) => `${number.format(stats.messages)}${NBSP}messages/s`;

export function data(stats) {
  const kilobytes = stats.bytes / 1000;
  return `${kilobytes < 10 ? kilobytes.toFixed(1) : Math.round(kilobytes)}${NBSP}KB/s`;
}

// None for the host's own player, which is where the game is
export const ping = (player) => (player.ping === null ? "host" : `${player.ping}${NBSP}ms`);

// The round trips of a game's players over the broker, from the fastest
// to the slowest
export function pings(stats) {
  const times = stats.players.flatMap((player) => (player.ping === null ? [] : [player.ping]));
  if (!times.length) return "";
  const [fastest, slowest] = [Math.min(...times), Math.max(...times)];
  return fastest === slowest ? `${fastest}${NBSP}ms` : `${fastest}–${slowest}${NBSP}ms`;
}

// Over a game: messages and data a second, and with players, their
// round trips. Hidden unless asked for and there are stats.
export function showHud(hud, stats, { players = false } = {}) {
  hud.hidden = !shown || !stats;
  if (hud.hidden) return;
  const line = (className, ...texts) => {
    const p = Object.assign(document.createElement("p"), { className });
    p.append(...texts.map((text) => Object.assign(document.createElement("span"), { textContent: text })));
    return p;
  };
  const lines = [line("rate", messages(stats)), line("data", `${data(stats)} through LavinMQ`)];
  if (players) lines.push(...stats.players.map((player) => line("player", player.name, ping(player))));
  hud.replaceChildren(...lines);
}
