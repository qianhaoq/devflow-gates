import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { networkInterfaces } from 'node:os'

const { DSH_BIN, DSH_VERSION, DSH_PACKAGE, DSH_COMPAT_RECEIPT, DSH_HOME } = process.env
mkdirSync(DSH_HOME, { recursive: true })
if (process.platform === 'linux') {
  const network = Object.values(networkInterfaces()).flat()
  assert.ok(network.some(info => info.address === '127.0.0.1'))
  assert.ok(network.every(info => info.internal), 'smoke must have loopback access only')
}
const dsh = (...args) => execFileSync(DSH_BIN, args, { encoding: 'utf8', cwd: DSH_HOME }).trim()
const host = dsh('--version')
assert.equal(host, DSH_VERSION)
dsh('plugin', '--profile', 'web', 'add', DSH_PACKAGE)
assert.match(dsh('--profile', 'web', '--dump-config'), /dsh-compat-fixture/)
dsh('plugin', '--profile', 'web', 'remove', 'dsh-compat-fixture')
assert.doesNotMatch(dsh('--profile', 'web', '--dump-config'), /dsh-compat-fixture/)
writeFileSync(DSH_COMPAT_RECEIPT, JSON.stringify({ host, checks: ['install', 'remove'] }))
