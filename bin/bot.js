#!/usr/bin/env node
// A bot that plays DooMQ. It joins a game as any player does, but runs Doom
// without a screen and plays by the game's state instead of pixels and keys.
//
//   bin/bot.js [options] [address or game]
//
// See README.md. The bot is under the GPL, version 2, see bot/LICENSE.

import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { locate, nearest } from "../bot/address.js";
import { Brain } from "../bot/brain.js";
import { TICRATE } from "../bot/doomdata.js";
import { startDoom } from "../bot/doom.js";
import { host } from "../bot/host.js";
import { join } from "../bot/join.js";
import { NAMES, pickNames } from "../bot/names.js";
import { MAPS, MODES, SKILLS, maxPlayersFor, newGameId } from "../web/js/protocol.js";

const USAGE = `Usage: bin/bot.js [options] [address or game]

Joins a DooMQ game and plays it. Give it the address of a DooMQ page, as
copied from the browser: the lobby's for the first game that players can
join, or a game's own. It finds the page's brokers by itself, and looks for
the game in every region unless the address names one. A game's id alone is
looked for on the broker below.

  --broker <url>   MQTT over WebSocket, instead of the page's. Default
                   $BROKER_URL or ws://guest:guest@localhost:15672/mqtt
  --name <name>    the bot's name in the game, default Bot
  --host           start a game instead and play it, in the nearest region
                   unless the address names one. It shows in the lobby and
                   starts once enough have joined.
  --bots <n>       with --host, n more bots join the game
  --names <theme>  their names: quake for Quake III Arena's bots, unreal for
                   Unreal Tournament's. Both, mixed, by default
  --players <1-8>  with --host, how many it starts with, the bots included,
                   4 at most in co-op. Default 2, or all of the bots.
                   Unless --no-join-mid-game, more can join while it runs,
                   up to 8, or 4 in co-op
  --start-now      with --host, start at once: the bots, and anyone else,
                   join while it runs
  --mode <mode>    with --host: coop (default), deathmatch or altdeath
  --map <map>      with --host, E1M1 (default) to E4M9, or random
  --title <title>  with --host, default "<name>'s game"
  --no-monsters    with --host
  --no-spectators  with --host, keep the game to its players
  --no-join-mid-game
                   with --host, players can't join once it runs
  --solo <map>     practice alone on a map (E1M1 to E4M9) as fast as the
                   machine goes, without a broker
  --skill <1-5>    with --solo or --host, default 3
  --verbose        print Doom's output and what the bot is up to
`;

const { values: options, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    broker: { type: "string" },
    name: { type: "string", default: "Bot" },
    host: { type: "boolean", default: false },
    bots: { type: "string", default: "0" },
    names: { type: "string" },
    players: { type: "string" },
    "start-now": { type: "boolean", default: false },
    mode: { type: "string", default: "coop" },
    map: { type: "string", default: "E1M1" },
    title: { type: "string" },
    "no-monsters": { type: "boolean", default: false },
    "no-spectators": { type: "boolean", default: false },
    "no-join-mid-game": { type: "boolean", default: false },
    solo: { type: "string" },
    skill: { type: "string", default: "3" },
    verbose: { type: "boolean", default: false },
    help: { type: "boolean", default: false },
  },
});

// Practice ends after this much time on a map, in tics
const SOLO_LIMIT = 15 * 60 * TICRATE;

const say = (text) => console.log(text);
const chatter = options.verbose ? say : () => {};

// Practice: Doom runs a tic per frame, and frames as fast as they come
async function solo(map) {
  const [, episode, number] = map.match(/^E([1-4])M([1-9])$/) ?? [];
  if (!episode) throw new Error(`No such map: ${map}`);
  let finished = false;
  const report = (text) => {
    say(text);
    finished ||= text.startsWith("Finished");
  };
  const doom = await startDoom({
    args: ["-singletics", "-skill", options.skill, "-warp", episode, number],
    print: chatter,
    exited: (status) => process.exit(status),
    bot: (doom) => new Brain(doom, { report, trace: chatter }),
  });
  for (let tic = 0; !finished; tic++) {
    if (tic === SOLO_LIMIT) throw new Error(`Still on ${map} after ${SOLO_LIMIT / TICRATE / 60} minutes`);
    doom._D_RunFrame();
    // Lets Doom's output out
    if (tic % TICRATE === 0) await new Promise(setImmediate);
  }
  process.exit(0);
}

// What --host asks for, as the lobby's form would
function hosting() {
  const bots = Number(options.bots);
  const now = options["start-now"];
  if (now && options.players !== undefined) throw new Error("--start-now starts with the bot alone, --players with more");
  if (now && options["no-join-mid-game"]) throw new Error("--start-now needs players to join while it runs, not --no-join-mid-game");
  const [players, skill] = [now ? 1 : Number(options.players ?? (bots ? 1 + bots : 2)), Number(options.skill)];
  const map = options.map === "random" ? MAPS[Math.floor(Math.random() * MAPS.length)] : options.map;
  if (!(options.mode in MODES)) throw new Error(`No such mode: ${options.mode}. There is ${Object.keys(MODES).join(", ")}`);
  const most = maxPlayersFor(options.mode);
  if (!(players >= 1 && players <= most)) throw new Error(`A ${MODES[options.mode]} game has 1 to ${most} players, not ${options.players}`);
  if (!(Number.isInteger(bots) && bots >= 0 && 1 + bots <= most)) throw new Error(`A ${MODES[options.mode]} game has room for ${most - 1} more bots, not ${options.bots}`);
  if (1 + bots > players && options["no-join-mid-game"]) throw new Error(`${bots} more bots don't fit in a game of ${players} that no one can join once it runs`);
  if (options.names !== undefined && !(options.names in NAMES)) throw new Error(`No such names: ${options.names}. There is ${Object.keys(NAMES).join(", ")}`);
  if (!MAPS.includes(map)) throw new Error(`No such map: ${options.map}`);
  if (!SKILLS[skill - 1]) throw new Error(`No such skill: ${options.skill}`);
  const title = (options.title ?? `${options.name}'s game`).slice(0, 40);
  const settings = {
    title,
    mode: options.mode,
    skill,
    map,
    monsters: !options["no-monsters"],
    spectators: !options["no-spectators"],
    joinMidGame: !options["no-join-mid-game"],
  };
  return { bots, now, players, settings };
}

// More bots for the host's game, each a process of its own that a crash
// doesn't take the game with. They leave as it ends, or with the host.
function joinWith(broker, game, bots) {
  const children = pickNames(bots, options.names, options.name).map((name) => {
    const args = [fileURLToPath(import.meta.url), game, "--broker", broker.url, "--name", name];
    const child = spawn(process.execPath, options.verbose ? [...args, "--verbose"] : args, { stdio: ["ignore", "pipe", "pipe"] });
    for (const output of [child.stdout, child.stderr]) createInterface(output).on("line", (line) => say(`${name}: ${line}`));
    return child;
  });
  process.on("exit", () => children.forEach((child) => child.kill()));
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => process.exit(1));
}

// Hosts a game or joins one, and plays it until it is over
async function play(address) {
  const { brokers, game } = await locate(address);
  const fallback = process.env.BROKER_URL ?? "ws://guest:guest@localhost:15672/mqtt";
  const where = options.broker ? [{ url: options.broker }] : brokers.length ? brokers : [{ url: fallback }];
  const player = {
    name: options.name,
    bot: (doom) => new Brain(doom, { report: say, trace: chatter }),
    say,
    print: chatter,
  };
  let status;
  if (options.host) {
    const { bots, now, ...asked } = hosting();
    const broker = await nearest(where);
    const id = newGameId();
    const bring = bots ? () => joinWith(broker, id, bots) : () => {};
    // Into a game that starts at once only as it runs: its server turns
    // everyone away while it starts
    if (!now) bring();
    // The region is worth a word where there was a choice
    status = await host({ ...player, ...asked, game: id, broker: where.length > 1 ? broker : { url: broker.url }, started: now ? bring : undefined });
  } else {
    status = await join({ ...player, brokers: where, game });
  }
  say("The game is over");
  process.exit(status);
}

try {
  if (options.help) say(USAGE);
  else if (options.solo) await solo(options.solo);
  else await play(positionals[0]);
} catch (error) {
  // What went wrong is for whoever started the bot, where for those who work on it
  console.error(options.verbose ? error : error.message);
  process.exit(1);
}
