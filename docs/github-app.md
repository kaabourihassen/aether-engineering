# Registering the Aether GitHub App

Aether reaches GitHub only through a **GitHub App** that you register on your own account or organisation. The control plane is the only service that holds its private key and webhook secret (doc 10 §3); installation tokens live in its memory only.

Without an App, Aether still runs: repositories are local (IN-12), and every GitHub route answers `503 GITHUB_NOT_CONFIGURED`.

## Permissions

The manifest (`infra/github/app-manifest.json`) asks for exactly these (doc 10 §2):

| Permission | Level |
|---|---|
| Metadata | Read |
| Contents | Read & write |
| Pull requests | Read & write |
| Checks | Read |
| Commit statuses | Read |
| Issues | Read (optional) |
| **Workflows** | **Read and write**, used only after the Product Owner approves a workflow change with TOTP (IN-163). Only the push and the merge of that task get a token with it, and the executor pushes only the exact files approved. Without it, an approved change blocks with `WORKFLOWS_PERMISSION` |
| **Administration** | **None**: the App cannot change branch protection or repository settings |

Events: `installation` and `installation_repositories` (GitHub always sends both to Apps, so the manifest does not list them; listing them makes GitHub reject it), `pull_request`, `pull_request_review`, `pull_request_review_comment`, `push`, `check_suite`, `check_run`, `status`.

## 1. Create the App from the manifest

1. Edit `infra/github/app-manifest.json`:
   - set `hook_attributes.url` to the public URL of your tunnel, or set `"active": false` and skip webhooks (the M4c reconciler polls);
   - set `name` to something unique on GitHub.
2. Go to **Settings → Developer settings → GitHub Apps → New GitHub App**. To use the manifest flow instead, post the manifest to `https://github.com/settings/apps/new` (or `https://github.com/organizations/<org>/settings/apps/new`). Either way, check that the permissions match the table above and that Administration is **No access**.
3. Note the **App ID** and the **slug** (the last part of the App's URL).

## 2. Give the control plane its credentials

1. On the App page, **Generate a private key**. Save the downloaded `.pem` as `infra/compose/secrets/github_app_private_key`. The file was created empty by `pnpm secrets:init`, and it is git-ignored.
2. `pnpm secrets:init` also generated `infra/compose/secrets/github_webhook_secret`. Copy its content into the App's **Webhook secret** field.
3. Set the App ID and slug where you start compose, for example in `infra/compose/.env`:

   ```
   GITHUB_APP_ID=123456
   GITHUB_APP_SLUG=aether-engineering-local
   ```

4. Restart: `make up`. If the App ID is set but the key or slug is missing, the control plane refuses to start (`GitHub App configuration is incomplete`).

## 3. Webhooks (optional)

GitHub must reach `POST /webhooks/github` on the control plane. On a laptop, run a tunnel to `127.0.0.1:3000`, for example `cloudflared tunnel --url http://127.0.0.1:3000`, and use the printed URL plus `/webhooks/github` as the webhook URL.

Webhooks are optional: without them, Aether polls every open pull request once a minute (§7). With them, changes show up within seconds.

Deliveries are checked against the webhook secret (`X-Hub-Signature-256`, constant time), so an invalid signature gets 401. Each delivery is stored once per `X-GitHub-Delivery` and answered 202; processing then runs on the `github-events` queue. **Expose only `/webhooks/github`** through the tunnel, never the dashboard or the rest of the API.

## 4. Install the App and protect the default branch

1. On the App page, click **Install App**, then choose **Only select repositories**.
2. In each repository, go to **Settings → Rules → Rulesets → New branch ruleset**. Target the default branch, enable **Require a pull request before merging** with **Required approvals: 1** or more, and set it to **Active**.

   The App has no Administration permission, so it cannot read classic branch protection. Aether checks rulesets (Metadata read is enough), and a repository protected only by classic protection counts as unverifiable.

## 5. Connect and enable a repository

In the dashboard, or through the API:

1. `GET /api/v1/github/installations` syncs and lists the installations.
2. `GET /api/v1/github/installations/{installationId}/repositories` lists what the App can see.
3. `POST /api/v1/projects/{projectId}/repositories` with `{"installationId": …, "githubRepoId": …, "executionProfile": {…}}` connects one. It starts **disabled**.
4. `POST /api/v1/repositories/{id}/enable` checks the default branch.
   - **Protected:** the repository is enabled.
   - **Not protected:** the answer is `409 GUARD_FAILED` with the reasons and an `approvalId`. Either add the ruleset and retry, or approve that `sensitive_operation` approval (this needs TOTP) and call `:enable` again with `{"overrideApprovalId": "<id>"}`.

Aether re-checks every enabled repository daily (`GITHUB_VERIFY_INTERVAL_MS`). A repository that lost its protection and has no override is disabled (`repository.protection_lost` in the audit log). `POST /api/v1/repositories/{id}/verify` runs the same check on demand.

The workspace of a GitHub repository is fetched with a short-lived `contents: read` token limited to that repository, so private repositories work too.

## 6. Pushes and pull requests

When a developer task reaches `IMPLEMENTATION_COMPLETE`, Aether itself delivers the work; the agent never pushes:

1. The executor pushes the task branch (`feature/AE-142-add-invoice-csv-export`) with a `contents: write` token limited to the repository. It never force-pushes, and it refuses the default branch, any branch in the repository's `protectedBranches`, a branch that is not the task's own, and any change under `.github/workflows` that the Product Owner has not approved. A refused workflow change opens a **Workflow change** approval that shows each file and the diff. Approving it with TOTP pushes exactly those files (IN-163).
2. Aether opens the pull request to the default branch, or updates the one already open for the branch. The body follows doc 10 §6: the "Tests executed" table is read from the stored test runs on the pushed commit, never from the agent's report.
3. The task moves to `PR_OPEN`. `GET /api/v1/tasks/{id}/pull-request` shows the pull request and `GET /api/v1/pull-requests/{id}/diff` its diff.

A refused push blocks the task with a `PR_POLICY: …` reason and a `policy.denied` audit event. Fix the cause (for example, move the workflow change to a human PR), then unblock the task.

The App never merges and never approves. A ruleset that lists the App as a bypass actor does not count as protection: remove the App from **Bypass list** in the ruleset.

## 7. Keeping in sync with GitHub

Aether follows each open pull request through webhooks (`pull_request`, `push`, `check_suite`) and, in any case, a poll every 60 s (`GITHUB_SYNC_INTERVAL_MS`). The poll uses conditional requests, so an unchanged pull request costs no rate limit.

| On GitHub | In Aether |
|---|---|
| A new commit on a reviewed pull request (reviewed, in QA or awaiting your approval) | The task returns to `IN_REVIEW`. A merge approval for the old commit no longer counts. A commit Aether did not push is recorded as `github.external_push` in the audit log. |
| You merge a pull request whose task awaits your approval in Aether, and that approval names the merged commit | `MERGED`, then `DONE`. |
| Any other merge (no approval in Aether, or another commit) | The task is blocked (`MERGED_WITHOUT_AETHER_APPROVAL`) and `merge.unapproved_by_platform` is audited. Aether never marks work merged without your approval: decide what the task becomes. |
| The pull request is closed without merging | The task is blocked (`PR_CLOSED`): cancel it, or reopen the pull request and unblock it. |
| A check suite fails on the head commit | Review approval and QA wait until CI passes (`CI checks are failing on the head SHA`). |
| The App loses access to the repository, or the installation is suspended or removed | The repository is disabled and its active tasks are blocked. |

Merge on GitHub only after approving the merge in Aether, so the task closes by itself.

Reviews from Aether's agents (M5) are posted as a single GitHub review with inline comments: **Request changes** when there are blocking findings, otherwise **Comment**. The App never approves; GitHub's required approval is always yours.

## Rotating the private key

1. On the App page, **Generate a private key** (GitHub allows two at once).
2. Replace `infra/compose/secrets/github_app_private_key` with the new `.pem`, then restart the control plane: `docker compose -p aether -f infra/compose/docker-compose.yml up -d control-plane`.
3. Check `GET /api/v1/github/installations` answers 200.
4. Delete the old key on the App page. Installation tokens minted with it expire within an hour.

## Rotating the webhook secret

1. Generate a new one with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))" > infra/compose/secrets/github_webhook_secret`.
2. Restart the control plane, then paste the new secret into the App's webhook settings straight away. Deliveries signed with the old secret are rejected with 401 until you do; GitHub's **Redeliver** button resends them.

## Workflow changes (IN-163)

Agents write workflow files like any other file, but a workflow change reaches GitHub only through an approval:

1. The push is refused with `WORKFLOWS_CHANGED`. The task blocks, and a **Workflow change** approval appears. It shows every changed file under `.github/workflows`, its content and the diff.
2. Approve it with your TOTP code. The block is lifted and the branch is pushed with a token that carries `workflows: write` for that repository only. The executor checks that the workflow files at the head are byte for byte the approved ones.
3. Any later change to a workflow file of the task (a review fix, say) is refused again and opens a new approval. The older one is superseded.

This needs the App's **Workflows: Read and write** permission. To add it to an existing App, open **Settings → Developer settings → GitHub Apps → (the App) → Permissions & events**, set Workflows to **Read and write**, and save. Then accept the new permission on the installation (**Settings → Applications → Installed GitHub Apps → Configure**). Until both are done, an approved change blocks with `WORKFLOWS_PERMISSION`.
