/**
 * The API client. Every call carries the people-pool access token in the Authorization header
 * (never a cookie, never the ID token). Errors keep the API's shape: a message, per-field
 * problems, and the request id to quote when reporting.
 */
import type { Session } from './auth/session.js';
import { oneAtATime, writeSearch, type Search } from './search.js';

export interface Problem {
  path: string;
  message: string;
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly problems: Problem[] = [],
    readonly requestId?: string,
  ) {
    super(message);
  }
}

/** Thrown when the session has ended and the person must sign in again. */
export class SessionExpired extends Error {
  constructor() {
    super('Your session has ended. Sign in again to continue.');
  }
}

export interface SourceRecord {
  sourceId: string;
  displayName: string;
  description?: string;
  owner?: string;
  expectedAssetCoverage?: string;
  expectedUpdateFrequencyHours?: number;
  enabled: boolean;
  defaultPriority: number;
  defaultObservationMode: 'snapshot' | 'patch';
  allowedAssetTypes?: string[];
  allowedFields?: string[];
  authoritativeFields: string[];
  createdAt: string;
  updatedAt: string;
  lastSuccessAt?: string;
  lastFailureAt?: string;
}

export type SourceInput = Omit<
  SourceRecord,
  'sourceId' | 'createdAt' | 'updatedAt' | 'lastSuccessAt' | 'lastFailureAt'
>;

export interface CollectorRecord {
  collectorId: string;
  displayName: string;
  sourceIds: string[];
  clientId: string;
  enabled: boolean;
  deleting?: true;
  createdAt: string;
  updatedAt: string;
}

export interface CollectorCredentials {
  clientId: string;
  clientSecret: string;
}

export interface ActiveSchema {
  version: number;
  activatedAt: string;
  /** The highest sensitivity the person signed in may read (ADR-0012), computed by the API. */
  clearance?: string;
  /** Fields above that clearance carry only their descriptive settings. */
  document: unknown;
}

/**
 * Why the API withheld a value (ADR-0012): the field does not apply to the asset's type, it is
 * above the caller's clearance, or the value cannot be verified as recorded under the field's
 * current definition.
 */
export type MaskReason = 'not-applicable' | 'clearance' | 'ambiguous';

/** A withheld value: no value and no provenance, only why. */
export interface Masked {
  masked: true;
  reason?: MaskReason;
}

/** A field as the API returns it: value and provenance, or masked. */
export type AssetField = Masked | { value: unknown; provenance?: Record<string, unknown> };

export interface AssetSummary {
  assetId: string;
  assetType: string;
  pending?: true;
  blocked?: true;
  lastObservedAt?: string;
  updatedAt?: string;
  sourceCount?: number;
  attributes?: Record<string, AssetField>;
}

export interface AssetPage {
  assets: AssetSummary[];
  columns: string[];
  nextCursor?: string;
  /** A search stopped at its limit before filling the page; more may match. */
  partial?: true;
}

export interface Asset {
  assetId: string;
  assetType: string;
  blocked?: true;
  lastObservedAt?: string;
  updatedAt?: string;
  curationState?: string;
  attributes: Record<string, AssetField>;
  sources: { sourceId: string; lastObservedAt?: string; lastReceivedAt?: string }[];
  artifacts: {
    sha256: string;
    mediaType: string;
    bytes: number;
    uri?: string;
    kind?: string;
    sourceId: string;
  }[];
  schemaRevision?: string;
  registryVersion?: string;
}

/** One side of a changed field: its value and the provenance behind it. */
export interface ChangeSide {
  value: unknown;
  provenance?: Record<string, unknown>;
}

/** A changed field in a history entry: before and after (absent: no value), or masked. */
export type FieldChange =
  ({ field: string } & Masked) | { field: string; before?: ChangeSide; after?: ChangeSide };

/** One entry of an asset's change history (ADR-0017 section 8): one merge that changed belief. */
export interface ChangeEntry {
  mergeGen: number;
  at: string;
  kind: 'merge' | 'rebuild' | 'restore';
  runId?: string;
  created?: true;
  blocked?: { before: boolean; after: boolean };
  curationState?: { before?: string; after?: string };
  sources?: { added: string[]; removed: string[] };
  artifacts?: { added: unknown[]; removed: unknown[] };
  truncated?: true;
  changedFields?: string[];
  /** Changed fields too many to list even by name. */
  changedFieldsOmitted?: number;
  incomplete?: true;
  fields: FieldChange[];
}

export interface ChangePage {
  assetId: string;
  changes: ChangeEntry[];
  nextCursor?: string;
}

/** Why the pipeline held a report back (backend ParkedSummary reasons; ADR-0017 section 3). */
export type ReviewReason =
  | 'ambiguous'
  | 'other-asset-type'
  | 'holder-overflow'
  | 'ambiguous-raw'
  | 'source-limit'
  | 'retired-asset-type'
  | 'unknown';

/** A review item as listed. */
export interface ReviewSummary {
  itemId: string;
  reviewId: string;
  status: string;
  createdAt?: string;
  sourceId: string;
  observationId: string;
  receivedAt: string;
  reason: ReviewReason;
  candidateCount: number;
  /** More assets share an identifier than were read: the count is a lower bound. */
  candidateCountIsMinimum?: true;
}

export interface ReviewPage {
  items: ReviewSummary[];
  nextCursor?: string;
}

export interface ReviewIdentifier {
  type: string;
  strength: 'strong' | 'weak';
  value: string;
  normalized?: string;
  namespace?: string | Masked;
}

export interface ReviewReport {
  observedAt: string;
  receivedAt?: string;
  assetType: string;
  observationMode: string;
  /** Left out when the report's own revision is not one as Muster writes it. */
  schemaRevision?: string;
  identifiers: ReviewIdentifier[];
  attributes: Record<string, AssetField>;
  artifactCount: number;
}

export interface ReviewDetail {
  item: ReviewSummary & {
    instance: string;
    updatedAt?: string;
    rules: { rule: string; count: number; truncated?: true; ambiguousRaw?: true }[];
  };
  report?: ReviewReport;
  /** The report is no longer in the observations table; only the archive holds it. */
  reportUnavailable?: true;
  /** A candidate not merged yet comes back as `{assetId, pending: true}`. */
  candidates: (Omit<AssetSummary, 'assetType'> & { assetType?: string })[];
}

export class Api {
  constructor(
    private readonly baseUrl: string,
    private readonly session: Session,
    private readonly fetchFn: typeof fetch = (...a) => fetch(...a),
  ) {}

  listSources() {
    return this.call<{ sources: SourceRecord[] }>('GET', '/v1/sources').then((b) => b.sources);
  }
  getSource(sourceId: string) {
    return this.call<{ source: SourceRecord }>('GET', `/v1/sources/${enc(sourceId)}`).then(
      (b) => b.source,
    );
  }
  /** True when the source exists; false on 404. */
  async sourceExists(sourceId: string): Promise<boolean> {
    try {
      await this.getSource(sourceId);
      return true;
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return false;
      throw err;
    }
  }
  putSource(sourceId: string, input: SourceInput) {
    return this.call<{ source: SourceRecord }>('PUT', `/v1/sources/${enc(sourceId)}`, input).then(
      (b) => b.source,
    );
  }
  listCollectors() {
    return this.call<{ collectors: CollectorRecord[] }>('GET', '/v1/collectors').then(
      (b) => b.collectors,
    );
  }
  createCollector(input: { collectorId: string; displayName: string; sourceIds: string[] }) {
    return this.call<{ collector: CollectorRecord; credentials: CollectorCredentials }>(
      'POST',
      '/v1/collectors',
      input,
    );
  }
  updateCollector(
    collectorId: string,
    change: { displayName?: string; sourceIds?: string[]; enabled?: boolean },
  ) {
    return this.call<{ collector: CollectorRecord }>(
      'PUT',
      `/v1/collectors/${enc(collectorId)}`,
      change,
    ).then((b) => b.collector);
  }
  deleteCollector(collectorId: string) {
    return this.call<unknown>('DELETE', `/v1/collectors/${enc(collectorId)}`).then(() => undefined);
  }
  /**
   * A page of assets of one type, searched when `search` has filters or a sort. One at a time
   * (oneAtATime); `abandoned` drops it if it has not been sent yet.
   */
  listAssets(assetType: string, cursor?: string, search?: Search, abandoned?: AbortSignal) {
    const q = new URLSearchParams({ type: assetType, ...(cursor ? { cursor } : {}) });
    // Each filter is its own `where`, encoded once: the API reads them from the raw query string.
    const searched = search ? writeSearch(search) : '';
    const path = `/v1/assets?${q}${searched ? `&${searched}` : ''}`;
    return oneAtATime(this, () => this.call<AssetPage>('GET', path), abandoned);
  }
  getAsset(assetId: string) {
    return this.call<{ asset: Asset }>('GET', `/v1/assets/${enc(assetId)}`).then((b) => b.asset);
  }
  /** One page of an asset's change history, newest first. */
  getChanges(assetId: string, cursor?: string) {
    const q = cursor ? `?${new URLSearchParams({ cursor })}` : '';
    return this.call<ChangePage>('GET', `/v1/assets/${enc(assetId)}/changes${q}`);
  }
  listReviews(cursor?: string) {
    const q = cursor ? `?${new URLSearchParams({ cursor })}` : '';
    return this.call<ReviewPage>('GET', `/v1/review${q}`);
  }
  getReview(itemId: string) {
    return this.call<ReviewDetail>('GET', `/v1/review/${enc(itemId)}`);
  }
  /** The active schema, or undefined when none has been activated yet. */
  async getSchema(): Promise<ActiveSchema | undefined> {
    try {
      return await this.call<ActiveSchema>('GET', '/v1/schema');
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) return undefined;
      throw err;
    }
  }
  putSchema(document: unknown) {
    return this.call<{ version: number; activatedAt: string }>('PUT', '/v1/schema', document);
  }

  /**
   * Every asset of one type as a CSV file. The API builds and escapes it (web-ui.md R12); the
   * browser only saves it.
   */
  async exportAssets(
    assetType: string,
    options: { columns: string[]; header: 'label' | 'name'; system: boolean },
  ): Promise<{ blob: Blob; filename: string }> {
    const q = new URLSearchParams({
      type: assetType,
      columns: options.columns.join(','),
      header: options.header,
      system: String(options.system),
    });
    const res = await this.send('GET', `/v1/assets.csv?${q}`);
    const named = /filename="([A-Za-z0-9._-]+)"/.exec(res.headers.get('content-disposition') ?? '');
    return { blob: await res.blob(), filename: named?.[1] ?? `muster-${assetType}.csv` };
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.send(method, path, body);
    if (res.status === 204) return undefined as T;
    const parsed = (await res.json().catch(() => undefined)) as T | undefined;
    if (parsed === undefined)
      throw new ApiError(res.status, 'The API returned an unreadable reply.');
    return parsed;
  }

  /** A successful response. A refusal becomes an ApiError, and an ended session SessionExpired. */
  private async send(
    method: string,
    path: string,
    body?: unknown,
    retried = false,
  ): Promise<Response> {
    const token = await this.session.accessToken();
    if (!token) throw new SessionExpired();
    let res: Response;
    try {
      res = await this.fetchFn(`${this.baseUrl}${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        cache: 'no-store',
      });
    } catch {
      throw new ApiError(0, 'The Muster API could not be reached. Check your connection.');
    }
    // The gateway refused the token (revoked, or expired early): refresh once, then give up.
    if (res.status === 401) {
      if (!retried && (await this.session.refresh())) return this.send(method, path, body, true);
      this.session.forget();
      throw new SessionExpired();
    }
    if (res.ok) return res;
    const parsed = (await res.json().catch(() => undefined)) as Record<string, unknown> | undefined;
    const requestId =
      typeof parsed?.requestId === 'string'
        ? parsed.requestId
        : (res.headers.get('x-request-id') ?? undefined);
    throw new ApiError(
      res.status,
      typeof parsed?.error === 'string'
        ? parsed.error
        : typeof parsed?.message === 'string'
          ? parsed.message
          : `The API answered HTTP ${res.status}.`,
      Array.isArray(parsed?.problems) ? (parsed.problems as Problem[]) : [],
      requestId,
    );
  }
}

function enc(id: string): string {
  return encodeURIComponent(id);
}
