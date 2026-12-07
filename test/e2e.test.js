// Plays through the lobby and games in Chrome.
// Needs the web app and a broker running: docker compose up --build
// The hidden tab test also needs a display: xvfb-run npm test
import { after, afterEach, before, test } from "node:test";
import assert from "node:assert/strict";
import puppeteer, { KnownDevices } from "puppeteer";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { gunzipSync, gzipSync } from "node:zlib";
import { MqttClient } from "../web/js/mqtt.js";
import { nearest } from "../bot/address.js";
import { find } from "../bot/join.js";
import { NAMES } from "../bot/names.js";
import { cutConnections, otherRegion } from "./broker.js";

const WEB_URL = process.env.WEB_URL ?? "http://localhost:8080";
const BROKER_URL = process.env.BROKER_URL ?? "ws://guest:guest@localhost:15672/mqtt";

let browser;

before(async () => {
  browser = await puppeteer.launch({ args: ["--no-sandbox", "--autoplay-policy=no-user-gesture-required"] });
});

after(() => browser?.close());

// Players from earlier tests would keep playing, and slow the later tests
const contexts = [];
afterEach(() => Promise.all(contexts.splice(0).map((context) => context.close().catch(() => {}))));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Every player gets its own browser profile, like separate machines. Doom
// gets args too, as on its command line.
async function player(name, { from = browser, args = [] } = {}) {
  const context = await from.createBrowserContext();
  contexts.push(context);
  const page = await context.newPage();
  page.lines = [];
  page.on("console", (message) => page.lines.push(message.text()));
  if (args.length) {
    await page.evaluateOnNewDocument((args) => {
      let module;
      Object.defineProperty(window, "Module", {
        configurable: true,
        get: () => module,
        set: (value) => {
          if (Array.isArray(value?.arguments)) value.arguments.push(...args);
          module = value;
        },
      });
    }, args);
  }
  await page.goto(`${WEB_URL}/index.html`);
  await page.evaluate((name) => localStorage.setItem("doomq:name", name), name);
  await page.reload();
  await page.waitForFunction(() => document.querySelector("#status").textContent === "Connected");
  return page;
}

async function createGame(page, title, mode = "deathmatch") {
  await page.type("#create [name=title]", title);
  await page.select("#create [name=mode]", mode);
  await Promise.all([page.waitForNavigation(), page.click("#create button")]);
  await page.waitForFunction((title) => document.querySelector("#title").textContent === title, {}, title);
}

const listing = (title) => `::-p-xpath(//table[@id="games"]/tbody/tr[td[1][text()="${title}"]])`;
// A row of the lobby: its cells, and the links in the last one as a word
const rowText = (row) => row.evaluate((tr) => [...tr.cells].map((td) => td.textContent).join("\t"));
// A game's link in the lobby: Join, Spectate or Watch
const action = (title, text) => `::-p-xpath(//table[@id="games"]/tbody/tr[td[1][text()="${title}"]]//a[text()="${text}"])`;
const savedGame = (title) => `::-p-xpath(//table[@id="saves"]/tbody/tr[td[1][text()="${title}"]])`;
const replayOf = (title) => `::-p-xpath(//table[@id="replays"]/tbody/tr[td[1][text()="${title}"]])`;

async function waitForLine(player, prefix, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (!player.lines.some((line) => line.startsWith(prefix))) {
    assert.ok(Date.now() < deadline, `no "${prefix}" line in:\n${player.lines.join("\n")}`);
    await sleep(100);
  }
}

// bin/bot.js as a child process, with the lines it has printed
function bot(...args) {
  const child = spawn("bin/bot.js", ["--broker", BROKER_URL, ...args], { cwd: new URL("..", import.meta.url) });
  child.lines = [];
  createInterface(child.stdout).on("line", (line) => child.lines.push(line));
  return child;
}

// Doom ignores keys until its waiting room is up, and Space starts the game
async function launch(host) {
  await host.bringToFront();
  await host.focus("#canvas");
  for (let tries = 0; !host.lines.some((line) => line.startsWith("doom: 10,")); tries++) {
    assert.ok(tries < 60, `the game did not start:\n${host.lines.join("\n")}`);
    await host.keyboard.press("Space");
    await sleep(250);
  }
}

// Doom only saves in a running level, right after loading one it doesn't
async function autosave(page) {
  for (let tries = 0; !page.lines.some((line) => line.startsWith("doom: 13,")); tries++) {
    assert.ok(tries < 40, `no save:\n${page.lines.join("\n")}`);
    await page.evaluate(() => Module._G_AutoSave());
    await sleep(250);
  }
}

async function join(guest, title) {
  const link = await guest.waitForSelector(`${listing(title)} >>> a`);
  await Promise.all([guest.waitForNavigation(), link.click()]);
}

// The host creates a game in the lobby, the guest joins and the host starts it
async function startGame(host, guest, title, mode) {
  await createGame(host, title, mode);
  await join(guest, title);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes(" · 2/"));

  await launch(host);
  await waitForLine(guest, "doom: 10,");
  for (const page of [host, guest]) assert.ok(await page.$eval("#loading", (div) => div.hidden), "still loading");
}

// The lockstep game only advances while ticcmds flow both ways, about one
// packet per tic (35 Hz) in each direction. A stalled game only sends a
// keepalive every 2 s. Returns a function that reads the count so far.
async function countPackets(page) {
  await page.evaluate(() => {
    const recv = Module.net.recv;
    Module.net.received = 0;
    Module.net.recv = () => {
      const packet = recv();
      if (packet) Module.net.received++;
      return packet;
    };
  });
  return () => page.evaluate(() => Module.net.received);
}

test("lobby lists games until their host goes away", async () => {
  const [alice, bob, lobby] = await Promise.all([player("Alice"), player("Bob"), player("Carol")]);
  const id = Date.now().toString(36);
  await createGame(alice, `Alice ${id}`);
  await createGame(bob, `Bob ${id}`, "coop");

  const row = await lobby.waitForSelector(listing(`Alice ${id}`));
  assert.match(await rowText(row), /Alice's deathmatch on E1M1, Hurt me plenty\t1\/8\tJoin/);
  // Co-op maps have player starts for four
  const coop = await lobby.waitForSelector(listing(`Bob ${id}`));
  assert.match(await rowText(coop), /Bob's co-op on E1M1, Hurt me plenty\t1\/4\tJoin/);

  // Closing the tab clears the listing on pagehide
  await bob.close();
  await lobby.waitForSelector(listing(`Bob ${id}`), { hidden: true });

  // A crashed tab never says goodbye, the broker publishes its last will
  const cdp = await alice.createCDPSession();
  cdp.send("Page.crash").catch(() => {});
  await lobby.waitForSelector(listing(`Alice ${id}`), { hidden: true });
});

test("players join a game and play it over MQTT", async () => {
  const [host, guest] = await Promise.all([player("Host"), player("Guest")]);
  const title = `Game ${Date.now().toString(36)}`;
  await startGame(host, guest, title);

  const received = await Promise.all([countPackets(host), countPackets(guest)]);
  await guest.focus("#canvas");
  await guest.keyboard.down("KeyW");
  await sleep(3_000);
  await guest.keyboard.up("KeyW");
  const [hostPackets, guestPackets] = await Promise.all(received.map((count) => count()));
  assert.ok(hostPackets > 35, `host received ${hostPackets} packets`);
  assert.ok(guestPackets > 35, `guest received ${guestPackets} packets`);
  // Reading how it works mid-game doesn't end the game
  assert.equal(await guest.$eval(".bar a.nav", (a) => a.target), "_blank");

  const lobby = await player("Watcher");
  const row = await lobby.waitForSelector(listing(title));
  assert.match(await rowText(row), /2\/8\tJoinSpectateWatch/);
});

// The game as Doom has it, every second: the same on every peer, see
// P_StateHash in doom/src/doom/p_saveg.c
function hashes(page) {
  return new Map(page.lines.filter((line) => line.startsWith("hash: ")).map((line) => line.split(" ").slice(1)));
}

function assertSameGame(pages, atLeast) {
  const [first, ...others] = pages.map(hashes);
  const tics = [...first.keys()].filter((tic) => others.every((other) => other.has(tic)));
  for (const tic of tics) {
    for (const other of others) assert.equal(other.get(tic), first.get(tic), `the game differs at tic ${tic}`);
  }
  assert.ok(tics.length >= atLeast, `${tics.length} tics compared`);
}

test("a player joins a game that runs", async () => {
  const [host, guest, late] = await Promise.all(["Host", "Guest", "Late"].map((name) => player(name, { args: ["-hash"] })));
  const title = `Late ${Date.now().toString(36)}`;
  await startGame(host, guest, title);
  await sleep(3_000);

  // The others play on as the newcomer gets the game
  const received = await Promise.all([countPackets(host), countPackets(guest)]);
  await join(late, title);
  await waitForLine(late, "doom: 17,");
  assert.equal(await late.$eval("#loading-text", (p) => p.textContent), "Joining the game…");
  await waitForLine(late, "doom: 10,");
  assert.ok(await late.$eval("#loading", (div) => div.hidden), "still loading");
  for (const count of await Promise.all(received.map((count) => count()))) assert.ok(count > 35, `${count} packets as the game was sent`);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes(" · 3/"));

  // A marine of their own, that runs on every screen
  await sleep(1_000);
  const start = await marine(host, 3);
  await late.focus("#canvas");
  await late.keyboard.down("KeyW");
  await sleep(1_500);
  await late.keyboard.up("KeyW");
  await sleep(1_000);
  const end = await marine(host, 3);
  assert.ok(Math.hypot(end.x - start.x, end.y - start.y) > 64, `the marine went from ${JSON.stringify(start)} to ${JSON.stringify(end)}`);

  // Everyone has the same game, tic by tic
  await sleep(5_000);
  assertSameGame([host, guest, late], 8);
});

test("a spectator joins a game that runs", async () => {
  const [host, guest, fan] = await Promise.all(["Hanna", "Ozzy", "Fan"].map((name) => player(name, { args: ["-hash"] })));
  const title = `Late fan ${Date.now().toString(36)}`;
  await startGame(host, guest, title);

  const spectate = await fan.waitForSelector(action(title, "Spectate"));
  await Promise.all([fan.waitForNavigation(), spectate.click()]);
  await waitForLine(fan, "doom: 10,");
  await fan.waitForFunction(() => document.querySelector("#hint").textContent === "Watching Hanna.");
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes(" · 2/"));
  await sleep(5_000);
  assertSameGame([host, guest, fan], 4);
});

test("a host can keep a running game to those who started it", async () => {
  const [host, guest, lobby] = await Promise.all([player("Host"), player("Guest"), player("Late")]);
  const title = `Closed ${Date.now().toString(36)}`;
  await host.click("#create [name=joinmidgame]");
  await startGame(host, guest, title);

  const row = await lobby.waitForSelector(listing(title));
  await lobby.waitForFunction((row) => row.lastChild.textContent === "SpectateWatch" && row.cells[1].textContent === "2/8", {}, row);
  await lobby.goto(guest.url());
  await lobby.waitForSelector("#overlay:not([hidden])");
  assert.equal(await lobby.$eval("#message", (p) => p.textContent), "The game has already started.");
});

// Where a player's marine is on the page's screen, read as bots read the
// world: see doom/src/doom/b_bot.c for the records
function marine(page, player) {
  return page.evaluate((player) => {
    const SIZE = 15;
    const things = Module._B_Things() >> 2;
    for (let at = things + 1; at < things + 1 + Module.HEAP32[things] * SIZE; at += SIZE) {
      const [, , x, y] = Module.HEAP32.subarray(at, at + SIZE);
      if (Module.HEAP32[at + 12] === player) return { x: x / 65536, y: y / 65536 };
    }
  }, player);
}

test("a bot joins a game and plays it", async (t) => {
  const host = await player("Host");
  const title = `Bots ${Date.now().toString(36)}`;
  await createGame(host, title, "coop");

  const marvin = bot("--name", "Marvin", new URL(host.url()).searchParams.get("game"));
  t.after(() => marvin.kill());
  await waitForLine(marvin, `Joining "${title}" on E1M1, hosted by Host`);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("2/4 players"));
  await launch(host);
  await waitForLine(marvin, "Entering E1M1");

  // On the host's screen, the bot's marine runs off
  const start = await marine(host, 2);
  for (let far = 0, tries = 0; far < 512; tries++) {
    assert.ok(tries < 100, `the bot got ${far} units from where it started`);
    await sleep(250);
    const { x, y } = await marine(host, 2);
    far = Math.hypot(x - start.x, y - start.y);
  }

  // The game is over when its host leaves
  await host.close();
  assert.deepEqual(await once(marvin, "exit"), [0, null]);
});

test("a bot joins a game that runs", async (t) => {
  const host = await player("Host");
  const title = `Late bot ${Date.now().toString(36)}`;
  await createGame(host, title, "coop");
  await launch(host);

  const marvin = bot("--name", "Marvin", new URL(host.url()).searchParams.get("game"));
  t.after(() => marvin.kill());
  await waitForLine(marvin, `Joining "${title}" on E1M1, hosted by Host`);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("2/4 players"));

  // On the host's screen, the bot's marine runs off
  await host.waitForFunction(() => window.Module?._B_Things && Module.HEAP32);
  let start;
  for (let tries = 0; !start; tries++) {
    assert.ok(tries < 100, "the bot's marine never showed up");
    await sleep(250);
    start = await marine(host, 2);
  }
  for (let far = 0, tries = 0; far < 512; tries++) {
    assert.ok(tries < 100, `the bot got ${far} units from where it started`);
    await sleep(250);
    const { x, y } = await marine(host, 2);
    far = Math.hypot(x - start.x, y - start.y);
  }
});

test("a bot hosts a game that starts once its players are in", async (t) => {
  const title = `Hosted ${Date.now().toString(36)}`;
  const marvin = bot("--host", "--name", "Marvin", "--title", title, "--mode", "deathmatch", "--map", "E1M2");
  t.after(() => marvin.kill());
  await waitForLine(marvin, `Hosting "${title}" on E1M2`);

  const guest = await player("Guest");
  const row = await guest.waitForSelector(listing(title));
  assert.match(await rowText(row), /Marvin's deathmatch on E1M2, Hurt me plenty\t1\/8\tJoin/);
  await join(guest, title);
  // Nobody presses Space: two players were asked for
  await waitForLine(guest, "doom: 10,");
  await waitForLine(marvin, "Entering E1M2");

  const lobby = await player("Watcher");
  const started = await lobby.waitForSelector(listing(title));
  assert.match(await rowText(started), /2\/8\tJoinSpectateWatch/);

  // Spectators see a bot's game as any other
  const watch = await lobby.waitForSelector(action(title, "Watch"));
  await Promise.all([lobby.waitForNavigation(), watch.click()]);
  await lobby.waitForFunction(() => document.querySelectorAll(".match tbody tr").length === 2);
  const names = await lobby.$$eval(".match tbody tr", (rows) => rows.map((tr) => tr.cells[0].textContent));
  assert.deepEqual(names.sort(), ["Guest", "Marvin"]);
  await lobby.goto(`${WEB_URL}/index.html`);
  await lobby.waitForSelector(listing(title));

  // A host that is killed takes its listing with it, by its last will
  marvin.kill("SIGKILL");
  await lobby.waitForSelector(listing(title), { hidden: true });
  await guest.waitForSelector("#overlay:not([hidden])");
});

// Each a process of its own, see joinWith in bin/bot.js
test("a bot hosts a game that starts at once on a random map, and its bots join it as it runs", async (t) => {
  const title = `Now ${Date.now().toString(36)}`;
  const marvin = bot("--host", "--start-now", "--bots", "1", "--names", "unreal", "--name", "Marvin", "--title", title, "--mode", "deathmatch", "--map", "random", "--no-monsters");
  t.after(() => marvin.kill("SIGKILL"));
  await waitForLine(marvin, `Hosting "${title}" on `);
  const hosting = marvin.lines.find((line) => line.startsWith("Hosting"));
  assert.match(hosting, /It starts at once\.$/);
  const map = hosting.match(/ on (E[1-4]M[1-9])/)[1];

  // Before its bot is in
  await waitForLine(marvin, `Entering ${map}`, 30_000);
  const entered = marvin.lines.findIndex((line) => line.startsWith(`Entering ${map}`));
  const joined = marvin.lines.findIndex((line) => / Joining /.test(line));
  assert.ok(joined === -1 || joined > entered, marvin.lines.join("\n"));
  for (let tries = 0; !marvin.lines.some((line) => line.endsWith(`: Entering ${map}`)); tries++) {
    assert.ok(tries < 300, `no bot joined:\n${marvin.lines.join("\n")}`);
    await sleep(100);
  }
  const lobby = await player("Watcher");
  assert.match(await rowText(await lobby.waitForSelector(listing(title))), /\t2\/8\tJoinSpectateWatch$/);
});

test("a bot hosts a game with more bots, and they leave with it", async (t) => {
  const title = `Botted ${Date.now().toString(36)}`;
  const marvin = bot("--host", "--bots", "2", "--names", "quake", "--name", "Marvin", "--title", title, "--mode", "deathmatch", "--map", "E3M4", "--no-monsters");
  t.after(() => marvin.kill("SIGKILL"));
  // They are all it waits for
  await waitForLine(marvin, "Entering E3M4", 30_000);
  const bots = [...new Set(marvin.lines.map((line) => line.match(/^(\w+): Joining/)?.[1]).filter(Boolean))];
  assert.equal(bots.length, 2, marvin.lines.join("\n"));
  assert.ok(bots.every((name) => NAMES.quake.includes(name)), `${bots} aren't Quake's`);
  await Promise.all(bots.map((name) => waitForLine(marvin, `${name}: Entering E3M4`, 30_000)));
  const game = marvin.lines.find((line) => line.startsWith("Hosting")).match(/game (\w+)/)[1];
  const lobby = await player("Watcher");
  assert.match(await rowText(await lobby.waitForSelector(listing(title))), /\t3\/8\tJoinSpectateWatch$/);

  marvin.kill();
  await new Promise((resolve) => marvin.on("exit", resolve));
  await lobby.waitForSelector(listing(title), { hidden: true });
  const about = () => spawnSync("pgrep", ["-f", "--", `bot.js ${game} `]).status === 0;
  for (let tries = 0; about(); tries++) {
    assert.ok(tries < 50, "the bots are still about");
    await sleep(100);
  }
});

// A bot goes by the regions of the page it is given, see bot/address.js
test("a bot hosts in the nearest region, and looks for a game in every one", async () => {
  const here = { name: "Here", url: BROKER_URL };
  assert.equal(await nearest([{ name: "Nowhere", url: "ws://localhost:9/mqtt" }, here]), here);

  const there = { name: "There", url: await otherRegion() };
  const title = `Far away ${Date.now().toString(36)}`;
  const { id, unlist } = await listGame(there.url, title);
  try {
    const { broker, game } = await find([here, there], id);
    assert.equal(broker, there);
    assert.equal(game.title, title);
  } finally {
    await unlist();
  }
});

test("a game carries on when the broker restarts", async (t) => {
  const [host, guest] = await Promise.all([player("Host"), player("Guest")]);
  const title = `Restarted ${Date.now().toString(36)}`;
  await createGame(host, title);
  const marvin = bot("--name", "Marvin", new URL(host.url()).searchParams.get("game"));
  t.after(() => marvin.kill());
  await Promise.all([join(guest, title), waitForLine(marvin, "Joining")]);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("3/8 players"));
  await launch(host);
  await Promise.all([waitForLine(guest, "doom: 10,"), waitForLine(marvin, "Entering E1M1")]);
  await sleep(1_000);

  // As the broker does when it shuts down: every connection goes, and
  // everyone's last will is said. The host's clears its listing, the
  // guests' tell Doom that they left.
  await cutConnections();
  await waitForLine(marvin, "Back on the broker");
  for (const page of [host, guest]) await page.waitForFunction(() => document.querySelector("#status").textContent === "Connected");

  // All three still play: a guest gets moves at the game's pace again
  const received = await countPackets(guest);
  await sleep(3_000);
  const packets = await received();
  assert.ok(packets > 45, `the guest received ${packets} packets in 3 s`);
  assert.ok(await guest.$eval("#overlay", (div) => div.hidden), await guest.$eval("#message", (p) => p.textContent));
  assert.equal(marvin.exitCode, null);

  // And the lobby lists the game again
  const lobby = await player("Watcher");
  const row = await lobby.waitForSelector(listing(title));
  assert.match(await rowText(row), /3\/8\tJoinSpectateWatch/);
});

test("a phone plays with the stick and the buttons on its screen", async () => {
  const phone = await player("Phone");
  await phone.emulate(KnownDevices["iPhone 13 landscape"]);
  await createGame(phone, `Phone ${Date.now().toString(36)}`);
  await waitForLine(phone, "NET_Init:");

  // No keyboard for the waiting room's Space
  for (let tries = 0; !phone.lines.some((line) => line.startsWith("doom: 10,")); tries++) {
    assert.ok(tries < 60, `the game did not start:\n${phone.lines.join("\n")}`);
    await phone.tap("#touch [data-action=start]");
    await sleep(250);
  }

  // What spectators see tells where the player is
  await phone.evaluate(() => (Module.onWatch = (watch) => (window.marine = watch.players[0])));
  const marine = async () => (await phone.waitForFunction(() => window.marine)).jsonValue();
  const before = await marine();

  // The left thumb pushes the stick up, the right one drags across
  const [left, right] = [await phone.touchscreen.touchStart(150, 250), await phone.touchscreen.touchStart(600, 200)];
  await left.move(150, 150);
  for (let x = 600; x <= 700; x += 10) await right.move(x, 200);
  await sleep(1_000);
  await Promise.all([left.end(), right.end()]);
  const after = await marine();

  assert.notDeepEqual([after.x, after.y], [before.x, before.y], "the stick moves the player");
  assert.notEqual(after.angle, before.angle, "the drag turns the player");
});

test("a player who closes the tab doesn't stall the others", async () => {
  const [host, bob, carol] = await Promise.all([player("Host"), player("Bob"), player("Carol")]);
  const title = `Leaving ${Date.now().toString(36)}`;
  await createGame(host, title);
  await Promise.all([join(bob, title), join(carol, title)]);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("3/8 players"));
  await launch(host);
  await Promise.all([waitForLine(bob, "doom: 10,"), waitForLine(carol, "doom: 10,")]);
  await sleep(1_000);

  // Doom would wait for Carol's moves until she times out, 10 s, and send
  // Bob a keepalive now and then. A game going on sends him 35 a second.
  const received = await countPackets(bob);
  await carol.close();
  await sleep(3_000);
  const packets = await received();
  assert.ok(packets > 45, `Bob received ${packets} packets in 3 s`);
});

test("a bot that is killed doesn't stall the others", async (t) => {
  const [host, bob] = await Promise.all([player("Host"), player("Bob")]);
  const title = `Killed ${Date.now().toString(36)}`;
  await createGame(host, title);
  const marvin = bot("--name", "Marvin", new URL(host.url()).searchParams.get("game"));
  t.after(() => marvin.kill());
  await Promise.all([join(bob, title), waitForLine(marvin, "Joining")]);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("3/8 players"));
  await launch(host);
  await Promise.all([waitForLine(bob, "doom: 10,"), waitForLine(marvin, "Entering E1M1")]);
  await sleep(1_000);

  // As with a closed tab: the broker says the bot's goodbye for it
  const received = await countPackets(bob);
  marvin.kill("SIGKILL");
  await sleep(3_000);
  const packets = await received();
  assert.ok(packets > 45, `Bob received ${packets} packets in 3 s`);
});

test("spectators watch a game from above, with the scores", async () => {
  const [host, guest] = await Promise.all([player("Hanna"), player("Ozzy")]);
  const title = `Watched ${Date.now().toString(36)}`;
  await startGame(host, guest, title);

  const fan = await player("Fan");
  const watch = await fan.waitForSelector(action(title, "Watch"));
  await Promise.all([fan.waitForNavigation(), watch.click()]);
  await fan.waitForFunction(() => document.querySelectorAll(".match tbody tr").length === 2);
  const names = await fan.$$eval(".match tbody tr", (rows) => rows.map((tr) => tr.cells[0].textContent));
  assert.deepEqual(names.sort(), ["Hanna", "Ozzy"]);
  assert.equal(await fan.$eval(".match thead th:nth-child(2)", (th) => th.textContent), "Frags");

  // The map, and the marines on it
  await fan.waitForFunction(() => document.querySelector(".match .banner").hidden, { timeout: 30_000 });
  const pixels = await fan.$eval(".match canvas", (canvas) => {
    const { data } = canvas.getContext("2d").getImageData(0, 0, canvas.width, canvas.height);
    return data.filter((value, i) => i % 4 === 3 && value > 0).length;
  });
  assert.ok(pixels > 1000, `${pixels} pixels drawn`);

  await host.close();
  await fan.waitForFunction(() => document.querySelector(".match .banner").textContent === "Game over");
});

test("spectators learn when a host doesn't share its game", async () => {
  const host = await player("Hermit");
  const title = `Private ${Date.now().toString(36)}`;
  await createGame(host, title);
  // As a host on a build from before spectators, once Doom runs
  await host.waitForFunction(() => document.querySelector("#loading").hidden);
  await host.evaluate(() => (Module.onWatch = undefined));
  await launch(host);

  const fan = await player("Fan");
  const watch = await fan.waitForSelector(action(title, "Watch"));
  await Promise.all([fan.waitForNavigation(), watch.click()]);
  await fan.waitForSelector(".match .banner");
  await fan.waitForFunction(
    () => document.querySelector(".match .banner").textContent === "This game's host doesn't share it with spectators",
    { timeout: 20_000 },
  );
});

// Wait until the host's server talks to this one, it sends waiting room
// news every second
async function spectate(fan, title) {
  // Found and clicked at once, as the row is redrawn when players join
  const click = (title) => {
    const row = [...document.querySelectorAll("#games tbody tr")].find((tr) => tr.cells[0].firstChild.textContent === title);
    const link = [...(row?.querySelectorAll("a") ?? [])].find((a) => a.textContent === "Spectate");
    link?.click();
    return link;
  };
  await Promise.all([fan.waitForNavigation(), fan.waitForFunction(click, {}, title)]);
  await fan.waitForFunction(() => window.Module?.net);
  const received = await countPackets(fan);
  for (let tries = 0; (await received()) < 2; tries++) {
    assert.ok(tries < 100, `the server never answered:\n${fan.lines.join("\n")}`);
    await sleep(100);
  }
}

// What the host's Doom server sends, by recipient, over some time
async function hostPackets(host, ms) {
  const game = new URL(host.url()).searchParams.get("game");
  const mqtt = await MqttClient.connect(BROKER_URL);
  const sent = new Map();
  mqtt.onmessage = (topic) => {
    const to = Number(topic.split("/")[3]);
    sent.set(to, (sent.get(to) ?? 0) + 1);
  };
  await mqtt.subscribe(`doomq/games/${game}/+/1`);
  await sleep(ms);
  mqtt.close();
  return sent;
}

test("spectators watch in Doom, all from one copy of the game", async () => {
  const [host, guest, ann, ben] = await Promise.all([player("Hanna"), player("Ozzy"), player("Ann"), player("Ben")]);
  const title = `Spectated ${Date.now().toString(36)}`;
  await createGame(host, title);
  await join(guest, title);
  await Promise.all([spectate(ann, title), spectate(ben, title)]);
  // Spectators aren't players
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("2/8 players"));
  await launch(host);
  await Promise.all([guest, ann, ben].map((page) => waitForLine(page, "doom: 10,")));
  // Space or a click switches player, from the host's marine on
  const watching = (name) => ann.waitForFunction((name) => document.querySelector("#hint").textContent === `Watching ${name}.`, {}, name);
  await watching("Hanna");
  await ann.focus("#canvas");
  await ann.keyboard.press("Space");
  await watching("Ozzy");
  await ann.click("#canvas");
  await watching("Hanna");
  await sleep(1_000);

  // The host sends the game to where all spectators listen, peer 0, once,
  // and to each of them only now and then
  const received = await Promise.all([ann, ben].map(countPackets));
  const sent = await hostPackets(host, 3_000);
  const toGuest = Math.max(...[...sent].filter(([to]) => to > 1 && to < 2 ** 31).map(([, count]) => count));
  const toEach = [...sent].filter(([to]) => to >= 2 ** 31).map(([, count]) => count);
  assert.ok(toGuest > 90, `${toGuest} packets to the guest in 3 s`);
  assert.ok(Math.abs(sent.get(0) - toGuest) < 15, `${sent.get(0)} packets to spectators, ${toGuest} to the guest`);
  assert.ok(toEach.every((count) => count < 10), `${toEach} packets to each spectator`);
  for (const count of await Promise.all(received.map((count) => count()))) {
    assert.ok(count > 90, `a spectator received ${count} packets in 3 s`);
  }
});

test("a spectator who falls behind doesn't hold up the game", async () => {
  const [host, guest, fan] = await Promise.all([player("Hanna"), player("Ozzy"), player("Fan")]);
  const title = `Slow fan ${Date.now().toString(36)}`;
  await createGame(host, title);
  await join(guest, title);
  await spectate(fan, title);
  await launch(host);
  await Promise.all([waitForLine(guest, "doom: 10,"), waitForLine(fan, "doom: 10,")]);
  await sleep(1_000);

  // As a phone that suspends the tab: no acknowledgements, no keepalives
  const cdp = await fan.createCDPSession();
  await cdp.send("Debugger.enable");
  await cdp.send("Debugger.pause");
  const received = await countPackets(guest);
  await sleep(4_000);
  const packets = await received();
  await cdp.send("Debugger.resume");
  assert.ok(packets > 120, `the guest received ${packets} packets in 4 s`);
});

test("a spectator whose tab stops for seconds stays in step", { skip: !process.env.DISPLAY && "needs a display" }, async (t) => {
  // Bots that move: a tic that takes the place of another then differs
  const title = `Stopped fan ${Date.now().toString(36)}`;
  const marvin = bot("--host", "--bots", "3", "--players", "4", "--mode", "deathmatch", "--no-monsters", "--name", "Marvin", "--title", title);
  t.after(() => marvin.kill());
  await waitForLine(marvin, `Hosting "${title}"`);
  const [, game] = marvin.lines.join("\n").match(/game ([0-9a-f]{12})/);
  const headful = await puppeteer.launch({ headless: false, args: ["--no-sandbox", "--mute-audio"] });
  try {
    const fan = await player("Fan", { from: headful });
    await fan.goto(`${WEB_URL}/index.html?game=${game}&spectate`);
    await waitForLine(fan, "doom: 10,", 30_000);
    // Doom checks that the game is the same everywhere from tic 128 on
    await sleep(5_000);

    // In a hidden tab only the frame clock runs Doom, see D_SetHidden in
    // doom/src/doom/d_main.c. Stopped, as a browser may, more tics come
    // than Doom keeps, see D_HasRoomForTic in doom/src/d_loop.c
    await (await fan.browserContext().newPage()).bringToFront();
    await fan.waitForFunction(() => Module.frameClock);
    for (let stops = 0; stops < 3; stops++) {
      await fan.evaluate(() => Module.frameClock.postMessage(0));
      await sleep(6_000);
      await fan.evaluate(() => Module.frameClock.postMessage(Math.floor(1000 / 35)));
      await sleep(5_000);
      assert.ok(await fan.$eval("#overlay", (div) => div.hidden), await fan.$eval("#message", (p) => p.textContent));
    }
  } finally {
    await headful.close();
  }
});

test("a host can keep a game to its players", async () => {
  const [host, lobby] = await Promise.all([player("Hermit"), player("Fan")]);
  const title = `Players only ${Date.now().toString(36)}`;
  await host.click("#create [name=spectators]");
  await createGame(host, title);

  const row = await lobby.waitForSelector(listing(title));
  assert.match(await rowText(row), /1\/8\tJoin$/);
  await lobby.goto(`${WEB_URL}/?game=${new URL(host.url()).searchParams.get("game")}&spectate`);
  await lobby.waitForSelector("#overlay:not([hidden])");
  assert.equal(await lobby.$eval("#message", (p) => p.textContent), "This game's host doesn't let anyone watch.");

  await lobby.goto(`${WEB_URL}/index.html`);
  await host.waitForFunction(() => document.querySelector("#loading").hidden);
  await launch(host);
  // No watching from above either
  await lobby.waitForFunction(
    (title) => [...document.querySelectorAll("#games tbody tr")].some((tr) => tr.cells[0].firstChild.textContent === title && tr.lastChild.textContent === "Join"),
    {},
    title,
  );
});

// The QR code over a game: what it says, and where it takes a phone,
// see test/qr.test.js for the code itself
async function invitation(page, figure, caption) {
  await page.waitForFunction((figure, caption) => document.querySelector(`${figure}:not([hidden]) figcaption`)?.textContent === caption, {}, figure, caption);
  const href = await page.$eval(figure, (figure) => figure.dataset.href);
  return Object.fromEntries(new URL(href).searchParams);
}

test("a screen at a booth shows a QR code over a game, to spectate or to play", async () => {
  const host = await player("Hanna");
  const title = `Booth ${Date.now().toString(36)}`;
  await createGame(host, title);
  const game = new URL(host.url()).searchParams.get("game");
  const fan = await player("Fan");
  await fan.goto(`${WEB_URL}/index.html?watch=${game}&qr=play`);
  assert.deepEqual(await invitation(fan, ".match .invite", "Scan to play"), { game });

  await fan.click("#watch .qr-choice [data-qr=spectate]");
  assert.deepEqual(await invitation(fan, ".match .invite", "Scan to spectate"), { game, spectate: "1" });
  assert.equal(new URL(fan.url()).searchParams.get("qr"), "spectate");
  await fan.click('#watch .qr-choice [data-qr=""]');
  assert.ok(await fan.$eval(".match .invite", (figure) => figure.hidden));
  assert.equal(new URL(fan.url()).searchParams.has("qr"), false);
});

test("a spectator's QR code takes a phone to play while the game has room, and full screen too", async () => {
  const host = await player("Hanna");
  const title = `Booth ${Date.now().toString(36)}`;
  await host.click("#create [name=joinmidgame]");
  await createGame(host, title);
  const game = new URL(host.url()).searchParams.get("game");
  const fan = await player("Fan");
  await spectate(fan, title);
  assert.ok(await fan.$eval(".screen .invite", (figure) => figure.hidden));
  await fan.click("#game .qr-choice [data-qr=play]");
  assert.deepEqual(await invitation(fan, ".screen .invite", "Scan to play"), { game });

  // No joining once it runs, the phone spectates instead
  await launch(host);
  await fan.bringToFront();
  assert.deepEqual(await invitation(fan, ".screen .invite", "Scan to spectate"), { game, spectate: "1" });

  // Doom's F, for spectators too, takes the QR code along
  await waitForLine(fan, "doom: 10,");
  await fan.focus("#canvas");
  await fan.keyboard.press("KeyF");
  await fan.waitForFunction(() => document.fullscreenElement?.matches(".screen") && !document.querySelector(".screen .invite").hidden);
});

test("stats show what goes through the broker for a game, once asked for", async () => {
  const [host, guest, fan] = await Promise.all([player("Hanna"), player("Ozzy"), player("Fan")]);
  const title = `Measured ${Date.now().toString(36)}`;
  await startGame(host, guest, title);
  const game = new URL(host.url()).searchParams.get("game");

  // In the lobby, under the game
  await fan.bringToFront();
  const stats = listing(title).replace(/\)$/, '//span[@class="stats"])');
  // As soon as the host has them, filled in as the row is
  await fan.waitForSelector(stats, { timeout: 15_000 });
  assert.ok(await fan.$eval(stats, (span) => !span.checkVisibility()), "shown before asked for");
  await fan.click(".games .stats-toggle");
  assert.match(await fan.$eval(stats, (span) => span.checkVisibility() && span.textContent), /^\d+\smessages\/s · [\d.]+\sKB\/s · \d+\sms$/);

  // From above, over the map and with the scores, as the lobby left it
  await fan.goto(`${WEB_URL}/index.html?watch=${game}`);
  await fan.waitForFunction(() => document.querySelector(".match .hud:not([hidden])") && document.querySelectorAll(".match tbody tr").length === 2);
  assert.match(await fan.$eval(".match .hud", (hud) => hud.textContent), /^\d+\smessages\/s[\d.]+\sKB\/s through LavinMQ$/);
  const pings = await fan.$$eval(".match tbody tr", (rows) => rows.map((tr) => [tr.cells[0].textContent, tr.querySelector(".ping").textContent]));
  assert.deepEqual(pings.find(([name]) => name === "Hanna"), ["Hanna", "host"]);
  assert.match(pings.find(([name]) => name === "Ozzy")[1], /^\d+\sms$/);

  // In Doom, with everyone's round trip, until turned off
  const ann = await player("Ann");
  await ann.goto(`${WEB_URL}/index.html?game=${game}&spectate&stats=on`);
  await ann.waitForSelector(".screen .hud:not([hidden])");
  const lines = await ann.$$eval(".screen .hud .player", (lines) => lines.map((p) => [...p.children].map((span) => span.textContent)));
  assert.deepEqual(lines[0], ["Hanna", "host"]);
  assert.equal(lines[1][0], "Ozzy");
  await ann.click("#game .stats-toggle");
  assert.ok(await ann.$eval(".screen .hud", (hud) => hud.hidden));
  assert.equal(await ann.evaluate(() => localStorage.getItem("doomq:stats")), null);
});

test("eight players fill a deathmatch", async () => {
  const names = ["Hanna", "Ozzy", "Bea", "Rex", "Kim", "Yuki", "Wes", "Olle"];
  const [host, ...guests] = await Promise.all(names.map((name) => player(name)));
  const title = `Eight ${Date.now().toString(36)}`;
  await createGame(host, title);
  for (const guest of guests) await join(guest, title);
  await host.waitForFunction(() => document.querySelector("#details").textContent.includes("8/8 players"));
  await launch(host);
  await Promise.all(guests.map((guest) => waitForLine(guest, "doom: 10,")));

  // Every marine made it into the level, as spectators see it
  const game = new URL(host.url()).searchParams.get("game");
  const mqtt = await MqttClient.connect(BROKER_URL);
  const snapshot = new Promise((resolve) => {
    mqtt.onmessage = (topic, payload) => resolve(JSON.parse(new TextDecoder().decode(payload)));
  });
  await mqtt.subscribe(`doomq/watch/${game}`);
  const { players } = await snapshot;
  mqtt.close();
  assert.deepEqual(players.map((p) => p.name).sort(), [...names].sort());
  assert.deepEqual(players.map((p) => p.number).sort(), [0, 1, 2, 3, 4, 5, 6, 7]);
});

test("a player far away doesn't slow the game down", async () => {
  const [host, guest] = await Promise.all([player("Stockholm"), player("Auckland")]);
  // About 310 ms there and back, give or take 100 ms, in order as over TCP
  await guest.evaluateOnNewDocument(() => {
    const delay = () => 155 + Math.random() * 100;
    const wait = setInterval(() => {
      if (!window.Module?.net) return;
      clearInterval(wait);
      const { send, recv } = Module.net;
      const held = [];
      let sent = 0;
      let received = 0;
      Module.net.send = (to, data) => {
        sent = Math.max(sent, performance.now() + delay());
        setTimeout(() => send(to, data), sent - performance.now());
      };
      Module.net.recv = () => {
        for (let packet; (packet = recv()); ) held.push({ packet, at: (received = Math.max(received, performance.now() + delay())) });
        return held[0]?.at <= performance.now() ? held.shift().packet : undefined;
      };
    }, 50);
  });
  await guest.reload();
  await guest.waitForFunction(() => document.querySelector("#status").textContent === "Connected");
  await startGame(host, guest, `Far away ${Date.now().toString(36)}`);

  // How fast the game goes, as spectators see it, once its clocks settled
  const game = new URL(host.url()).searchParams.get("game");
  const mqtt = await MqttClient.connect(BROKER_URL);
  const snapshots = [];
  mqtt.onmessage = (topic, payload) => snapshots.push([performance.now(), JSON.parse(new TextDecoder().decode(payload)).time]);
  await mqtt.subscribe(`doomq/watch/${game}`);
  await sleep(5_000);
  snapshots.length = 0;
  await sleep(10_000);
  mqtt.close();
  const [[start, from], [end, to]] = [snapshots[0], snapshots.at(-1)];
  const speed = (to - from) / ((end - start) / 1000);
  assert.ok(speed > 33, `${speed.toFixed(1)} tics a second, full speed is 35`);
});

test("the pages about DooMQ count what's on the broker", async () => {
  const [host, guest] = await Promise.all([player("Hanna"), player("Ozzy")]);
  await startGame(host, guest, `Counted ${Date.now().toString(36)}`);

  const context = await browser.createBrowserContext();
  contexts.push(context);
  const reader = await context.newPage();
  await reader.goto(`${WEB_URL}/index.html`);
  await Promise.all([reader.waitForNavigation(), reader.click(".bar a.nav[href$='how.html']")]);
  assert.equal(new URL(reader.url()).pathname, "/how.html");
  for (const page of ["how.html", "why-mqtt.html"]) {
    await reader.goto(`${WEB_URL}/${page}`);
    await reader.waitForSelector("#now:not([hidden])");
    assert.match(await reader.$eval("#now", (p) => p.textContent), /^Right now: \d+ games? in progress, \d+ players/);
  }

  // And from any page to the games themselves
  await Promise.all([reader.waitForNavigation(), reader.click('.bar a.nav[href="./?watch="]')]);
  assert.equal(new URL(reader.url()).search, "?watch=");
  await reader.waitForSelector(".bar a.nav[aria-current]");
  assert.equal(await reader.$eval(".bar a.nav[aria-current]", (a) => a.textContent), "Watch games");
});

test("the message flow page shows a game's messages", async () => {
  const [host, guest] = await Promise.all([player("Hanna"), player("Ozzy")]);
  const title = `Flowing ${Date.now().toString(36)}`;
  await startGame(host, guest, title);

  const context = await browser.createBrowserContext();
  contexts.push(context);
  const reader = await context.newPage();
  await reader.goto(`${WEB_URL}/index.html`);
  await Promise.all([reader.waitForNavigation(), reader.click(".bar a.nav[href$='flow.html']")]);
  assert.equal(new URL(reader.url()).pathname, "/flow.html");

  // The host sends a packet a tic and the guest one back: about 70 a second
  await reader.waitForFunction(
    (title) => {
      const row = [...document.querySelectorAll("#flow-games tr")].find((tr) => tr.cells[0].textContent.startsWith(title));
      return row && Number(row.cells[3].textContent.replace(/\D/g, "")) > 50;
    },
    {},
    title,
  );
  const tile = await reader.$eval('.kind[data-kind="packets"]', (tile) => tile.innerText);
  assert.match(tile, /^Doom packets\s+\d+ a second\s/);
  assert.match(await reader.$eval("#tail", (pre) => pre.textContent), /PUBLISH {2}doomq\/games\/[0-9a-f]{12}\/\d+\/\d+ {2}\d+ B {2}game data/);
});

test("a saved game can be resumed", async () => {
  const [host, guest, lobby] = await Promise.all([player("Hanna"), player("Gus"), player("Lou")]);
  const title = `Saved ${Date.now().toString(36)}`;
  await host.select("#create [name=map]", "E1M3");
  await startGame(host, guest, title, "coop");

  // The page autosaves every 2 minutes, every player saves the same tic
  const mqtt = await MqttClient.connect(BROKER_URL);
  const shared = new Promise((resolve) => (mqtt.onmessage = resolve));
  await mqtt.subscribe(`doomq/saves/${new URL(host.url()).searchParams.get("game")}`);
  await autosave(host);
  await Promise.all([waitForLine(guest, "doom: 13,"), shared]);
  mqtt.close();
  await Promise.all([host.close(), guest.close()]);

  // Once the game is over the lobby offers to resume it
  const save = await lobby.waitForSelector(savedGame(title));
  assert.match(await save.evaluate((tr) => tr.innerText), /\nHanna's co-op on E1M3, 2 players\s+just now\tResume$/);
  const savedId = await save.$eval("a", (a) => new URL(a.href).searchParams.get("resume"));
  await Promise.all([lobby.waitForNavigation(), save.$eval("a", (a) => a.click())]);
  await lobby.waitForFunction(() => document.querySelector("#details").textContent.endsWith("1/2 players"));

  // It starts by itself once as many players as saved have joined
  const latecomer = await player("Gil");
  await latecomer.waitForSelector(savedGame(title), { hidden: true });
  await join(latecomer, title);
  await Promise.all([waitForLine(lobby, "doom: 10,"), waitForLine(latecomer, "doom: 10,")]);
  assert.match(await lobby.$eval("#details", (p) => p.textContent), /E1M3 · 2\/2 players/);

  // Its first save replaces the one it was resumed from
  await autosave(lobby);
  const watcher = await player("Wes");
  await sleep(1_000);
  const resumable = await watcher.$$eval("#saves a", (links) => links.map((a) => new URL(a.href).searchParams.get("resume")));
  assert.ok(!resumable.includes(savedId), "the old save is still there");
});

// The host records its game, see doom/src/doom/d_replay.c, and publishes
// it 30 s in, and every 30 s from then on
test("a game can be watched again as it went, while it runs", { timeout: 120_000 }, async () => {
  const [host, guest, late] = await Promise.all(["Host", "Guest", "Late"].map((name) => player(name, { args: ["-hash"] })));
  const title = `Replayed ${Date.now().toString(36)}`;
  await startGame(host, guest, title);
  // The host makes up the first moves of a player who joins
  await sleep(3_000);
  await join(late, title);
  await waitForLine(late, "doom: 10,");
  await late.focus("#canvas");
  await late.keyboard.down("KeyW");
  await sleep(1_500);
  await late.keyboard.up("KeyW");

  const fan = await player("Fan", { args: ["-hash"] });
  const replay = await fan.waitForSelector(replayOf(title), { timeout: 45_000 });
  assert.match(await rowText(replay), /^Replayed \w+Host's deathmatch on E1M1, 3 players\t0:30\tnow\tWatch$/);
  await Promise.all([fan.waitForNavigation(), replay.$eval("a", (a) => a.click())]);
  await waitForLine(fan, "doom: 10,");
  await fan.waitForFunction(() => document.querySelector("#details").textContent.startsWith("Replay of a running game · "));
  await fan.waitForFunction(() => document.querySelector("#hint").textContent === "Watching Host.");

  // Faster than the game, up to where the replay has got to
  await fan.click("#replay [data-speed='8']");
  await waitForLine(fan, "hash: 1015 ", 20_000);
  assertSameGame([host, fan], 25);

  // And from wherever it seeks to
  const seeking = { lines: [] };
  fan.on("console", (message) => seeking.lines.push(message.text()));
  await fan.$eval("#replay .seek", (seek) => {
    seek.value = 350;
    seek.dispatchEvent(new Event("change"));
  });
  await waitForLine(seeking, "hash: 700 ", 20_000);
  assert.ok(hashes(seeking).has("35"), "the replay went back to its start, to get to 350");
  assertSameGame([host, seeking], 15);
});

// Hosts a game, changes its save on the broker, and resumes it. Returns
// what the player is told.
async function resumeDamaged(damage) {
  const [host, lobby] = await Promise.all([player("Breaker"), player("Lou")]);
  const title = `Broken ${Date.now().toString(36)}`;
  await createGame(host, title, "coop");
  await launch(host);

  const game = new URL(host.url()).searchParams.get("game");
  const mqtt = await MqttClient.connect(BROKER_URL);
  const stored = new Promise((resolve) => (mqtt.onmessage = (topic, payload) => resolve(payload)));
  await mqtt.subscribe(`doomq/savedata/${game}`);
  await autosave(host);
  const data = gunzipSync(await stored);
  await host.close(); // no more saves to overwrite this one
  damage(data);
  mqtt.publish(`doomq/savedata/${game}`, gzipSync(data), { retain: true });
  mqtt.close();

  // Doom's error, not the shutdown messages that follow it on stderr
  const save = await lobby.waitForSelector(savedGame(title));
  await Promise.all([lobby.waitForNavigation(), save.$eval("a", (a) => a.click())]);
  await lobby.waitForSelector("#overlay:not([hidden])", { timeout: 30_000 });
  return lobby.$eval("#message", (p) => p.textContent);
}

test("Doom's errors reach the player", async () => {
  // The save's end of file marker, its last byte
  assert.equal(await resumeDamaged((data) => (data[data.length - 1] ^= 0xff)), "Bad savegame");
});

// Anyone can publish a save. Doom uses much of one as indexes into its own
// tables, and checks them as it reads them.
test("a save can't point Doom outside the game", async () => {
  // After the 54 byte header, padded to 56: the first player's marine, then
  // the player's state, one of three
  assert.equal(await resumeDamaged((data) => (data[60] = 99)), "Bad savegame: player state 99");
});

test("a save for another game than the lobby says is refused", async () => {
  // The header's map: E1M2, where the game was saved on E1M1
  assert.equal(await resumeDamaged((data) => (data[42] = 2)), "The saved game is damaged.");
});

// A link to a real site with ?broker= would take players to anyone's broker
test("an address only picks the broker where the config lets it", async () => {
  const visit = async (config) => {
    const context = await browser.createBrowserContext();
    contexts.push(context);
    const page = await context.newPage();
    await page.setRequestInterception(true);
    page.on("request", (request) =>
      config && request.url().endsWith("/js/config.js")
        ? request.respond({ contentType: "text/javascript", body: `export default ${JSON.stringify(config)};` })
        : request.continue(),
    );
    await page.goto(`${WEB_URL}/index.html?broker=ws://localhost:9/mqtt`);
    await page.waitForFunction(() => document.querySelector("#status").textContent !== "Connecting…");
    return page;
  };

  // As written by bin/configure-broker.js and the Docker image
  const real = await visit({ brokers: { local: BROKER_URL } });
  assert.equal(await real.$eval("#status", (status) => status.textContent), "Connected");
  assert.equal(new URL(await real.$eval("#watch-all", (a) => a.href)).searchParams.get("broker"), null);
  // One region, nothing to pick
  assert.equal(await real.$eval("#regions", (label) => label.hidden), true);
  assert.equal(new URL(await real.$eval("#watch-all", (a) => a.href)).searchParams.get("region"), null);

  // The config in the repository, for development
  const development = await visit();
  assert.match(await development.$eval("#status", (status) => status.textContent), /Could not connect to ws:\/\/localhost:9\//);
  assert.equal(new URL(await development.$eval("#watch-all", (a) => a.href)).searchParams.get("broker"), "ws://localhost:9/mqtt");
});

// A page with config.js as written for these brokers, see bin/configure-broker.js
async function withRegions(brokers) {
  const context = await browser.createBrowserContext();
  contexts.push(context);
  const page = await context.newPage();
  const config = { brokers, names: { ams: "Amsterdam", syd: "Sydney" } };
  await page.setRequestInterception(true);
  page.on("request", (request) =>
    request.url().endsWith("/js/config.js")
      ? request.respond({ contentType: "text/javascript", body: `export default ${JSON.stringify(config)};` })
      : request.continue(),
  );
  return page;
}

// Publishes a listing, retained. Resolves to its game's id and what
// takes it away.
async function listGame(url, title) {
  const id = Date.now().toString(16).padStart(12, "0").slice(-12);
  const game = { title, host: "Ozzy", mode: "coop", skill: 3, map: "E1M1", monsters: true, players: 1, maxPlayers: 4, state: "waiting" };
  const mqtt = await MqttClient.connect(url);
  mqtt.publish(`doomq/lobby/${id}`, JSON.stringify(game), { retain: true });
  const unlist = async () => {
    mqtt.publish(`doomq/lobby/${id}`, "", { retain: true });
    await sleep(100);
    mqtt.close();
  };
  return { id, unlist };
}

// Every region has a broker, and games, of its own
test("the lobby lists the games of every region, and starts new ones in the one picked", async () => {
  const sydney = await otherRegion();
  const page = await withRegions({ ams: BROKER_URL, syd: sydney });
  const title = `Down under ${Date.now().toString(36)}`;
  const { unlist } = await listGame(sydney, title);
  const regionOf = async (selector) => new URL(await page.$eval(selector, (a) => a.href)).searchParams.get("region");

  try {
    await page.goto(`${WEB_URL}/index.html`);
    await page.waitForFunction(() => document.querySelector("#status").textContent === "Connected");
    const row = await page.waitForSelector(listing(title));
    assert.equal(await row.$eval(".region", (tag) => tag.textContent), "Sydney");
    assert.match(await rowText(row), /Ozzy's co-op on E1M1, Hurt me plenty\t1\/4\tJoinSpectate$/);
    assert.equal(await regionOf(action(title, "Join")), "syd");

    // New games start in the region picked, Amsterdam to start with
    assert.deepEqual(await page.$$eval("#region option", (options) => options.map((o) => `${o.value} ${o.textContent}`)), ["ams Amsterdam", "syd Sydney"]);
    assert.equal(await page.$eval("#region", (select) => select.value), "ams");
    assert.equal(await regionOf("#watch-all"), "ams");
    await page.select("#region", "syd");
    assert.equal(new URL(page.url()).search, "", "the lobby stays");
    assert.equal(await regionOf("#watch-all"), "syd");

    // On Sydney's broker
    const mqtt = await MqttClient.connect(sydney);
    const listed = new Promise((resolve) => (mqtt.onmessage = (topic, payload) => payload.length && resolve(JSON.parse(new TextDecoder().decode(payload)))));
    await page.click("#quick button");
    await page.waitForFunction(() => location.search.includes("game="));
    const game = new URL(page.url()).searchParams;
    assert.equal(game.get("region"), "syd");
    await mqtt.subscribe(`doomq/lobby/${game.get("game")}`);
    assert.equal((await listed).state, "waiting");
    mqtt.close();

    // The next visit starts there, and so does watching all games
    await page.goto(`${WEB_URL}/index.html`);
    await page.waitForFunction(() => document.querySelector("#region").value === "syd");
    await page.goto(`${WEB_URL}/index.html?watch=`);
    await page.waitForFunction(() => document.querySelector("#watch h1").textContent === "Spectating in Sydney");
    assert.equal(await page.$eval("#nothing", (p) => p.textContent), "No games in progress in Sydney right now. This page shows them as soon as they start.");

    // And the others' a click away
    const regions = (nav) => page.$$eval(`${nav} a`, (links) => links.map((a) => `${a.textContent}${a.ariaCurrent ? " here" : ""}`));
    assert.deepEqual(await regions("#watch-regions"), ["Amsterdam", "Sydney here"]);
    await Promise.all([page.waitForNavigation(), page.click("#watch-regions a:first-child")]);
    assert.equal(new URL(page.url()).searchParams.get("region"), "ams");
    await page.waitForFunction(() => document.querySelector("#watch h1").textContent === "Spectating in Amsterdam");
    assert.deepEqual(await regions("#watch-regions"), ["Amsterdam here", "Sydney"]);

    // The message flow too
    await page.goto(`${WEB_URL}/flow.html`);
    await page.waitForFunction(() => document.querySelector("#broker-name").textContent === "LavinMQ, Sydney");
    assert.deepEqual(await regions("#flow-regions"), ["Amsterdam", "Sydney here"]);
    await Promise.all([page.waitForNavigation(), page.click("#flow-regions a:first-child")]);
    assert.equal(new URL(page.url()).searchParams.get("region"), "ams");
    await page.waitForFunction(() => document.querySelector("#broker-name").textContent === "LavinMQ, Amsterdam");
    assert.deepEqual(await regions("#flow-regions"), ["Amsterdam here", "Sydney"]);
  } finally {
    await unlist();
  }
});

test("the lobby lists the games of the regions it reaches, and tells of the others", async () => {
  const page = await withRegions({ ams: BROKER_URL, syd: "ws://localhost:9/mqtt" });
  const title = `Up over ${Date.now().toString(36)}`;
  const { unlist } = await listGame(BROKER_URL, title);
  try {
    await page.goto(`${WEB_URL}/index.html`);
    const row = await page.waitForSelector(listing(title));
    assert.equal(await row.$eval(".region", (tag) => tag.textContent), "Amsterdam");
    await page.waitForFunction(() => document.querySelector("#status").textContent !== "Connecting…");
    assert.match(await page.$eval("#status", (status) => status.textContent), /^Sydney: Could not connect to ws:\/\/localhost:9\//);
  } finally {
    await unlist();
  }
});

// A deploy writes its commit to commit.txt, see reloadOnDeploy in doomq.js
test("the lobby and watching load a deploy's code, a game keeps its own", async () => {
  const context = await browser.createBrowserContext();
  contexts.push(context);
  const page = await context.newPage();
  let commit = "1111111";
  await page.setRequestInterception(true);
  page.on("request", (request) =>
    request.url().endsWith("/commit.txt") ? request.respond({ contentType: "text/plain", body: commit }) : request.continue(),
  );
  // A check a minute, ten a second here
  await page.evaluateOnNewDocument(() => {
    const every = window.setInterval;
    window.setInterval = (callback, ms, ...args) => every(callback, ms === 60_000 ? 100 : ms, ...args);
  });
  const mark = () => page.evaluate(() => (window.loaded = true));
  const marked = () => page.evaluate(() => window.loaded === true);

  await page.goto(`${WEB_URL}/index.html`);
  await page.waitForFunction(() => document.querySelector("#status").textContent === "Connected");
  await sleep(300);
  await mark();

  // Not with a field half filled in
  await page.type("#create [name=title]", "Half");
  commit = "2222222";
  await sleep(500);
  assert.ok(await marked());
  await Promise.all([page.waitForNavigation(), page.evaluate(() => document.activeElement.blur())]);
  assert.equal(await marked(), false);

  // A game that opens from the lobby keeps the code it started with
  await page.waitForFunction(() => document.querySelector("#status").textContent === "Connected");
  await sleep(300);
  await page.click("#quick button");
  await page.waitForFunction(() => location.search.includes("game="));
  await mark();
  commit = "3333333";
  await sleep(500);
  assert.ok(await marked());

  // Watching holds no game
  await page.goto(`${WEB_URL}/index.html?watch=`);
  await sleep(300);
  await mark();
  commit = "4444444";
  await page.waitForNavigation();
  assert.equal(await marked(), false);
});

// Anyone can publish listings, also for games that don't exist
test("a flood of listings doesn't grow the pages without end", async () => {
  const fake = { title: "Flood", host: "Nobody", mode: "coop", skill: 3, map: "E1M1", monsters: true, players: 1, maxPlayers: 4, state: "playing" };
  const ids = Array.from({ length: 150 }, (_, i) => i.toString(16).padStart(12, "f"));
  const mqtt = await MqttClient.connect(BROKER_URL);
  const publish = (payload) => ids.forEach((id) => mqtt.publish(`doomq/lobby/${id}`, payload, { retain: true }));
  publish(JSON.stringify(fake));

  try {
    const lobby = await player("Lou");
    await lobby.waitForFunction(() => document.querySelectorAll("#games tbody tr").length >= 100);
    await sleep(500);
    assert.equal(await lobby.$$eval("#games tbody tr", (rows) => rows.length), 100);

    await Promise.all([lobby.waitForNavigation(), lobby.click("#watch-all")]);
    await lobby.waitForFunction(() => document.querySelectorAll(".match").length >= 24);
    await sleep(500);
    assert.equal(await lobby.$$eval(".match", (matches) => matches.length), 24);
  } finally {
    publish("");
    mqtt.close();
  }
});

test("a game carries on with the download the lobby started", async () => {
  const host = await player("Quick");
  const files = [];
  host.on("request", (request) => {
    const file = new URL(request.url()).pathname.split("/").pop();
    if (["doom.js", "doom.wasm", "freedoom1.wad"].includes(file)) files.push(file);
  });
  // Not kept from the visit before, and slow enough to open the game halfway through
  await host.evaluate(() => caches.delete("doomq"));
  const cdp = await host.createCDPSession();
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: 0, downloadThroughput: 10e6, uploadThroughput: 10e6 });
  await host.reload();
  await host.waitForFunction(() => document.querySelector("#preload").textContent.startsWith("Downloading Doom: "));

  await createGame(host, `Quick ${Date.now().toString(36)}`);
  assert.match(await host.$eval("#loading-text", (p) => p.textContent), /^(Downloading Doom… |Connecting)/);
  await launch(host);
  assert.deepEqual(files.sort(), ["doom.js", "doom.wasm", "freedoom1.wad"]);
});

test("the lobby keeps Doom for the next visit", async () => {
  const page = await player("Returning");
  await page.waitForSelector("#preload.ready");
  const files = [];
  page.on("request", (request) => {
    const file = new URL(request.url()).pathname.split("/").pop();
    if (["doom.js", "doom.wasm", "freedoom1.wad"].includes(file)) files.push(file);
  });
  await page.reload();
  await page.waitForSelector("#preload.ready");
  assert.deepEqual(files, []);
});

test("a name and Enter start a game", async () => {
  const host = await player("Speedy");
  await host.click("#name", { count: 3 });
  await host.type("#name", "Swift");
  await Promise.all([host.waitForNavigation(), host.keyboard.press("Enter")]);
  await host.waitForFunction(() => document.querySelector("#title").textContent === "Swift's game");
  assert.ok(new URL(host.url()).searchParams.has("host"));
});

test("music starts with the first click, at Doom's music volume", async () => {
  const page = await player("Listener");
  const paused = () => page.$eval("#music", (audio) => audio.paused);
  assert.ok(await paused(), "playing before anyone clicked");
  await page.click("#name");
  await page.waitForFunction(() => !document.querySelector("#music").paused);

  // Off in the lobby is off in the game too
  await page.click("#music-toggle");
  assert.ok(await paused());
  assert.match(await page.evaluate(() => localStorage.getItem("doomq:default.cfg")), /^music_volume\s+0$/m);
  await page.reload();
  await page.click("#name");
  await sleep(500);
  assert.ok(await paused(), "playing although turned off");
});

test("Doom settings outlive the page", async () => {
  const host = await player("Tweaker");
  const defaults = await (await fetch(`${WEB_URL}/default.cfg`)).text();
  const config = defaults.replace(/^music_volume\s+\d+$/m, "music_volume                  3");
  await host.evaluate((config) => localStorage.setItem("doomq:default.cfg", config), config);
  await createGame(host, `Settings ${Date.now().toString(36)}`);
  await launch(host);

  // Leaving saves what Doom has in memory, which it loaded from storage
  await host.goto(`${WEB_URL}/index.html`);
  const saved = await host.evaluate(() => [localStorage.getItem("doomq:default.cfg"), localStorage.getItem("doomq:doomq.cfg")]);
  assert.match(saved[0], /^music_volume\s+3$/m);
  assert.match(saved[1], /^player_name\s+"Tweaker"$/m);
});

test("a hidden tab keeps playing", { skip: !process.env.DISPLAY && "needs a display" }, async () => {
  // Muted, as Chrome spares tabs that play sound, and without the flags
  // Puppeteer adds to turn background throttling off
  const headful = await puppeteer.launch({
    headless: false,
    args: ["--no-sandbox", "--mute-audio"],
    ignoreDefaultArgs: [
      "--disable-background-timer-throttling",
      "--disable-renderer-backgrounding",
      "--disable-backgrounding-occluded-windows",
    ],
  });
  try {
    const [host, guest] = await Promise.all([player("Hider", { from: headful }), player("Seeker", { from: headful })]);
    await startGame(host, guest, `Hidden ${Date.now().toString(36)}`);

    await (await host.browserContext().newPage()).bringToFront();
    assert.equal(await host.evaluate(() => document.visibilityState), "hidden");
    const received = await countPackets(guest);
    await sleep(10_000);
    // At least half speed, a throttled host manages about 3 packets per second
    const packets = await received();
    assert.ok(packets > 175, `guest received ${packets} packets in 10 s`);
  } finally {
    await headful.close();
  }
});
