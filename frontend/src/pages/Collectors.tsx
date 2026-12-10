/**
 * Collectors (`Collectors` and `CollectorSecret` artboards): the list, registration, enable and
 * disable, changing the sources a collector may submit for, and deletion with a typed
 * confirmation. The client secret exists only in this component's memory, once, right after
 * registration (ADR-0010, INV-S6): it is never stored in the browser and cannot be shown again.
 */
import { useState, type FormEvent } from 'react';
import { useApp, useFailure } from '../App.js';
import type { CollectorCredentials, CollectorRecord, SourceRecord } from '../api.js';
import { isAdministrator } from '../auth/roles.js';
import { href } from '../router.js';
import { Chip, Empty, ErrorBox, FormError, Icon, Loading, Time, useLoad } from '../ui/parts.js';
import { Choices, Field, ID_PATTERN, idProblem, StillNeeded } from './SourceEdit.js';

export function CollectorsPage() {
  const { api, identity } = useApp();
  const fail = useFailure();
  const { state, reload } = useLoad(() =>
    Promise.all([api.listCollectors(), api.listSources()]).catch((e) => Promise.reject(fail(e))),
  );
  const [issued, setIssued] = useState<{
    collector: CollectorRecord;
    credentials: CollectorCredentials;
  }>();
  const admin = isAdministrator(identity);

  if (issued) {
    return (
      <SecretShownOnce
        collector={issued.collector}
        credentials={issued.credentials}
        sources={state.status === 'ok' ? state.value[1] : []}
        onDone={() => {
          setIssued(undefined);
          reload();
        }}
      />
    );
  }

  return (
    <>
      <header className="page-head">
        <h1>Collectors</h1>
        <p className="muted">
          A collector holds client credentials and may submit for the sources you list. Nothing
          else: collectors cannot read the inventory.
        </p>
      </header>
      <div className="page-body split">
        <div>
          {state.status === 'loading' && <Loading what="collectors" />}
          {state.status === 'error' && <ErrorBox error={state.error} onRetry={reload} />}
          {state.status === 'ok' && (
            <CollectorTable
              collectors={state.value[0]}
              sources={state.value[1]}
              admin={admin}
              onChanged={reload}
            />
          )}
        </div>
        {admin && state.status === 'ok' && (
          <RegisterForm sources={state.value[1]} onIssued={setIssued} />
        )}
      </div>
    </>
  );
}

function sourceNames(ids: string[], sources: SourceRecord[]): string {
  return ids.map((id) => sources.find((s) => s.sourceId === id)?.displayName ?? id).join(', ');
}

function CollectorTable({
  collectors,
  sources,
  admin,
  onChanged,
}: {
  collectors: CollectorRecord[];
  sources: SourceRecord[];
  admin: boolean;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState<{ id: string; mode: 'sources' | 'delete' }>();
  if (collectors.length === 0) {
    return (
      <Empty title="No collectors yet">
        <p>
          {admin
            ? 'Register one to give a system credentials to submit observations.'
            : 'An administrator registers collectors.'}
        </p>
      </Empty>
    );
  }
  return (
    <div className="stack">
      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Collector ID</th>
              <th scope="col">Display name</th>
              <th scope="col">May submit for</th>
              <th scope="col">Enabled</th>
              <th scope="col">Created</th>
              <th scope="col">Changed</th>
              {admin && (
                <th scope="col" className="actions">
                  Actions
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {collectors.map((c) => (
              <CollectorRow
                key={c.collectorId}
                collector={c}
                sources={sources}
                admin={admin}
                onEdit={(mode) => setEditing({ id: c.collectorId, mode })}
                onChanged={onChanged}
              />
            ))}
          </tbody>
        </table>
        <div className="card-foot caption">
          <span>
            <strong>Enable and disable take effect on the collector&apos;s next request</strong>,
            apart from one already in progress.
          </span>{' '}
          <span>
            <strong>Delete</strong> revokes the credentials; a token already issued is refused from
            then on, even within its 15-minute life.
          </span>
        </div>
      </div>
      {editing &&
        (() => {
          const c = collectors.find((x) => x.collectorId === editing.id);
          if (!c) return null;
          const close = () => setEditing(undefined);
          return editing.mode === 'sources' ? (
            <ChangeSources
              key={c.collectorId}
              collector={c}
              sources={sources}
              onClose={close}
              onChanged={onChanged}
            />
          ) : (
            <DeleteCollector
              collector={c}
              sources={sources}
              onClose={close}
              onChanged={onChanged}
            />
          );
        })()}
    </div>
  );
}

function CollectorRow({
  collector: c,
  sources,
  admin,
  onEdit,
  onChanged,
}: {
  collector: CollectorRecord;
  sources: SourceRecord[];
  admin: boolean;
  onEdit: (mode: 'sources' | 'delete') => void;
  onChanged: () => void;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function toggle() {
    setBusy(true);
    setError(undefined);
    try {
      await api.updateCollector(c.collectorId, { enabled: !c.enabled });
      onChanged();
    } catch (err) {
      setError(fail(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <tr className={c.enabled ? undefined : 'row-off'}>
      <td className="mono">{c.collectorId}</td>
      <td>{c.displayName}</td>
      <td>{sourceNames(c.sourceIds, sources)}</td>
      <td>
        {c.deleting ? (
          <Chip tone="warn" icon="triangle">
            Being deleted
          </Chip>
        ) : c.enabled ? (
          <Chip tone="ok" icon="check">
            Enabled
          </Chip>
        ) : (
          <Chip tone="off" icon="barred">
            Disabled
          </Chip>
        )}
      </td>
      <td>
        <Time iso={c.createdAt} />
      </td>
      <td>
        <Time iso={c.updatedAt} />
      </td>
      {admin && (
        <td className="actions">
          {c.deleting ? (
            <button
              type="button"
              className="btn btn-small btn-danger"
              onClick={() => onEdit('delete')}
            >
              Finish deleting…
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => onEdit('sources')}
                disabled={busy}
              >
                Change sources
              </button>
              <button
                type="button"
                className="btn btn-small"
                onClick={() => void toggle()}
                disabled={busy}
              >
                {c.enabled ? 'Disable' : 'Enable'}
              </button>
              {!c.enabled && (
                <button
                  type="button"
                  className="btn btn-small btn-danger"
                  onClick={() => onEdit('delete')}
                >
                  Delete…
                </button>
              )}
            </>
          )}
          {error !== undefined && <FormError error={error} />}
        </td>
      )}
    </tr>
  );
}

function ChangeSources({
  collector,
  sources,
  onClose,
  onChanged,
}: {
  collector: CollectorRecord;
  sources: SourceRecord[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const [selected, setSelected] = useState(collector.sourceIds);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function save(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      await api.updateCollector(collector.collectorId, { sourceIds: selected });
      onChanged();
      onClose();
    } catch (err) {
      setError(fail(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card form" aria-labelledby="h-sources" onSubmit={(e) => void save(e)}>
      <h2 id="h-sources">
        Sources <span className="mono">{collector.collectorId}</span> may submit for
      </h2>
      <Choices
        legend="Sources"
        options={sources.map((s) => ({ value: s.sourceId, label: s.displayName }))}
        selected={selected}
        onChange={setSelected}
        disabled={busy}
      />
      <FormError error={error} />
      <div className="form-actions">
        <button type="submit" className="btn btn-primary" disabled={busy || selected.length === 0}>
          Save
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        {selected.length === 0 && <span className="caption">Choose at least one source.</span>}
      </div>
    </form>
  );
}

function DeleteCollector({
  collector,
  sources,
  onClose,
  onChanged,
}: {
  collector: CollectorRecord;
  sources: SourceRecord[];
  onClose: () => void;
  onChanged: () => void;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const [typed, setTyped] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  async function remove(e: FormEvent) {
    e.preventDefault();
    if (typed !== collector.collectorId) return;
    setBusy(true);
    setError(undefined);
    try {
      await api.deleteCollector(collector.collectorId);
      onChanged();
      onClose();
    } catch (err) {
      setError(fail(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="card form danger" aria-labelledby="h-del" onSubmit={(e) => void remove(e)}>
      <h2 id="h-del">
        Delete collector <span className="mono">{collector.collectorId}</span>
      </h2>
      <ul className="consequences">
        <li>
          Its client credentials are revoked immediately and cannot be restored. Its next request is
          refused, apart from one already in progress, even with a token still within its 15-minute
          life.
        </li>
        <li>
          {sourceNames(collector.sourceIds, sources)} will need another collector to keep reporting.
        </li>
        <li>
          Observations it already submitted are untouched: evidence is never deleted with a
          credential.
        </li>
      </ul>
      <Field label="Type the collector ID to confirm">
        <input
          className="mono"
          value={typed}
          onChange={(e) => setTyped(e.target.value)}
          autoComplete="off"
        />
      </Field>
      <FormError error={error} />
      <div className="form-actions">
        <button
          type="submit"
          className="btn btn-danger-solid"
          disabled={busy || typed !== collector.collectorId}
        >
          {busy ? 'Deleting…' : 'Delete collector'}
        </button>
        <button type="button" className="btn" onClick={onClose}>
          Cancel
        </button>
        <span className="caption">The button stays disabled until the ID matches exactly.</span>
      </div>
    </form>
  );
}

function RegisterForm({
  sources,
  onIssued,
}: {
  sources: SourceRecord[];
  onIssued: (v: { collector: CollectorRecord; credentials: CollectorCredentials }) => void;
}) {
  const { api } = useApp();
  const fail = useFailure();
  const [collectorId, setCollectorId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [sourceIds, setSourceIds] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const idOk = ID_PATTERN.test(collectorId) && collectorId.length <= 64;
  const ready = idOk && displayName.trim() !== '' && sourceIds.length > 0;

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!ready) return;
    setBusy(true);
    setError(undefined);
    try {
      const result = await api.createCollector({
        collectorId,
        displayName: displayName.trim(),
        sourceIds,
      });
      onIssued(result);
    } catch (err) {
      setError(fail(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card form" aria-labelledby="h-reg" onSubmit={(e) => void submit(e)}>
      <h2 id="h-reg">Register a collector</h2>
      {sources.length === 0 ? (
        <p className="caption">
          Add a <a href={href({ screen: 'source-new' })}>source</a> first: a collector must be
          allowed to submit for at least one.
        </p>
      ) : (
        <>
          <Field
            label="Collector ID"
            hint="Lowercase letters, digits and hyphens. Permanent: it appears in every audit entry."
          >
            <input
              className="mono"
              value={collectorId}
              onChange={(e) => setCollectorId(e.target.value)}
              maxLength={64}
              required
              aria-invalid={collectorId !== '' && !idOk}
              aria-describedby="collector-id-problem"
              disabled={busy}
            />
            {idProblem(collectorId) && (
              <span id="collector-id-problem" className="field-error">
                {idProblem(collectorId)}
              </span>
            )}
          </Field>
          <Field label="Display name">
            <input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              maxLength={120}
              required
              disabled={busy}
            />
          </Field>
          <Choices
            legend="Sources it may submit for"
            options={sources.map((s) => ({ value: s.sourceId, label: s.displayName }))}
            selected={sourceIds}
            onChange={setSourceIds}
            disabled={busy}
          />
          <div className="notice">
            <Icon name="triangle" />
            <span>
              The client secret is shown <strong>once</strong>, on the next screen. Have somewhere
              to put it before you continue.
            </span>
          </div>
          <FormError error={error} />
          <button type="submit" className="btn btn-primary btn-wide" disabled={busy || !ready}>
            {busy ? 'Registering…' : 'Register collector'}
          </button>
          {!busy && (
            <StillNeeded
              items={[
                ...(!idOk ? ['enter a valid collector ID'] : []),
                ...(displayName.trim() === '' ? ['enter a display name'] : []),
                ...(sourceIds.length === 0 ? ['tick at least one source'] : []),
              ]}
            />
          )}
        </>
      )}
    </form>
  );
}

function SecretShownOnce({
  collector,
  credentials,
  sources,
  onDone,
}: {
  collector: CollectorRecord;
  credentials: CollectorCredentials;
  sources: SourceRecord[];
  onDone: () => void;
}) {
  const { config } = useApp();
  const [stored, setStored] = useState(false);
  const ingestUrl = `${config.apiUrl}/v1/observations`;
  const env = [
    `MUSTER_CLIENT_ID=${credentials.clientId}`,
    `MUSTER_CLIENT_SECRET=${credentials.clientSecret}`,
    ...(config.collectorTokenUrl ? [`MUSTER_TOKEN_URL=${config.collectorTokenUrl}`] : []),
    `MUSTER_API_URL=${ingestUrl}`,
    ...(config.ingestScope ? [`MUSTER_SCOPE=${config.ingestScope}`] : []),
  ].join('\n');
  return (
    <>
      <header className="page-head">
        <nav aria-label="Breadcrumb" className="crumbs">
          <a href={href({ screen: 'collectors' })} onClick={onDone}>
            Collectors
          </a>{' '}
          /
        </nav>
        <h1>
          Collector <span className="mono">{collector.collectorId}</span> is registered
        </h1>
        <p className="muted">
          It may submit for {sourceNames(collector.sourceIds, sources)}, from its first request with
          a token. Disabling or deleting it takes effect on its next request.
        </p>
      </header>
      <div className="page-body">
        <section className="card form secret" aria-labelledby="h-secret">
          <h2 id="h-secret">Copy the client secret now: this is the only time it will be shown</h2>
          <p className="caption">
            Muster does not keep a copy it can show again. If the secret is lost, delete this
            collector and register a new one.
          </p>
          <Copyable label="Client ID" value={credentials.clientId} />
          <Copyable label="Client secret (shown once)" value={credentials.clientSecret} />
          {config.collectorTokenUrl && (
            <Copyable label="Token URL" value={config.collectorTokenUrl} />
          )}
          <Copyable label="API URL" value={ingestUrl} />
          {config.ingestScope && <Copyable label="Scope" value={config.ingestScope} />}
          <Copyable label="All of it, as environment variables" value={env} multiline />
          <p className="caption">Nothing here is written to your browser&apos;s storage.</p>
          <label className="check">
            <input type="checkbox" checked={stored} onChange={(e) => setStored(e.target.checked)} />
            I have stored the secret somewhere safe
          </label>
          <div className="form-actions">
            <button type="button" className="btn btn-primary" disabled={!stored} onClick={onDone}>
              Done: back to collectors
            </button>
          </div>
        </section>
      </div>
    </>
  );
}

function Copyable({
  label,
  value,
  multiline,
}: {
  label: string;
  value: string;
  multiline?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="copyable">
      <span className="field-label">{label}</span>
      <div className="copy-row">
        {multiline ? <pre className="code">{value}</pre> : <code className="code">{value}</code>}
        <button
          type="button"
          className="btn btn-small"
          aria-label={`Copy ${label}`}
          onClick={() => {
            void navigator.clipboard?.writeText(value).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
    </div>
  );
}
