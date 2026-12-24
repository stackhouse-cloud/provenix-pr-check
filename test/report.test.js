'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const report = require('../src/report')

const approved = { package: 'express', version: '4.19.2', status: 'approved', pass: true, score: 8 }
const quarantined = {
  package: 'left-pad',
  version: '1.3.1',
  status: 'held',
  pass: false,
  state: 'quarantined',
  score: 41,
  quarantine_until: '2026-12-18T09:00:00Z',
  console_url: 'https://console.example.com/packages/left-pad/versions/1.3.1',
}
const scanning = { package: 'chalk', version: '6.0.0', status: 'held', pass: false, state: 'scanning', estimated_available_at: '2026-12-16T09:05:00Z' }
const rejected = { package: 'evil', version: '1.0.0', status: 'rejected', pass: false, score: 3, console_url: 'https://console.example.com/packages/evil/versions/1.0.0' }
const pending = { package: '@acme/ui', version: '2.0.0', status: 'pending', pass: false, discovery: 'queued' }

const rows = list => report.mergeResults([{ path: 'package-lock.json', response: { versions: list } }])

test('conclusion: success only when every row passes', () => {
  assert.equal(report.conclusion([], 'fail'), 'success')
  assert.equal(report.conclusion(rows([approved]), 'fail'), 'success')
  assert.equal(report.conclusion(rows([approved, quarantined]), 'fail'), 'failure')
  assert.equal(report.conclusion(rows([rejected]), 'neutral'), 'failure')
})

test('conclusion: neutral is opt-in and only for versions that release on their own', () => {
  assert.equal(report.conclusion(rows([approved, quarantined]), 'neutral'), 'neutral')
  assert.equal(report.conclusion(rows([quarantined, scanning]), 'neutral'), 'failure')
  assert.equal(report.conclusion(rows([quarantined, pending]), 'neutral'), 'failure')
  assert.equal(report.conclusion(rows([quarantined, rejected]), 'neutral'), 'failure')
  // Quarantined with no release time (a person must decide) still fails.
  assert.equal(report.conclusion(rows([{ ...quarantined, quarantine_until: undefined }]), 'neutral'), 'failure')
})

test('mergeResults: one row per package@version, sorted, with every lockfile that adds it', () => {
  const merged = report.mergeResults([
    { path: 'b/package-lock.json', response: { versions: [quarantined, approved] } },
    { path: 'a/yarn.lock', response: { versions: [approved] } },
    { path: 'c/pnpm-lock.yaml', response: {} },
  ])
  assert.deepEqual(merged.map(r => `${r.package}@${r.version}`), ['express@4.19.2', 'left-pad@1.3.1'])
  assert.deepEqual(merged[0].lockfiles, ['b/package-lock.json', 'a/yarn.lock'])
  assert.deepEqual(merged[1].lockfiles, ['b/package-lock.json'])
})

test('title', () => {
  assert.equal(report.title([], 0), 'No lockfile changes')
  assert.equal(report.title([], 1), 'No new package versions')
  assert.equal(report.title(rows([approved]), 1), 'The 1 new version is approved')
  assert.equal(report.title(rows([approved, { ...approved, package: 'qs' }]), 1), 'All 2 new versions are approved')
  assert.equal(report.title(rows([approved, quarantined, rejected]), 1), '2 of 3 new versions would not install')
  assert.equal(report.title(rows([rejected]), 1), '1 of 1 new version would not install')
})

test('summary: a row per version that would not install, approved ones folded away', () => {
  const md = report.summary(rows([approved, quarantined, scanning, rejected, pending]), ['package-lock.json'], 'fail')
  assert.match(md, /would not serve 4 package versions/)
  assert.match(md, /Lockfiles checked: `package-lock.json`/)
  assert.match(md, /\| Package \| Version \| Status \| Score \| What happens next \| {2}\|/)
  assert.match(md, /\| `left-pad` \| `1\.3\.1` \| Held \| 41 \| Quarantined\. Releases 2026-12-18 09:00 UTC; run the check again after then\. \| \[View or request review\]\(https:\/\/console\.example\.com\/packages\/left-pad\/versions\/1\.3\.1\) \|/)
  assert.match(md, /\| `chalk` \| `6\.0\.0` \| Held \| {2}\| Being scanned\. Expected by 2026-12-16 09:05 UTC\. \| {2}\|/)
  assert.match(md, /\| `evil` \| `1\.0\.0` \| Rejected \| 3 \| Rejected by your workspace\. Use another version\. \|/)
  assert.match(md, /\| `@acme\/ui` \| `2\.0\.0` \| Pending \| {2}\| New to Provenix\. It is now queued for scanning/)
  assert.match(md, /<details><summary>1 approved version<\/summary>\n\n`express@4\.19\.2`\n\n<\/details>/)
  assert.doesNotMatch(md, /Lockfile \|/)
  assert.doesNotMatch(md, /neutral/)
})

test('summary: every other status and discovery outcome has its own words', () => {
  const md = report.summary(
    rows([
      { package: 'a', version: '1.0.0', status: 'revoked', pass: false },
      { package: 'b', version: '1.0.0', status: 'denied', pass: false, message: 'deny list: b', console_url: 'https://c.example/b' },
      { package: 'c', version: '1.0.0', status: 'not_found', pass: false },
      { package: 'd', version: '1.0.0', status: 'pending', pass: false, discovery: 'deferred' },
      { package: 'e', version: '1.0.0', status: 'pending', pass: false, discovery: 'rate_limited' },
      { package: 'f', version: '1.0.0', status: 'pending', pass: false, discovery: 'not_queued' },
      { package: 'g', version: '1.0.0', status: 'pending', pass: false, discovery: 'failed' },
      { package: 'h', version: '1.0.0', status: 'pending', pass: false },
      { package: 'i', version: '1.0.0', status: 'held', pass: false, state: 'quarantined' },
      { package: 'j', version: '1.0.0', status: 'held', pass: false, state: 'detected' },
      { package: 'k', version: '1.0.0', status: 'brand_new_status', pass: false },
      { package: 'l', version: '1.0.0', pass: false },
    ]),
    ['yarn.lock'],
    'fail',
  )
  for (const want of [
    'Revoked | | Approved once, since revoked. Use another version.',
    'Denied | | Refused by a deny list. deny list: b | [View](https://c.example/b)',
    'Not found | | The upstream registry does not have this version.',
    'Its scan is waiting for capacity',
    'a lookup limit was reached',
    'had already looked up its limit of new versions',
    'Provenix could not look this version up',
    '`h` | `1.0.0` | Pending | | New to Provenix. Run the check again later.',
    '`i` | `1.0.0` | Held | | Quarantined. |',
    '`j` | `1.0.0` | Held | | Being scanned. |',
    'brand\\_new\\_status | | Not approved.',
    '`l` | `1.0.0` | Unknown | | Not approved.',
  ]) {
    assert.ok(md.replace(/ +/g, ' ').includes(want), `missing: ${want}\n${md}`)
  }
})

test('summary: neutral says why, and several lockfiles get a column', () => {
  const merged = report.mergeResults([
    { path: 'web/package-lock.json', response: { versions: [quarantined] } },
    { path: 'api/pnpm-lock.yaml', response: { versions: [quarantined, approved] } },
  ])
  const md = report.summary(merged, ['api/pnpm-lock.yaml', 'web/package-lock.json'], 'neutral')
  assert.match(md, /Each one is quarantined and will release on its own, so this check is neutral\./)
  assert.match(md, /\| Lockfile \|/)
  assert.match(md, /\| `web\/package-lock\.json`, `api\/pnpm-lock\.yaml` \|/)
})

test('summary: nothing to check, nothing added, all approved', () => {
  assert.match(report.summary([], [], 'fail'), /does not change a lockfile/)
  const none = report.summary([], ['yarn.lock'], 'fail')
  assert.match(none, /adds no package versions/)
  assert.doesNotMatch(none, /\| Package/)
  const ok = report.summary(rows([approved]), ['yarn.lock'], 'fail')
  assert.match(ok, /approved every package version this pull request adds \(1\)/)
  assert.doesNotMatch(ok, /\| Package/)
})

test('summary: text from a lockfile or the server cannot add markup', () => {
  const md = report.summary(
    rows([
      {
        package: 'x`|<img src=x onerror=alert(1)>\n| injected | row |',
        version: '1.0.0\n## heading',
        status: 'denied',
        pass: false,
        message: '[click](https://evil.example) <script>|\n# big',
        console_url: 'javascript:alert(1)',
      },
      { package: 'y', version: '1.0.0', status: 'rejected', pass: false, console_url: 'https://c.example/y) [x](https://evil.example' },
      { package: 'z`</summary><h1>', version: '2.0.0', status: 'approved', pass: true },
    ]),
    ['yarn.lock'],
    'fail',
  )
  // No raw tag, no link the server did not come from, no script URL.
  assert.doesNotMatch(md, /(?<!\\)<(img|script|h1)|javascript:|\]\(https:\/\/evil/)
  assert.doesNotMatch(md, /^## heading/m)
  assert.doesNotMatch(md, /^# big/m)
  assert.match(md, /\\\[click\\\]\\\(https:\/\/evil\.example\\\)/)
  // The table still has exactly the two failing rows.
  const tableRows = md.split('\n').filter(l => l.startsWith('| `'))
  assert.equal(tableRows.length, 2)
  for (const line of tableRows) assert.equal(line.replace(/\\\|/g, '').split('|').length, 8, line)
})

test('summary: stays under the GitHub limit and says what it dropped', () => {
  const many = []
  for (let i = 0; i < 4000; i++) {
    many.push({ ...quarantined, package: `@scope/package-with-a-long-name-${String(i).padStart(5, '0')}`, version: '1.0.0' })
    many.push({ ...approved, package: `@scope/approved-package-with-a-long-name-${String(i).padStart(5, '0')}`, version: '1.0.0' })
  }
  const md = report.summary(rows(many), ['package-lock.json'], 'fail')
  assert.ok(md.length <= report.MAX_SUMMARY, `summary is ${md.length} characters`)
  assert.match(md, /…and \d+ more that would not install/)
  assert.match(md, /<details><summary>4000 approved versions<\/summary>/)
  assert.match(md, /, and \d+ more\n/)
  assert.match(md, /<\/details>$/)
})

test('link and code helpers', () => {
  assert.equal(report.link('View', 'https://a.example/x'), '[View](https://a.example/x)')
  assert.equal(report.link('View', undefined), '')
  assert.equal(report.link('View', 'ftp://a.example'), '')
  assert.equal(report.code('  '), '')
  assert.equal(report.code('a`b'), '`a b`')
})
