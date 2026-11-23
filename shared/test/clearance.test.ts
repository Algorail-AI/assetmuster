import { describe, expect, it } from 'vitest';
import {
  clearanceFromSetting,
  clearanceVariable,
  DEFAULT_CLEARANCE,
  highestCeiling,
  isCleared,
  parseClearanceVariable,
  ROLES,
} from '../src/clearance.js';
import { compileSchema, validateSchema } from '../src/schema/compile.js';

describe('clearance levels', () => {
  it('clears a field at or under the ceiling, and nothing unexpected', () => {
    const levels = ['internal', 'confidential', 'restricted'] as const;
    for (const [i, ceiling] of levels.entries())
      for (const [j, field] of levels.entries()) expect(isCleared(field, ceiling)).toBe(j <= i);
    for (const odd of ['public', 'secret', '', undefined, null, 1, 'Internal'])
      expect(isCleared(odd, 'restricted')).toBe(false);
  });

  it('takes the highest of several ceilings, internal when there are none', () => {
    expect(highestCeiling([])).toBe('internal');
    expect(highestCeiling(['internal', 'restricted', 'confidential'])).toBe('restricted');
    expect(highestCeiling(['confidential', 'internal'])).toBe('confidential');
  });

  it('ships the accepted defaults', () => {
    expect(DEFAULT_CLEARANCE).toEqual({
      administrator: 'restricted',
      auditor: 'restricted',
      steward: 'confidential',
      operator: 'internal',
      reader: 'internal',
    });
    expect(Object.isFrozen(DEFAULT_CLEARANCE)).toBe(true);
  });
});

describe('the deployment setting', () => {
  it('defaults when absent and fills roles left out', () => {
    expect(clearanceFromSetting(undefined)).toEqual(DEFAULT_CLEARANCE);
    expect(clearanceFromSetting({})).toEqual(DEFAULT_CLEARANCE);
    expect(clearanceFromSetting({ reader: 'confidential', administrator: 'internal' })).toEqual({
      ...DEFAULT_CLEARANCE,
      reader: 'confidential',
      administrator: 'internal',
    });
  });

  it('refuses an unknown role, an unknown level and anything but an object', () => {
    expect(() => clearanceFromSetting({ robot: 'internal' })).toThrow(
      /clearance.robot is not a role/,
    );
    expect(() => clearanceFromSetting(JSON.parse('{"__proto__":"internal"}'))).toThrow(
      /not a role/,
    );
    expect(() => clearanceFromSetting({ reader: 'public' })).toThrow(
      /clearance.reader must be one of internal, confidential, restricted/,
    );
    expect(() => clearanceFromSetting({ reader: 'RESTRICTED' })).toThrow(/must be one of/);
    for (const bad of [null, [], 'restricted', 3])
      expect(() => clearanceFromSetting(bad)).toThrow(/must be an object/);
  });
});

describe('MUSTER_CLEARANCE', () => {
  it('round-trips every role in role order', () => {
    const text = clearanceVariable(DEFAULT_CLEARANCE);
    expect(Object.keys(JSON.parse(text))).toEqual([...ROLES]);
    expect(parseClearanceVariable(text)).toEqual(DEFAULT_CLEARANCE);
  });

  it('refuses anything that is not exactly the five roles with a level', () => {
    const all: Record<string, string> = { ...DEFAULT_CLEARANCE };
    const four = Object.fromEntries(Object.entries(all).filter(([role]) => role !== 'reader'));
    for (const [text, problem] of [
      [undefined, /not set/],
      ['', /not set/],
      ['{', /not valid JSON/],
      ['[]', /must be an object/],
      ['null', /must be an object/],
      [JSON.stringify(four), /exactly these roles/],
      [JSON.stringify({ ...all, robot: 'internal' }), /exactly these roles/],
      [JSON.stringify({ ...four, robot: 'internal' }), /exactly these roles/],
      [JSON.stringify({ ...all, reader: 'public' }), /MUSTER_CLEARANCE.reader must be one of/],
      [JSON.stringify({ ...all, reader: null }), /must be one of/],
    ] as const)
      expect(() => parseClearanceVariable(text), String(text)).toThrow(problem);
  });
});

describe('sensitivity in the schema', () => {
  const doc = (sensitivity?: string) => ({
    schemaVersion: '1.0',
    assetTypes: [{ name: 'server', label: 'Server' }],
    identifierTypes: [
      { name: 'hostname', label: 'Hostname', strength: 'weak', namespace: { kind: 'global' } },
    ],
    fields: [
      { name: 'owner', label: 'Owner', type: 'string', ...(sensitivity ? { sensitivity } : {}) },
    ],
  });

  it('has three levels, internal by default', () => {
    expect(compileSchema(doc()).fields.get('owner')?.sensitivity).toBe('internal');
    for (const level of ['internal', 'confidential', 'restricted'])
      expect(compileSchema(doc(level)).fields.get('owner')?.sensitivity).toBe(level);
  });

  it('refuses public, pointing at internal, and any other word plainly', () => {
    expect(validateSchema(doc('public'))).toEqual([
      {
        path: 'fields[0].sensitivity',
        message:
          "'public' is no longer a sensitivity: use 'internal', which every role may read (ADR-0012)",
      },
    ]);
    const other = validateSchema(doc('secret'));
    expect(other).toHaveLength(1);
    expect(other[0]!.message).not.toMatch(/public/);
  });
});
