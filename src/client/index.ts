/**
 * Browser half: one fail-soft, read-only status card; the host status route is its only data source.
 * It is the plugin's `settings.plugin.item` entry (key `mana-orchestrate`) where the settings surface
 * mounts that slot (DSH-TWP-STORY-013 AC7), and a `shell.overlay` card on hosts without it.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { StatusCard } from './status-card.ts'
import { createElement, useEffect, useState, useSyncExternalStore } from 'react'

declare module '@deepseek-ai/dsh-client-ui-slots' {
  interface SlotMap {
    'settings.plugin.item': {
      kind: 'keyed'
      scope: 'root'
      keyProps: { 'mana-orchestrate': Record<string, never> }
    }
  }
}

export const inject = ['slots'] as const

export function apply(ctx: ClientContext): void {
  registerWorkSidebar(ctx)
  // The settings surface owns this slot; register into it only when it is mounted.
  if (ctx.slots.spec('settings.plugin.item') !== undefined) {
    ctx.slots.inject('settings.plugin.item', () => ctx.slots.register({
      name: 'settings.plugin.item',
      key: 'mana-orchestrate',
      priority: 10,
      registrant: 'dsh-mana-orchestrate',
      inject: () => ({}),
    }, StatusCard))
    return
  }
  ctx.effect(() => ctx.slots.inject('shell.overlay', () => ctx.slots.register({
    name: 'shell.overlay',
    id: 'mana-orchestrate-status-card',
    order: -100,
    registrant: 'dsh-mana-orchestrate',
  }, StatusCard)), 'mana status overlay')
}

// DSH 0.3 session slot contract. Keep the service optional on 0.1 hosts.
interface TabProps {
  sessionId: string
  useTabInfo(): { tab: { visible: boolean, signal: AbortSignal } }
}

interface WorkItem {
  key: string
  title: string | null
  status: string
  closureReady: boolean
  blockedBy: readonly string[]
  pendingOwnerDecision: boolean
}

type Projection = { status: 'hidden' | 'unknown' } | { status: 'ready', items: readonly WorkItem[] }

// Only a host-authenticated adapter may supply this subscription. It owns
// authorization, project checks, readSessionWork and expiry/revocation events.
// The slot id is a display guard, never an authority or a lookup parameter.
interface WorkSource {
  sessionId: string
  subscribe(publish: (value: Projection) => void): () => void
}

export function observeWork(source: WorkSource, signal: AbortSignal, publish: (items: readonly WorkItem[]) => void): () => void {
  let closed = false
  if (signal.aborted) return () => {}
  const unsubscribe = source.subscribe(value => {
    if (!closed && !signal.aborted) publish(value.status === 'ready' ? value.items : [])
  })
  function close() {
    if (closed) return
    closed = true
    signal.removeEventListener('abort', close)
    publish([])
    unsubscribe()
  }
  if (signal.aborted) close()
  else signal.addEventListener('abort', close, { once: true })
  return close
}

export function workLabel(item: WorkItem): string {
  switch (item.status) {
    case 'done': return '已结案'
    case 'cancelled': return '已取消'
    case 'blocked': return item.pendingOwnerDecision ? '受阻，待负责人决定' : '受阻'
    case 'pending-owner-acceptance': return '待负责人验收'
    case 'pending-validate': return '已提交，待验证'
    case 'validated': return item.closureReady ? '已验可结' : '已验，尚不可结案'
    case 'active': return '进行中'
    case 'ready': return '就绪'
    case 'planned': return '计划中'
    default: return '状态未知'
  }
}

function WorkList({ source, signal }: { source: WorkSource, signal: AbortSignal }) {
  const [result, setResult] = useState<{ source: WorkSource, items: readonly WorkItem[] }>()
  useEffect(() => observeWork(source, signal, items => setResult({ source, items })), [source, signal])
  if (result?.source !== source || !result.items.length || signal.aborted) return null
  const { items } = result
  return createElement('ul', { 'aria-label': '相关工单' }, items.map(item =>
    createElement('li', { key: item.key },
      createElement('strong', null, workLabel(item)),
      ' ', item.key, ' ', item.title,
      item.blockedBy.length ? createElement('div', null, '前置工单 ', item.blockedBy.join('、')) : null)))
}

interface SidebarServices {
  sidebarRightTabs: {
    register(def: { id: string, kind: string, title(): string, guide: { id: string, order: number, title(): string }[] }): () => void
  }
  slots: {
    inject(name: string, setup: () => () => void): () => void
    register(def: { name: string, key: string }, body: (props: TabProps) => React.ReactElement | null): () => void
  }
}

interface Capability { sessionId: string, capability: string, expires: number }
interface Selection {
  getSnapshot(): { key?: string }
  subscribe(listener: () => void): () => void
}

function post(payload: object, signal: AbortSignal) {
  return fetch('/mana-orchestrate/sidebar', {
    method: 'POST', cache: 'no-store', credentials: 'same-origin', mode: 'same-origin',
    redirect: 'error', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload), signal,
  })
}

function readSource(row: Capability): WorkSource {
  return {
    sessionId: row.sessionId,
    subscribe(publish) {
      let request: AbortController | undefined
      let timer: number | undefined
      function pause() {
        window.clearTimeout(timer)
        request?.abort()
        publish({ status: 'hidden' })
      }
      async function refresh() {
        if (document.hidden || row.expires <= Date.now()) return
        request = new AbortController()
        const lifetime = request.signal
        const signal = AbortSignal.any([lifetime, AbortSignal.timeout(15000)])
        try {
          const response = await post({ type: 'read', capability: row.capability }, signal)
          const value = response.ok ? await response.json() : { status: 'hidden' }
          if (signal.aborted || row.expires <= Date.now()) return
          publish(value)
          if (value.status === 'ready') timer = window.setTimeout(refresh, 4000)
        } catch {
          if (!lifetime.aborted) publish({ status: 'hidden' })
        }
      }
      function visibility() {
        pause()
        void refresh()
      }
      document.addEventListener('visibilitychange', visibility)
      void refresh()
      return () => {
        document.removeEventListener('visibilitychange', visibility)
        pause()
      }
    },
  }
}

// A single private response stream carries only capability changes, never work
// data. Each rotation replaces the source, aborting any previous visible read.
function pairBrowser(update: (rows: Capability[]) => void, cycle: () => void) {
  const lifetime = new AbortController()
  let active = false
  async function pair() {
    if (location.hash !== '#mana-pair') return
    history.replaceState(history.state, '', location.pathname + location.search)
    if (active) return cycle()
    if (location.hostname !== '127.0.0.1' || location.protocol !== 'http:' || window.top !== window) return
    active = true
    try {
      const available = await post({ type: 'available' }, lifetime.signal)
      if (available.status !== 204 || lifetime.signal.aborted) return
      const code = window.prompt('输入本机 Einzbern 终端显示的一次性配对码')
      if (!code || !/^[a-f0-9]{64}$/.test(code)) return
      const response = await post({ type: 'pair', code }, lifetime.signal)
      if (!response.ok || !response.body || response.headers.get('content-type') !== 'application/x-ndjson') return
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader()
      let buffer = ''
      for (;;) {
        const { value, done } = await reader.read()
        if (done || lifetime.signal.aborted) break
        const lines = (buffer + value).split('\n')
        buffer = lines.pop() ?? ''
        for (const line of lines) update(JSON.parse(line))
      }
    } catch { /* Disconnect and disposal both invalidate all display grants. */ }
    finally {
      active = false
      if (!lifetime.signal.aborted) update([])
    }
  }
  window.addEventListener('hashchange', pair)
  void pair()
  return () => {
    window.removeEventListener('hashchange', pair)
    lifetime.abort()
  }
}

export function registerWorkSidebar(ctx: ClientContext, source?: WorkSource): void {
  const id = 'dsh-mana-orchestrate'
  const name = 'sidebar.right.pane.tab'
  const title = () => '相关工单'
  ctx.inject(['sidebarRightTabs', 'slots', 'uiSession', 'uiWorkspace'], scope => {
    const { sidebarRightTabs, slots, uiSession, uiWorkspace } = scope as unknown as SidebarServices & {
      uiWorkspace: { openSession(id: string): void }
      uiSession?: { adapter: { current: Selection } }
    }
    const current = uiSession?.adapter.current
    const listeners = new Set<() => void>()
    const subscribe = (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    }
    let selected = source
    const snapshot = () => selected
    function Body({ sessionId, useTabInfo }: TabProps) {
      const { tab } = useTabInfo()
      const binding = current ? useSyncExternalStore(subscribe, snapshot) : source
      if (!binding || !sessionId || sessionId !== binding.sessionId || !tab.visible || tab.signal.aborted) return null
      return createElement(WorkList, { key: sessionId, source: binding, signal: tab.signal })
    }
    scope.effect(() => {
      const register = () => sidebarRightTabs.register({
        id, kind: 'mana-work', title,
        guide: selected ? [{ id: 'work', order: 100, title }] : [],
      })
      let dispose = register()
      if (!current || typeof window === 'undefined') return dispose
      let rows: Capability[] = []
      let previous: string | undefined
      let timer: number | undefined
      function sync() {
        window.clearTimeout(timer)
        const key = current?.getSnapshot().key
        const row = rows.find(r => r.sessionId === key && r.expires > Date.now())
        if (row) timer = window.setTimeout(sync, Math.min(2147483647, row.expires - Date.now()))
        if (row?.capability === previous) return
        const wasAvailable = !!selected
        previous = row?.capability
        selected = row && readSource(row)
        listeners.forEach(notify => notify())
        if (wasAvailable !== !!selected) {
          dispose()
          dispose = register()
        }
      }
      const unsubscribe = current.subscribe(sync)
      function cycle() {
        const available = rows.filter(row => row.expires > Date.now())
        const index = available.findIndex(row => row.sessionId === current?.getSnapshot().key)
        const next = available[(index + 1) % available.length]
        if (next) uiWorkspace.openSession(next.sessionId)
      }
      let opened = false
      const disconnect = pairBrowser(value => {
        rows = value
        sync()
        if (!opened && rows.length) {
          opened = true
          uiWorkspace.openSession(rows[0]!.sessionId)
        }
      }, cycle)
      return () => {
        unsubscribe()
        disconnect()
        window.clearTimeout(timer)
        selected = undefined
        listeners.forEach(notify => notify())
        dispose()
      }
    }, 'mana work tab')
    scope.effect(() => slots.inject(name, () => slots.register({ name, key: id }, Body)), 'mana work body')
  })
}
