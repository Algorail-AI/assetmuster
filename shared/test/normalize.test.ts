import { describe, expect, it } from 'vitest';
import {
  normalize,
  normalizeHostname,
  normalizeIp,
  normalizeMac,
  normalizeUri,
} from '../src/normalize/index.js';

describe('normalize', () => {
  it('hostnames: lowercase, trimmed, trailing dot removed', () => {
    expect(normalizeHostname('  Synthetic-Host-01.Example.COM. ')).toBe(
      'synthetic-host-01.example.com',
    );
  });

  it('IPv4: strips leading zeros', () => {
    expect(normalizeIp('010.012.008.041')).toBe('10.12.8.41');
    expect(normalizeIp('192.0.2.1')).toBe('192.0.2.1');
  });

  it('IPv6: RFC 5952 canonical form', () => {
    expect(normalizeIp('2001:0DB8:0000:0000:0000:0000:0000:0001')).toBe('2001:db8::1');
    expect(normalizeIp('2001:db8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
    expect(normalizeIp('::FFFF:192.0.2.1')).toBe('::ffff:c000:201');
    expect(normalizeIp('fe80::1%eth0')).toBe('fe80::1%eth0');
    expect(normalizeIp('::')).toBe('::');
    expect(normalizeIp('1:2:3:4:5:6:7:8')).toBe('1:2:3:4:5:6:7:8');
  });

  it('leaves values that are not addresses alone (trimmed)', () => {
    expect(normalizeIp(' not-an-ip ')).toBe('not-an-ip');
    expect(normalizeIp('999.1.1.1')).toBe('999.1.1.1');
  });

  it('MAC: twelve lowercase hex digits with colons', () => {
    expect(normalizeMac('00-1A-2B-3C-4D-5E')).toBe('00:1a:2b:3c:4d:5e');
    expect(normalizeMac('001a.2b3c.4d5e')).toBe('00:1a:2b:3c:4d:5e');
    expect(normalizeMac('not a mac')).toBe('not a mac');
  });

  it('URI: lowercases scheme and host, keeps path, trims bare-origin slash', () => {
    expect(normalizeUri('HTTPS://Console.Example.com/s3/x')).toBe(
      'https://console.example.com/s3/x',
    );
    expect(normalizeUri('HTTPS://Example.com')).toBe('https://example.com');
    expect(normalizeUri('not a uri')).toBe('not a uri');
  });

  it('dispatches by rule and never throws', () => {
    expect(normalize('exact', ' A ')).toBe(' A ');
    expect(normalize('trim', '  a   b ')).toBe('a b');
    expect(normalize('lowercase', ' AbC ')).toBe('abc');
  });
});
