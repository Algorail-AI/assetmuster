/**
 * Normalization rules for identifiers and field values (data-model.md 4.2 and 11).
 * Every rule is total: it returns a string for any input and never throws. Values
 * that cannot be normalized under a rule are returned trimmed, and the validator,
 * not the normalizer, reports the format problem.
 */
import { isIP } from 'node:net';
import type { Normalization } from '../schema/definition.js';

export function normalizeTrim(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function normalizeLowercase(value: string): string {
  return normalizeTrim(value).toLowerCase();
}

/** Lowercase, strip a trailing dot, collapse to a valid DNS name shape where possible. */
export function normalizeHostname(value: string): string {
  let v = normalizeLowercase(value);
  if (v.endsWith('.')) v = v.slice(0, -1);
  return v;
}

/** IPv4 as dotted quad without leading zeros; IPv6 in RFC 5952 canonical form. */
const DOTTED_QUAD = /^\d{1,3}(\.\d{1,3}){3}$/;

export function normalizeIp(value: string): string {
  const v = normalizeTrim(value);
  // Node's isIP() rejects zero-padded octets (010.012.008.041) because of the
  // octal ambiguity in some tools; collectors emit them anyway, so accept the
  // dotted-quad shape directly and strip the padding.
  if (DOTTED_QUAD.test(v)) {
    const octets = v.split('.').map((o) => Number.parseInt(o, 10));
    if (octets.every((o) => o <= 255)) return octets.join('.');
    return v;
  }
  if (isIP(v) === 6) return canonicalIpv6(v);
  return v;
}

function canonicalIpv6(value: string): string {
  let v = value.toLowerCase();
  let zone = '';
  const zoneIdx = v.indexOf('%');
  if (zoneIdx >= 0) {
    zone = v.slice(zoneIdx);
    v = v.slice(0, zoneIdx);
  }
  // Expand an embedded IPv4 tail (::ffff:192.0.2.1) into two hextets.
  const lastColon = v.lastIndexOf(':');
  const tail = v.slice(lastColon + 1);
  if (tail.includes('.')) {
    const octets = tail.split('.').map((o) => Number.parseInt(o, 10));
    if (octets.length === 4 && octets.every((o) => o >= 0 && o <= 255)) {
      const hi = ((octets[0]! << 8) | octets[1]!).toString(16);
      const lo = ((octets[2]! << 8) | octets[3]!).toString(16);
      v = `${v.slice(0, lastColon + 1)}${hi}:${lo}`;
    }
  }
  // Expand "::".
  let groups: string[];
  if (v.includes('::')) {
    const [head, tailPart] = v.split('::') as [string, string];
    const headGroups = head ? head.split(':') : [];
    const tailGroups = tailPart ? tailPart.split(':') : [];
    const missing = 8 - headGroups.length - tailGroups.length;
    groups = [...headGroups, ...Array<string>(Math.max(missing, 0)).fill('0'), ...tailGroups];
  } else {
    groups = v.split(':');
  }
  if (groups.length !== 8) return value.trim();
  const nums = groups.map((g) => Number.parseInt(g || '0', 16));
  if (nums.some((n) => Number.isNaN(n))) return value.trim();
  // Find the longest run of zeros (length >= 2) to compress.
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8;) {
    if (nums[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && nums[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = nums.map((n) => n.toString(16));
  let out: string;
  if (bestLen >= 2) {
    const head = hex.slice(0, bestStart).join(':');
    const rest = hex.slice(bestStart + bestLen).join(':');
    out = `${head}::${rest}`;
  } else {
    out = hex.join(':');
  }
  return out + zone;
}

/** MAC address as twelve lowercase hex digits separated by colons. */
export function normalizeMac(value: string): string {
  const hex = normalizeTrim(value)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, '');
  if (hex.length !== 12) return normalizeTrim(value);
  return hex.match(/.{2}/g)!.join(':');
}

/** Lowercase scheme and host, keep path and query as given, drop a trailing slash on a bare origin. */
export function normalizeUri(value: string): string {
  const v = normalizeTrim(value);
  try {
    const u = new URL(v);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    const s = u.toString();
    return u.pathname === '/' && !u.search && !u.hash && !v.endsWith('/') ? s.slice(0, -1) : s;
  } catch {
    return v;
  }
}

export function normalize(rule: Normalization, value: string): string {
  switch (rule) {
    case 'exact':
      return value;
    case 'trim':
      return normalizeTrim(value);
    case 'lowercase':
      return normalizeLowercase(value);
    case 'hostname':
      return normalizeHostname(value);
    case 'ip':
      return normalizeIp(value);
    case 'mac':
      return normalizeMac(value);
    case 'uri':
      return normalizeUri(value);
  }
}
