import { useQuery } from '@tanstack/react-query';
import { NavLink, useParams } from 'react-router';
import { api, unwrap } from '../../api/client';
import { ErrorAlert } from '../../components/ErrorAlert';
import { CommunicationTab } from '../communication/CommunicationTab';
import { PlansTab } from '../plans/PlansTab';
import { PullRequestsTab } from '../pull-requests/PullRequestsTab';
import { RunsTab } from '../runs/RunsTab';
import { BoardTab } from '../tasks/BoardTab';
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
] as const;
type Tab = (typeof TABS)[number]['key'];

export function ProjectPage() {
  const { projectId = '', tab = 'requirements' } = useParams();
  const project = useQuery({ queryKey: ['project', projectId], queryFn: () => unwrap(api.GET('/api/v1/projects/{id}', { params: { path: { id: projectId } } })) });
  const current = TABS.find((t) => t.key === tab)?.key;
  return (
    <>
      <ErrorAlert error={project.error} />
      {project.data ? (
        <h1>
          <span className="muted">{project.data.key}</span> {project.data.name}
        </h1>
      ) : null}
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
  }
}
