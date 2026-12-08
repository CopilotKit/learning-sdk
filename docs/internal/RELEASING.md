# Releasing

This repository uses the same release process as CopilotKit/CopilotKit. Every package releases at one version:

| Registry | Package |
| --- | --- |
| npm | `learning-sdk`, `@learning-sdk/core`, `@learning-sdk/atif`, `@learning-sdk/browser`, `@learning-sdk/server`, `@learning-sdk/react`, `@learning-sdk/vue`, `@learning-sdk/angular` |
| PyPI | `learning-sdk` |

Publishing uses trusted publishing (the registry accepts a short-lived GitHub Actions OIDC token). No npm or PyPI token exists.

## Release a version

1. In GitHub Actions, run **release / create-pr** on `main`. Pick `patch`, `minor` or `major`.
2. The workflow opens the pull request `chore: release vX.Y.Z` from `release/publish/vX.Y.Z`.
3. Edit the new `CHANGELOG.md` section on that branch. The workflow drafts it from commit subjects. The section becomes the GitHub Release body.
4. When CI is green, merge the pull request.
5. **release / publish** runs. It checks and packs the packages, publishes them to npm and PyPI, then creates the tag `vX.Y.Z` and the GitHub Release.

If step 5 fails, fix the cause. Then run **release / publish** on `main` with `mode: stable` and `dry_run` off. The run skips every package that the registry already has.

## Publish a canary

Run **release / publish** on any branch with `mode: prerelease` and `dry_run` off. It publishes `<next patch>-canary.<run>.g<commit>` to npm with the `canary` tag. A canary does not go to PyPI and gets no tag or GitHub Release.

```sh
npm install learning-sdk@canary
```

## One-time setup

The workflows need these settings. If a setting changes, publishing stops until the record matches again.

- **GitHub environments** `npm` and `pypi` in this repository. Limit `pypi` to `main`. Allow `npm` on all branches, because canaries come from feature branches.
- **npm**: on npmjs.com, add a trusted publisher to each of the eight packages. Use repository `CopilotKit/learning-sdk`, workflow `publish-release.yml` and environment `npm`.
- **PyPI**: on pypi.org, add a trusted publisher to `learning-sdk`. Use the same repository and workflow and the environment `pypi`.
- **Secret** `DEVOPS_BOT_PRIVATE_KEY`, for the devops-bot GitHub App. **release / create-pr** opens the pull request with that app. A pull request opened with `GITHUB_TOKEN` does not start CI.

Provenance is a signed record of the build. If the repository is public, npm creates it. While the repository is private, the packages publish without provenance.
