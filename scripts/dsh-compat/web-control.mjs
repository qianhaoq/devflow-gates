// The dota2.ai acceptance test checks the DSH web startup log. Verify the same
// host without any plugin first, in its own home and the offline namespace.
// Never return or print child output. It contains a one-use session URL.
import { spawn } from 'node:child_process'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'

export async function webControl(cli, { timeout = 45000, settle = 900 } = {}) {
  const bin = realpathSync(cli)
  const home = mkdtempSync(join(tmpdir(), 'dsh-web-'))
  let child, closed, done = false
  try {
    child = spawn(process.execPath, [bin, 'web', '--no-open', '--host', '127.0.0.1', '--port', '0'], {
      cwd: home,
      env: {
        PATH: process.env.PATH, HOME: home, TMPDIR: home, LANG: 'C.UTF-8',
        DSH_HOME: join(home, 'dsh'), DSH_AGENTS_HOME: join(home, 'agents'),
        DSH_TELEMETRY_DISABLED: '1', npm_config_offline: 'true', pnpm_config_offline: 'true',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let ready = false, issue
    const inspect = (stream) => {
      let previous = ''
      stream.setEncoding('utf8')
      stream.on('data', (chunk) => {
        const text = previous + chunk
        if (/did not activate|typert-loader:|already registered|EADDRINUSE/i.test(text)) issue = 'startup'
        if (/https?:\/\/127\.0\.0\.1:\d+/.test(text)) ready = true
        previous = text.slice(-128)
      })
    }
    inspect(child.stdout)
    inspect(child.stderr)
    child.once('error', () => { issue = 'process' })
    closed = new Promise((resolve) => child.once('close', () => {
      done = true
      resolve()
    }))
    const until = Date.now() + timeout
    while (!ready && !issue && !done && Date.now() < until) await wait(50)
    if (ready && !issue && !done) await wait(settle)
    return issue ?? (done ? 'exit' : ready ? 'clean' : 'timeout')
  } finally {
    try {
      if (child && !done) {
        child.kill('SIGTERM')
        const timer = setTimeout(() => child.kill('SIGKILL'), 4000)
        try {
          await closed
        } finally {
          clearTimeout(timer)
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  }
}
