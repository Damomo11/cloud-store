const test = require('node:test')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const { EventEmitter } = require('node:events')
const { setImmediate: nextTurn } = require('node:timers/promises')
const { BotTaskPool } = require('../src/taskPool')
const { splitWithdrawRequests, makeWithdrawBatch, parallelReceipt } = require('../src/parallelStorage')
const CloudStoreWebServer = require('../src/webServer')
const Service = require('../src/service')
const StoreDb = require('../src/db')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')
const { confirmDropPickup } = require('../src/withdrawHandoff')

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

test('withdrawal that fits in one backpack retains one Bot and preserves item identity and delivery options', () => {
  const stone = { itemId: 'stone', itemKey: 'stone|fast', amount: 193, looseOnly: true }
  const buckets = { itemId: 'bucket', itemKey: 'bucket|lava', amount: 3 }
  const stackSize = item => item === 'stone' ? 64 : 1
  const parts = splitWithdrawRequests([stone, buckets], 3, stackSize)
  assert.equal(parts.length, 1)
  for (const expected of [stone, buckets]) {
    const rows = parts.flat().filter(row => row.itemKey === expected.itemKey)
    assert.equal(rows.reduce((sum, row) => sum + row.amount, 0), expected.amount)
    for (const { requestIndex, ...row } of rows) {
      assert.ok(Number.isInteger(requestIndex))
      assert.deepEqual(row, { ...expected, amount: row.amount })
    }
  }
  assert.equal(splitWithdrawRequests([{ ...stone, amount: 64 }], 4, stackSize).length, 1)
  const large = splitWithdrawRequests([{ ...stone, amount: Number.MAX_SAFE_INTEGER }, { ...buckets, amount: Number.MAX_SAFE_INTEGER }], 3, () => 1)
  assert.equal(large.flat().reduce((sum, part) => sum + BigInt(part.amount), 0n), 2n * BigInt(Number.MAX_SAFE_INTEGER))
})

test('withdrawal fills backpacks before assigning the remainder and balances whole trips', () => {
  const stone = amount => ({ itemKey: 'stone', itemId: 'minecraft:stone', amount })
  const split = (stacks, maxBots) => splitWithdrawRequests([stone(stacks * 64)], maxBots, () => 64)
    .map(part => part[0].amount / 64)
  assert.deepEqual(split(36, 4), [36])
  assert.deepEqual(split(37, 4), [36, 1])
  assert.deepEqual(split(72, 4), [36, 36])
  assert.deepEqual(split(64 * 36, 4), [16 * 36, 16 * 36, 16 * 36, 16 * 36])
  assert.deepEqual(split(5 * 36 + 13, 4), [72, 49, 36, 36])
})

test('Web withdrawal dispatches by native backpack trips even when four Bots are available', async () => {
  const pool = new BotTaskPool()
  const trips = []
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  const service = Object.assign(Object.create(Service.prototype), {
    taskPool: pool,
    db: { currentCommandLogId: () => 0 },
    catalog: { getStackSize: () => 64 },
    normalizeWebWithdrawRequests: (_user, items) => items,
    resolveWebStorageOwner: () => owner,
    withdrawSourceOwners: () => [owner],
    resolveShulkerRowsForWithdraw: () => [],
    ownerScopeName: () => '测试仓库',
    msg () {}
  })
  for (const name of ['One', 'Two', 'Three', 'Four']) {
    pool.register({
      ...worker(name),
      async handleWithdraw (_username, _text, _owner, items) {
        trips.push([name, service.splitAllocationsIntoInventoryBatches(items).length])
        return { status: 'delivered', delivered: items }
      }
    })
  }
  const web = Object.assign(Object.create(CloudStoreWebServer.prototype), {
    requireUser: () => owner,
    requireOwnerAccess () {},
    requireService: () => service,
    activeSnapshot () {}
  })
  const withdraw = stacks => web.apiWithdraw({}, {
    ownerUuid: owner.uuid,
    maxBots: 4,
    items: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: stacks * 64 }]
  })

  withdraw(36)
  await nextTurn()
  assert.deepEqual(trips.splice(0), [['One', 1]])
  withdraw(64 * 36)
  await nextTurn()
  assert.deepEqual(trips, [['One', 16], ['Two', 16], ['Three', 16], ['Four', 16]])
})

test('different item types share an open backpack before another Bot is assigned', () => {
  const stone = { itemKey: 'stone', itemId: 'minecraft:stone', amount: 35 * 64 }
  const bucket = { itemKey: 'bucket', itemId: 'minecraft:bucket', amount: 3 }
  const stackSize = id => id === stone.itemId ? 64 : 1
  const parts = splitWithdrawRequests([stone, bucket], 4, stackSize)
  assert.deepEqual(parts.map(part => part.map(row => [row.itemKey, row.amount])), [
    [['stone', 35 * 64], ['bucket', 1]],
    [['bucket', 2]]
  ])
})

test('personal warehouse plans use local child indices even when a fallback chest is unknown', async () => {
  const requests = [
    { itemKey: 'glass', itemId: 'minecraft:glass', requestIndex: 0, amount: 36 * 64 },
    { itemKey: 'stone', itemId: 'minecraft:stone', requestIndex: 1, amount: 1 },
    { itemKey: 'dirt', itemId: 'minecraft:dirt', requestIndex: 2, amount: 10 }
  ]
  const part = splitWithdrawRequests(requests, 2, () => 64,
    row => row.requestIndex > 0 ? [{ key: 'shared-mixed-box', full: false }] : []).find(group => group.length === 2)
  assert.deepEqual(part.map(row => row.requestIndex), [0, 1])
  const owner = { uuid: 'alice', scope: 'personal' }
  const service = Object.assign(Object.create(Service.prototype), {
    warehouse: { resolveContainerApproach () {} },
    db: { listSlotsForItemKey () {} },
    withdrawSourceOwners: () => [owner],
    buildWithdrawPlan: (_, rows) => ({ allocations: rows, notices: [] }),
    collectWithdrawSourceContext: (_player, _owner, rows) => ({
      requests: rows,
      actions: [{ job: { request: rows[0] }, source: { chestId: 'fallback', approach: { status: 'unknown' } } }]
    }),
    buildWithdrawSourcePlan: context => ({ allocations: context.requests, notices: [] })
  })
  const result = await service.refineWithdrawPlanForRequest({ uuid: 'alice' }, owner, part)
  assert.deepEqual(result.allocations.map(row => row.amount), [1, 10])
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

test('disconnecting a Bot that is waiting for collection releases its slot before its sibling finishes', async () => {
  const pool = new BotTaskPool()
  const abort = new AbortController()
  const first = { ...worker('First'), taskAbortSignal: abort.signal }
  const last = worker('Last')
  pool.register(first)
  pool.register(last)
  const delay = deferred()
  const order = pool.enqueue({
    username: 'Alice', type: 'withdraw', maxBots: 2, serializeStorage: true,
    createParallelBatch: () => makeWithdrawBatch([[1], [2]], async bot => {
      if (bot === last) await delay.promise
      return { status: 'delivered', delivered: [] }
    }, async () => ({ deposited: [] }))
  })
  await nextTurn()
  assert.equal(first.active.phase, 'await_parallel_delivery')
  first.connectionInvalidated = true
  abort.abort()
  pool.unregister(first)
  const replacement = worker('First')
  pool.register(replacement)
  await nextTurn()
  assert.equal(pool.availableWorker(replacement), true)
  assert.equal(pool.activeStoragePlayers.has('alice'), true)
  delay.resolve()
  const result = await order
  assert.equal(result.parts[0].value.status, 'interrupted')
})

test('only server pickup by the intended recipient counts as delivered', async () => {
  for (const collectorEntityId of [31, 33]) {
    const bot = Object.assign(new EventEmitter(), { _client: new EventEmitter() })
    const origin = { clone: () => origin, distanceTo: () => 1 }
    bot.entity = { position: origin }
    const item = { name: 'item', id: 41, position: origin, getDroppedItem: () => ({ count: 64, key: 'stone' }) }
    const result = await confirmDropPickup({
      bot, identify: item => item.key, itemKey: 'stone', amount: 64, recipientId: 31, timeoutMs: 100,
      drop: async () => {
        bot.emit('entitySpawn', item)
        bot.emit('itemDrop', item)
        bot._client.emit('collect', { collectedEntityId: 99, collectorEntityId: 31, pickupItemCount: 64 })
        bot._client.emit('collect', { collectedEntityId: item.id, collectorEntityId, pickupItemCount: 64 })
      }
    })
    assert.deepEqual(result, collectorEntityId === 31
      ? { pickedUp: 64, confirmed: true }
      : { pickedUp: 0, confirmed: false })
    assert.equal(bot._client.listenerCount('collect'), 0)
  }
})

test('a sibling holds its withdrawal at the warehouse when the first handoff is uncertain', async () => {
  const pool = new BotTaskPool()
  const handoff = deferred()
  const visits = []
  const returned = []
  const owner = { uuid: 'alice', username: 'Alice' }
  const row = { itemId: 'stone', itemKey: 'stone', amount: 64 }
  const shared = { uncertain: false }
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
      warehouse: {
        dropItemsWithPickupConfirmation: () => handoff.promise,
        goHome: async () => {},
        depositInventoryForOwner: async () => ({ deposited: [], leftover: [] }),
        depositInventoryWithoutBalance: async () => {
          returned.push(name)
          return { deposited: [row], leftover: [] }
        }
      }
    })
  }
  const options = { username: 'Alice', storageOwner: owner, deliveryTarget: 'Alice', deliveryMode: 'drop', batches: [[row]], parallelDelivery: shared }
  const first = bot('First').runWithdrawBatches(options)
  const sibling = bot('Sibling').runWithdrawBatches(options)
  await nextTurn()
  assert.deepEqual(visits, ['First'])
  handoff.resolve({ confirmed: false, delivered: [{ ...row, amount: 32 }] })
  const finished = await Promise.all([first, sibling])
  assert.deepEqual(visits, ['First'])
  assert.deepEqual(returned, ['Sibling'])
  assert.deepEqual(finished[0].allDeducted, [{ ...row, amount: 32 }])
  assert.ok(finished.every(result => result.handoffUnconfirmed))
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

test('withdrawal keeps shared box contents together and packs intact boxes into backpacks', () => {
  const requests = [
    { itemId: 'stone', itemKey: 'stone', amount: 128 },
    { itemId: 'dirt', itemKey: 'dirt', amount: 64 },
    { itemId: 'shulker_box', itemKey: 'mixed-box', amount: 1 },
    { itemId: 'glass', itemKey: 'glass', amount: 3456 }
  ]
  const boxes = new Map([
    ['stone', [{ key: 'mixed-box', full: false }]],
    ['dirt', [{ key: 'mixed-box', full: false }]],
    ['glass', [{ key: 'glass-box', full: true }]]
  ])
  const parts = splitWithdrawRequests(requests, 4, () => 64, request => boxes.get(request.itemKey) || [])
  assert.deepEqual(parts.map(part => part.map(row => [row.itemKey, row.amount])), [
    [['stone', 128], ['dirt', 64], ['mixed-box', 1], ['glass', 3456]]
  ])
  const glass = requests.at(-1)
  const boxesToTake = splitWithdrawRequests([{ ...glass, amount: 37 * 1728 }], 4, () => 64,
    () => [{ key: 'glass-box', full: true, count: 37 }])
  assert.deepEqual(boxesToTake.map(part => part[0].amount), [36 * 1728, 1728])
  const unpacked = splitWithdrawRequests([{ ...glass, looseOnly: true }], 4, () => 64,
    () => [{ key: 'glass-box', full: true, count: 2 }])
  assert.deepEqual(unpacked.map(part => part[0].amount), [1728, 1728])
})

test('combined task waits for deliveries before starting collection, including worker preflight failure', async () => {
  const pool = new BotTaskPool()
  const first = worker('First')
  const failed = { ...worker('Failed'), async runExclusive () { throw new Error('disconnected before start') } }
  const last = worker('Last')
  for (const bot of [first, failed, last]) pool.register(bot)
  const lastDelivery = deferred()
  const collections = []
  const stone = { itemId: 'stone', itemKey: 'stone|fast', amount: 64 }
  const order = pool.enqueue({
    username: 'Alice',
    type: 'withdraw',
    maxBots: 3,
    run: () => assert.fail('expected multiple workers'),
    createParallelBatch: () => makeWithdrawBatch([[stone], [stone], [stone]], async (bot, items) => {
      if (bot === last) await lastDelivery.promise
      return { status: 'delivered', delivered: items }
    }, async bot => {
      collections.push(bot.botId)
      if (bot === first) throw new Error('collection failed')
      return { deposited: [] }
    })
  })
  await nextTurn()
  assert.deepEqual(collections, [])
  lastDelivery.resolve()
  const result = await order
  assert.deepEqual(collections, ['First', 'Last'])
  const receipt = parallelReceipt('withdraw', result.parts)
  assert.equal(receipt.status, 'needs_review')
  assert.deepEqual(receipt.receipt.delivered, [{ ...stone, amount: 128 }])
  assert.deepEqual(receipt.errors.map(error => error.message), ['disconnected before start', 'collection failed'])
  assert.equal(pool.activeStoragePlayers.size, 0)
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
