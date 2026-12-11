import { describe, expect, it } from 'vitest';
import page from '../index.html?raw';

// The page's own referrer rule. Sign-in returns its one-time code in the address, and a
// referrer would carry that address to the next site the browser asks. The hosted site also
// sends Referrer-Policy: no-referrer on every response, but a deployment serving frontend/dist
// from its own web server may not: this tag is then the only protection, so it must stay.
//
// The page is parsed as a browser parses it, so a tag inside a comment does not count, and a
// second referrer tag (in any quoting or case) is caught.

describe('index.html', () => {
  const doc = new DOMParser().parseFromString(page, 'text/html');
  const referrerTags = () =>
    [...doc.querySelectorAll('meta[name]')].filter(
      (m) => m.getAttribute('name')!.trim().toLowerCase() === 'referrer',
    );

  it('tells the browser never to send a referrer, in one tag', () => {
    const tags = referrerTags();
    expect(tags).toHaveLength(1);
    expect(tags[0]!.getAttribute('content')).toBe('no-referrer');
    expect(tags[0]!.parentElement?.tagName).toBe('HEAD');
  });

  it('says so before anything loads', () => {
    const [tag] = referrerTags();
    const loads = doc.querySelectorAll(
      'script, link, style, img, iframe, object, embed, video, audio, source, base',
    );
    expect(loads.length).toBeGreaterThan(0);
    for (const el of loads)
      expect(tag!.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
