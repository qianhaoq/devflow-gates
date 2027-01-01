// Trusted default-branch job. No checkout of plugin files, no shell, no
// opener token. A branch name or a PR description never authorizes a write.
import { setTimeout as delay } from 'node:timers/promises'
import { host } from './policy.mjs'
import {
  bot,
  branch,
  pending,
  publication,
  publicationDigest,
  publisher,
  registry,
  repositories,
  sha,
  website,
} from './watch-policy.mjs'

const required = {
  [website]: [
    'ci / Build & Test',
    'ci / Secret Scan',
    'codex / Codex Review Gate',
    'e2e',
    'External PR Guard',
    'Antigravity Review (Optional)',
    'Custom LLM Review (Optional)',
  ],
  'qianhaoq/qh-dsh-dota-coach': ['linux-x64', 'windows-x64', 'darwin-arm64', 'darwin-x64', 'browser'],
  'qianhaoq/qh-dsh-weixin': ['ubuntu-latest', 'windows-latest'].flatMap((os) =>
    [24, 26].map((node) => `check (${os}, ${node})`),
  ),
  'qianhaoq/MangaBabel': [],
}

function workflowFor(repo, name) {
  if (name === 'dsh / DSH compatibility') return 'dsh-compat'
  if (repo !== website || name.startsWith('ci / ')) return 'ci'
  if (name === 'e2e') return 'e2e'
  if (name === 'Antigravity Review (Optional)') return 'antigravity-review'
  if (name === 'Custom LLM Review (Optional)') return 'ai-review'
  // External PR Guard is a check-run, Codex uses pull_request_target.
  return null
}
const inactive = new Set(['codex / Codex Gate Refresh', 'codex', 'codex-refresh'])

function guard(ok, reason = 'pr-identity') {
  if (!ok) throw Object.assign(new Error('DSH integration stopped: ' + reason), { reason })
}

function sameRepo(r, repo) {
  return r?.id === repositories[repo].id && r.full_name === repo && r.owner?.id === 12046046
}

const actor = (user) => user?.login === bot && user.type === 'Bot' && user.id === 41898282
const codex = 'chatgpt-codex-connector[bot]'

function identity(pr, { repo, number, base, head, selected }) {
  const stamp = publication(pr)
  guard(
    stamp &&
      pr.number === number &&
      pr.state === 'open' &&
      pr.merged === false &&
      publisher(repo, pr.user) &&
      sameRepo(pr.head.repo, repo) &&
      sameRepo(pr.base.repo, repo) &&
      pr.head.ref === branch(selected.version) &&
      pr.base.ref === 'main' &&
      pr.head.sha === head &&
      pr.base.sha === base &&
      pr.commits === 1 &&
      pr.mergeable !== false &&
      pr.auto_merge == null,
  )
  guard(
    pr.draft === false &&
      Array.isArray(pr.labels) &&
      !pr.labels.some((l) => ['no-auto-merge', 'skip-codex-gate'].includes(l.name.toLowerCase())) &&
      !pr.body.includes('<!-- dsh-review-required -->'),
    'pr-review',
  )
  return publicationDigest(repo, base, pr, selected)
}

// On a later scheduled run, recover only the digest recorded by Actions
// after the original publisher returned the PR number and verified its head.
// No artifact, ref or comment written by a PR can supply this evidence.
async function originalRun(api, pr, { repo, base }, proof) {
  const { id, attempt } = publication(pr)
  const uri = `actions/runs/${id}/attempts/${attempt}`
  const run = await api(uri)
  guard(
    run.id === Number(id) &&
      run.run_attempt === Number(attempt) &&
      ['schedule', 'workflow_dispatch'].includes(run.event) &&
      run.path === '.github/workflows/dsh-update.yml' &&
      run.head_branch === 'main' &&
      run.head_sha === base &&
      sameRepo(run.repository, repo) &&
      sameRepo(run.head_repository, repo),
  )
  const result = await api(uri + '/jobs?per_page=100')
  guard(
    result.total_count === result.jobs.length &&
      ['publish', 'candidate'].every((name) =>
        result.jobs.some(
          (j) => j.name === 'watch / ' + name && j.head_sha === base && j.conclusion === 'success',
        ),
      ) &&
      result.jobs.some((j) => j.name === 'watch / integrate ' + proof && j.head_sha === base),
  )
}

export function checksReady(repo, head, checks, status, runs, ref) {
  const needed = new Set(['dsh / DSH compatibility', ...required[repo]])
  guard(
    checks.total_count === checks.check_runs.length &&
      status.sha === head &&
      status.total_count === status.statuses.length &&
      runs.total_count === runs.workflow_runs.length,
    'pr-checks',
  )
  const sources = new Map()
  let waiting = false
  for (const run of runs.workflow_runs) {
    guard(
      run.head_sha === head &&
        run.event === 'pull_request' &&
        sameRepo(run.head_repository, repo) &&
        run.head_branch === ref &&
        Number.isSafeInteger(run.id),
      'pr-checks',
    )
    if (run.status !== 'completed') waiting = true
    else {
      guard(run.conclusion === 'success', 'pr-checks')
      sources.set(run.id, run.path)
    }
  }
  for (const check of checks.check_runs) {
    guard(check.head_sha === head, 'pr-checks')
    if (check.status !== 'completed') {
      waiting = true
      continue
    }
    if (check.name === 'dsh / DSH compatibility' || required[repo].includes(check.name)) {
      guard(
        check.app?.id === 15368 && check.app.slug === 'github-actions' && check.conclusion === 'success',
        'pr-checks',
      )
      const expected = workflowFor(repo, check.name)
      if (!expected) needed.delete(check.name)
      else {
        // A same-named push or dispatch cannot stand in for a PR workflow.
        const prefix = `https://github.com/${repo}/actions/runs/`
        const id =
          check.details_url?.startsWith(prefix) && check.details_url.slice(prefix.length).split('/job/')[0]
        if (sources.get(Number(id)) === `.github/workflows/${expected}.yml`) needed.delete(check.name)
      }
    } else {
      // Irrelevant jobs (e.g. Codex Refresh on opened) are routinely skipped.
      guard(
        check.conclusion === 'success' ||
          (repo === website &&
            check.conclusion === 'skipped' &&
            inactive.has(check.name) &&
            check.app?.id === 15368 &&
            check.app.slug === 'github-actions'),
        'pr-checks',
      )
    }
  }
  for (const item of status.statuses) {
    if (item.state === 'pending') waiting = true
    else guard(item.state === 'success', 'pr-checks')
  }
  return !waiting && needed.size === 0
}

const reviewQuery = `query($repo:String!, $number:Int!) {
  repository(owner:"qianhaoq", name:$repo) {
    pullRequest(number:$number) {
      headRefOid baseRefOid isDraft state reviewDecision
      latestReviews(first:100) { pageInfo { hasNextPage } nodes { state } }
      reviewThreads(first:100) {
        pageInfo { hasNextPage }
        nodes { isResolved comments(first:20) { pageInfo { hasNextPage } nodes { author { login } body } } }
      }
    }
  }
}`
function nonBlocking(thread, repo) {
  if (thread.isResolved === true) return true
  const comments = thread.comments
  const first = comments?.nodes?.[0]
  return (
    repo === website &&
    thread.isResolved === false &&
    comments?.pageInfo?.hasNextPage === false &&
    [codex, 'chatgpt-codex-connector'].includes(first?.author?.login) &&
    /!\[P2 Badge\]/.test(first.body) &&
    comments.nodes.every((c) => !/!\[P[01] Badge\]/.test(c.body))
  )
}

export function reviewsReady(state, { repo, head, base }, comments) {
  guard(
    state?.headRefOid === head &&
      state.baseRefOid === base &&
      state.state === 'OPEN' &&
      state.isDraft === false,
  )
  const { latestReviews: reviews, reviewThreads: threads } = state
  guard(
    reviews?.pageInfo?.hasNextPage === false &&
      threads?.pageInfo?.hasNextPage === false &&
      (state.reviewDecision === null || ['REVIEW_REQUIRED', 'APPROVED'].includes(state.reviewDecision)) &&
      reviews.nodes.every((r) => ['APPROVED', 'COMMENTED', 'DISMISSED'].includes(r.state)) &&
      threads.nodes.every((t) => nonBlocking(t, repo)),
    'pr-review',
  )
  if (repo !== website) return true
  const summaries = comments.filter(
    (c) =>
      c.user?.login === codex &&
      c.user.id === 199175422 &&
      c.user.type === 'Bot' &&
      c.body?.startsWith('<!-- codex-pull-request-review-summary -->'),
  )
  if (summaries.length !== 1) return false
  const match = summaries[0].body.match(/<!-- codex-review-state:v1 (\{[^\n]+\}) -->/)
  if (!match) return false
  const review = JSON.parse(match[1]).code_review
  return (
    review?.commit_sha === head &&
    review.status === 'completed' &&
    typeof review.has_any_findings === 'boolean' &&
    (review.has_unresolved_findings === false ||
      (review.has_unresolved_findings === true &&
        review.has_any_findings &&
        threads.nodes.some((t) => t.isResolved === false)))
  )
}

async function latest(selected, provider) {
  const tags = await provider.tags()
  guard(tags.latest === selected.version)
  const meta = await provider.version(host, selected.version)
  guard(
    meta.name === host && meta.version === selected.version && meta.dist?.integrity === selected.integrity,
  )
}

export async function integrate(git, ticket, { provider = registry, sleep = delay, polls = 80 } = {}) {
  const { repo, base, head, number, selected } = ticket
  guard(
    Object.hasOwn(required, repo) &&
      Number.isSafeInteger(number) &&
      number > 0 &&
      sha(base) &&
      sha(head) &&
      base !== head &&
      /^\d+\.\d+\.\d+(?:-rc\.\d+)?$/.test(selected.version),
  )
  const { api, graphql } = git
  const path = 'pulls/' + number
  const original = await api(path)
  const digest = identity(original, ticket)
  if (ticket.proof) guard(digest === ticket.proof)
  else await originalRun(api, original, ticket, digest)
  const commit = await api('commits/' + head)
  guard(
    commit.sha === head &&
      commit.parents?.length === 1 &&
      commit.parents[0].sha === base &&
      actor(commit.author) &&
      commit.commit.message === 'chore(dsh): adapt plugin to ' + selected.version,
  )
  const receipt = 'DSH automated approval for ' + head + ' · ' + digest
  const check = async () => {
    const [checks, status, runs] = await Promise.all([
      api(`commits/${head}/check-runs?filter=latest&per_page=100`),
      api(`commits/${head}/status?per_page=100`),
      api(`actions/runs?event=pull_request&head_sha=${head}&per_page=100`),
    ])
    return checksReady(repo, head, checks, status, runs, branch(selected.version))
  }
  async function inspect() {
    const [pr, state, reviews, comments] = await Promise.all([
      api(path),
      graphql(reviewQuery, { repo: repo.split('/')[1], number }),
      git.list(path + '/reviews'),
      repo === website ? git.list('issues/' + number + '/comments') : [],
    ])
    guard(identity(pr, ticket) === digest)
    const review = state.repository?.pullRequest
    const ready = reviewsReady(review, ticket, comments)
    guard(
      !reviews.some(
        (r) => actor(r.user) && r.commit_id === head && ['DISMISSED', 'CHANGES_REQUESTED'].includes(r.state),
      ),
      'pr-review',
    )
    const ours = reviews.filter((r) => actor(r.user) && r.body === receipt && r.commit_id === head)
    guard(ours.length <= 1 && ours.every((r) => r.state === 'APPROVED'), 'pr-review')
    return {
      ready: ready && pr.mergeable === true,
      approved: ours.length === 1,
      counted: repo !== website || review.reviewDecision === 'APPROVED',
      clean: pr.mergeable_state === 'clean',
    }
  }
  async function fresh() {
    await latest(selected, provider)
    const active = pending(await git.openPulls(), repo, selected.version)
    guard(
      active?.action === 'integrate' &&
        active.pr === number &&
        active.head === head &&
        (await git.main()) === base,
    )
    guard(await check(), 'pr-checks')
    const state = await inspect()
    guard(state.ready, 'pr-review')
    return state
  }

  // Bound the wait for CI. Never trigger a rerun or bypass a red check.
  for (let i = 0; ; i++) {
    if ((await check()) && (await inspect()).ready) break
    guard(i + 1 < polls, 'pr-timeout')
    await sleep(30000)
  }
  if (!(await fresh()).approved) {
    const vote = await api(path + '/reviews', {
      method: 'POST',
      body: { event: 'APPROVE', commit_id: head, body: receipt },
    })
    guard(
      vote.state === 'APPROVED' && actor(vote.user) && vote.commit_id === head && vote.body === receipt,
      'pr-approval',
    )
  }
  // The vote and mergeability state can take a few seconds to propagate.
  for (let i = 0; i < 6; i++) {
    const status = await inspect()
    if (status.approved && status.counted && status.clean) break
    guard(i < 5, 'pr-approval')
    await sleep(4000)
  }
  const final = await fresh()
  guard(final.approved && final.counted && final.clean, 'pr-approval')
  const result = await api(path + '/merge', { method: 'PUT', body: { sha: head, merge_method: 'squash' } })
  guard(result.merged === true && sha(result.sha), 'pr-merge')
  return result.sha
}
