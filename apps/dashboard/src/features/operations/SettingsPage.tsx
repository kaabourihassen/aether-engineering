import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { Field } from '../../components/Field';
import { TwoFactor } from './TwoFactor';

const SECRET_LABELS = {
  githubAppPrivateKey: 'GitHub App private key',
  githubWebhookSecret: 'GitHub webhook secret',
  evidenceSigningKey: 'Evidence signing key',
  tokenSigningKey: 'Token signing key',
} as const;

const money = (n: number) => `$${n.toLocaleString('en-US', { maximumFractionDigits: 4 })}`;
const EMPTY = { provider: '', model: '', input: '', output: '', cached: '', from: '' };

/** Doc 09 PUT /settings/model-prices (owner): a price effective from today, or from the date given. */
function PriceForm() {
  const qc = useQueryClient();
  const [form, setForm] = useState(EMPTY);
  const set = (k: keyof typeof EMPTY) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value }));
  const save = useMutation({
    mutationFn: () =>
      unwrap(
        api.PUT('/api/v1/settings/model-prices', {
          body: {
            provider: form.provider.trim(),
            model: form.model.trim(),
            inputPerMtok: Number(form.input),
            outputPerMtok: Number(form.output),
            ...(form.cached ? { cachedInputPerMtok: Number(form.cached) } : {}),
            ...(form.from ? { effectiveFrom: form.from } : {}),
          },
        }),
      ),
    onSuccess: () => {
      setForm(EMPTY);
      return qc.invalidateQueries({ queryKey: ['model-prices'] });
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    save.mutate();
  };
  const number = { type: 'number', min: 0, step: 'any', inputMode: 'decimal' } as const;
  return (
    <form aria-label="Add a model price" onSubmit={submit}>
      <Field label="Provider" path="/provider" error={save.error}>
        {(p) => <input {...p} required value={form.provider} onChange={set('provider')} />}
      </Field>
      <Field label="Model" path="/model" error={save.error}>
        {(p) => <input {...p} required value={form.model} onChange={set('model')} />}
      </Field>
      <Field label="Input $/MTok" path="/inputPerMtok" error={save.error}>
        {(p) => <input {...p} {...number} required value={form.input} onChange={set('input')} />}
      </Field>
      <Field label="Output $/MTok" path="/outputPerMtok" error={save.error}>
        {(p) => <input {...p} {...number} required value={form.output} onChange={set('output')} />}
      </Field>
      <Field label="Cached input $/MTok" path="/cachedInputPerMtok" error={save.error} hint="Optional">
        {(p) => <input {...p} {...number} value={form.cached} onChange={set('cached')} />}
      </Field>
      <Field label="Effective from" path="/effectiveFrom" error={save.error} hint="Optional; today when empty">
        {(p) => <input {...p} type="date" value={form.from} onChange={set('from')} />}
      </Field>
      <ErrorAlert error={save.error} />
      <button type="submit" disabled={save.isPending}>
        Save price
      </button>
    </form>
  );
}

/** Doc 09 /settings: the deployment's configuration (changed by redeploying), secret presence, and model prices. */
export function SettingsPage() {
  const settings = useQuery({ queryKey: ['settings'], queryFn: () => unwrap(api.GET('/api/v1/settings')) });
  const prices = useQuery({ queryKey: ['model-prices'], queryFn: () => unwrap(api.GET('/api/v1/settings/model-prices')) });
  const s = settings.data;
  return (
    <>
      <h1>Settings</h1>
      <TwoFactor />
      <ErrorAlert error={settings.error ?? prices.error} />
      {s ? (
        <>
          <p className="muted">Aliases, limits and scanners are deployment configuration: change them in the environment and redeploy.</p>
          <h2 id="aliases">Model aliases</h2>
          <table aria-labelledby="aliases">
            <thead>
              <tr>
                <th>Alias</th>
                <th>Provider</th>
                <th>Model</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(s.modelAliases).map(([alias, m]) => (
                <tr key={alias}>
                  <td>
                    <code>{alias}</code>
                  </td>
                  <td>{m.provider}</td>
                  <td>
                    <code>{m.model}</code>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <h2>Run limits</h2>
          <dl className="facts">
            <dt>Lease</dt>
            <dd>{s.runLimits.leaseSeconds} s</dd>
            <dt>Heartbeat interval</dt>
            <dd>{s.runLimits.heartbeatIntervalSeconds} s</dd>
            <dt>Attempts per run</dt>
            <dd>{s.runLimits.maxAttempts}</dd>
            <dt>Infrastructure failures per run</dt>
            <dd>{s.runLimits.maxInfraFailures}</dd>
            <dt>Planning attempts</dt>
            <dd>{s.runLimits.planMaxAttempts}</dd>
            <dt>Security scanners</dt>
            <dd>{s.securityScanners.join(', ')}</dd>
            <dt>Embedding model</dt>
            <dd>
              <code>{s.embeddingModel}</code>
            </dd>
            <dt>GitHub App</dt>
            <dd>{s.github.configured ? <code>{s.github.appSlug}</code> : 'Not configured'}</dd>
          </dl>
          <h2 id="secrets">Secrets</h2>
          <table aria-labelledby="secrets">
            <thead>
              <tr>
                <th>Secret</th>
                <th>State</th>
              </tr>
            </thead>
            <tbody>
              {(Object.keys(SECRET_LABELS) as (keyof typeof SECRET_LABELS)[]).map((k) => (
                <tr key={k}>
                  <td>{SECRET_LABELS[k]}</td>
                  <td>{s.secrets[k] ? 'Set' : 'Not set'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      ) : null}
      <h2 id="prices">Model prices</h2>
      {prices.data?.items.length ? (
        <table aria-labelledby="prices">
          <thead>
            <tr>
              <th>Provider</th>
              <th>Model</th>
              <th>Effective from</th>
              <th>Input $/MTok</th>
              <th>Output $/MTok</th>
              <th>Cached input $/MTok</th>
            </tr>
          </thead>
          <tbody>
            {prices.data.items.map((p) => (
              <tr key={`${p.provider}/${p.model}/${p.effectiveFrom}`}>
                <td>{p.provider}</td>
                <td>
                  <code>{p.model}</code>
                </td>
                <td>{p.effectiveFrom}</td>
                <td>{money(p.inputPerMtok)}</td>
                <td>{money(p.outputPerMtok)}</td>
                <td>{p.cachedInputPerMtokSet ? money(p.cachedInputPerMtok) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : prices.isSuccess ? (
        <p className="muted">No model prices yet: run costs are estimated as zero until one is set.</p>
      ) : null}
      <h3>Add a price</h3>
      <PriceForm />
    </>
  );
}
