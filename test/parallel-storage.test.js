const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { BotTaskPool } = require('../src/taskPool')
const { WithdrawSourceReservations } = require('../src/withdrawSourceReservations')
const CloudStoreWebServer = require('../src/webServer')
const Service = require('../src/service')
const StoreDb = require('../src/db')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

function worker (name) {
  return {
    bot: { username: name },
    botId: name,
    ready: true,
    async runExclusive (username, type, run, extra) {
      this.active = { username, type, ...extra }
      try { return await run() } finally { this.active = null }
    }
  }
}

function deferred () {
  let resolve
  let reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

test('Web deposit claims only idle Bots and releases them one at a time while the same player waits', async () => {
  const pool = new BotTaskPool()
  const started = []
  const notices = []
  for (const name of ['One', 'Two', 'Three', 'Paused']) {
    const bot = worker(name)
    bot.paused = name === 'Paused'
    bot.handleDeposit = async username => {
      const job = deferred()
      started.push({ username, bot: name, taskId: bot.active.taskId, job })
      await job.promise
      return { deposited: [] }
    }
    pool.register(bot)
  }
  const service = Object.assign(Object.create(Service.prototype), {
    taskPool: pool,
    db: { currentCommandLogId: () => 0 },
    ownerScopeName: () => '测试仓库',
    resolveWebStorageOwner: (_, ownerUuid) => ({ uuid: ownerUuid }),
    msg: (user, message) => notices.push({ user, message }),
    handleCommandError: (_, error) => { throw error }
  })
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    requireUser: session => session.user,
    requireOwnerAccess () {},
    requireService: () => service,
    activeSnapshot () {}
  })
  const alice = { user: { uuid: 'alice', username: 'Alice' } }
  const bob = { user: { uuid: 'bob', username: 'Bob' } }
  web.apiDeposit(alice, { ownerUuid: 'storage', maxBots: 4 })
  web.apiDeposit(alice, { ownerUuid: 'storage', maxBots: 4 })
  web.apiDeposit(bob, { ownerUuid: 'storage' })
  assert.deepEqual(started.map(row => row.bot), ['One', 'Two', 'Three'])
  assert.equal(new Set(started.map(row => row.taskId)).size, 3)
  started[0].job.resolve()
  await nextTurn()
  assert.deepEqual(started.slice(3).map(row => [row.username, row.bot]), [['Bob', 'One']])
  started[1].job.resolve()
  await nextTurn()
  assert.equal(started.length, 4)
  started[2].job.resolve()
  await nextTurn()
  assert.deepEqual(started.slice(4).map(row => [row.username, row.bot]), [['Alice', 'Two'], ['Alice', 'Three']])
  assert.ok(notices.some(row => row.user === 'Alice' && /本单 3 台机器人均已结束/.test(row.message)))
  for (const row of started) row.job.resolve()
  await nextTurn()
  assert.equal(pool.inFlight.size, 0)
  assert.equal(pool.activeStoragePlayers.size, 0)
  assert.throws(() => web.apiDeposit(alice, { ownerUuid: 'storage', maxBots: 1.5 }), /最大机器人数量/)
})

test('retrying a parallel order preserves one execution and records a receipt only after all Bots finish', async t => {
  const pool = new BotTaskPool()
  const db = new StoreDb(':memory:', DEFAULT_CONFIG)
  t.after(() => db.db.close())
  const parts = []
  const id = randomUUID()
  for (const name of ['One', 'Two']) {
    const bot = worker(name)
    bot.handleDeposit = async (_username, _owner, options) => {
      assert.equal(options?.requestId, id)
      const part = deferred()
      parts.push(part)
      return part.promise
    }
    pool.register(bot)
  }
  const service = Object.assign(Object.create(Service.prototype), {
    taskPool: pool, db,
    ownerScopeName: () => '测试仓库',
    resolveWebStorageOwner: (_, ownerUuid) => ({ uuid: ownerUuid }),
    msg () {},
    handleCommandError: (_, error) => { throw error }
  })
  const user = { uuid: 'alice', username: 'Alice' }
  const receipt = () => db.withdrawRequest(user.uuid, 'storage', id)
  service.startWebDeposit(user, 'storage', id, 2)
  service.startWebDeposit(user, 'storage', id, 2)
  assert.throws(() => service.startWebDeposit(user, 'storage', id, 3), /内容不一致/)
  assert.equal(parts.length, 2)
  const stone = { itemId: 'stone', itemKey: 'stone', amount: 64 }
  parts[0].resolve({ deposited: [stone] })
  await nextTurn()
  assert.equal(receipt().status, 'running')
  parts[1].resolve({ deposited: [stone] })
  await nextTurn()
  assert.equal(receipt().status, 'delivered')
  assert.deepEqual(receipt().receipt.deposited, [{ ...stone, amount: 128 }])
  service.startWebDeposit(user, 'storage', id, 2)
  assert.equal(parts.length, 2)
})

test('Web withdrawal dispatches the actual backpack batches after planning once', async () => {
  const pool = new BotTaskPool()
  const sourceReservations = new WithdrawSourceReservations()
  const stockReservations = new Map()
  const trips = []
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  let plans = 0
  const db = {
    currentCommandLogId: () => 0,
    transaction: run => run(),
    reserveInventory: (id, allocations) => stockReservations.set(id, allocations),
    releaseInventoryReservation: id => stockReservations.delete(id)
  }
  const service = Object.assign(Object.create(Service.prototype), {
    taskPool: pool, db,
    catalog: { getStackSize: () => 64 },
    normalizeWebWithdrawRequests: (_user, items) => items.map((item, requestIndex) => ({ ...item, requestIndex })),
    resolveWebStorageOwner: () => owner,
    ownerScopeName: () => '测试仓库',
    msg () {}
  })
  for (const name of ['One', 'Two', 'Three', 'Four']) {
    pool.register(Object.assign(Object.create(service), worker(name), {
      warehouse: { withdrawSourceReservations: sourceReservations },
      getPlayer: () => owner,
      prepareWithdrawInventory: async () => true,
      async refineWithdrawPlanForRequest (_player, _owner, items) {
        plans++
        return { notices: [], allocations: items.map(item => ({
          ...item,
          ...(item.box ? {
            withdrawMode: 'shulker_extract',
            sourceContainedAmountPerBox: item.amount,
            sourcePlan: { sources: [{ chestId: item.itemKey, slots: [{ slot: 5, count: 1 }] }] }
          } : {})
        })) }
      },
      async handleWithdraw (_username, _text, _owner, items, _target, { prepared }) {
        assert.deepEqual(stockReservations.get(prepared.reservationId), prepared.plan.allocations)
        assert.deepEqual(items.map(item => item.requestIndex), items.map((_, index) => index))
        for (const allocation of prepared.plan.allocations.filter(row => row.box)) {
          assert.equal(sourceReservations.reservedByOther(allocation.itemKey, 5, pool.warehouseState.taskContext.getStore()), 0)
        }
        trips.push([name, prepared.batches.map(batch => batch.reduce((total, row) => total + row.amount, 0))])
        return { status: 'delivered', delivered: prepared.plan.allocations }
      }
    }))
  }
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    requireUser: () => owner,
    requireOwnerAccess () {},
    requireService: () => service,
    activeSnapshot () {}
  })
  const item = (name, amount, box = false) => ({ itemKey: name, itemId: 'minecraft:' + name, amount, box })
  const withdraw = (items, maxBots = 4) => web.apiWithdraw({}, { ownerUuid: owner.uuid, maxBots, items })

  withdraw([item('stone', 36 * 64)])
  await nextTurn()
  assert.deepEqual(trips.splice(0), [['One', [36 * 64]]])
  withdraw([item('stone', 64 * 36 * 64)])
  await nextTurn()
  assert.deepEqual(trips.splice(0), ['One', 'Two', 'Three', 'Four'].map(name => [name, Array(16).fill(36 * 64)]))

  // Three source boxes do not fit back-to-back in two backpacks in this order,
  // even though their combined contents fit two backpacks by stack count alone.
  const boxedItems = [item('stone', 15 * 64, true), item('hopper', 23 * 64, true), item('glass', 15 * 64, true)]
  withdraw(boxedItems)
  await nextTurn()
  assert.deepEqual(trips.splice(0), [['One', [15 * 64]], ['Two', [23 * 64]], ['Three', [15 * 64]]])
  withdraw(boxedItems, 2)
  await nextTurn()
  assert.deepEqual(trips, [['One', [15 * 64, 23 * 64]], ['Two', [15 * 64]]])
  assert.equal(plans, 4)
  assert.equal(stockReservations.size, 0)
  assert.equal(sourceReservations.byOrder.size, 0)
  assert.equal(pool.inFlight.size, 0)
})

test('planning leaves other Bots available and releases claims even if a child cannot start', async () => {
  const pool = new BotTaskPool()
  const first = worker('First')
  const second = worker('Second')
  const third = { ...worker('Third'), async runExclusive () { throw new Error('worker disconnected') } }
  for (const bot of [first, second, third]) pool.register(bot)
  const planning = deferred()
  const otherJob = deferred()
  const released = []
  let attempts = 0
  const order = pool.enqueue({
    type: 'withdraw', username: 'Alice', maxBots: 3,
    async prepareParallelBatch () {
      attempts++
      await planning.promise
      return { attempt: attempts }
    },
    createParallelBatch (count, prepared) {
      assert.equal(count, 2)
      return {
        runs: [bot => bot.botId, () => assert.fail('disconnected Bot should fail preflight')],
        validate () {
          assert.equal(pool.warehouseState.taskContext.getStore().username, 'Alice')
          if (prepared.attempt === 1) throw Object.assign(new Error('slot changed'), { code: 'WITHDRAW_SOURCE_CHANGED' })
        },
        reserve (jobs) {
          for (const job of jobs) job.part.releaseReservation = () => released.push(job.worker.botId)
        }
      }
    }
  })
  const unrelated = pool.enqueue({ type: 'deposit', username: 'Bob', run: () => otherJob.promise })
  assert.equal(second.active.username, 'Bob')
  planning.resolve()
  const result = await order
  assert.equal(attempts, 2)
  assert.equal(result.parts[0].value, 'First')
  assert.match(result.parts[1].reason.message, /worker disconnected/)
  assert.deepEqual(released.sort(), ['First', 'Third'])
  assert.equal(second.active.username, 'Bob')
  otherJob.resolve()
  await unrelated
  assert.equal(pool.inFlight.size, 0)
})

test('a failed batch cannot clear a reused Bot or overwrite its receipt when notification fails', async t => {
  const pool = new BotTaskPool()
  const db = new StoreDb(':memory:', DEFAULT_CONFIG)
  t.after(() => db.db.close())
  const first = deferred()
  const second = deferred()
  const bob = deferred()
  let cleanupCalls = 0
  const intake = Object.assign(Object.create(Service.prototype), worker('Intake'), {
    taskPool: pool, db, config: {},
    resolveWebStorageOwner: () => ({ uuid: 'owner' }),
    ownerScopeName: () => '仓库',
    msg (_username, message) {
      if (message.includes('均已结束')) throw new Error('transport closed')
    },
    clearRecoveryTaskIfInventoryEmpty () { cleanupCalls++ },
    handleDeposit: () => first.promise
  })
  pool.register(intake)
  pool.register({ ...worker('Other'), handleDeposit: () => second.promise })
  const id = randomUUID()
  intake.startWebDeposit({ uuid: 'alice', username: 'Alice' }, 'owner', id, 2)
  const bobOrder = pool.enqueue({ type: 'deposit', username: 'Bob', run: () => bob.promise })
  const stone = { itemKey: 'stone', itemId: 'stone', amount: 64 }
  first.resolve({ deposited: [stone] })
  await nextTurn()
  assert.equal(intake.active.username, 'Bob')
  second.reject(Object.assign(new Error('cancelled'), { silent: true }))
  await nextTurn()
  assert.equal(intake.active.username, 'Bob')
  assert.equal(cleanupCalls, 0)
  const result = db.withdrawRequest('alice', 'owner', id)
  assert.equal(result.status, 'needs_review')
  assert.deepEqual(result.receipt.deposited, [stone])
  bob.resolve({})
  await bobOrder
})

test('parallel withdrawal Bots deliver in order without waiting for recipient pickup', async () => {
  const pool = new BotTaskPool()
  const firstDrop = deferred()
  const visits = []
  const owner = { uuid: 'alice', username: 'Alice' }
  const row = { itemId: 'stone', itemKey: 'stone', amount: 64 }
  function bot (name) {
    return Object.assign(Object.create(Service.prototype), {
      botId: name,
      taskPool: pool,
      db: { clearRecoveryTask () {} },
      active: {},
      withdrawBatchWithQuantityGuard: async () => ({ withdrawn: [row] }),
      allocateWithdrawnToPlanned: (_planned, actual) => actual,
      withdrawOwnersByKey: () => new Map(),
      saveRecoveryTask () {},
      recordWithdrawDeduction () {},
      msg () {},
      teleportToPlayer: async () => { visits.push(name); return true },
      dropWithdrawItemsToPlayer: async () => name === 'First' ? firstDrop.promise : [row],
      warehouse: {
        goHome: async () => {},
        depositInventoryForOwner: async () => ({ deposited: [], leftover: [] })
      }
    })
  }
  const options = { username: 'Alice', storageOwner: owner, deliveryTarget: 'Alice', deliveryMode: 'drop', batches: [[row]], parallelDelivery: true }
  const first = bot('First').runWithdrawBatches(options)
  const sibling = bot('Sibling').runWithdrawBatches(options)
  await nextTurn()
  assert.deepEqual(visits, ['First'])
  firstDrop.resolve([{ ...row, amount: 32 }])
  const finished = await Promise.all([first, sibling])
  assert.deepEqual(visits, ['First', 'Sibling'])
  assert.deepEqual(finished[0].allDeducted, [{ ...row, amount: 32 }])
  assert.deepEqual(finished[1].allDeducted, [row])
})

test('collection permits several deposit Bots but blocks a delivery to the same player until they leave', async () => {
  const pool = new BotTaskPool()
  const first = await pool.playerDeliveries.acquireShared('alice')
  const second = await pool.playerDeliveries.acquireShared('alice')
  let reachedPlayer = false
  const delivery = pool.playerDeliveries.acquire('alice').then(release => {
    reachedPlayer = true
    release()
  })
  first()
  await nextTurn()
  assert.equal(reachedPlayer, false)
  second()
  await delivery
  assert.equal(pool.playerDeliveries.keys.size, 0)
  assert.equal(pool.playerDeliveries.sharedKeys.size, 0)
})

test('Bots depositing to the same owner share a one-slot quota', async () => {
  const pool = new BotTaskPool()
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  const balances = []
  function depositor (id) {
    const raw = { count: 64, itemId: id, itemKey: id }
    return Object.assign(Object.create(Service.prototype), {
      taskPool: pool,
      config: {},
      bot: { inventory: { items: () => [raw] } },
      db: { getOwnerBalances: () => balances },
      catalog: { fromPrismarineItem: item => item, getStackSize: () => 64 },
      getStorageQuota: () => ({ quotaSlots: 1, usedSlots: balances.length }),
      warehouse: {
        async depositInventoryForOwner (_id, _owner, { depositLimits }) {
          await nextTurn()
          const allowed = depositLimits.get(raw.itemKey) || 0
          if (allowed) balances.push({ ...raw, amount: allowed })
          return { deposited: allowed ? [raw] : [], leftover: allowed ? [] : [raw] }
        }
      }
    })
  }
  const first = pool.reserveDepositSlots(owner.uuid, 1, 1)
  assert.equal(pool.reserveDepositSlots(owner.uuid, 1, 1), null)
  const results = await Promise.all([depositor('stone').storePlayerDeposit(owner),
    depositor('dirt').storePlayerDeposit(owner)])
  first.release()
  assert.equal(results[0].deposited.length, 1)
  assert.equal(results[1].leftover.length, 1)
  assert.equal(balances.length, 1)
})

test('the real warehouse deposit entry point leaves stacks protected by the quota untouched', async () => {
  const item = { count: 64, itemId: 'stone', itemKey: 'stone' }
  const warehouse = Object.assign(Object.create(Warehouse.prototype), {
    bot: { inventory: { items: () => [item] } },
    catalog: {
      fromPrismarineItem: item => item,
      aggregatePrismarineItems: items => items.map(item => ({ ...item, amount: item.count }))
    },
    config: {},
    db: { listChests: () => assert.fail('An over-quota stack must not open a barrel') },
    reconcilePendingSlotLedger: async () => {},
    debug () {},
    trace () {}
  })
  const result = await warehouse.depositInventoryForOwner('alice', 'Alice', { depositLimits: new Map([['stone', 32]]) })
  assert.deepEqual(result.deposited, [])
  assert.equal(result.leftover[0].amount, 64)
  assert.match(result.stopReason, /仓库额度不足/)
})

test('private status aggregates the live collection capacity for the same order', () => {
  const now = Date.now()
  const old = { username: 'Alice', botName: 'First', type: 'deposit', phase: 'deposit_return_home', returnRequestId: 'request', returnSlots: 20, returnUntil: now + 10000 }
  const collecting = { ...old, botName: 'Second', phase: 'deposit_collecting', returnSlots: 3 }
  const last = { ...collecting, botName: 'Last', returnSlots: 2, returnUntil: now + 2000 }
  const other = { ...collecting, returnRequestId: 'older', returnSlots: 10 }
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    serviceProvider: () => ({ taskPool: { snapshot: () => ({ queued: [], active: [old, collecting, last, other] }) } })
  })
  assert.equal(web.activeSnapshot().returnRequestId, undefined)
  const active = web.activeSnapshot({ username: 'Alice' })
  assert.equal(active.botName, 'Second')
  assert.equal(active.returnRequestId, 'request')
  assert.equal(active.returnSlots, 5)
  assert.ok(active.collectMs > 0 && active.collectMs <= 2000)
})

test('a combined Web order uses the original single-Bot flow even with maxBots set', async t => {
  const pool = new BotTaskPool()
  const db = new StoreDb(':memory:', DEFAULT_CONFIG)
  t.after(() => db.db.close())
  const user = { uuid: 'alice', username: 'Alice' }
  const owner = { uuid: 'owner' }
  const requestId = randomUUID()
  const items = [{ itemId: 'minecraft:stone', itemKey: 'stone', amount: 37 * 64 }]
  const deposited = [{ itemId: 'minecraft:dirt', itemKey: 'dirt', amount: 4 }]
  const withdrawals = []
  const service = Object.assign(Object.create(Service.prototype), {
    taskPool: pool, db,
    resolveWebStorageOwner: () => owner,
    ownerScopeName: () => '仓库',
    normalizeWebWithdrawRequests: (_, requests) => requests,
    msg () {}
  })
  for (const name of ['First', 'Second']) {
    pool.register({
      ...worker(name),
      async handleWithdraw (_username, _text, _owner, requested, _target, options) {
        withdrawals.push({ name, requested, options })
        return { status: 'delivered_then_deposit', delivered: requested, deposit: { deposited } }
      }
    })
  }
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    requireUser: () => user,
    requireOwnerAccess () {},
    requireService: () => service,
    activeSnapshot () {}
  })
  const body = { ownerUuid: owner.uuid, requestId, items, maxBots: 3 }
  assert.match(web.apiWithdrawDeposit({}, body).message, /留在原地继续帮你收存/)
  await nextTurn()
  assert.match(web.apiWithdrawDeposit({}, body).message, /原取货单/)
  assert.deepEqual(withdrawals, [{
    name: 'First', requested: items, options: { continueWithDeposit: true, requestId, maxBots: 3 }
  }])
  const receipt = db.withdrawRequest(user.uuid, owner.uuid, requestId)
  assert.equal(receipt.status, 'delivered')
  assert.deepEqual(receipt.receipt.delivered, items)
  assert.deepEqual(receipt.receipt.deposited, deposited)
})

test('Web withdraw endpoints forward the Bot cap and keep the old options when omitted', () => {
  const seen = []
  const service = {
    startWebWithdrawMany: (...args) => seen.push(args),
    startWebWithdraw: (...args) => seen.push(args)
  }
  const user = { uuid: 'alice', username: 'Alice' }
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    requireUser: () => user,
    requireOwnerAccess () {},
    requireService: () => service,
    activeSnapshot () {}
  })
  const items = [{ item: 'stone', amount: 128 }]
  web.apiWithdraw({}, { items })
  web.apiWithdraw({}, { item: 'stone', amount: 128, maxBots: 3 })
  web.apiWithdrawDeposit({}, { items, maxBots: 2, requestId: 'preserved' })
  assert.deepEqual(seen.map(args => args.at(-1)), [
    {}, { maxBots: 3 }, { continueWithDeposit: true, requestId: 'preserved', maxBots: 2 }
  ])
  assert.throws(() => web.apiWithdrawDeposit({}, { items, maxBots: '2' }), /最大机器人数量/)
})
