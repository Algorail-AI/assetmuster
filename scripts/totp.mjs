#!/usr/bin/env node
// Print the current six-digit TOTP code (RFC 6238: HMAC-SHA1, 30-second steps) for a base32
// secret read from standard input, so the secret never appears on a command line.
// Used by scripts/smoke-dev.sh to enroll and sign in temporary test users. No dependencies.
//
//   printf '%s' "$SECRET" | node scripts/totp.mjs [UNIX-SECONDS]
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Decode(text) {
  const clean = text.replace(/[\s=]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out = [];
  for (const ch of clean) {
    const i = ALPHABET.indexOf(ch);
    if (i < 0) throw new Error('secret is not base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function totp(key, seconds, digits = 6) {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(seconds / 30)));
  const mac = createHmac('sha1', key).update(counter).digest();
  const offset = mac[mac.length - 1] & 0x0f;
  const code = (mac.readUInt32BE(offset) & 0x7fffffff) % 10 ** digits;
  return String(code).padStart(digits, '0');
}

// Run as a command (not imported). Compare URLs, so a path with spaces or '#' still matches.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const secret = readFileSync(0, 'utf8').trim();
  if (!secret) {
    console.error('totp: no secret on standard input');
    process.exit(2);
  }
  const at = process.argv[2] === undefined ? Date.now() / 1000 : Number(process.argv[2]);
  if (!Number.isFinite(at)) {
    console.error('totp: time must be a number of seconds');
    process.exit(2);
  }
  process.stdout.write(totp(base32Decode(secret), at) + '\n');
}
