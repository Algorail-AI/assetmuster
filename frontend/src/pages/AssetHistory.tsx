/**
 * An asset's change history (ADR-0017 section 8; web-ui.md `AssetHistory`, change log part):
 * what Muster believed and when, newest first, with the report and rule behind each value.
 * Every role that can open the asset sees it (maintainer decision, 2026-11-03). Masked fields
 * show only that they changed, as the record masks them.
 */
import { useState } from 'react';
import { useApp, useFailure } from '../App.js';
import type { ChangeEntry, ChangeSide, FieldChange } from '../api.js';
import { maskedValueReason } from '../schemaDoc.js';
import { Chip, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';
import { FieldValue } from './Inventory.js';

export function AssetHistory({
  assetId,
  label,
  reason,
}: {
  assetId: string;
  label: (field: string) => string;
  /** Why a masked field is hidden (schemaDoc.ts maskReason). */
  reason: (field: string) => string;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const first = useLoad(
    () => api.getChanges(assetId).catch((e) => Promise.reject(fail(e))),
    [assetId],
  );
  // Older pages, appended by "Show older changes"; reset when the first page reloads.
  const [older, setOlder] = useState<{ key: unknown; entries: ChangeEntry[]; next?: string }>();
  const [loadingMore, setLoadingMore] = useState(false);
  const [moreError, setMoreError] = useState<unknown>();
  const page = first.state.status === 'ok' ? first.state.value : undefined;
  const extra = older && older.key === page ? older : undefined;
  const entries = [...(page?.changes ?? []), ...(extra?.entries ?? [])];
  const next = extra ? extra.next : page?.nextCursor;

  async function showOlder() {
    if (!next) return;
    setLoadingMore(true);
    setMoreError(undefined);
    try {
      const more = await api.getChanges(assetId, next);
      setOlder({
        key: page,
        entries: [...(extra?.entries ?? []), ...more.changes],
        ...(more.nextCursor ? { next: more.nextCursor } : {}),
      });
    } catch (e) {
      setMoreError(fail(e));
    } finally {
      setLoadingMore(false);
    }
  }

  return (
    <section className="card" aria-labelledby="h-history">
      <h2 id="h-history" className="card-head">
        Change history
      </h2>
      <p className="caption pad">
        What Muster believed about this asset, and when. A report that repeats the same values adds
        no line.
      </p>
      {first.state.status === 'loading' && <Loading what="the history" />}
      {first.state.status === 'error' && (
        <ErrorBox error={first.state.error} onRetry={first.reload} />
      )}
      {page && entries.length === 0 && <p className="caption pad">No changes recorded yet.</p>}
      {entries.length > 0 && (
        <ol className="history" aria-label="Changes, newest first">
          {entries.map((e) => (
            <Entry key={e.mergeGen} entry={e} label={label} reason={reason} />
          ))}
        </ol>
      )}
      {moreError !== undefined && <ErrorBox error={moreError} onRetry={() => void showOlder()} />}
      {next && (
        <div className="card-foot">
          <button
            type="button"
            className="btn btn-small"
            disabled={loadingMore}
            onClick={() => void showOlder()}
          >
            {loadingMore ? 'Loading…' : 'Show older changes'}
          </button>
        </div>
      )}
    </section>
  );
}

function headline(e: ChangeEntry): string | undefined {
  if (e.kind === 'restore') return 'Restored from evidence. Earlier history was not carried over.';
  if (e.kind === 'rebuild')
    return hasChanges(e)
      ? 'A repair rebuild corrected the record.'
      : 'A repair rebuild reproduced the record unchanged.';
  if (e.created) return 'Record created';
  if (e.blocked?.after) return 'Record over its size budget: its values are withheld.';
  if (e.blocked && !e.blocked.after) return 'Record back within its size budget.';
  return undefined;
}

const hasChanges = (e: ChangeEntry) =>
  e.fields.length > 0 || !!e.sources || !!e.artifacts || !!e.curationState || !!e.truncated;

function Entry({
  entry: e,
  label,
  reason,
}: {
  entry: ChangeEntry;
  label: (field: string) => string;
  reason: (field: string) => string;
}) {
  const head = headline(e);
  return (
    <li className="history-entry">
      <div className="history-when">
        <Time iso={e.at} />
        {e.kind !== 'merge' && (
          <Chip tone="accent" icon="dot">
            {e.kind === 'rebuild' ? 'Rebuild' : 'Restore'}
          </Chip>
        )}
      </div>
      <div className="history-what">
        {head && <div>{head}</div>}
        {e.fields.length > 0 && (
          <ul className="history-fields">
            {e.fields.map((f) => (
              <Field key={f.field} change={f} label={label(f.field)} reason={reason(f.field)} />
            ))}
          </ul>
        )}
        {e.truncated && (
          <div>
            Too many changes to store in full. Fields that changed:{' '}
            <span className="mono">{(e.changedFields ?? []).join(', ')}</span>
            {e.changedFieldsOmitted ? `, and ${e.changedFieldsOmitted} more` : ''}
          </div>
        )}
        {e.sources && e.sources.added.length > 0 && (
          <div>
            Started reporting: <span className="mono">{e.sources.added.join(', ')}</span>
          </div>
        )}
        {e.sources && e.sources.removed.length > 0 && (
          <div>
            Stopped reporting: <span className="mono">{e.sources.removed.join(', ')}</span>
          </div>
        )}
        {e.artifacts && (
          <div>
            Artifacts: {e.artifacts.added.length} added, {e.artifacts.removed.length} removed
          </div>
        )}
        {e.curationState && (
          <div>
            Curation state: {e.curationState.before ?? '—'} → {e.curationState.after ?? '—'}
          </div>
        )}
        {e.incomplete && (
          <div className="caption">Part of this entry could not be read; it may be partial.</div>
        )}
      </div>
    </li>
  );
}

function Field({
  change: c,
  label,
  reason,
}: {
  change: FieldChange;
  label: string;
  reason: string;
}) {
  if ('masked' in c)
    return (
      <li>
        {label} changed{' '}
        <span className="caption">(value hidden. {maskedValueReason(c.reason, reason)})</span>
      </li>
    );
  return (
    <li>
      {label}: <Side side={c.before} /> → <Side side={c.after} />
      <div className="caption">{basis(c.after)}</div>
    </li>
  );
}

function Side({ side }: { side: ChangeSide | undefined }) {
  if (!side) return <span className="muted">no value</span>;
  return (
    <span className="history-value">
      <FieldValue field={{ value: side.value }} />
    </span>
  );
}

/** Why Muster believes the new value: the report and rule, or the schema default. */
function basis(after: ChangeSide | undefined): string {
  if (!after) return 'No source reports it any more.';
  const p = after.provenance ?? {};
  if (p.default === true) return 'The schema default.';
  const rule = typeof p.rule === 'string' ? `, rule ${p.rule}` : '';
  return `Reported by ${String(p.sourceId)} in ${String(p.observationId)}${rule}.`;
}
