import test from 'node:test'
import assert from 'node:assert/strict'
import { branch, marker, publicationDigest, repositories, website } from './watch-policy.mjs'
import { integrate } from './integrate.mjs'
import { outcome } from './watch-github.mjs'

const coach = 'qianhaoq/qh-dsh-dota-coach',
  wx = 'qianhaoq/qh-dsh-weixin',
  manga = 'qianhaoq/MangaBabel'
const base = 'a'.repeat(40),
  head = 'b'.repeat(40),
  merged = 'c'.repeat(40)
const selected = { version: '0.5.0-rc.2', integrity: 'sha512-' + 'a'.repeat(86) + '==' }
const author = { login: 'qh-dsh-pr-publisher[bot]', type: 'Bot', id: 376362911 }
const owner = { login: 'qianhaoq', type: 'User', id: 12046046 }
const bot = { login: 'github-actions[bot]', type: 'Bot', id: 41898282 }
const codex = { login: 'chatgpt-codex-connector[bot]', type: 'Bot', id: 199175422 }
const suite = {
  [manga]: {},
  [wx]: {
    ci: ['ubuntu-latest', 'windows-latest'].flatMap((os) => [24, 26].map((node) => `check (${os}, ${node})`)),
  },
  [coach]: { ci: ['darwin-arm64', 'darwin-x64', 'linux-x64', 'windows-x64', 'browser'] },
  [website]: {
    ci: ['ci / Build & Test', 'ci / Secret Scan'],
    e2e: ['e2e'],
    'ai-review': ['Custom LLM Review (Optional)'],
    'antigravity-review': ['Antigravity Review (Optional)'],
  },
}
const page = (...nodes) => ({ pageInfo: { hasNextPage: false }, nodes })
const thread = (body, login = 'chatgpt-codex-connector') => ({
  isResolved: false,
  comments: page({ author: { login }, body }),
})

function setup(repo = website) {
  const number = 21,
    ref = branch(selected.version)
  const info = { full_name: repo, id: repositories[repo].id, owner }
  const message = 'chore(dsh): adapt plugin to ' + selected.version
  const pr = {
    number,
    title: message,
    state: 'open',
    user: { ...(repo === website ? owner : author) },
    base: { ref: 'main', sha: base, repo: info },
    head: { ref, sha: head, repo: info },
    draft: false,
    merged: false,
    mergeable: true,
    mergeable_state: repo === website ? 'blocked' : 'clean',
    labels: [],
    commits: 1,
    body: `${marker}\n\n<!-- dsh-auto:v1:42:2:${head} -->\n\nEvidence`,
  }
  const ticket = { repo, base, head, selected, number, proof: publicationDigest(repo, base, pr, selected) }
  const state = {
    headRefOid: head,
    baseRefOid: base,
    state: 'OPEN',
    isDraft: false,
    latestReviews: page(),
    reviewThreads: page(),
    reviewDecision: repo === website ? 'REVIEW_REQUIRED' : null,
  }
  const review = {
    commit_sha: head,
    status: 'completed',
    has_any_findings: false,
    has_unresolved_findings: false,
  }
  const comments = [
    {
      user: { ...codex },
      body: `<!-- codex-pull-request-review-summary -->\n<!-- codex-review-state:v1 ${JSON.stringify({ code_review: review })} -->`,
    },
  ]
  const commit = { sha: head, parents: [{ sha: base }], author: { ...bot }, commit: { message } }
  const checks = { total_count: 0, check_runs: [] }
  const runs = { total_count: 0, workflow_runs: [] }
  const status = { total_count: 0, statuses: [], sha: head }
  const add = (name, id, conclusion = 'success') => {
    checks.check_runs.push({
      name,
      head_sha: head,
      status: 'completed',
      conclusion,
      app: { id: 15368, slug: 'github-actions' },
      details_url: `https://github.com/${repo}/actions/runs/${id}/job/123`,
    })
    checks.total_count++
  }
  for (const [path, names] of Object.entries({ 'dsh-compat': ['dsh / DSH compatibility'], ...suite[repo] })) {
    const id = ++runs.total_count
    runs.workflow_runs.push({
      head_sha: head,
      id,
      status: 'completed',
      conclusion: 'success',
      head_repository: info,
      head_branch: ref,
      event: 'pull_request',
      path: `.github/workflows/${path}.yml`,
    })
    for (const name of names) add(name, id)
  }
  if (repo === website) {
    add('External PR Guard', 12)
    add('codex / Codex Review Gate', 13)
    add('codex / Codex Gate Refresh', 13, 'skipped')
  }
  const run = {
    id: 42,
    run_attempt: 2,
    event: 'schedule',
    path: '.github/workflows/dsh-update.yml',
    head_branch: 'main',
    head_sha: base,
    repository: info,
    head_repository: info,
  }
  const jobs = {
    total_count: 3,
    jobs: ['publish', 'candidate', 'integrate ' + ticket.proof].map((name) => ({
      name: 'watch / ' + name,
      head_sha: base,
      conclusion: name.startsWith('integrate') ? 'failure' : 'success',
    })),
  }
  const reviews = [],
    writes = []
  const options = {
    provider: {
      tags: () => ({ latest: selected.version }),
      version: (name) => ({ name, version: selected.version, dist: { integrity: selected.integrity } }),
    },
    polls: 2,
    sleep: async () => {},
  }
  const git = {
    main: () => base,
    openPulls: () => [pr],
    list: (path) => {
      if (path === 'pulls/21/reviews') return reviews
      assert.equal(path, 'issues/21/comments')
      return comments
    },
    graphql: (query, variables) => {
      assert.match(query, /latestReviews/)
      assert.match(query, /reviewThreads/)
      assert.deepEqual(variables, { repo: repo.split('/')[1], number })
      return { repository: { pullRequest: state } }
    },
    afterVote: () => {},
    api: async (uri, params) => {
      if (!params) {
        const routes = {
          'pulls/21': pr,
          ['commits/' + head]: commit,
          [`commits/${head}/check-runs?filter=latest&per_page=100`]: checks,
          [`commits/${head}/status?per_page=100`]: status,
          [`actions/runs?event=pull_request&head_sha=${head}&per_page=100`]: runs,
          'actions/runs/42/attempts/2': run,
          'actions/runs/42/attempts/2/jobs?per_page=100': jobs,
        }
        assert.ok(routes[uri], uri)
        return routes[uri]
      }
      writes.push(uri)
      if (uri === 'pulls/21/reviews') {
        assert.equal(params.method, 'POST')
        assert.equal(params.body.commit_id, head)
        assert.equal(params.body.event, 'APPROVE')
        const vote = { state: 'APPROVED', commit_id: head, user: bot, body: params.body.body }
        reviews.push(vote)
        state.reviewDecision = repo === website ? 'APPROVED' : null
        pr.mergeable_state = 'clean'
        git.afterVote()
        return vote
      }
      assert.equal(uri, 'pulls/21/merge')
      assert.deepEqual(params, { method: 'PUT', body: { sha: head, merge_method: 'squash' } })
      return { merged: true, sha: merged }
    },
  }
  return {
    git,
    ticket,
    pr,
    checks,
    status,
    runs,
    state,
    reviews,
    comments,
    commit,
    run,
    jobs,
    writes,
    add,
    options,
    execute: () => integrate(git, ticket, options),
  }
}

for (const repo of Object.keys(repositories)) {
  test(repo + ' approves once, pins the squash and recovers a failed merge without re-voting', async () => {
    const x = setup(repo)
    const api = x.git.api
    x.git.api = (path, opts) => (path.endsWith('/merge') ? { merged: false } : api(path, opts))
    await assert.rejects(x.execute(), /pr-merge/)
    assert.deepEqual(x.writes, ['pulls/21/reviews'])
    x.git.api = api
    x.ticket.proof = ''
    assert.equal(await x.execute(), merged)
    assert.deepEqual(x.writes, ['pulls/21/reviews', 'pulls/21/merge'])
  })
  test(repo + ' refuses a missing required check or same-named dispatch', async () => {
    const x = setup(repo)
    x.checks.check_runs.shift()
    x.checks.total_count--
    x.add('dsh / DSH compatibility', 2222)
    await assert.rejects(x.execute(), /pr-timeout/)
    assert.deepEqual(x.writes, [])
    const y = setup(repo)
    y.checks.check_runs.splice(repo === manga ? 0 : 1, 1)
    y.checks.total_count--
    await assert.rejects(y.execute(), /pr-timeout/)
    assert.deepEqual(y.writes, [])
  })
}

test('recovery authenticates the exact main run and job names, not an editable PR marker', async () => {
  for (const corrupt of [
    (x) => (x.run.event = 'pull_request_target'),
    (x) => (x.run.head_branch = 'feature'),
    (x) => (x.run.head_sha = head),
    (x) => (x.run.path = '.github/workflows/ci.yml'),
    (x) => (x.run.run_attempt = 3),
    (x) => (x.run.head_repository = { id: 23 }),
    (x) => (x.jobs.jobs[1].conclusion = 'cancelled'),
    (x) => (x.jobs.jobs[0].head_sha = head),
    (x) => (x.jobs.jobs[2].name = 'watch / integrate retry'),
    (x) => x.jobs.total_count++,
    (x) => (x.pr.body += ' edited'),
    (x) => (x.pr.title += ' edited'),
  ]) {
    const x = setup(wx)
    x.ticket.proof = ''
    corrupt(x)
    await assert.rejects(x.execute(), /pr-identity/, String(corrupt))
    assert.deepEqual(x.writes, [])
  }
})

test('identity changes, drafts, pause labels, stale plans or invalid publication never earn a vote', async () => {
  for (const change of [
    (x) => (x.pr.user = { ...author }),
    (x) => x.pr.user.id++,
    (x) => (x.pr.user = { ...bot }),
    (x) => (x.pr.head.repo = { id: 88 }),
    (x) => (x.pr.base.ref = 'other'),
    (x) => x.pr.commits++,
    (x) => (x.pr.head.ref = 'automation/dsh-command-version'),
    (x) => (x.pr.merged = true),
    (x) => (x.pr.draft = true),
    (x) => (x.pr.mergeable = false),
    (x) => (x.pr.auto_merge = {}),
    (x) => x.pr.labels.push({ name: 'No-Auto-Merge' }),
    (x) => x.pr.labels.push({ name: 'skip-codex-gate' }),
    (x) => (x.pr.body += '<!-- dsh-review-required -->'),
    (x) => (x.pr.body = marker),
    (x) => (x.ticket.proof = 'fake'),
    (x) => (x.git.main = () => head),
    (x) => (x.git.openPulls = () => [x.pr, x.pr]),
    (x) => x.commit.author.id++,
    (x) => (x.commit.parents[0].sha = head),
    (x) => (x.commit.commit.message = 'unrelated'),
    (x) => (x.options.provider.tags = () => ({ latest: '0.6.0' })),
    (x) => (x.options.provider.version = () => ({})),
  ]) {
    const x = setup()
    change(x)
    await assert.rejects(x.execute(), /pr-identity|pr-review/, String(change))
    assert.deepEqual(x.writes, [])
  }
})

test('all reported checks, scoped workflows, legacy statuses and page boundaries fail closed', async () => {
  for (const change of [
    ...['neutral', 'cancelled', 'timed_out', 'failure', 'skipped', 'action_required', 'stale'].map(
      (c) => (x) => x.add('other', 18, c),
    ),
    (x) => x.checks.total_count++,
    (x) => x.status.total_count++,
    (x) => x.runs.total_count++,
    (x) => (x.checks.check_runs[0].conclusion = 'skipped'),
    (x) => x.checks.check_runs[0].app.id++,
    (x) => (x.checks.check_runs[1].head_sha = base),
    (x) => (x.status.sha = base),
    (x) => (x.runs.workflow_runs[0].event = 'push'),
    (x) => (x.runs.workflow_runs[0].conclusion = 'failure'),
    (x) => (x.runs.workflow_runs[0].path = 'other.yml'),
    (x) => (x.runs.workflow_runs[0].status = 'in_progress'),
    (x) => (x.checks.check_runs[0].status = 'queued'),
    (x) => (x.checks.check_runs.find((c) => c.name.startsWith('Antigravity')).conclusion = 'failure'),
    ...['failure', 'error', 'pending'].map((state) => (x) => {
      x.status.total_count++
      x.status.statuses.push({ state })
    }),
  ]) {
    const x = setup()
    change(x)
    await assert.rejects(x.execute(), /pr-checks|pr-timeout/, String(change))
    assert.deepEqual(x.writes, [])
  }
  const x = setup()
  x.checks.check_runs[0].status = 'queued'
  x.options.sleep = async (delay) => {
    assert.equal(delay, 30000)
    assert.deepEqual(x.writes, [])
    x.checks.check_runs[0].status = 'completed'
  }
  assert.equal(await x.execute(), merged)
})

test('blocks changes requested, unresolved or incomplete reviews and missing or stale Codex evidence', async () => {
  for (const change of [
    (x) => (x.state.latestReviews = page({ state: 'CHANGES_REQUESTED' })),
    (x) => (x.state.reviewDecision = 'CHANGES_REQUESTED'),
    (x) => (x.state.latestReviews.pageInfo.hasNextPage = true),
    (x) => (x.state.reviewThreads.pageInfo.hasNextPage = true),
    (x) => (x.state.headRefOid = base),
    (x) => (x.state.baseRefOid = head),
    (x) => (x.state.isDraft = true),
    (x) => (x.state.reviewThreads = page(thread('![P2 Badge]', 'other'))),
    (x) => (x.state.reviewThreads = page(thread('![P1 Badge]'))),
    (x) => (x.state.reviewThreads = page(thread('unlabeled'))),
    (x) => (x.state.reviewThreads = page(thread('![P2 Badge] ![P0 Badge]'))),
    (x) => x.comments[0].user.id++,
    (x) => x.comments.splice(0),
    (x) => (x.comments[0].body = x.comments[0].body.replace(head, base)),
  ]) {
    const x = setup()
    change(x)
    await assert.rejects(x.execute(), /pr-review|pr-timeout|pr-identity/, String(change))
    assert.deepEqual(x.writes, [])
  }
  const x = setup()
  x.state.reviewThreads = page(thread('![P2 Badge]'), { isResolved: true })
  assert.equal(await x.execute(), merged)
  const y = setup(wx)
  y.state.reviewThreads = page(thread('![P2 Badge]'))
  await assert.rejects(y.execute(), /pr-review/)
})

test('revalidate every gate after approval and never retry a dismissed vote', async () => {
  for (const change of [
    (x) => (x.pr.head.sha = base),
    (x) => (x.pr.base.sha = head),
    (x) => (x.pr.draft = true),
    (x) => x.pr.labels.push({ name: 'no-auto-merge' }),
    (x) => (x.state.reviewThreads = page(thread('![P0 Badge]'))),
    (x) => (x.state.reviewDecision = 'REVIEW_REQUIRED'),
    (x) => (x.reviews[0].state = 'DISMISSED'),
    (x) => (x.pr.mergeable_state = 'blocked'),
    (x) => x.add('late', 17, 'failure'),
    (x) => (x.git.main = () => head),
    (x) => (x.options.provider.tags = () => ({ latest: '0.6.0' })),
    (x) => x.comments.splice(0),
  ]) {
    const x = setup()
    x.git.afterVote = () => change(x)
    await assert.rejects(x.execute(), /pr-/, String(change))
    assert.deepEqual(x.writes, ['pulls/21/reviews'])
    if (x.reviews[0].state === 'DISMISSED') {
      await assert.rejects(x.execute(), /pr-review/)
      assert.deepEqual(x.writes, ['pulls/21/reviews'])
    }
  }
})

test('only a confirmed merge is quiet, including after cooldowns, lost outputs or cancelled integration', () => {
  const jobs = {
    scan: { outputs: { action: 'integrate', pr: '21' } },
    integrate: { result: 'success', outputs: { state: 'merged' } },
  }
  assert.deepEqual(outcome(jobs, true), { pr: '21' })
  for (const result of ['failure', 'cancelled', 'skipped', 'success']) {
    assert.equal(outcome({ ...jobs, integrate: { result, outputs: {} } }, true).reason, 'integrate')
  }
  assert.equal(
    outcome({ ...jobs, integrate: { result: 'failure', outputs: { reason: 'pr-review' } } }, true).reason,
    'pr-review',
  )
  assert.equal(
    outcome(
      {
        scan: { outputs: { action: 'upgrade' } },
        candidate: { outputs: { verdict: 'passed' } },
        publish: { result: 'success', outputs: { number: '21', review: 'false' } },
      },
      true,
    ).reason,
    'integrate',
  )
})
