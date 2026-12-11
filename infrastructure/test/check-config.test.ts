import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../bin/check-config.js';

describe('check-config', () => {
  const dir = mkdtempSync(join(tmpdir(), 'check-config-'));
  const file = (name: string, body: unknown) => {
    const path = join(dir, name);
    writeFileSync(path, JSON.stringify(body));
    return path;
  };
  const example = 'config/dev.example.json';

  it('passes valid files', () => {
    const lines: string[] = [];
    expect(main([example], (l) => lines.push(l))).toBe(0);
    expect(lines).toEqual([`${example}: valid`]);
  });

  it('fails on any invalid file and says why', () => {
    const lines: string[] = [];
    const bad = file('bad.json', { environment: 'dev' });
    expect(main([example, bad], (l) => lines.push(l))).toBe(1);
    expect(lines[1]).toContain('namePrefix');
  });

  it('fails on a misspelt setting with the same message the deploy gives', () => {
    const lines: string[] = [];
    const typo = file('typo.json', {
      environment: 'dev',
      namePrefix: 'muster',
      removalPolicy: 'destroy',
      encryption: { customerManagedKey: false },
      retention: {
        observationHotDays: 400,
        rawArchiveAfterDays: 90,
        auditHotDays: 400,
        exportExpiryDays: 7,
      },
      backups: { pointInTimeRecovery: true },
      logging: { retentionDays: 90 },
      inventory: { tableGenration: 2 },
    });
    expect(main([typo], (l) => lines.push(l))).toBe(1);
    expect(lines).toEqual([
      `${typo}: Muster deployment config: inventory.tableGenration is not a setting`,
    ]);
  });

  it('needs at least one file', () => {
    const lines: string[] = [];
    expect(main([], (l) => lines.push(l))).toBe(2);
    expect(lines[0]).toContain('usage');
  });
});
