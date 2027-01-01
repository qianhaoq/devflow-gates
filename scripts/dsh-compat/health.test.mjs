import test from 'node:test'
import assert from 'node:assert/strict'
import { heartbeat, monitor } from './health.mjs'
import { repositories } from './watch-policy.mjs'

const [dota, coach, wx, manga] = Object.keys(repositories)
const now = Date.parse('2027-01-01T17:30:00Z')
test('a stale or inactive schedule is distinguishable from a deliberate pause and an unmerged workflow', async () => {
  async function state(status, created_at) {
    return heartbeat(
      coach,
      'test',
      async (url) => {
        if (!status) return new Response(null, { status: 404 })
        if (url.endsWith('.yml')) return Response.json({ state: status, created_at: '2026-12-01T10:00:00Z' })
        assert.match(url, /event=schedule/)
        return Response.json({ workflow_runs: [{ created_at }] })
      },
      now,
    )
  }
  assert.equal(await state('active', '2027-01-01T12:00:00Z'), 'running')
  assert.equal(await state('active', '2026-12-31T12:00:00Z'), 'stopped')
  assert.equal(await state('disabled_inactivity'), 'stopped')
  assert.equal(await state('disabled_manually'), 'inactive')
  assert.equal(await state(null), 'inactive')
  await assert.rejects(heartbeat('untrusted/other', 'test'), /Unknown/)
})
test('only one live predecessor alerts for consecutive outages; recovery closes that incident', async () => {
  let stopped = [coach, wx]
  const status = (repo) => (stopped.includes(repo) ? 'stopped' : 'running')
  const issues = []
  const git = {
    incidents: async () => [...issues],
    openIncident: async (title, body) => issues.push({ number: issues.length + 1, title, body }),
    updateIncident: (id, data) => {
      assert.equal(data.state, 'closed')
      issues.splice(
        issues.findIndex((x) => x.number === id),
        1,
      )
    },
  }
  await monitor(git, manga, status)
  assert.equal(issues.length, 0)
  await monitor(git, dota, status)
  await monitor(git, dota, status)
  assert.equal(issues.length, 2)
  assert.ok(issues.every((i) => i.body.includes('@qianhaoq ')))
  await monitor(git, dota, () => {
    throw new Error('temporary read failure')
  })
  assert.equal(issues.length, 2)
  stopped = []
  await monitor(git, dota, status)
  assert.equal(issues.length, 0)
})
