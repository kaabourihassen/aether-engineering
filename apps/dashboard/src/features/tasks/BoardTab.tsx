import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { api, unwrap } from '../../api/client';
import type { BoardItem } from '../../api/types';
import { ErrorAlert } from '../../components/ErrorAlert';
import { humanize } from '../../components/StatusBadge';
import { StoryTree } from './StoryTree';
import { TaskCard } from './TaskCard';

const COLUMNS = ['CREATED', 'PLANNING', 'READY', 'ASSIGNED', 'IN_PROGRESS', 'IN_REVIEW', 'AWAITING_HUMAN_APPROVAL', 'DONE'] as const;
const PAGE = 50;
const MORE = 100;

export function BoardTab({ projectId }: { projectId: string }) {
  const board = useQuery({
    queryKey: ['board', projectId],
    queryFn: () => unwrap(api.GET('/api/v1/projects/{id}/tasks', { params: { path: { id: projectId } } })),
    refetchInterval: 5000,
  });
  const items = board.data?.items ?? [];
  const tasks = items.filter((i) => i.kind === 'task');
  const known = new Set<string>(COLUMNS);
  const other = tasks.filter((t) => !known.has(t.status));
  return (
    <>
      <ErrorAlert error={board.error} />
      <div className="layout-board">
        <StoryTree items={items} />
        <div>
          <div className="board">
            {COLUMNS.map((status) => (
              <Column key={status} title={humanize(status)} tasks={tasks.filter((t) => t.status === status)} />
            ))}
          </div>
          {other.length ? (
            <details className="other">
              <summary>Other statuses ({other.length})</summary>
              <Column title="Other" tasks={other} showStatus />
            </details>
          ) : null}
        </div>
      </div>
    </>
  );
}

function Column({ title, tasks, showStatus = false }: { title: string; tasks: BoardItem[]; showStatus?: boolean }) {
  const [limit, setLimit] = useState(PAGE);
  const rest = tasks.length - limit;
  return (
    <section className="column" aria-label={title}>
      <h3>
        {title} <span className="muted">({tasks.length})</span>
      </h3>
      {tasks.slice(0, limit).map((t) => (
        <div key={t.id}>
          {showStatus ? <span className="muted small">{humanize(t.status)}</span> : null}
          <TaskCard task={t} />
        </div>
      ))}
      {rest > 0 ? (
        <button type="button" className="secondary" onClick={() => setLimit(limit + MORE)}>
          Show {Math.min(MORE, rest)} more
        </button>
      ) : null}
    </section>
  );
}
