/**
 * Upload and activate a schema version (`SchemaActivate` artboard). The browser only reads the
 * file (YAML or JSON) and shows what would change; the API validates and refuses an invalid
 * schema, and its problems are shown against their paths. There is no separate dry run in the
 * API yet, so "Activate" is the validation step: an invalid file changes nothing.
 */
import { useRef, useState } from 'react';
import { parse as parseYaml } from 'yaml';
import { useApp, useFailure } from '../App.js';
import { isAdministrator } from '../auth/roles.js';
import { href } from '../router.js';
import { diffSchemas, summarize } from '../schemaDoc.js';
import { ErrorBox, FormError, Loading, useLoad } from '../ui/parts.js';

/** The API's request limit for administration routes (backend/src/admin/handler.ts). */
const MAX_BYTES = 2 * 1024 * 1024;

export function parseSchemaFile(name: string, text: string): unknown {
  if (/\.json$/i.test(name)) return JSON.parse(text);
  // YAML 1.2 is a superset of JSON, so this also reads a JSON file with another extension.
  // Aliases are refused: a schema has no use for them and they allow exponential expansion.
  return parseYaml(text, { maxAliasCount: 0, prettyErrors: true });
}

export function SchemaActivatePage() {
  const { api, identity } = useApp();
  const fail = useFailure();
  const current = useLoad(() => api.getSchema().catch((e) => Promise.reject(fail(e))));
  const [file, setFile] = useState<{ name: string; size: number; document: unknown }>();
  const [readError, setReadError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [activated, setActivated] = useState<number>();
  // Each file choice gets a number; a read that finishes after a newer choice is ignored.
  const choice = useRef(0);

  if (!isAdministrator(identity)) {
    return (
      <div className="state" role="alert">
        <h2>Only administrators can activate a schema</h2>
        <p>
          <a href={href({ screen: 'schema' })}>View the active schema</a> instead.
        </p>
      </div>
    );
  }

  async function choose(f: File | undefined) {
    const mine = ++choice.current;
    setFile(undefined);
    setReadError(undefined);
    setError(undefined);
    setActivated(undefined);
    if (!f) return;
    if (f.size > MAX_BYTES) {
      setReadError(`${f.name} is larger than 2 MB, the API's limit.`);
      return;
    }
    try {
      const text = await f.text();
      if (mine !== choice.current) return;
      const document = parseSchemaFile(f.name, text);
      if (typeof document !== 'object' || document === null || Array.isArray(document)) {
        setReadError(`${f.name} does not contain a schema object.`);
        return;
      }
      setFile({ name: f.name, size: f.size, document });
    } catch (err) {
      if (mine !== choice.current) return;
      setReadError(`${f.name} could not be read: ${(err as Error).message}`);
    }
  }

  async function activate() {
    if (!file) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.putSchema(file.document);
      setActivated(result.version);
      current.reload();
    } catch (err) {
      setError(fail(err));
    } finally {
      setBusy(false);
    }
  }

  const active = current.state.status === 'ok' ? current.state.value : undefined;
  const diff = file ? diffSchemas(active?.document, file.document) : undefined;
  const summary = file ? summarize(file.document) : undefined;
  const nextVersion = (active?.version ?? 0) + 1;

  return (
    <>
      <header className="page-head">
        <nav aria-label="Breadcrumb" className="crumbs">
          <a href={href({ screen: 'schema' })}>Schema</a> /
        </nav>
        <h1>Activate a new schema version</h1>
        <p className="muted">Three steps: upload, read what changes, then activate.</p>
      </header>
      <div className="page-body stack narrow">
        {current.state.status === 'loading' && <Loading what="the active schema" />}
        {current.state.status === 'error' && (
          <ErrorBox error={current.state.error} onRetry={current.reload} />
        )}

        <section className="card form step" aria-labelledby="h-step1">
          <h2 id="h-step1">
            <span className="step-no">1</span> Upload
          </h2>
          <label className="field">
            <span className="field-label">Schema file (YAML or JSON)</span>
            <input
              type="file"
              accept=".yaml,.yml,.json,application/json,application/yaml,text/yaml"
              onChange={(e) => void choose(e.target.files?.[0])}
              disabled={busy}
            />
            <span className="field-hint">
              The file is the source of truth; nothing here edits it. Keep it in version control
              with your deployment configuration.
            </span>
          </label>
          {readError && (
            <div className="form-error" role="alert">
              {readError}
            </div>
          )}
          {file && summary && (
            <p className="caption" role="status">
              <strong>{file.name}</strong> · {Math.ceil(file.size / 1024)} KB · {summary.name} ·{' '}
              {summary.fields.length} fields, {summary.assetTypes.length} asset types,{' '}
              {summary.identifierTypes.length} identifier types
            </p>
          )}
        </section>

        <section className="card form step" aria-labelledby="h-step2">
          <h2 id="h-step2">
            <span className="step-no">2</span> What changes
          </h2>
          {!diff && <p className="caption">Upload a file to compare it with the active version.</p>}
          {diff && (
            <>
              <p className="caption">
                {active ? `Version ${active.version} → ${nextVersion}` : 'First version'} ·{' '}
                {diff.added.length + diff.removed.length + diff.changed.length} changes by name.
                Validation happens when you activate.
              </p>
              <ChangeList title="Added" items={diff.added} />
              <ChangeList title="Changed" items={diff.changed} />
              <ChangeList title="Removed" items={diff.removed} />
              {diff.removed.length > 0 && (
                <p className="notice-inline">
                  Removing something from the schema never touches evidence: observations keep the
                  values they were submitted with.
                </p>
              )}
            </>
          )}
        </section>

        <section className="card form step consequential" aria-labelledby="h-step3">
          <h2 id="h-step3">
            <span className="step-no">3</span> Activate
          </h2>
          <p className="caption">
            The new version becomes active at once for validating new observations. If the API finds
            a problem, nothing changes and the problems are listed here.
          </p>
          <p className="caption">
            Asset records are recomputed under it as each asset next reports, and within about an
            hour for assets that have stopped reporting.
          </p>
          <FormError error={error} />
          {activated !== undefined ? (
            <p role="status" className="success">
              Version {activated} is active. <a href={href({ screen: 'schema' })}>View it</a>.
            </p>
          ) : (
            <div className="form-actions">
              <button
                type="button"
                className="btn btn-primary"
                disabled={!file || busy || current.state.status !== 'ok'}
                onClick={() => void activate()}
              >
                {busy ? 'Activating…' : `Validate and activate version ${nextVersion}`}
              </button>
              <a className="btn" href={href({ screen: 'schema' })}>
                Cancel
              </a>
            </div>
          )}
        </section>
      </div>
    </>
  );
}

function ChangeList({ title, items }: { title: string; items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div>
      <h3 className="section-head">{title}</h3>
      <ul className="change-list">
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </div>
  );
}
