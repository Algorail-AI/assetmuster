import { describe, expect, it, vi } from 'vitest';
import {
  admissionProblems,
  checkSchemaRules,
  MAX_ADMISSION_PROBLEMS,
  MORE_PROBLEMS_LEFT_OUT,
  parseSchemaDocument,
} from '../src/schema/compile.js';

// Counts the schema rules' work: they check each field's default with storedValue, once a field.
const checked = vi.hoisted(() => ({ defaults: 0 }));
vi.mock('../src/observation/values.js', async (original) => {
  const real = await original<typeof import('../src/observation/values.js')>();
  return {
    ...real,
    storedValue: (...args: Parameters<typeof real.storedValue>) => {
      checked.defaults++;
      return real.storedValue(...args);
    },
  };
});

describe('schema admission: the work is bounded, not only the answer', () => {
  // 5,000 fields, each for an asset type the document does not declare (one problem each), each
  // with a default the rules check after that.
  const doc = {
    schemaVersion: '1.0',
    assetTypes: [{ name: 'server', label: 'Server' }],
    identifierTypes: [
      { name: 'hostname', label: 'Hostname', strength: 'weak', namespace: { kind: 'global' } },
    ],
    fields: Array.from({ length: 5000 }, (_, i) => ({
      name: `field${i}`,
      label: 'f',
      type: 'string',
      appliesTo: ['missing'],
      default: 'x',
    })),
  };

  it("stops Muster's own checks at the first problem it cannot list", () => {
    checked.defaults = 0;
    const { problems } = admissionProblems(doc);
    expect(problems).toHaveLength(MAX_ADMISSION_PROBLEMS + 1);
    expect(problems.at(-1)).toEqual(MORE_PROBLEMS_LEFT_OUT);
    expect(problems[0]).toEqual({
      path: 'fields[0].appliesTo[0]',
      message: "unknown asset type 'missing'",
    });
    // The checks stopped after the field whose problem could not be listed, not at the end.
    expect(checked.defaults).toBeLessThanOrEqual(MAX_ADMISSION_PROBLEMS + 1);
  });

  it('leaves the rules unbounded where stored revisions are compiled', () => {
    const { document } = parseSchemaDocument(doc);
    checked.defaults = 0;
    expect(checkSchemaRules(document!)).toHaveLength(5000);
    expect(checked.defaults).toBe(5000);
  });
});
