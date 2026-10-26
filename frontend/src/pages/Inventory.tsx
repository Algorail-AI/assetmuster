/**
 * Inventory list (web-ui.md §3, `Inventory` artboard), thin first version: one asset type at a
 * time, columns from the schema's display fields, cursor paging, and CSV export of the type.
 * Search, sort, filters and the column chooser come later, with the field index (ADR-0015).
 */
import { useState } from 'react';
import { useApp, useFailure } from '../App.js';
import type { AssetField } from '../api.js';
import { href } from '../router.js';
import { summarize } from '../schemaDoc.js';
import { Chip, Empty, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';
import { ExportPanel } from './ExportPanel.js';

/** One cell's text: a value, "empty" for an explicit null, or masked. */
export function FieldValue({ field }: { field: AssetField | undefined }) {
  if (!field) return <span className="muted">—</span>;
  if ('masked' in field)
    return (
      <Chip tone="off" icon="barred">
        Masked
      </Chip>
    );
  const v = field.value;
  if (v === null) return <span className="muted">empty</span>;
  if (typeof v === 'object') return <code className="value-json">{JSON.stringify(v)}</code>;
  return <>{String(v)}</>;
}

export function InventoryPage({ assetType }: { assetType?: string }) {
  const { api } = useApp();
  const fail = useFailure();
  const schema = useLoad(() => api.getSchema().catch((e) => Promise.reject(fail(e))));
  const [exporting, setExporting] = useState(false);
  const summary = summarize(
    schema.state.status === 'ok' ? schema.state.value?.document : undefined,
  );
  const types = schema.state.status === 'ok' && schema.state.value ? summary.assetTypes : [];
  const current = assetType ?? types[0]?.name;

  return (
    <>
      <header className="page-head">
        <h1>Inventory</h1>
        <p className="muted">
          Every asset Muster has assembled from its sources. Open one to see each value and the
          source and observation that supplied it.
        </p>
        {types.length > 0 && current && !exporting && (
          <button type="button" className="btn head-action" onClick={() => setExporting(true)}>
            Export CSV
          </button>
        )}
      </header>
      <div className="page-body stack">
        {schema.state.status === 'loading' && <Loading what="the schema" />}
        {schema.state.status === 'error' && (
          <ErrorBox error={schema.state.error} onRetry={schema.reload} />
        )}
        {schema.state.status === 'ok' && !schema.state.value && (
          <Empty title="No schema is active">
            <p>Activate a schema, register a source and a collector, and assets appear here.</p>
          </Empty>
        )}
        {types.length > 0 && current && (
          <>
            <nav aria-label="Asset types" className="tabs">
              {types.map((t) => (
                <a
                  key={t.name}
                  href={href({ screen: 'inventory', assetType: t.name })}
                  aria-current={t.name === current ? 'page' : undefined}
                >
                  {t.label}
                </a>
              ))}
            </nav>
            {exporting && (
              <ExportPanel
                key={`export-${current}`}
                assetType={current}
                typeLabel={types.find((t) => t.name === current)?.label ?? current}
                fields={summary.fields}
                onClose={() => setExporting(false)}
              />
            )}
            <AssetTable
              key={current}
              assetType={current}
              labels={new Map(summary.fields.map((f) => [f.name, f.label]))}
            />
          </>
        )}
      </div>
    </>
  );
}

function AssetTable({ assetType, labels }: { assetType: string; labels: Map<string, string> }) {
  const { api } = useApp();
  const fail = useFailure();
  // The cursors of the pages visited, so "Previous" can go back.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const page = useLoad(
    () => api.listAssets(assetType, cursor).catch((e) => Promise.reject(fail(e))),
    [assetType, cursor],
  );

  if (page.state.status === 'loading') return <Loading what="assets" />;
  if (page.state.status === 'error')
    return <ErrorBox error={page.state.error} onRetry={page.reload} />;
  const { assets, columns, nextCursor } = page.state.value;
  if (assets.length === 0 && cursors.length === 1)
    return (
      <Empty title="No assets of this type yet">
        <p>Assets appear here a few seconds after a collector reports them.</p>
      </Empty>
    );
  return (
    <div className="card">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Asset ID</th>
            {columns.map((c) => (
              <th scope="col" key={c}>
                {labels.get(c) ?? c}
              </th>
            ))}
            <th scope="col">Last observed</th>
            <th scope="col" className="num">
              Sources
            </th>
          </tr>
        </thead>
        <tbody>
          {assets.map((a) => (
            <tr key={a.assetId}>
              <td className="mono">
                <a href={href({ screen: 'asset', assetId: a.assetId })}>{a.assetId}</a>
              </td>
              {a.pending ? (
                <td colSpan={columns.length + 2} className="muted">
                  Being assembled…
                </td>
              ) : (
                <>
                  {columns.map((c) => (
                    <td key={c}>
                      <FieldValue field={a.attributes?.[c]} />
                    </td>
                  ))}
                  <td>
                    <Time iso={a.lastObservedAt} />
                  </td>
                  <td className="num">{a.sourceCount ?? 0}</td>
                </>
              )}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="card-foot caption pager">
        <button
          type="button"
          className="btn btn-small"
          disabled={cursors.length === 1}
          onClick={() => setCursors((c) => c.slice(0, -1))}
        >
          Previous
        </button>
        <button
          type="button"
          className="btn btn-small"
          disabled={!nextCursor}
          onClick={() => setCursors((c) => [...c, nextCursor])}
        >
          Next
        </button>
        <span>Page {cursors.length}. Muster pages by position; it does not count totals.</span>
      </div>
    </div>
  );
}
