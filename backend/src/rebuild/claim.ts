/**
 * Which run owns a rebuild's target table (ADR-0017 section 13). A rebuild fills a table for hours
 * from many invocations, so two runs writing one table would mix their results without either
 * noticing. The caller (scripts/rebuild.sh) makes a random token, reads the target's `TableId`, and
 * saves both before the run exists. The run record in the control table and one item in the target
 * then carry the two: the run belongs to that caller, and the table to that run. The id is
 * DynamoDB's own, new for every table, so a table made again under the same name is another table.
 *
 * The item stays in the table after a switch, as metadata: no live role may read or write its key.
 */

/** The run record's format. A run without it was started by a runner that claimed nothing. */
export const RUN_VERSION = 2;

export const OWNER_KEY = { pk: 'REBUILD#OWNER', sk: 'RUN' } as const;

/** What the caller holds, and sends with every start and continue. */
export interface Claim {
  token: string;
  targetTableId: string;
}

/** The target table's owner item, without its key. */
export interface Owner extends Claim {
  runId: string;
  claimedAt: string;
}

const TOKEN = /^[a-f0-9]{32,64}$/;
const TABLE_ID = /^[A-Za-z0-9-]{8,64}$/;

/** A claim from a request or a stored record, or undefined when it is not one. */
export function parseClaim(value: unknown): Claim | undefined {
  const c = value as Partial<Claim> | null | undefined;
  if (
    typeof c !== 'object' ||
    c === null ||
    typeof c.token !== 'string' ||
    !TOKEN.test(c.token) ||
    typeof c.targetTableId !== 'string' ||
    !TABLE_ID.test(c.targetTableId)
  )
    return undefined;
  return { token: c.token, targetTableId: c.targetTableId };
}

export const sameClaim = (a: Claim, b: Claim) =>
  a.token === b.token && a.targetTableId === b.targetTableId;
