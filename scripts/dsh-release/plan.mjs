import assert from 'node:assert/strict'
import { appendFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { checkTag, github, inspectRelease } from './coach-release.mjs'
import { project } from '../dsh-compat/watch-policy.mjs'
import { authorize, coach, decide, lookup, names, targets, checkPublished } from './policy.mjs'

const env = process.env
const repo = env.GITHUB_REPOSITORY
const profile = authorize(env)
const { manifest, policy } = project(repo, 'plugin')
assert.equal(
  execFileSync('git', ['-C', 'plugin', 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
  env.GITHUB_SHA,
)
const { baseline, baselineIntegrity: integrity } = policy
const isCoach = repo === coach
const [host, current, ...platforms] = await Promise.all([
  lookup('@deepseek-ai/dsh', baseline),
  lookup(profile.plugin),
  ...(isCoach ? names(profile.plugin).map((key) => lookup(key)) : []),
])
assert.equal(host?.name, '@deepseek-ai/dsh')
assert.equal(host.version, baseline)
assert.equal(host.dist.integrity, integrity)
const dry = env.DSH_DRY_RUN === 'true'
const { version, mode } = decide({
  repo,
  profile,
  source: manifest,
  baseline,
  integrity,
  current,
  platforms,
  dry,
})
const matrix = {
  include: Object.entries(targets)
    .filter(([target]) => isCoach || target === 'linux-x64')
    .map(([target, os]) => ({ target, os })),
}
let assets = false
if (isCoach && mode === 'current') {
  for (const [i, name] of names(profile.plugin).entries()) {
    const pkg = platforms[i]?.version === version ? platforms[i] : await lookup(name, version)
    checkPublished(pkg, repo, name)
    assert.equal(pkg.version, version)
    assert.deepEqual(pkg.dshRelease, current.dshRelease)
  }
  const release = await fetch('https://api.github.com/repos/' + repo + '/releases/tags/v' + version, {
    headers: { Authorization: 'Bearer ' + env.GH_TOKEN },
    redirect: 'error',
    signal: AbortSignal.timeout(20000),
  })
  if (release.status === 404) assets = true
  else {
    assert(release.ok, 'Could not check the offline release')
    assets = inspectRelease(await release.json(), version, current.dshRelease.sha).incomplete
    if (!assets) await checkTag(version, current.dshRelease.sha, github)
  }
}
const fields = {
  mode,
  version,
  host: baseline,
  integrity,
  assets,
  matrix: JSON.stringify(matrix),
  run: assets ? current.dshRelease.run : env.GITHUB_RUN_ID,
  attempt: assets ? current.dshRelease.attempt : env.GITHUB_RUN_ATTEMPT,
}
for (const [k, v] of Object.entries(fields)) appendFileSync(env.GITHUB_OUTPUT, `${k}=${v}\n`)
const summary = `${profile.plugin}@${version} · DSH ${baseline} · ${dry ? 'rehearsal' : mode}${assets ? ' · recover offline release' : ''}`
console.log(summary)
appendFileSync(env.GITHUB_STEP_SUMMARY, summary + '\n')
