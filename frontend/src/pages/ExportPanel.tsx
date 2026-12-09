/**
 * CSV export of the asset type on screen (web-ui.md §3, Phase 1). The choices come from the
 * schema; the API checks them again, then builds and escapes the file. Fields above the person's
 * clearance (ADR-0012) are listed but cannot be chosen, with the reason, because the API refuses
 * them. Fields marked `exportable: false` are not listed.
 */
import { useState } from 'react';
import { useApp, useFailure } from '../App.js';
import { ApiError } from '../api.js';
import { saveFile } from '../download.js';
import { maskReason, withheld, type FieldSummary } from '../schemaDoc.js';
import { FormError } from '../ui/parts.js';

export function ExportPanel({
  assetType,
  typeLabel,
  fields,
  searching = false,
  onClose,
}: {
  assetType: string;
  typeLabel: string;
  fields: FieldSummary[];
  /** A search is on screen: say that the export still holds every asset of the type. */
  searching?: boolean;
  onClose: () => void;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const offered = fields.filter(
    (f) =>
      (f.appliesTo.length === 0 || f.appliesTo.includes(assetType)) &&
      !f.flags.includes('notExportable'),
  );
  const labels = new Map(offered.map((f) => [f.name, f.label]));
  // Column order: the schema's to begin with, then whatever the person arranges.
  const [order, setOrder] = useState(() => offered.filter((f) => !withheld(f)).map((f) => f.name));
  const [chosen, setChosen] = useState(
    () =>
      new Set(
        offered
          .filter((f) => !withheld(f) && f.flags.includes('includeInDefaultExport'))
          .map((f) => f.name),
      ),
  );
  const [header, setHeader] = useState<'label' | 'name'>('label');
  const [system, setSystem] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState<string>();

  const toggle = (name: string, on: boolean) =>
    setChosen((c) => {
      const next = new Set(c);
      if (on) next.add(name);
      else next.delete(name);
      return next;
    });
  const move = (i: number, by: -1 | 1) =>
    setOrder((o) => {
      const next = [...o];
      [next[i], next[i + by]] = [next[i + by]!, next[i]!];
      return next;
    });

  async function download() {
    setBusy(true);
    setError(undefined);
    setSaved(undefined);
    try {
      const file = await api.exportAssets(assetType, {
        columns: order.filter((n) => chosen.has(n)),
        header,
        system,
      });
      saveFile(file.blob, file.filename);
      setSaved(file.filename);
    } catch (err) {
      // Exports starting too fast (429), or two already running: the gateway answers 503, or 500
      // when the export function itself is at capacity, never with Muster's request id. A 503
      // that carries one is Muster's own answer (storage slow, out of time, schema unreadable):
      // its message and request id are shown as they are.
      const busy =
        err instanceof ApiError &&
        !err.requestId &&
        (err.status === 429 || err.status === 503 || err.status === 500);
      setError(
        busy
          ? new ApiError(
              err.status,
              'The export could not start, most likely because other exports are running. Try again in a minute.',
            )
          : fail(err),
      );
    } finally {
      setBusy(false);
    }
  }

  const blocked = offered.filter(withheld);
  return (
    <section className="card" aria-labelledby="export-head">
      <h2 className="card-head" id="export-head">
        Export {typeLabel} as CSV
      </h2>
      <div className="form">
        <p className="field-hint">
          One row for every {typeLabel} asset, starting with its asset ID and type. Tick the fields
          you want; the arrows set their order. A direct export holds up to 25,000 assets.
        </p>
        {searching && (
          <p className="notice-inline">
            This exports every {typeLabel} asset, not only the matches of the search on screen.
          </p>
        )}
        <fieldset className="choices">
          <legend>Fields, in column order</legend>
          {order.length === 0 && <p className="field-hint">This type has no exportable fields.</p>}
          <ol className="export-columns">
            {order.map((name, i) => (
              <li key={name}>
                <label className="check">
                  <input
                    type="checkbox"
                    checked={chosen.has(name)}
                    onChange={(e) => toggle(name, e.target.checked)}
                  />
                  {labels.get(name)} <span className="mono muted">{name}</span>
                </label>
                <span className="export-move">
                  <button
                    type="button"
                    className="btn btn-small"
                    aria-label={`Move ${labels.get(name)} up`}
                    disabled={i === 0}
                    onClick={() => move(i, -1)}
                  >
                    ↑
                  </button>
                  <button
                    type="button"
                    className="btn btn-small"
                    aria-label={`Move ${labels.get(name)} down`}
                    disabled={i === order.length - 1}
                    onClick={() => move(i, 1)}
                  >
                    ↓
                  </button>
                </span>
              </li>
            ))}
            {blocked.map((f) => (
              <li key={f.name}>
                <label className="check muted">
                  <input type="checkbox" checked={false} disabled />
                  {f.label} <span className="mono">{f.name}</span>
                </label>
                <span className="field-hint">{maskReason(f)} Not exported.</span>
              </li>
            ))}
          </ol>
        </fieldset>
        <fieldset className="choices">
          <legend>Header row</legend>
          <label className="check">
            <input
              type="radio"
              name="export-header"
              checked={header === 'label'}
              onChange={() => setHeader('label')}
            />
            Field labels, such as “Asset ID”
          </label>
          <label className="check">
            <input
              type="radio"
              name="export-header"
              checked={header === 'name'}
              onChange={() => setHeader('name')}
            />
            Field names, such as <span className="mono">assetId</span>
          </label>
        </fieldset>
        <label className="check">
          <input type="checkbox" checked={system} onChange={(e) => setSystem(e.target.checked)} />
          Add last observed, last updated and the number of sources
        </label>
        <FormError error={error} />
        {saved && (
          <p className="success" role="status">
            Saved <span className="mono">{saved}</span> to your downloads.
          </p>
        )}
        <div className="form-actions">
          <button type="button" className="btn btn-primary" disabled={busy} onClick={download}>
            {busy ? 'Preparing the file…' : 'Download CSV'}
          </button>
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </div>
      </div>
    </section>
  );
}
