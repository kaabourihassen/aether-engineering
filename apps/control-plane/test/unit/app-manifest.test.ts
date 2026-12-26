import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The GitHub App manifest (docs/github-app.md) must be one GitHub accepts in its manifest flow. */
const manifest = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', '..', '..', 'infra', 'github', 'app-manifest.json'), 'utf8')) as {
  default_permissions: Record<string, string>;
  default_events: string[];
};

/** Events GitHub delivers to every App: listing them in `default_events` makes the manifest invalid. */
const ALWAYS_SENT = ['installation', 'installation_repositories', 'installation_target', 'github_app_authorization'];

/** The permission each subscribable event needs (GitHub rejects an event whose permission the App lacks). */
const EVENT_PERMISSION: Record<string, string> = {
  pull_request: 'pull_requests',
  pull_request_review: 'pull_requests',
  pull_request_review_comment: 'pull_requests',
  push: 'contents',
  check_suite: 'checks',
  check_run: 'checks',
  status: 'statuses',
  issues: 'issues',
};

describe('GitHub App manifest', () => {
  it('subscribes to no event GitHub always sends', () => {
    expect(manifest.default_events.filter((e) => ALWAYS_SENT.includes(e))).toEqual([]);
  });

  it('grants the permission every subscribed event needs', () => {
    const missing = manifest.default_events.filter((e) => !EVENT_PERMISSION[e] || !manifest.default_permissions[EVENT_PERMISSION[e]]);
    expect(missing).toEqual([]);
  });
});
