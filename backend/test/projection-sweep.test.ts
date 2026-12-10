import { beforeEach, describe, expect, it } from 'vitest';
import { keyRef } from '../src/keys.js';
import {
  runDecisionArchiveSweep,
  DEFAULT_DECISION_ARCHIVE_BUDGET,
} from '../src/processing/decision-archive-sweep.js';
import { processTodo, type DecideDeps } from '../src/processing/decide.js';
import { SweepDeadline, type HardStop } from '../src/processing/hard-stop.js';
import {
  assetIdOfHeadKey,
  processingKeys,
  shardOf,
  type OccurrenceId,
} from '../src/processing/keys.js';
import type { Decision } from '../src/processing/model.js';
import type { ProcessingMetrics } from '../src/processing/metrics.js';
import { project } from '../src/processing/project.js';
import {
  DEFAULT_PROJECTION_SWEEP_BUDGET,
  runProjectionSweep,
  type ProjectionSweepDeps,
} from '../src/processing/projection-sweep.js';
import type { ProcessingSweepBudget } from '../src/processing/sweep-run.js';
import { ValidationFailure } from '../src/processing/validate.js';
import { FakeCheckpoints } from './archive-fakes.js';
import {
  FakeDecisionIndex,
  FakeProjectIndex,
  MIN,
  occKey,
  recordingLog,
  world,
} from './sweep-kit.js';

let w: ReturnType<typeof world>;
let index: FakeProjectIndex;
let checkpoints: FakeCheckpoints;
let emitted: ProcessingMetrics[];
let hardStop: HardStop;
let rec: ReturnType<typeof recordingLog>;
let refuseCopies: boolean;

beforeEach(() => {
  w = world();
  index = new FakeProjectIndex(w.store);
  checkpoints = new FakeCheckpoints();
  emitted = [];
  hardStop = { at: Number.POSITIVE_INFINITY };
  rec = recordingLog();
  refuseCopies = false;
  const put = w.store.putDecisionObject.bind(w.store);
  w.store.putDecisionObject = async (key, body) => (refuseCopies ? 'forbidden' : put(key, body));
});

function deps(
  over: Omit<Partial<ProjectionSweepDeps>, 'budget'> & {
    budget?: Partial<ProcessingSweepBudget>;
  } = {},
): ProjectionSweepDeps {
  const { budget, ...rest } = over;
  return {
    index,
    checkpoints,
    store: w.store,
    hardStop,
    metrics: (m) => void emitted.push(m),
    log: rec.log,
    now: w.now,
    sleep: async () => undefined,
    ...rest,
    budget: { ...DEFAULT_PROJECTION_SWEEP_BUDGET, ...budget },
  };
}

const decideDeps = (): DecideDeps => ({
  store: w.store,
  log: recordingLog().log,
  metrics: {},
  now: w.now,
  observationHotDays: 400,
  sleep: async () => undefined,
});

/**
 * A report decided by the stream, which then could not copy the decision and so never projected
 * the asset; `decidedMinutesAgo` is when the asset became out of date.
 */
async function unprojected(decidedMinutesAgo: number, vm?: string, deviceName?: string) {
  const occ = w.ingest(decidedMinutesAgo * MIN, vm, deviceName); // arrived when decided
  w.clock -= decidedMinutesAgo * MIN;
  refuseCopies = true;
  expect(await processTodo(decideDeps(), occ)).toBe('unfinished');
  refuseCopies = false;
  w.clock += decidedMinutesAgo * MIN;
  return occ;
}

const decisionOf = (o: OccurrenceId) =>
  w.store.decisions.get(occKey(o))!.decision as Decision & { assetId: string };
const assetOf = (o: OccurrenceId) => decisionOf(o).assetId;
const head = (assetId: string) => w.store.heads.get(assetId)!;
const results = (assetId: string) =>
  rec.lines
    .filter((l) => l.msg === 'asset projected' && l.fields.assetId === assetId)
    .map((l) => l.fields.result);
const qShard = (assetId: string) => shardOf('Q', assetId);

describe('the projection sweep (ADR-0017 section 12)', () => {
  it('projects an asset the stream left out of date, and clears its pending marker', async () => {
    const occ = await unprojected(20);
    const a = assetOf(occ);
    expect(head(a).projectPendingAt).toBeDefined();
    expect(w.store.current.has(a)).toBe(false);

    const r = await runProjectionSweep(deps());
    expect(r.outcomes).toEqual({ done: 1 });
    expect(w.store.current.get(a)).toBeDefined();
    expect(head(a).projectPendingAt).toBeUndefined();
    expect(head(a).projectPendingShard).toBeUndefined();
    expect(results(a)).toEqual(['merged']);
    expect(emitted).toEqual([{ OldestProjectPendingAgeSeconds: 0, ProjectionSweepRuns: 1 }]);
  });

  it('leaves assets out of date for less than the cutoff to the stream, and counts them in the age', async () => {
    const occ = await unprojected(10);
    const r = await runProjectionSweep(deps());
    expect(r.attempted).toBe(0);
    expect(head(assetOf(occ)).projectPendingAt).toBeDefined();
    expect(emitted[0]!.OldestProjectPendingAgeSeconds).toBe(10 * 60);
  });

  it("keeps the first decision's time through later ones, so steady reports cannot hide an old backlog", async () => {
    const first = await unprojected(20, 'vm-steady', 'web-a');
    const a = assetOf(first);
    const pendingSince = head(a).projectPendingAt;
    const second = await unprojected(1, 'vm-steady', 'web-b');
    expect(assetOf(second)).toBe(a);
    expect(head(a).projectPendingAt).toBe(pendingSince);
    const r = await runProjectionSweep(deps());
    expect(r.outcomes).toEqual({ done: 1 });
    expect(head(a).foldedGen).toBe(2);
    expect(results(a)).toEqual(['merged']);
  });

  it('treats an entry whose head is merged already, or gone, as done: no write, and it leaves the retry list', async () => {
    const occ = w.ingest(30 * MIN);
    expect(await processTodo(decideDeps(), occ)).toBe('done'); // merged by the stream
    const merged = assetOf(occ);
    const old = '2026-10-17T11:00:00.000Z';
    const ghost = processingKeys.head('01GHXSTASSET00000000000000');
    index.extra.push({ shard: qShard(merged), key: processingKeys.head(merged), receivedAt: old });
    // A restore copied a checkpoint whose retry list names an asset the fresh table never had.
    checkpoints.saved.set('Q00', { lastRunAt: old, retry: [ghost] });
    const mergeGen = head(merged).mergeGen;
    const r = await runProjectionSweep(deps({ shards: [...new Set([qShard(merged), 'Q00'])] }));
    expect(r.outcomes).toEqual({ done: 2 });
    expect(head(merged).mergeGen).toBe(mergeGen);
    expect(results(merged)).toEqual(['clear']);
    expect(results('01GHXSTASSET00000000000000')).toEqual(['absent']);
    expect(checkpoints.saved.get('Q00')?.retry).toBeUndefined();
  });

  it('stops for an operator on a marker really missing: counted once a pass, never retried, never blocking the shard', async () => {
    const broken = await unprojected(30);
    const fine = await unprojected(25);
    w.store.pending.get(assetOf(broken))!.clear();
    const shards = [...new Set([qShard(assetOf(broken)), qShard(assetOf(fine))])];
    const r1 = await runProjectionSweep(deps({ shards }));
    expect(r1.outcomes).toEqual({ stopped: 1, done: 1 });
    expect(emitted[0]!.MissingMarkers).toBe(1);
    expect(w.store.current.has(assetOf(fine))).toBe(true);
    expect(checkpoints.saved.get(qShard(assetOf(broken)))?.retry).toBeUndefined();
    const r2 = await runProjectionSweep(deps({ shards }));
    expect(r2.outcomes).toEqual({ stopped: 1 });
    expect(emitted[1]!.MissingMarkers).toBe(1);
    // Still waiting, so the age alarm sees it.
    expect(emitted[1]!.OldestProjectPendingAgeSeconds).toBe(30 * 60);
  });

  it('stops for an operator on a validation failure', async () => {
    const occ = await unprojected(20);
    decisionOf(occ).assetId = '01OTHERASSET0000000000000';
    const r = await runProjectionSweep(deps());
    expect(r.outcomes).toEqual({ stopped: 1 });
    expect(emitted[0]!.ValidationFailures).toBe(1);
  });

  it('counts a projection that keeps losing races, and retries it first on the next run', async () => {
    const occ = await unprojected(20);
    const a = assetOf(occ);
    const writeView = w.store.writeView.bind(w.store);
    w.store.writeView = async () => 'conflict';
    const r1 = await runProjectionSweep(deps());
    expect(r1.outcomes).toEqual({ retry: 1 });
    expect(emitted[0]!.Failures).toBe(1);
    expect(checkpoints.saved.get(qShard(a))?.retry).toEqual([processingKeys.head(a)]);

    w.store.writeView = writeView;
    const r2 = await runProjectionSweep(deps());
    expect(r2.outcomes).toEqual({ done: 1 });
    expect(results(a)).toEqual(['merged']);
  });

  it('stops at its deadline and hard stop with time to save checkpoints and report; the next run finishes', async () => {
    const occ = await unprojected(20);
    const a = assetOf(occ);
    // Loading the view takes past the hard stop: projection stops at its deadline, and any
    // request after it would be refused.
    const getView = w.store.getView.bind(w.store);
    w.store.getView = async (...args) => {
      if (w.clock >= hardStop.at) throw new SweepDeadline('request not sent');
      w.clock += DEFAULT_PROJECTION_SWEEP_BUDGET.hardStopMs;
      return getView(...args);
    };
    const r1 = await runProjectionSweep(deps());
    expect(r1.outcomes).toEqual({ retry: 1 });
    expect(r1.completed).toBe(true);
    expect(emitted[0]).toMatchObject({ Failures: 1, ProjectionSweepRuns: 1 });
    expect(checkpoints.saved.get(qShard(a))?.lastRunAt).toBeDefined();

    w.store.getView = getView;
    const r2 = await runProjectionSweep(deps());
    expect(r2.outcomes).toEqual({ done: 1 });
    expect(w.store.current.has(a)).toBe(true);
  });

  it('withholds its heartbeat when the oldest-asset read fails', async () => {
    index.failOldest = true;
    const r = await runProjectionSweep(deps());
    expect(r.completed).toBe(false);
    expect(emitted[0]).toEqual({ Failures: 1 });
  });

  it('counts a key that is not an asset head as corruption and skips it, naming it only by reference', async () => {
    const key = { pk: 'ASSET#CANARY-host-7Qd', sk: 'CURRENT' };
    index.extra.push({ shard: 'Q00', key, receivedAt: '2026-10-17T11:00:00.000Z' });
    const r = await runProjectionSweep(deps({ shards: ['Q00'] }));
    expect(r.outcomes).toEqual({ malformed: 1 });
    expect(emitted[0]!.Corruption).toBe(1);
    const line = rec.lines.find((l) => l.msg.includes('is not an asset head'));
    expect(line?.fields).toMatchObject({ key: keyRef(key) });
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });

  it("names a head's asset in its log lines only when the id is a ULID", async () => {
    const key = processingKeys.head('CANARYhost7Qd');
    index.extra.push({ shard: 'Q00', key, receivedAt: '2026-10-17T11:00:00.000Z' });
    await runProjectionSweep(deps({ shards: ['Q00'] }));
    expect(rec.lines.some((l) => l.fields.key === keyRef(key))).toBe(true);
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });

  it('logs only which kind of stop it was when a damaged head stops projection', async () => {
    const key = processingKeys.head('CANARYhost8Qd');
    index.extra.push({ shard: 'Q00', key, receivedAt: '2026-10-17T11:00:00.000Z' });
    // Pending, so projection runs, and stops on a head that fails its check; the failure's text
    // names the asset, as these stops do.
    const store = Object.create(w.store) as typeof w.store;
    store.projectionPending = async () => 'pending';
    store.getHead = async (id: string) => {
      throw new ValidationFailure(`the head of ${id} is damaged`);
    };
    const r = await runProjectionSweep(deps({ shards: ['Q00'], store }));
    expect(r.outcomes).toEqual({ stopped: 1 });
    const line = rec.lines.find((l) => l.msg === 'projection stopped for an operator');
    expect(line?.fields).toMatchObject({ key: keyRef(key) });
    expect(line?.fields.reason).toMatch(
      /^(validation-failure|missing-marker|change-log-collision)$/,
    );
    expect(JSON.stringify(rec.lines)).not.toContain('CANARY');
  });
});

describe('fold, when another projector folds between its reads', () => {
  it('starts again from the new head instead of reporting a missing marker (every caller)', async () => {
    const occ = await unprojected(20);
    const a = assetOf(occ);
    const metrics: ProcessingMetrics = {};
    const queryPending = w.store.queryPending.bind(w.store);
    let raced = false;
    w.store.queryPending = async (...args) => {
      if (!raced) {
        raced = true;
        // The other projector folds, merges and deletes the markers after this fold read the head.
        await project(
          { store: w.store, log: recordingLog().log, metrics: {}, now: () => new Date() },
          a,
        );
      }
      return queryPending(...args);
    };
    const result = await project(
      { store: w.store, log: recordingLog().log, metrics, now: () => new Date() },
      a,
    );
    expect(raced).toBe(true);
    expect(result).toBe('current');
    expect(metrics.MissingMarkers).toBeUndefined();
  });
});

describe('end to end: work the stream left half done', () => {
  it('the decision-archive sweep copies the decision, the projection sweep projects the asset, and a late stream record changes nothing', async () => {
    const occ = await unprojected(20);
    const a = assetOf(occ);
    const key = { ...occ };
    const decisions = new FakeDecisionIndex(w.store);
    const archived = await runDecisionArchiveSweep({
      index: decisions,
      checkpoints: new FakeCheckpoints(),
      store: w.store,
      ageStore: w.store,
      hardStop: { at: Number.POSITIVE_INFINITY },
      metrics: () => undefined,
      log: recordingLog().log,
      now: w.now,
      budget: DEFAULT_DECISION_ARCHIVE_BUDGET,
    });
    expect(archived.outcomes).toEqual({ done: 1 });
    expect(w.store.decisions.get(occKey(key))!.archivedAt).toBeDefined();
    expect(w.store.current.has(a)).toBe(false); // the copy alone does not project

    const r = await runProjectionSweep(deps());
    expect(r.outcomes).toEqual({ done: 1 });
    expect(results(a)).toEqual(['merged']);
    const after = structuredClone({ head: head(a), current: w.store.current.get(a) });

    expect(await processTodo(decideDeps(), occ)).toBe('done'); // the late stream record
    expect({ head: head(a), current: w.store.current.get(a) }).toEqual(after);
  });
});

describe('head keys', () => {
  it('decodes exactly the keys processingKeys.head makes', () => {
    const k = processingKeys.head('01ASSET');
    expect(assetIdOfHeadKey(k.pk, k.sk)).toBe('01ASSET');
    expect(assetIdOfHeadKey('ASSET#01ASSET', 'CURRENT')).toBeUndefined();
    expect(assetIdOfHeadKey('ASSET#a#b', 'HEAD')).toBeUndefined();
    expect(assetIdOfHeadKey('ASSET#', 'HEAD')).toBeUndefined();
    expect(assetIdOfHeadKey('ID#x', 'HEAD')).toBeUndefined();
  });
});
