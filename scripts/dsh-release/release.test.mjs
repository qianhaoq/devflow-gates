import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { authorize, decide, coach, identity, names, targets } from './policy.mjs'
import { verifyPackage } from './artifacts.mjs'
import { verifyLive } from './publish.mjs'
import { report } from './alert/report.mjs'
import { repositories } from '../dsh-compat/repositories.mjs'
const { parse } = createRequire(new URL('../dsh-compat/package.json', import.meta.url))('yaml')

const profile = repositories[coach],
  name = profile.plugin
const sha = 'b'.repeat(40),
  integrity = 'sha512-' + 'a'.repeat(86) + '=='
const stamp = { sha, host: '0.4.0-rc.2', integrity, run: '123', attempt: '1' }
const version = '0.6.9'
const meta = {
  name,
  version,
  repository: { url: 'git+https://github.com/' + coach + '.git' },
  dshRelease: stamp,
  dsh: { bundle: { patch: './cordis.patch.yml' } },
  engines: { dsh: stamp.host },
  optionalDependencies: Object.fromEntries(names(name).map((n) => [n, version])),
  dist: { tarball: 'https://registry.npmjs.org/pkg.tgz', integrity },
}
const plan = {
  repo: coach,
  profile,
  source: { name, version: '0.6.5' },
  integrity,
  baseline: stamp.host,
  current: meta,
  platforms: names(name).map((key) => ({ ...meta, name: key })),
  dry: false,
}
const env = {
  GITHUB_REPOSITORY: coach,
  GITHUB_REPOSITORY_ID: String(profile.id),
  GITHUB_WORKFLOW_REF: coach + '/.github/workflows/dsh-publish.yml@refs/heads/main',
  GITHUB_SHA: sha,
  GITHUB_RUN_ID: '123',
  GITHUB_REF: 'refs/heads/main',
  GITHUB_EVENT_NAME: 'push',
  DSH_DRY_RUN: 'false',
  DSH_ENABLED: 'true',
}

test('only three named repositories and their immutable ids may publish', () => {
  for (const [repo, p] of Object.entries(repositories)) {
    if (repo === 'qianhaoq/dota2.ai') assert.throws(() => identity(repo, String(p.id)))
    else assert.equal(identity(repo, String(p.id)), p)
    assert.throws(() => identity(repo, '77'))
  }
  assert.throws(() => identity('attacker/fork', String(profile.id)))
})
test('main, workflow identity, pause, dry run and trigger all gate writes', (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'release-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const event = join(folder, 'event')
  writeFileSync(event, JSON.stringify({ action: 'dsh-plugin-release-check', inputs: { dry_run: 'true' } }))
  assert.equal(authorize(env), profile)
  for (const patch of [
    { GITHUB_REF: 'refs/tags/main' },
    { GITHUB_EVENT_NAME: 'pull_request' },
    { DSH_ENABLED: '' },
    { GITHUB_WORKFLOW_REF: 'different' },
    { DSH_PAUSED: 'true' },
    { GITHUB_SHA: 'bad' },
    { DSH_DRY_RUN: 'true' },
  ])
    assert.throws(() => authorize({ ...env, ...patch }))
  const dispatch = { ...env, GITHUB_EVENT_NAME: 'repository_dispatch', GITHUB_EVENT_PATH: event }
  assert.throws(() => authorize({ ...dispatch, GITHUB_ACTOR: 'someone' }))
  assert.equal(authorize({ ...dispatch, GITHUB_ACTOR: 'github-actions[bot]' }), profile)
  const manual = { ...dispatch, GITHUB_EVENT_NAME: 'workflow_dispatch' }
  assert.throws(() => authorize(manual))
  assert.equal(authorize({ ...manual, DSH_DRY_RUN: 'true', DSH_ENABLED: '' }), profile)
  writeFileSync(event, '{"action":"other"}')
  assert.throws(() => authorize({ ...dispatch, GITHUB_ACTOR: 'github-actions[bot]' }))
})
test('bootstrap is dry only and a later run for the same host is quiet', () => {
  const first = { ...plan, current: null, platforms: [null, null, null, null] }
  assert.throws(() => decide(first))
  assert.deepEqual(decide({ ...first, dry: true }), { mode: 'build', version: '0.6.5' })
  assert.deepEqual(decide(plan), { mode: 'current', version })
  assert.equal(decide({ ...plan, source: { name, version: '0.7.2' } }).mode, 'current')
  assert.equal(decide({ ...plan, dry: true }).mode, 'build')
})
test('monotone stable plugins, RC host numbers and partial native publication', () => {
  for (const baseline of ['0.4.0-rc.10', '0.4.0', '0.5.0-rc.1']) {
    assert.deepEqual(decide({ ...plan, baseline }), { mode: 'build', version: '0.6.10' })
    assert.equal(decide({ ...plan, baseline, source: { name, version: '1.0.0' } }).version, '1.0.0')
    const platforms = plan.platforms.map((p) => ({ ...p }))
    platforms[1].version = '0.6.10'
    assert.equal(decide({ ...plan, platforms, baseline }).version, '0.6.11')
  }
})
test('never downgrade, swallow integrity drift, use prerelease plugins or trust a foreign package', () => {
  for (const baseline of ['0.4.0-rc.1', '0.4.0-alpha.5', '0.3.2', 'latest', '0.4.01', '1.2.3\nx'])
    assert.throws(() => decide({ ...plan, baseline }))
  for (const patch of [
    { integrity: integrity.replace('aa', 'bb') },
    { platforms: [] },
    { source: { name, version: '0.1.0-beta' } },
    { current: { ...meta, repository: { url: 'fake' } } },
    { current: { ...meta, optionalDependencies: {} } },
    { current: { ...meta, dshRelease: { ...stamp, sha: 'x' } } },
  ])
    assert.throws(() => decide({ ...plan, ...patch }))
})
test('publish checks the host, source, full platform matrix, repo, hooks and exact SDK payload', () => {
  const spec = { repo: coach, stamp, name, version }
  verifyPackage(meta, spec)
  for (const patch of [
    { scripts: { prepare: 'bad' } },
    { publishConfig: {} },
    { engines: { dsh: '*' } },
    { name: 'wrong' },
    { version: '0.6.4' },
    { dsh: {} },
    { dshRelease: { ...stamp, sha: 'f'.repeat(40) } },
    { optionalDependencies: {} },
  ])
    assert.throws(() => verifyPackage({ ...meta, ...patch }, spec))
  for (const target of Object.keys(targets)) {
    const [os, cpu] = target.split('-')
    const item = {
      ...meta,
      name: name + '-' + target,
      os: [os === 'windows' ? 'win32' : os],
      cpu: [cpu],
      bundleDependencies: ['@memtensor/memos-local-plugin'],
    }
    const wanted = { ...spec, name: item.name, target }
    verifyPackage(item, wanted)
    assert.throws(() => verifyPackage({ ...item, cpu: ['unknown'] }, wanted))
    assert.throws(() => verifyPackage({ ...item, bundleDependencies: [] }, wanted))
  }
})
test('registry bytes and release metadata must converge before continuing', async () => {
  const check = (get) => verifyLive({ name, version, integrity }, coach, stamp, get)
  assert.equal(await check(() => null), false)
  assert.equal(await check(() => ({ ...meta, version: '0.6.8' })), false)
  assert.equal(await check(() => meta), true)
  await assert.rejects(
    check(() => ({ ...meta, dist: { ...meta.dist, integrity: integrity.replace('aa', 'bb') } })),
  )
  await assert.rejects(check(() => ({ ...meta, dshRelease: { ...stamp, run: '321' } })))
})
test('notify owner once, ignore forgeries, close only the bot release issue', async () => {
  const writes = []
  const issues = []
  const api = async (path, method, body) => {
    if (!method) return issues
    writes.push({ path, method, body })
  }
  const run = (status) => report({ ...env, RELEASE_RESULT: status }, api)
  await run('success')
  assert.equal(writes.length, 0)
  await run('failure')
  const body = writes[0].body.body
  assert.match(body, /@qianhaoq/)
  assert.match(body, /actions\/runs\/123/)
  issues.push(
    { user: { login: 'github-actions[bot]' }, number: 3, body },
    { user: { login: 'qianhaoq' }, number: 4, body },
    { user: { login: 'github-actions[bot]' }, number: 5, body: '<!-- dsh-watch:v1 -->\n' },
    { user: { login: 'github-actions[bot]' }, number: 6, body, pull_request: true },
  )
  await run('cancelled')
  assert.equal(writes.length, 1)
  await run('success')
  assert.deepEqual(writes.slice(1), [
    { path: 'issues/3', method: 'PATCH', body: { state: 'closed', state_reason: 'completed' } },
  ])
})
test('only publish gets OIDC. Jobs that write never check out a caller or install dependencies', () => {
  const { jobs } = parse(
    readFileSync(new URL('../../.github/workflows/dsh-publish.yml', import.meta.url), 'utf8'),
  )
  assert.equal(jobs.publish.environment, 'dsh-npm')
  assert.deepEqual(jobs.publish.permissions, { contents: 'read', 'id-token': 'write' })
  for (const [id, job] of Object.entries(jobs)) {
    assert(job['timeout-minutes'] > 0)
    if (id !== 'publish') assert(!job.permissions?.['id-token'])
    if (!Object.values(job.permissions ?? {}).includes('write')) continue
    assert.doesNotMatch(JSON.stringify(job), /npm (?:ci|install)|secrets\.|\.\/gates\/scripts\/dsh-compat/)
    for (const step of job.steps.filter((s) => s.uses?.startsWith('actions/checkout'))) {
      assert.equal(step.with.repository, 'qianhaoq/devflow-gates')
      assert.equal(step.with['persist-credentials'], false)
    }
  }
})
