'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Service = require('../../src/service')
const { BotTaskPool } = require('../../src/taskPool')

function fixture (t) {
  const timers = []
  t.mock.method(global, 'setTimeout', (fn, delay) => {
    const timer = { fn, delay, unref () {}, cancelled: false }
    timers.push(timer)
    return timer
  })
  t.mock.method(global, 'clearTimeout', timer => { if (timer) timer.cancelled = true })
  const pool = new BotTaskPool()
  let pending = true
  const messages = []
  const failures = []
  const operation = { id: 'craft:original', botId: 'owner', actor: 'Alice', target: { name: 'compass', quantity: 1728 } }
  const controller = {
    isBusy: () => false,
    ledger: { get: () => operation, pending: () => (pending ? [operation] : []) },
    settleInterrupted: async () => { pending = false; return { status: 'recovered', operationId: operation.id } }
  }
  const service = Object.assign(Object.create(Service.prototype), {
    botId: 'owner', ready: true, config: {}, taskPool: pool,
    bot: { username: 'Owner', _craftingExecutor: {}, inventory: { items: () => [] } },
    db: {
      hasPendingCraft: () => pending, listAdmins: () => [{ username: 'Admin' }],
      currentCommandLogId: () => 0,
      runWithCommandContext: (_id, fn) => fn(), runWithBotContext: (_ctx, fn) => fn(),
      assertNoPendingCraft: () => { if (pending) throw new Error('journal still pending') }
    },
    getCraftController: () => controller, debugCraft: () => {},
    msg: (username, message) => messages.push({ username, message }),
    handleCommandError: (_user, error) => failures.push(error.message),
    warehouse: { invalidateConnection: () => {} }
  })
  controller.cancel = () => {}
  service.craftController = controller
  pool.register(service)
  const other = { botId: 'other', ready: true, bot: { username: 'Other' },
    runExclusive: async (_user, _type, fn) => fn(), handleCommandError: (_u, e) => { throw e } }
  pool.register(other)
  return { service, controller, pool, other, timers, messages, failures, operation,
    pending: () => pending, setPending: value => { pending = value } }
}

test('a bookkeeping error can retry settlement without continuing the order', async t => {
  const f = fixture(t)
  let attempts = 0
  f.controller.settleInterrupted = async () => {
    if (++attempts < 3) throw new Error('temporary database write failure')
    f.setPending(false)
    return { status: 'recovered', operationId: f.operation.id }
  }
  f.service.scheduleCraftAutoRecovery()
  f.service.scheduleCraftAutoRecovery()
  assert.equal(f.timers.length, 1, 'one scheduled attempt per bot')
  assert.equal(f.timers.at(-1).delay, 5000)
  await f.timers.at(-1).fn()
  assert.equal(f.timers.at(-1).delay, 5000)
  await f.timers.at(-1).fn()
  assert.equal(f.timers.at(-1).delay, 10000)
  await f.timers.at(-1).fn()
  assert.equal(attempts, 3)
  assert.equal(f.pending(), false)
  assert.equal(f.timers.at(-1).delay, 30000, 'idle polling continues after success')
  assert.ok(f.messages.some(row => row.username === 'Alice' && /已判失败/.test(row.message)))
  assert.equal(f.messages.some(row => /请管理员执行/.test(row.message)), false)
})

test('automatic settlement allows another bot to withdraw concurrently', async t => {
  const f = fixture(t)
  let started, finish
  const entered = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { finish = resolve })
  t.after(() => finish?.())
  f.controller.settleInterrupted = async () => {
    assert.equal(f.pool.inFlight.get(f.service).exclusive, false)
    started()
    await gate
    f.setPending(false)
    return { status: 'recovered', operationId: f.operation.id }
  }
  const recovering = f.service.runCraftAutoRecovery()
  await entered
  let withdrew = false
  await f.pool.enqueue({ type: 'withdraw', run: worker => {
    assert.equal(worker, f.other)
    withdrew = true
  } })
  assert.equal(withdrew, true)
  finish()
  await recovering
  assert.equal(f.pool.inFlight.size, 0)
})

test('busy and disconnected bots do not race outstanding inventory calls', async t => {
  const f = fixture(t)
  let calls = 0
  f.controller.settleInterrupted = async () => { calls++; return { status: 'recovered' } }
  f.pool.inFlight.set(f.service, { type: 'craft' })
  await f.service.runCraftAutoRecovery()
  assert.equal(calls, 0)
  assert.equal(f.pool.queue.length, 0)
  f.pool.inFlight.delete(f.service)
  f.service.invalidateConnection('reconnect')
  assert.equal(f.timers.at(-1).cancelled, true)
  const count = f.timers.length
  await f.service.runCraftAutoRecovery()
  assert.equal(calls, 0)
  assert.equal(f.timers.length, count)
})

test('a new failure brings forward an idle poll and concurrent watchdog calls do not duplicate recovery', async t => {
  const f = fixture(t)
  f.setPending(false)
  await f.service.runCraftAutoRecovery()
  const idle = f.timers.at(-1)
  assert.equal(idle.delay, 30000)
  f.setPending(true)
  f.service.scheduleCraftAutoRecovery()
  assert.equal(idle.cancelled, true)
  assert.equal(f.timers.at(-1).delay, 5000)
  let finish, started
  const entered = new Promise(resolve => { started = resolve })
  f.controller.settleInterrupted = () => { started(); return new Promise(resolve => { finish = resolve }) }
  t.after(() => finish?.({ status: 'recovered' }))
  const first = f.service.runCraftAutoRecovery()
  await entered
  await f.service.runCraftAutoRecovery()
  assert.equal(f.pool.inFlight.size, 1)
  assert.equal(f.pool.queue.length, 0)
  f.setPending(false)
  finish({ status: 'recovered' })
  await first
})

test('auto-recovery failures deduplicate admin notices without triggering handleCommandError spam', async t => {
  const f = fixture(t)
  let attempts = 0
  f.controller.settleInterrupted = async () => {
    attempts++
    if (attempts <= 3) throw new Error('合成回库复核失败')
    f.setPending(false)
    return { status: 'recovered', operationId: f.operation.id }
  }
  await f.service.runCraftAutoRecovery()
  await f.timers.at(-1).fn()
  await f.timers.at(-1).fn()
  assert.deepEqual(f.failures, [], 'auto-recovery errors must not invoke handleCommandError on the pool username')
  const retryNotices = f.messages.filter(row => /自动合成恢复暂未完成/.test(row.message))
  assert.equal(retryNotices.length, 1, 'identical errors across retries send only one admin notice')
  await f.timers.at(-1).fn()
  assert.equal(attempts, 4)
  assert.equal(f.pending(), false)
  assert.equal(f.service.craftAutoRecoveryLastError, '')
})

test('silent auto-recovery cancellations do not broadcast admin warnings', async t => {
  const f = fixture(t)
  f.controller.settleInterrupted = async () => {
    const err = new Error('连接已断开')
    err.silent = true
    throw err
  }
  await f.service.runCraftAutoRecovery()
  assert.deepEqual(f.failures, [])
  assert.equal(f.messages.length, 0)
})

test('auto-recovery messages go 1-on-1 only to the task actor instead of broadcasting to all admins', async t => {
  const f = fixture(t)
  f.service.db.listAdmins = () => [{ username: 'AdminA' }, { username: 'AdminB' }, { username: 'AdminC' }]
  let attempts = 0
  f.controller.settleInterrupted = async () => {
    attempts++
    if (attempts === 1) throw new Error('server did not confirm the craft window click and cursor')
    f.setPending(false)
    return { status: 'recovered', operationId: f.operation.id }
  }
  await f.service.runCraftAutoRecovery()
  await f.timers.at(-1).fn()
  assert.equal(f.messages.length, 2)
  assert.ok(f.messages.every(row => row.username === 'Alice'), 'only the task actor Alice receives retry and recovered notices')
  assert.match(f.messages[0].message, /自动合成恢复暂未完成/)
  assert.match(f.messages[1].message, /已判失败/)
})
