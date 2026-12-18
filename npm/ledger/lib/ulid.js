'use strict';

const crypto = require('node:crypto');

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

let lastTime = 0;
let lastRandom = new Uint8Array(10);

function encodeTime(now) {
  let t = now;
  const chars = new Array(10);
  for (let i = 9; i >= 0; i--) {
    chars[i] = CROCKFORD[t % 32];
    t = Math.floor(t / 32);
  }
  return chars.join('');
}

function incrementRandom(bytes) {
  const next = Uint8Array.from(bytes);
  for (let i = next.length - 1; i >= 0; i--) {
    if (next[i] < 255) {
      next[i] += 1;
      return next;
    }
    next[i] = 0;
  }
  return next;
}

function encodeRandom(bytes) {
  // 80 bits -> 16 base32 chars
  let bits = 0n;
  for (let i = 0; i < 10; i++) {
    bits = (bits << 8n) | BigInt(bytes[i]);
  }
  const chars = new Array(16);
  for (let i = 15; i >= 0; i--) {
    chars[i] = CROCKFORD[Number(bits & 31n)];
    bits >>= 5n;
  }
  return chars.join('');
}

function generateUlid(prefix = '') {
  const now = Date.now();
  if (now === lastTime) {
    lastRandom = incrementRandom(lastRandom);
  } else {
    lastTime = now;
    lastRandom = crypto.randomBytes(10);
  }
  return `${prefix}${encodeTime(now)}${encodeRandom(lastRandom)}`;
}

module.exports = { generateUlid };
