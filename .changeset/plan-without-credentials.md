---
"@elmeragroup/internal": patch
---

Release planning no longer hands the publish job's credentials to Changesets. `releaseCheckedCommit` plans a canary by running the consuming checkout's `changeset status` without `GH_TOKEN`, `GITHUB_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_TOKEN`, `ACTIONS_ID_TOKEN_REQUEST_URL`, `NODE_AUTH_TOKEN` or `NPM_TOKEN` in its environment.
