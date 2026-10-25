/**
 * Review queue (web-ui.md §2, `ReviewQueue` artboard), read-only first version: the reports the
 * pipeline held back for a person, newest first, with why each is here. Deciding an item
 * (attach, create, defer) comes in Phase 3, and with it the status index that lets the queue
 * open on the oldest item, as the prototype does.
 */
import { useState } from 'react';
import { useApp, useFailure } from '../App.js';
import type { ReviewReason, ReviewSummary } from '../api.js';
import { href } from '../router.js';
import { Empty, ErrorBox, Loading, Time, useLoad } from '../ui/parts.js';

/** "2 assets match", "at least 26 assets match". */
function candidates(item: ReviewSummary): string {
  const n = item.candidateCount;
  return `${item.candidateCountIsMinimum ? 'at least ' : ''}${n} ${n === 1 ? 'asset' : 'assets'}`;
}

/** Why an item is here, in a few words for the list. */
export function reasonShort(item: ReviewSummary): string {
  switch (item.reason) {
    case 'ambiguous':
      return `Matches ${candidates(item)}`;
    case 'other-asset-type':
      return 'Matches an asset of another type';
    case 'holder-overflow':
      return `An identifier is shared by ${candidates(item)}`;
    case 'ambiguous-raw':
      return 'An exact match could not be confirmed';
    case 'source-limit':
      return 'The matching asset has the most sources it can';
    case 'retired-asset-type':
      return 'Its asset type is retired';
    default:
      return 'Held back for review';
  }
}

/** Why an item is here, in a sentence or two for the item page. */
export const REASON_DETAIL: Record<ReviewReason, string> = {
  ambiguous:
    "The report's identifiers point at more than one existing asset, so Muster did not choose. Muster never merges two existing assets on its own.",
  'other-asset-type':
    "The report's identifiers match an existing asset of a different asset type from the one the report gives, so Muster did not attach it.",
  'holder-overflow':
    'A weak identifier on the report, such as a hostname or an IP address, is shared by more assets than Muster compares at once (25).',
  'ambiguous-raw':
    'An exact-match rule could not be checked: the matching asset has more recorded spellings of the identifier than Muster keeps (8).',
  'source-limit':
    'The matching asset already has reports from 20 sources, the most one asset can have, and this report is from a new one.',
  'retired-asset-type': "The report's asset type is retired in the schema.",
  unknown: 'Muster held this report back for a person to look at.',
};

export function ReviewQueuePage() {
  return (
    <>
      <header className="page-head">
        <h1>Review queue</h1>
        <p className="muted">
          Reports Muster could not match to one asset with confidence. They are kept as evidence and
          change no asset until a person decides where they belong. Deciding arrives in a later
          version; for now you can see each report and the assets it might belong to.
        </p>
      </header>
      <div className="page-body stack">
        <ReviewTable />
      </div>
    </>
  );
}

function ReviewTable() {
  const { api } = useApp();
  const fail = useFailure();
  // The cursors of the pages visited, so "Previous" can go back.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const page = useLoad(
    () => api.listReviews(cursor).catch((e) => Promise.reject(fail(e))),
    [cursor],
  );

  if (page.state.status === 'loading') return <Loading what="the review queue" />;
  if (page.state.status === 'error')
    return <ErrorBox error={page.state.error} onRetry={page.reload} />;
  const { items, nextCursor } = page.state.value;
  if (items.length === 0 && cursors.length === 1 && !nextCursor)
    return (
      <Empty title="Nothing is waiting for review">
        <p>Reports appear here when Muster cannot tell which asset they belong to.</p>
      </Empty>
    );
  return (
    <div className="card">
      {items.length === 0 ? (
        // A walk over many empty months can stop with nothing found yet; Next carries on.
        <p className="caption pad">Nothing on this page. Next looks further back.</p>
      ) : (
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Received</th>
              <th scope="col">Source</th>
              <th scope="col">Observation</th>
              <th scope="col">Why it is here</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => (
              <tr key={item.itemId}>
                <td>
                  <Time iso={item.receivedAt} />
                </td>
                <td className="mono">{item.sourceId}</td>
                <td className="mono">
                  <a href={href({ screen: 'review-item', itemId: item.itemId })}>
                    {item.observationId}
                  </a>
                </td>
                <td>{reasonShort(item)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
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
        <span>Page {cursors.length}, newest first. Muster does not count totals.</span>
      </div>
    </div>
  );
}
