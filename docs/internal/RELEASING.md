# Releasing

This repository uses the same release process as CopilotKit/CopilotKit. Every package releases at one version:

| Registry | Package |
| --- | --- |
| npm | `learning-sdk`, `@learning-sdk/core`, `@learning-sdk/atif`, `@learning-sdk/browser`, `@learning-sdk/server`, `@learning-sdk/react`, `@learning-sdk/vue`, `@learning-sdk/angular` |
| PyPI | `learning-sdk` |

Publishing uses trusted publishing (the registry accepts a short-lived GitHub Actions OIDC token). No npm or PyPI token exists.

## Release a version

Between releases, write notes under `## Unreleased` in `CHANGELOG.md`.

1. In GitHub Actions, run **release / create-pr** on `main`. Pick `patch`, `minor` or `major`.
2. The workflow opens the pull request `chore: release vX.Y.Z` from `release/publish/vX.Y.Z`. It renames `## Unreleased` to `## X.Y.Z`. Without Unreleased notes, it drafts the section from commit subjects.
3. Edit that section on the branch if needed. It becomes the GitHub Release body.
4. When CI is green, merge the pull request.
5. The merge changes the version on `main`, which runs **release / publish**. It checks and packs the packages, publishes them to npm and PyPI, then creates the tag `vX.Y.Z` and the GitHub Release.

Only a push that raises the version to a stable `X.Y.Z` with a `CHANGELOG.md` section publishes. A revert, a reset or a canary version on `main` does not.

If step 5 fails, fix the cause on `main`. Then run **release / publish** on `main` with `mode: stable` and `dry_run` off. The retry builds the release commit (the last commit that changed the version), not the newest commit on `main`. It skips every file that the registries already have.

The retry takes `scripts/release` and the workflow from `main`, so a fix to them takes effect. It builds and tests the packages from the release commit, so a fix to package code or tests needs a new patch release instead.

The first release is 0.1.0: the repository starts at 0.0.0, so run step 1 with `minor`.

## Publish a canary

Run **release / publish** on any branch with `mode: prerelease` and `dry_run` off. It publishes `<next patch>-canary.<run>.g<commit>` to npm with the `canary` tag. A canary does not go to PyPI and gets no tag or GitHub Release.

```sh
npm install learning-sdk@canary
```

## One-time setup

The workflows need these settings. If a setting changes, publishing stops until the record matches again.

- **GitHub environments** `npm` and `pypi` in this repository. Limit `pypi` to `main`: a release runs on the push to `main`. Allow `npm` on all branches, because canaries come from feature branches.
- **npm bootstrap**: npm accepts a trusted publisher only for a package that exists. The seven `@learning-sdk/*` packages do not exist yet. A member of the `learning-sdk` npm org publishes them once, from a checkout at 0.0.0:

  ```sh
  pnpm install && pnpm -r build
  node scripts/release/pack.mjs --out /tmp/learning-sdk-bootstrap
  for f in /tmp/learning-sdk-bootstrap/learning-sdk-*-0.0.0.tgz; do npm publish "$f" --access public; done
  ```

  The glob skips `learning-sdk-0.0.0.tgz`, because the unscoped `learning-sdk` exists on npm already.
- **npm**: on npmjs.com, add a trusted publisher to each of the eight packages. Use repository `CopilotKit/learning-sdk`, workflow `publish-release.yml` and environment `npm`.
- **PyPI**: on pypi.org, add a trusted publisher to `learning-sdk`. Use the same repository and workflow and the environment `pypi`.
- **Secret** `DEVOPS_BOT_PRIVATE_KEY`, for the devops-bot GitHub App. **release / create-pr** opens the pull request with that app. A pull request opened with `GITHUB_TOKEN` does not start CI.

Provenance is a signed record of the build. If the repository is public, npm creates it. While the repository is private, the packages publish without provenance.
