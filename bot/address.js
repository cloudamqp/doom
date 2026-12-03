// Where to play, from what a player would have: the address of a DooMQ
// page, as copied from the browser, or just a game's id.

import { MqttClient } from "../web/js/mqtt.js";
import { isGameId } from "../web/js/protocol.js";

// A key and its quoted value in config.js, a region's broker or its name:
// syd: "wss://…", syd: "Sydney", with or without quotes around the key
const ENTRY = /(?:"([^"]+)"|'([^']+)'|([\w$]+))\s*:\s*[`"']([^`"']+)[`"']/g;
const isBroker = (value) => /^wss?:\/\//.test(value);

// The page's brokers, one per region, are in its js/config.js, see
// web/js/config.js. It is read as text, not run: it is someone else's code.
// The address may pick a region by its code (?region=) as for the page, or
// name another broker (?broker=) where the config lets it. Without either,
// they are all of them.
async function brokersOf(page) {
  const config = new URL("js/config.js", page);
  const response = await fetch(config);
  if (!response.ok) throw new Error(`No DooMQ at ${page.origin}${page.pathname}: ${config} gave ${response.status}`);
  const text = await response.text();
  const fromAddress = /brokerFromAddress:\s*true/.test(text) ? page.searchParams.get("broker") : null;
  if (fromAddress !== null) return [{ url: fromAddress }];
  const entries = [...text.matchAll(ENTRY)].map(([, double, single, bare, value]) => [double ?? single ?? bare, value]);
  const names = new Map(entries.filter(([, value]) => !isBroker(value)));
  const brokers = entries
    .filter(([, value]) => isBroker(value))
    // The page's own host, for a broker next to the web server
    .map(([region, url]) => ({ region, name: names.get(region) ?? region, url: url.replace("${location.hostname}", page.hostname) }));
  if (!brokers.length) throw new Error(`No broker in ${config}`);
  const picked = brokers.find(({ region }) => region === page.searchParams.get("region"));
  return picked ? [picked] : brokers;
}

// Resolves to { brokers, game }: the brokers to look on, each { region,
// name, url }, none if the address doesn't say, and the game, undefined if
// it doesn't say either. A page's address may name a game (?game=), as the
// page's own links do.
export async function locate(address) {
  if (address === undefined || isGameId(address)) return { brokers: [], game: address };
  if (!URL.canParse(address)) throw new Error(`Neither a game id nor an address: ${address}`);
  const page = new URL(address);
  const game = page.searchParams.get("game") ?? undefined;
  if (game !== undefined && !isGameId(game)) throw new Error(`No such game: ${game}`);
  return { brokers: await brokersOf(page), game };
}

// The broker that answers first, the nearest as a player would pick it: a
// game plays best on a broker near its players
export async function nearest(brokers) {
  if (brokers.length < 2) return brokers[0];
  const timed = await Promise.all(
    brokers.map(async (broker) => {
      const start = performance.now();
      try {
        (await MqttClient.connect(broker.url)).close();
        return { broker, time: performance.now() - start };
      } catch {
        return { broker, time: Infinity };
      }
    }),
  );
  const [first] = timed.sort((a, b) => a.time - b.time);
  if (first.time === Infinity) throw new Error(`No broker answers: ${brokers.map(({ name }) => name).join(", ")}`);
  return first.broker;
}
