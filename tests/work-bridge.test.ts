import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { fork } from 'node:child_process'
import { once, on } from 'node:events'
import { startBridge } from '../src/work-bridge.ts'

const channel = 'einzbern.sidebar.137'
const host = '127.0.0.1'
const handle = 'a'.repeat(64)
const code = 'b'.repeat(64)
const sessionId = 'fresh'
const expiresAt = new Date(Date.now() + 60000).toISOString()

if (process.argv.includes('--fixture')) {
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const server = createServer()
  server.listen(0, host)
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address === 'object')
  const session = { header: { id: sessionId, cwd: '/' } }
  const mode = process.argv[3]
  const workspace = { id: 'native', path: '/', sessionIds: [] as string[] }
  let present = true
  process.on('message', (message: string) => {
    if (message === 'delete') present = false
    if (message === 'detach') workspace.sessionIds.length = 0
    if (message === 'move') workspace.path = '/tmp'
  })
  startBridge({
    webServer: { host, protocol: 'http:', port: address.port, register(route) {
      assert.equal(route.auth, 'required')
      server.on('request', (req, res) => {
        void route.handler(req, res, req.headers.cookie === 'login=a' ? peer : { ...peer })
      })
      return () => { server.close() }
    } },
    workspaceRegistry: {
      async create(path) {
        assert.equal(path, '/')
        return workspace
      },
      get: id => present && workspace.id === id ? workspace : undefined,
      list: () => mode === 'duplicate' ? [workspace, { ...workspace, id: 'second' }] : present ? [workspace] : [],
    },
    sessions: { list: () => mode === 'reuse' ? [session] : [], get: () => session },
    sessionController: { async create(input) {
      assert.deepEqual(input, { workspaceId: 'native' })
      if (mode !== 'missing') workspace.sessionIds.push(sessionId)
      return { sessionId }
    } },
  })
  process.send?.({ port: address.port })
} else {
  for (const mode of ['duplicate', 'missing', 'reuse', 'delete', 'detach', 'move']) {
    test('reject invalid workspace session ownership on ' + mode, { timeout: 5000 }, async t => {
      const child = fork(new URL(import.meta.url), ['--fixture', mode], { execArgv: [] })
      t.after(() => { child.kill() })
      const messages = on(child, 'message')
      const next = async () => (await messages.next()).value![0]
      assert.equal((await next()).type, 'ready')
      await next()
      child.send({ channel, type: 'create', handle, cwd: '/', expiresAt })
      if (['delete', 'detach', 'move'].includes(mode)) {
        assert.equal((await next()).type, 'created')
        child.send({ channel, type: 'bound', handle, sessionId })
        child.send(mode)
      }
      assert.deepEqual(await next(), { channel, type: 'failed', handle })
    })
  }

  test('fork IPC, native session check, browser pairing, renewal and revocation', { timeout: 8000 }, async t => {
    const child = fork(new URL(import.meta.url), ['--fixture'], { execArgv: [] })
    t.after(() => { child.kill() })
    const messages = on(child, 'message')
    const next = async () => (await messages.next()).value![0]
    const send = (type: string, fields: object) => child.send({ channel, type, handle, ...fields })
    assert.deepEqual(await next(), { channel, type: 'ready', pid: child.pid })
    const origin = 'http://' + host + ':' + (await next()).port
    function post(body: object, headers: Record<string, string> = {}) {
      return fetch(origin + '/mana-orchestrate/sidebar', {
        method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', origin, cookie: 'login=a', 'sec-fetch-site': 'same-origin', ...headers },
      })
    }
    send('pair', { secret: code })
    send('create', { cwd: '/', expiresAt })
    assert.deepEqual(await next(), { channel, type: 'created', handle, sessionId, cwd: '/', pid: child.pid })
    const pair = { type: 'pair', code }
    assert.equal((await post(pair, { origin: 'http://localhost' })).status, 403)
    assert.equal((await post(pair, { forwarded: 'for=localhost' })).status, 403)
    assert.equal((await post({ type: 'available' })).status, 204)
    const stream = await post(pair)
    assert.equal(stream.status, 200)
    const reader = stream.body!.pipeThrough(new TextDecoderStream()).getReader()
    const rows = async () => JSON.parse((await reader.read()).value!)
    assert.deepEqual(await rows(), [])
    assert.equal((await post(pair)).status, 403)
    send('bound', { sessionId })
    const [{ capability }] = await rows()
    assert.notEqual(capability, handle)
    const read = { type: 'read', capability }
    assert.equal((await post(read, { cookie: 'login=b' })).status, 403)
    assert.equal((await post({ type: 'read', sessionId })).status, 403)
    const stale = post(read)
    const old = await next()
    assert.equal(old.type, 'read')
    send('renew', { sessionId, expiresAt })
    assert.equal((await stale).status, 403)
    const [renewed] = await rows()
    assert.notEqual(renewed.capability, capability)
    assert.equal((await post(read)).status, 403)
    const fresh = post({ type: 'read', capability: renewed.capability })
    const request = await next()
    const projection = { status: 'ready', items: [{ key: 'TEST' }] }
    send('result', { requestId: old.requestId, sessionId, projection: { status: 'hidden' } })
    send('result', { requestId: request.requestId, sessionId, projection })
    assert.deepEqual(await (await fresh).json(), projection)
    const changed = post({ type: 'read', capability: renewed.capability })
    send('result', { requestId: (await next()).requestId, sessionId, projection: { status: 'hidden' } })
    assert.deepEqual(await (await changed).json(), { status: 'hidden' })
    assert.deepEqual(await rows(), [])
    assert.equal((await post({ type: 'read', capability: renewed.capability })).status, 403)
    send('renew', { sessionId, expiresAt })
    const [latest] = await rows()
    assert.notEqual(latest.capability, renewed.capability)
    send('revoke', {})
    assert.deepEqual(await rows(), [])
    send('renew', { sessionId, expiresAt })
    assert.equal((await post({ type: 'read', capability: renewed.capability })).status, 403)
    await reader.cancel()
  })
}

test('combined profile never registers legacy model events', async () => {
  const { apply } = await import('../src/index.ts')
  const previous = process.env.EINZBERN_DSH_WEB
  try {
    process.env.EINZBERN_DSH_WEB = 'combined'
    apply({ inject() {}, on() { assert.fail('legacy event') } } as never, {})
  } finally {
    if (previous === undefined) delete process.env.EINZBERN_DSH_WEB
    else process.env.EINZBERN_DSH_WEB = previous
  }
})
