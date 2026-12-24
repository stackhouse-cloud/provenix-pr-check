'use strict'

/** An error answer from the GitHub API. */
class GitHubError extends Error {
  constructor(status, method, path, body) {
    super(`GitHub ${method} ${path} answered ${status}${body ? `: ${body.slice(0, 300)}` : ''}`)
    this.status = status
  }
}

/**
 * github is a small client for the REST API: only the calls this Action
 * makes, on the repository it runs in.
 */
function github({ apiUrl, token, repository, fetch: fetchFn = fetch }) {
  const base = `${apiUrl.replace(/\/+$/, '')}/repos/${repository}`

  async function request(method, path, { body, raw = false } = {}) {
    const res = await fetchFn(base + path, {
      method,
      headers: {
        Accept: raw ? 'application/vnd.github.raw+json' : 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'provenix-pr-check',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(60_000),
    })
    if (!res.ok) throw new GitHubError(res.status, method, path, await res.text().catch(() => ''))
    return raw ? res.text() : res.json()
  }

  /** Every page of a list, up to maxPages of 100. */
  async function paginate(path, maxPages) {
    const items = []
    const sep = path.includes('?') ? '&' : '?'
    for (let page = 1; page <= maxPages; page++) {
      const batch = await request('GET', `${path}${sep}per_page=100&page=${page}`)
      items.push(...batch)
      if (batch.length < 100) break
    }
    return items
  }

  return {
    getPull: number => request('GET', `/pulls/${number}`),

    /** Open pull requests, most recently updated first, at most limit. */
    async listOpenPulls(limit) {
      const pulls = await paginate('/pulls?state=open&sort=updated&direction=desc', Math.ceil(limit / 100))
      return pulls.slice(0, limit)
    },

    /** The files a pull request changes (GitHub lists at most 3,000). */
    listPullFiles: number => paginate(`/pulls/${number}/files`, 30),

    /** The commit the pull request branched from, or base when GitHub cannot say. */
    async mergeBase(baseSha, headSha) {
      try {
        const cmp = await request('GET', `/compare/${baseSha}...${headSha}?per_page=1`)
        return cmp.merge_base_commit?.sha || baseSha
      } catch (err) {
        if (err instanceof GitHubError && (err.status === 404 || err.status === 422)) return baseSha
        throw err
      }
    },

    /** A file's text at a commit, or '' when it is not there. */
    async fileAt(path, ref) {
      const encoded = path.split('/').map(encodeURIComponent).join('/')
      try {
        return await request('GET', `/contents/${encoded}?ref=${encodeURIComponent(ref)}`, { raw: true })
      } catch (err) {
        if (err instanceof GitHubError && err.status === 404) return ''
        throw err
      }
    },

    createCheckRun: run => request('POST', '/check-runs', { body: run }),
  }
}

module.exports = { github, GitHubError }
