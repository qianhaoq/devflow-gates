import assert from 'node:assert/strict'
import test from 'node:test'
import { checkDelivery, host, inspectRegistry, inventory, resolveTarget, validateEvidence, verifyHead } from './policy.mjs'

const baseline = '0.4.0-rc.2'
const policy = { baseline, baselineIntegrity: 'sha512-' + 'a'.repeat(86) + '==', checks: ['tools', 'remove'] }
const tags = { latest: baseline, alpha: '0.4.1-alpha.1', stage: '0.5.0' }
const tools = host + '-tools'
const cordis = '@deepseek-ai/cordis'
const sdk = { devDependencies: { [tools]: baseline, [cordis]: '4.3.0', [host + 'x']: 'untouched' } }
const registry = (name, version) => ({
  name, version, dist: { integrity: policy.baselineIntegrity }, engines: { node: '^24.22.3 || >=26.13.1' },
  peerDependencies: { [cordis]: '~4.3.0' },
})

test('follow release or RC by default and allow explicit historical replays', () => {
  assert.equal(resolveTarget('latest', tags, policy), baseline)
  assert.equal(resolveTarget('latest', { latest: '0.4.0' }, policy), '0.4.0')
  assert.equal(resolveTarget('alpha', tags, policy), tags.alpha)
  assert.equal(resolveTarget('0.2.1-rc.3', tags, policy), '0.2.1-rc.3')
  assert.equal(resolveTarget('baseline', tags, policy), baseline)
})

test('reject rollback, wrong channel and floating versions', () => {
  for (const spec of ['stage', 'next', '*', '>=0.4.0', 'v0.4.0', '0.4.0; exit 0']) {
    assert.throws(() => resolveTarget(spec, tags, policy))
  }
  for (const latest of [tags.alpha, '0.3.0', undefined]) {
    assert.throws(() => resolveTarget('latest', { latest }, policy))
  }
  for (const checks of [[], ['tools', 'tools'], ['not a check']]) {
    assert.throws(() => resolveTarget('baseline', {}, { ...policy, checks }))
  }
})

test('inventory combines source, overrides, install approvals and the shipped manifest deterministically', () => {
  const workspace = {
    overrides: { [host + '-llm']: baseline },
    allowBuilds: { [host + '-subprocess-local@' + baseline]: true, esbuild: true },
  }
  const packed = {
    peerDependencies: { [tools]: '>=0.4.0-rc.2 <0.5.0-0' },
    dsh: { client: { inject: [host + '-api-remotes'] } },
  }
  const first = inventory(policy, [sdk], workspace, packed)
  assert.deepEqual(first.packages, [host, host + '-api-remotes', host + '-app-boot', host + '-llm', host + '-subprocess-local', tools])
  assert.deepEqual(first.companionPins, { [cordis]: '4.3.0' })
  assert.deepEqual(first, inventory(policy, [sdk], workspace, packed))
  assert.deepEqual(first.buildApprovals, [host + '-subprocess-local@' + baseline])
})

test('mixed pins or a widened install-script approval cannot pass', () => {
  for (const overrides of [{ [tools]: '^0.4' }, { [cordis]: '4.0.5' }]) {
    assert.throws(() => inventory(policy, [sdk], { overrides }, {}), /pin/)
  }
  for (const key of [tools, tools + '@0.2.1-rc.3']) {
    assert.throws(() => inventory(policy, [sdk], { allowBuilds: { [key]: true } }, {}), /approval/)
  }
})

test('every required package must be published with matching metadata and integrity', async () => {
  const inspect = read => inspectRegistry([host, tools], baseline, policy, read, '24.24.0')
  const record = await inspect((name, version) => ({ ...registry(name, version), scripts: name === tools ? { install: 'noop' } : {} }))
  assert.deepEqual(record.installScripts, [tools])
  assert.deepEqual(record.versions, { [host]: baseline, [tools]: baseline })
  for (const missing of [null, { ...registry(tools, baseline), dist: {} }, registry(tools, '0.3.0'), registry(host, baseline)]) {
    await assert.rejects(inspect((name, version) => name === tools ? missing : registry(name, version)), /incomplete/)
  }
  await assert.rejects(inspect((name, version) => ({ ...registry(name, version), dist: { integrity: 'sha512-' + 'b'.repeat(86) + '==' } })), /integrity changed/)
})

test('preflight catches Node and companion SDK mismatches before smoke', async () => {
  await assert.rejects(inspectRegistry([host], baseline, policy, registry, '24.22.1'), /Node/)
  await assert.rejects(inspectRegistry([host], baseline, policy, registry, '24.24.0', { [cordis]: '4.0.5' }), /cordis/)
})

test('a declaration accepted by DSH cannot mask a stale peer or bundled SDK', () => {
  const packed = { engines: { dsh: baseline }, peerDependencies: { [tools]: baseline } }
  const allow = () => null
  const installed = () => baseline
  checkDelivery(packed, baseline, installed, allow)
  assert.throws(() => checkDelivery(packed, baseline, installed, () => ({ reason: 'unsupported' })), /rejected/)
  assert.throws(() => checkDelivery(packed, baseline, () => '0.2.1-rc.3', allow), /peer/)
  assert.throws(() => checkDelivery({ ...packed, dependencies: { [tools]: '0.2.1-rc.3' } }, baseline, installed, allow), /Bundled/)
})

const sha = '1'.repeat(40)
const report = { status: 'prepared', sha, archiveSha256: 'abc', target: baseline, requiredChecks: policy.checks }
const receipt = { host: baseline, checks: policy.checks }
const actual = { sha, expectedSha: sha, archiveSha256: 'abc', host: baseline }
test('no receipt, skipped cases, a replaced archive or another host are not a pass', () => {
  validateEvidence(report, receipt, actual)
  for (const checks of [[], ['tools'], ['tools', 'tools'], ['tools', 'remove-skipped']]) {
    assert.throws(() => validateEvidence(report, { ...receipt, checks }, actual), /missing or skipped/)
  }
  assert.throws(() => validateEvidence(report, undefined, actual))
  assert.throws(() => validateEvidence(report, { ...receipt, host: '0.3.0' }, actual), /different DSH/)
  assert.throws(() => validateEvidence(report, receipt, { ...actual, host: '0.3.0' }), /different DSH/)
  assert.throws(() => validateEvidence(report, receipt, { ...actual, archiveSha256: 'other' }), /Archive/)
})

test('a prior success, stale checkout, or a newer PR head are not reusable', () => {
  verifyHead(report, sha)
  for (const other of ['', '2'.repeat(40)]) {
    assert.throws(() => verifyHead(report, other), /PR head/)
    assert.throws(() => validateEvidence(report, receipt, { ...actual, expectedSha: other }), /Stale/)
    assert.throws(() => validateEvidence(report, receipt, { ...actual, sha: other }), /Stale/)
  }
  assert.throws(() => validateEvidence({ ...report, status: 'passed' }, receipt, actual), /unprepared/)
})
