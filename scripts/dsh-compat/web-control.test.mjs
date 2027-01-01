import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { webControl } from './web-control.mjs'

function fixture(t, source) {
  const dir = mkdtempSync(join(tmpdir(), 'test-web-'))
  const file = join(dir, 'fixture.cjs')
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  writeFileSync(file, [
    "const assert = require('node:assert/strict')",
    "assert.deepEqual(process.argv.slice(2), ['web', '--no-open', '--host', '127.0.0.1', '--port', '0'])",
    "assert.equal(require('node:fs').realpathSync(process.env.HOME), process.cwd())",
    "assert.ok(!require('node:fs').existsSync(process.env.DSH_HOME))",
    "assert.equal(process.env.DSH_TELEMETRY_DISABLED, '1')",
    "assert.equal(process.env.npm_config_offline, 'true')",
    "assert.equal(process.env.GITHUB_TOKEN, undefined)",
    source,
  ].join('\n'))
  return file
}

const started = "console.log('dsh web: http://127.0.0.1:7000/?token=do-not-log'); setInterval(() => {}, 1000)"
test('an empty web profile must stay alive and never return the one-time URL', async (t) => {
  assert.equal(await webControl(fixture(t, started), { settle: 100 }), 'clean')
  assert.equal(await webControl(fixture(t, 'process.exit(1)')), 'exit')
  assert.equal(await webControl(fixture(t, 'setInterval(() => {}, 1000)'), { timeout: 250 }), 'timeout')
})

test('a listening but partially activated host fails independently of the plugin', async (t) => {
  const cli = fixture(t, [
    started,
    "process.stderr.write('dsh: warning: 2 entries did not ')",
    "setTimeout(() => console.error('activate\\napproval: missing systemPrompt'), 50)",
  ].join('\n'))
  assert.equal(await webControl(cli, { settle: 200 }), 'startup')
})
