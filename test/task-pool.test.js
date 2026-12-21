const test = require('node:test')
const assert = require('node:assert/strict')
const { BotTaskPool } = require('../src/taskPool')

function createWorker (username) {
  return {
    bot: { username },
    active: null,
    ready: true,
    recoveringFromDeath: false,
    async runExclusive (taskUsername, type, fn, extra) {
      this.active = { username: taskUsername, type, ...extra }
      try {
        return await fn()
      } finally {
        this.active = null
      }
    },
    handleCommandError (taskUsername, error) {
      throw error
    }
  }
}

test('crafts serialize while deposits and withdrawals run on other bots', async t => {
  const pool = new BotTaskPool()
  for (const name of ['A', 'B', 'C']) pool.register(createWorker(name))
  let finishDeposit, finishCraft
  t.after(() => { finishDeposit?.(); finishCraft?.() })
  const events = []
  const deposit = pool.enqueue({ type: 'deposit', run: () => new Promise(resolve => {
    events.push('deposit'); finishDeposit = resolve
  }) })
  const craft = pool.enqueue({ type: 'craft', run: () => new Promise(resolve => {
    events.push('craft'); finishCraft = resolve
  }) })
  const nextCraft = pool.enqueue({ type: 'craft', run: () => events.push('next-craft') })
  const withdraw = pool.enqueue({ type: 'withdraw', run: () => events.push('withdraw') })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, ['deposit', 'craft', 'withdraw'])
  finishCraft()
  await Promise.all([craft, nextCraft, withdraw])
  assert.deepEqual(events, ['deposit', 'craft', 'withdraw', 'next-craft'])
  finishDeposit()
  await deposit
})

for (const online of [1, 2, 3, 4, 5]) {
  test(`dispatch caps craft but allows storage to use all ${online} online bots`, async t => {
    const pool = new BotTaskPool()
    const workers = Array.from({ length: online }, (_, i) => ({ ...createWorker(`bot-${i}`), ready: false }))
    for (const worker of workers) pool.register(worker)
    pool.register({ ...createWorker('offline'), ready: false })
    let releaseCraft, releaseStorage
    const craftGate = new Promise(resolve => { releaseCraft = resolve })
    const storageGate = new Promise(resolve => { releaseStorage = resolve })
    t.after(() => { releaseCraft(); releaseStorage() })
    const started = []
    const enqueue = (type, gate) => pool.enqueue({ type, run: () => { started.push(type); return gate } })
    const crafts = Array.from({ length: online }, () => enqueue('craft', craftGate))
    const storageTypes = Array.from({ length: online }, (_, i) => i % 2 ? 'withdraw' : 'deposit')
    const storage = storageTypes.map(type => enqueue(type, storageGate))
    for (const worker of workers) worker.ready = true
    pool.dispatch()
    if (online === 1) {
      assert.deepEqual(started, ['craft'])
      releaseCraft()
      await Promise.all(crafts)
      assert.deepEqual(started, ['craft', 'deposit'])
      releaseStorage()
    } else {
      assert.deepEqual(started, storageTypes)
      releaseStorage()
      await Promise.all(storage)
      assert.deepEqual(started.slice(online), Array(Math.floor(online / 2)).fill('craft'))
      releaseCraft()
    }
    await Promise.all([...crafts, ...storage])
  })
}

test('public broadcast claims survive delayed bots and private-command pruning', t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const pool = new BotTaskPool()
  assert.equal(pool.acceptIncoming('Alice', '!合成 指南针1728', 'public'), true)
  now += 3203
  assert.equal(pool.acceptIncoming('alice', '!合成 指南针1728', 'public'), false)
  assert.equal(pool.acceptIncoming('Alice', '!合成 指南针64', 'public'), true)
  now = 107000
  assert.equal(pool.acceptIncoming('Bob', '!取 石头1', 'private:b'), true)
  now = 108000
  assert.equal(pool.acceptIncoming('Alice', '!合成 指南针1728', 'public'), false)
  now = 110000
  assert.equal(pool.acceptIncoming('Alice', '!合成 指南针1728', 'public'), true)
})

test('private commands skip dedupe entirely while public dedupe stays configurable', t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const pool = new BotTaskPool({ timing: { commandDedupeMs: 1500, publicCommandDedupeMs: 20000 } })
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'public'), true)
  // 私聊即使与上一条完全相同、间隔再短也必须受理：玩家的快速重发不是重复投递
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'private:a'), true)
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'private:a'), true)
  now += 200
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'private:a'), true)
  now = 115000
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'public'), false)
  now = 120000
  assert.equal(pool.acceptIncoming('Alice', '!取 石头1', 'public'), true)
})

test('two idle bots claim two queued tasks concurrently', async () => {
  const pool = new BotTaskPool()
  const first = createWorker('bot-1')
  const second = createWorker('bot-2')
  pool.register(first)
  pool.register(second)

  const startedBy = []
  const releases = []
  const task = username => pool.enqueue({
    username,
    type: 'withdraw',
    run: worker => new Promise(resolve => {
      startedBy.push(worker.bot.username)
      releases.push(resolve)
    })
  })

  const firstTask = task('player-1')
  const secondTask = task('player-2')
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(new Set(startedBy), new Set(['bot-1', 'bot-2']))
  for (const release of releases) release()
  await Promise.all([firstTask, secondTask])
})

test('task fuse cancels queued work, blocks dispatch while active work drains, then resumes', async () => {
  const pool = new BotTaskPool()
  const worker = createWorker('bot-1')
  let cancelled = 0
  worker.cancelActiveTask = () => { cancelled++; worker.active.cancelled = true; return true }
  pool.register(worker)
  let finishActive
  let started = 0
  const active = pool.enqueue({ type: 'withdraw', run: () => new Promise(resolve => { started++; finishActive = resolve }) })
  await new Promise(resolve => setImmediate(resolve))
  const queued = pool.enqueue({ type: 'deposit', run: () => { started++; return true } })
  const fuse = pool.beginFuse('admin test')

  assert.equal(fuse.cancelledQueued, 1)
  assert.equal(fuse.stopRequested, 1)
  assert.equal(cancelled, 1)
  assert.equal(pool.fused, true)
  assert.equal(await queued, null)
  assert.equal(started, 1)

  finishActive('cancelled')
  await active
  await fuse.drained
  assert.equal(pool.fused, false)

  const resumed = pool.enqueue({ type: 'deposit', run: () => { started++; return 'resumed' } })
  assert.equal(await resumed, 'resumed')
  assert.equal(started, 2)
})

test('task fuse rejects tasks enqueued while there is no active worker', async () => {
  const pool = new BotTaskPool()
  const worker = createWorker('bot-1')
  pool.packingRecoveryLeases.add(worker)
  const fuse = pool.beginFuse('admin test')
  assert.equal(pool.fused, true)
  assert.equal(await pool.enqueue({ type: 'withdraw', run: () => 'must not run' }), null)
  pool.packingRecoveryLeases.delete(worker)
  pool.resolveFuseDrain()
  assert.equal(await fuse.drained, undefined)
  assert.equal(pool.fused, false)
})

test('unregistering a bot is case-insensitive and idempotent while preserving another owner lease', () => {
  const pool = new BotTaskPool()
  const first = createWorker('bot-1')
  const second = createWorker('bot-2')
  first.botId = 'Bot-1'
  second.botId = 'BOT-2'
  pool.register(first)
  pool.register(second)

  const firstLease = pool.cushionLeaseRegistry.tryAcquire({
    ownerId: 'BOT-1',
    dimension: 'overworld',
    x: 1,
    y: 64,
    z: 0
  })
  const secondLease = pool.cushionLeaseRegistry.tryAcquire({
    ownerId: 'bot-2',
    dimension: 'overworld',
    x: 2,
    y: 64,
    z: 0
  })
  assert.ok(firstLease)
  assert.ok(secondLease)

  pool.unregister(first)
  pool.unregister(first)

  assert.equal(pool.cushionLeaseRegistry.release(firstLease), false)
  assert.equal(pool.cushionLeaseRegistry.renew(secondLease), true)
})

test('unregistering retains cushion leases until active cleanup finishes', () => {
  const pool = new BotTaskPool()
  const worker = createWorker('bot-1')
  worker.botId = 'bot-1'
  worker.hasActiveCushionTravel = () => true
  pool.register(worker)
  const lease = pool.cushionLeaseRegistry.tryAcquire({
    ownerId: 'bot-1',
    dimension: 'overworld',
    x: 1,
    y: 64,
    z: 0
  })

  pool.unregister(worker)

  assert.equal(pool.workers.has(worker), false)
  assert.equal(pool.cushionLeaseRegistry.renew(lease), true)
  assert.equal(pool.cushionLeaseRegistry.release(lease), true)
})

test('clearing tasks keeps an unwinding bot and its replacement isolated', async () => {
  const pool = new BotTaskPool()
  const old = createWorker('A')
  old.botId = 'a'
  old.cancelActiveTask = () => true
  pool.register(old)
  let finish
  const active = pool.enqueue({ type: 'withdraw', run: () => new Promise(resolve => { finish = resolve }) })
  const queued = pool.enqueue({ type: 'deposit', run: () => assert.fail('cancelled task ran') })
  pool.hardClearAll()
  assert.equal(await queued, null)
  assert.equal(pool.inFlight.get(old)?.type, 'withdraw')
  pool.unregister(old)
  const replacement = createWorker('A')
  replacement.botId = 'a'
  pool.register(replacement)
  let nextStarted = false
  const next = pool.enqueue({ type: 'deposit', run: worker => { nextStarted = true; return worker.botId } })
  assert.equal(nextStarted, false)
  const other = createWorker('B')
  other.botId = 'b'
  pool.register(other)
  assert.equal(await next, 'b')
  finish('drained')
  assert.equal(await active, 'drained')
  assert.equal(await pool.enqueue({ type: 'withdraw', stickyWorker: replacement, run: worker => worker.botId }), 'a')
})

test('reconnect recovery drains the old account call and holds its own lease through disconnect', async () => {
  const { isTaskPoolIdle } = require('../src/hotReload')
  const pool = new BotTaskPool()
  const old = Object.assign(createWorker('A'), { botId: 'a' })
  const other = Object.assign(createWorker('B'), { botId: 'b' })
  pool.register(old)
  const oldDrain = Promise.withResolvers()
  const oldCall = pool.enqueue({ type: 'withdraw', run: () => oldDrain.promise })
  pool.unregister(old)
  const replacement = Object.assign(createWorker('A'), { botId: 'a', ready: false })
  pool.register(replacement)
  pool.register(other)
  const start = Promise.withResolvers()
  const finish = Promise.withResolvers()
  const events = []
  const recovery = pool.withLifecycleRecovery(replacement, async () => {
    events.push('recover')
    start.resolve()
    assert.equal(pool.warehouseState.taskContext.getStore(), pool.inFlight.get(replacement))
    await finish.promise
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(events, [])
  assert.equal(await pool.enqueue({ type: 'deposit', run: worker => worker.botId }), 'b')
  oldDrain.resolve()
  await Promise.all([oldCall, start.promise])
  pool.unregister(replacement)
  assert.equal(isTaskPoolIdle(pool), false)
  assert.equal(pool.hardClearAll().draining, 1)
  const sync = pool.enqueue({ type: 'sync', exclusive: true, run: () => events.push('sync') })
  assert.deepEqual(events, ['recover'])
  finish.resolve()
  await Promise.all([sync, recovery])
  assert.deepEqual(events, ['recover', 'sync'])
  assert.equal(isTaskPoolIdle(pool), true)
})

test('a duplicate unregister cannot release a replacement connection cushion', () => {
  const pool = new BotTaskPool()
  const old = Object.assign(createWorker('A'), { botId: 'a' })
  pool.register(old)
  pool.unregister(old)
  const next = Object.assign(createWorker('A'), { botId: 'a' })
  pool.register(next)
  const lease = pool.cushionLeaseRegistry.tryAcquire({ ownerId: 'a', dimension: 'overworld', x: 1, y: 64, z: 0 })
  pool.unregister(old)
  assert.equal(pool.cushionLeaseRegistry.renew(lease), true)
})

test('four ready bots start two crafts and leave two available for storage', async () => {
  const pool = new BotTaskPool()
  for (const name of ['a', 'b', 'c', 'd']) pool.register(createWorker(name))
  let finish
  const gate = new Promise(resolve => { finish = resolve })
  let started = 0
  const crafts = Array.from({ length: 4 }, () => pool.enqueue({ type: 'craft', run: () => { started++; return gate } }))
  assert.equal(started, 2)
  assert.equal(pool.queue.length, 2)
  let pickup = false
  await pool.enqueue({ type: 'withdraw', run: () => { pickup = true } })
  assert.equal(pickup, true)
  finish()
  await Promise.all(crafts)
  assert.equal(started, 4)
})

test('storage task dispatches immediately without firing onQueued when crafts are queued ahead', async () => {
  const pool = new BotTaskPool()
  const a = createWorker('a')
  const b = createWorker('b')
  const c = { ...createWorker('c'), ready: false }
  for (const w of [a, b, c]) pool.register(w)
  let releaseCraft
  const craftGate = new Promise(resolve => { releaseCraft = resolve })
  const firstCraft = pool.enqueue({ type: 'craft', run: () => craftGate })
  const queuedCraft = pool.enqueue({ type: 'craft', run: () => {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pool.queue.length, 1)

  const queuedPositions = []
  let withdrawDone = false
  await pool.enqueue({
    type: 'withdraw',
    onQueued: position => queuedPositions.push(position),
    run: () => { withdrawDone = true }
  })
  assert.equal(withdrawDone, true)
  assert.deepEqual(queuedPositions, [])

  releaseCraft()
  await Promise.all([firstCraft, queuedCraft])
})

test('queued withdraw position excludes bypassed crafts while queued craft keeps full queue position', async () => {
  const pool = new BotTaskPool()
  const a = createWorker('a')
  const b = createWorker('b')
  for (const w of [a, b]) pool.register(w)
  let releaseA, releaseB
  const firstCraft = pool.enqueue({ type: 'craft', run: () => new Promise(resolve => { releaseA = resolve }) })
  const queuedCrafts = [
    pool.enqueue({ type: 'craft', run: () => {} }),
    pool.enqueue({ type: 'craft', run: () => {} })
  ]
  const busyWithdraw = pool.enqueue({ type: 'withdraw', run: () => new Promise(resolve => { releaseB = resolve }) })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(pool.queue.length, 2)

  const withdrawPositions = []
  const craftPositions = []
  const queuedWithdraw = pool.enqueue({
    type: 'withdraw',
    onQueued: position => withdrawPositions.push(position),
    run: () => {}
  })
  const thirdCraft = pool.enqueue({
    type: 'craft',
    onQueued: position => craftPositions.push(position),
    run: () => {}
  })
  assert.deepEqual(withdrawPositions, [1])
  assert.deepEqual(craftPositions, [4])

  releaseA()
  releaseB()
  await Promise.all([firstCraft, ...queuedCrafts, busyWithdraw, queuedWithdraw, thirdCraft])
})

test('stale disconnected craft in inFlight does not zero out craftCapacity for healthy online bots', async () => {
  const pool = new BotTaskPool()
  const oldBot = Object.assign(createWorker('MuyuBot'), { botId: 'muyubot', connectionInvalidated: false })
  const healthy = ['XMCBot01', 'XMCBot02', 'NanKinz1'].map(name =>
    Object.assign(createWorker(name), { botId: name.toLowerCase() })
  )
  pool.register(oldBot)
  for (const w of healthy) pool.register(w)

  let releaseStale
  const staleCraft = pool.enqueue({
    type: 'craft',
    stickyWorker: oldBot,
    run: () => new Promise(resolve => { releaseStale = resolve })
  })
  await new Promise(resolve => setImmediate(resolve))

  oldBot.connectionInvalidated = true
  pool.unregister(oldBot)
  const replacement = Object.assign(createWorker('MuyuBot'), { botId: 'muyubot', ready: false })
  pool.register(replacement)

  assert.equal(pool.craftCapacity(), 1)
  let ranOn = ''
  await pool.enqueue({ type: 'craft', run: worker => { ranOn = worker.botId } })
  assert.ok(['xmcbot01', 'xmcbot02', 'nankinz1'].includes(ranOn))

  releaseStale()
  await staleCraft
})
