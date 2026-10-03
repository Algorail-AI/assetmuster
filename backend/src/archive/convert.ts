/**
 * One-time conversion of observations written before ADR-0011 (decision 5).
 *
 * Old items carry `ttl` but no `instance` and no `archivePending`, so the sweep cannot see them.
 * Each one met by the scan becomes an ordinary pending item: `SET instance, archivePending
 * REMOVE ttl`, conditioned on the item existing and not yet converted. With its `ttl` gone it
 * cannot expire until the archiver confirms it. Runs under its own temporary role.
 */
import { newRecordId } from '../ids.js';
import type { Logger } from '../logging.js';
import type { LegacyConversionStore } from '../store/types.js';
import { archiveShard } from './shard.js';

export interface ConversionTotals {
  /** Scan entries examined. An entry examined again after a retry counts again. */
  scanned: number;
  converted: number;
  /** Converted items whose old `ttl` had already passed: AWS had not deleted them yet. */
  convertedPastTtl: number;
  /** Items the scan saw that were gone by the time the conversion reached them. */
  disappeared: number;
  /** Already converted by an earlier or concurrent run. */
  alreadyConverted: number;
}

export interface ConversionRequest {
  /** Where to resume; omitted on the first invocation. */
  cursor?: Record<string, unknown>;
  /** Running totals from earlier invocations of the same run. */
  totals?: ConversionTotals;
  /** An earlier count of old observations, if one exists, to estimate deletions before the scan. */
  baseline?: number;
  /**
   * Set when an earlier invocation of this run died without reporting (a timeout or crash). Its
   * partial work is missing from the totals, so deletions before the scan become unknowable.
   */
  interrupted?: boolean;
}

export interface ConversionResult {
  done: boolean;
  cursor?: Record<string, unknown>;
  totals: ConversionTotals;
  interrupted?: boolean;
  /**
   * Set when this invocation stopped on an error. The totals are still exact: they include the
   * part of the page converted before the error, and the scan filter hides converted items, so
   * resuming from `cursor` cannot count them twice.
   */
  error?: string;
  /**
   * Items AWS deleted before the scan reached them. Unknowable without a baseline; with one, the
   * baseline minus everything the scan found.
   */
  deletedBeforeScan: number | 'unknown';
}

export interface ConversionDeps {
  store: LegacyConversionStore;
  log: Logger;
  now: () => Date;
  /** Stop and hand back a cursor after this long, inside Lambda's 15-minute limit. */
  timeBudgetMs: number;
  pageSize?: number;
}

const ZERO: ConversionTotals = {
  scanned: 0,
  converted: 0,
  convertedPastTtl: 0,
  disappeared: 0,
  alreadyConverted: 0,
};

export async function convertLegacy(
  deps: ConversionDeps,
  req: ConversionRequest,
): Promise<ConversionResult> {
  const totals = { ...ZERO, ...req.totals };
  const deadline = deps.now().getTime() + deps.timeBudgetMs;
  let cursor = req.cursor;
  let error: string | undefined;
  // Set when an error leaves an entry's outcome unknown, so the counts can no longer be trusted.
  let uncertain = false;
  const countConverted = (ttl: number | undefined) => {
    totals.converted++;
    if (ttl !== undefined && ttl * 1000 <= deps.now().getTime()) totals.convertedPastTtl++;
  };
  do {
    try {
      // The scan is strongly consistent, so a resumed run never meets an item this run already
      // converted (it no longer matches the filter) and cannot count it twice.
      const page = await deps.store.scanLegacy(deps.pageSize ?? 100, cursor);
      for (const entry of page.entries) {
        totals.scanned++;
        const housekeeping = {
          instance: newRecordId(),
          archivePending: archiveShard(entry.observationId),
        };
        let r: 'converted' | 'conditionFailed';
        try {
          r = await deps.store.convert(entry.key, housekeeping);
        } catch (err) {
          // The write may or may not have committed. Retry it: the conversion is conditional, so
          // a retry converts the item if the first call did not, and fails its condition if it
          // did. (The probe alone cannot tell a missing item from a still-unconverted one.)
          try {
            if ((await deps.store.convert(entry.key, housekeeping)) === 'converted')
              countConverted(entry.ttl);
            // The scan just showed this item unconverted, so if it is converted now, the first
            // call did it.
            else if ((await deps.store.probe(entry.key)) === 'converted') countConverted(entry.ttl);
            else totals.disappeared++;
            continue;
          } catch {
            uncertain = true;
            throw err;
          }
        }
        if (r === 'converted') {
          countConverted(entry.ttl);
          continue;
        }
        try {
          if ((await deps.store.probe(entry.key)) === 'missing') totals.disappeared++;
          else totals.alreadyConverted++;
        } catch (err) {
          uncertain = true; // this entry is neither counted nor findable again
          throw err;
        }
      }
      cursor = page.next;
    } catch (err) {
      // Keep the cursor at the start of this page and stop: the caller resumes from here.
      error = (err as Error).message;
      break;
    }
  } while (cursor && deps.now().getTime() < deadline);
  const interrupted = req.interrupted === true || uncertain;

  const done = cursor === undefined && error === undefined;
  const found = totals.converted + totals.disappeared + totals.alreadyConverted;
  const result: ConversionResult = {
    done,
    ...(cursor ? { cursor } : {}),
    totals,
    ...(interrupted ? { interrupted: true } : {}),
    ...(error ? { error } : {}),
    deletedBeforeScan:
      done && req.baseline !== undefined && !interrupted
        ? Math.max(0, req.baseline - found)
        : 'unknown',
  };
  deps.log.info(
    done
      ? 'legacy conversion finished'
      : error
        ? 'legacy conversion stopped on an error'
        : 'legacy conversion paused',
    {
      ...(error ? { error } : {}),
      ...totals,
      deletedBeforeScan: result.deletedBeforeScan,
    },
  );
  return result;
}
