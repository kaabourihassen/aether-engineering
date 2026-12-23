import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { NavLink, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import type { Project } from '../../api/types';
import { ConfirmButton } from '../../components/ConfirmButton';
import { ErrorAlert } from '../../components/ErrorAlert';
import { StatusBadge } from '../../components/StatusBadge';
import { CommunicationTab } from '../communication/CommunicationTab';
import { PlansTab } from '../plans/PlansTab';
import { PullRequestsTab } from '../pull-requests/PullRequestsTab';
import { RunsTab } from '../runs/RunsTab';
import { BoardTab } from '../tasks/BoardTab';
import { RepositoriesTab } from '../repositories/RepositoriesTab';
import { RequirementsTab } from '../requirements/RequirementsTab';
import { SecurityTab } from '../security/SecurityTab';

const TABS = [
  { key: 'requirements', label: 'Requirements' },
  { key: 'plans', label: 'Plans' },
  { key: 'board', label: 'Board' },
  { key: 'runs', label: 'Runs' },
  { key: 'pull-requests', label: 'Pull requests' },
  { key: 'security', label: 'Security' },
  { key: 'communication', label: 'Communication' },
  { key: 'repositories', label: 'Repositories' },
] as const;
type Tab = (typeof TABS)[number]['key'];

export function ProjectPage() {
  const { projectId = '', tab = 'requirements' } = useParams();
  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => unwrap(api.GET('/api/v1/projects/{id}', { params: { path: { id: projectId } } })) });
  const current = TABS.find((t) => t.key === tab)?.key;
  return (
    <>
      <ErrorAlert error={project.error} />
      {project.data ? <ProjectHead project={project.data} /> : null}
      <div role="tablist" aria-label="Project sections" className="tabs">
        {TABS.map((t) => (
          <NavLink key={t.key} to={`/projects/${projectId}/${t.key}`} role="tab" aria-selected={t.key === current} className={t.key === current ? 'active' : undefined}>
            {t.label}
          </NavLink>
        ))}
      </div>
      <section role="tabpanel" aria-label={TABS.find((t) => t.key === current)?.label ?? 'Not found'}>
        {current ? <ProjectTab tab={current} projectId={projectId} /> : <p>Unknown section.</p>}
      </section>
    </>
  );
}

/** Name, status and the M6 AC 3 controls: a pause stops every agent run of the project within one heartbeat. */
function ProjectHead({ project }: { project: Project }) {
  const qc = useQueryClient();
  const onSuccess = (p: Project) => {
    qc.setQueryData(['project', project.id], p);
    void qc.invalidateQueries({ queryKey: ['runs'] });
  };
  const pause = useMutation({ mutationFn: () => unwrap(api.POST('/api/v1/projects/{id}/pause', { params: { path: { id: project.id } } })), onSuccess });
  const resume = useMutation({ mutationFn: () => unwrap(api.POST('/api/v1/projects/{id}/resume', { params: { path: { id: project.id } } })), onSuccess });
  return (
    <>
      <div className="row page-head">
        <h1>
          <span className="muted">{project.key}</span> {project.name}
        </h1>
        <StatusBadge status={project.status} />
        {project.status === 'active' ? (
          <ConfirmButton label="Pause project" confirmLabel="Confirm pause" keepLabel="Keep running" pending={pause.isPending} onConfirm={() => pause.mutate()} />
        ) : null}
        {project.status === 'paused' ? (
          <button type="button" disabled={resume.isPending} onClick={() => resume.mutate()}>
            Resume project
          </button>
        ) : null}
      </div>
      {project.status === 'paused' ? <p className="muted">Paused: no agent of this project runs until it is resumed.</p> : null}
      <ErrorAlert error={pause.error ?? resume.error} />
    </>
  );
}

function ProjectTab({ tab, projectId }: { tab: Tab; projectId: string }) {
  switch (tab) {
    case 'requirements':
      return <RequirementsTab projectId={projectId} />;
    case 'plans':
      return <PlansTab projectId={projectId} />;
    case 'board':
      return <BoardTab projectId={projectId} />;
    case 'runs':
      return <RunsTab projectId={projectId} />;
    case 'pull-requests':
      return <PullRequestsTab projectId={projectId} />;
    case 'security':
      return <SecurityTab projectId={projectId} />;
    case 'communication':
      return <CommunicationTab projectId={projectId} />;
    case 'repositories':
      return <RepositoriesTab projectId={projectId} />;
  }
}
