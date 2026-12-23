#!/usr/bin/env node
// M7 AC 3 (IN-122): how many scheduled (nightly) CI runs on main passed in a row, newest first. Exits 0 at 3 or more.
// Needs the GitHub CLI, signed in: `node scripts/nightly-streak.mjs [owner/repo]`.
import { execFileSync } from 'node:child_process';

const NEEDED = 3;
const repo = process.argv[2] ?? execFileSync('gh', ['repo', 'view', '--json', 'nameWithOwner', '-q', '.nameWithOwner'], { encoding: 'utf8' }).trim();
const out = execFileSync('gh', ['api', `repos/${repo}/actions/workflows/ci.yml/runs?event=schedule&branch=main&per_page=30`], { encoding: 'utf8' });
const runs = JSON.parse(out).workflow_runs.filter((r) => r.status === 'completed');
let streak = 0;
for (const r of runs) {
  if (r.conclusion !== 'success') break;
  streak++;
}
for (const r of runs.slice(0, Math.max(streak, 1) + 2)) console.log(`${r.created_at}  run ${r.id}  ${r.conclusion}  ${r.head_sha.slice(0, 7)}`);
console.log(`nightly streak: ${streak} consecutive green run(s) (M7 AC 3 needs ${NEEDED})`);
process.exit(streak >= NEEDED ? 0 : 1);
