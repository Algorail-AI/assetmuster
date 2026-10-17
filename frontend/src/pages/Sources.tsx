/**
 * Sources list (web-ui.md §2, `Sources` artboard). Health, submission counts and asset counts
 * arrive in Phase 2 with the source health records, so they are absent here rather than shown
 * empty.
 */
import { useApp, useFailure } from '../App.js';
import { isAdministrator } from '../auth/roles.js';
import { href } from '../router.js';
import { Chip, Empty, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';

export function SourcesPage() {
  const { api, identity } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(() => api.listSources().catch((e) => Promise.reject(fail(e))));
  const admin = isAdministrator(identity);

  return (
    <>
      <header className="page-head">
        <h1>Sources</h1>
        <p className="muted">
          A source is a system that reports. A collector is the machine credential that submits on a
          source&apos;s behalf.
        </p>
        {admin && (
          <a className="btn btn-primary head-action" href={href({ screen: 'source-new' })}>
            Add a source
          </a>
        )}
      </header>
      <div className="page-body">
        {state.status === 'loading' && <Loading what="sources" />}
        {state.status === 'error' && <ErrorBox error={state.error} onRetry={reload} />}
        {state.status === 'ok' && state.value.length === 0 && (
          <Empty title="No sources yet">
            <p>
              Register a source for each system that will report assets
              {admin
                ? ', then register a collector to submit for it.'
                : '. An administrator does this.'}
            </p>
          </Empty>
        )}
        {state.status === 'ok' && state.value.length > 0 && (
          <div className="card">
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Source</th>
                  <th scope="col">ID</th>
                  <th scope="col">Enabled</th>
                  <th scope="col">Mode</th>
                  <th scope="col">Expected</th>
                  <th scope="col">Last success</th>
                  <th scope="col">Last failure</th>
                  <th scope="col" className="num">
                    Priority
                  </th>
                  <th scope="col">Authoritative for</th>
                </tr>
              </thead>
              <tbody>
                {state.value.map((s) => (
                  <tr key={s.sourceId}>
                    <td>
                      <a href={href({ screen: 'source', sourceId: s.sourceId })}>{s.displayName}</a>
                    </td>
                    <td className="mono">{s.sourceId}</td>
                    <td>
                      {s.enabled ? (
                        <Chip tone="ok" icon="check">
                          Enabled
                        </Chip>
                      ) : (
                        <Chip tone="off" icon="barred">
                          Disabled
                        </Chip>
                      )}
                    </td>
                    <td>{s.defaultObservationMode}</td>
                    <td>
                      {s.expectedUpdateFrequencyHours ? (
                        `every ${s.expectedUpdateFrequencyHours} h`
                      ) : (
                        <span className="muted">not set</span>
                      )}
                    </td>
                    <td>
                      <Time iso={s.lastSuccessAt} />
                    </td>
                    <td>
                      <Time iso={s.lastFailureAt} />
                    </td>
                    <td className="num">{s.defaultPriority}</td>
                    <td>
                      {s.authoritativeFields.length ? (
                        s.authoritativeFields.join(', ')
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <div className="card-foot caption">
              Higher priority wins when sources disagree, for fields merged by priority. What
              authoritative means depends on each field&apos;s merge strategy in the schema. Both
              are configuration, not code.
            </div>
          </div>
        )}
      </div>
    </>
  );
}
