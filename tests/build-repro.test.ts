import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'

test('plugin builds are byte-identical across source roots', t => {
  const root = resolve(import.meta.dirname, '..')
  const temp = mkdtempSync(join(tmpdir(), 'plugin-build-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))

  function build(cwd: string) {
    mkdirSync(cwd, { recursive: true })
    for (const input of ['src', 'package.json', 'package-lock.json', 'tsconfig.json', 'tsdown.config.ts']) {
      cpSync(join(root, input), join(cwd, input), { recursive: true })
    }
    symlinkSync(join(root, 'node_modules'), join(cwd, 'node_modules'), 'junction')
    execFileSync(process.execPath, [join(root, 'node_modules/.bin/tsdown')], {
      cwd, stdio: 'pipe', env: { ...process.env, HOME: cwd, npm_config_offline: 'true' },
    })
    return ['client.js', 'index.js', 'client.js.map'].map(file => {
      const data = readFileSync(join(cwd, 'lib', file))
      for (const path of [cwd, root]) {
        assert.ok(!data.includes(path), file + ' contains an absolute source path')
      }
      if (file === 'client.js') assert.ok(data.includes('status-card.module.css'))
      return createHash('sha256').update(data).digest('hex')
    })
  }

  const first = build(join(temp, 'first'))
  assert.deepEqual(build(join(temp, 'nested', 'second')), first)
  t.diagnostic(JSON.stringify(first))
})
