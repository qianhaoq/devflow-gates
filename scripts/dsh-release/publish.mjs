import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { appendFileSync } from 'node:fs'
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

async function verifyMain(repo, sha) {
  const result = await fetch('https://api.github.com/repos/' + repo + '/git/ref/heads/main', {
    headers: { Authorization: 'Bearer ' + process.env.GH_TOKEN },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  assert(result.ok, 'Cannot verify current main')
  assert.equal((await result.json()).object.sha, sha, 'Main changed. Replan before publishing.')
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
  for (const entry of packages) {
    if (!dry && entry.name === plugin) await verifyMain(repo, release.sha)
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
    if (!dry) {
      let ready = false
      for (let attempt = 0; attempt < 24; attempt++) {
        if (await verifyLive(entry, repo, release)) {
          ready = true
          break
        }
        await wait(5000)
      }
      assert(ready, 'npm latest did not converge for ' + entry.name)
    }
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${entry.name}@${entry.version} — ${entry.integrity}\n\n`)
  }
}
if (import.meta.main) await run(process.env)
