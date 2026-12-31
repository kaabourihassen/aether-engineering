interface WorkflowFile {
  path: string;
  change: string;
  blobSha: string | null;
  content: string | null;
  truncated: boolean;
}
export interface WorkflowChange {
  taskKey: string;
  headSha: string;
  files: WorkflowFile[];
  diff: string;
  diffTruncated: boolean;
}

/** IN-163: the workflow change's details, read defensively (the executor wrote them; the API stores them as JSON). */
export function workflowChangeOf(details: unknown): WorkflowChange | null {
  const d = details as Partial<WorkflowChange> & { operation?: unknown } | null;
  if (d?.operation !== 'workflow_change' || !Array.isArray(d.files) || typeof d.diff !== 'string') return null;
  return { taskKey: String(d.taskKey ?? ''), headSha: String(d.headSha ?? ''), files: d.files, diff: d.diff, diffTruncated: d.diffTruncated === true };
}

/**
 * IN-163: what approving lets the platform push to GitHub: these workflow files, byte for byte. Everything is shown
 * as plain text (React escapes it); a later change to any of them asks again.
 */
export function WorkflowChangeReview({ change }: { change: WorkflowChange }) {
  return (
    <section className="card" aria-label="Workflow change">
      <h2>Workflow change</h2>
      <p>
        Approving lets the platform push these GitHub Actions workflow files for {change.taskKey || 'this task'} exactly as shown
        (commit <code>{change.headSha.slice(0, 7)}</code>). Any other change to a workflow file asks you again.
      </p>
      {change.files.map((f) => (
        <div key={f.path}>
          <h3>
            <code>{f.path}</code> ({f.change})
          </h3>
          {f.content === null ? (
            <p>The file is deleted.</p>
          ) : (
            <pre aria-label={`Content of ${f.path}`} tabIndex={0}>
              {f.content}
            </pre>
          )}
          {f.truncated ? <p>Only the first 64 KiB is shown.</p> : null}
        </div>
      ))}
      <h3>Diff</h3>
      <pre aria-label="Diff" tabIndex={0}>
        {change.diff}
      </pre>
      {change.diffTruncated ? <p>Only the first 256 KiB of the diff is shown.</p> : null}
    </section>
  );
}
