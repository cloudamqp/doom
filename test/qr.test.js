import { test } from "node:test";
import assert from "node:assert/strict";
import { qrModules, qrSvg } from "../web/js/qr.js";

// Rows of modules in hex, the leftmost first. Phones read them, and so does
// OpenCV's QRCodeDetector.
const hex = (modules) => modules.map((row) => BigInt(`0b${row.map(Number).join("")}`).toString(16).padStart(Math.ceil(row.length / 4), "0"));

test("a QR code is the one a scanner reads the text from", () => {
  assert.deepEqual(hex(qrModules("DooMQ")), [
    "1fc77f",
    "105141",
    "174e5d",
    "17425d",
    "17555d",
    "104941",
    "1fd57f",
    "000b00",
    "154212",
    "089047",
    "0b651b",
    "1cbc42",
    "02d553",
    "0016a6",
    "1fc2eb",
    "1043b0",
    "175ae7",
    "174866",
    "175d1d",
    "104c42",
    "1fd95f",
  ]);
  assert.deepEqual(hex(qrModules("https://doom.lavinmq.com/?game=0123456789ab&spectate=1&region=syd")), [
    "1fcc95517f",
    "10413e4f41",
    "1757f7d15d",
    "175faf1f5d",
    "1756e2795d",
    "105d554341",
    "1fd555557f",
    "001c400600",
    "17c8c5fe7c",
    "0f9d70092a",
    "0b46cd73c7",
    "0dafd0e761",
    "03dd4d7ed7",
    "1411daa922",
    "00dbb88efb",
    "0b33ece7f0",
    "08dd90bc77",
    "1f3425d9aa",
    "166fb25eab",
    "1b84e7c081",
    "07613f5edc",
    "0e06422908",
    "167d254eb9",
    "1b0ca131f0",
    "04f407d955",
    "1e1430ada0",
    "124c818683",
    "118e50d5a3",
    "116cdd7ffd",
    "001f0aaf18",
    "1fc2399557",
    "10585de71b",
    "175530aff5",
    "1755e564d9",
    "17513ac107",
    "104d67f751",
    "1fd8fe5ad7",
  ]);
});

test("a QR code is as small as its text lets it be", () => {
  const size = (length) => qrModules("x".repeat(length)).length;
  // Versions 1 to 10 at error correction level M
  assert.deepEqual([14, 15, 26, 42, 62, 84, 106, 122, 152, 180, 213].map(size), [21, 25, 25, 29, 33, 37, 41, 45, 49, 53, 57]);
  assert.throws(() => qrModules("x".repeat(214)), /Too long/);
  assert.match(qrSvg("DooMQ"), /^<svg [^>]*viewBox="0 0 29 29"/);
});

test("a QR code has its finder and timing patterns, and level M with its mask", () => {
  const modules = qrModules("https://doom.lavinmq.com/?game=0123456789ab&region=syd");
  const size = modules.length;
  for (const [x, y] of [[0, 0], [size - 7, 0], [0, size - 7]]) {
    const finder = modules.slice(y, y + 7).map((row) => row.slice(x, x + 7).map(Number).join(""));
    assert.deepEqual(finder, ["1111111", "1000001", "1011101", "1011101", "1011101", "1000001", "1111111"]);
  }
  for (let i = 8; i < size - 8; i++) assert.equal(modules[6][i], i % 2 === 0);
  // The format: 5 bits and 10 of BCH code, masked
  const bits = [0, 1, 2, 3, 4, 5, 7, 8].map((y) => modules[y][8]).concat([7, 5, 4, 3, 2, 1, 0].map((x) => modules[8][x]));
  const format = bits.reduceRight((value, bit) => (value << 1) | bit, 0) ^ 0x5412;
  let remainder = format >> 10;
  for (let i = 0; i < 10; i++) remainder = (remainder << 1) ^ ((remainder >>> 9) * 0x537);
  assert.equal(format >> 13, 0, "level M");
  assert.equal(format, ((format >> 10) << 10) | (remainder & 0x3ff));
});
