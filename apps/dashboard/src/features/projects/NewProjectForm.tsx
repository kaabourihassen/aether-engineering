import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { useNavigate } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { Field, otherErrors } from '../../components/Field';

export function NewProjectForm({ onCancel }: { onCancel: () => void }) {
  const [key, setKey] = useState('');
  const [name, setName] = useState('');
  const qc = useQueryClient();
  const navigate = useNavigate();
  const create = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/projects', { body: { key, name } })),
    onSuccess: async (p) => {
      await qc.invalidateQueries({ queryKey: ['projects'] });
      void navigate(`/projects/${p.id}`);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!create.isPending) create.mutate();
  };
  return (
    <form className="card form" aria-label="New project" onSubmit={submit}>
      <Field label="Key" path="key" error={create.error} hint="2–10 capitals or digits, starting with a letter; prefixes task keys (SHOP-12).">
        {(p) => <input {...p} value={key} onChange={(e) => setKey(e.target.value)} required maxLength={10} />}
      </Field>
      <Field label="Name" path="name" error={create.error}>
        {(p) => <input {...p} value={name} onChange={(e) => setName(e.target.value)} required maxLength={200} />}
      </Field>
      <ErrorAlert error={otherErrors(create.error, ['key', 'name'])} />
      <div className="row">
        <button type="submit" disabled={create.isPending}>
          Create project
        </button>
        <button type="button" className="secondary" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
