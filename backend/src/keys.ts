/**
 * DynamoDB key builders (docs/design/data-model.md 6.3). Every component that
 * comes from data is percent-encoded with the same function the validator uses,
 * so keys are unambiguous and the validator's size guarantees hold.
 */
import { createHash } from 'node:crypto';
import { encodeKeyComponent } from '@muster/shared';

const enc = encodeKeyComponent;

export const observationKeys = {
  observation: (sourceId: string, observationId: string) => ({
    pk: `SRC#${enc(sourceId)}`,
    sk: `OBS#${enc(observationId)}`,
  }),
  assignment: (sourceId: string, observationId: string, assignedAt: string) => ({
    pk: `OBS#${enc(sourceId)}#${enc(observationId)}`,
    sk: `ASSIGN#${assignedAt}`,
  }),
  /** The processing work token for one occurrence (ADR-0017 section 2). */
  todo: (sourceId: string, observationId: string, instance: string) => ({
    pk: `TODO#${enc(sourceId)}#${enc(observationId)}`,
    sk: instance,
  }),
  batchReceipt: (sourceId: string, receivedAt: string, requestId: string) => ({
    pk: `BATCH#${enc(sourceId)}`,
    sk: `${receivedAt}#${enc(requestId)}`,
  }),
};

export const controlKeys = {
  source: (sourceId: string) => ({ pk: `SOURCE#${enc(sourceId)}`, sk: 'META' }),
  /** Health lives on its own partition key so the ingest role can be limited to `HEALTH#*` writes. */
  sourceHealth: (sourceId: string) => ({ pk: `HEALTH#${enc(sourceId)}`, sk: 'STATUS' }),
  collector: (collectorId: string) => ({ pk: `COLLECTOR#${enc(collectorId)}`, sk: 'META' }),
  /** Reverse lookup from the Cognito app client id to the collector. */
  client: (clientId: string) => ({ pk: `CLIENT#${enc(clientId)}`, sk: 'COLLECTOR' }),
  schemaVersion: (version: number) => ({
    pk: 'SCHEMA',
    sk: `V#${String(version).padStart(6, '0')}`,
  }),
  schemaActive: () => ({ pk: 'SCHEMA', sk: 'ACTIVE' }),
  registry: () => ({ pk: 'SOURCEREGISTRY', sk: 'CURRENT' }),
  /** Immutable copy of a source as written at a registry version; the registry at any version is the latest copy of each record at or before it. */
  sourceVersion: (sourceId: string, version: string) => ({
    pk: `SOURCE#${enc(sourceId)}`,
    sk: `V#${version}`,
  }),
  collectorVersion: (collectorId: string, version: string) => ({
    pk: `COLLECTOR#${enc(collectorId)}`,
    sk: `V#${version}`,
  }),
  audit: (day: string, ts: string, eventId: string) => ({
    pk: `AUDIT#${day}`,
    sk: `${ts}#${enc(eventId)}`,
  }),
};

/**
 * One S3 path component from data: the key encoding plus `/`, so an id such as `a/../b` can
 * neither add path segments nor be read as a relative component by S3 or by tools that walk
 * the bucket like a file system.
 */
const component = (value: string) => enc(value).replaceAll('/', '%2F');

/** S3 object keys in the evidence bucket (data-model.md 6.2). */
export const evidenceKeys = {
  raw: (sourceId: string, receivedAt: string, requestId: string) => {
    const d = receivedAt.slice(0, 10).split('-');
    return `raw/${enc(sourceId)}/${d[0]}/${d[1]}/${d[2]}/${component(requestId)}.json`;
  },
  /**
   * One occurrence's version-2 archive object (ADR-0017 section 1):
   * `observations/<received date>/<sourceId>/<observationId>/<instance>.json`.
   */
  occurrence: (sourceId: string, receivedAt: string, observationId: string, instance: string) =>
    `observations/${receivedAt.slice(0, 10)}/${component(sourceId)}/${component(observationId)}/${component(instance)}.json`,
};

/**
 * A short, opaque reference to a storage key, for a log line or a saved stop reason that must
 * not carry the key itself: keys hold source and observation ids, identifier values and their
 * namespaces. It is `ref ` and the first 16 hex digits of the key's SHA-256. A table key is
 * hashed as the JSON array of its two parts (`["<pk>","<sk>"]`), which no two keys share
 * whatever their parts hold; an object key as its own text. An operator who has a candidate key
 * computes the same reference (docs/operations/deployment.md) and compares.
 */
export function keyRef(key: string | { pk: string; sk: string }): string {
  const text = typeof key === 'string' ? key : JSON.stringify([key.pk, key.sk]);
  return `ref ${createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16)}`;
}
