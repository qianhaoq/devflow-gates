// The plan job reads data at a pinned default-branch commit. No plugin code,
// lifecycle hooks, repository .npmrc or pnpmfile run while preparing a diff.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { parse } from 'yaml'
import semver from 'semver'
import { host, requireCheck, resolveTarget } from './policy.mjs'
import { hash, policyPath, sha, registry } from './watch-policy.mjs'

const helper = '@deepseek-ai/dsh-subprocess-local'
const helperPath = 'scripts/ensure-spawn-helper.mjs'
// The only versioned DSH build approval in Coach. Fail closed if the
// reviewed postinstall changes, even if the package name is identical.
export function checkHelper(manifest, script, version) {
  const scripts = manifest.scripts ?? {}
  requireCheck(
    manifest.name === helper &&
      manifest.version === version &&
      !scripts.preinstall &&
      !scripts.install &&
      scripts.postinstall === 'node ' + helperPath &&
      hash(script) === 'ca5509febf1e6ec1356df121835ebe5ed2f9cace4bdc2ba6d83d41c7e45e0f1b',
    'Review the changed DSH installation script',
  )
}

export async function verifyHelper(project, selected, files) {
  if (project.repo !== 'qianhaoq/qh-dsh-dota-coach') return
  const record = await registry.version(helper, selected.version)
  const entry = parse(files['pnpm-lock.yaml']).packages[helper + '@' + selected.version]
  requireCheck(
    record.dist.tarball.startsWith('https://registry.npmjs.org/') &&
      record.dist.integrity === entry?.resolution.integrity,
    'Unexpected subprocess helper',
  )
  const response = await fetch(record.dist.tarball, { redirect: 'error', signal: AbortSignal.timeout(30000) })
  requireCheck(response.ok, 'Cannot inspect DSH helper')
  const input = Buffer.from(await response.arrayBuffer())
  requireCheck(
    'sha512-' + createHash('sha512').update(input).digest('base64') === record.dist.integrity,
    'Bad helper integrity',
  )
  const unpack = (name) => execFileSync('tar', ['-xzOf', '-', 'package/' + name], { input, timeout: 10000 })
  checkHelper(JSON.parse(unpack('package.json')), unpack(helperPath), selected.version)
}

const dsh = (name) => name === host || name.startsWith(host + '-')
const sections = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']
const guides = {
  'qianhaoq/qh-dsh-dota-coach': [
    'AGENTS.md',
    'README.md',
    'docs/README.en.md',
    'docs/learning-once.md',
    'docs/verification.md',
    'packages/coach/README.md',
    'scripts/learn-once.mjs',
  ],
  'qianhaoq/qh-dsh-weixin': ['README.md', 'README.en.md', 'docs/comparison.md'],
  'qianhaoq/MangaBabel': ['plugin/README.md', 'docs/development.md'],
}
// Preserve the user's layout (including compact JSON). An unrelated field
// with the same string is never silently rewritten.
function editJSON(text, updates) {
  const expected = JSON.parse(text)
  for (const [path, value] of updates) {
    const name = path.at(-1)
    const parent = path.slice(0, -1).reduce((obj, k) => obj[k], expected)
    const old = parent[name]
    const quoted = (s) => JSON.stringify(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const pattern = new RegExp('(' + quoted(name) + '\\s*:\\s*)' + quoted(old), 'g')
    text = text.replace(pattern, (_, prefix) => prefix + JSON.stringify(value))
    parent[name] = value
  }
  assert.deepEqual(JSON.parse(text), expected)
  return text
}

function manifestUpdates(manifest, project, selected) {
  const { version, companions = {} } = selected
  const old = project.policy.baseline
  const updates = []
  const adapt = (range) =>
    semver.satisfies(version, range, { includePrerelease: true }) ? range : range + ' || ' + version
  if (manifest.engines?.dsh) {
    updates.push([['engines', 'dsh'], project.profile.exact ? version : adapt(manifest.engines.dsh)])
  }
  for (const section of sections) {
    for (const [name, pin] of Object.entries(manifest[section] ?? {})) {
      if (dsh(name)) {
        const range = section === 'peerDependencies' && !project.profile.exact
        requireCheck(range || pin === old, 'Refuse to replace mixed SDK pins')
        updates.push([[section, name], range ? adapt(pin) : version])
      } else if (Object.hasOwn(companions, name)) {
        requireCheck(pin === project.sdk.companionPins[name], 'Companion is not pinned')
        updates.push([[section, name], companions[name]])
      }
    }
  }
  for (const [name, pin] of Object.entries(manifest['dota2ai:release']?.peerDependencies ?? {})) {
    if (dsh(name)) updates.push([['dota2ai:release', 'peerDependencies', name], adapt(pin)])
  }
  return updates
}

function coachWorkspace(text, old, version) {
  const expected = parse(text)
  for (const [name, pin] of Object.entries(expected.overrides)) {
    if (!dsh(name)) continue
    requireCheck(pin === old, 'Mixed workspace override')
    expected.overrides[name] = version
    text = text.replace(`'${name}': ${old}`, `'${name}': ${version}`)
  }
  // Only carry forward the existing exact helper, never a wildcard or
  // additional script. This change is explicitly called out for draft review.
  const key = helper + '@'
  requireCheck(expected.allowBuilds[key + old] === true, 'Unknown helper policy')
  delete expected.allowBuilds[key + old]
  expected.allowBuilds[key + version] = true
  text = text.replace(key + old + "'", key + version + "'")
  assert.deepEqual(parse(text), expected)
  return text
}

export function edits(project, selected) {
  const { profile, policy, repo, read } = project
  const { version, integrity, companions = {} } = selected
  resolveTarget(version, {}, { ...policy, baseline: version, baselineIntegrity: integrity })
  requireCheck(semver.gt(version, policy.baseline), 'Refuse a downgrade or empty upgrade')
  for (const [name, next] of Object.entries(companions)) {
    const pin = project.sdk.companionPins[name]
    requireCheck(
      pin && semver.valid(next) && semver.gt(next, pin) && semver.major(next) === semver.major(pin),
      'Unexpected companion change',
    )
  }
  const files = {
    [policyPath]: editJSON(read(policyPath), [
      [['baseline'], version],
      [['baselineIntegrity'], integrity],
    ]),
  }
  for (const file of new Set(['package.json', profile.manifest])) {
    const original = read(file)
    const updated = editJSON(original, manifestUpdates(JSON.parse(original), project, selected))
    if (updated !== original) files[file] = updated
  }
  if (repo === 'qianhaoq/qh-dsh-dota-coach') {
    files['pnpm-workspace.yaml'] = coachWorkspace(read('pnpm-workspace.yaml'), policy.baseline, version)
  }
  for (const file of guides[repo] ?? []) {
    const text = read(file)
    requireCheck(text.includes(policy.baseline), 'Missing documentation or launcher pin in ' + file)
    files[file] = text.replaceAll(policy.baseline, version)
  }
  return files
}

function lockfile(project, files) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-lock-'))
  try {
    for (const file of new Set([
      'package.json',
      project.profile.manifest,
      'pnpm-workspace.yaml',
      'pnpm-lock.yaml',
    ])) {
      mkdirSync(dirname(join(root, file)), { recursive: true })
      writeFileSync(join(root, file), files[file] ?? project.read(file))
    }
    execFileSync(
      'pnpm',
      ['install', '--lockfile-only', '--no-frozen-lockfile', '--ignore-scripts', '--ignore-pnpmfile'],
      {
        cwd: root,
        stdio: 'inherit',
        timeout: 240000,
        env: {
          PATH: process.env.PATH,
          HOME: root,
          CI: 'true',
          npm_config_registry: 'https://registry.npmjs.org/',
        },
      },
    )
    // pnpm may add minimumReleaseAgeExclude entries during resolution.
    // Discard that workspace and wait for the next scan instead of shipping a bypass.
    const after = readFileSync(join(root, 'pnpm-workspace.yaml'), 'utf8')
    const before = files['pnpm-workspace.yaml'] ?? project.read('pnpm-workspace.yaml')
    if (after !== before) {
      const { minimumReleaseAgeExclude: oldExclusions = [], ...oldSettings } = parse(before)
      const { minimumReleaseAgeExclude: exclusions = [], ...newSettings } = parse(after)
      assert.deepEqual(oldSettings, newSettings)
      requireCheck(exclusions.length > oldExclusions.length, 'Unexpected pnpm workspace edit')
      throw Object.assign(new Error('Waiting for pnpm minimum release age'), { code: 'DSH_RELEASE_AGE' })
    }
    return readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

export function validateLock(project, files, selected) {
  const lock = parse(files['pnpm-lock.yaml'])
  const old = parse(project.read('pnpm-lock.yaml'))
  for (const key of ['lockfileVersion', 'settings', 'patchedDependencies']) assert.deepEqual(lock[key], old[key])
  assert.deepEqual(Object.keys(lock.importers).sort(), Object.keys(old.importers).sort())
  assert.deepEqual(
    lock.overrides,
    parse(files['pnpm-workspace.yaml'] ?? project.read('pnpm-workspace.yaml')).overrides,
  )
  for (const [workspace, entry] of Object.entries(lock.importers)) {
    const file = workspace === '.' ? 'package.json' : workspace + '/package.json'
    const manifest = JSON.parse(files[file] ?? project.read(file))
    for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
      const before = old.importers[workspace][section] ?? {}
      const after = entry[section] ?? {}
      assert.deepEqual(Object.keys(after).sort(), Object.keys(before).sort())
      for (const [name, dep] of Object.entries(after)) {
        const wanted = manifest[section]?.[name] ?? manifest.peerDependencies?.[name]
        requireCheck(
          dep.specifier === (wanted ?? before[name].specifier),
          'Inconsistent lockfile specifier ' + name,
        )
        if (dsh(name) || Object.hasOwn(selected.companions ?? {}, name))
          requireCheck(dep.version.split('(')[0] === wanted, 'Wrong direct dependency in lockfile')
      }
    }
  }
  for (const [key, pkg] of Object.entries(lock.packages)) {
    if (old.packages[key]) {
      assert.deepEqual(pkg.resolution, old.packages[key].resolution)
    } else {
      requireCheck(
        /^sha512-[\w+/]{86}==$/.test(pkg.resolution?.integrity) && Object.keys(pkg.resolution).length === 1,
        'Unexpected package resolution',
      )
    }
    if (key === host + '@' + selected.version)
      requireCheck(pkg.resolution.integrity === selected.integrity, 'Host lockfile integrity mismatch')
  }
}

export function makePlan(project, selected, base, resolveLock = lockfile) {
  requireCheck(sha(base), 'Invalid project revision')
  const files = edits(project, selected)
  if (project.profile.exact) files['pnpm-lock.yaml'] = resolveLock(project, files)
  return JSON.stringify({ repo: project.repo, base, selected, files })
}

// The writer accepts only the exact data artifact produced by the plan job.
// Never take a path, shell fragment, ref or commit message from a smoke run.
export function validatePlan(project, selected, base, data, digest) {
  requireCheck(data.length <= 5_000_000 && hash(data) === digest && sha(base), 'Plan digest mismatch')
  const plan = JSON.parse(data)
  const files = edits(project, selected)
  if (project.profile.exact) {
    files['pnpm-lock.yaml'] = plan.files['pnpm-lock.yaml']
    validateLock(project, files, selected)
  }
  assert.deepEqual(plan, { repo: project.repo, base, selected, files })
  return files
}

export function applyPlan(root, files) {
  for (const [file, text] of Object.entries(files)) {
    requireCheck(existsSync(join(root, file)), 'Expected an existing file')
    writeFileSync(join(root, file), text)
  }
}
