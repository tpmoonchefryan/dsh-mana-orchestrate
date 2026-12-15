import type { Context } from '@deepseek-ai/cordis'
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { realpathSync, statSync } from 'node:fs'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { isAbsolute } from 'node:path'

const channel = 'einzbern.sidebar.137'
const path = '/mana-orchestrate/sidebar'
const token = /^[a-f0-9]{64}$/
interface Peer { principal: { kind: string }, signal: AbortSignal }
interface Session { header: { id: string, cwd: string } }
interface Workspace { id: string, path: string, sessionIds: readonly string[] }
interface Host {
  workspaceRegistry: { create(path: string): Promise<Workspace>, list(): Workspace[], get(id: string): Workspace | undefined }
  webServer: {
    host: string, port: number, protocol: string
    register(route: {
      kind: 'exact', path: string, auth: 'required'
      handler(req: IncomingMessage, res: ServerResponse, peer?: Peer): Promise<void>
    }): () => void
  }
  sessions: { list(): Session[], get(id: string): Session | undefined }
  sessionController: { create(input: { workspaceId: string }): Promise<{ sessionId: string }> }
}
interface Grant {
  handle: string
  cwd: string
  expires: number
  workspaceId?: string
  session?: Session
  sessionId?: string
  bound?: boolean
  capability?: string
}
interface Message {
  channel: string
  type: string
  handle: string
  secret: string
  sessionId: string
  cwd: string
  expiresAt: string
  requestId: string
  projection?: { status: string, items?: unknown[] }
}

export function installWorkBridge(ctx: Context) {
  if (!process.connected || !process.send) return
  ctx.inject(['webServer', 'sessionController', 'sessions', 'workspaceRegistry'], scope => {
    scope.effect(() => startBridge(scope as unknown as Host), 'mana work controller')
  })
}

// The launcher owns all business authorization. This process only maps its
// private handles onto newly created live sessions and one browser login.
export function startBridge({ webServer, sessions, sessionController, workspaceRegistry }: Host) {
  const parent = process.ppid
  const grants = new Map<string, Grant>()
  const seen = new Set<string>()
  const pending = new Map<string, { grant: Grant, response: ServerResponse }>()
  let pair: { code: string, until: number } | undefined
  let browser: { peer: Peer, stream: ServerResponse } | undefined
  let closed = false
  function live() {
    return !closed && process.connected && process.ppid === parent
  }
  if (!live() || webServer.host !== '127.0.0.1' || webServer.protocol !== 'http:') return () => {}

  function send(type: string, fields: object) {
    if (!live()) return stop()
    process.send?.({ channel, type, ...fields }, (error: Error | null) => { if (error) stop() })
  }
  function valid(grant: Grant) {
    if (!live() || grants.get(grant.handle) !== grant || !(grant.expires > Date.now())) return false
    try {
      if (!isAbsolute(grant.cwd) || realpathSync.native(grant.cwd) !== grant.cwd
        || !statSync(grant.cwd).isDirectory()) return false
      const { workspaceId, session, sessionId } = grant
      if (!workspaceId) return !session
      const workspace = workspaceRegistry.get(workspaceId)
      const all = workspaceRegistry.list()
      if (!workspace || workspace.id !== workspaceId || workspace.path !== grant.cwd
        || !all.includes(workspace) || all.some(w => w !== workspace && (w.path === grant.cwd || w.id === workspaceId))) return false
      return !session || (!!sessionId && session.header.id === sessionId && session.header.cwd === grant.cwd
        && sessions.get(sessionId) === session && workspace.sessionIds.includes(sessionId)
        && !all.some(w => w !== workspace && w.sessionIds.includes(sessionId)))
    } catch { return false }
  }
  function paired() {
    return browser && !browser.peer.signal.aborted && !browser.stream.destroyed && live()
  }
  function publish() {
    if (!browser || !paired()) return
    const rows = [...grants.values()].filter(g => g.capability && valid(g))
      .map(({ sessionId, capability, expires }) => ({ sessionId, capability, expires }))
    if (!browser.stream.write(JSON.stringify(rows) + '\n')) stop()
  }
  function cancel(grant: Grant) {
    for (const [id, entry] of pending) {
      if (entry.grant !== grant) continue
      pending.delete(id)
      entry.response.writeHead(403).end()
    }
  }
  function remove(grant: Grant, notify = true) {
    if (!grants.delete(grant.handle)) return
    cancel(grant)
    publish()
    if (notify) send('failed', { handle: grant.handle })
  }
  async function create(grant: Grant) {
    try {
      if (!valid(grant)) return remove(grant)
      // DSH create is idempotent by canonical directory, including concurrent calls.
      const workspace = await workspaceRegistry.create(grant.cwd)
      const workspaceId = grant.workspaceId = workspace.id
      if (!workspaceId || !valid(grant) || workspaceRegistry.get(workspaceId) !== workspace) return remove(grant)
      const before = new Set(sessions.list().map(s => s.header.id))
      const { sessionId } = await sessionController.create({ workspaceId })
      const session = sessions.get(sessionId)
      if (!sessionId || !session || before.has(sessionId)
        || [...grants.values()].some(g => g.sessionId === sessionId)) return remove(grant)
      Object.assign(grant, { session, sessionId })
      if (!valid(grant)) return remove(grant)
      send('created', { handle: grant.handle, sessionId, cwd: grant.cwd, pid: process.pid })
    } catch { remove(grant) }
  }
  function receive(message: Message) {
    if (message?.channel !== channel || !live()) return
    const { type, secret, handle, sessionId, requestId, projection } = message
    if (type === 'pair' && !pair && !browser && typeof secret === 'string' && token.test(secret)) {
      pair = { code: secret, until: Date.now() + 120000 }
      return
    }
    if (typeof handle !== 'string' || !token.test(handle)) return
    const expires = Date.parse(message.expiresAt)
    if (type === 'create' && !seen.has(handle)) {
      seen.add(handle)
      const grant = { handle, cwd: message.cwd, expires }
      grants.set(handle, grant)
      void create(grant)
      return
    }
    const grant = grants.get(handle)
    if (!grant) return
    if (type === 'revoke') return remove(grant, false)
    if (!valid(grant) || !grant.session || sessionId !== grant.sessionId) return remove(grant)
    if (type === 'bound' && !grant.bound) {
      grant.bound = true
      grant.capability = randomBytes(32).toString('hex')
      publish()
    } else if (type === 'renew' && grant.bound) {
      if (!(expires > Date.now())) return remove(grant)
      cancel(grant)
      grant.expires = expires
      grant.capability = randomBytes(32).toString('hex')
      publish()
    } else if (type === 'result' && paired()) {
      const entry = pending.get(requestId)
      if (!entry || entry.grant !== grant) return
      pending.delete(requestId)
      const value = projection?.status === 'ready' && projection.items?.length === 1 ? projection : { status: 'hidden' }
      if (value.status !== 'ready') {
        grant.capability = undefined
        cancel(grant)
        publish()
      }
      entry.response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(value))
    }
  }

  async function handler(req: IncomingMessage, res: ServerResponse, peer?: Peer) {
    res.setHeader('cache-control', 'no-store, no-transform')
    const deny = () => { res.writeHead(403).end() }
    const { socket, headers } = req
    const host = '127.0.0.1:' + webServer.port
    if (!peer || peer.principal.kind !== 'owner' || !socket || socket.localAddress !== '127.0.0.1'
      || socket.remoteAddress !== '127.0.0.1' || socket.localPort !== webServer.port
      || req.method !== 'POST' || req.url !== path || headers.host !== host || headers.origin !== 'http://' + host
      || headers['sec-fetch-site'] !== 'same-origin' || headers['content-type'] !== 'application/json'
      || !headers.cookie || headers.authorization || Object.keys(headers).some(k => /forwarded|^x-real-ip/.test(k))
      || !(Number(headers['content-length']) <= 256)) return deny()
    try {
      let body = ''
      for await (const chunk of req) body += chunk
      const { type, code, capability } = JSON.parse(body)
      if (!live() || peer.signal.aborted || res.destroyed) return deny()
      if (type === 'available' && !browser && pair && pair.until > Date.now()) {
        res.writeHead(204).end()
        return
      }
      if (type === 'pair' && !browser && pair && pair.until > Date.now()
        && typeof code === 'string' && token.test(code) && timingSafeEqual(Buffer.from(code), Buffer.from(pair.code))) {
        pair = undefined
        browser = { peer, stream: res }
        peer.signal.addEventListener('abort', stop, { once: true })
        res.once('close', stop)
        res.writeHead(200, { 'content-type': 'application/x-ndjson' })
        publish()
        return
      }
      if (type !== 'read' || !paired() || browser?.peer !== peer || typeof capability !== 'string') return deny()
      const grant = [...grants.values()].find(g => g.capability === capability)
      if (!grant) return deny()
      if (!valid(grant)) {
        remove(grant)
        return deny()
      }
      const requestId = randomUUID()
      pending.set(requestId, { grant, response: res })
      res.once('close', () => pending.delete(requestId))
      send('read', { handle: grant.handle, sessionId: grant.sessionId, requestId })
    } catch { if (!res.headersSent) deny() }
  }

  const unregister = webServer.register({ kind: 'exact', path, auth: 'required', handler })
  const timer = setInterval(() => {
    if (!live()) return stop()
    for (const grant of grants.values()) if (!valid(grant)) remove(grant)
  }, 250).unref()
  function stop() {
    if (closed) return
    closed = true
    clearInterval(timer)
    process.off('message', receive)
    process.off('disconnect', stop)
    browser?.peer.signal.removeEventListener('abort', stop)
    browser?.stream.end()
    pair = undefined
    for (const grant of grants.values()) {
      cancel(grant)
      if (process.connected && process.ppid === parent) {
        process.send?.({ channel, type: 'failed', handle: grant.handle }, () => {})
      }
    }
    grants.clear()
    unregister()
  }
  process.on('message', receive)
  process.once('disconnect', stop)
  send('ready', { pid: process.pid })
  return stop
}
