import { describe, expect, it } from 'vitest';
import { isUlid, newAssetId, newRecordId } from './ids.js';

describe('ids', () => {
  it('generates 26-character ULIDs', () => {
    const id = newAssetId();
    expect(id).toHaveLength(26);
    expect(isUlid(id)).toBe(true);
    expect(isUlid(newRecordId())).toBe(true);
  });

  it('generates unique, time-ordered ids', () => {
    const ids = Array.from({ length: 200 }, () => newAssetId());
    expect(new Set(ids).size).toBe(200);
    // ULIDs created in sequence sort in creation order (same millisecond ids are monotonic).
    expect([...ids].sort()).toEqual(ids);
  });

  it('accepts the maximum valid ULID', () => {
    expect(isUlid('7ZZZZZZZZZZZZZZZZZZZZZZZZZ')).toBe(true);
  });

  it('rejects things that are not ULIDs', () => {
    for (const bad of [
      '',
      'i-0123456789abcdef0',
      'synthetic-host.example',
      '01ARZ3NDEKTSV4RRFFQ69G5FA',
      'arn-like',
    ]) {
      expect(isUlid(bad)).toBe(false);
    }
  });
});
