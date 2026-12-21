import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { RequirementDocument } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { Markdown } from '../../components/Markdown';
import { StatusBadge } from '../../components/StatusBadge';
import { RequirementEditor } from './RequirementEditor';

export function RequirementsTab({ projectId }: { projectId: string }) {
  const qc = useQueryClient();
  const key = ['requirements', projectId];
  const docs = useQuery({
    queryKey: key,
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/requirements', { params: { path: { id: projectId } } })),
    refetchInterval: 5000,
  });
  const [editing, setEditing] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const submit = useMutation({
    mutationFn: (rev: number) => unwrap(api.POST('/api/v1/projects/{id}/requirements/{rev}/submit', { params: { path: { id: projectId, rev } } })),
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
  });

  const items = [...(docs.data?.items ?? [])].sort((a, b) => b.revision - a.revision);
  const shown = items.find((d) => d.revision === selected) ?? items[0];
  return (
    <>
      <div className="row page-head">
        <h2>Requirements</h2>
        {!editing ? (
          <button type="button" onClick={() => setEditing(true)}>
            New revision
          </button>
        ) : null}
      </div>
      {editing ? (
        <RequirementEditor
          projectId={projectId}
          initial={items[0]}
          onDone={(doc) => {
            setEditing(false);
            if (doc) setSelected(doc.revision);
          }}
        />
      ) : null}
      <ErrorAlert error={docs.error ?? submit.error} />
      {submit.data ? (
        <p className="notice" role="status">
          Revision {submit.data.revision} submitted — the project manager is planning it. <Link to={`/runs/${submit.data.runId}`}>Follow the run</Link>
        </p>
      ) : null}
      {items.length === 0 && docs.isSuccess ? <p className="muted">No requirements yet. Write the first revision.</p> : null}
      {items.length ? (
        <table>
          <thead>
            <tr>
              <th>Rev</th>
              <th>Title</th>
              <th>Status</th>
              <th>Created</th>
              <th>
                <span className="visually-hidden">Actions</span>
              </th>
            </tr>
          </thead>
          <tbody>
            {items.map((d) => (
              <tr key={d.id}>
                <td>{d.revision}</td>
                <td>
                  <button type="button" className="link" onClick={() => setSelected(d.revision)}>
                    {d.title}
                  </button>
                </td>
                <td>
                  <StatusBadge status={d.status} />
                </td>
                <td>{formatDateTime(d.createdAt)}</td>
                <td>{d.status === 'draft' ? <SubmitButton doc={d} pending={submit.isPending} onSubmit={() => submit.mutate(d.revision)} /> : null}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {shown && !editing ? (
        <article className="card" aria-label={`Revision ${shown.revision}`}>
          <Markdown source={shown.bodyMd} />
        </article>
      ) : null}
    </>
  );
}

function SubmitButton({ doc, pending, onSubmit }: { doc: RequirementDocument; pending: boolean; onSubmit: () => void }) {
  return (
    <button type="button" disabled={pending} onClick={onSubmit}>
      Submit revision {doc.revision}
    </button>
  );
}
