# Workflow changes through a Product Owner approval (IN-163)

**Decision (PO, 2026-12-31):** "Approve, platform commits". Agents still never push `.github/workflows` on their own.
A workflow change reaches GitHub only after the Product Owner approves exactly its content with a fresh TOTP code,
and only with a credential the GitHub integration service mints for that push.

## Why
LW-69, LW-73 and LW-111 need a CI workflow. The executor refuses any push that changes `.github/workflows`
(WORKFLOWS_CHANGED) and the GitHub App has no Workflows permission, so each task blocked until a human committed the
file by hand.

## Approaches
1. **Approval of content, scoped push (chosen).** The push refusal opens a `sensitive_operation` approval
   (`details.operation = "workflow_change"`) showing every changed workflow file, its blob id and the diff. Once it
   is approved, the integration service's token broker mints `contents:write + workflows:write` for that repository
   only, and the executor pushes only if the workflow files at the head are byte-for-byte the approved blobs.
2. Integration service writes the files through the Contents API. Rejected: it makes a commit the workspace does not
   have, so the next agent push conflicts. It also commits content that the executor's checks never saw.
3. Keep it human-only. The PO rejected this.

## Rules
- The approval is for the content, not for a head. Any later push is allowed while the workflow paths changed since
  the fork point, and their blob ids, equal the approved set. A different file, a changed byte or a new path is
  refused again and opens a new approval. Older pending workflow approvals of the task are superseded.
- The task blocks with `PR_POLICY: WORKFLOWS_CHANGED … waiting for the Product Owner's approval`. Approving lifts the
  block to IMPLEMENTATION_COMPLETE and pushes again. Rejecting leaves it blocked: the PO sends it back with a note
  (T22D) or cancels it.
- The merge token adds `workflows:write` only when the task has an approved workflow change.
- If the App lacks the permission, minting fails. The task then blocks with WORKFLOWS_PERMISSION and names the App
  setting to change. The App manifest and docs/github-app.md now list Workflows: Read and write, and the PO grants
  it on GitHub.
- File contents in the approval are capped at 64 KiB per file, and the diff at 256 KiB.
- Developer and DevOps prompts: write workflow files normally. The platform asks the PO to approve them.
