import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { repositories } from '../dsh-compat/repositories.mjs'

export const coach = 'qianhaoq/qh-dsh-dota-coach'
export const targets = {
  'linux-x64': 'ubuntu-24.04',
  'windows-x64': 'windows-2022',
  'darwin-arm64': 'macos-15',
  'darwin-x64': 'macos-15-intel',
}
export const names = (plugin) => Object.keys(targets).map((t) => plugin + '-' + t)
export const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
export const sha = /^[a-f0-9]{40}$/
const stable = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})$/
const host = /^(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})\.(0|[1-9]\d{0,6})(?:-rc\.(0|[1-9]\d{0,6}))?$/

function compare(a, b) {
  const key = (v) =>
    host
      .exec(v)
      .slice(1)
      .map((s) => (s == null ? Infinity : Number(s)))
  const y = key(b)
  for (const [i, n] of key(a).entries()) if (n !== y[i]) return n - y[i]
  return 0
}

export function identity(repo, id) {
  assert(
    Object.hasOwn(repositories, repo) && repo !== 'qianhaoq/dota2.ai' && String(repositories[repo].id) === id,
    'Unsupported publishing repository',
  )
  return repositories[repo]
}

export function authorize(env) {
  const profile = identity(env.GITHUB_REPOSITORY, env.GITHUB_REPOSITORY_ID)
  assert.equal(env.GITHUB_REF, 'refs/heads/main')
  assert.match(env.GITHUB_SHA, sha)
  assert.equal(
    env.GITHUB_WORKFLOW_REF,
    env.GITHUB_REPOSITORY + '/.github/workflows/dsh-publish.yml@refs/heads/main',
  )
  assert.notEqual(env.DSH_PAUSED, 'true')
  assert(['true', 'false'].includes(env.DSH_DRY_RUN))
  if (env.GITHUB_EVENT_NAME === 'workflow_dispatch') {
    assert.equal(json(env.GITHUB_EVENT_PATH).inputs.dry_run, env.DSH_DRY_RUN)
  } else {
    assert.equal(env.DSH_DRY_RUN, 'false')
    if (env.GITHUB_EVENT_NAME === 'repository_dispatch') {
      assert.equal(env.GITHUB_ACTOR, 'github-actions[bot]')
      assert.equal(json(env.GITHUB_EVENT_PATH).action, 'dsh-plugin-release-check')
    } else assert.equal(env.GITHUB_EVENT_NAME, 'push')
  }
  if (env.DSH_DRY_RUN === 'false') assert.equal(env.DSH_ENABLED, 'true')
  return profile
}

export function verifyStamp(stamp) {
  assert.match(stamp.sha, sha)
  assert.match(stamp.host, host)
  assert.match(stamp.integrity, /^sha512-[A-Za-z0-9+/]{86}==$/)
  assert.match(stamp.run, /^[1-9]\d{0,17}$/)
  assert.match(stamp.attempt, /^[1-9]\d{0,5}$/)
  return stamp
}
export function stamp(env) {
  return verifyStamp({
    sha: env.GITHUB_SHA,
    host: env.DSH_HOST,
    integrity: env.DSH_INTEGRITY,
    run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT,
  })
}
export function checkPublished(data, repo, name) {
  assert.equal(data.name, name)
  assert.match(data.version, stable)
  assert.equal(data.repository?.url, 'git+https://github.com/' + repo + '.git')
  assert.match(data.dist.integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/)
  assert(data.dist.tarball.startsWith('https://registry.npmjs.org/'))
  verifyStamp(data.dshRelease)
}

// Only the tested host changes the release decision. Never infer compatibility
// from a source tag or let unrelated main commits churn registry versions.
export function decide({ repo, profile, source, baseline, integrity, current, platforms, dry }) {
  assert.equal(source.name, profile.plugin)
  assert.match(source.version, stable)
  assert.match(baseline, host)
  assert.match(integrity, /^sha512-[a-zA-Z0-9+/]{86}==$/)
  const expected = repo === coach ? names(profile.plugin) : []
  assert.equal(platforms.length, expected.length)
  platforms.forEach((p, i) => {
    if (p) checkPublished(p, repo, expected[i])
  })
  if (current) {
    checkPublished(current, repo, profile.plugin)
    const change = compare(baseline, current.dshRelease.host)
    assert(change >= 0, 'Refusing to downgrade DSH')
    if (!change) {
      assert.equal(current.dshRelease.integrity, integrity, 'Published host integrity drift')
      for (const key of expected) assert.equal(current.optionalDependencies?.[key], current.version)
      if (!dry) return { mode: 'current', version: current.version }
    }
  } else assert(dry, 'First publication requires a verified rehearsal and npm owner login')
  // A partial multi-package publish may have consumed a version. Never
  // overwrite or silently reuse an orphaned native package.
  let version = source.version
  for (const prior of [...platforms, current].filter(Boolean)) {
    if (compare(prior.version, version) >= 0) {
      const [major, minor, patch] = prior.version.split('.')
      version = major + '.' + minor + '.' + (Number(patch) + 1)
    }
  }
  assert.match(version, stable)
  return { mode: 'build', version }
}

export async function lookup(name, version = 'latest') {
  const url = 'https://registry.npmjs.org/' + name.replace('/', '%2f') + '/' + version
  const response = await fetch(url, {
    redirect: 'error',
    headers: { 'cache-control': 'no-cache' },
    signal: AbortSignal.timeout(30000),
  })
  if (!response.ok) {
    await response.body?.cancel()
    if (response.status === 404) return null
    if ([408, 429].includes(response.status) || response.status >= 500) {
      throw Object.assign(new Error('npm metadata HTTP ' + response.status + ' for ' + name), {
        transientRegistryFailure: true,
      })
    }
  }
  assert(response.ok, `npm ${name}@${version}: HTTP ${response.status}`)
  return response.json()
}
