import { Inject, Injectable } from '@nestjs/common';
import { eq } from 'drizzle-orm';
import { ProblemException, problems } from '../common/problem.js';
import { DB, type Db } from '../database/database.module.js';
import { githubInstallations, pullRequests, repositories } from '../database/schema.js';
import { GithubApp, githubProblem } from './github-app.js';
import { escapeMd } from './pr-body.js';

export interface ReviewToPost {
  /** The head the review is about: it must still be the pull request's head. */
  headSha: string;
  /** Blocking findings exist: REQUEST_CHANGES; otherwise COMMENT. There is no way to ask for APPROVE. */
  blocking: boolean;
  body: string;
  comments: { path: string; line: number; body: string }[];
}

/**
 * IN-86 (doc 10 §7): posts an agent review as one GitHub review with inline comments. Agent text is made inert
 * (`escapeMd`). The review records themselves are M5's; this returns GitHub's review id.
 */
@Injectable()
export class PullRequestReviewsService {
  constructor(
    @Inject(DB) private readonly db: Db,
    private readonly github: GithubApp,
  ) {}

  async post(pullRequestId: string, r: ReviewToPost): Promise<number> {
    const [row] = await this.db
      .select({ pr: pullRequests, full: repositories.fullName, repoId: repositories.githubRepoId, installationId: githubInstallations.installationId })
      .from(pullRequests)
      .innerJoin(repositories, eq(repositories.id, pullRequests.repositoryId))
      .innerJoin(githubInstallations, eq(githubInstallations.id, repositories.installationId))
      .where(eq(pullRequests.id, pullRequestId));
    if (!row || row.repoId === null) throw problems.notFound('Pull request');
    if (row.pr.state !== 'open' || row.pr.headSha !== r.headSha) {
      throw new ProblemException(409, 'STALE_HEAD', 'The review is not about the pull request head', `the pull request head is ${row.pr.headSha} (${row.pr.state})`);
    }
    const { client, broker } = this.github.require();
    try {
      const token = await broker.token({ installationId: row.installationId, repositoryIds: [row.repoId], permissions: { pull_requests: 'write' } });
      const { data } = await client.request<{ id: number }>('POST', `/repos/${row.full}/pulls/${row.pr.number}/reviews`, {
        auth: { token }, installationId: row.installationId,
        body: {
          commit_id: r.headSha, event: r.blocking ? 'REQUEST_CHANGES' : 'COMMENT', body: escapeMd(r.body),
          comments: r.comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: escapeMd(c.body) })),
        },
      });
      return data.id;
    } catch (err) {
      throw githubProblem(err, `pull request ${row.full}#${row.pr.number}`);
    }
  }
}
