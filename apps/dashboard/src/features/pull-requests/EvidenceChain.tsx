import { Link } from 'react-router';
import type { PullRequestDetail } from '../../api/types';
import { humanize } from '../../components/StatusBadge';

type Evidence = PullRequestDetail['evidence'];
type Link_ = Evidence['missing'][number];

function Row({ name, link, missing, children }: { name: string; link: Link_ | null; missing: Evidence['missing']; children?: React.ReactNode }) {
  const state = link === null ? 'Not required' : missing.includes(link) ? 'Missing' : 'Satisfied';
  return (
    <li className={`evidence evidence-${state === 'Missing' ? 'missing' : 'ok'}`}>
      <strong>{name}</strong> <span className={`badge badge-${state === 'Missing' ? 'bad' : 'ok'}`}>{state}</span>
      {children ? <span className="muted"> {children}</span> : null}
    </li>
  );
}

/** M6b (IN-117): what the merge decision rests on at the head; the API decides each link, the page only shows it. */
export function EvidenceChain({ pr }: { pr: PullRequestDetail }) {
  const e = pr.evidence;
  const passingRuns = e.testRuns.filter((r) => r.exitCode === 0).length;
  return (
    <ul aria-label="Evidence chain" className="evidence-chain">
      <Row name="Code review" link="review" missing={e.missing}>
        {e.review ? `${humanize(e.review.outcome)}${e.review.blockingFindings ? `, ${e.review.blockingFindings} blocking` : ''}` : 'none at this head'}
      </Row>
      <Row name="Security review" link={pr.securityRequired ? 'security' : null} missing={e.missing}>
        {pr.securityRequired
          ? e.security
            ? `${humanize(e.security.outcome)}${e.security.openBlockingFindings ? `, ${e.security.openBlockingFindings} open blocking` : ''}`
            : 'none at this head'
          : null}
      </Row>
      <Row name="QA" link="qa" missing={e.missing}>
        {e.qa ? <Link to={`/qa-reports/${e.qa.id}`}>{humanize(e.qa.verdict)}</Link> : 'none at this head'}
      </Row>
      <Row name="Tests at head" link="tests" missing={e.missing}>
        {e.testRuns.length ? `${passingRuns} of ${e.testRuns.length} runs passed` : 'no test runs'}
      </Row>
      <Row name="CI" link="ci" missing={e.missing}>
        {e.checks.length ? e.checks.map((c) => `${c.appSlug}: ${c.conclusion ?? c.status}`).join(', ') : 'no checks reported'}
      </Row>
      <Row name="Merge approval" link="approval" missing={e.missing}>
        {e.approval ? <Link to={`/approvals/${e.approval.id}`}>{humanize(e.approval.status)}</Link> : 'not requested at this head'}
      </Row>
    </ul>
  );
}
