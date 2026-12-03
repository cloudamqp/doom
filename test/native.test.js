// Runs the native headless build of Doom, see doom/native/platform.c.
// Needs: make -C doom native, web/freedoom1.wad from bin/build.sh, and a
// broker with MQTT on TCP for the network games
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { MqttClient } from "../web/js/mqtt.js";
import { cutConnections } from "./broker.js";

const BOT = resolve("doom/build/native/doomq-bot");
const WAD = resolve("web/freedoom1.wad");
const MQTT_URL = process.env.MQTT_URL ?? "mqtt://guest:guest@localhost:1883";
const WS_URL = process.env.BROKER_URL ?? "ws://guest:guest@localhost:15672/mqtt";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const players = [];

after(() => players.forEach((player) => player.kill()));

// A player of a network game, its output so far is in .output
function play(game, args, { broker = MQTT_URL, env = {} } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "doomq-"));
  const player = spawn(BOT, ["-iwad", WAD, "-broker", broker, "-game", game, ...args], { cwd, env: { ...process.env, ...env } });
  player.output = "";
  player.stdout.on("data", (data) => (player.output += data));
  player.stderr.on("data", (data) => (player.output += data));
  players.push(player);
  return player;
}

async function waitForLine(player, line, timeout) {
  const deadline = Date.now() + timeout;
  while (!player.output.includes(line)) {
    assert.ok(Date.now() < deadline, `no "${line}" in:\n${player.output}`);
    await sleep(100);
  }
}

// Doom writes its settings to the working directory
const doom = (...args) => spawnSync(BOT, ["-iwad", WAD, ...args], { cwd: mkdtempSync(join(tmpdir(), "doomq-")), encoding: "utf8", timeout: 30_000 });

test("plays a demo without screen, sound or input", () => {
  const { stderr } = doom("-timedemo", "demo1");
  assert.match(stderr, /timed 7117 gametics/);
});

// E3M4 is a level that the bot knows every route of. On others, like E1M1,
// some players start where it has a hard time getting to.
test("a bot finds and frags a player that stands still", async () => {
  const game = randomBytes(6).toString("hex");
  const host = play(game, ["-server", "-nodes", "2", "-deathmatch", "-nomonsters", "-warp", "3", "4"]);
  await waitForLine(host, "NET_Init", 5_000);
  play(game, ["-connect", "1", "-bot", "5"]);

  await waitForLine(host, "doom: 14, player 2 fragged player 1", 60_000);
});

test("a game between bots carries on when the broker restarts", async () => {
  const game = randomBytes(6).toString("hex");
  const match = ["-bot", "5", "-deathmatch", "-nomonsters", "-warp", "3", "4"];
  const host = play(game, ["-server", "-nodes", "2", ...match]);
  await waitForLine(host, "NET_Init", 5_000);
  const guest = play(game, ["-connect", "1", ...match]);
  await waitForLine(host, "doom: 14,", 60_000);

  await cutConnections();
  await waitForLine(guest, "broker: back", 10_000);
  const before = host.output.length;
  await waitForLine({ get output() { return host.output.slice(before); } }, "doom: 14,", 60_000);
});

// A guest that hears nothing from its host for 10 s ends its game, it
// can't go on alone: once that freed the host's address and then sent to it
test("a guest whose host went quiet ends its game, saying so", async () => {
  const game = randomBytes(6).toString("hex");
  const match = ["-bot", "5", "-deathmatch", "-nomonsters", "-warp", "3", "4"];
  const host = play(game, ["-server", "-nodes", "2", ...match]);
  await waitForLine(host, "NET_Init", 5_000);
  const guest = play(game, ["-connect", "1", ...match]);
  await waitForLine(guest, "doom: 10,", 30_000);

  host.kill("SIGKILL");
  const [status, signal] = await new Promise((resolve) => guest.on("exit", (...exit) => resolve(exit)));
  assert.equal(signal, null, guest.output);
  assert.notEqual(status, 0);
  assert.match(guest.output, /doom: 9, Lost the game: nothing came from its host for 10 seconds\./);
});

// Not that its host left, it never was in the game
test("a player the host turns away learns why", async () => {
  const game = randomBytes(6).toString("hex");
  const match = ["-bot", "5", "-deathmatch", "-nomonsters", "-warp", "3", "4"];
  const host = play(game, ["-server", "-nodes", "2", ...match]);
  await waitForLine(host, "NET_Init", 5_000);
  const guest = play(game, ["-connect", "1", ...match]);
  await waitForLine(guest, "doom: 10,", 30_000);

  // No dropping in, without -dropin
  const late = play(game, ["-connect", "1", ...match]);
  await new Promise((resolve) => late.on("exit", resolve));
  assert.match(late.output, /doom: 7, could not join: Server is not currently accepting connections/);
});

// The game that a player who joins gets is the game itself, see
// P_ArchiveSnapshot: the host saves its game at a tic and goes on from what
// it loads, the guest doesn't, and they still have the same game. -hash
// prints a hash of it every second.
test("a game saved for a player who joins goes on the same", async () => {
  const game = randomBytes(6).toString("hex");
  const match = ["-bot", "5", "-deathmatch", "-skill", "4", "-warp", "1", "2", "-hash"];
  const host = play(game, ["-server", "-nodes", "2", "-snapshottest", "350", ...match]);
  await waitForLine(host, "NET_Init", 5_000);
  const guest = play(game, ["-connect", "1", ...match]);
  await Promise.all([host, guest].map((player) => waitForLine(player, "hash: 1050 ", 60_000)));

  const hashes = (player) => player.output.split("\n").filter((line) => line.startsWith("hash: ")).slice(0, 31);
  assert.deepEqual(hashes(guest), hashes(host));
});

const hashes = (output) => output.match(/^hash: .*$/gm);

// A replay is the game's moves, from snapshots every two minutes, see
// src/doom/d_replay.c. -singletics plays it as fast as it goes.
test("a replay plays the game it recorded, from any of its segments", () => {
  const replay = mkdtempSync(join(tmpdir(), "doomq-replay-"));
  const { stdout: game } = doom(..."-sim 5,3,1,4 -simtime 300 -seed 7 -deathmatch -nomonsters -warp 3 4 -hash".split(" "), "-recordreplay", replay);
  const { stdout: played } = doom("-playreplay", replay, "-singletics", "-hash");
  // From after the first tic, and the game ended before its last
  assert.deepEqual(hashes(played), hashes(game).slice(1, -1));

  // The second segment on its own starts two minutes in, at tic 4201
  const later = mkdtempSync(join(tmpdir(), "doomq-replay-"));
  copyFileSync(join(replay, "1"), join(later, "0"));
  copyFileSync(join(replay, "2"), join(later, "1"));
  const { stdout: rest } = doom("-playreplay", later, "-singletics", "-hash");
  assert.match(rest, /^hash: 4235 /m);
  assert.deepEqual(hashes(rest), hashes(game).slice(4235 / 35, -1));
});

test("a host publishes the replay of its game", { timeout: 90_000 }, async () => {
  const game = randomBytes(6).toString("hex");
  const mqtt = await MqttClient.connect(WS_URL);
  const published = new Map();
  mqtt.onmessage = (topic, payload) => published.set(topic, payload);
  await mqtt.subscribe(`doomq/replays/${game}`);
  await mqtt.subscribe(`doomq/replaydata/${game}/0`);

  const match = ["-bot", "5", "-deathmatch", "-nomonsters", "-warp", "3", "4", "-hash"];
  const host = play(game, ["-server", "-title", "Replayed", "-nodes", "2", "-recordreplay", "replay", ...match]);
  await waitForLine(host, "NET_Init", 5_000);
  play(game, ["-connect", "1", ...match]);

  // The first time 30 s into the game
  for (const deadline = Date.now() + 60_000; published.size < 2; await sleep(100)) {
    assert.ok(Date.now() < deadline, `no replay published:\n${host.output}`);
  }
  mqtt.close();
  const summary = JSON.parse(new TextDecoder().decode(published.get(`doomq/replays/${game}`)));
  assert.deepEqual(
    { ...summary, savedAt: undefined },
    { title: "Replayed", host: "Bot", mode: "deathmatch", skill: 3, map: "E3M4", monsters: false, players: 2, tics: 1051, segments: 1, savedAt: undefined, format: 1 },
  );

  const replay = mkdtempSync(join(tmpdir(), "doomq-replay-"));
  writeFileSync(join(replay, "0"), gunzipSync(published.get(`doomq/replaydata/${game}/0`)));
  const { stdout: played } = doom("-playreplay", replay, "-singletics", "-hash");
  assert.equal(hashes(played).length, 30);
  for (const line of hashes(played)) assert.ok(host.output.includes(`${line}\n`), `${line} is not the host's`);
});

// A deathmatch of 5 minutes between bots, played in one process in a
// fraction of a second. Returns a line per player.
function simulate(skills, seed) {
  const { stdout } = doom("-sim", skills, "-simtime", "300", "-seed", seed, "-deathmatch", "-nomonsters", "-warp", "3", "4");
  return stdout.match(/^doom: 16, .*$/gm);
}

const frags = (line) => Number(line.match(/frags (-?\d+)/)[1]);

test("bots play each other in one process, the same game for the same seed", () => {
  const results = simulate("5,1", "7");

  assert.equal(results?.length, 2, "a line per player");
  assert.match(results[0], /^doom: 16, player 1 skill 5 frags -?\d+ deaths \d+$/);
  assert.match(results[1], /^doom: 16, player 2 skill 1 frags -?\d+ deaths \d+$/);
  assert.deepEqual(simulate("5,1", "7"), results);
});

test("a bot of a higher skill wins", () => {
  for (const skills of ["5,1", "5,3", "3,1"]) {
    let [better, worse] = [0, 0];
    for (const seed of ["1", "2", "3"]) {
      const results = simulate(skills, seed);
      better += frags(results[0]);
      worse += frags(results[1]);
    }
    assert.ok(better > 1.5 * worse, `skill ${skills}: ${better} to ${worse} frags over 3 games`);
  }
});

// The broker with TLS in front of it, as in production, and a certificate
// of its own making. Returns the port and the file to trust it with.
async function tlsBroker() {
  const dir = mkdtempSync(join(tmpdir(), "doomq-tls-"));
  const [key, cert] = [join(dir, "key.pem"), join(dir, "cert.pem")];
  const subject = ["-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"];
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key, "-out", cert, ...subject], { stdio: "ignore" });
  const { hostname, port } = new URL(MQTT_URL);
  const server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) }, (socket) => {
    const broker = net.connect(Number(port) || 1883, hostname);
    socket.pipe(broker).pipe(socket);
    for (const end of [socket, broker]) end.on("error", () => {});
  });
  await new Promise((resolve) => server.listen(0, resolve));
  after(() => server.close());
  return { port: server.address().port, cert };
}

test("players connect to the broker over TLS, and only to one they can trust", async () => {
  const { port, cert } = await tlsBroker();
  const { username, password } = new URL(MQTT_URL);
  const broker = `mqtts://${username}:${password}@localhost:${port}`;
  const game = randomBytes(6).toString("hex");

  const host = play(game, ["-server", "-nodes", "2", "-deathmatch"], { broker, env: { SSL_CERT_FILE: cert } });
  await waitForLine(host, "NET_Init", 5_000);
  const guest = play(game, ["-connect", "1"], { broker, env: { SSL_CERT_FILE: cert } });
  await waitForLine(guest, "doom: 10,", 15_000);

  // Without the file, nothing vouches for the certificate
  const stranger = play(game, ["-connect", "1"], { broker });
  await waitForLine(stranger, "doom: 7, broker:", 5_000);
  assert.match(stranger.output, /certificate/);
});

// make -C doom native builds the bot's logic as a library too
const BOTLIB = resolve("doom/build/native/bot.so");
const count = (text, part) => text.split(part).length - 1;

test("a bot takes on new code while it plays", async () => {
  const lib = join(mkdtempSync(join(tmpdir(), "doomq-lib-")), "bot.so");
  copyFileSync(BOTLIB, lib);
  const game = randomBytes(6).toString("hex");
  const host = play(game, ["-server", "-nodes", "2", "-deathmatch", "-nomonsters", "-warp", "3", "4"]);
  await waitForLine(host, "NET_Init", 5_000);
  const bot = play(game, ["-connect", "1", "-bot", "5", "-bottrace", "-botlib", lib]);
  await waitForLine(host, "doom: 14, player 2 fragged player 1", 60_000);
  assert.equal(count(bot.output, "bot: loaded"), 1, bot.output);

  // A new build of the library, as make leaves it
  copyFileSync(BOTLIB, lib);
  const loaded = async (times) => {
    for (const deadline = Date.now() + 5_000; count(bot.output, "bot: loaded") < times; await sleep(100)) {
      assert.ok(Date.now() < deadline, bot.output);
    }
  };
  await loaded(2);

  // The new code plays: it tells what it is up to once a second, and
  // the game goes on in step, or Doom would have ended it
  const told = bot.output.length;
  await sleep(3_000);
  assert.match(bot.output.slice(told), /^bot 2: \d+s at /m);
  assert.equal(bot.exitCode, null, bot.output);
  assert.equal(host.exitCode, null, host.output);
});
