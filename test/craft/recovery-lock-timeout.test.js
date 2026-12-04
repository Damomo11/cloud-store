'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { CraftController } = require('../../src/craft/controller')
const { AsyncMutex } = require('../../src/taskPool')
const Warehouse = require('../../src/warehouse')

function deferred () {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function fixture () {
  const mutex = new AsyncMutex()
  const warehouse = Object.create(Warehouse.prototype)
  warehouse.warehouseMutex = mutex
  warehouse.debug = () => {}
  warehouse.assertConnectionHealthy = () => {}
  const controller = Object.create(CraftController.prototype)
  controller.botId = 'bot-a'
  controller.active = null
  controller.warehouse = warehouse
  controller.ledger = { pending: () => [{ id: 'pending-recovery' }] }
  controller.inventory = () => []
  controller.debugCraft = () => {}
  const cancellations = []
  controller.executor = { isBusy: () => false, cancel: error => cancellations.push(error) }
  return { controller, warehouse, mutex, cancellations }
}

test('recovery timeout cancels work but retains the lock until physical operations drain', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { controller, mutex, cancellations } = fixture()
  const entered = deferred()
  const physicalMove = deferred()
  let attempts = 0
  controller.recoverLocked = async check => {
    attempts++
    entered.resolve()
    await physicalMove.promise
    check()
    throw new Error('cancelled recovery must not reconcile')
  }
  const recovery = controller.recover({ timeoutMs: 25 }).catch(error => error)
  await entered.promise
  t.mock.timers.tick(25)
  assert.equal(cancellations.length, 1)
  assert.equal(controller.isBusy(), true)
  let followingStarted = false
  const following = mutex.run(() => { followingStarted = true })
  await nextTurn()
  assert.equal(followingStarted, false, 'do not release while a physical operation is in flight')
  physicalMove.resolve()
  const error = await recovery
  assert.equal(error.recoveryTimeout, true)
  assert.equal(error.cancelled, true)
  assert.equal(attempts, 1, 'cancelled recovery must not retry')
  assert.equal(controller.ledger.pending().length, 1, 'keep the recovery journal for reconciliation')
  await following
  assert.equal(followingStarted, true)
  assert.equal(controller.isBusy(), false)
})

test('recovery timeout while queued skips only that waiter without bypassing the current holder', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { controller, mutex } = fixture()
  const held = deferred()
  const entered = deferred()
  const holder = mutex.run(async () => { entered.resolve(); await held.promise })
  await entered.promise
  let recoveryEntered = false
  controller.recoverLocked = async () => { recoveryEntered = true; return { status: 'empty' } }
  const recovery = controller.recover({ timeoutMs: 25 }).catch(error => error)
  let nextStarted = false
  const next = mutex.run(() => { nextStarted = true })
  t.mock.timers.tick(25)
  const error = await recovery
  assert.equal(error.recoveryTimeout, true)
  assert.equal(controller.isBusy(), false)
  assert.equal(recoveryEntered, false)
  assert.equal(nextStarted, false)
  held.resolve()
  await Promise.all([holder, next])
  assert.equal(nextStarted, true)
  assert.equal(recoveryEntered, false, 'aborted recovery must never execute later')
})

test('successful recovery clears its deadline instead of cancelling later tasks', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { controller, cancellations } = fixture()
  controller.recoverLocked = async () => ({ status: 'recovered' })
  assert.equal((await controller.recover({ timeoutMs: 25 })).status, 'recovered')
  t.mock.timers.tick(25)
  assert.equal(cancellations.length, 0)
  assert.equal(controller.isBusy(), false)
})

test('manual cancellation also removes a queued recovery without entering its body', async () => {
  const { controller, mutex } = fixture()
  const held = deferred()
  const entered = deferred()
  const holder = mutex.run(async () => { entered.resolve(); await held.promise })
  await entered.promise
  controller.recoverLocked = async () => { throw new Error('must not enter cancelled recovery') }
  const recovery = controller.recover().catch(error => error)
  controller.cancel('disconnect')
  assert.match((await recovery).message, /disconnect/)
  assert.equal(controller.isBusy(), false)
  held.resolve()
  await holder
  await mutex.run(() => {})
})

test('an already aborted lock request does not add a blocking queue entry', async () => {
  const mutex = new AsyncMutex()
  const abort = new AbortController()
  const reason = new Error('cancelled before queueing')
  abort.abort(reason)
  await assert.rejects(mutex.run(() => assert.fail('must not run'), { signal: abort.signal }), error => error === reason)
  await mutex.run(() => {})
})

test('real recovery deposit selection reuses its existing lock with slot leasing enabled', async () => {
  const { warehouse, mutex } = fixture()
  warehouse.db = { listChests: () => [{ chestId: 'barrel' }] }
  warehouse.bot = { inventory: { items: () => [{}] } }
  warehouse.config = { warehouse: {} }
  warehouse.nextDepositChest = () => null
  warehouse.withWarehouseLock = () => assert.fail('recovery must not acquire its held lock again')
  const result = await mutex.run(() => warehouse.depositAllPossible({
    barrelLease: true,
    warehouseLockHeld: true
  }))
  assert.match(result.stopReason, /没有本地记录可用/)
  await mutex.run(() => {})
})
