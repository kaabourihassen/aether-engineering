# Releasing the platform

A release is a `vX.Y.Z` tag on `main`. The `release` workflow (`.github/workflows/release.yml`) turns the tag into a **draft** GitHub release. The PO reviews the draft and publishes it; no workflow and no agent publishes a release.

## 1. Prepare (a pull request, reviewed like any other)

1. Set the new version in every manifest. `node scripts/release-check.mjs vX.Y.Z` lists any it finds out of step:
   - `apps/control-plane/package.json`, `apps/dashboard/package.json`, `packages/contracts/package.json`;
   - `pyproject.toml` and `services/*/pyproject.toml`;
   - `__version__` in `services/agent-runtime/src/aether_runtime/__init__.py` and `services/executor/src/aether_executor/main.py`.

   Then run `uv lock`.
2. Write the notes in `docs/releases/vX.Y.Z.md`: what changed, what the user must do (migrations, new secrets, changed configuration), and the known limitations.
3. Check the scan. In the pull request, the `supply-chain` workflow must pass. Its summary shows each image's gate table.
   - A blocking finding that has a fix: update the image (base digest, package, tool lockfile).
   - A finding that can't be fixed: add an entry to `docs/security/vuln-triage.yaml`.
     - `kind: not-affected`, with the reason the vulnerable code is not reachable; or
     - `kind: accepted-risk`, which needs the PO's `signoff`.
     - Every entry has an `expires` date at most 92 days ahead; the gate refuses a later one.
4. Merge the pull request once CI is green and it has been reviewed.

## 2. Tag

Only after CI on `main` has passed for the merge commit:

```sh
git checkout main && git pull
git tag -a vX.Y.Z -m "Aether Engineering vX.Y.Z"
git push origin vX.Y.Z
```

The workflow refuses the tag in any of these cases, and drafts nothing:
- the tag is not on `main`;
- a version doesn't match the tag;
- the notes are missing;
- CI did not pass on that commit;
- an image has a blocking finding.

## 3. Review and publish (the PO)

1. Open the draft under the repository's Releases.
2. Check its assets: an `.spdx.json` SBOM and a `.gate.md` table for each of the eight images, and `sbom-and-scans-vX.Y.Z.tar.gz` with the full grype reports.
3. Read the notes as a user would.
4. Click **Publish release**. To withdraw a tag before publishing, delete the draft and the tag (`git push origin :refs/tags/vX.Y.Z`); fix the problem and tag again.

## After a release

- Watch the next nightly run (`node scripts/nightly-streak.mjs`).
- The triage entries' expiry dates are the re-check reminders. When one expires, the gate blocks until the entry is renewed or the finding is fixed.
