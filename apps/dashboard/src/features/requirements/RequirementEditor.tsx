import { useMutation, useQueryClient } from '@tanstack/react-query';
import { type FormEvent, useState } from 'react';
import { api, unwrap } from '../../api/client';
import type { RequirementDocument } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { Field, otherErrors } from '../../components/Field';
import { Markdown } from '../../components/Markdown';

/** A new requirements revision: Markdown with a live preview. Saving makes a draft; submitting is separate. */
export function RequirementEditor({ projectId, initial, onDone }: { projectId: string; initial?: RequirementDocument; onDone: (doc?: RequirementDocument) => void }) {
  const [title, setTitle] = useState(initial?.title ?? '');
  const [bodyMd, setBodyMd] = useState(initial?.bodyMd ?? '');
  const qc = useQueryClient();
  const save = useMutation({
    mutationFn: () => unwrap(api.POST('/api/v1/projects/{id}/requirements', { params: { path: { id: projectId } }, body: { title, bodyMd } })),
    onSuccess: async (doc) => {
      await qc.invalidateQueries({ queryKey: ['requirements', projectId] });
      onDone(doc);
    },
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!save.isPending) save.mutate();
  };
  return (
    <form className="card form" aria-label="Requirements revision" onSubmit={submit}>
      <Field label="Title" path="title" error={save.error}>
        {(p) => <input {...p} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={300} />}
      </Field>
      <div className="grid-2">
        <Field
          label="Requirements (Markdown)"
          path="bodyMd"
          error={save.error}
          hint="Tag each requirement with an id such as REQ-1, REQ-2: the plan traces every story back to them."
        >
          {(p) => <textarea {...p} value={bodyMd} onChange={(e) => setBodyMd(e.target.value)} required />}
        </Field>
        <section aria-label="Preview" className="card preview">
          <Markdown source={bodyMd || '*Nothing to preview yet.*'} />
        </section>
      </div>
      <ErrorAlert error={otherErrors(save.error, ['title', 'bodyMd'])} />
      <div className="row">
        <button type="submit" disabled={save.isPending}>
          Save draft
        </button>
        <button type="button" className="secondary" onClick={() => onDone()}>
          Cancel
        </button>
      </div>
    </form>
  );
}
