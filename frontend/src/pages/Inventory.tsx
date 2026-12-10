/**
 * Inventory list (web-ui.md §3, `Inventory` artboard): one asset type at a time, columns from the
 * schema's display fields, cursor paging, CSV export of the type, and search (search part 4 of 4):
 * up to four filters and a sort, kept in the page address so a search can be bookmarked and
 * shared. A search runs only when asked for, and a partial page continues only on a click: never
 * in a loop, so a page cannot drive heavy reading on its own. The column chooser comes later.
 */
import { useEffect, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { useApp, useFailure } from '../App.js';
import { ApiError, type AssetField } from '../api.js';
import { href, navigate } from '../router.js';
import { maskedValueReason, maskReason, summarize, type FieldSummary } from '../schemaDoc.js';
import {
  acceptsPrefix,
  checkSearch,
  isEmpty,
  isUnreadable,
  MAX_FILTERS,
  passes,
  readSearch,
  searchFields,
  shorten,
  Superseded,
  unusable,
  writeSearch,
  type Entry,
  type Filter,
  type Operator,
  type Search,
  type SearchCheck,
  type Unreadable,
} from '../search.js';
import { Chip, Empty, ErrorBox, Loading, Problems, Time, useLoad } from '../ui/parts.js';
import { ExportPanel } from './ExportPanel.js';

/** One cell's text: a value, "empty" for an explicit null, or masked with the reason on hover. */
export function FieldValue({
  field,
  reason,
}: {
  field: AssetField | undefined;
  /** Why the field is masked when the caller's clearance is the reason (schemaDoc.ts maskReason). */
  reason?: string;
}) {
  if (!field) return <span className="muted">—</span>;
  if ('masked' in field) {
    const why = maskedValueReason(field.reason, reason);
    return (
      <Chip tone="off" icon="barred" {...(why ? { title: why } : {})}>
        Masked
      </Chip>
    );
  }
  const v = field.value;
  if (v === null) return <span className="muted">empty</span>;
  if (typeof v === 'object') return <code className="value-json">{JSON.stringify(v)}</code>;
  return <>{String(v)}</>;
}

export function InventoryPage({ assetType, search }: { assetType?: string; search?: string }) {
  const { api } = useApp();
  const fail = useFailure();
  const schema = useLoad(() => api.getSchema().catch((e) => Promise.reject(fail(e))));
  const [exporting, setExporting] = useState(false);
  const summary = summarize(
    schema.state.status === 'ok' ? schema.state.value?.document : undefined,
    schema.state.status === 'ok' ? schema.state.value?.clearance : undefined,
  );
  const types = schema.state.status === 'ok' && schema.state.value ? summary.assetTypes : [];
  const current = assetType ?? types[0]?.name;
  // The address names the type: one the schema does not have is never echoed back.
  const known = types.find((t) => t.name === current);
  const typeLabel = known?.label ?? '';
  const text = current === assetType ? (search ?? '') : '';

  return (
    <>
      <header className="page-head">
        <h1>Inventory</h1>
        <p className="muted">
          Every asset Muster has assembled from its sources. Open one to see each value and the
          source and observation that supplied it.
        </p>
        {known && !exporting && (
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
            {!known && (
              <div className="state" role="alert">
                <h2>Muster has no asset type by that name</h2>
                <p>Choose one of the types above.</p>
              </div>
            )}
            {known && exporting && (
              <ExportPanel
                key={`export-${current}`}
                assetType={current}
                typeLabel={typeLabel}
                fields={summary.fields}
                searching={text !== ''}
                onClose={() => setExporting(false)}
              />
            )}
            {known && (
              <SearchArea
                key={`${current}?${text}`}
                assetType={current}
                typeLabel={typeLabel}
                fields={summary.fields}
                text={text}
              />
            )}
          </>
        )}
      </div>
    </>
  );
}

/**
 * Applying a search replaces the search bar and the table, so keyboard focus is put back on the
 * control that applied it: Search, or the column header that sorted (the results, when no
 * header comes back). Only on the address it was applied for, and only if focus has not moved
 * since: a late answer never takes focus from where the person put it.
 */
type FocusTarget = 'search' | { sort: string };
let pendingFocus: { address: string; target: FocusTarget } | undefined;

/** The pending focus for `kind` on this address, taken once; undefined when there is none. */
function takeFocus(kind: 'search' | 'sort'): FocusTarget | undefined {
  const p = pendingFocus;
  if (!p) return undefined;
  if (p.address !== window.location.hash) {
    pendingFocus = undefined;
    return undefined;
  }
  if ((p.target === 'search') !== (kind === 'search')) return undefined;
  pendingFocus = undefined;
  const free = !document.activeElement || document.activeElement === document.body;
  return free ? p.target : undefined;
}

/** Go to a search of this type; an empty one is the plain list. */
function go(assetType: string, search: Search, focus?: FocusTarget) {
  const text = writeSearch(search);
  const route = { screen: 'inventory' as const, assetType, ...(text ? { search: text } : {}) };
  pendingFocus = focus ? { address: href(route), target: focus } : undefined;
  navigate(route);
}

/** The search bar and its results, for the search in the address (`text`, still encoded). */
function SearchArea({
  assetType,
  typeLabel,
  fields,
  text,
}: {
  assetType: string;
  typeLabel: string;
  fields: FieldSummary[];
  text: string;
}) {
  const [{ applied, linkCheck }] = useState(() => {
    const read = readSearch(text);
    const check = checkSearch(read.search, fields, assetType, typeLabel);
    return {
      applied: read.search,
      linkCheck: { ...check, general: [...read.problems, ...check.general] },
    };
  });
  const runnable = passes(linkCheck);
  const [rerun, setRerun] = useState(0);
  const sortable = new Set(
    searchFields(fields, assetType, 'sort')
      .filter((f) => !unusable(f, 'sort'))
      .map((f) => f.name),
  );
  const onSort = (field: string) => {
    const focus = { sort: field };
    if (applied.sort !== field) go(assetType, { ...applied, sort: field, order: 'asc' }, focus);
    else if (applied.order !== 'desc')
      go(assetType, { ...applied, sort: field, order: 'desc' }, focus);
    else go(assetType, { filters: applied.filters }, focus);
  };
  return (
    <>
      <SearchBar
        assetType={assetType}
        typeLabel={typeLabel}
        fields={fields}
        applied={applied}
        text={text}
        {...(runnable ? {} : { linkCheck })}
        onSame={() => setRerun((n) => n + 1)}
      />
      {runnable ? (
        <AssetTable
          key={rerun}
          assetType={assetType}
          search={applied}
          labels={new Map(fields.map((f) => [f.name, f.label]))}
          reason={(name) => maskReason(fields.find((f) => f.name === name))}
          sortable={sortable}
          onSort={onSort}
          onClear={() => go(assetType, { filters: [] })}
        />
      ) : (
        <div className="state" role="status">
          <h2>This search was not run</h2>
          <p>Fix or remove what is marked above, then press Search.</p>
        </div>
      )}
    </>
  );
}

/** A filter on screen: one the person can edit, or one from the address Muster cannot read. */
type Row = (Filter | Unreadable) & { id: number; problem?: string };
type FilterRowData = Filter & { id: number; problem?: string };

let nextRowId = 1;
const toRow = (e: Entry, problem?: string): Row => ({
  ...(isUnreadable(e)
    ? { unreadable: e.unreadable }
    : { field: e.field, op: e.op, value: e.value }),
  id: nextRowId++,
  ...(problem ? { problem } : {}),
});
/** The same row, marked with its problem or cleared of one. */
const marked = ({ problem: _old, ...r }: Row, problem?: string): Row =>
  problem ? { ...r, problem } : r;

function SearchBar({
  assetType,
  typeLabel,
  fields,
  applied,
  text,
  linkCheck,
  onSame,
}: {
  assetType: string;
  typeLabel: string;
  fields: FieldSummary[];
  applied: Search;
  /** The search in the address, as written. */
  text: string;
  /** What is wrong with the search in the address, when it cannot run. */
  linkCheck?: SearchCheck;
  /** Search pressed with the search already on screen: run it again. */
  onSame: () => void;
}) {
  const searchable = searchFields(fields, assetType, 'search');
  const sortable = searchFields(fields, assetType, 'sort');
  const usable = searchable.filter((f) => !unusable(f, 'search'));
  const byName = new Map(fields.map((f) => [f.name, f]));
  const [rows, setRows] = useState<Row[]>(() =>
    applied.filters.map((f, i) => toRow(f, linkCheck?.filters[i])),
  );
  const [sort, setSort] = useState(applied.sort ?? '');
  const [order, setOrder] = useState<'asc' | 'desc'>(applied.order ?? 'asc');
  const [general, setGeneral] = useState<string[]>(linkCheck?.general ?? []);
  const [sortProblem, setSortProblem] = useState(linkCheck?.sort);
  const searchButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (takeFocus('search')) searchButton.current?.focus();
  }, []);

  // An address with a search keeps the bar, with Search and Clear, even if the schema no longer
  // offers anything to choose.
  if (searchable.length === 0 && sortable.length === 0 && text === '')
    return <p className="field-hint">No field of this type is searchable or sortable yet.</p>;

  const draft = (): Search => ({
    filters: rows.map((r) =>
      isUnreadable(r) ? { unreadable: r.unreadable } : { field: r.field, op: r.op, value: r.value },
    ),
    ...(sort ? { sort, order } : {}),
  });
  const change = (id: number, patch: Partial<Filter>) =>
    setRows((rs) => rs.map((r) => (r.id === id ? marked({ ...r, ...patch } as Row) : r)));
  const pickField = (id: number, name: string) => {
    const f = byName.get(name);
    setRows((rs) =>
      rs.map((r) =>
        r.id === id && !isUnreadable(r)
          ? {
              id,
              field: name,
              op: r.op === 'startsWith' && f && acceptsPrefix(f) ? 'startsWith' : 'equals',
              value: '',
            }
          : r,
      ),
    );
  };
  const add = () => {
    const first = usable[0];
    if (first) setRows((rs) => [...rs, toRow({ field: first.name, op: 'equals', value: '' })]);
  };
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const search = draft();
    const check = checkSearch(search, fields, assetType, typeLabel);
    setRows((rs) => rs.map((r, i) => marked(r, check.filters[i])));
    setGeneral(check.general);
    setSortProblem(check.sort);
    if (!passes(check)) return;
    if (writeSearch(search) === text) onSame();
    else go(assetType, search, 'search');
  };
  // Back to the plain list at its first page, whatever the address held.
  const clear = () => {
    if (text !== '') {
      go(assetType, { filters: [] }, 'search');
      return;
    }
    setRows([]);
    setSort('');
    setOrder('asc');
    setGeneral([]);
    setSortProblem(undefined);
    onSame();
  };

  return (
    <form
      className="card form search-bar"
      role="search"
      aria-label="Search assets"
      onSubmit={submit}
    >
      <p className="field-hint">
        Search matches a whole value, or the start of one, ignoring capitals. It does not find text
        in the middle of a value.
      </p>
      {general.length > 0 && (
        <div className="form-error" role="alert">
          <ul className="problems">
            {general.map((p, i) => (
              <li key={i}>{p}</li>
            ))}
          </ul>
        </div>
      )}
      {(searchable.length > 0 || rows.length > 0) && (
        <fieldset className="choices">
          <legend>All of these must match</legend>
          {rows.length === 0 && <p className="field-hint">No filters.</p>}
          {rows.map((r, i) => {
            const remove = () => setRows((rs) => rs.filter((x) => x.id !== r.id));
            return isUnreadable(r) ? (
              <div key={r.id} className="form-row search-filter">
                <p className="field">
                  <span className="field-label">Filter {i + 1}</span>
                  <code>{shorten(r.unreadable)}</code>
                  {r.problem && <span className="field-error">{r.problem}</span>}
                </p>
                <button
                  type="button"
                  className="btn btn-small search-remove"
                  aria-label={`Remove filter ${i + 1}`}
                  onClick={remove}
                >
                  Remove
                </button>
              </div>
            ) : (
              <FilterRow
                key={r.id}
                row={r}
                n={i + 1}
                field={byName.get(r.field)}
                searchable={searchable}
                typeLabel={typeLabel}
                onField={(name) => pickField(r.id, name)}
                onChange={(patch) => change(r.id, patch)}
                onRemove={remove}
              />
            );
          })}
          <button
            type="button"
            className="btn btn-small"
            disabled={rows.length >= MAX_FILTERS || usable.length === 0}
            onClick={add}
          >
            Add a filter
          </button>
        </fieldset>
      )}
      {(sortable.length > 0 || sort !== '') && (
        <div className="form-row">
          <label className="field">
            <span className="field-label">Sort by</span>
            <select
              value={sort}
              aria-invalid={sortProblem ? true : undefined}
              onChange={(e) => {
                setSort(e.target.value);
                setSortProblem(undefined);
              }}
            >
              <option value="">No sort</option>
              {sort && !sortable.some((f) => f.name === sort) && (
                <option value={sort} disabled>
                  {shorten(sort)}
                </option>
              )}
              {sortable.map((f) => {
                const why = unusable(f, 'sort');
                return (
                  <option key={f.name} value={f.name} disabled={why !== undefined}>
                    {why ? `${f.label} (${why})` : f.label}
                  </option>
                );
              })}
            </select>
            {sortProblem && <span className="field-error">{sortProblem}</span>}
          </label>
          <label className="field">
            <span className="field-label">Order</span>
            <select
              value={order}
              disabled={!sort}
              onChange={(e) => setOrder(e.target.value === 'desc' ? 'desc' : 'asc')}
            >
              <option value="asc">A→Z, lowest first</option>
              <option value="desc">Z→A, highest first</option>
            </select>
          </label>
        </div>
      )}
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" ref={searchButton}>
          Search
        </button>
        <button type="button" className="btn" onClick={clear}>
          Clear
        </button>
      </div>
    </form>
  );
}

const OPERATORS: { op: Operator; label: string }[] = [
  { op: 'equals', label: 'is' },
  { op: 'startsWith', label: 'starts with' },
];

function FilterRow({
  row,
  n,
  field,
  searchable,
  typeLabel,
  onField,
  onChange,
  onRemove,
}: {
  row: FilterRowData;
  n: number;
  field: FieldSummary | undefined;
  searchable: FieldSummary[];
  typeLabel: string;
  onField: (name: string) => void;
  onChange: (patch: Partial<Filter>) => void;
  onRemove: () => void;
}) {
  const listed = searchable.some((f) => f.name === row.field);
  const prefix = field ? acceptsPrefix(field) : true;
  const allowed = field?.kind === 'enum' && row.op === 'equals' ? field.allowedValues : undefined;
  const choice = allowed?.find((a) => a.toLowerCase() === row.value.toLowerCase());
  return (
    <div className="form-row search-filter">
      <label className="field">
        <span className="field-label">Filter {n}: field</span>
        <select value={row.field} onChange={(e) => onField(e.target.value)}>
          {!listed && (
            <option value={row.field} disabled>
              {shorten(row.field)} (not a searchable field of {typeLabel})
            </option>
          )}
          {searchable.map((f) => {
            const why = unusable(f, 'search');
            return (
              <option key={f.name} value={f.name} disabled={why !== undefined}>
                {why ? `${f.label} (${why})` : f.label}
              </option>
            );
          })}
        </select>
      </label>
      <label className="field search-op">
        <span className="field-label">Test</span>
        <select
          value={row.op}
          onChange={(e) => onChange({ op: e.target.value as Operator, value: '' })}
        >
          {OPERATORS.map((o) => (
            <option key={o.op} value={o.op} disabled={o.op === 'startsWith' && !prefix}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        <span className="field-label">Value</span>
        {allowed ? (
          <select
            value={choice ?? row.value}
            aria-invalid={row.problem ? true : undefined}
            onChange={(e) => onChange({ value: e.target.value })}
          >
            <option value="">Choose a value</option>
            {row.value && !choice && <option value={row.value}>{row.value}</option>}
            {allowed.map((a) => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        ) : field?.kind === 'boolean' ? (
          <select
            value={row.value}
            aria-invalid={row.problem ? true : undefined}
            onChange={(e) => onChange({ value: e.target.value })}
          >
            <option value="">Choose</option>
            <option value="true">true</option>
            <option value="false">false</option>
            {row.value && row.value !== 'true' && row.value !== 'false' && (
              <option value={row.value}>{row.value}</option>
            )}
          </select>
        ) : (
          <input
            value={row.value}
            aria-invalid={row.problem ? true : undefined}
            onChange={(e) => onChange({ value: e.target.value })}
          />
        )}
        {row.problem && <span className="field-error">{row.problem}</span>}
      </label>
      <button
        type="button"
        className="btn btn-small search-remove"
        aria-label={`Remove filter ${n}`}
        onClick={onRemove}
      >
        Remove
      </button>
    </div>
  );
}

interface TableProps {
  assetType: string;
  search: Search;
  labels: Map<string, string>;
  /** Why a masked column is hidden. */
  reason: (field: string) => string;
  sortable: Set<string>;
  onSort: (field: string) => void;
  onClear: () => void;
}

/** The results, in a region that takes focus after a sort when no header comes back. */
function AssetTable(props: TableProps) {
  const results = useRef<HTMLElement>(null);
  return (
    <section className="results" ref={results} tabIndex={-1} aria-label="Results">
      <AssetResults {...props} results={results} />
    </section>
  );
}

function AssetResults({
  assetType,
  search,
  labels,
  reason,
  sortable,
  onSort,
  onClear,
  results,
}: TableProps & { results: RefObject<HTMLElement | null> }) {
  const { api } = useApp();
  const fail = useFailure();
  const searching = !isEmpty(search);
  // The cursors of the pages visited within this search, so "Previous" can go back.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const page = useLoad(
    (abandoned) =>
      api
        .listAssets(assetType, cursor, searching ? search : undefined, abandoned)
        .catch((e) => Promise.reject(fail(e))),
    [assetType, cursor, writeSearch(search)],
  );
  const settled =
    page.state.status !== 'loading' &&
    !(page.state.status === 'error' && page.state.error instanceof Superseded);
  useEffect(() => {
    if (!settled) return;
    const target = takeFocus('sort');
    if (!target || target === 'search') return;
    const headers = results.current?.querySelectorAll<HTMLButtonElement>('button[data-sort]');
    const header = [...(headers ?? [])].find((b) => b.dataset.sort === target.sort);
    (header ?? results.current)?.focus();
  }, [settled, results]);

  if (page.state.status === 'loading') return <Loading what="assets" />;
  if (page.state.status === 'error') {
    const error = page.state.error;
    // Replaced by a newer request, whose answer is on its way.
    if (error instanceof Superseded) return <Loading what="assets" />;
    if (searching && error instanceof ApiError) {
      if (error.status === 503)
        return (
          <SearchFailure title="The inventory is answering slowly" error={error}>
            <p>Muster could not finish this search in time. Try again in a moment.</p>
            <button type="button" className="btn" onClick={page.reload}>
              Try again
            </button>
          </SearchFailure>
        );
      if (error.status === 400 || error.status === 403)
        return (
          <SearchFailure title="Muster could not run this search" error={error}>
            <p>{error.message}</p>
            {error.problems.length > 0 && <Problems error={error} />}
          </SearchFailure>
        );
    }
    return <ErrorBox error={error} onRetry={page.reload} />;
  }
  const { assets, columns, nextCursor, partial } = page.state.value;
  const first = cursors.length === 1;
  const more = () => setCursors((c) => [...c, nextCursor]);
  const previous = (
    <button
      type="button"
      className="btn btn-small"
      disabled={first}
      onClick={() => setCursors((c) => c.slice(0, -1))}
    >
      Previous
    </button>
  );
  const keepSearching = (
    <button type="button" className="btn btn-small" onClick={more}>
      Keep searching
    </button>
  );
  const stopped = (
    <span role="status">
      Muster stopped after checking as many assets as one request may. More may match.
    </span>
  );

  if (assets.length === 0) {
    if (!searching && first)
      return (
        <Empty title="No assets of this type yet">
          <p>Assets appear here a few seconds after a collector reports them.</p>
        </Empty>
      );
    if (nextCursor)
      return (
        <div className="state">
          <h2>No matches among the assets checked so far</h2>
          <p>{stopped}</p>
          <div className="form-actions pager">
            {previous}
            {keepSearching}
          </div>
        </div>
      );
    if (first)
      return (
        <Empty title="No assets match this search">
          <p>Search matches a whole value or its start. Try fewer filters or a shorter value.</p>
          <button type="button" className="btn" onClick={onClear}>
            Clear search
          </button>
        </Empty>
      );
    return (
      <div className="state">
        <h2>No further matches</h2>
        <div className="form-actions pager">{previous}</div>
      </div>
    );
  }
  return (
    <div className="card">
      <table className="table">
        <thead>
          <tr>
            <th scope="col">Asset ID</th>
            {columns.map((c) => (
              <ColumnHead
                key={c}
                field={c}
                label={labels.get(c) ?? c}
                {...(sortable.has(c)
                  ? {
                      sorted: search.sort === c ? (search.order ?? 'asc') : 'none',
                      onSort: () => onSort(c),
                    }
                  : {})}
              />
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
                      <FieldValue field={a.attributes?.[c]} reason={reason(c)} />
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
        {previous}
        {partial && nextCursor ? (
          keepSearching
        ) : (
          <button type="button" className="btn btn-small" disabled={!nextCursor} onClick={more}>
            Next
          </button>
        )}
        {partial && nextCursor ? (
          stopped
        ) : (
          <span>Page {cursors.length}. Muster pages by position; it does not count totals.</span>
        )}
      </div>
    </div>
  );
}

/** A column header; a sortable one is a button that cycles A→Z, Z→A and off. */
function ColumnHead({
  field,
  label,
  sorted,
  onSort,
}: {
  field: string;
  label: string;
  sorted?: 'asc' | 'desc' | 'none';
  onSort?: () => void;
}) {
  if (!onSort || !sorted) return <th scope="col">{label}</th>;
  const ariaSort = sorted === 'asc' ? 'ascending' : sorted === 'desc' ? 'descending' : 'none';
  const next = sorted === 'none' ? 'A to Z' : sorted === 'asc' ? 'Z to A' : 'no sort';
  return (
    <th scope="col" aria-sort={ariaSort}>
      <button
        type="button"
        className="th-sort"
        title={`Sort ${next}`}
        onClick={onSort}
        data-sort={field}
      >
        {label}
        <span aria-hidden="true">{sorted === 'asc' ? ' ▲' : sorted === 'desc' ? ' ▼' : ''}</span>
      </button>
    </th>
  );
}

function SearchFailure({
  title,
  error,
  children,
}: {
  title: string;
  error: ApiError;
  children: ReactNode;
}) {
  return (
    <div className="state state-error" role="alert">
      <h2>{title}</h2>
      {children}
      {error.requestId && (
        <p className="caption">
          Request ID <code>{error.requestId}</code>. Quote it when reporting this.
        </p>
      )}
    </div>
  );
}
