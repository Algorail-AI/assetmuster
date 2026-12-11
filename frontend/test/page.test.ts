import { describe, expect, it } from 'vitest';
import page from '../index.html?raw';

// The page's own referrer rule. Sign-in returns its one-time code in the address, and a
// referrer would carry that address to the next site the browser asks. The hosted site also
// sends Referrer-Policy: no-referrer on every response, but a deployment serving frontend/dist
// from its own web server may not: this tag is then the only protection, so it must stay.

describe('index.html', () => {
  it('tells the browser never to send a referrer, before anything loads', () => {
    const head = page.slice(0, page.indexOf('</head>'));
    const tags = head.match(/<meta\s+name="referrer"[^>]*>/gi) ?? [];
    expect(tags).toEqual(['<meta name="referrer" content="no-referrer" />']);
    const at = head.indexOf(tags[0]!);
    for (const loads of [/<script\b/i, /<link\b/i])
      expect(head.search(loads) === -1 || head.search(loads) > at).toBe(true);
    expect(page.match(/name="referrer"/g)).toHaveLength(1);
  });
});
