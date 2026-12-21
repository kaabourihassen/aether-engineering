import { Markdown } from '../../components/Markdown';

/** A memory document (ADR) for review: agent-written Markdown, rendered through the sanitising Markdown component. */
export function DocumentReview({ doc }: { doc: { title: string; bodyMd: string } }) {
  return (
    <article className="card" aria-label={doc.title}>
      <Markdown source={doc.bodyMd} />
    </article>
  );
}
