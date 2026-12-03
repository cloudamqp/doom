import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_PLAYERS, canJoin, isPeerId, parseListing, parseReplay, readReplayHeader, saveMatches } from "../web/js/protocol.js";

const json = (value) => new TextEncoder().encode(JSON.stringify(value));
const listing = { title: "A game", host: "Hanna", mode: "coop", skill: 3, map: "E1M3", monsters: true, players: 1, maxPlayers: 4, state: "waiting" };

// A savegame's header: description, version, then skill, episode, map and
// which of the eight players are in the game
function save({ skill, episode, map, players }) {
  const data = new Uint8Array(60);
  data.set([skill - 1, episode, map, ...Array.from({ length: MAX_PLAYERS }, (_, i) => players[i] ?? 0)], 40);
  return data;
}

test("a listing is taken as it is, or not at all", () => {
  assert.deepEqual(parseListing(json(listing)), listing);
  assert.equal(parseListing(json({ ...listing, map: "E9M9" })), null);
  assert.equal(parseListing(new TextEncoder().encode("not JSON")), null);
});

test("a running game's listing has what goes through the broker for it", () => {
  const players = [
    { number: 0, name: "Hanna", ping: null },
    { number: 1, name: "Ozzy", ping: 38 },
  ];
  const running = { ...listing, state: "playing", stats: { messages: 140, bytes: 5200, players } };
  assert.deepEqual(parseListing(json(running)), running);
  for (const stats of [
    { messages: -1, bytes: 0, players },
    { messages: 1.5, bytes: 0, players },
    { messages: 0, bytes: 0 },
    { messages: 0, bytes: 0, players: [{ number: 8, name: "Ozzy", ping: 1 }] },
    { messages: 0, bytes: 0, players: [{ number: 1, name: "Ozzy\u0007", ping: 1 }] },
    { messages: 0, bytes: 0, players: [{ number: 1, name: "Ozzy", ping: "fast" }] },
    { messages: 0, bytes: 0, players: Array.from({ length: MAX_PLAYERS + 1 }, () => players[1]) },
  ]) {
    assert.equal(parseListing(json({ ...running, stats })), null, JSON.stringify(stats));
  }
});

test("players join a running game only if its host lets them", () => {
  assert.ok(canJoin(listing));
  assert.ok(!canJoin({ ...listing, players: 4 }), "full");
  assert.ok(!canJoin({ ...listing, state: "playing" }), "from before players could join running games");
  assert.ok(!canJoin({ ...listing, state: "playing", joinMidGame: false }));
  assert.ok(canJoin({ ...listing, state: "playing", joinMidGame: true }));
  assert.ok(!canJoin({ ...listing, state: "playing", joinMidGame: true, players: 4 }), "full");
  assert.equal(parseListing(json({ ...listing, joinMidGame: "yes" })), null);
});

test("titles and names can't steer a terminal", () => {
  assert.equal(parseListing(json({ ...listing, title: "\u001b]0;gone\u0007" })), null);
  assert.equal(parseListing(json({ ...listing, host: "Hanna\r\n" })), null);
  assert.ok(parseListing(json({ ...listing, title: "Björn's spel 🔥" })));
});

test("a sender is a number from 1 to 2^32 - 1", () => {
  for (const peer of [1, 2, 0xffffffff]) assert.ok(isPeerId(peer), String(peer));
  for (const peer of [0, -1, 1.5, 2 ** 32, NaN, Infinity]) assert.ok(!isPeerId(peer), String(peer));
});

test("a savegame matches the game it is said to be", () => {
  const data = save({ skill: 3, episode: 1, map: 3, players: [1, 1, 0, 0] });
  assert.ok(saveMatches(data, listing, 2));
  assert.ok(!saveMatches(data, listing, 4), "more players than marines");
  assert.ok(!saveMatches(data, { ...listing, map: "E1M4" }, 2), "another map");
  assert.ok(!saveMatches(data, { ...listing, skill: 5 }, 2), "another skill");
  assert.ok(!saveMatches(data.subarray(0, 40), listing, 2), "no header");
});

test("a replay's summary tells how long it is, in how many segments", () => {
  const replay = { ...listing, players: 3, tics: 4201, segments: 2, savedAt: Date.now(), format: 1 };
  assert.deepEqual(parseReplay(json(replay)), replay);
  assert.equal(parseReplay(json({ ...replay, segments: 0 })), null);
  assert.equal(parseReplay(json({ ...replay, segments: 721 })), null, "more than a day of them");
  assert.equal(parseReplay(json({ ...replay, format: 2 })), null);
});

test("a segment of a replay starts with who played, from when and for how long", () => {
  const data = new Uint8Array(263);
  data.set([..."DQRP"].map((c) => c.charCodeAt(0)));
  data.set([1, 4, 0, 0, 0x10, 0x69, 0, 0, 0x10, 0x68], 4);
  assert.deepEqual(readReplayHeader(data), { players: 4, start: 4201, tics: 4200 });
  assert.equal(readReplayHeader(data.subarray(0, 262)), null, "too short");
  data[4] = 2;
  assert.equal(readReplayHeader(data), null, "another version");
});
