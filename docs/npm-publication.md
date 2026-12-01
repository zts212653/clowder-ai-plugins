---
doc_kind: guide
created: 2026-12-01
topics: [npm, trusted-publishing, release]
---

# Preparing and recovering npm publications

Each public package keeps its own immutable version, archive and authorization.
A failed build or upload fails the publication job, while unrelated packages still
attempt their own build and publication. A package publishes only after its own
build succeeds. SDK compilation also requires the Contract build; exact internal
runtime dependencies must already be available in the registry. An older pinned
dependency does not require a different version from this run to publish first.

The existing composite action remains the only upload path. It verifies the
canonical archive, checks an existing version's integrity before skipping upload,
uses the existing authentication inputs, publishes to `next` with provenance and
preserves an existing `latest`. Registry processing can delay visibility: an
accepted upload, a staged version or a temporary 404 requires observation rather
than another upload. No version bump or tag promotion is a recovery step.

## Prepare a new public package before merge

The required PR check runs `pnpm publication:check -- --base-sha <base-sha>`.
It identifies both new public package manifests and newly added publication
entries. Adding source without its publisher step does not evade preparation.
Existing packages do not require a fresh account login for each ordinary version.

For each new package, add one record to `catalog/publication-readiness.json`:

```json
{
  "directory": "packages/example",
  "packageName": "@clowder-ai/example",
  "owner": "release-owner",
  "firstPublication": {
    "version": "0.1.0-alpha.1",
    "integrity": "sha512-<exact registry integrity>",
    "evidenceRef": "https://github.com/zts212653/clowder-ai-plugins/actions/runs/123"
  },
  "trustedPublisher": {
    "repository": "zts212653/clowder-ai-plugins",
    "workflow": "contract-ci.yml",
    "environment": null,
    "permissions": ["createPackage", "createStagedPackage"],
    "evidenceRef": "https://github.com/zts212653/clowder-ai-plugins/actions/runs/124"
  }
}
```

The bootstrap version must be publicly readable with the recorded integrity.
The trust receipt must identify this package's actual OIDC exchange. A reviewer
reads that run's credential-free `package-trust.json` and the official package
trust readback; another package's successful publish is insufficient. The JSON
declaration records the reviewed receipt; it does not authenticate private npm
settings itself. Record actual permissions returned by npm, including staged
publishing when present. Environment stays empty, the workflow filename remains
`contract-ci.yml`, and independent dist-tag management is not required.

For an authorized first publication, prepare the reviewed canonical archive on
the selected source branch using the same workflow identity:

```sh
gh workflow run contract-ci.yml --repo zts212653/clowder-ai-plugins \
  --ref <reviewed-source-branch> \
  -f package_directory=packages/example \
  -f expected_integrity='sha512-<reviewed archive integrity>'
```

This manual entry only builds, signs and checks authorization. It never uploads
to npm. The exact reviewed SRI is required before signing. Preparation builds
workspace prerequisites and uses the package's `build:release` when declared,
otherwise its ordinary `build`. The artifact contains
the canonical `.tgz`, its official npm Sigstore bundle, `artifact.json` and a
credential-free package exchange result. A rejected exchange stays a failed
check; retained signing material is available for first-publication preparation.
The run uses the actual checked-out SHA and GitHub identity. No local process
should imitate a GitHub runner's identity variables.

If bootstrap requires an existing authorized npm session, use the signed original
with official `npm publish <original.tgz> --provenance-file <bundle> --tag next
--access public --ignore-scripts`. Complete any required account-owner factor
through the account's authorized process. Then configure the exact package-level
Trusted Publisher, independently read it back and rerun the package-specific
exchange. Keep this preparation outside main until the new package's PR can
provide both receipts. Never add a token, widen account policy or publish an
unapproved version just to make the check pass.

## Failure follow-up

After a main publication run, a separate job reads the exact run/head's per-step
results and writes bot-authored issues marked `npm-publication:v1`. Each failed
package/version names its responsible publisher. This repository's configured
GitHub Operations Repo Inbox supplies the new-issue delivery path to its steward,
who verifies the original run and hands the work to that publisher. Account
maintainers are not mentioned or asked to replace tokens by the workflow.

Issue persistence and Inbox delivery are distinct evidence. A successful writer
proves that the record was stored. Actual consumption requires the provider
message and the publisher's receipt. Retrying the same unresolved failure updates
one issue; a verified successful step closes only that exact release's issue.
Skipped steps never resolve failures. Closing an unresolved issue by hand causes
the next failure to reopen it; reopening and editing do not create a new
`opened` notification. The steward retains responsibility until resolution.

Read the actual failed step and exact registry identity before recovery. Once the
specific cause is fixed, the existing workflow's idempotent publication job can
be rerun for an authorized source. It independently checks already-published
archives and attempts remaining packages. The signed-preparation entry does not
provide a second upload implementation.

Catalog activation continues through its separate reviewed PR and release-plan
audit. An intentional catalog wait cannot fail publication. A real build,
authentication, integrity or notification transport failure remains visible.

The npm protocols are documented in [Trusted publishing](https://docs.npmjs.com/trusted-publishers/)
and [provenance statements](https://docs.npmjs.com/generating-provenance-statements/).
