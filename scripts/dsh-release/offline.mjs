// Recover the exact tested assets after a successful registry publish,
// including the one-time owner bootstrap. Never rebuild a tag.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { authorize, checkPublished, coach, lookup } from './policy.mjs'
import { archives, offlineFiles } from './artifacts.mjs'
import { verifyLive } from './publish.mjs'
import { describeFiles, github, reconcileRelease, uploadAsset } from './coach-release.mjs'

const env = process.env
const { plugin } = authorize(env)
assert.equal(env.DSH_DRY_RUN, 'false')
assert.equal(env.GITHUB_REPOSITORY, coach)
const pkg = await lookup(plugin)
checkPublished(pkg, coach, plugin)
const { dshRelease: release, version } = pkg
assert.equal(version, env.DSH_PLUGIN_VERSION)
assert.equal(release.host, env.DSH_HOST)
assert.equal(release.integrity, env.DSH_INTEGRITY)
assert.equal(release.run, env.SOURCE_RUN)
assert.equal(release.attempt, env.SOURCE_ATTEMPT)
const gh = (...args) => execFileSync('gh', args, { encoding: 'utf8' })
const run = JSON.parse(gh('api', `repos/${coach}/actions/runs/${release.run}/attempts/${release.attempt}`))
assert.equal(run.head_repository.full_name, coach)
assert.equal(run.head_sha, release.sha)
assert.equal(run.head_branch, 'main')
assert.equal(run.path, '.github/workflows/dsh-publish.yml')
assert(['push', 'workflow_dispatch', 'repository_dispatch'].includes(run.event))
const spec = { repo: coach, plugin, version, stamp: release }
for (const item of archives('incoming', spec)) assert(await verifyLive(item, coach, release))
const files = offlineFiles('incoming', spec)
const notes = [
  `DeepSeek Harness ${release.host} · [npm](https://www.npmjs.com/package/${plugin}/v/${version})`,
  '`dsh plugin --profile web add ' + plugin + '@' + version + '`',
  'Use the registry install for updates in Plugins. Offline installations can use the platform archives and SHA256SUMS.',
  '通过 npm 安装后，可在「插件」中刷新并更新。离线用户可下载对应平台的归档并核对 SHA256SUMS。',
  `[Build and smoke tests](https://github.com/${coach}/actions/runs/${release.run}/attempts/${release.attempt})`,
].join('\n\n')
console.log(
  await reconcileRelease(
    { version, sha: release.sha, notes, files: await describeFiles(files) },
    github,
    uploadAsset,
  ),
)
