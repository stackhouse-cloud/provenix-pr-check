'use strict'

// GitHub refuses a check run whose summary is longer than this.
const MAX_SUMMARY = 65535

/**
 * mergeResults joins the answers for several lockfiles into one list of
 * rows, one per package@version, each with the lockfiles that add it.
 */
function mergeResults(results) {
  const byKey = new Map()
  for (const { path, response } of results) {
    for (const row of response.versions || []) {
      const key = `${row.package}@${row.version}`
      const seen = byKey.get(key)
      if (seen) seen.lockfiles.push(path)
      else byKey.set(key, { ...row, lockfiles: [path] })
    }
  }
  return [...byKey.values()].sort(
    (a, b) => compare(a.package, b.package) || compare(a.version, b.version),
  )
}

function compare(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/** True for a version that is only waiting out its quarantine window. */
function releasesOnItsOwn(row) {
  return row.status === 'held' && row.state === 'quarantined' && Boolean(row.quarantine_until)
}

/**
 * conclusion is the check run's conclusion for rows: success when an
 * install would get every one; neutral, if asked for, when all that fail
 * are quarantined and will release on their own; else failure.
 */
function conclusion(rows, quarantined) {
  const failing = rows.filter(r => !r.pass)
  if (failing.length === 0) return 'success'
  if (quarantined === 'neutral' && failing.every(releasesOnItsOwn)) return 'neutral'
  return 'failure'
}

/** code shows untrusted text (a package name, a version) as inline code. */
function code(text) {
  const clean = String(text).replace(/[`|\r\n<>]/g, ' ').trim()
  return clean === '' ? '' : `\`${clean}\``
}

/** plain makes untrusted text safe inside a table cell. */
function plain(text) {
  return String(text)
    .replace(/[\r\n]+/g, ' ')
    .replace(/[\\`*_{}[\]<>()#|!~]/g, c => `\\${c}`)
    .trim()
}

/** link is a markdown link, or nothing unless url is http(s). */
function link(label, url) {
  if (typeof url !== 'string' || !/^https?:\/\/[^\s()<>]+$/.test(url)) return ''
  return `[${label}](${url})`
}

function when(iso) {
  const t = new Date(iso)
  if (Number.isNaN(t.getTime())) return ''
  return t.toISOString().replace('T', ' ').replace(/:\d\d\.\d+Z$/, ' UTC')
}

const DISCOVERY = {
  queued: 'New to Provenix. It is now queued for scanning; run the check again later.',
  deferred: 'New to Provenix. Its scan is waiting for capacity; run the check again later.',
  rate_limited: 'New to Provenix, and a lookup limit was reached before it could be queued. Run the check again later.',
  not_queued: 'New to Provenix, and this check had already looked up its limit of new versions. Run the check again.',
  failed: 'Provenix could not look this version up. Run the check again.',
}

/** What the status means for the person reading the pull request. */
function detail(row) {
  const parts = []
  switch (row.status) {
    case 'held':
      if (row.state === 'quarantined') {
        const until = row.quarantine_until && when(row.quarantine_until)
        parts.push(until ? `Quarantined. Releases ${until}; run the check again after then.` : 'Quarantined.')
      } else {
        const eta = row.estimated_available_at && when(row.estimated_available_at)
        parts.push(eta ? `Being scanned. Expected by ${eta}.` : 'Being scanned.')
      }
      break
    case 'rejected':
      parts.push('Rejected by your workspace. Use another version.')
      break
    case 'revoked':
      parts.push('Approved once, since revoked. Use another version.')
      break
    case 'denied':
      parts.push('Refused by a deny list.')
      break
    case 'pending':
      parts.push(DISCOVERY[row.discovery] || 'New to Provenix. Run the check again later.')
      break
    case 'not_found':
      parts.push('The upstream registry does not have this version.')
      break
    case 'approved':
      break
    default:
      parts.push('Not approved.')
  }
  if (row.message) parts.push(plain(row.message))
  return parts.join(' ')
}

const STATUS_LABEL = {
  approved: 'Approved',
  held: 'Held',
  rejected: 'Rejected',
  revoked: 'Revoked',
  denied: 'Denied',
  pending: 'Pending',
  not_found: 'Not found',
}

function statusLabel(row) {
  return STATUS_LABEL[row.status] || plain(row.status || 'Unknown')
}

function failingRow(row, showLockfile) {
  const score = Number.isFinite(row.score) ? String(row.score) : ''
  const action = row.status === 'not_found' || row.status === 'denied' ? 'View' : 'View or request review'
  const cells = [code(row.package), code(row.version), statusLabel(row), score, detail(row), link(action, row.console_url)]
  if (showLockfile) cells.push(row.lockfiles.map(code).join(', '))
  return `| ${cells.join(' | ')} |`
}

function plural(n, one, many) {
  return n === 1 ? `1 ${one}` : `${n} ${many}`
}

/** title is the check run's one-line result. */
function title(rows, lockfiles) {
  if (lockfiles === 0) return 'No lockfile changes'
  if (rows.length === 0) return 'No new package versions'
  const failing = rows.filter(r => !r.pass).length
  if (failing === 0) return rows.length === 1 ? 'The 1 new version is approved' : `All ${rows.length} new versions are approved`
  return `${failing} of ${plural(rows.length, 'new version', 'new versions')} would not install`
}

/**
 * summary is the check run's markdown: the versions an install would not
 * get in a table, then the approved ones folded away. It never exceeds
 * GitHub's limit: rows are dropped from the end, and it says how many.
 */
function summary(rows, lockfiles, quarantined) {
  const failing = rows.filter(r => !r.pass)
  const passing = rows.filter(r => r.pass)
  const showLockfile = lockfiles.length > 1
  const out = []

  if (lockfiles.length === 0) {
    out.push('This pull request does not change a lockfile, so there is nothing for Provenix to check.')
    return out.join('\n')
  }
  if (rows.length === 0) {
    out.push('This pull request adds no package versions.')
  } else if (failing.length === 0) {
    out.push(`Provenix has approved every package version this pull request adds (${rows.length}). Installs will work after merge.`)
  } else {
    out.push(
      `Provenix would not serve ${plural(failing.length, 'package version', 'package versions')} this pull request adds, so \`npm install\` would fail after merge.`,
    )
    if (conclusion(rows, quarantined) === 'neutral') {
      out.push('', 'Each one is quarantined and will release on its own, so this check is neutral.')
    }
  }

  out.push('', `Lockfiles checked: ${lockfiles.map(code).join(', ')}`)

  if (failing.length > 0) {
    const header = ['Package', 'Version', 'Status', 'Score', 'What happens next', '']
    if (showLockfile) header.push('Lockfile')
    const head = ['', `| ${header.join(' | ')} |`, `|${header.map(() => ' --- ').join('|')}|`]
    const tail = ['', 'A check is not re-run when a version is approved. Re-run this check, or let the scheduled run pick it up.']
    // Leave room for the folded list and the note about dropped rows.
    const budget = MAX_SUMMARY - out.join('\n').length - head.join('\n').length - tail.join('\n').length - 400
    const lines = []
    let used = 0
    for (const row of failing) {
      const line = failingRow(row, showLockfile)
      if (used + line.length + 1 > budget) break
      lines.push(line)
      used += line.length + 1
    }
    out.push(...head, ...lines)
    if (lines.length < failing.length) {
      out.push('', `…and ${failing.length - lines.length} more that would not install. The Provenix console lists them all.`)
    }
    out.push(...tail)
  }

  if (passing.length > 0) {
    const names = []
    let used = out.join('\n').length + 200
    for (const row of passing) {
      const name = code(`${row.package}@${row.version}`)
      if (used + name.length + 2 > MAX_SUMMARY) break
      names.push(name)
      used += name.length + 2
    }
    const more = passing.length - names.length
    out.push(
      '',
      `<details><summary>${plural(passing.length, 'approved version', 'approved versions')}</summary>`,
      '',
      names.join(', ') + (more > 0 ? `, and ${more} more` : ''),
      '',
      '</details>',
    )
  }
  return out.join('\n')
}

module.exports = { MAX_SUMMARY, mergeResults, conclusion, title, summary, detail, code, plain, link }
