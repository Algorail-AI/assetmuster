/**
 * Temporary files for comparing tables larger than memory (compare-cli.ts). Each scanned item goes
 * into one of `BUCKETS` buckets by what it belongs to, so that everything checked together is read
 * back together, and one bucket at a time is all that memory holds. A bucket too large even for
 * that is divided again, so it does not matter how much one table, or one asset, has.
 *
 * The files hold inventory values, so they are encrypted with a key that exists only in this
 * process: whatever becomes of the files, a killed run leaves nothing readable. The encryption
 * also authenticates, so a file cut short or changed is an error, never a smaller table.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, mkdtempSync, openSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { Item } from './compare.js';

export const BUCKETS = 128;
/** Serialized bytes a bucket gathers in memory before they go to its file. */
const FLUSH_BYTES = 128 * 1024;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** The serialized bytes, of both tables together, that are read back at once. */
const MAX_PART_BYTES = 64 * 1024 * 1024;
/** A bucket with more is divided by the next byte of the same hash, at most this many times. */
const SPLIT = 16;
const MAX_DEPTH = 8;

/** The asset id an item's key names, or else its `assetId`; unchecked, as stored. */
function assetOf(item: Item): string | undefined {
  return (
    /^(?:ASSET|CHANGE)#(.*)$/s.exec(item.pk)?.[1] ??
    /(?:^|#)ASSET#([^#]*)$/.exec(item.sk)?.[1] ??
    (typeof item.assetId === 'string' ? item.assetId : undefined)
  );
}

/**
 * Where an item goes, as a hash: its asset's, so a head meets its record, listing, search entries
 * and the history entry its own run gave it. What one asset can have any number of goes by its own
 * key instead, and is checked by itself: a ledger entry, every other history entry, and an
 * identifier's claim or lookup.
 */
function unitOf(item: Item, runId: string): Buffer {
  const own = `${item.pk}\u0000${item.sk}`;
  const alone =
    item.sk.startsWith('LEDGER#') ||
    item.pk.startsWith('ID#') ||
    (item.pk.startsWith('CHANGE#') && item.runId !== runId);
  return createHash('sha256')
    .update(alone ? own : (assetOf(item) ?? own))
    .digest();
}
export const bucketOf = (item: Item, runId: string): number =>
  unitOf(item, runId).readUInt32BE(0) % BUCKETS;

type Side = 'old' | 'new';
const SIDES: Side[] = ['old', 'new'];

export class Spool {
  private readonly dir: string;
  private readonly key = randomBytes(32);
  private readonly waiting = new Map<string, { items: Item[]; bytes: number }>();
  private readonly written = new Map<string, { chunks: number; bytes: number; largest: number }>();

  /** Makes its own folder inside `parent`, for this user alone. `runId`: the run being proven. */
  constructor(
    parent: string,
    private readonly runId: string,
    private readonly maxPart = MAX_PART_BYTES,
  ) {
    this.dir = mkdtempSync(join(parent, 'compare-'));
  }

  add(side: Side, item: Item) {
    this.put(`${side}-${bucketOf(item, this.runId)}`, item);
  }

  private put(name: string, item: Item) {
    const w = this.waiting.get(name) ?? { items: [], bytes: 0 };
    w.items.push(item);
    // An estimate is enough: it only decides when to write.
    w.bytes += serialize(item).length;
    this.waiting.set(name, w);
    if (w.bytes >= FLUSH_BYTES) this.flush(name);
  }

  private flush(name: string) {
    const w = this.waiting.get(name);
    if (!w || w.items.length === 0) return;
    const done = this.written.get(name) ?? { chunks: 0, bytes: 0, largest: 0 };
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${name}/${done.chunks}`));
    const body = Buffer.concat([cipher.update(serialize(w.items)), cipher.final()]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    appendFileSync(join(this.dir, name), Buffer.concat([size, iv, cipher.getAuthTag(), body]), {
      mode: 0o600,
    });
    this.written.set(name, {
      chunks: done.chunks + 1,
      bytes: done.bytes + body.length,
      largest: Math.max(done.largest, body.length),
    });
    this.waiting.delete(name);
  }

  /** Everything added, in parts that share nothing, each small enough to hold. */
  *parts(): Generator<Record<Side, Item[]>> {
    for (let b = 0; b < BUCKETS; b++) yield* this.part(String(b), 0);
  }

  private *part(path: string, depth: number): Generator<Record<Side, Item[]>> {
    for (const side of SIDES) this.flush(`${side}-${path}`);
    const bytes = SIDES.reduce((n, s) => n + (this.written.get(`${s}-${path}`)?.bytes ?? 0), 0);
    if (bytes > this.maxPart && depth < MAX_DEPTH) {
      for (const side of SIDES) {
        const name = `${side}-${path}`;
        for (const item of this.items(name)) {
          const next = unitOf(item, this.runId).readUInt8(4 + depth) % SPLIT;
          this.put(`${name}.${next}`, item);
        }
        rmSync(join(this.dir, name), { force: true });
      }
      for (let n = 0; n < SPLIT; n++) yield* this.part(`${path}.${n}`, depth + 1);
      return;
    }
    yield { old: [...this.items(`old-${path}`)], new: [...this.items(`new-${path}`)] };
  }

  /** One file's items, with one chunk of it in memory at a time. */
  private *items(name: string): Generator<Item> {
    const { chunks, largest } = this.written.get(name) ?? { chunks: 0, largest: 0 };
    if (chunks === 0) return;
    const file = openSync(join(this.dir, name), 'r');
    try {
      const next = (length: number) => {
        const out = Buffer.alloc(length);
        for (let at = 0; at < length;) {
          const n = readSync(file, out, at, length - at, null);
          if (n === 0) throw new Error('a temporary file is cut short');
          at += n;
        }
        return out;
      };
      for (let chunk = 0; chunk < chunks; chunk++) {
        const head = next(4 + IV_BYTES + TAG_BYTES);
        const size = head.readUInt32BE(0);
        // Not authenticated: a changed size must not ask for gigabytes.
        if (size > largest) throw new Error('a temporary file was changed');
        const iv = head.subarray(4, 4 + IV_BYTES);
        const decipher = createDecipheriv('aes-256-gcm', this.key, iv, {
          authTagLength: TAG_BYTES,
        });
        decipher.setAAD(Buffer.from(`${name}/${chunk}`));
        decipher.setAuthTag(head.subarray(4 + IV_BYTES));
        const body = Buffer.concat([decipher.update(next(size)), decipher.final()]);
        yield* deserialize(body) as Item[];
      }
    } finally {
      closeSync(file);
    }
  }

  close() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
