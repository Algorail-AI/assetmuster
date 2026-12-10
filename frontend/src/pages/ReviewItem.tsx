/**
 * One review item (web-ui.md §2, `ReviewItem` artboard), read-only first version: why the report
 * was held back, the report itself (identifiers and fields, masked as on the asset page), and the
 * assets it might belong to. The decision controls (attach, create, defer) come in Phase 3.
 */
import { useApp, useFailure } from '../App.js';
import type { Masked, ReviewDetail } from '../api.js';
import { href } from '../router.js';
import { maskReason, summarize, type SchemaSummary } from '../schemaDoc.js';
import { Chip, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';
import { FieldValue } from './Inventory.js';
import { REASON_DETAIL, reasonShort } from './ReviewQueue.js';

/** Why a namespace taken from a field's value is hidden, from the reason the API gave. */
export function namespaceMaskReason(namespace: Masked): string {
  if (namespace.reason === 'not-applicable')
    return 'Taken from a field that is not a field of this asset type in the active schema.';
  if (namespace.reason === 'ambiguous')
    return "Taken from a field whose value cannot be verified as recorded under that field's current definition.";
  return 'Taken from a field above your clearance.';
}

export function ReviewItemPage({ itemId }: { itemId: string }) {
  const { api } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(
    () =>
      Promise.all([api.getReview(itemId), api.getSchema()]).catch((e) => Promise.reject(fail(e))),
    [itemId],
  );
  return (
    <>
      <header className="page-head">
        <nav aria-label="Breadcrumb" className="crumbs">
          <a href={href({ screen: 'review' })}>Review queue</a> /
        </nav>
        <h1 className="mono">
          {state.status === 'ok' ? state.value[0].item.observationId : 'Review item'}
        </h1>
      </header>
      <div className="page-body stack">
        {state.status === 'loading' && <Loading what="the review item" />}
        {state.status === 'error' && <ErrorBox error={state.error} onRetry={reload} />}
        {state.status === 'ok' && (
          <ItemBody
            detail={state.value[0]}
            schema={summarize(state.value[1]?.document, state.value[1]?.clearance)}
          />
        )}
      </div>
    </>
  );
}

function ItemBody({ detail, schema }: { detail: ReviewDetail; schema: SchemaSummary }) {
  const { item, report } = detail;
  const typeLabel = (t: string | undefined) =>
    (t && schema.assetTypes.find((a) => a.name === t)?.label) ?? t ?? '';
  const fieldLabel = (n: string) => schema.fields.find((f) => f.name === n)?.label ?? n;
  const reason = (n: string) => maskReason(schema.fields.find((f) => f.name === n));
  const idLabel = (n: string) => schema.identifierTypes.find((i) => i.name === n)?.label ?? n;
  // Fields in schema order, then any the schema no longer lists.
  const order = schema.fields.map((f) => f.name);
  const fields = Object.keys(report?.attributes ?? {}).sort(
    (a, b) => (order.indexOf(a) + 1 || 1e9) - (order.indexOf(b) + 1 || 1e9) || (a < b ? -1 : 1),
  );
  return (
    <>
      <p className="caption">
        From <span className="mono">{item.sourceId}</span> · received <Time iso={item.receivedAt} />{' '}
        ·{' '}
        {item.status === 'open' ? (
          <Chip tone="warn" icon="triangle">
            Waiting for a decision
          </Chip>
        ) : (
          item.status
        )}
      </p>

      <section className="card" aria-labelledby="h-why">
        <h2 id="h-why" className="card-head">
          Why it is here: {reasonShort(item)}
        </h2>
        <div className="pad stack">
          <p>{REASON_DETAIL[item.reason] ?? REASON_DETAIL.unknown}</p>
          {item.rules.length > 0 && (
            <ul className="caption">
              {item.rules.map((r) => (
                <li key={r.rule}>
                  Rule <span className="mono">{r.rule}</span>{' '}
                  {r.truncated
                    ? 'could not be checked: one of its identifiers is shared by more assets than Muster compares at once'
                    : `found ${r.count} ${r.count === 1 ? 'asset' : 'assets'}${
                        r.ambiguousRaw
                          ? ', and could not check others whose recorded spellings of the identifier were incomplete'
                          : ''
                      }`}
                </li>
              ))}
            </ul>
          )}
        </div>
      </section>

      <section className="card" aria-labelledby="h-report">
        <h2 id="h-report" className="card-head">
          The report
        </h2>
        {!report ? (
          <p className="caption pad">
            This report is no longer in the database: it aged out after the retention window, or a
            later report with the same observation ID has taken its place. Its archive copy in S3 is
            kept, but this screen does not read the archive.
          </p>
        ) : (
          <>
            <p className="caption pad">
              {typeLabel(report.assetType)} · observed <Time iso={report.observedAt} /> ·{' '}
              {report.observationMode}
              {report.artifactCount > 0
                ? ` · ${report.artifactCount} ${report.artifactCount === 1 ? 'artifact' : 'artifacts'}`
                : ''}
            </p>
            <table className="table">
              <caption className="caption">Identifiers</caption>
              <thead>
                <tr>
                  <th scope="col">Identifier</th>
                  <th scope="col">Value</th>
                  <th scope="col">Strength</th>
                  <th scope="col">Unique within</th>
                </tr>
              </thead>
              <tbody>
                {report.identifiers.map((i, n) => (
                  <tr key={`${i.type}-${n}`}>
                    <td>
                      {idLabel(i.type)}
                      <div className="caption mono">{i.type}</div>
                    </td>
                    <td className="mono">
                      {i.value}
                      {i.normalized && <div className="caption">matched as {i.normalized}</div>}
                    </td>
                    <td>
                      <span className={i.strength === 'strong' ? 'tag tag-strong' : 'tag'}>
                        {i.strength}
                      </span>
                    </td>
                    <td>
                      {i.namespace === undefined ? (
                        <span className="muted">everything</span>
                      ) : typeof i.namespace === 'object' ? (
                        <Chip tone="off" icon="barred" title={namespaceMaskReason(i.namespace)}>
                          Masked
                        </Chip>
                      ) : (
                        <span className="mono">{i.namespace}</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {fields.length > 0 && (
              <table className="table">
                <caption className="caption">Fields</caption>
                <thead>
                  <tr>
                    <th scope="col">Field</th>
                    <th scope="col">Value</th>
                  </tr>
                </thead>
                <tbody>
                  {fields.map((f) => (
                    <tr key={f}>
                      <td>
                        {fieldLabel(f)}
                        <div className="caption mono">{f}</div>
                      </td>
                      <td>
                        <FieldValue field={report.attributes[f]} reason={reason(f)} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </section>

      <section className="card" aria-labelledby="h-candidates">
        <h2 id="h-candidates" className="card-head">
          Assets it might belong to
        </h2>
        {detail.candidates.length === 0 ? (
          <p className="caption pad">None listed.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th scope="col">Asset ID</th>
                <th scope="col">Type</th>
                <th scope="col">Values</th>
                <th scope="col">Last observed</th>
                <th scope="col" className="num">
                  Sources
                </th>
              </tr>
            </thead>
            <tbody>
              {detail.candidates.map((c) => (
                <tr key={c.assetId}>
                  <td className="mono">
                    <a href={href({ screen: 'asset', assetId: c.assetId })}>{c.assetId}</a>
                  </td>
                  {c.pending ? (
                    <td colSpan={4} className="muted">
                      Being assembled…
                    </td>
                  ) : (
                    <>
                      <td>{typeLabel(c.assetType)}</td>
                      <td>
                        {Object.entries(c.attributes ?? {}).map(([name, field]) => (
                          <div key={name}>
                            <span className="caption">{fieldLabel(name)}:</span>{' '}
                            <FieldValue field={field} reason={reason(name)} />
                          </div>
                        ))}
                      </td>
                      <td>
                        <Time iso={c.lastObservedAt} />
                      </td>
                      <td className="num">{c.sourceCount ?? 0}</td>
                    </>
                  )}
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {item.candidateCount > detail.candidates.length && (
          <p className="caption pad">
            Showing the first {detail.candidates.length} of{' '}
            {item.candidateCountIsMinimum ? 'at least ' : ''}
            {item.candidateCount}.
          </p>
        )}
      </section>
      <p className="caption">
        Deciding where this report belongs (attach it to one of these assets, create a new asset, or
        defer it with a note) arrives in a later version. Until then it changes no asset.
      </p>
    </>
  );
}
