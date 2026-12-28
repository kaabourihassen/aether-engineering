interface TaskText {
  title: string;
  objective: string;
  acceptanceCriteria: string[];
}
interface TaskChange extends TaskText {
  taskId: string;
  key: string;
  reason: string;
  before: TaskText;
}
export interface Revision {
  feedback: string;
  taskChanges: TaskChange[];
}

/** The revision's details, read defensively: they are agent-produced JSON stored on the approval. */
export function revisionOf(details: unknown): Revision | null {
  const r = (details as { revision?: Partial<Revision> } | null)?.revision;
  if (!r || typeof r.feedback !== 'string' || !Array.isArray(r.taskChanges)) return null;
  return { feedback: r.feedback, taskChanges: r.taskChanges };
}

const Text = ({ t }: { t: TaskText }) => (
  <>
    <strong>{t.title}</strong>
    <p>{t.objective}</p>
    <ul>
      {t.acceptanceCriteria.map((c, i) => (
        <li key={i}>{c}</li>
      ))}
    </ul>
  </>
);

/** IN-128: what approving this revision changes. Tasks that start before the decision are left as they are. */
export function RevisionReview({ revision }: { revision: Revision }) {
  return (
    <section className="card" aria-label="Revision">
      <h2>Revision of an approved decision</h2>
      <p>
        Your note: <q>{revision.feedback}</q>
      </p>
      {revision.taskChanges.length === 0 ? (
        <p>No task changes: only the decision is replaced.</p>
      ) : (
        <table aria-label="Task changes">
          <thead>
            <tr>
              <th scope="col">Task</th>
              <th scope="col">Before</th>
              <th scope="col">After</th>
              <th scope="col">Why</th>
            </tr>
          </thead>
          <tbody>
            {revision.taskChanges.map((c) => (
              <tr key={c.taskId}>
                <td>{c.key}</td>
                <td>
                  <Text t={c.before} />
                </td>
                <td>
                  <Text t={c} />
                </td>
                <td>{c.reason}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <p>Approving replaces the old decision. Tasks that have started by then are not changed.</p>
    </section>
  );
}
