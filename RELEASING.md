# Releasing

Releases go out through the Release workflow in GitHub Actions, which you run by hand. It runs every CI check, stages the package on npm, and tags the commit and creates a GitHub release. A staged version isn't public: it goes live once you approve it on npm, with 2FA.

## Each release

1. Bump `version` in `package.json` (say to `0.2.0`), then commit and push to `main`.
2. On GitHub, go to Actions, then Release, then Run workflow, on `main`. Tick dry run first if you want to see what would be published without staging anything.
3. When it goes green, approve the staged version on npmjs.com, under the package's Staged tab, or with `npm stage approve <stage-id>` (`npm stage list zodzilla` shows the ID). npm asks for 2FA.

The workflow stops early if it isn't run on `main`, or if the version in `package.json` already has a tag.

## Before the first release

npm can only use trusted publishing for a package that already exists, so the first release authenticates with a token instead.

1. On npmjs.com, create a granular access token with read and write access to packages, without "bypass 2FA", and with a short expiry. Without bypass it can stage a release but never publish one, so it's no use to anyone who gets hold of it.
2. Add it to the repo as an Actions secret called `NPM_TOKEN`, under Settings, then Secrets and variables, then Actions.
3. Release `0.1.0` as above.
4. Once it's approved and live, set up trusted publishing: on npmjs.com, open zodzilla's Settings, then Trusted publishing, and add GitHub Actions with user `postriemann`, repository `zodzilla` and workflow `release.yml`. Allow it to stage publish.
5. Delete the `NPM_TOKEN` secret, and the token on npmjs.com. From then on the workflow authenticates with trusted publishing.
