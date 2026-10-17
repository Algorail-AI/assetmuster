/**
 * The active schema, read-only (`Schema` artboard). The schema is a file an administrator edits
 * and uploads, not a form in the browser. Version history and the diff against earlier versions
 * arrive in Phase 2, when the API exposes past versions.
 */
import { useApp, useFailure } from '../App.js';
import { isAdministrator } from '../auth/roles.js';
import { href } from '../router.js';
import { summarize } from '../schemaDoc.js';
import { Empty, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';

const FLAG_LABELS: Record<string, string> = {
  required: 'required',
  searchable: 'searchable',
  sortable: 'sortable',
  lowCardinality: 'low cardinality',
  includeInDefaultExport: 'in default export',
  manuallyMaintainable: 'manual OK',
  hidden: 'hidden',
  notExportable: 'not exported',
};

/** The real strategy names, each with a plain-English gloss (web-ui.md §6 item 2). */
const MERGE_GLOSS: Record<string, string> = {
  manual_then_precedence: 'a manual value wins, then source priority',
  precedence: 'source priority decides',
  freshest: 'the most recent observation wins',
  authoritative_only: 'only authoritative sources may supply it',
};

export function SchemaPage() {
  const { api, identity } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(() => api.getSchema().catch((e) => Promise.reject(fail(e))));
  const admin = isAdministrator(identity);

  const activate = admin && (
    <a className="btn btn-primary head-action" href={href({ screen: 'schema-activate' })}>
      Activate a new version
    </a>
  );

  if (state.status === 'loading')
    return (
      <>
        <header className="page-head">
          <h1>Schema</h1>
        </header>
        <div className="page-body">
          <Loading what="the schema" />
        </div>
      </>
    );
  if (state.status === 'error')
    return (
      <>
        <header className="page-head">
          <h1>Schema</h1>
        </header>
        <div className="page-body">
          <ErrorBox error={state.error} onRetry={reload} />
        </div>
      </>
    );
  if (!state.value)
    return (
      <>
        <header className="page-head">
          <h1>Schema</h1>
          {activate}
        </header>
        <div className="page-body">
          <Empty title="No schema is active">
            <p>
              Nothing can be ingested until a schema is activated.{' '}
              {admin ? 'Upload one to begin.' : 'An administrator does this.'}
            </p>
          </Empty>
        </div>
      </>
    );

  const active = state.value;
  const s = summarize(active.document);
  const typeLabel = (name: string) => s.assetTypes.find((t) => t.name === name)?.label ?? name;
  return (
    <>
      <header className="page-head">
        <h1>Schema</h1>
        <span className="pill">Version {active.version} · active</span>
        <span className="caption">
          activated <Time iso={active.activatedAt} />
        </span>
        {activate}
      </header>
      <div className="page-body stack">
        <p className="muted">
          <strong>{s.name}</strong>
          {s.description ? `: ${s.description}` : ''} Everything the interface shows, from table
          columns to detail sections, is drawn from this at runtime.
        </p>
        <p className="caption">
          {s.fields.length} fields · {s.assetTypes.length} asset types · {s.identifierTypes.length}{' '}
          identifier types · {s.ruleCount} correlation rules
        </p>

        <section className="card" aria-labelledby="h-fields">
          <h2 id="h-fields" className="card-head">
            Fields
          </h2>
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Name</th>
                <th scope="col">Label</th>
                <th scope="col">Type</th>
                <th scope="col">Applies to</th>
                <th scope="col">Flags</th>
                <th scope="col">Merge</th>
              </tr>
            </thead>
            <tbody>
              {s.fields.map((f) => (
                <tr key={f.name}>
                  <td className="mono">{f.name}</td>
                  <td>{f.label}</td>
                  <td>{f.type}</td>
                  <td>{f.appliesTo.length ? f.appliesTo.map(typeLabel).join(', ') : 'all'}</td>
                  <td>
                    {f.sensitivity && f.sensitivity !== 'internal' && (
                      <span className="tag tag-strong">{f.sensitivity}</span>
                    )}
                    {f.flags.map((flag) => (
                      <span key={flag} className="tag">
                        {FLAG_LABELS[flag] ?? flag}
                      </span>
                    ))}
                  </td>
                  <td>
                    {f.merge ? (
                      <>
                        <span className="mono">{f.merge}</span>
                        {MERGE_GLOSS[f.merge] && (
                          <div className="caption">{MERGE_GLOSS[f.merge]}</div>
                        )}
                      </>
                    ) : (
                      <span className="muted">type default</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <div className="two-col">
          <section className="card" aria-labelledby="h-types">
            <h2 id="h-types" className="card-head">
              Asset types
            </h2>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Label</th>
                </tr>
              </thead>
              <tbody>
                {s.assetTypes.map((t) => (
                  <tr key={t.name}>
                    <td className="mono">{t.name}</td>
                    <td>
                      {t.label}
                      {t.description && <div className="caption">{t.description}</div>}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
          <section className="card" aria-labelledby="h-ids">
            <h2 id="h-ids" className="card-head">
              Identifier types
            </h2>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Type</th>
                  <th scope="col">Strength</th>
                  <th scope="col">Unique within</th>
                </tr>
              </thead>
              <tbody>
                {s.identifierTypes.map((i) => (
                  <tr key={i.name}>
                    <td className="mono">{i.name}</td>
                    <td>{i.strength}</td>
                    <td>{i.namespace}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </section>
        </div>
      </div>
    </>
  );
}
