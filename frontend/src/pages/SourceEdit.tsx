/**
 * One source: its configuration, read-only for operators and auditors, editable by an
 * administrator (`SourceDetail` artboard). Asset types and fields are offered from the active
 * schema (R1); the API re-checks every name against it and refuses unknown ones.
 */
import { useState, type FormEvent } from 'react';
import { useApp, useFailure } from '../App.js';
import type { SourceInput, SourceRecord } from '../api.js';
import { isAdministrator } from '../auth/roles.js';
import { href, navigate } from '../router.js';
import { summarize, type SchemaSummary } from '../schemaDoc.js';
import { Chip, ErrorBox, FormError, Loading, Time, useLoad } from '../ui/parts.js';

/** Same rule as the API (backend/src/admin/service.ts): lowercase kebab-case, at most 64. */
export const ID_PATTERN = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

/** What is wrong with an id, in plain words, or undefined when it is fine or still empty. */
export function idProblem(id: string): string | undefined {
  if (id === '') return undefined;
  if (id.length > 64) return 'The ID is longer than 64 characters.';
  if (/[A-Z]/.test(id)) return 'Use lowercase letters only.';
  if (/\s/.test(id)) return 'Use hyphens instead of spaces.';
  if (!/^[a-z]/.test(id)) return 'Start the ID with a letter.';
  if (/[^a-z0-9-]/.test(id)) return 'Use only lowercase letters, digits and hyphens.';
  if (!ID_PATTERN.test(id)) return 'Hyphens must sit between letters or digits, one at a time.';
  return undefined;
}

/** Says why a submit button is disabled, so a grey button never needs guessing. */
export function StillNeeded({ items }: { items: string[] }) {
  if (items.length === 0) return null;
  return (
    <div className="caption still-needed" role="status">
      To continue: {items.join('; ')}.
    </div>
  );
}

export function SourceEditPage({ sourceId }: { sourceId?: string }) {
  const { api } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(
    () =>
      Promise.all([
        sourceId ? api.getSource(sourceId) : Promise.resolve(undefined),
        api.getSchema(),
      ]).catch((e) => Promise.reject(fail(e))),
    [sourceId],
  );

  return (
    <>
      <header className="page-head">
        <nav aria-label="Breadcrumb" className="crumbs">
          <a href={href({ screen: 'sources' })}>Sources</a> /
        </nav>
        <h1>
          {sourceId
            ? state.status === 'ok'
              ? state.value[0]!.displayName
              : sourceId
            : 'Add a source'}
        </h1>
        {sourceId && <span className="mono muted">{sourceId}</span>}
      </header>
      <div className="page-body">
        {state.status === 'loading' && <Loading what="the source" />}
        {state.status === 'error' && <ErrorBox error={state.error} onRetry={reload} />}
        {state.status === 'ok' && (
          <SourceForm
            source={state.value[0]}
            schema={state.value[1] ? summarize(state.value[1].document) : undefined}
          />
        )}
      </div>
    </>
  );
}

function SourceForm({ source, schema }: { source?: SourceRecord; schema?: SchemaSummary }) {
  const { api, identity } = useApp();
  const fail = useFailure();
  const editable = isAdministrator(identity);
  const [id, setId] = useState(source?.sourceId ?? '');
  const [form, setForm] = useState<SourceInput>(() => ({
    displayName: source?.displayName ?? '',
    description: source?.description ?? '',
    owner: source?.owner ?? '',
    expectedAssetCoverage: source?.expectedAssetCoverage ?? '',
    ...(source?.expectedUpdateFrequencyHours !== undefined
      ? { expectedUpdateFrequencyHours: source.expectedUpdateFrequencyHours }
      : {}),
    enabled: source?.enabled ?? true,
    defaultPriority: source?.defaultPriority ?? 100,
    defaultObservationMode: source?.defaultObservationMode ?? 'snapshot',
    allowedAssetTypes: source?.allowedAssetTypes ?? [],
    allowedFields: source?.allowedFields ?? [],
    authoritativeFields: source?.authoritativeFields ?? [],
  }));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);

  const set = <K extends keyof SourceInput>(key: K, value: SourceInput[K]) => {
    setSaved(false);
    setForm((f) => ({ ...f, [key]: value }));
  };
  const idOk = ID_PATTERN.test(id) && id.length <= 64;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!idOk || !form.displayName.trim()) return;
    setSaving(true);
    setError(undefined);
    try {
      // Empty optional text is omitted rather than stored as an empty string.
      const body: SourceInput = { ...form, displayName: form.displayName.trim() };
      for (const k of ['description', 'owner', 'expectedAssetCoverage'] as const) {
        if (!body[k]?.trim()) delete body[k];
      }
      // PUT creates or replaces. From "Add a source", refuse an id that already exists rather
      // than silently replacing its configuration. (Two administrators adding the same id at
      // the same moment can still race; the API has no create-only call yet.)
      if (!source && (await api.sourceExists(id))) {
        setError(
          new Error(
            `A source with the ID ${id} already exists. Open it from the list to change it.`,
          ),
        );
        return;
      }
      await api.putSource(id, body);
      setSaved(true);
      if (!source) navigate({ screen: 'source', sourceId: id });
    } catch (err) {
      setError(fail(err));
    } finally {
      setSaving(false);
    }
  }

  const disabled = !editable || saving;
  return (
    <form className="card form" onSubmit={(e) => void submit(e)} aria-describedby="source-help">
      {source && (
        <div className="form-meta caption">
          {source.enabled ? (
            <Chip tone="ok" icon="check">
              Enabled
            </Chip>
          ) : (
            <Chip tone="off" icon="barred">
              Disabled
            </Chip>
          )}{' '}
          Created <Time iso={source.createdAt} />, last changed <Time iso={source.updatedAt} />.
        </div>
      )}
      {!editable && (
        <p id="source-help" className="caption">
          Read-only: only an administrator can change a source.
        </p>
      )}
      {!source && (
        <Field
          label="Source ID"
          hint="Lowercase letters, digits and hyphens. Permanent: every observation carries it."
        >
          <input
            className="mono"
            value={id}
            onChange={(e) => setId(e.target.value)}
            required
            maxLength={64}
            aria-invalid={id !== '' && !idOk}
            aria-describedby="source-id-problem"
            disabled={disabled}
          />
          {idProblem(id) && (
            <span id="source-id-problem" className="field-error">
              {idProblem(id)}
            </span>
          )}
        </Field>
      )}
      <Field label="Display name">
        <input
          value={form.displayName}
          onChange={(e) => set('displayName', e.target.value)}
          required
          maxLength={120}
          disabled={disabled}
        />
      </Field>
      <Field label="Description">
        <textarea
          value={form.description}
          onChange={(e) => set('description', e.target.value)}
          maxLength={2000}
          rows={2}
          disabled={disabled}
        />
      </Field>
      <Field label="Owner" hint="A team or role, not a person's private address.">
        <input
          value={form.owner}
          onChange={(e) => set('owner', e.target.value)}
          maxLength={200}
          disabled={disabled}
        />
      </Field>
      <Field label="Expected coverage" hint="What this source should see, in plain words.">
        <input
          value={form.expectedAssetCoverage}
          onChange={(e) => set('expectedAssetCoverage', e.target.value)}
          maxLength={2000}
          disabled={disabled}
        />
      </Field>
      <div className="form-row">
        <Field label="Expected update frequency (hours)">
          <input
            type="number"
            min={0}
            step="any"
            value={form.expectedUpdateFrequencyHours ?? ''}
            onChange={(e) => {
              const v = e.target.value;
              setSaved(false);
              setForm((f) => {
                const next = { ...f };
                if (v === '') delete next.expectedUpdateFrequencyHours;
                else next.expectedUpdateFrequencyHours = Number(v);
                return next;
              });
            }}
            disabled={disabled}
          />
        </Field>
        <Field label="Default priority" hint="0 to 1000. Higher wins when sources disagree.">
          <input
            type="number"
            min={0}
            max={1000}
            step={1}
            value={form.defaultPriority}
            onChange={(e) => set('defaultPriority', Number(e.target.value))}
            required
            disabled={disabled}
          />
        </Field>
        <Field label="Default mode">
          <select
            value={form.defaultObservationMode}
            onChange={(e) => set('defaultObservationMode', e.target.value as 'snapshot' | 'patch')}
            disabled={disabled}
          >
            <option value="snapshot">
              snapshot: fields it stops sending count as no longer reported
            </option>
            <option value="patch">patch: only the fields it sends change</option>
          </select>
        </Field>
      </div>
      <label className="check">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => set('enabled', e.target.checked)}
          disabled={disabled}
        />
        Enabled. A disabled source&apos;s submissions are refused; its existing observations stay as
        evidence.
      </label>
      {schema ? (
        <>
          <Choices
            legend="Allowed asset types"
            hint="None ticked means any asset type."
            options={schema.assetTypes.map((t) => ({ value: t.name, label: t.label }))}
            selected={form.allowedAssetTypes ?? []}
            onChange={(v) => set('allowedAssetTypes', v)}
            disabled={disabled}
          />
          <Choices
            legend="Allowed fields"
            hint="None ticked means any field that applies to the asset type."
            options={schema.fields.map((f) => ({ value: f.name, label: f.label }))}
            selected={form.allowedFields ?? []}
            onChange={(v) => set('allowedFields', v)}
            disabled={disabled}
          />
          <Choices
            legend="Authoritative for"
            hint="Fields this source is authoritative for. How that counts depends on each field's merge strategy: with authoritative_only, only authoritative sources may supply the field."
            options={schema.fields.map((f) => ({ value: f.name, label: f.label }))}
            selected={form.authoritativeFields}
            onChange={(v) => set('authoritativeFields', v)}
            disabled={disabled}
          />
        </>
      ) : (
        <p className="caption">
          No schema is active yet, so asset types and fields cannot be chosen. Activate a schema
          first to restrict this source.
        </p>
      )}
      <FormError error={error} />
      {editable && (
        <div className="form-actions">
          <button
            type="submit"
            className="btn btn-primary"
            disabled={saving || !idOk || !form.displayName.trim()}
          >
            {saving ? 'Saving…' : source ? 'Save changes' : 'Add source'}
          </button>
          <a className="btn" href={href({ screen: 'sources' })}>
            Cancel
          </a>
          {saved && (
            <span role="status" className="caption">
              Saved. Asset records are recomputed with this change as each asset next reports, and
              within about an hour for the rest.
            </span>
          )}
          {!saving && (
            <StillNeeded
              items={[
                ...(!source && !idOk ? ['enter a valid source ID'] : []),
                ...(!form.displayName.trim() ? ['enter a display name'] : []),
              ]}
            />
          )}
        </div>
      )}
    </form>
  );
}

export function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="field">
      <span className="field-label">{label}</span>
      {children}
      {hint && <span className="field-hint">{hint}</span>}
    </label>
  );
}

export function Choices({
  legend,
  hint,
  options,
  selected,
  onChange,
  disabled,
}: {
  legend: string;
  hint?: string;
  options: { value: string; label: string }[];
  selected: string[];
  onChange: (value: string[]) => void;
  disabled?: boolean;
}) {
  const chosen = new Set(selected);
  // Keep names the schema no longer defines visible, so saving does not silently drop them.
  const unknown = selected.filter((s) => !options.some((o) => o.value === s));
  return (
    <fieldset className="choices">
      <legend>{legend}</legend>
      {hint && <p className="field-hint">{hint}</p>}
      <div className="choice-grid">
        {[...options, ...unknown.map((u) => ({ value: u, label: `${u} (not in the schema)` }))].map(
          (o) => (
            <label key={o.value} className="check">
              <input
                type="checkbox"
                checked={chosen.has(o.value)}
                disabled={disabled}
                onChange={(e) =>
                  onChange(
                    e.target.checked
                      ? [...selected, o.value]
                      : selected.filter((s) => s !== o.value),
                  )
                }
              />
              {o.label} <span className="mono muted">{o.value}</span>
            </label>
          ),
        )}
      </div>
    </fieldset>
  );
}
