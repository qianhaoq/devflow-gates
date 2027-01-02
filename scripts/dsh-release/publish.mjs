import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { authorize, checkPublished, coach, lookup, stamp } from './policy.mjs'
import { archives, offlineFiles } from './artifacts.mjs'

export async function verifyLive(entry, repo, release, get = lookup) {
  const p = await get(entry.name)
  if (!p || p.version !== entry.version) return false
  checkPublished(p, repo, entry.name)
  assert.deepEqual(p.dshRelease, release)
  assert.equal(p.dist.integrity, entry.integrity, 'Registry bytes do not match the tested archive')
  return true
}

// npm may accept the PUT several minutes before both metadata endpoints and
// the archive are visible. Retry only the reads, never the publish itself.
export async function waitForPublication(
  entry,
  repo,
  release,
  { get = lookup, download = fetch, pause = wait, now = Date.now } = {},
) {
  const deadline = now() + 15 * 60_000
  const expected =
    'https://registry.npmjs.org/' +
    entry.name +
    '/-/' +
    entry.name.split('/').at(-1) +
    '-' +
    entry.version +
    '.tgz'
  const check = async () => {
    for (const version of ['latest', entry.version]) {
      const data = await get(entry.name, version)
      if (!data || (version === 'latest' && data.version !== entry.version)) return false
      assert(await verifyLive(entry, repo, release, () => data), 'Unexpected version in registry response')
      assert.equal(data.dist.tarball, expected)
    }
    const response = await download(expected, {
      redirect: 'error',
      headers: { 'cache-control': 'no-cache' },
      signal: AbortSignal.timeout(120_000),
    })
    if (!response.ok) {
      await response.body?.cancel()
      if ([404, 408, 429].includes(response.status) || response.status >= 500) return false
      throw new Error('npm download HTTP ' + response.status + ' for ' + entry.name)
    }
    const hash = createHash('sha512')
    for await (const chunk of response.body) hash.update(chunk)
    assert.equal(
      'sha512-' + hash.digest('base64'),
      entry.integrity,
      'Downloaded bytes differ from the tested archive',
    )
    return true
  }
  while (now() < deadline) {
    try {
      if (await check()) return
    } catch (error) {
      if (
        !error.transientRegistryFailure &&
        error.name !== 'TimeoutError' &&
        !['ECONNRESET', 'EAI_AGAIN', 'ETIMEDOUT', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(
          error.cause?.code,
        )
      )
        throw error
    }
    await pause(15_000)
  }
  throw new Error('npm metadata and archive did not converge for ' + entry.name)
}

async function verifyMain(repo, sha) {
  const result = await fetch('https://api.github.com/repos/' + repo + '/git/ref/heads/main', {
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  assert(result.ok, 'Cannot verify current main')
  assert.equal((await result.json()).object.sha, sha, 'Main changed. Replan before publishing.')
}

// The optional dependencies can propagate together. Never send the main
// package until every platform can be downloaded and verified independently.
export async function publishInOrder(packages, plugin, publish, verify) {
  assert.equal(packages.at(-1)?.name, plugin)
  assert(!packages.slice(0, -1).some((entry) => entry.name === plugin))
  for (const group of [packages.slice(0, -1), packages.slice(-1)]) {
    for (const entry of group) await publish(entry)
    await Promise.all(group.map(verify))
  }
}

async function run(env) {
  const { plugin } = authorize(env)
  const dry = env.DSH_DRY_RUN === 'true'
  assert.match(env.DSH_PLUGIN_VERSION, /^\d+\.\d+\.\d+$/)
  const repo = env.GITHUB_REPOSITORY
  const release = stamp(env)
  const spec = { repo, plugin, version: env.DSH_PLUGIN_VERSION, stamp: release }
  const packages = archives('incoming', spec)
  if (repo === coach) offlineFiles('incoming', spec)
  if (!dry) {
    assert(env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN, 'Missing npm OIDC grant')
    assert(!env.NODE_AUTH_TOKEN && !env.NPM_TOKEN)
    await verifyMain(repo, release.sha)
    for (const entry of packages) {
      const prior = await lookup(entry.name)
      checkPublished(prior, repo, entry.name)
      assert.equal(
        await lookup(entry.name, entry.version),
        null,
        'Version already exists. Re-run the planner.',
      )
    }
  }
  await publishInOrder(
    packages,
    plugin,
    async (entry) => {
      if (!dry) await verifyMain(repo, release.sha)
      execFileSync(
        'npm',
        [
          'publish',
          './' + entry.path,
          '--access',
          'public',
          '--tag',
          'latest',
          '--ignore-scripts',
          '--registry=https://registry.npmjs.org/',
          dry ? '--dry-run' : '--provenance',
        ],
        { stdio: 'inherit' },
      )
    },
    async (entry) => {
      if (!dry) await waitForPublication(entry, repo, release)
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${entry.name}@${entry.version} — ${entry.integrity}\n\n`)
    },
  )
}
if (import.meta.main) await run(process.env)
