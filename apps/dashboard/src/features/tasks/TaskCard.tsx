import { Link } from 'react-router';
import type { BoardItem } from '../../api/types';

export function TaskCard({ task }: { task: BoardItem }) {
  return (
    <article className="task-card" aria-label={`${task.key} ${task.title}`}>
      <div className="row">
        <span className="muted">{task.key}</span>
        <span className="badge">{task.priority}</span>
        {task.requiredRole ? <span className="badge">{task.requiredRole}</span> : null}
      </div>
      <Link to={`/tasks/${task.id}`}>{task.title}</Link>
    </article>
  );
}
