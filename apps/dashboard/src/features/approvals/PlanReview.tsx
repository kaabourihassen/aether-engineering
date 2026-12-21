import type { ProjectPlan } from '@aether/contracts';

/** A ProjectPlan@1 for the PO's review: every field is agent-written text, rendered as text. */
export function PlanReview({ plan }: { plan: ProjectPlan }) {
  const storyTitle = new Map(plan.epics.flatMap((e) => e.stories.map((s) => [s.ref, s.title] as const)));
  return (
    <div className="plan-review">
      <p>{plan.summary}</p>
      {plan.epics.map((e) => (
        <section key={e.ref} className="card" aria-label={`Epic ${e.ref}`}>
          <h2>
            <span className="muted">{e.ref}</span> {e.title} <span className="badge">{e.priority}</span>
          </h2>
          {e.description ? <p>{e.description}</p> : null}
          {e.stories.map((s) => (
            <article key={s.ref} className="story" aria-label={`Story ${s.ref}`}>
              <h3>
                <span className="muted">{s.ref}</span> {s.title} <span className="badge">{s.priority}</span>
              </h3>
              <p>{s.userStory}</p>
              <ul>
                {s.acceptanceCriteria.map((c) => (
                  <li key={c.ref}>
                    <strong>{c.ref}</strong> {c.text}
                  </li>
                ))}
              </ul>
              {s.dependsOn.length ? <p className="muted">Depends on {s.dependsOn.map((d) => `${d} ${storyTitle.get(d) ?? ''}`.trim()).join(', ')}</p> : null}
            </article>
          ))}
        </section>
      ))}
      <h2 id="traceability">Traceability</h2>
      <table aria-labelledby="traceability">
        <thead>
          <tr>
            <th>Requirement</th>
            <th>Stories</th>
          </tr>
        </thead>
        <tbody>
          {plan.traceability.map((t) => (
            <tr key={t.requirementRef}>
              <td>{t.requirementRef}</td>
              <td>{t.storyRefs.map((r) => `${r} ${storyTitle.get(r) ?? ''}`.trim()).join(', ')}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <TextList title="Milestones" items={plan.milestones.map((m) => `${m.name}: ${m.goal} (${m.storyRefs.join(', ')})`)} />
      <TextList title="Open questions" items={plan.openQuestions} />
      <TextList title="Risks" items={plan.risks} />
      <TextList title="Proposed scope changes" items={plan.proposedScopeChanges.map((c) => (typeof c === 'string' ? c : JSON.stringify(c)))} />
    </div>
  );
}

function TextList({ title, items }: { title: string; items: string[] }) {
  if (!items.length) return null;
  return (
    <section aria-label={title}>
      <h2>{title}</h2>
      <ul>
        {items.map((i) => (
          <li key={i}>{i}</li>
        ))}
      </ul>
    </section>
  );
}
