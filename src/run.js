'use strict'

const fs = require('node:fs')
const { github, GitHubError } = require('./github')
const { checkLockfile, ProvenixError } = require('./provenix')
const report = require('./report')

// Lockfile names and the format Provenix should read each as.
const LOCKFILES = {
  'package-lock.json': 'npm',
  'npm-shrinkwrap.json': 'npm',
  'yarn.lock': 'yarn',
  'pnpm-lock.yaml': 'pnpm',
}

const PULL_EVENTS = new Set(['pull_request', 'pull_request_target'])
const SWEEP_EVENTS = new Set(['schedule', 'workflow_dispatch'])

/** A setup problem the person can fix; its message is the whole story. */
class SetupError extends Error {}

function basename(path) {
  return path.slice(path.lastIndexOf('/') + 1)
}

function readInputs(env) {
  const input = name => (env[`INPUT_${name.toUpperCase()}`] || '').trim()
  const quarantined = input('quarantined') || 'fail'
  if (quarantined !== 'fail' && quarantined !== 'neutral') {
    throw new SetupError(`The \`quarantined\` input must be "fail" or "neutral", not "${quarantined}".`)
  }
  const registryUrl = input('registry-url')
  if (!/^https?:\/\/[^\s/]+/.test(registryUrl)) {
    throw new SetupError('Set the `registry-url` input to your Provenix registry URL, as in .npmrc (https://…).')
  }
  const max = Number(input('max-pull-requests') || '50')
  if (!Number.isInteger(max) || max < 1 || max > 1000) {
    throw new SetupError('The `max-pull-requests` input must be a whole number from 1 to 1000.')
  }
  const lockfiles = input('lockfile')
    .split(/[\n,]/)
    .map(p => p.trim().replace(/^\.\//, ''))
    .filter(Boolean)
  for (const path of lockfiles) {
    if (!LOCKFILES[basename(path)]) {
      throw new SetupError(`\`lockfile\` names "${path}", which is not a package-lock.json, npm-shrinkwrap.json, yarn.lock or pnpm-lock.yaml.`)
    }
  }
  return {
    token: input('token'),
    registryUrl,
    quarantined,
    lockfiles,
    checkName: input('check-name') || 'Provenix',
    maxPulls: max,
    githubToken: input('github-token'),
  }
}

/**
 * selectLockfiles picks, from the files a pull request changes, the
 * lockfiles to check: the ones named, or every lockfile outside
 * node_modules. A deleted lockfile adds nothing, so it is left out.
 */
function selectLockfiles(files, named) {
  const picked = []
  for (const file of files) {
    if (file.status === 'removed') continue
    const path = file.filename
    const format = LOCKFILES[basename(path)]
    if (!format) continue
    if (named.length > 0 ? !named.includes(path) : path.split('/').includes('node_modules')) continue
    // A renamed lockfile is compared with the file it was.
    const basePath = file.status === 'renamed' && file.previous_filename ? file.previous_filename : path
    picked.push({ path, basePath, format })
  }
  return picked.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

/** Why there is no token, for the person who has to fix it. */
function missingToken(env, pull, repository) {
  if (env.GITHUB_ACTOR === 'dependabot[bot]' || pull?.user?.login === 'dependabot[bot]') {
    return (
      'The `token` input is empty. Workflows that Dependabot starts can only read Dependabot secrets: ' +
      'add the Provenix token under Settings → Secrets and variables → Dependabot, with the same name as the Actions secret.'
    )
  }
  if (pull?.head?.repo && pull.head.repo.full_name !== repository) {
    return 'The `token` input is empty. Secrets are not given to workflows for pull requests from forks, so Provenix cannot check this one.'
  }
  return 'The `token` input is empty. Pass your Provenix client token, for example `token: ${{ secrets.PROVENIX_TOKEN }}`.'
}

/**
 * checkPull asks Provenix about every lockfile the pull request changes.
 * It returns null when the pull request changes none.
 */
async function checkPull({ gh, pull, inputs, fetch: fetchFn, sleep }) {
  const targets = selectLockfiles(await gh.listPullFiles(pull.number), inputs.lockfiles)
  if (targets.length === 0) return null

  const mergeBase = await gh.mergeBase(pull.base.sha, pull.head.sha)
  const results = []
  for (const target of targets) {
    const [head, base] = await Promise.all([gh.fileAt(target.path, pull.head.sha), gh.fileAt(target.basePath, mergeBase)])
    if (head === '') throw new Error(`Could not read ${target.path} at ${pull.head.sha}.`)
    // The same text installs the same versions: nothing to ask.
    const response =
      head === base
        ? { versions: [] }
        : await checkLockfile({
            registryUrl: inputs.registryUrl,
            token: inputs.token,
            base,
            head,
            format: target.format,
            fetch: fetchFn,
            sleep,
          })
    results.push({ path: target.path, response })
  }
  const rows = report.mergeResults(results)
  return { rows, lockfiles: targets.map(t => t.path) }
}

/** Writes the check run; false when the token is not allowed to. */
async function writeCheck({ gh, inputs, pull, conclusion, title, summary, log }) {
  try {
    await gh.createCheckRun({
      name: inputs.checkName,
      head_sha: pull.head.sha,
      status: 'completed',
      conclusion,
      completed_at: new Date().toISOString(),
      output: { title, summary },
    })
    return true
  } catch (err) {
    if (err instanceof GitHubError && (err.status === 403 || err.status === 404)) {
      log.warning(
        `Could not write the "${inputs.checkName}" check on #${pull.number}: the GitHub token may not write checks ` +
          '(add `permissions: checks: write`; pull requests from forks get a read-only token). The result is in the job summary.',
      )
      return false
    }
    throw err
  }
}

const RANK = { success: 0, neutral: 1, failure: 2 }

/**
 * run is the Action. It returns the process exit code: 0 when every check
 * run was written (the check run carries the verdict), 1 when something
 * went wrong, or when a failing verdict could not be written as a check.
 */
async function run({ env, fetch: fetchFn = fetch, sleep, log = consoleLog }) {
  const inputs = readInputs(env)
  const event = env.GITHUB_EVENT_NAME
  const repository = env.GITHUB_REPOSITORY
  const sweep = SWEEP_EVENTS.has(event)
  if (!sweep && !PULL_EVENTS.has(event)) {
    log.warning(`Provenix checks pull requests; there is nothing to do on a "${event}" event.`)
    return 0
  }
  if (!inputs.githubToken) throw new SetupError('The `github-token` input is empty.')

  const gh = github({ apiUrl: env.GITHUB_API_URL || 'https://api.github.com', token: inputs.githubToken, repository, fetch: fetchFn })
  const payload = JSON.parse(fs.readFileSync(env.GITHUB_EVENT_PATH, 'utf8'))
  const pulls = sweep ? await gh.listOpenPulls(inputs.maxPulls) : [payload.pull_request]

  let worst = 'success'
  let added = 0
  let notPassing = 0
  let exitCode = 0
  const stepSummary = []

  if (!inputs.token) {
    const message = missingToken(env, sweep ? null : pulls[0], repository)
    if (!sweep) {
      await writeCheck({
        gh,
        inputs,
        pull: pulls[0],
        conclusion: 'failure',
        title: 'Provenix is not set up for this pull request',
        summary: message,
        log,
      })
    }
    throw new SetupError(message)
  }

  for (const pull of pulls) {
    let conclusion, title, summary
    try {
      const result = await checkPull({ gh, pull, inputs, fetch: fetchFn, sleep })
      // On a sweep, a pull request that changes no lockfile is left alone.
      if (!result && sweep) continue
      const rows = result ? result.rows : []
      const lockfiles = result ? result.lockfiles : []
      conclusion = report.conclusion(rows, inputs.quarantined)
      title = report.title(rows, lockfiles.length)
      summary = report.summary(rows, lockfiles, inputs.quarantined)
      added += rows.length
      notPassing += rows.filter(r => !r.pass).length
    } catch (err) {
      // Nothing can be said about what an install would get: fail, as the
      // install would if Provenix could not be reached.
      conclusion = 'failure'
      title = 'Provenix could not check this pull request'
      summary = report.plain(err.message)
      exitCode = 1
      log.error(`#${pull.number}: ${err.message}`)
      // A token Provenix refuses is refused for every pull request.
      if (err instanceof ProvenixError && err.status === 401) {
        await writeCheck({ gh, inputs, pull, conclusion, title, summary, log })
        throw new SetupError(err.message)
      }
    }
    const written = await writeCheck({ gh, inputs, pull, conclusion, title, summary, log })
    if (!written && conclusion === 'failure' && !sweep) exitCode = 1
    if (RANK[conclusion] > RANK[worst]) worst = conclusion
    log.info(`#${pull.number}: ${conclusion} — ${title}`)
    stepSummary.push(sweep ? `- #${pull.number}: **${conclusion}** — ${title}` : `## ${inputs.checkName}: ${title}\n\n${summary}`)
  }

  if (sweep && stepSummary.length === 0) stepSummary.push('No open pull request changes a lockfile.')
  if (sweep) stepSummary.unshift(`## ${inputs.checkName}: open pull requests re-checked`, '')
  append(env.GITHUB_STEP_SUMMARY, stepSummary.join('\n') + '\n')
  append(env.GITHUB_OUTPUT, `conclusion=${worst}\nadded=${added}\nnot-passing=${notPassing}\n`)
  return exitCode
}

function append(file, text) {
  if (file) fs.appendFileSync(file, text)
}

/** Workflow commands: the message must not contain a raw line break. */
function command(name, message) {
  const escaped = String(message).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
  process.stdout.write(`::${name}::${escaped}\n`)
}

const consoleLog = {
  info: message => process.stdout.write(`${String(message).replace(/^::/gm, ': :')}\n`),
  warning: message => command('warning', message),
  error: message => command('error', message),
}

module.exports = { run, readInputs, selectLockfiles, missingToken, SetupError, consoleLog }
