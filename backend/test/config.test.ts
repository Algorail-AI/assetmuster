import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig } from '../src/config.js';

const settings = {
  MUSTER_OBSERVATIONS_TABLE: 'obs-from-argument',
  MUSTER_CONTROL_TABLE: 'control-from-argument',
  MUSTER_EVIDENCE_BUCKET: 'bucket-from-argument',
  MUSTER_EVIDENCE_BUCKET_OWNER: '111111111111',
};

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('loadConfig', () => {
  it('reads the required settings from the settings it is given, not the process environment', () => {
    vi.stubEnv('MUSTER_OBSERVATIONS_TABLE', 'obs-from-process');
    vi.stubEnv('MUSTER_CONTROL_TABLE', 'control-from-process');
    vi.stubEnv('MUSTER_EVIDENCE_BUCKET', 'bucket-from-process');
    vi.stubEnv('MUSTER_EVIDENCE_BUCKET_OWNER', '222222222222');
    const config = loadConfig(settings);
    expect(config).toMatchObject({
      observationsTable: 'obs-from-argument',
      controlTable: 'control-from-argument',
      evidenceBucket: { name: 'bucket-from-argument', owner: '111111111111' },
    });
  });

  it('refuses a required setting missing from the settings given, even when the process has it', () => {
    vi.stubEnv('MUSTER_CONTROL_TABLE', 'control-from-process');
    const missing: Record<string, string> = { ...settings };
    delete missing.MUSTER_CONTROL_TABLE;
    expect(() => loadConfig(missing)).toThrow('missing environment variable MUSTER_CONTROL_TABLE');
  });

  it('reads the process environment when given nothing', () => {
    vi.stubEnv('MUSTER_OBSERVATIONS_TABLE', 'obs-from-process');
    vi.stubEnv('MUSTER_CONTROL_TABLE', 'control-from-process');
    vi.stubEnv('MUSTER_EVIDENCE_BUCKET', 'bucket-from-process');
    vi.stubEnv('MUSTER_EVIDENCE_BUCKET_OWNER', '222222222222');
    expect(loadConfig().controlTable).toBe('control-from-process');
  });

  it("refuses an evidence bucket without its owner's account", () => {
    const missing: Record<string, string> = { ...settings };
    delete missing.MUSTER_EVIDENCE_BUCKET_OWNER;
    expect(() => loadConfig(missing)).toThrow(
      'missing environment variable MUSTER_EVIDENCE_BUCKET_OWNER',
    );
    for (const owner of ['1111', 'arn:aws:iam::111111111111:root', ' 111111111111'])
      expect(() => loadConfig({ ...settings, MUSTER_EVIDENCE_BUCKET_OWNER: owner }), owner).toThrow(
        'the evidence bucket owner must be a 12-digit account ID',
      );
  });
});
