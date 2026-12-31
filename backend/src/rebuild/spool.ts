/**
 * Temporary files for comparing tables larger than memory (compare-cli.ts). Each scanned item goes
 * into one of `BUCKETS` buckets by what it belongs to, so that everything checked together is read
 * back together, and one bucket at a time is all that memory holds.
 *
 * The files hold inventory values, so they are encrypted with a key that exists only in this
 * process: whatever becomes of the files, a killed run leaves nothing readable. The encryption
 * also authenticates, so a file cut short or changed is an error, never a smaller table.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import type { Item } from './compare.js';

export const BUCKETS = 128;
/** Serialized bytes a bucket gathers in memory before they go to its file. */
const FLUSH_BYTES = 128 * 1024;
const IV_BYTES = 12;
const TAG_BYTES = 16;

/** The asset id an item's key names, or else its `assetId`; unchecked, as stored. */
function assetOf(item: Item): string | undefined {
  return (
    /^(?:ASSET|CHANGE)#(.*)$/s.exec(item.pk)?.[1] ??
    /(?:^|#)ASSET#([^#]*)$/.exec(item.sk)?.[1] ??
    (typeof item.assetId === 'string' ? item.assetId : undefined)
  );
}

/**
 * An item's bucket: its asset's, so a head meets its record, history, listing and search entries.
 * A ledger entry goes by its own key instead: one asset can have any number of them, and each is
 * checked by itself.
 */
export function bucketOf(item: Item): number {
  const own = `${item.pk}\u0000${item.sk}`;
  const unit = item.sk.startsWith('LEDGER#') ? own : (assetOf(item) ?? own);
  return createHash('sha256').update(unit).digest().readUInt32BE(0) % BUCKETS;
}

export class Spool {
  private readonly dir: string;
  private readonly key = randomBytes(32);
  private readonly waiting = new Map<string, { items: Item[]; bytes: number }>();
  private readonly written = new Map<string, number>();

  /** Makes its own folder inside `parent`, for this user alone. */
  constructor(parent: string) {
    this.dir = mkdtempSync(join(parent, 'compare-'));
  }

  add(table: 'old' | 'new', item: Item) {
    const name = `${table}-${bucketOf(item)}`;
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
    const chunk = this.written.get(name) ?? 0;
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv);
    cipher.setAAD(Buffer.from(`${name}/${chunk}`));
    const body = Buffer.concat([cipher.update(serialize(w.items)), cipher.final()]);
    const size = Buffer.alloc(4);
    size.writeUInt32BE(body.length);
    appendFileSync(join(this.dir, name), Buffer.concat([size, iv, cipher.getAuthTag(), body]), {
      mode: 0o600,
    });
    this.written.set(name, chunk + 1);
    this.waiting.delete(name);
  }

  /** Every item added to that bucket of that table. */
  read(table: 'old' | 'new', bucket: number): Item[] {
    const name = `${table}-${bucket}`;
    this.flush(name);
    const chunks = this.written.get(name) ?? 0;
    const out: Item[] = [];
    if (chunks === 0) return out;
    const file = readFileSync(join(this.dir, name));
    let at = 0;
    for (let chunk = 0; chunk < chunks; chunk++) {
      const size = file.readUInt32BE(at);
      const iv = file.subarray(at + 4, at + 4 + IV_BYTES);
      const tag = file.subarray(at + 4 + IV_BYTES, at + 4 + IV_BYTES + TAG_BYTES);
      at += 4 + IV_BYTES + TAG_BYTES;
      const decipher = createDecipheriv('aes-256-gcm', this.key, iv, { authTagLength: TAG_BYTES });
      decipher.setAAD(Buffer.from(`${name}/${chunk}`));
      decipher.setAuthTag(tag);
      const body = Buffer.concat([decipher.update(file.subarray(at, at + size)), decipher.final()]);
      at += size;
      for (const item of deserialize(body) as Item[]) out.push(item);
    }
    return out;
  }

  close() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}
