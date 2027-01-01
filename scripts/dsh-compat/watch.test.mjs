import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parse } from 'yaml'
import { host } from './policy.mjs'
import {
  bot,
  branch,
  marker,
  hash,
  repositories,
  policyPath,
  decide,
  pending,
  receiptName,
  publicationDigest,
  publication,
} from './watch-policy.mjs'
import { edits, validatePlan, makePlan, checkHelper } from './upgrade.mjs'
import { compare } from './exercise.mjs'
import { github, notify, outcome, publish } from './watch-github.mjs'

const [dota, coach, wx, manga] = Object.keys(repositories)
const old = '0.4.0-rc.2',
  version = '0.4.0-rc.3',
  next = '0.5.0-rc.1'
const base = 'a'.repeat(40),
  head = 'b'.repeat(40)
const sri = 'sha512-' + 'a'.repeat(86) + '=='
const integrity = 'sha512-' + 'b'.repeat(86) + '=='
const selected = { version, integrity, companions: {} }
const tools = host + '-tools',
  cordis = '@deepseek-ai/cordis'
const policy = { baseline: old, baselineIntegrity: sri, checks: ['install', 'remove'] }
const range = '>=0.4.0-rc.2 <0.5.0-0'
const context = { repo: wx, base, event: 'schedule', ref: 'refs/heads/main', dryRun: false, target: 'latest' }
const run = 'https://github.com/' + wx + '/actions/runs/12'
const record = (name, v) => ({ name, version: v, dist: { integrity: v === old ? sri : integrity } })
const registry = {
  tags: async () => ({ latest: version, alpha: '0.4.1-alpha.1' }),
  version: record,
  hostLock: async () => ({ ['node_modules/' + cordis]: { version: '4.3.0', integrity } }),
}
const empty = { openPulls: async () => [], previousPull: async () => null, lastVerified: async () => null }
const pr = {
  number: 12,
  base: { ref: 'main' },
  head: { sha: head, ref: branch(version), repo: { full_name: wx } },
  state: 'open',
  body: marker,
  user: { login: bot },
}
const lock = (v) =>
  JSON.stringify({
    lockfileVersion: '9.0',
    settings: { autoInstallPeers: true },
    importers: { '.': { devDependencies: { [tools]: { specifier: v, version: v } } } },
    packages: { [tools + '@' + v]: { resolution: { integrity: v === old ? sri : integrity } } },
  })

function fixture(repo = wx) {
  const profile = repositories[repo]
  const peers = { [tools]: profile.exact ? old : range }
  const manifest = {
    name: profile.plugin,
    version: '1.0.0',
    engines: { dsh: profile.exact ? old : range },
    scripts: { check: 'keep-it' },
  }
  if (repo === dota) manifest['dota2ai:release'] = { peerDependencies: peers }
  else {
    manifest.peerDependencies = peers
    manifest.devDependencies = { [tools]: old, [cordis]: '4.3.0' }
  }
  const data = {
    'package.json': '{"private":true}',
    [profile.manifest]: JSON.stringify(manifest),
    [policyPath]: JSON.stringify(policy),
    'pnpm-workspace.yaml':
      repo === coach
        ? `allowBuilds:\n  '${host}-subprocess-local@${old}': true\n  esbuild: true\noverrides:\n  '${tools}': ${old}\n`
        : 'packages: []',
    'pnpm-lock.yaml': lock(old),
  }
  return {
    repo,
    profile,
    manifest,
    peers,
    policy,
    read: (path) => data[path] ?? `dsh ${old}, previous 0.2.1-rc.3`,
    sdk: { packages: [host, tools], companionPins: profile.exact ? { [cordis]: '4.3.0' } : {} },
  }
}

test('only an explicit main schedule or dispatch in these four repositories is trusted', async () => {
  for (const delta of [
    { event: 'pull_request' },
    { event: 'pull_request_target' },
    { ref: 'refs/heads/feature' },
    { repo: 'fork/dota2.ai' },
    { target: 'alpha' },
    { target: version },
    { paused: true },
    { base: 'main' },
    { dryRun: undefined },
  ])
    await assert.rejects(decide(fixture(), { ...context, ...delta }, empty, registry))
})
test('one npm channel, unchanged release is quiet, experimental targets can only be rehearsed', async () => {
  const choose = (tag, opts = {}) =>
    decide(fixture(), { ...context, ...opts }, empty, { ...registry, tags: () => ({ latest: tag }) })
  assert.equal((await choose(old)).action, 'current')
  assert.equal((await choose(old, { dryRun: true, event: 'workflow_dispatch' })).action, 'replay')
  for (const bad of ['0.3.0-rc.5', '0.4.1-alpha.1', '0.0.0-stage.1', 'latest', '1.0.0\nanother=foo'])
    await assert.rejects(choose(bad))
  await assert.rejects(
    decide(fixture(), context, empty, {
      ...registry,
      version: (name, v) => (name === tools ? null : record(name, v)),
    }),
    /Missing/,
  )
  await assert.rejects(
    decide(fixture(), context, empty, {
      ...registry,
      version: (name, v) => ({ ...record(name, v), engines: { node: '>=999.0.0' } }),
    }),
    /Node/,
  )
})
test('exact pins require a proposal, supported ranges must prove a runtime failure first', async () => {
  for (const repo of [wx, coach, dota, manga]) {
    const result = await decide(fixture(repo), { ...context, repo }, empty, registry)
    assert.equal(result.action, repositories[repo].exact ? 'upgrade' : 'probe')
    assert.equal(result.version, version)
    assert.equal(result.integrity, integrity)
  }
  const output = await decide(fixture(dota), { ...context, repo: dota }, empty, {
    ...registry,
    tags: () => ({ latest: next }),
  })
  assert.equal(output.action, 'upgrade')
})
test('the installed companion must satisfy every DSH package and its published digest', async () => {
  const provider = {
    ...registry,
    version: (name, v) => ({ ...record(name, v), dependencies: { [cordis]: '~4.3.1' } }),
    hostLock: () => ({ ['node_modules/' + cordis]: { version: '4.3.2', integrity } }),
  }
  const result = await decide(fixture(), context, empty, provider)
  assert.deepEqual(result.companions, { [cordis]: '4.3.2' })
  await assert.rejects(
    decide(fixture(), context, empty, { ...provider, hostLock: registry.hostLock }),
    /No common/,
  )
  await assert.rejects(
    decide(fixture(), context, empty, {
      ...provider,
      hostLock: () => ({ ['node_modules/' + cordis]: { version: '4.3.2', integrity: sri } }),
    }),
    /Invalid companion/,
  )
  assert.throws(
    () =>
      checkHelper(
        {
          name: host + '-subprocess-local',
          version,
          scripts: { postinstall: 'node scripts/ensure-spawn-helper.mjs' },
        },
        'changed',
        version,
      ),
    /script/,
  )
})
test('an approved baseline cannot be silently rolled back or replaced on the same tag', async () => {
  const lastVerified = () => ({ version, hash: hash(integrity), base })
  assert.equal((await decide(fixture(), context, { ...empty, lastVerified }, registry)).action, 'verified')
  await assert.rejects(
    decide(fixture(), context, { ...empty, lastVerified }, { ...registry, tags: () => ({ latest: old }) }),
    /rolled back/,
  )
  await assert.rejects(
    decide(
      fixture(),
      context,
      { ...empty, lastVerified },
      { ...registry, version: (n, v) => ({ ...record(n, v), dist: { integrity: sri } }) },
    ),
    /bytes changed/,
  )
})
test('dota2.ai release command sync is independent of host upgrade discovery and draft publication', async () => {
  const sync = {
    ...pr,
    number: 884,
    user: { type: 'User', login: 'qianhaoq', id: 12046046 },
    head: { ...pr.head, repo: { full_name: dota }, ref: 'automation/dsh-command-version' },
    body: 'Release command sync',
  }
  const active = { ...pr, head: { ...pr.head, repo: { full_name: dota } } }
  const git = { ...empty, openPulls: () => [sync] }
  const ctx = { ...context, repo: dota }
  assert.equal(pending([sync], dota, version), null)
  const current = await decide(fixture(dota), ctx, git, { ...registry, tags: () => ({ latest: old }) })
  assert.equal(current.action, 'current')
  assert.deepEqual(outcome({ scan: { outputs: current } }), {})
  assert.equal((await decide(fixture(dota), ctx, git, registry)).action, 'probe')
  assert.deepEqual(await publisher(git, { project: fixture(dota) }), { number: 12, review: false })
  assert.deepEqual(pending([sync, active], dota, version), pending([active], dota, version))
  assert.equal(pending([sync, active], dota, next).reason, 'upgrade-queued')
  for (const conflict of [
    { ...sync, user: { ...sync.user, id: 22 } },
    { ...sync, user: { ...sync.user, login: 'other' } },
    { ...sync, user: { ...sync.user, type: 'Bot' } },
    { ...sync, head: { ...sync.head, ref: 'automation/dsh-command-version-edit' } },
    { ...sync, head: { ...sync.head, ref: branch(version) } },
    { ...active, user: { login: 'human' } },
  ]) {
    assert.equal(pending([sync, conflict], dota, version).reason, 'branch-conflict')
  }
  const wrongRepo = { ...sync, head: { ...sync.head, repo: { full_name: wx } } }
  assert.equal(pending([wrongRepo], wx, version).reason, 'branch-conflict')
})
test('existing draft, manual edit, queued release, failed CI and deliberate close do not spawn another PR', async () => {
  assert.equal(pending([pr], wx, version).action, 'pending')
  assert.equal(pending([pr], wx, next).reason, 'upgrade-queued')
  assert.equal(pending([pr, { ...pr, number: 13 }], wx, next).reason, 'branch-conflict')
  assert.equal(pending([{ ...pr, user: { login: 'human' } }], wx, version).reason, 'branch-conflict')
  assert.equal(
    pending([{ ...pr, head: { ...pr.head, repo: { full_name: 'other/fork' } } }], wx, version),
    null,
  )
  const blocked = await decide(
    fixture(),
    context,
    { ...empty, openPulls: () => [pr], redChecks: () => true },
    registry,
  )
  assert.equal(blocked.reason, 'pr-checks')
  assert.equal(
    (await decide(fixture(), context, { ...empty, previousPull: () => pr }, registry)).reason,
    'previously-closed',
  )
})
test('only a verified baseline and reproducible failure justify range changes', async () => {
  const run = async (action, results) => {
    const called = []
    const verdict = await compare(action, (key) => {
      called.push(key)
      return results.shift()
    })
    return [verdict, ...called]
  }
  assert.deepEqual(await run('probe', ['complete']), ['compatible', 'target'])
  assert.deepEqual(await run('probe', ['smoke', 'complete', 'complete']), [
    'compatible',
    'target',
    'baseline',
    'repeat',
  ])
  assert.deepEqual(await run('probe', ['smoke', 'complete', 'smoke']), [
    'adapt',
    'target',
    'baseline',
    'repeat',
  ])
  assert.deepEqual(await run('upgrade', ['complete']), ['adapt', 'baseline'])
  await assert.rejects(run('probe', ['registry']), /preflight/)
  await assert.rejects(run('probe', ['web-host']), /preflight/)
  await assert.rejects(run('probe', ['smoke', 'complete', 'web-host']), /replay/)
  await assert.rejects(run('probe', ['declaration', 'smoke']), /baseline/)
  await assert.rejects(run('replay', ['declaration']), /failed/)
})
test('patches preserve commands, old version lines and permissions; only a single explicit version is appended', () => {
  for (const repo of [wx, coach, manga, dota]) {
    const p = fixture(repo)
    const files = edits(p, { ...selected, version: next })
    const updated = JSON.parse(files[p.profile.manifest])
    assert.equal(updated.engines.dsh, p.profile.exact ? next : range + ' || ' + next)
    assert.deepEqual(updated.scripts, p.manifest.scripts)
    assert.equal(updated.version, '1.0.0')
    const peers = updated['dota2ai:release']?.peerDependencies ?? updated.peerDependencies
    assert.equal(peers[tools], updated.engines.dsh)
    assert.equal(JSON.parse(files[policyPath]).baselineIntegrity, integrity)
    assert.equal(
      Object.keys(files).some((name) => name.startsWith('.github/workflows') || name.includes('test')),
      false,
    )
    if (repo === coach) {
      const w = parse(files['pnpm-workspace.yaml'])
      assert.deepEqual(w.allowBuilds, { [host + '-subprocess-local@' + next]: true, esbuild: true })
      assert.equal(w.overrides[tools], next)
      assert.match(files['scripts/learn-once.mjs'], /0\.5\.0-rc\.1/)
    }
  }
  assert.throws(() => edits(fixture(), { ...selected, version: old }), /downgrade/)
  assert.throws(() => edits(fixture(), { ...selected, companions: { arbitrary: '2.0.0' } }), /companion/)
})
test('writer rejects arbitrary paths, changed scripts, stale SHAs, unrelated resolutions and tampered plans', () => {
  const p = fixture()
  const data = makePlan(p, selected, base, () => lock(version))
  assert.ok(validatePlan(p, selected, base, data, hash(data))['pnpm-lock.yaml'])
  assert.throws(() => validatePlan(p, selected, base, data, hash('other')), /digest/)
  for (const edit of [
    (x) => (x.base = head),
    (x) => (x.repo = dota),
    (x) => (x.files['../unsafe'] = 'edit'),
    (x) => (x.files['package.json'] = '{}'),
    (x) => (x.files['pnpm-lock.yaml'] = lock(old)),
    (x) => (x.files['pnpm-lock.yaml'] = lock(version).replace('integrity', 'tarball')),
  ]) {
    const modified = JSON.parse(data)
    edit(modified)
    const raw = JSON.stringify(modified)
    assert.throws(() => validatePlan(p, selected, base, raw, hash(raw)))
  }
})
function publisher(api = {}, override = {}) {
  const files = edits(fixture(), selected)
  const git = {
    ...empty,
    main: () => base,
    head: () => head,
    createBranch: () => head,
    openDraft: (title, ref, body) => {
      assert.equal(ref, branch(version))
      assert.match(body, /README\.md/)
      assert.ok(!body.includes('@qianhaoq '))
      return { ...pr, draft: true }
    },
    ...api,
  }
  return publish({
    git,
    project: fixture(),
    selected,
    base,
    run,
    candidate: 'passed',
    files,
    provider: registry,
    ...override,
  })
}
test('a successful PR is silent, draft-only and idempotent; a regression still produces a reviewable draft', async () => {
  assert.deepEqual(await publisher(), { number: 12, review: false })
  assert.deepEqual(await publisher({}, { candidate: 'tests' }), { number: 12, review: true })
  let writes = 0
  assert.deepEqual(await publisher({ openPulls: () => [pr], createBranch: () => writes++ }), {
    number: 12,
    review: false,
  })
  assert.equal(writes, 0)
  await assert.rejects(publisher({ main: () => head }), /moved/)
  await assert.rejects(publisher({ head: () => base }), /Revision changed/)
  await assert.rejects(publisher({ previousPull: () => pr }), /closed/)
  await assert.rejects(
    publisher({}, { provider: { ...registry, tags: () => ({ latest: next }) } }),
    /Registry changed/,
  )
  await assert.rejects(publisher({}, { candidate: 'timeout' }), /verdict/)
})
test('only the independent opener can publish a verified, resumable ready PR', async () => {
  let created
  const app = { login: 'qh-dsh-pr-publisher[bot]', type: 'Bot', id: 376362911 }
  const opener = {
    openReady(title, ref, body) {
      assert.equal(ref, branch(version))
      assert.equal(title, 'chore(dsh): adapt plugin to ' + version)
      assert.doesNotMatch(body, /dsh-review-required/)
      created = { ...pr, draft: false, user: app, title, body: body.replaceAll('\n', '\r\n') }
      return created
    },
  }
  const options = { opener, attempt: '2' }
  const output = await publisher({ openDraft: assert.fail }, options)
  assert.deepEqual(output, {
    number: 12,
    review: false,
    head,
    proof: publicationDigest(wx, base, created, selected),
  })
  assert.deepEqual(publication(created), { id: '12', attempt: '2' })
  const git = { openPulls: () => [created] }
  assert.deepEqual(pending([created], wx, version), { action: 'integrate', pr: 12, head })
  assert.equal((await decide(fixture(), { ...context, autoMerge: true }, git, registry)).action, 'integrate')
  assert.equal((await decide(fixture(), context, git, registry)).action, 'blocked')
  const legacy = { openPulls: () => [pr], redChecks: () => false }
  assert.equal(
    (await decide(fixture(), { ...context, autoMerge: true }, legacy, registry)).reason,
    'review-required',
  )
  await assert.rejects(publisher(git, options), /Another upgrade/)
  assert.deepEqual(
    await publisher({}, { ...options, candidate: 'tests', opener: { openReady: assert.fail } }),
    { number: 12, review: true },
  )
  for (const tamper of [
    { user: { login: bot } },
    { user: { ...app, id: 1 } },
    { title: 'edited' },
    { body: marker },
    { draft: true },
    { head: { ...pr.head, sha: base } },
  ]) {
    await assert.rejects(
      publisher({}, { attempt: '2', opener: { openReady: () => ({ ...created, ...tamper }) } }),
      /Unexpected DSH PR identity/,
    )
  }
  await assert.rejects(publisher({}, { opener, attempt: '0\nspoof' }), /Invalid publication/)
})

test('pinned default-branch receipts only, even if a PR spoofs a successful artifact', async () => {
  const name = receiptName(selected, base)
  const digest = { version, hash: hash(integrity), base }
  const item = { name, workflow_run: { id: 8, head_sha: base, head_branch: 'main' } }
  const run = {
    head_sha: base,
    head_branch: 'main',
    head_repository: { full_name: wx },
    path: '.github/workflows/dsh-update.yml',
    event: 'schedule',
    conclusion: 'success',
  }
  const client = github(wx, 'test', async (url) =>
    Response.json(url.includes('/artifacts?') ? { artifacts: [item] } : run),
  )
  assert.deepEqual(await client.lastVerified(), digest)
  for (const delta of [
    { event: 'pull_request' },
    { path: 'unexpected.yml' },
    { conclusion: 'failure' },
    { head_branch: 'other' },
    { head_repository: { full_name: 'other/repo' } },
  ]) {
    const copy = { ...run }
    Object.assign(run, delta)
    assert.equal(await client.lastVerified(), null)
    Object.assign(run, copy)
  }
})
test('Git Data creates a new ref with a default-branch parent, never edits an existing branch', async () => {
  const created = []
  const api = github(wx, 'test', async (url, options) => {
    const path = url.split('/' + wx + '/')[1]
    if (options.method === 'POST') created.push([path, JSON.parse(options.body)])
    if (path === 'git/commits/' + base) return Response.json({ tree: { sha: base } })
    if (path === 'git/trees') return Response.json({ sha: head })
    if (path.startsWith('git/ref/')) return new Response(null, { status: 404 })
    if (path === 'git/commits') return Response.json({ sha: head })
    if (path === 'git/refs') return Response.json({})
    if (path === 'pulls') return Response.json({ ...pr, draft: true })
    throw new Error(path)
  })
  assert.equal(await api.createBranch(branch(version), base, { 'package.json': '{}' }, 'upgrade'), head)
  await api.openDraft('upgrade', branch(version), 'body')
  assert.deepEqual(
    created.map((x) => x[0]),
    ['git/trees', 'git/commits', 'git/refs', 'pulls'],
  )
  assert.equal(created[0][1].base_tree, base)
  assert.deepEqual(created[1][1].parents, [base])
  assert.equal(created[2][1].ref, 'refs/heads/' + branch(version))
  assert.equal(created[3][1].draft, true)
  const collision = github(wx, 'test', async (url) => {
    if (url.includes('/git/commits/')) return Response.json({ tree: { sha: base } })
    if (url.endsWith('git/trees')) return Response.json({ sha: head })
    if (url.includes('/git/ref/')) return Response.json({ object: { sha: head } })
    if (url.endsWith('/commits/' + head)) return Response.json({ author: { login: 'human' } })
    throw new Error('unexpected write ' + url)
  })
  await assert.rejects(collision.createBranch('test', base, {}, 'upgrade'), /Protected/)
})
test('an exception mentions the owner once; no success issue or extra reminder; recovery closes only the bot issue', async () => {
  const incidents = [],
    captured = []
  const git = {
    incidents: () => incidents,
    openIncident: (title, body) => {
      incidents.push({ number: 7, title, body })
      captured.push(body)
    },
    updateIncident: (id, change) => {
      assert.equal(id, 7)
      assert.equal(change.state, 'closed')
      incidents.pop()
    },
  }
  const input = { repo: wx, version, pr: 12, run }
  assert.equal(await notify(git, input), 'quiet')
  assert.equal(await notify(git, { ...input, reason: 'pr-checks' }), 'notified')
  assert.equal(await notify(git, { ...input, reason: 'pr-checks', run: run + '3' }), 'duplicate')
  assert.equal(captured.length, 1)
  assert.match(captured[0], /@qianhaoq /)
  assert.match(captured[0], /\/pull\/12/)
  assert.equal(await notify(git, input), 'quiet')
  assert.deepEqual(incidents, [])
  const api = github(wx, 'test', async () =>
    Response.json([
      { user: { login: 'human' }, body: marker + '\n' },
      { user: { login: bot }, body: 'unrelated' },
    ]),
  )
  assert.deepEqual(await api.incidents(), [])
})
test('notification decisions cover failing, skipped and cancelled jobs without false success', () => {
  const ok = { result: 'success', outputs: {} }
  for (const name of ['scan', 'current', 'plan', 'candidate', 'publish'])
    for (const result of ['failure', 'cancelled']) assert.equal(outcome({ [name]: { result } }).reason, name)
  for (const name of ['current', 'candidate']) {
    const failed = { result: 'failure', outputs: { verdict: 'web-host' } }
    assert.equal(outcome({ [name]: failed }).reason, 'web-host')
  }
  assert.deepEqual(outcome({ scan: { ...ok, outputs: { action: 'current' } } }), {})
  assert.deepEqual(outcome({ plan: { ...ok, outputs: { status: 'cooldown' } } }), { hold: true })
  assert.equal(outcome({ scan: ok, publish: { result: 'skipped' } }).reason, 'candidate')
  assert.equal(
    outcome({ publish: { ...ok, outputs: { number: '1', review: 'true' } } }).reason,
    'review-required',
  )
})
test('the isolated smoke step receives the receipt directory and SHA used for prepare and summary', () => {
  const workflow = parse(
    readFileSync(new URL('../../.github/workflows/dsh-compat.yml', import.meta.url), 'utf8'),
  )
  const probes = workflow.jobs.probe.steps.filter((step) => step.run?.includes('probe.mjs'))
  assert.equal(probes.length, 3)
  assert.match(probes[1].run, /offline\.sh/)
  for (const key of ['DSH_RUN_DIR', 'DSH_HEAD_SHA']) {
    assert.ok(probes[0].env[key])
    for (const step of probes.slice(1)) assert.equal(step.env[key], probes[0].env[key])
  }
})
test('the sample explicitly passes the single environment secret name to the reusable job', () => {
  const read = (path) => parse(readFileSync(new URL('../../' + path, import.meta.url), 'utf8'))
  const caller = read('examples/dsh-update.yml').jobs.watch
  const workflow = read('.github/workflows/dsh-update.yml')
  assert.equal(caller.with.auto_merge, true)
  assert.deepEqual(caller.secrets, { DSH_APP_PRIVATE_KEY: '${{ secrets.DSH_APP_PRIVATE_KEY }}' })
  assert.ok(Object.hasOwn(workflow.on.workflow_call.secrets, 'DSH_APP_PRIVATE_KEY'))
  assert.equal(caller.environment, undefined)
  for (const name of ['publish', 'publisher-check']) {
    assert.equal(workflow.jobs[name].environment, 'dsh-publisher')
  }
})

test('no PR caller, broad secret inheritance, write capability for test jobs or branch push code', () => {
  const workflow = parse(
    readFileSync(new URL('../../.github/workflows/dsh-update.yml', import.meta.url), 'utf8'),
  )
  assert.deepEqual(Object.keys(workflow.on), ['workflow_call'])
  assert.equal(workflow.on.workflow_call.inputs.dry_run.default, true)
  assert.equal(workflow.on.workflow_call.inputs.auto_merge.default, false)
  assert.equal(workflow.on.workflow_call.inputs.verify_publisher.default, false)
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.deepEqual(workflow.jobs.publish.permissions, { contents: 'write', 'pull-requests': 'write' })
  assert.deepEqual(workflow.jobs.notify.permissions, { contents: 'read', issues: 'write', actions: 'read' })
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.ok(job['timeout-minutes'] && job['runs-on'] === 'ubuntu-latest')
    if (name === 'integrate') {
      assert.deepEqual(job.permissions, {
        contents: 'write',
        'pull-requests': 'write',
        checks: 'read',
        statuses: 'read',
        issues: 'read',
        actions: 'read',
      })
      assert.equal(job.environment, undefined)
      assert.doesNotMatch(
        JSON.stringify(job),
        /secrets\.|DSH_OPEN_TOKEN|download-artifact|create-github-app-token/,
      )
      assert.deepEqual(
        job.steps.map((s) => s.uses ?? s.run),
        [
          'actions/checkout@v6',
          './gates/scripts/dsh-compat',
          'node gates/scripts/dsh-compat/watch.mjs integrate',
        ],
      )
      assert.equal(job.steps[0].with.repository, 'qianhaoq/devflow-gates')
      assert.equal(job.steps[0].with.ref, '${{ needs.scan.outputs.gates }}')
      assert.equal(job.steps[1].with.plugin, 'false')
      for (const condition of [
        'inputs.auto_merge',
        'refs/heads/main',
        '!inputs.dry_run',
        "inputs.target == 'latest'",
        'DSH_UPDATES_PAUSED',
      ]) {
        assert.ok(job.if.includes(condition))
      }
      assert.match(job.name, /needs\.publish\.outputs\.proof/)
      assert.ok(workflow.jobs.notify.needs.includes(name))
    } else if (!['publish', 'notify'].includes(name))
      assert.ok(!Object.values(job.permissions ?? {}).includes('write'))
    if (['publish', 'publisher-check'].includes(name)) {
      assert.equal(job.environment, 'dsh-publisher')
      const app = job.steps.find((step) => step.id === 'app')
      assert.match(app.uses, /^actions\/create-github-app-token@[a-f0-9]{40}$/)
      assert.deepEqual(app.with, {
        'client-id': 'Iv23liFHz57HHW2M0ksF',
        'private-key': '${{ secrets.DSH_APP_PRIVATE_KEY }}',
        'permission-pull-requests': 'write',
      })
      assert.match(app.if, /github\.repository != 'qianhaoq\/dota2\.ai'/)
    } else {
      assert.equal(job.environment, undefined)
      assert.doesNotMatch(JSON.stringify(job), /secrets\.|DSH_OPEN_TOKEN/)
    }
    for (const step of job.steps.filter((s) => s.uses?.startsWith('actions/checkout')))
      assert.equal(step.with['persist-credentials'], false)
  }
  const diagnostic = workflow.jobs['publisher-check']
  assert.deepEqual(diagnostic.permissions, {})
  assert.match(diagnostic.if, /inputs\.verify_publisher && inputs\.dry_run/)
  assert.match(diagnostic.if, /github\.event_name == 'workflow_dispatch'/)
  assert.doesNotMatch(JSON.stringify(diagnostic), /checkout|publish\.mjs|watch\.mjs/)
  assert.match(workflow.jobs.publish.if, /needs\.candidate\.result == 'success'/)
  assert.doesNotMatch(workflow.jobs.publish.if, /web-host/)
  assert.match(workflow.jobs.publish.if, /!inputs\.dry_run/)
  assert.match(workflow.jobs.notify.if, /!inputs\.dry_run/)
})
