# Provenix pull request check

A GitHub Action that tells you, on the pull request, which package versions [Provenix](https://docs.provenix.cloud/) would not serve — before `npm install` fails with a `451` after merge.

When a pull request changes a lockfile, the Action asks your Provenix registry about every package version the change adds and writes a **Provenix** check:

- **Pass** when every added version is approved.
- **Fail** when any is quarantined, still being scanned, rejected, revoked, denied or unknown. The check lists each one with its score, what happens next and a link to it in the Provenix console, where you can request a review.

It works with `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock` (classic and Berry) and `pnpm-lock.yaml`, anywhere in the repository. It is aimed at Renovate and Dependabot pull requests, and works for any other.

## Setup

1. **Add your Provenix client token as a secret**, named `PROVENIX_TOKEN`. It is the token in your `.npmrc`. Add it in two places:
   - **Settings → Secrets and variables → Actions**
   - **Settings → Secrets and variables → Dependabot**

   The second one matters. Workflows that Dependabot starts can only read Dependabot secrets. Without it, the check fails on exactly the pull requests it is there for.

2. **Add the workflow**, `.github/workflows/provenix.yml`:

   ```yaml
   name: Provenix

   on:
     pull_request:
     # Optional: re-check open pull requests every hour, so a check turns
     # green once a held version is approved or its quarantine ends.
     schedule:
       - cron: "17 * * * *"

   permissions:
     checks: write
     contents: read
     pull-requests: read

   jobs:
     provenix:
       runs-on: ubuntu-latest
       steps:
         - uses: stackhouse-cloud/provenix-pr-check@v1
           with:
             token: ${{ secrets.PROVENIX_TOKEN }}
             registry-url: https://npm.example.com # your Provenix registry, as in .npmrc
   ```

   No checkout step is needed. The Action reads the lockfiles through the GitHub API.

3. **Optional: make it required.** In your branch protection rule or ruleset, require the status check named **Provenix**.

## How it behaves

**What is compared.** The lockfile at the pull request's head against the lockfile at the commit the branch started from (the merge base). Only versions the pull request itself adds are reported, even when the branch is behind its base.

**What Provenix does with the request.** It stores nothing about your client and raises no alerts. A version Provenix has never seen is queued for scanning, exactly as a first install would queue it, so its quarantine window starts when the pull request opens, not when CI first fails. Those versions show as **Pending**.

**Re-checks.** A check does not change by itself when a version is approved later. Re-run the check, push to the pull request, or add the `schedule:` trigger above. On a schedule (or `workflow_dispatch`) the Action re-checks every open pull request that changes a lockfile and writes a fresh **Provenix** check on each. Scheduled workflows run from the default branch.

**The check and the job.** The verdict is on the **Provenix** check, not on the workflow job. The job succeeds once the check is written, so that a later re-check can turn the same check green. Require **Provenix**, not the job.

**Pull requests from forks.** GitHub gives them no secrets and a read-only token, so Provenix cannot be asked and the check cannot be written. The job fails and says why.

**If Provenix cannot be reached**, the Action retries, then fails the check. An install would fail too.

## Inputs

| Input | Default | |
|---|---|---|
| `token` | required | A Provenix client token. |
| `registry-url` | required | Your Provenix registry URL, as in `.npmrc`. |
| `quarantined` | `fail` | `neutral` makes the check neutral, not failed, when every version that would not install is quarantined and will release on its own. Anything else still fails. |
| `lockfile` | every changed lockfile | Paths to check, one per line or comma-separated. |
| `check-name` | `Provenix` | The name of the check run. |
| `max-pull-requests` | `50` | On a schedule, the most open pull requests to re-check in one run, most recently updated first. |
| `github-token` | `${{ github.token }}` | Reads the pull request and writes the check. Needs `checks: write`, `contents: read` and `pull-requests: read`. |

## Outputs

| Output | |
|---|---|
| `conclusion` | `success`, `failure` or `neutral`. On a schedule, the worst of the pull requests checked. |
| `added` | How many package versions the pull request adds. |
| `not-passing` | How many of them an install would not get. |

## Fewer failing pull requests

Renovate and Dependabot can wait before proposing a new version. In the Provenix console, **Settings → Policies → Renovate and Dependabot** gives you the `minimumReleaseAge` and `cooldown` settings that match your workspace's quarantine windows.

## Development

The Action has no dependencies and no build step: what is in `src/` is what runs.

```bash
node --test
```

## Licence

[MIT](LICENSE)
