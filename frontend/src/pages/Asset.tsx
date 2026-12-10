/**
 * Asset detail (web-ui.md §3, `AssetDetail` artboard), thin first version: every field with its
 * value and the source and observation that supplied it, the sources reporting the asset,
 * artifacts, and the change history. The provenance panel, conflicts and manual values come in
 * later phases.
 */
import { useApp, useFailure } from '../App.js';
import type { Asset, AssetField } from '../api.js';
import { href } from '../router.js';
import { maskedValueReason, maskReason, summarize } from '../schemaDoc.js';
import { Chip, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';
import { AssetHistory } from './AssetHistory.js';
import { FieldValue } from './Inventory.js';

export function AssetPage({ assetId }: { assetId: string }) {
  const { api } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(
    () =>
      Promise.all([api.getAsset(assetId), api.getSchema()]).catch((e) => Promise.reject(fail(e))),
    [assetId],
  );
  return (
    <>
      <header className="page-head">
        <nav aria-label="Breadcrumb" className="crumbs">
          <a href={href({ screen: 'inventory' })}>Inventory</a> /
        </nav>
        <h1 className="mono">{assetId}</h1>
        <button
          type="button"
          className="btn btn-small"
          onClick={() => void navigator.clipboard?.writeText(assetId)}
          aria-label="Copy asset ID"
        >
          Copy ID
        </button>
      </header>
      <div className="page-body stack">
        {state.status === 'loading' && <Loading what="the asset" />}
        {state.status === 'error' && <ErrorBox error={state.error} onRetry={reload} />}
        {state.status === 'ok' && (
          <AssetBody
            asset={state.value[0]}
            schemaDoc={state.value[1]?.document}
            clearance={state.value[1]?.clearance}
          />
        )}
      </div>
    </>
  );
}

function AssetBody({
  asset: raw,
  schemaDoc,
  clearance,
}: {
  asset: Asset;
  schemaDoc: unknown;
  /** The signed-in person's clearance, as the API reports it: for the reasons shown. */
  clearance: string | undefined;
}) {
  // A blocked envelope may arrive without these; never let that break the page.
  const asset = {
    ...raw,
    sources: raw.sources ?? [],
    artifacts: raw.artifacts ?? [],
    attributes: raw.attributes ?? {},
  };
  const schema = summarize(schemaDoc, clearance);
  const typeLabel =
    schema.assetTypes.find((t) => t.name === asset.assetType)?.label ?? asset.assetType;
  // Fields in schema order, then any the schema no longer lists.
  const order = schema.fields.map((f) => f.name);
  const label = (n: string) => schema.fields.find((f) => f.name === n)?.label ?? n;
  const reason = (n: string) => maskReason(schema.fields.find((f) => f.name === n));
  const names = Object.keys(asset.attributes).sort(
    (a, b) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9) || (a < b ? -1 : 1),
  );
  return (
    <>
      <p className="caption">
        {typeLabel} · {asset.sources.length} {asset.sources.length === 1 ? 'source' : 'sources'} ·
        last observed <Time iso={asset.lastObservedAt} />
      </p>
      {asset.blocked && (
        <div className="notice" role="status">
          This asset&apos;s record is over its size budget, so its values are not shown. Its
          evidence is kept; an operator can see why in the findings once they ship.
        </div>
      )}
      <section className="card" aria-labelledby="h-fields">
        <h2 id="h-fields" className="card-head">
          Fields
        </h2>
        {names.length === 0 ? (
          <p className="caption pad">No field values yet.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Field</th>
                <th scope="col">Value</th>
                <th scope="col">Supplied by</th>
                <th scope="col">Observed</th>
              </tr>
            </thead>
            <tbody>
              {names.map((n) => (
                <FieldRow
                  key={n}
                  name={n}
                  label={label(n)}
                  field={asset.attributes[n]!}
                  reason={reason(n)}
                />
              ))}
            </tbody>
          </table>
        )}
      </section>
      <div className="two-col">
        <section className="card" aria-labelledby="h-sources">
          <h2 id="h-sources" className="card-head">
            Sources reporting this asset
          </h2>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Source</th>
                <th scope="col">Last observed</th>
              </tr>
            </thead>
            <tbody>
              {asset.sources.map((s) => (
                <tr key={s.sourceId}>
                  <td className="mono">{s.sourceId}</td>
                  <td>
                    <Time iso={s.lastObservedAt} />
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
        <section className="card" aria-labelledby="h-artifacts">
          <h2 id="h-artifacts" className="card-head">
            Artifacts
          </h2>
          {asset.artifacts.length === 0 ? (
            <p className="caption pad">None reported.</p>
          ) : (
            <ul className="artifact-list">
              {asset.artifacts.map((a) => (
                <li key={a.sha256}>
                  <span className="mono">{a.sha256.slice(0, 12)}…</span> {a.mediaType}, {a.bytes}{' '}
                  bytes
                  {a.kind ? `, ${a.kind}` : ''} <span className="caption">from {a.sourceId}</span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <AssetHistory assetId={asset.assetId} label={label} reason={reason} />
    </>
  );
}

function FieldRow({
  name,
  label,
  field,
  reason,
}: {
  name: string;
  label: string;
  field: AssetField;
  reason: string;
}) {
  const p = 'masked' in field ? undefined : field.provenance;
  const isDefault = p && p.default === true;
  return (
    <tr>
      <td>
        {label}
        <div className="caption mono">{name}</div>
      </td>
      <td>
        <FieldValue field={field} reason={reason} />
      </td>
      <td>
        {'masked' in field ? (
          <span className="caption">Hidden. {maskedValueReason(field.reason, reason)}</span>
        ) : isDefault ? (
          <Chip tone="accent" icon="dot">
            Schema default
          </Chip>
        ) : p ? (
          <>
            <span className="mono">{String(p.sourceId)}</span>
            <div
              className="caption mono"
              title={`observation ${String(p.observationId)}, rule ${String(p.rule)}`}
            >
              {String(p.observationId)}
            </div>
          </>
        ) : null}
      </td>
      <td>{p && !isDefault ? <Time iso={String(p.observedAt)} /> : null}</td>
    </tr>
  );
}
