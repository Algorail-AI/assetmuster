import { describe, expect, it } from 'vitest';
import { installation } from '../src/installation.js';

describe('installation', () => {
  const env = { MUSTER_PREFIX: 'other', MUSTER_ENVIRONMENT: 'dev' };

  it('is the prefix and environment the function was given', () => {
    expect(installation(env)).toEqual({ prefix: 'other', environment: 'dev' });
  });

  it('refuses a missing or empty setting: a default could be another installation’s name', () => {
    for (const name of ['MUSTER_PREFIX', 'MUSTER_ENVIRONMENT'])
      for (const v of [undefined, ''])
        expect(() => installation({ ...env, [name]: v })).toThrow(
          `missing environment variable ${name}`,
        );
  });
});
