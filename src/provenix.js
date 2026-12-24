'use strict'

/** An error answer from Provenix, or none at all. */
class ProvenixError extends Error {
  constructor(message, status) {
    super(message)
    this.status = status
  }
}

const RETRY_STATUS = new Set([429, 502, 503, 504])

function explain(status, body) {
  let code = ''
  let message = ''
  try {
    const parsed = JSON.parse(body)
    code = typeof parsed.error === 'string' ? parsed.error : ''
    message = typeof parsed.message === 'string' ? parsed.message : ''
  } catch {
    /* not JSON: the status says enough */
  }
  const said = [code, message].filter(Boolean).join(': ')
  switch (status) {
    case 401:
      return 'Provenix did not accept the token (401). Check that the `token` input holds a current client token.'
    case 403:
      return `Provenix refused the request (403)${said ? `: ${said}` : ''}.`
    case 404:
      return 'Provenix has no lockfile check at this address (404). Check `registry-url`: it is the registry URL from .npmrc.'
    case 413:
      return 'The lockfiles are larger than Provenix accepts in one check (413).'
    case 400:
      return `Provenix could not read a lockfile (400)${said ? `: ${said}` : ''}.`
    default:
      return `Provenix answered ${status}${said ? `: ${said}` : ''}.`
  }
}

/**
 * checkLockfile asks Provenix which of the versions head installs and base
 * does not an install would get. It retries an answer that says "later"
 * and a request that did not get through.
 */
async function checkLockfile({ registryUrl, token, base, head, format, fetch: fetchFn = fetch, sleep = defaultSleep, attempts = 4 }) {
  const url = `${registryUrl.replace(/\/+$/, '')}/api/v1/clients/me/lockfile/check`
  const body = JSON.stringify({ base_lockfile: base, head_lockfile: head, lockfile_format: format })
  let last
  for (let attempt = 1; attempt <= attempts; attempt++) {
    let res
    try {
      res = await fetchFn(url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          'User-Agent': 'provenix-pr-check',
        },
        body,
        signal: AbortSignal.timeout(120_000),
      })
    } catch (err) {
      last = new ProvenixError(`Could not reach Provenix at ${new URL(url).origin}: ${err.message}`)
      if (attempt < attempts) await sleep(backoff(attempt))
      continue
    }
    if (res.ok) {
      const parsed = await res.json().catch(() => null)
      if (!parsed || !Array.isArray(parsed.versions)) {
        throw new ProvenixError('Provenix answered with something that is not a lockfile check. Check `registry-url`.')
      }
      return parsed
    }
    last = new ProvenixError(explain(res.status, await res.text().catch(() => '')), res.status)
    if (!RETRY_STATUS.has(res.status)) throw last
    if (attempt < attempts) {
      const after = Number(res.headers.get('retry-after'))
      await sleep(Number.isFinite(after) && after > 0 ? Math.min(after, 60) * 1000 : backoff(attempt))
    }
  }
  throw last
}

function backoff(attempt) {
  return 2000 * 2 ** (attempt - 1)
}

function defaultSleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

module.exports = { checkLockfile, ProvenixError }
