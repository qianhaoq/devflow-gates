// Ephemeral build tree only. Never commit the generated version or release stamp.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { renameSync, writeFileSync } from 'node:fs'
import { authorize, coach, json, stamp } from './policy.mjs'

const env = process.env
const { manifest, plugin } = authorize(env)
const pkg = json(manifest)
const policy = json('.github/dsh-compat.json')
assert.equal(policy.manifest, manifest)
assert.equal(policy.baseline, env.DSH_HOST)
assert.equal(policy.baselineIntegrity, env.DSH_INTEGRITY)
assert.equal(pkg.name, plugin)
assert.match(env.DSH_PLUGIN_VERSION, /^\d+\.\d+\.\d+$/)
pkg.version = env.DSH_PLUGIN_VERSION
pkg.dshRelease = stamp(env)
const full = JSON.stringify(pkg, null, 2) + '\n'
writeFileSync(manifest, full)
// All compilation has already finished. Registry installs must not need the
// development toolchain or grant permission to prepare/postinstall scripts.
if (env.GITHUB_REPOSITORY !== coach) {
  delete pkg.scripts
  delete pkg.devDependencies
  delete pkg.packageManager
  try {
    writeFileSync(manifest, JSON.stringify(pkg, null, 2) + '\n')
    const [archive] = JSON.parse(
      execFileSync(
        'npm',
        [
          'pack',
          '--ignore-scripts',
          '--json',
          '--pack-destination',
          '../out',
          env.GITHUB_REPOSITORY === 'qianhaoq/MangaBabel' ? './plugin' : '.',
        ],
        { encoding: 'utf8' },
      ),
    )
    assert.equal(archive.name, plugin)
    assert.match(archive.filename, /^[a-z0-9.-]+\.tgz$/)
    renameSync('../out/' + archive.filename, '../out/plugin.tgz')
  } finally {
    // Restore the project's test commands for the real-host probe.
    writeFileSync(manifest, full)
  }
}
