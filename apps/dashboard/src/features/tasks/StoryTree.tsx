import type { BoardItem } from '../../api/types';
import { humanize, StatusBadge } from '../../components/StatusBadge';

/** Epics → stories with their derived status (doc 12) and their tasks counted by status. */
export function StoryTree({ items }: { items: BoardItem[] }) {
  const children = (id: string) => items.filter((i) => i.parentId === id);
  const epics = items.filter((i) => i.kind === 'epic');
  const orphanStories = items.filter((i) => i.kind === 'story' && !items.some((e) => e.id === i.parentId));
  const story = (s: BoardItem) => {
    const tasks = children(s.id).filter((t) => t.kind === 'task');
    const counts = Object.entries(tasks.reduce<Record<string, number>>((m, t) => ({ ...m, [t.status]: (m[t.status] ?? 0) + 1 }), {}));
    return (
      <li key={s.id}>
        <span className="tree-title">{s.title}</span> <StatusBadge status={s.derivedStatus ?? 'PLANNED'} />
        <div className="muted small">
          {tasks.length ? `${tasks.length} task(s): ${counts.map(([st, n]) => `${n} ${humanize(st).toLowerCase()}`).join(', ')}` : 'not broken down yet'}
        </div>
      </li>
    );
  };
  return (
    <nav aria-label="Epics and stories" className="card tree">
      {epics.length === 0 && orphanStories.length === 0 ? <p className="muted">No epics yet.</p> : null}
      <ul>
        {epics.map((e) => (
          <li key={e.id}>
            <strong className="tree-title">{e.title}</strong> <StatusBadge status={e.derivedStatus ?? 'PLANNED'} />
            <ul>{children(e.id).filter((c) => c.kind === 'story').map(story)}</ul>
          </li>
        ))}
        {orphanStories.map(story)}
      </ul>
    </nav>
  );
}
