import { registerHooks } from 'node:module'
import { test } from 'node:test'
import assert from 'node:assert/strict'

// The legacy card imports a host stylesheet. Exercise the sidebar independently.
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return specifier === './status-card.ts'
      ? { url: 'data:text/javascript,export function StatusCard(){}', shortCircuit: true }
      : next(specifier, context)
  },
})
const { apply, observeWork, registerWorkSidebar, workLabel } = await import('../src/client/index.ts')
hooks.deregister()

type Source = Parameters<typeof observeWork>[0]
type Publish = Parameters<Source['subscribe']>[0]
const item = { key: 'TEST', status: 'active', title: null, closureReady: false, blockedBy: [], pendingOwnerDecision: false }

test('distinct validation and closure outcomes', () => {
  const labels = ['active', 'pending-validate', 'pending-owner-acceptance', 'blocked', 'validated', 'done'].map(
    status => workLabel({ ...item, status }))
  assert.deepEqual(labels, ['进行中', '已提交，待验证', '待负责人验收', '受阻', '已验，尚不可结案', '已结案'])
  assert.equal(workLabel({ ...item, status: 'validated', closureReady: true }), '已验可结')
})

test('two observers isolate late results, invalidation and disposal', () => {
  let reads = 0
  let stops = 0
  function mount(sessionId: string) {
    let emit!: Publish
    const controller = new AbortController()
    const seen: string[] = []
    const stop = observeWork({
      sessionId,
      subscribe(publish) {
        reads++
        emit = publish
        return () => { stops++ }
      },
    }, controller.signal, rows => seen.push(rows[0]?.key ?? '-'))
    return { emit, controller, seen, stop }
  }
  const a = mount('a')
  const b = mount('b')
  a.emit({ status: 'ready', items: [item] })
  a.controller.abort()
  a.stop()
  b.emit({ status: 'ready', items: [{ ...item, key: 'B' }] })
  a.emit({ status: 'ready', items: [item] })
  b.emit({ status: 'hidden' })
  b.emit({ status: 'unknown' })
  b.stop()
  b.emit({ status: 'ready', items: [item] })
  assert.deepEqual(a.seen, ['TEST', '-'])
  assert.deepEqual(b.seen, ['B', '-', '-', '-'])
  assert.equal(reads, 2)
  assert.equal(stops, 2)
})

test('native tab has no guide entry or data without a binding and gates mismatched or hidden bodies', () => {
  type Body = (props: { sessionId: string, useTabInfo(): { tab: { visible: boolean, signal: AbortSignal } } }) => unknown
  let body!: Body
  let entries = -1
  const dispose: (() => void)[] = []
  const scope = {
    sidebarRightTabs: { register(def: { id: string, guide: unknown[] }) {
      assert.equal(def.id, 'dsh-mana-orchestrate')
      entries = def.guide.length
      return () => { entries = -1 }
    } },
    slots: {
      inject(name: string, setup: () => () => void) {
        assert.equal(name, 'sidebar.right.pane.tab')
        return setup()
      },
      register(def: { key: string }, component: Body) {
        assert.equal(def.key, 'dsh-mana-orchestrate')
        body = component
        return () => {}
      },
    },
    effect(setup: () => () => void) { dispose.push(setup()) },
  }
  const ctx = {
    inject(_keys: string[], setup: (ctx: typeof scope) => void) { setup(scope) },
  } as unknown as Parameters<typeof registerWorkSidebar>[0]
  const controller = new AbortController()
  const render = (sessionId: string, visible: boolean) =>
    body({ sessionId, useTabInfo: () => ({ tab: { visible, signal: controller.signal } }) })
  registerWorkSidebar(ctx)
  assert.equal(entries, 0)
  assert.equal(render('a', true), null)
  dispose.splice(0).reverse().forEach(stop => stop())
  assert.equal(entries, -1)
  registerWorkSidebar(ctx, { sessionId: 'a', subscribe() { throw Error('unexpected read') } })
  assert.equal(entries, 1)
  assert.equal(render('b', true), null)
  assert.equal(render('a', false), null)
  assert.ok(render('a', true))
  controller.abort()
  assert.equal(render('a', true), null)
  dispose.reverse().forEach(stop => stop())
})

test('wait for shell.overlay when the layout starts late or is absent', () => {
  const registrations: string[] = []
  const effects: (() => void)[] = []
  let mount!: () => () => void
  const ctx = {
    inject() {}, // No sidebar service on legacy hosts.
    effect(setup: () => () => void) { effects.push(setup()) },
    slots: {
      spec() { return undefined },
      inject(name: string, setup: () => () => void) {
        assert.equal(name, 'shell.overlay')
        mount = setup
        return () => {}
      },
      register(def: { id: string }) {
        registrations.push(def.id)
        return () => { registrations.pop() }
      },
    },
  }
  apply(ctx as unknown as Parameters<typeof apply>[0])
  assert.equal(registrations.length, 0)
  const unmount = mount()
  assert.deepEqual(registrations, ['mana-orchestrate-status-card'])
  unmount()
  effects.forEach(stop => stop())
  assert.equal(registrations.length, 0)
})
