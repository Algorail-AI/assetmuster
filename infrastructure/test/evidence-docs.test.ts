import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Stack } from 'aws-cdk-lib';
import type * as s3 from 'aws-cdk-lib/aws-s3';
import { describe, expect, it } from 'vitest';
import { buildApp } from '../lib/app.js';
import { parseConfig } from '../lib/config.js';

const DATA_MODEL = fileURLToPath(new URL('../../docs/design/data-model.md', import.meta.url));
const GUIDE = fileURLToPath(new URL('../../docs/operations/deployment.md', import.meta.url));

const base = {
  environment: 'qa-dev',
  namePrefix: 'muster',
  account: '123456789012',
  region: 'us-east-1',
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
  // Every function that can write to the evidence bucket.
  processing: { enabled: true, paused: true },
  rebuild: { enabled: true, targetGeneration: 2 },
  evidenceCopy: { enabled: true, region: 'us-west-2' },
};

type Statement = { Effect: string; Action?: string | string[]; Resource?: unknown };

/**
 * The areas of the evidence bucket Muster's own functions can write: the first path parts of
 * every `s3:PutObject` grant on it, before the first wildcard. The copy's service roles write
 * the copy, not these areas, and are left out.
 */
function writtenAreas(): string[] {
  const built = buildApp(parseConfig(base));
  const storage = built.storage;
  const bucketId = storage.getLogicalId(storage.evidenceBucket.node.defaultChild as s3.CfnBucket);
  const exportName = storage.evidenceBucketArnExportName;
  const areas = new Set<string>();
  for (const stack of built.app.node.children.filter((c): c is Stack => c instanceof Stack)) {
    const template = built.app.synth().getStackByName(stack.stackName).template as {
      Resources: Record<string, { Type: string; Properties: Record<string, unknown> }>;
    };
    for (const r of Object.values(template.Resources)) {
      if (r.Type !== 'AWS::IAM::Policy') continue;
      if (/EvidenceCopyRole|EvidenceBackfillRole/.test(JSON.stringify(r.Properties.Roles)))
        continue;
      for (const s of (r.Properties.PolicyDocument as { Statement: Statement[] }).Statement) {
        const actions = ([] as string[]).concat(s.Action ?? []);
        const resource = JSON.stringify(s.Resource ?? '');
        const names = resource.includes(exportName) || resource.includes(`"${bucketId}"`);
        if (s.Effect !== 'Allow' || !names || !actions.includes('s3:PutObject')) continue;
        for (const [, path] of resource.matchAll(/"\/([^"*]*)\*"/g)) {
          const area = path!.split('/').filter(Boolean);
          // `decisions/auto/` is one area; every other is its first path part.
          areas.add(area[0] === 'decisions' ? `${area[0]}/${area[1]}/` : `${area[0]}/`);
        }
      }
    }
  }
  return [...areas].sort();
}

const doc = readFileSync(DATA_MODEL, 'utf8');

/** The rows of section 6.2's table: each prefix's area, and whether the row says it is planned. */
function layout(): { area: string; planned: boolean }[] {
  const section = doc.split('### 6.2 What lives in S3')[1]!.split('\n### ')[0]!;
  return section
    .split('\n')
    .filter((l) => l.startsWith('| `'))
    .map((l) => {
      const prefix = /^\| `([^`]+)`/.exec(l)![1]!;
      const parts = prefix.split('/');
      const area = parts[0] === 'decisions' ? `${parts[0]}/${parts[1]}/` : `${parts[0]}/`;
      return { area, planned: /\bplanned\b/i.test(l) };
    });
}

describe('the data model says what is actually stored and copied', () => {
  it('lists exactly the areas the functions write as built, and every other as planned', () => {
    const written = writtenAreas();
    // The application writes these three; a change to them changes the data model too.
    expect(written).toEqual(['decisions/auto/', 'observations/', 'raw/']);
    expect(
      layout()
        .filter((r) => !r.planned)
        .map((r) => r.area)
        .sort(),
    ).toEqual(written);
  });

  it('names exactly the built areas and the control table as the recovery set', () => {
    // The sentence that names the set.
    const recovery = /The \*\*minimum recovery set\*\*([^]*?\.)\s/.exec(doc)![1]!;
    const named = [...recovery.matchAll(/`([a-z/]+\/)`/g)].map((m) => m[1]).sort();
    expect(named).toEqual(writtenAreas());
    expect(recovery).toContain('control table');
    expect(recovery).not.toMatch(/audit cop|assignments|manual override/i);
  });

  it('keeps each planned area in the layout, marked planned', () => {
    const rows = layout();
    for (const area of ['assignments/', 'manual/', 'artifacts/', 'exports/', 'audit/'])
      expect(rows.find((r) => r.area === area)?.planned, area).toBe(true);
  });

  it('promises nothing that is not built, and says what the copy leaves out', () => {
    const guide = readFileSync(GUIDE, 'utf8');
    // Phrases that once promised more than is built, matched across line breaks.
    const flat = (t: string) => t.replace(/\s+/g, ' ');
    for (const [text, name] of [
      [flat(doc), 'data-model.md'],
      [flat(guide), 'deployment.md'],
    ] as const)
      for (const promise of [
        /audit cop(y|ies)/i,
        /\*\*artifact\*\* in S3/,
        /content in S3/,
        /copies all of it/,
        /copied in full/,
        /live manual overrides/,
        /All evidence is written to S3/,
        /Every observation, assignment, and manual override event is written to S3/,
      ])
        expect(text, `${name}: ${promise}`).not.toMatch(promise);
    // Exports go to a bucket of their own, because they expire and this one keeps everything.
    const exportsRow = doc.split('\n').find((l) => l.startsWith('| `exports/'));
    expect(exportsRow).toMatch(/\bplanned\b/);
    expect(exportsRow).toMatch(/bucket of their own/);
    expect(exportsRow).toMatch(/exportExpiryDays/);
    // The retention table's assignment and override archives in S3 are planned.
    for (const row of ['| Assignment history', '| Manual override events']) {
      const line = doc.split('\n').find((l) => l.startsWith(row));
      expect(line, row).toMatch(/\bplanned\b/i);
    }
    // The copy holds only files encrypted with S3's own keys: both documents say what that
    // leaves out.
    for (const [text, name] of [
      [doc, 'data-model.md'],
      [guide, 'deployment.md'],
    ] as const) {
      expect(text, name).toMatch(/uploaded with KMS encryption before/);
      expect(text, name).toMatch(/s3:UpdateObjectEncryption/);
    }
  });

  it('marks every audit and artifact store that is not built as planned', () => {
    // Paragraphs and table rows, each judged on its own.
    const pieces = doc
      .split(/\n\s*\n/)
      .flatMap((p) => (p.trimStart().startsWith('|') ? p.split('\n') : [p]));
    const promises = pieces.filter((p) => /AUDIT#|`audit\/|`artifacts\//.test(p));
    expect(promises.length).toBeGreaterThanOrEqual(4);
    for (const p of promises) expect(p, p).toMatch(/\bplanned\b/i);
  });
});
