/**
 * Browser half: one fail-soft, read-only status card; the host status route is its only data source.
 * It is the plugin's `settings.plugin.item` entry (key `mana-orchestrate`) where the settings surface
 * mounts that slot (DSH-TWP-STORY-013 AC7), and a `shell.overlay` card on hosts without it.
 */
import type { ClientContext } from '@deepseek-ai/dsh-client-runtime/client'
import type {} from '@deepseek-ai/dsh-client-ui-layout/client'
import type {} from '@deepseek-ai/dsh-client-ui-slots'
import { StatusCard } from './status-card.ts'
import { createElement, useEffect, useState } from 'react'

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
  const [items, setItems] = useState<readonly WorkItem[]>([])
  useEffect(() => observeWork(source, signal, setItems), [source, signal])
  if (!items.length || signal.aborted) return null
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

export function registerWorkSidebar(ctx: ClientContext, source?: WorkSource): void {
  const id = 'dsh-mana-orchestrate'
  const name = 'sidebar.right.pane.tab'
  const title = () => '相关工单'
  function Body({ sessionId, useTabInfo }: TabProps) {
    const { tab } = useTabInfo()
    if (!source || !sessionId || sessionId !== source.sessionId || !tab.visible || tab.signal.aborted) return null
    return createElement(WorkList, { key: sessionId, source, signal: tab.signal })
  }
  ctx.inject(['sidebarRightTabs', 'slots'], scope => {
    const { sidebarRightTabs, slots } = scope as unknown as SidebarServices
    scope.effect(() => sidebarRightTabs.register({
      id, kind: 'mana-work', title,
      guide: source ? [{ id: 'work', order: 100, title }] : [],
    }), 'mana work tab')
    scope.effect(() => slots.inject(name, () => slots.register({ name, key: id }, Body)), 'mana work body')
  })
}
