'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { run, readInputs, selectLockfiles, SetupError } = require('../src/run')

const REGISTRY = 'https://npm.example.com'
const API = 'https://api.github.test'

function json(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } })
}

/**
 * world is a fake GitHub and a fake Provenix behind one fetch. Tests fill
 * in pulls, files and lockfile contents, and read back what was asked.
 */
function world({ pulls = {}, files = {}, contents = {}, mergeBases = {}, provenix, checkRunStatus = 201 } = {}) {
  const calls = { provenix: [], checkRuns: [], github: [] }
  async function fetchFn(url, init = {}) {
    const u = new URL(url)
    const method = init.method || 'GET'
    if (u.origin === REGISTRY) {
      assert.equal(u.pathname, '/api/v1/clients/me/lockfile/check')
      assert.equal(method, 'POST')
      const body = JSON.parse(init.body)
      calls.provenix.push({ body, authorization: init.headers.Authorization })
      return provenix(body, calls.provenix.length)
    }
    assert.equal(u.origin, API)
    assert.equal(init.headers.Authorization, 'Bearer gh-token')
    calls.github.push(`${method} ${u.pathname}${u.search}`)
    const rest = u.pathname.replace('/repos/acme/app', '')
    let m
    if (method === 'POST' && rest === '/check-runs') {
      if (checkRunStatus !== 201) return json({ message: 'Resource not accessible by integration' }, checkRunStatus)
      calls.checkRuns.push(JSON.parse(init.body))
      return json({ id: calls.checkRuns.length }, 201)
    }
    if (rest === '/pulls' && u.searchParams.get('state') === 'open') {
      return json(u.searchParams.get('page') === '1' ? Object.values(pulls) : [])
    }
    if ((m = rest.match(/^\/pulls\/(\d+)\/files$/))) {
      return json(u.searchParams.get('page') === '1' ? files[m[1]] || [] : [])
    }
    if ((m = rest.match(/^\/compare\/(.+)\.\.\.(.+)$/))) {
      const base = mergeBases[m[2]]
      return base === undefined ? json({ message: 'Not Found' }, 404) : json({ merge_base_commit: { sha: base } })
    }
    if ((m = rest.match(/^\/contents\/(.+)$/))) {
      assert.equal(init.headers.Accept, 'application/vnd.github.raw+json')
      const text = contents[`${decodeURIComponent(m[1])}@${u.searchParams.get('ref')}`]
      return text === undefined ? json({ message: 'Not Found' }, 404) : new Response(text)
    }
    throw new Error(`unexpected request: ${method} ${url}`)
  }
  return { fetchFn, calls }
}

function pull(number, { head = `head${number}`, base = 'basetip', login = 'dev', fork = false } = {}) {
  return {
    number,
    user: { login },
    head: { sha: head, repo: { full_name: fork ? 'someone/app' : 'acme/app' } },
    base: { sha: base },
  }
}

/** The environment GitHub gives the Action, with temp files for its outputs. */
function environment(t, { event = 'pull_request', payload = {}, inputs = {}, actor = 'dev' } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'provenix-pr-check-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const eventPath = path.join(dir, 'event.json')
  fs.writeFileSync(eventPath, JSON.stringify(payload))
  const env = {
    GITHUB_EVENT_NAME: event,
    GITHUB_EVENT_PATH: eventPath,
    GITHUB_REPOSITORY: 'acme/app',
    GITHUB_API_URL: API,
    GITHUB_ACTOR: actor,
    GITHUB_STEP_SUMMARY: path.join(dir, 'summary.md'),
    GITHUB_OUTPUT: path.join(dir, 'output.txt'),
    INPUT_TOKEN: 'pvx-token',
    'INPUT_REGISTRY-URL': `${REGISTRY}/`,
    'INPUT_GITHUB-TOKEN': 'gh-token',
    INPUT_QUARANTINED: 'fail',
    'INPUT_CHECK-NAME': 'Provenix',
    'INPUT_MAX-PULL-REQUESTS': '50',
  }
  for (const [name, value] of Object.entries(inputs)) env[`INPUT_${name.toUpperCase()}`] = value
  const read = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '')
  return { env, summary: () => read(env.GITHUB_STEP_SUMMARY), output: () => read(env.GITHUB_OUTPUT) }
}

function logger() {
  const lines = []
  return {
    lines,
    info: m => lines.push(`info: ${m}`),
    warning: m => lines.push(`warning: ${m}`),
    error: m => lines.push(`error: ${m}`),
  }
}

const noSleep = async () => {}
const approved = { package: 'express', version: '4.19.2', status: 'approved', pass: true }
const held = { package: 'left-pad', version: '1.3.1', status: 'held', pass: false, state: 'quarantined', quarantine_until: '2026-12-18T09:00:00Z' }
const rejected = { package: 'evil', version: '1.0.0', status: 'rejected', pass: false }

test('pull request: every added version approved → a success check on the head commit', async t => {
  const w = world({
    files: { 7: [{ filename: 'package-lock.json', status: 'modified' }, { filename: 'src/index.js', status: 'modified' }] },
    mergeBases: { head7: 'fork-point' },
    contents: { 'package-lock.json@head7': 'HEAD', 'package-lock.json@fork-point': 'BASE', 'package-lock.json@basetip': 'TIP' },
    provenix: () => json({ verdict: 'pass', added: 1, versions: [approved] }),
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })
  const log = logger()

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log }), 0)

  // The base is the merge base, not the base branch's tip.
  assert.deepEqual(w.calls.provenix, [
    { body: { base_lockfile: 'BASE', head_lockfile: 'HEAD', lockfile_format: 'npm' }, authorization: 'Bearer pvx-token' },
  ])
  assert.equal(w.calls.checkRuns.length, 1)
  const check = w.calls.checkRuns[0]
  assert.equal(check.name, 'Provenix')
  assert.equal(check.head_sha, 'head7')
  assert.equal(check.status, 'completed')
  assert.equal(check.conclusion, 'success')
  assert.equal(check.output.title, 'The 1 new version is approved')
  assert.match(e.summary(), /## Provenix: The 1 new version is approved/)
  assert.equal(e.output(), 'conclusion=success\nadded=1\nnot-passing=0\n')
  assert.deepEqual(log.lines, ['info: #7: success — The 1 new version is approved'])
})

test('pull request: a held version fails the check, and the step still succeeds because the check carries the verdict', async t => {
  const w = world({
    files: { 7: [{ filename: 'yarn.lock', status: 'modified' }] },
    mergeBases: { head7: 'mb' },
    contents: { 'yarn.lock@head7': 'HEAD', 'yarn.lock@mb': 'BASE' },
    provenix: () => json({ verdict: 'fail', versions: [approved, held] }),
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.equal(w.calls.provenix[0].body.lockfile_format, 'yarn')
  assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
  assert.equal(w.calls.checkRuns[0].output.title, '1 of 2 new versions would not install')
  assert.match(w.calls.checkRuns[0].output.summary, /`left-pad` \| `1\.3\.1` \| Held/)
  assert.equal(e.output(), 'conclusion=failure\nadded=2\nnot-passing=1\n')
})

test('quarantined: neutral turns a held-only failure neutral, and nothing else', async t => {
  for (const [versions, want] of [
    [[approved, held], 'neutral'],
    [[held, rejected], 'failure'],
  ]) {
    const w = world({
      files: { 7: [{ filename: 'pnpm-lock.yaml', status: 'modified' }] },
      mergeBases: { head7: 'mb' },
      contents: { 'pnpm-lock.yaml@head7': 'HEAD', 'pnpm-lock.yaml@mb': 'BASE' },
      provenix: () => json({ versions }),
    })
    const e = environment(t, { payload: { pull_request: pull(7) }, inputs: { quarantined: 'neutral' } })
    assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
    assert.equal(w.calls.provenix[0].body.lockfile_format, 'pnpm')
    assert.equal(w.calls.checkRuns[0].conclusion, want)
  }
})

test('pull request with no lockfile change: a success check, and Provenix is not asked', async t => {
  const w = world({ files: { 7: [{ filename: 'README.md', status: 'modified' }] }, provenix: () => assert.fail('asked') })
  const e = environment(t, { payload: { pull_request: pull(7) } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.equal(w.calls.checkRuns[0].conclusion, 'success')
  assert.equal(w.calls.checkRuns[0].output.title, 'No lockfile changes')
  assert.equal(e.output(), 'conclusion=success\nadded=0\nnot-passing=0\n')
})

test('a monorepo: each changed lockfile is checked; a new one has an empty base; an unchanged one is not sent', async t => {
  const w = world({
    files: {
      7: [
        { filename: 'web/package-lock.json', status: 'modified' },
        { filename: 'api/pnpm-lock.yaml', status: 'added' },
        { filename: 'tools/yarn.lock', status: 'renamed', previous_filename: 'old/yarn.lock' },
        { filename: 'docs/yarn.lock', status: 'modified' },
        { filename: 'gone/yarn.lock', status: 'removed' },
        { filename: 'web/node_modules/dep/package-lock.json', status: 'added' },
      ],
    },
    // No merge base known: falls back to the base branch's commit.
    contents: {
      'web/package-lock.json@head7': 'WEB-HEAD',
      'web/package-lock.json@basetip': 'WEB-BASE',
      'api/pnpm-lock.yaml@head7': 'API-HEAD',
      'tools/yarn.lock@head7': 'TOOLS-HEAD',
      'old/yarn.lock@basetip': 'TOOLS-BASE',
      'docs/yarn.lock@head7': 'SAME',
      'docs/yarn.lock@basetip': 'SAME',
    },
    provenix: body => json({ versions: body.head_lockfile === 'WEB-HEAD' ? [held, approved] : [held] }),
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.deepEqual(
    w.calls.provenix.map(c => c.body),
    [
      { base_lockfile: '', head_lockfile: 'API-HEAD', lockfile_format: 'pnpm' },
      { base_lockfile: 'TOOLS-BASE', head_lockfile: 'TOOLS-HEAD', lockfile_format: 'yarn' },
      { base_lockfile: 'WEB-BASE', head_lockfile: 'WEB-HEAD', lockfile_format: 'npm' },
    ],
  )
  const { summary } = w.calls.checkRuns[0].output
  assert.match(summary, /Lockfiles checked: `api\/pnpm-lock\.yaml`, `docs\/yarn\.lock`, `tools\/yarn\.lock`, `web\/package-lock\.json`/)
  assert.match(summary, /`api\/pnpm-lock\.yaml`, `tools\/yarn\.lock`, `web\/package-lock\.json` \|/)
  assert.equal(e.output(), 'conclusion=failure\nadded=2\nnot-passing=1\n')
})

test('the lockfile input limits the check to the named paths', async t => {
  const w = world({
    files: { 7: [{ filename: 'web/package-lock.json', status: 'modified' }, { filename: 'api/package-lock.json', status: 'modified' }] },
    mergeBases: { head7: 'mb' },
    contents: { 'api/package-lock.json@head7': 'H', 'api/package-lock.json@mb': 'B' },
    provenix: () => json({ versions: [] }),
  })
  const e = environment(t, { payload: { pull_request: pull(7) }, inputs: { lockfile: './api/package-lock.json, other/yarn.lock' } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.equal(w.calls.provenix.length, 1)
  assert.equal(w.calls.checkRuns[0].output.title, 'No new package versions')
})

test('a read-only GitHub token: the result goes to the job summary and a failing verdict fails the step', async t => {
  for (const [versions, wantExit] of [
    [[held], 1],
    [[approved], 0],
  ]) {
    const w = world({
      checkRunStatus: 403,
      files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
      mergeBases: { head7: 'mb' },
      contents: { 'package-lock.json@head7': 'H', 'package-lock.json@mb': 'B' },
      provenix: () => json({ versions }),
    })
    const e = environment(t, { payload: { pull_request: pull(7, { fork: true }) } })
    const log = logger()

    assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log }), wantExit)
    assert.equal(w.calls.checkRuns.length, 0)
    assert.match(log.lines[0], /^warning: Could not write the "Provenix" check on #7/)
    assert.match(e.summary(), /## Provenix: /)
  }
})

test('no Provenix token: says how to fix it, for Dependabot, forks and everyone else', async t => {
  const cases = [
    [{ actor: 'dependabot[bot]' }, pull(7), /Dependabot secrets/],
    [{}, pull(7, { login: 'dependabot[bot]' }), /Dependabot secrets/],
    [{}, pull(7, { fork: true }), /pull requests from forks/],
    [{}, pull(7), /secrets\.PROVENIX_TOKEN/],
  ]
  for (const [opts, pr, want] of cases) {
    const w = world({ provenix: () => assert.fail('asked') })
    const e = environment(t, { ...opts, payload: { pull_request: pr }, inputs: { token: '' } })
    await assert.rejects(run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), err => err instanceof SetupError && want.test(err.message))
    // The pull request gets a failed check that says the same.
    assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
    assert.equal(w.calls.checkRuns[0].output.title, 'Provenix is not set up for this pull request')
    assert.match(w.calls.checkRuns[0].output.summary, want)
  }
  // On a schedule there is no pull request to mark.
  const w = world({ pulls: { 1: pull(1) }, provenix: () => assert.fail('asked') })
  const e = environment(t, { event: 'schedule', inputs: { token: '' } })
  await assert.rejects(run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), /`token` input is empty/)
  assert.equal(w.calls.checkRuns.length, 0)
})

test('Provenix unavailable: retried, then answered', async t => {
  const slept = []
  const w = world({
    files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
    mergeBases: { head7: 'mb' },
    contents: { 'package-lock.json@head7': 'H', 'package-lock.json@mb': 'B' },
    provenix: (_body, n) => {
      if (n === 1) return json({ error: 'unavailable' }, 503, { 'retry-after': '3' })
      if (n === 2) throw new TypeError('fetch failed')
      if (n === 3) return json({ error: 'rate_limited' }, 429)
      return json({ versions: [approved] })
    },
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: async ms => slept.push(ms), log: logger() }), 0)
  assert.equal(w.calls.provenix.length, 4)
  assert.deepEqual(slept, [3000, 4000, 8000])
  assert.equal(w.calls.checkRuns[0].conclusion, 'success')
})

test('Provenix stays down: a failed check that says so, and a failed step', async t => {
  const w = world({
    files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
    mergeBases: { head7: 'mb' },
    contents: { 'package-lock.json@head7': 'H', 'package-lock.json@mb': 'B' },
    provenix: () => json({ error: 'catalogue_unavailable', message: 'try later' }, 503),
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })
  const log = logger()

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log }), 1)
  assert.equal(w.calls.provenix.length, 4)
  assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
  assert.equal(w.calls.checkRuns[0].output.title, 'Provenix could not check this pull request')
  assert.match(w.calls.checkRuns[0].output.summary, /Provenix answered 503: catalogue\\_unavailable: try later/)
  assert.match(log.lines[0], /^error: #7: Provenix answered 503/)
})

test('Provenix errors that a retry cannot fix are not retried, and each says what to check', async t => {
  const cases = [
    [401, {}, /did not accept the token/],
    [403, { error: 'forbidden' }, /refused the request \(403\): forbidden/],
    [404, {}, /Check `registry-url`/],
    [413, {}, /larger than Provenix accepts/],
    [400, { error: 'invalid_lockfile', message: 'head_lockfile: bad' }, /could not read a lockfile \(400\): invalid_lockfile: head_lockfile: bad/],
    [500, 'oops', /Provenix answered 500\./],
  ]
  for (const [status, body, want] of cases) {
    const w = world({
      files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
      mergeBases: { head7: 'mb' },
      contents: { 'package-lock.json@head7': 'H', 'package-lock.json@mb': 'B' },
      provenix: () => (typeof body === 'string' ? new Response(body, { status }) : json(body, status)),
    })
    const e = environment(t, { payload: { pull_request: pull(7) } })
    const log = logger()
    const result = run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log })
    if (status === 401) await assert.rejects(result, err => err instanceof SetupError && want.test(err.message))
    else assert.equal(await result, 1)
    assert.equal(w.calls.provenix.length, 1, `status ${status} was retried`)
    assert.equal(w.calls.checkRuns.length, 1)
    assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
    assert.match(log.lines[0], want)
  }
})

test('an answer that is not a lockfile check is an error, not a pass', async t => {
  for (const answer of [() => json({ ok: true }), () => new Response('<html>', { status: 200 })]) {
    const w = world({
      files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
      mergeBases: { head7: 'mb' },
      contents: { 'package-lock.json@head7': 'H', 'package-lock.json@mb': 'B' },
      provenix: answer,
    })
    const e = environment(t, { payload: { pull_request: pull(7) } })
    assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 1)
    assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
    assert.match(w.calls.checkRuns[0].output.summary, /not a lockfile check/)
  }
})

test('a head lockfile that cannot be read is an error, not a pass', async t => {
  const w = world({
    files: { 7: [{ filename: 'package-lock.json', status: 'modified' }] },
    mergeBases: { head7: 'mb' },
    contents: { 'package-lock.json@mb': 'B' },
    provenix: () => assert.fail('asked'),
  })
  const e = environment(t, { payload: { pull_request: pull(7) } })
  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 1)
  assert.equal(w.calls.checkRuns[0].conclusion, 'failure')
})

test('schedule: re-checks open pull requests that change a lockfile, leaves the rest alone, and never fails on a verdict', async t => {
  const w = world({
    pulls: { 1: pull(1), 2: pull(2), 3: pull(3) },
    files: {
      1: [{ filename: 'package-lock.json', status: 'modified' }],
      2: [{ filename: 'README.md', status: 'modified' }],
      3: [{ filename: 'package-lock.json', status: 'modified' }],
    },
    mergeBases: { head1: 'mb', head3: 'mb' },
    contents: { 'package-lock.json@head1': 'H1', 'package-lock.json@head3': 'H3', 'package-lock.json@mb': 'B' },
    provenix: body => json({ versions: body.head_lockfile === 'H1' ? [held] : [approved] }),
  })
  const e = environment(t, { event: 'schedule', payload: { schedule: '0 * * * *' } })

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.deepEqual(w.calls.checkRuns.map(c => [c.head_sha, c.conclusion]), [['head1', 'failure'], ['head3', 'success']])
  assert.equal(
    e.summary(),
    '## Provenix: open pull requests re-checked\n\n- #1: **failure** — 1 of 1 new version would not install\n- #3: **success** — The 1 new version is approved\n',
  )
  assert.equal(e.output(), 'conclusion=failure\nadded=2\nnot-passing=1\n')
})

test('workflow_dispatch: honours max-pull-requests; one broken pull request does not stop the others', async t => {
  const w = world({
    pulls: { 1: pull(1), 2: pull(2), 3: pull(3) },
    files: { 1: [{ filename: 'package-lock.json', status: 'modified' }], 2: [{ filename: 'package-lock.json', status: 'modified' }] },
    mergeBases: { head1: 'mb', head2: 'mb' },
    contents: { 'package-lock.json@head2': 'H2', 'package-lock.json@mb': 'B' },
    provenix: () => json({ versions: [approved] }),
  })
  const e = environment(t, { event: 'workflow_dispatch', inputs: { 'max-pull-requests': '2' } })
  const log = logger()

  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log }), 1)
  assert.deepEqual(w.calls.checkRuns.map(c => [c.head_sha, c.conclusion]), [['head1', 'failure'], ['head2', 'success']])
  assert.ok(!w.calls.github.some(c => c.includes('/pulls/3/')), 'pull request 3 is past the limit')
  assert.match(log.lines[0], /^error: #1: Could not read package-lock\.json/)
})

test('schedule with nothing to check says so', async t => {
  const w = world({ pulls: {}, provenix: () => assert.fail('asked') })
  const e = environment(t, { event: 'schedule' })
  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), 0)
  assert.match(e.summary(), /No open pull request changes a lockfile\./)
})

test('other events do nothing', async t => {
  const w = world({ provenix: () => assert.fail('asked') })
  const e = environment(t, { event: 'push' })
  const log = logger()
  assert.equal(await run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log }), 0)
  assert.deepEqual(w.calls.github, [])
  assert.match(log.lines[0], /nothing to do on a "push" event/)
})

test('a GitHub failure that is not about permissions stops the run', async t => {
  const w = world({ checkRunStatus: 500, files: { 7: [] }, provenix: () => assert.fail('asked') })
  const e = environment(t, { payload: { pull_request: pull(7) } })
  await assert.rejects(run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), /GitHub POST \/check-runs answered 500/)
})

test('readInputs: defaults and what it refuses', () => {
  const base = { INPUT_TOKEN: ' t ', 'INPUT_REGISTRY-URL': 'https://npm.example.com', 'INPUT_GITHUB-TOKEN': 'g' }
  assert.deepEqual(readInputs(base), {
    token: 't',
    registryUrl: 'https://npm.example.com',
    quarantined: 'fail',
    lockfiles: [],
    checkName: 'Provenix',
    maxPulls: 50,
    githubToken: 'g',
  })
  assert.deepEqual(readInputs({ ...base, INPUT_LOCKFILE: 'a/yarn.lock\n./pnpm-lock.yaml,, b/npm-shrinkwrap.json' }).lockfiles, [
    'a/yarn.lock',
    'pnpm-lock.yaml',
    'b/npm-shrinkwrap.json',
  ])
  assert.throws(() => readInputs({ ...base, INPUT_QUARANTINED: 'pass' }), /must be "fail" or "neutral"/)
  assert.throws(() => readInputs({ ...base, 'INPUT_REGISTRY-URL': '' }), /registry-url/)
  assert.throws(() => readInputs({ ...base, 'INPUT_REGISTRY-URL': 'npm.example.com' }), /registry-url/)
  assert.throws(() => readInputs({ ...base, 'INPUT_MAX-PULL-REQUESTS': '0' }), /max-pull-requests/)
  assert.throws(() => readInputs({ ...base, 'INPUT_MAX-PULL-REQUESTS': 'lots' }), /max-pull-requests/)
  assert.throws(() => readInputs({ ...base, INPUT_LOCKFILE: 'package.json' }), /not a package-lock\.json/)
})

test('the github-token input is required', async t => {
  const w = world({ provenix: () => assert.fail('asked') })
  const e = environment(t, { payload: { pull_request: pull(7) }, inputs: { 'github-token': '' } })
  await assert.rejects(run({ env: e.env, fetch: w.fetchFn, sleep: noSleep, log: logger() }), /`github-token` input is empty/)
})

test('selectLockfiles: order, formats and what is left out', () => {
  const files = [
    { filename: 'z/yarn.lock', status: 'modified' },
    { filename: 'a/npm-shrinkwrap.json', status: 'added' },
    { filename: 'node_modules/x/yarn.lock', status: 'added' },
    { filename: 'my-yarn.lock', status: 'added' },
    { filename: 'package.json', status: 'modified' },
  ]
  assert.deepEqual(selectLockfiles(files, []), [
    { path: 'a/npm-shrinkwrap.json', basePath: 'a/npm-shrinkwrap.json', format: 'npm' },
    { path: 'z/yarn.lock', basePath: 'z/yarn.lock', format: 'yarn' },
  ])
  // Named explicitly, a lockfile under node_modules is checked.
  assert.deepEqual(selectLockfiles(files, ['node_modules/x/yarn.lock']), [
    { path: 'node_modules/x/yarn.lock', basePath: 'node_modules/x/yarn.lock', format: 'yarn' },
  ])
})
