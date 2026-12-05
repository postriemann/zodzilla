# Releasing

Releases go out through the Release workflow in GitHub Actions, which you run by hand. It runs every CI check, stages the package on npm, and tags the commit and creates a GitHub release. A staged version isn't public: it goes live once you approve it on npm, with 2FA.

## Each release

1. Bump `version` in `package.json` (say to `0.2.0`), then commit and push to `main`.
2. On GitHub, go to Actions, then Release, then Run workflow, on `main`. Tick dry run first if you want to see what would be published without staging anything.
3. When it goes green, approve the staged version on npmjs.com, under the package's Staged tab, or with `npm stage approve <stage-id>` (`npm stage list zodzilla` shows the ID). npm asks for 2FA.

The workflow stops early if it isn't run on `main`, or if the version in `package.json` already has a tag.
