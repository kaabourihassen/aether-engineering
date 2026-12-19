import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { Link } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { formatDateTime } from '../../components/format';
import { NewProjectForm } from './NewProjectForm';

export function ProjectsPage() {
  const [creating, setCreating] = useState(false);
  const projects = useQuery({ queryKey: ['projects'], queryFn: () => unwrap(api.GET('/api/v1/projects')) });
  return (
    <>
      <div className="row page-head">
        <h1>Projects</h1>
        {!creating ? (
          <button type="button" onClick={() => setCreating(true)}>
            New project
          </button>
        ) : null}
      </div>
      {creating ? <NewProjectForm onCancel={() => setCreating(false)} /> : null}
      <ErrorAlert error={projects.error} />
      {projects.data?.items.length === 0 ? <p className="muted">No projects yet.</p> : null}
      {projects.data?.items.length ? (
        <table>
          <thead>
            <tr>
              <th>Project</th>
              <th>Status</th>
              <th>Created</th>
            </tr>
          </thead>
          <tbody>
            {projects.data.items.map((p) => (
              <tr key={p.id}>
                <td>
                  <Link to={`/projects/${p.id}`}>
                    <strong>{p.key}</strong> · {p.name}
                  </Link>
                </td>
                <td>{p.status}</td>
                <td>{formatDateTime(p.createdAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </>
  );
}
