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
    recover: async () => ({ status: 'resumable', operationId: operation.id }),
    resume: async id => { pending = false; return { status: 'complete', operationId: id } }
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

test('failed automatic recovery retries on the live connection and completes the same order', async t => {
  const f = fixture(t)
  let attempts = 0
  f.controller.recover = async () => {
    if (++attempts < 3) throw new Error('temporary server window timeout')
    return { status: 'resumable', operationId: f.operation.id }
  }
  const resumed = []
  f.controller.resume = async id => { resumed.push(id); f.setPending(false); return { status: 'complete', operationId: id } }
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
  assert.deepEqual(resumed, ['craft:original'])
  assert.equal(f.pending(), false)
  assert.equal(f.timers.at(-1).delay, 30000, 'idle polling continues after success')
  assert.ok(f.messages.some(row => row.username === 'Alice' && /继续完成/.test(row.message)))
  assert.equal(f.messages.some(row => /请管理员执行/.test(row.message)), false)
})

test('automatic resume releases the global recovery lease and allows another bot to withdraw', async t => {
  const f = fixture(t)
  let started, finish
  const entered = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { finish = resolve })
  t.after(() => finish?.())
  f.controller.resume = async id => {
    assert.equal(f.pool.inFlight.get(f.service).exclusive, false)
    assert.equal(f.pool.inFlight.get(f.service).resumeOperationId, id)
    started()
    await gate
    f.setPending(false)
    return { status: 'complete', operationId: id }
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

test('failed resume preserves the journal for another attempt instead of settling away its progress', async t => {
  const f = fixture(t)
  let attempts = 0, settlements = 0
  f.controller.settleResumeFailure = async () => { settlements++; f.setPending(false) }
  f.controller.resume = async id => {
    if (++attempts === 1) throw new Error('return chest temporarily unreachable')
    f.setPending(false)
    return { status: 'complete', operationId: id }
  }
  await f.service.runCraftAutoRecovery()
  assert.equal(f.pending(), true)
  assert.equal(settlements, 0)
  assert.equal(f.timers.at(-1).delay, 5000)
  await f.timers.at(-1).fn()
  assert.equal(attempts, 2)
  assert.equal(f.pending(), false)
  assert.equal(settlements, 0)
})

test('busy and disconnected bots do not race outstanding inventory calls', async t => {
  const f = fixture(t)
  let calls = 0
  f.controller.recover = async () => { calls++; return { status: 'recovered' } }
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

test('unproven recovery keeps retrying with bounded backoff while other bots remain usable', async t => {
  const f = fixture(t)
  f.controller.recover = async () => ({ status: 'recovery_required', operationId: f.operation.id })
  const delays = []
  await f.service.runCraftAutoRecovery()
  for (let i = 0; i < 7; i++) {
    delays.push(f.timers.at(-1).delay)
    await f.timers.at(-1).fn()
  }
  assert.deepEqual(delays, [5000, 10000, 20000, 40000, 60000, 60000, 60000])
  assert.equal(f.pending(), true)
  assert.equal(f.pool.inFlight.size, 0)
  let ran = false
  await f.pool.enqueue({ type: 'withdraw', run: () => { ran = true } })
  assert.equal(ran, true)
})

test('automatic resume remains pinned to its original bot when another bot is idle', async t => {
  const f = fixture(t)
  f.pool.unregister(f.service)
  let ran = false
  const task = f.pool.enqueue({ type: 'craft', stickyWorker: f.service,
    resumeOperationId: f.operation.id, run: worker => { ran = true; assert.equal(worker.botId, 'owner') } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(ran, false)
  const replacement = { ...f.other, botId: 'owner', bot: { username: 'Replacement' } }
  f.pool.register(replacement)
  await task
  assert.equal(ran, true)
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
  f.controller.recover = () => { started(); return new Promise(resolve => { finish = resolve }) }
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

test('a queued original-bot continuation prevents a second watchdog recovery from being queued', async t => {
  const f = fixture(t)
  let recoveries = 0
  f.controller.recover = async () => { recoveries++; return { status: 'recovered' } }
  f.pool.inFlight.set(f.other, { type: 'craft' })
  let continuations = 0
  const continuation = f.pool.enqueue({ type: 'craft', stickyWorker: f.service,
    resumeOperationId: f.operation.id, run: () => { continuations++; f.setPending(false) } })
  await f.service.runCraftAutoRecovery()
  assert.equal(recoveries, 0)
  assert.equal(f.pool.queue.length, 1)
  f.pool.inFlight.delete(f.other)
  f.pool.dispatch()
  await continuation
  assert.equal(continuations, 1)
})

test('a standalone bot resumes once without recursively recovering its pending journal again', async t => {
  const f = fixture(t)
  f.service.taskPool = null
  let recoveries = 0, resumes = 0
  f.controller.recover = async () => { recoveries++; return { status: 'resumable', operationId: f.operation.id } }
  f.controller.resume = async id => { resumes++; f.setPending(false); return { status: 'complete', operationId: id } }
  const result = await f.service.runCraftAutoRecovery()
  assert.equal(result.status, 'complete')
  assert.equal(recoveries, 1)
  assert.equal(resumes, 1)
})

test('auto-recovery failures deduplicate admin notices without triggering handleCommandError spam', async t => {
  const f = fixture(t)
  let attempts = 0
  f.controller.recover = async () => {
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
  f.controller.recover = async () => {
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
  f.controller.recover = async () => {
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
  assert.match(f.messages[1].message, /已自动恢复中断合成/)
})
