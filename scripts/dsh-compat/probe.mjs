// Run from the plugin checkout. Only prepare can access the registry.
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { parse } from 'yaml'
import { webControl } from './web-control.mjs'
import { host, resolveTarget, inventory, inspectRegistry, checkDelivery, requireCheck, verifyHead, validateEvidence } from './policy.mjs'

const env = process.env
const root = resolve(env.DSH_RUN_DIR)
const output = join(root, 'report.json')
const archives = join(root, 'packages')
const runtime = join(root, 'runtime')
const cli = join(runtime, 'node_modules/.bin/dsh')
const json = path => JSON.parse(readFileSync(path, 'utf8'))
const installed = name => json(join(runtime, 'node_modules', name, 'package.json')).version
const revision = () => execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
const digest = file => createHash('sha256').update(readFileSync(file)).digest('hex')
const getVersion = () => execFileSync(cli, ['--version'], { encoding: 'utf8', timeout: 30000 }).trim()

async function metadata(path) {
  const request = () => fetch('https://registry.npmjs.org/' + path, { signal: AbortSignal.timeout(25000), redirect: 'error' })
  const first = await request().catch(() => null)
  // Allow for transient failures and package publication lag. Never substitute a different version.
  const res = first?.ok ? first : await request()
  requireCheck(res.ok, `npm returned ${res.status} for ${path}`)
  return res.json()
}

async function prepare(report) {
  report.sha = revision()
  requireCheck(report.sha === env.DSH_HEAD_SHA, 'Checked out the wrong revision')
  const policy = json('.github/dsh-compat.json')
  const src = json(policy.manifest)
  if (policy.testDirectory) {
    requireCheck(/^(?:\.?[\w-]+\/)*\.?[\w-]+$/.test(policy.testDirectory), 'Unsafe test directory')
    report.testDirectory = policy.testDirectory
  }
  const files = readdirSync(archives).filter(file => file.endsWith('.tgz'))
  requireCheck(files.length === 1, 'Build must produce exactly one platform archive')
  const file = join(archives, files[0])
  const packed = JSON.parse(execFileSync('tar', ['-xOf', file, 'package/package.json'], { encoding: 'utf8' }))
  const expectedVersion = env.DSH_RELEASE_VERSION || src.version
  if (env.DSH_RELEASE_VERSION)
    requireCheck(digest(file) === env.DSH_RELEASE_SHA256, 'Published package digest mismatch')
  requireCheck(packed.name === src.name && packed.version === expectedVersion && packed.dsh?.bundle?.patch, 'Wrong plugin archive or missing patch declaration')
  Object.assign(report, {
    plugin: packed.name, pluginVersion: packed.version, archive: files[0], archiveSha256: digest(file),
    baseline: policy.baseline, requiredChecks: policy.checks, requested: env.DSH_TARGET || 'latest',
  })
  report.stage = 'inventory'
  const workspace = existsSync('pnpm-workspace.yaml') ? parse(readFileSync('pnpm-workspace.yaml', 'utf8')) : {}
  report.sdk = inventory(policy, existsSync('package.json') ? [json('package.json'), src] : [src], workspace, packed)
  report.stage = 'registry'
  const tags = await metadata('-/package/@deepseek-ai%2fdsh/dist-tags')
  const target = resolveTarget(report.requested, tags, policy)
  report.target = target
  report.latest = tags.latest
  report.registry = await inspectRegistry(report.sdk.packages, target, policy, (name, version) =>
    metadata(`${name.replace('/', '%2f')}/${version}`), process.versions.node, report.sdk.companionPins)
  if (env.DSH_EXPECTED_INTEGRITY)
    requireCheck(report.registry.integrity === env.DSH_EXPECTED_INTEGRITY, 'Registry changed after discovery')
  report.stage = 'host'
  mkdirSync(runtime, { recursive: true })
  writeFileSync(join(runtime, 'package.json'), '{"private":true}')
  execFileSync('npm', ['install', '--no-fund', '--no-audit', '--ignore-scripts', '--save-exact', `${host}@${target}`],
    { cwd: runtime, stdio: 'inherit', timeout: 360000 })
  const pin = json(join(runtime, 'package-lock.json')).packages[`node_modules/${host}`]
  requireCheck(pin.version === target && pin.integrity === report.registry.integrity, 'npm installed a different release')
  report.actualHost = getVersion()
  requireCheck(report.actualHost === target && installed('@deepseek-ai/dsh-app-boot') === target, 'Mismatched DSH CLI or app boot')
  report.stage = 'declaration'
  const boot = await import(pathToFileURL(join(runtime, 'node_modules/@deepseek-ai/dsh-app-boot/lib/index.js')))
  report.engines = packed.engines
  report.peers = packed.peerDependencies
  checkDelivery(packed, target, installed, boot.evaluatePluginCompatibility)
  report.status = 'prepared'
  report.stage = 'smoke'
}

async function smoke(report) {
  const dir = mkdtempSync(join(root, 'smoke-'))
  const receipt = join(dir, 'passed.json')
  const file = join(archives, report.archive)
  report.stage = 'inputs'
  requireCheck(report.status === 'prepared' && report.sha === revision() && report.sha === env.DSH_HEAD_SHA,
    'Refusing to execute a different checkout')
  requireCheck(digest(file) === report.archiveSha256 && getVersion() === report.target, 'Smoke inputs have changed')
  if (report.repository === 'qianhaoq/dota2.ai') {
    report.stage = 'web-host'
    report.webHost = await webControl(cli)
    requireCheck(report.webHost === 'clean', 'Standalone DSH web failed before plugin installation: ' + report.webHost)
  }
  const prefix = report.testDirectory ? ['--prefix', report.testDirectory] : []
  report.stage = 'smoke'
  execFileSync('npm', [...prefix, 'run', 'test:dsh-compat'], {
    stdio: 'inherit', timeout: 600000,
    env: {
      PATH: env.PATH, HOME: env.HOME, TMPDIR: dir, LANG: 'C.UTF-8', CI: 'true',
      DSH_HOME: join(dir, 'home'), DSH_AGENTS_HOME: join(dir, 'agents'), DSH_TELEMETRY_DISABLED: '1',
      DSH_BIN: cli, DSH_VERSION: report.target, DSH_PACKAGE: file, DSH_COMPAT_RECEIPT: receipt,
      npm_config_offline: 'true', pnpm_config_offline: 'true',
    },
  })
  report.stage = 'evidence'
  requireCheck(existsSync(receipt), 'No smoke receipt. A skipped test cannot establish compatibility')
  const evidence = json(receipt)
  validateEvidence(report, evidence, {
    sha: revision(), expectedSha: env.DSH_HEAD_SHA, archiveSha256: digest(file), host: getVersion(),
  })
  report.checks = evidence.checks
  report.status = 'passed'
  report.stage = 'complete'
}

const mode = process.argv[2]
const report = mode !== 'prepare' && existsSync(output) ? json(output) : {
  schema: 1, repository: env.GITHUB_REPOSITORY, sha: env.DSH_HEAD_SHA, node: process.versions.node,
  status: 'failed', stage: 'build',
}
if (mode === 'summary') {
  if (report.status === 'passed' && env.DSH_CURRENT_SHA !== undefined) {
    try {
      verifyHead(report, env.DSH_CURRENT_SHA)
    } catch {
      report.status = 'failed'
      report.stage = 'stale-head'
    }
  }
  if (report.status !== 'passed') report.status = 'failed'
  const safe = value => String(value ?? 'unknown').replace(/[^A-Za-z0-9@./_-]/g, '?').slice(0, 220)
  const summary = [
    '### DSH compatibility',
    `Result: ${report.status} (${report.stage})`,
    `Revision: ${report.sha}`,
    `Plugin: ${safe(report.plugin)}@${safe(report.pluginVersion)}`,
    `Baseline: ${safe(report.baseline)} · Target: ${safe(report.target)} · Actual: ${safe(report.actualHost)}`,
    `Archive SHA-256: ${report.archiveSha256 ?? 'unavailable'}`,
    ...(report.webHost ? ['Standalone DSH web: ' + safe(report.webHost)] : []),
    `Passed cases: ${report.checks?.join(', ') || 'unverified'}`,
  ].join('\n\n')
  if (env.GITHUB_STEP_SUMMARY) appendFileSync(env.GITHUB_STEP_SUMMARY, summary + '\n')
  else console.log(summary)
  if (report.status !== 'passed') process.exitCode = 1
} else {
  try {
    if (mode === 'prepare') await prepare(report)
    else if (mode === 'smoke') await smoke(report)
    else throw new Error('Expected prepare, smoke or summary')
  } catch (error) {
    report.status = 'failed'
    // Keep raw child output and environment out of the uploaded report.
    console.error(`DSH ${report.stage} failed:`, error.message)
    process.exitCode = 1
  }
}
mkdirSync(root, { recursive: true })
writeFileSync(output, JSON.stringify(report, null, 2) + '\n')
