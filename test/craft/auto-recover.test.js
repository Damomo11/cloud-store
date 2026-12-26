'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const { CraftController } = require('../../src/craft/controller')
const { planToCraftCommand } = require('../../src/craft')
const { DEFAULT_CONFIG } = require('../../src/config')
const { attachRecoverySnapshots } = require('./recovery-snapshot-fixture')

// Online errors recover their physical evidence immediately and keep a proven
// original cursor for continuation. Lifecycle cancellation belongs to the
// service hooks; failed recovery is retried by the live service watchdog.

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(config.server.version)
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const db = new StoreDb(':memory:', config)
  let inventory = []
  let deposits = 0
  const stored = new Map()
  const owners = {}
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  function refresh () {
    db.replaceChestSlots(chest.chestId, [...stored.values()].filter(item => item.count > 0)
      .map((item, slot) => ({ ...catalog.fromPrismarineItem(item), slot })), { owner: 'alice', ownerByKey: owners })
  }
  const bot = new (require('node:events').EventEmitter)()
  bot._client = new (require('node:events').EventEmitter)()
  bot.inventory = { items: () => inventory, selectedItem: null, slots: [] }
  bot.username = 'CraftBot'
  const warehouse = {
    withWarehouseLock: fn => fn(),
    goHomeIfAway: async () => {},
    withdrawAllocationsLocked: async allocations => {
      const withdrawn = []
      for (const a of allocations) {
        const count = Math.min(a.amount, stored.get(a.itemKey)?.count || 0)
        if (count) {
          const source = stored.get(a.itemKey)
          source.count -= count
          inventory.push(make(source.name, count))
          withdrawn.push({ ...db.getItemByKey(a.itemKey), amount: count })
        }
      }
      refresh()
      return { withdrawn, missing: allocations.filter(a => !withdrawn.some(w => w.itemKey === a.itemKey && w.amount === a.amount)) }
    },
    depositAllPossible: async () => {
      deposits++
      const deposited = catalog.aggregatePrismarineItems(inventory)
      for (const item of inventory) {
        const key = catalog.fromPrismarineItem(item).itemKey
        if (!stored.has(key)) stored.set(key, make(item.name, 0))
        stored.get(key).count += item.count
      }
      inventory = []
      refresh()
      return { deposited, stopReason: '' }
    },
    refreshChestSnapshot: () => refresh(),
    closeContainerQuietly: () => {}
  }
  attachRecoverySnapshots(warehouse, bot, catalog, () => [...stored.values()])
  function seed (owner, name, count) {
    const item = make(name, count)
    const row = catalog.fromPrismarineItem(item)
    owners[row.itemKey] = owner
    if (!stored.has(row.itemKey)) stored.set(row.itemKey, make(name, 0))
    stored.get(row.itemKey).count += count
    refresh()
    return row
  }
  const executor = {
    execute: async () => { throw new Error('missing ingredient') },
    preview: (step, triggers = 1) => ({
      expectedConsumed: catalog.aggregatePrismarineItems(inventory),
      expectedProduced: [{ ...catalog.fromPrismarineItem(make(step.result.name, step.result.count * triggers)) }]
    }),
    cancel: () => {},
    isBusy: () => false
  }
  const controller = new CraftController({ bot, db, catalog, config, warehouse, executor, botId: 'bot-a' })
  const request = () => ({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: 4 })
  return {
    db, bot, warehouse, executor, controller, seed, stored, make, request,
    setInventory: items => { inventory = items },
    deposits: () => deposits,
    close: () => db.close()
  }
}

function targetChestReconciledError (f, recordedItem) {
  const extra = f.controller.catalog.fromPrismarineItem(f.make('dirt', 2))
  return Object.assign(new Error('target barrel record refreshed'), {
    uncertainTransfer: true,
    targetChestReconciled: true,
    recoveryChestDiff: {
      chestId: '0,64,0',
      chest: { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' },
      missing: [recordedItem],
      extra: [extra],
      addedToMomo: [extra],
      removedFromMomo: [],
      unresolved: []
    }
  })
}

function interruptedBoxExtraction (f, boxReturned, amount = 32) {
  const catalog = f.controller.catalog
  const Item = require('prismarine-item')(catalog.mcData)
  f.warehouse.verifyShulkerExtraction = Warehouse.prototype.verifyShulkerExtraction.bind({ catalog })
  const box = count => {
    const value = f.make('blue_shulker_box', 1)
    value.components = [{ type: 'container', data: { contents: [Item.toNotch(f.make('ink_sac', count))] } }]
    return value
  }
  f.db.setCatalog(catalog)
  const source = box(64)
  const changed = box(32)
  const oldBox = catalog.fromPrismarineItem(source)
  const newBox = catalog.fromPrismarineItem(changed)
  const extracted = catalog.fromPrismarineItem(f.make('ink_sac', 32))
  f.stored.set(oldBox.itemKey, source)
  f.warehouse.refreshChestSnapshot()
  const owner = { uuid: 'alice', username: 'Alice' }
  const planned = planToCraftCommand({ item: 'black_dye', quantity: 32,
    available: f.controller.availableStock(owner.uuid), config: f.controller.config, forceCraft: true })
  assert.equal(planned.ok, true)
  const allocations = f.controller.allocate(planned.command.inventoryUses, f.controller.availableItems(owner.uuid))
  const id = 'craft:interrupted-box'
  let operation = f.controller.ledger.begin({ id, botId: 'bot-a', owner, allocations,
    target: { name: 'black_dye', quantity: 32 }, data: { held: [], pending: null, stepIndex: 0,
      progress: { stepIndex: 0, nextTrigger: 0 }, physicalTotals: f.controller.physicalTotals(),
      plan: planned.command, inputs: allocations, boxReservations: f.controller.ledger.boxReservations(allocations) } })
  f.db.beginShulkerRepackRecovery('bot-a', { ownerUuid: owner.uuid, oldBoxItemKey: oldBox.itemKey,
    sourceChestId: '0,64,0', targetItem: extracted, beforeAmount: 64, requestedAmount: 32,
    reservationContext: { reservationId: id, sourceBox: true } })
  f.stored.delete(oldBox.itemKey)
  if (boxReturned) f.stored.set(newBox.itemKey, changed)
  else {
    const empty = box(32)
    empty.count = 0
    f.stored.set(newBox.itemKey, empty)
  }
  f.setInventory([...(boxReturned ? [] : [changed]), f.make('ink_sac', amount)])
  f.warehouse.refreshChestSnapshot()
  f.db.markShulkerRepackPhysicalChange('bot-a', newBox, [extracted])
  operation = f.controller.ledger.markRecovery(id, 'box return interrupted', {
    ...operation.data, held: f.controller.inventory(), recoveryPhase: 'withdrawing'
  })
  return { id, oldBox, newBox, extracted, operation }
}

for (const boxReturned of [false, true]) {
  test(`craft recovery confirms the interrupted extraction before returning inputs (box returned=${boxReturned})`, async () => {
    const f = fixture()
    try {
      const { id, oldBox, newBox, extracted } = interruptedBoxExtraction(f, boxReturned)
      const result = await f.controller.recoverLocked(() => {})
      assert.equal(result.status, 'resumable')
      assert.equal(f.db.getShulkerRepackRecovery('bot-a'), null)
      assert.equal(f.db.getBalance('alice', oldBox.itemKey), 0)
      assert.equal(f.db.getBalance('alice', newBox.itemKey), 1)
      assert.equal(f.db.getBalance('alice', extracted.itemKey), 32)
      assert.deepEqual(f.bot.inventory.items(), [])
      assert.deepEqual(f.controller.ledger.get(id).data.progress, { stepIndex: 0, nextTrigger: 0 })
      assert.equal(f.controller.ledger.listCraftReservations(id).find(row => row.itemKey === extracted.itemKey).amount, 32)
    } finally { f.close() }
  })
}

test('an unproven extraction keeps both recovery journals and cannot settle as an ordinary craft difference', async () => {
  const f = fixture()
  try {
    const { id } = interruptedBoxExtraction(f, true, 31)
    await assert.rejects(f.controller.recoverLocked(() => {}), /拆盒恢复/)
    assert.equal(f.db.getShulkerRepackRecovery('bot-a').state, 'physical_changed')
    assert.equal(f.controller.ledger.pending('bot-a')[0].id, id)
    assert.equal(f.controller.canSettleRecoveryFailure({ recoveryMismatch: true }), false)
    assert.equal(f.deposits(), 0)
  } finally { f.close() }
})

test('a previous owned return is reconciled before capturing a new craft baseline', async () => {
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    f.stored.get(plank.itemKey).count = 3
    f.db.markSlotLedgerPending('0,64,0', { cause: 'return', owner: 'alice' }, 'bot-a')
    let priorReturnConfirmed = false
    f.warehouse.reconcilePendingSlotLedger = async () => {
      if (!f.db.listSlotLedgerPending().length) return
      assert.equal(f.db.hasPendingCraft('bot-a'), false, 'the previous transfer must not enter the new order baseline')
      f.warehouse.refreshChestSnapshot()
      f.db.clearSlotLedgerPending('0,64,0', 'bot-a')
      priorReturnConfirmed = true
    }
    const result = await f.controller.run(f.request())
    assert.equal(priorReturnConfirmed, true)
    assert.equal(result.status, 'resumable')
    assert.equal(f.db.getBalance('alice', plank.itemKey), 3)
  } finally { f.close() }
})

test('automatic recovery returns held materials without reacquiring its own warehouse lock', async () => {
  const f = fixture()
  try {
    const { AsyncMutex } = require('../../src/taskPool')
    const mutex = new AsyncMutex()
    let held = false
    let nestedRequests = 0
    f.warehouse.withWarehouseLock = (fn, options) => mutex.run(async () => {
      held = true
      try { return await fn() } finally { held = false }
    }, options)
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async options => {
      if (held && options.barrelLease && !options.warehouseLockHeld) {
        nestedRequests++
        throw new Error('recovery would deadlock while reacquiring its own warehouse lock')
      }
      assert.equal(options.barrelLease, true, 'recovery must retain barrel slot leases')
      return deposit(options)
    }
    const plank = f.seed('alice', 'oak_planks', 2)
    const recovered = await f.controller.run(f.request())
    assert.equal(recovered.status, 'resumable')
    assert.equal(nestedRequests, 0)
    assert.equal(f.controller.ledger.pending('bot-a').length, 1)
    assert.equal(f.db.getBalance('alice', plank.itemKey), 2)
    assert.equal(f.bot.inventory.items().length, 0)
    assert.equal(held, false)
    await mutex.run(() => {})
  } finally { f.close() }
})

function seedResumableCraft (f, id) {
  const plank = f.seed('alice', 'oak_planks', 2)
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  const planned = planToCraftCommand({
    item: 'stick', quantity: 4, available: f.controller.availableStock(owner.uuid), config: f.config, forceCraft: true
  })
  const allocations = f.controller.allocate(planned.command.inventoryUses, f.controller.availableItems(owner.uuid))
  f.controller.ledger.begin({
    id,
    botId: 'bot-a',
    owner,
    actor: 'Alice',
    target: planned.command.target,
    allocations,
    data: {
      held: [],
      pending: null,
      physicalTotals: f.controller.physicalTotals(),
      progress: { stepIndex: 0, nextTrigger: 0 },
      plan: planned.command
    }
  })
  return { plank, id }
}

test('target barrel reconciliation finishes a failed craft without recovery or a locked reservation', async () => {
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    const error = targetChestReconciledError(f, plank)
    const events = []
    let operationId
    let recoveryCalls = 0
    f.controller.debugCraft = (event, details) => {
      events.push({ event, ...details })
      if (event === 'controller.operation_started') operationId = details.operationId
    }
    f.controller.recover = async () => {
      recoveryCalls++
      throw new Error('recovery must not start')
    }
    f.warehouse.withdrawAllocationsLocked = async () => { throw error }

    await assert.rejects(f.controller.run(f.request()), cause => cause === error)

    assert.equal(recoveryCalls, 0)
    assert.equal(f.deposits(), 0)
    assert.equal(f.controller.ledger.pending('bot-a').length, 0)
    assert.equal(f.controller.ledger.get(operationId).state, 'failed')
    assert.equal(f.controller.ledger.listCraftReservations(operationId).length, 0)
    assert.doesNotThrow(() => f.db.assertNoPendingCraft('', 'bot-a'))
    const phaseFailure = events.find(event => event.event === 'controller.phase_failure')
    assert.equal(phaseFailure.targetChestReconciled, true)
    assert.deepEqual(phaseFailure.recoveryChestDiff.chest, error.recoveryChestDiff.chest)
    const terminal = events.find(event => event.event === 'controller.target_chest_reconciled_terminal')
    assert.equal(terminal.operationId, operationId)
    assert.equal(terminal.reservationReleased, true)
    assert.deepEqual(terminal.unresolved, [])
  } finally { f.close() }
})

test('target barrel reconciliation ends a resumed craft without creating another recovery journal', async () => {
  const f = fixture()
  try {
    const id = 'craft:target-chest-terminal'
    const { plank } = seedResumableCraft(f, id)
    const events = []
    f.controller.debugCraft = (event, details) => events.push({ event, ...details })
    f.warehouse.withdrawAllocationsLocked = async () => { throw targetChestReconciledError(f, plank) }

    await assert.rejects(f.controller.resume(id), /target barrel record refreshed/)

    assert.equal(f.controller.ledger.pending('bot-a').length, 0)
    assert.equal(f.controller.ledger.get(id).state, 'failed')
    assert.equal(f.controller.ledger.listCraftReservations(id).length, 0)
    assert.ok(events.some(event => event.event === 'controller.target_chest_reconciled_terminal' &&
      event.operationId === id && event.reservationReleased === true))
  } finally { f.close() }
})

test('resumed target barrel reconciliation survives a cancellation race', async () => {
  const f = fixture()
  try {
    const id = 'craft:target-chest-cancel-race'
    const { plank } = seedResumableCraft(f, id)
    const events = []
    f.controller.debugCraft = (event, details) => events.push({ event, ...details })
    f.warehouse.withdrawAllocationsLocked = async () => {
      f.controller.cancel('resume cancellation race')
      throw targetChestReconciledError(f, plank)
    }

    await assert.rejects(f.controller.resume(id), error => {
      assert.equal(error.message, 'resume cancellation race')
      assert.equal(error.cancelled, true)
      return true
    })

    assert.equal(f.controller.ledger.pending('bot-a').length, 0)
    assert.equal(f.controller.ledger.get(id).state, 'failed')
    assert.equal(f.controller.ledger.listCraftReservations(id).length, 0)
    assert.ok(events.some(event => event.event === 'controller.target_chest_reconciled_terminal' &&
      event.operationId === id && event.reservationReleased === true))
  } finally { f.close() }
})

test('ordinary partial failure keeps its original cursor after recovery retries a failed return', async () => {
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 4)
    const catalog = f.controller.catalog
    const before = catalog.aggregatePrismarineItems([f.make('oak_planks', 4)])
    const consumed = catalog.aggregatePrismarineItems([f.make('oak_planks', 2)])
    const produced = catalog.aggregatePrismarineItems([f.make('stick', 4)])
    const after = catalog.aggregatePrismarineItems([f.make('oak_planks', 2), f.make('stick', 4)])
    let operationId
    f.executor.execute = async args => {
      operationId = args.operationId
      f.setInventory([f.make('oak_planks', 2), f.make('stick', 4)])
      throw Object.assign(new Error('partial craft failure'), {
        recoveryRequired: true, partial: true, before, after, consumed, produced
      })
    }
    const deposit = f.warehouse.depositAllPossible
    let firstDeposit = true
    f.warehouse.depositAllPossible = async (...args) => {
      if (firstDeposit) {
        firstDeposit = false
        throw new Error('first return failed')
      }
      return deposit(...args)
    }

    const recovered = await f.controller.run({ ...f.request(), quantity: 8 })
    assert.equal(recovered.status, 'resumable')

    assert.equal(f.controller.ledger.pending('bot-a').length, 1, 'keep the reconciled partial batch available for continuation')
    const failed = f.controller.ledger.get(operationId)
    assert.equal(f.db.getBalance('alice', plank.itemKey), 2)
    assert.equal(f.db.getBalance('alice', catalog.fromPrismarineItem(f.make('stick', 1)).itemKey), 4)
    assert.deepEqual(failed.data.progress, { stepIndex: 0, nextTrigger: 1 })
  } finally { f.close() }
})

test('a natural craft failure left in recovery_required is auto-recovered immediately while the bot is alive', async () => {
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    // Return inputs and prove the original cursor so the service can continue
    // the same order instead of ending it and asking for another command.
    const recovered = await f.controller.run(f.request())
    assert.equal(recovered.status, 'resumable')
    assert.equal(f.controller.ledger.get(recovered.operationId).phase, 'ready')
    assert.equal(f.controller.ledger.pending('bot-a').length, 1, 'retain the order for automatic continuation')
    assert.equal(f.deposits(), 1, 'recovery must park the backpack into the warehouse')
    assert.equal(f.db.getBalance('alice', plank.itemKey), 2, 'unconsumed inputs stay owned by alice')
    assert.equal(f.stored.get(plank.itemKey).count, 2, 'inputs are physically back in the barrel')
  } finally { f.close() }
})

test('an aborted craft (death/invalidate cancel) keeps its journal for the service hooks instead of racing a recovery', async () => {
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.executor.execute = async ({ signal }) => {
      await new Promise(resolve => setTimeout(resolve, 30))
      if (signal.aborted) throw signal.reason
      throw new Error('missing ingredient')
    }
    const outcome = f.controller.run(f.request()).then(
      () => { throw new Error('expected the craft to reject') },
      error => error)
    setTimeout(() => f.controller.cancel('机器人死亡后等待合成恢复。'), 5)
    const error = await outcome
    assert.equal(error.message, '机器人死亡后等待合成恢复。')
    // 主动取消：不抢跑恢复，恢复记录原样留给死亡/重连钩子处理。
    assert.equal(f.controller.ledger.pending('bot-a').length, 1, 'journal stays for the death/spawn hooks')
    assert.equal(f.deposits(), 0, 'no auto recovery deposit may run on a cancelled task')
  } finally { f.close() }
})

test('a failed auto-recovery keeps the journal and surfaces both errors', async () => {
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    // With no available container, preserve the journal for the next automatic
    // attempt and surface both errors without discarding ownership.
    f.db.listChests = () => []
    await assert.rejects(f.controller.run(f.request()), /missing ingredient；自动恢复未完成/)
    assert.equal(f.controller.ledger.pending('bot-a').length, 1, 'journal stays pending for manual audit')
    assert.ok(f.controller.ledger.listCraftReservations(f.controller.ledger.pending('bot-a')[0].id).length,
      'reservations must be retained for the audit')
  } finally { f.close() }
})

test('an unrecoverable reconciliation mismatch settles as a registered diff and unlocks the store', async () => {
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    const stick = f.seed('alice', 'stick', 4)
    // 中断现场：背包里多出与计划不符的实物（既非原料也非产物），对账 3 次
    // 重试都不可能通过。旧行为（2026-11-05 生产）：抛错 + 保留记录，全库被
    // assertNoPendingCraft 锁死直到人工。新行为：差异登记（missing/excess）
    // + 失败销账，run() 完成闭环不锁库，原错误照常上抛。
    const catalog = f.controller.catalog
    f.executor.execute = async () => {
      const before = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      f.bot.inventory.items().push(f.make('cobblestone', 1))
      const after = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      throw Object.assign(new Error('missing ingredient'), {
        recoveryRequired: true, before, after, partial: true, consumed: [], produced: []
      })
    }
    await assert.rejects(f.controller.run(f.request()), /missing ingredient/)
    // 闭环：没有 pending 记录，全库解锁。
    assert.equal(f.controller.ledger.pending('bot-a').length, 0, 'mismatch must settle, not lock the store')
    // 差异登记进库存异常（cobblestone 多 1），管理员可在 Web 复核。
    const mismatches = f.db.db.prepare('SELECT * FROM inventory_mismatches WHERE status = ?').all('open')
    assert.ok(mismatches.some(row => row.kind === 'extra' && row.amount === 1), 'extra cobblestone registered')
    const extra = catalog.fromPrismarineItem(f.make('cobblestone', 1))
    assert.equal(f.db.getBalance('alice', extra.itemKey), 1)
    assert.equal(f.db.getBalance(f.db.momoOwner, extra.itemKey), 0)
    // 未动 alice 的既有账面：原料归属保留。
    assert.equal(f.db.getBalance('alice', plank.itemKey), 2)
    assert.equal(f.db.getBalance('alice', stick.itemKey), 4)
  } finally { f.close() }
})

test('run() self-heals a leftover pending journal before starting the new craft', async () => {
  const f = fixture()
  try {
    const { AsyncMutex } = require('../../src/taskPool')
    const mutex = new AsyncMutex()
    let locked = false
    f.warehouse.withWarehouseLock = async fn => {
      assert.equal(locked, false, 'old recovery must finish before the new craft lock')
      locked = true
      try { return await mutex.run(fn) } finally { locked = false }
    }

    const plank = f.seed('alice', 'oak_planks', 2)
    // 上一次失败留下的恢复记录（模拟进程重启后新请求进来）。
    const ledger = f.controller.ledger
    const id = 'craft:leftover'
    ledger.begin({
      id, botId: 'bot-a', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, actor: 'Alice',
      target: { name: 'stick', quantity: 4 }, allocations: [plank],
      data: { held: [], pending: null, physicalTotals: f.controller.physicalTotals(), stepIndex: 0 }
    })
    ledger.markRecovery(id, 'old failure', { held: [], pending: null, physicalTotals: f.controller.physicalTotals(), stepIndex: 0 })
    // 正常 executor：合成成功。
    const catalog = f.controller.catalog
    f.executor.execute = async ({ step, triggers = 1 }) => {
      const before = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      f.bot.inventory.items().splice(0, f.bot.inventory.items().length, f.make(step.result.name, step.result.count * triggers))
      const after = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      return { before, after, consumed: before, produced: after }
    }
    const result = await f.controller.run(f.request())
    // 新合成正常完成，旧记录被开工前自愈清掉。
    assert.equal(result.status, 'complete')
    assert.equal(ledger.pending('bot-a').length, 0)
    // 旧记录销账后其预留释放：新合成合法消耗这 2 个 planks 换成 stick。
    const stickKey = f.controller.catalog.fromPrismarineItem(f.make('stick', 1)).itemKey
    assert.equal(f.db.getBalance('alice', plank.itemKey), 0, 'released reservation lets the new craft consume the planks')
    assert.equal(f.db.getBalance('alice', stickKey), 4, 'the new craft produced the sticks')
  } finally { f.close() }
})

test('a pending journal on another bot does not block a healthy bot', async () => {
  const f = fixture()
  try {
    const planks = f.seed('alice', 'oak_planks', 2)
    const otherItems = f.seed('bob', 'cobblestone', 1)
    const ledger = f.controller.ledger
    const otherId = 'craft:other-bot'
    const otherData = {
      held: [],
      pending: null,
      physicalTotals: f.controller.physicalTotals(),
      stepIndex: 0
    }
    ledger.begin({
      id: otherId,
      botId: 'bot-b',
      owner: { uuid: 'bob', username: 'Bob', scope: 'personal' },
      allocations: [otherItems],
      data: otherData
    })
    ledger.markRecovery(otherId, 'other bot offline', otherData)

    const catalog = f.controller.catalog
    f.executor.execute = async ({ step, triggers = 1 }) => {
      const before = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      f.bot.inventory.items().splice(0, f.bot.inventory.items().length, f.make(step.result.name, step.result.count * triggers))
      const after = catalog.aggregatePrismarineItems(f.bot.inventory.items())
      return { before, after, consumed: before, produced: after }
    }

    const result = await f.controller.run(f.request())

    assert.equal(result.status, 'complete')
    assert.equal(ledger.pending('bot-a').length, 0)
    assert.equal(ledger.pending('bot-b').length, 1)
    assert.equal(f.db.getBalance('alice', planks.itemKey), 0)
    assert.equal(f.db.getBalance('alice', catalog.fromPrismarineItem(f.make('stick', 1)).itemKey), 4)
    assert.equal(f.db.getBalance('bob', otherItems.itemKey), 1)
  } finally { f.close() }
})
