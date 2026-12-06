'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const { DEFAULT_CONFIG } = require('../../src/config')

// Recovery now mirrors withdraw interruption recovery: park the interrupted
// backpack into the warehouse first (depositAllPossible), then reconcile the
// craft journal against the combined physical totals. These tests stub the
// deposit as a plain chest-slot write and assert the reconciliation branch.

function fixture (options = {}) {
  const config = structuredClone(DEFAULT_CONFIG)
  const catalog = new ItemCatalog(config.server.version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const Item = require('prismarine-item')(catalog.mcData)
  const make = (name, count, nbt = null) => new Item(catalog.mcData.itemsByName[name].id, count, 0, nbt)
  const inputItems = options.inputItems || [{ name: 'oak_planks', count: 2 }]
  const productItems = options.productItems || [{ name: 'stick', count: 4 }]
  const toItems = values => values.map(value => make(value.name, value.count, value.nbt || null))
  const before = catalog.aggregatePrismarineItems(toItems(inputItems))
  const products = catalog.aggregatePrismarineItems(toItems(productItems))
  let inventory = options.ready ? [] : toItems(options.observedItems || options.held || productItems)
  let stored = toItems(inputItems)
  const db = new StoreDb(':memory:', config)
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const refresh = (context = {}) => db.replaceChestSlots(chest.chestId,
    stored.map((value, slot) => ({ ...catalog.fromPrismarineItem(value), slot })), context)
  refresh({ cause: 'deposit', owner: 'alice' })
  const ledger = new CraftLedger(db)
  const id = 'craft:server-evidence'
  const accountTotalsAtStart = db.getLedgerTotals()
  ledger.begin({ id, botId: 'bot-a', owner: { uuid: 'alice', username: 'Alice' }, actor: 'Alice', allocations: before,
    data: options.ready ? { held: [], pending: null, physicalTotals: before, accountTotalsAtStart, stepIndex: 0 } : undefined })
  if (!options.ready) {
    const takes = stored.map((value, slot) => ({
      slot, ownerUuid: 'alice', itemKey: catalog.fromPrismarineItem(value).itemKey, amount: value.count
    }))
    stored = []
    refresh({ cause: 'craft', takes })
  }
  const data = {
    held: products,
    pending: {
      stepId: options.stepId || '0:0',
      before,
      expectedConsumed: options.expectedConsumed || before,
      expectedProduced: options.expectedProduced || products,
      ...(options.triggers ? { triggers: options.triggers } : {}),
      ...(options.progressBefore ? { progressBefore: options.progressBefore } : {}),
      ...(options.progressAfter ? { progressAfter: options.progressAfter } : {})
    },
    physicalTotals: options.physicalTotals || before,
    accountTotalsAtStart,
    stepIndex: 0,
    ...(options.recoveryPhase ? { recoveryPhase: options.recoveryPhase } : {}),
    ...(options.progress ? { progress: options.progress } : {}),
    ...(options.plan ? { plan: options.plan } : {})
  }
  if (!options.ready) {
    ledger.checkpoint(id, 'crafting', { ...data, held: before })
    ledger.markRecovery(id, 'craft output lacked server confirmation', data)
  }
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.registry = catalog.mcData
  bot.inventory = { items: () => inventory, selectedItem: null, slots: [] }
  let deposits = 0
  let depositOptions = null
  let openAttempts = 0
  const warehouse = {
    withWarehouseLock: fn => fn(),
    goHomeIfAway: async () => {},
    openContainerAt: async () => {
      openAttempts++
      throw new Error('recovery must not scan unrelated registered chests')
    },
    closeContainerQuietly: () => {},
    // The deposit stub moves the whole backpack into the chest-slot ledger
    // exactly like depositAllPossible + refreshChestSnapshot does in production.
    depositAllPossible: async options => {
      deposits++
      depositOptions = options
      const deposited = catalog.aggregatePrismarineItems(inventory)
      stored.push(...inventory)
      inventory = []
      refresh({ cause: 'return', owner: options.ownerUuid || config.momoOwner })
      return { deposited, leftover: [], stopReason: '' }
    }
  }
  const controller = new CraftController({ bot, db, catalog, config, warehouse, ledger, executor: { isBusy: () => false, cancel: () => {} }, botId: 'bot-a', debugCraft: options.debugCraft })
  return {
    db, bot, ledger, controller, before, products, chest, warehouse,
    deposits: () => deposits,
    depositOptions: () => depositOptions,
    openAttempts: () => openAttempts,
    serverItems: () => stored,
    confirmed: () => db.db.prepare('SELECT COUNT(*) AS n FROM craft_batches').get().n,
    close: () => db.close()
  }
}

test('slot-ledger recovery keeps unconsumed inputs out of produced deltas', async () => {
  const f = fixture({ inputItems: [{ name: 'oak_planks', count: 4 }],
    observedItems: [{ name: 'oak_planks', count: 2 }, { name: 'stick', count: 4 }] })
  try {
    const operation = f.ledger.get('craft:server-evidence')
    const consumed = [{ ...f.before[0], amount: 2 }]
    f.ledger.checkpoint(operation.id, 'crafting', { ...operation.data, pending: {
      ...operation.data.pending, expectedConsumed: consumed, triggers: 1, progressBefore: { stepIndex: 0, nextTrigger: 0 }
    } })
    assert.equal((await f.controller.recover()).status, 'recovered')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 2)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
    const batch = f.db.db.prepare('SELECT produced_json AS produced FROM craft_batches').get()
    assert.deepEqual(JSON.parse(batch.produced).map(item => [item.itemKey, item.amount]), f.products.map(item => [item.itemKey, item.amount]))
  } finally { f.close() }
})

test('recovery parks the backpack first, then confirms the interrupted conversion exactly once', async () => {
  const f = fixture({})
  try {
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(f.deposits(), 1)
    assert.equal(f.depositOptions().requireServerEvidence, true)
    assert.equal(f.depositOptions().craftBatch, true)
    assert.equal(f.openAttempts(), 0, 'recovery relies on server evidence collected while depositing')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
    assert.equal(f.ledger.pending().length, 0)
    assert.equal((await f.controller.recover()).status, 'empty')
    assert.equal(f.confirmed(), 1)
  } finally { f.close() }
})

test('a retry after a completed deposit retains the original conversion intent', async () => {
  const f = fixture({})
  try {
    const deposit = f.warehouse.depositAllPossible
    let first = true
    f.warehouse.depositAllPossible = async (...args) => {
      const result = await deposit(...args)
      if (first) { first = false; throw new Error('temporary confirmation failure') }
      return result
    }
    assert.equal((await f.controller.recover()).status, 'recovered')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
  } finally { f.close() }
})

test('a finish failure cannot commit a conversion or invent duplicate recovery differences', async () => {
  const f = fixture({})
  try {
    const finish = f.ledger.finish.bind(f.ledger)
    let first = true
    f.ledger.finish = (...args) => {
      if (first) { first = false; throw new Error('temporary finish failure') }
      return finish(...args)
    }
    assert.equal((await f.controller.recover()).status, 'recovered')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery returns unchanged inputs without a conversion when nothing reached the table', async () => {
  // Server truth: the withdrawal never happened, backpack holds the inputs.
  const f = fixture({ held: [{ name: 'oak_planks', count: 2 }] })
  try {
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(f.deposits(), 1)
    assert.equal(f.confirmed(), 0)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 2)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery keeps the original reservation and resumes an unchanged interrupted batch', async () => {
  const f = fixture({ held: [{ name: 'oak_planks', count: 2 }] })
  try {
    const progressBefore = { stepIndex: 0, nextTrigger: 0 }
    const progressAfter = { stepIndex: 1, nextTrigger: 0 }
    const plan = { target: { name: 'stick', quantity: 4 }, craftSteps: [{ times: 1 }] }
    f.ledger.checkpoint('craft:server-evidence', 'crafting', {
      held: f.before,
      pending: { stepId: '0:0+1', before: f.before, expectedConsumed: f.before,
        expectedProduced: f.products, triggers: 1, progressBefore, progressAfter },
      physicalTotals: f.before,
      stepIndex: 0,
      trigger: 0,
      progress: progressBefore,
      plan
    })
    const reservationsBefore = f.ledger.listCraftReservations('craft:server-evidence')

    const result = await f.controller.recover()

    assert.equal(result.status, 'resumable')
    assert.equal(result.operationId, 'craft:server-evidence')
    assert.deepEqual(f.ledger.getCraftProgress('craft:server-evidence'), progressBefore)
    assert.deepEqual(f.ledger.listCraftReservations('craft:server-evidence'), reservationsBefore)
    assert.equal(f.confirmed(), 0)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('failed resume can settle a safely returned journal and release its reservation', async () => {
  const f = fixture({ held: [{ name: 'oak_planks', count: 2 }] })
  try {
    const progress = { stepIndex: 0, nextTrigger: 0 }
    const plan = { target: { name: 'stick', quantity: 4 }, craftSteps: [{ times: 1 }] }
    const operation = f.ledger.get('craft:server-evidence')
    f.ledger.checkpoint('craft:server-evidence', 'crafting', {
      ...operation.data,
      held: f.before,
      pending: { stepId: '0:0+1', before: f.before, expectedConsumed: f.before,
        expectedProduced: f.products, triggers: 1, progressBefore: progress, progressAfter: { stepIndex: 1, nextTrigger: 0 } },
      physicalTotals: f.before, stepIndex: 0, progress: progress, plan
    })

    assert.equal((await f.controller.recover()).status, 'resumable')
    const result = await f.controller.settleResumeFailure('craft:server-evidence', new Error('recipe no longer matches'))

    assert.equal(result.status, 'recovered')
    assert.equal(f.ledger.pending().length, 0)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 2)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.before[0].itemKey), 0)
    assert.doesNotThrow(() => f.db.assertNoPendingCraft())
  } finally { f.close() }
})

test('failed resume preserves the journal if another inventory task changes the snapshot before settlement', async () => {
  const f = fixture({ held: [] })
  try {
    const operation = f.ledger.pending()[0]
    f.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
      physicalTotals: f.before, recoveryBaseline: f.before,
      recoveryIntent: { phase: 'crafting', baseline: f.before, observed: [] } })
    f.controller.recover = async () => ({ status: 'resumable', operationId: operation.id })
    let lockCalls = 0
    f.warehouse.withWarehouseLock = async fn => {
      lockCalls++
      if (lockCalls === 1) {
        f.db.replaceChestSlots(f.chest.chestId, f.products.map((item, slot) => ({ ...item, slot })), { cause: 'deposit', owner: 'alice' })
      }
      return fn()
    }

    await assert.rejects(f.controller.settleResumeFailure(operation.id, new Error('recipe no longer matches')))

    assert.equal(lockCalls, 1, 'settlement reacquires the shared warehouse mutex')
    assert.equal(f.ledger.pending().length, 1, 'uncertain differences keep the recovery journal')
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0, 'no unrelated changes are moved to momo')
  } finally { f.close() }
})

test('cancelling failed-resume settlement keeps the recovery journal and balances unchanged', async () => {
  const f = fixture({ held: [] })
  try {
    const operation = f.ledger.pending()[0]
    f.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
      physicalTotals: f.before, recoveryBaseline: f.before,
      recoveryIntent: { phase: 'crafting', baseline: f.before, observed: [] } })
    f.controller.recover = async () => ({ status: 'resumable', operationId: operation.id })
    f.warehouse.withWarehouseLock = async fn => {
      f.controller.cancel('task fuse')
      return fn()
    }

    const balances = f.db.getOwnerBalances('alice')
    await assert.rejects(f.controller.settleResumeFailure(operation.id, new Error('recipe no longer matches')), /task fuse/)

    assert.equal(f.ledger.pending().length, 1)
    assert.deepEqual(f.db.getOwnerBalances('alice'), balances)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0)
  } finally { f.close() }
})

test('recovery atomically confirms a proven batch and resumes after it', async () => {
  const f = fixture({})
  try {
    const progressBefore = { stepIndex: 0, nextTrigger: 0 }
    const progressAfter = { stepIndex: 1, nextTrigger: 0 }
    const plan = { target: { name: 'stick', quantity: 4 }, craftSteps: [{ times: 1 }] }
    f.ledger.checkpoint('craft:server-evidence', 'crafting', {
      held: f.before,
      pending: { stepId: '0:0+1', before: f.before, expectedConsumed: f.before,
        expectedProduced: f.products, triggers: 1, progressBefore, progressAfter },
      physicalTotals: f.before,
      stepIndex: 0,
      trigger: 0,
      progress: progressBefore,
      plan
    })

    const result = await f.controller.recover()

    assert.equal(result.status, 'resumable')
    assert.equal(result.operationId, 'craft:server-evidence')
    assert.deepEqual(f.ledger.getCraftProgress('craft:server-evidence'), progressAfter)
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('recovery resumes a proven partial batch when NBT variants were consumed unevenly', async () => {
  const nbtA = { display: { Name: 'variant A' } }
  const nbtB = { display: { Name: 'variant B' } }
  const inputItems = [
    { name: 'oak_planks', count: 15, nbt: nbtA },
    { name: 'oak_planks', count: 5, nbt: nbtB }
  ]
  const productItems = [{ name: 'stick', count: 40 }]
  const observedItems = [
    { name: 'oak_planks', count: 1, nbt: nbtA },
    { name: 'oak_planks', count: 5, nbt: nbtB },
    { name: 'stick', count: 28 }
  ]
  const progressBefore = { stepIndex: 0, nextTrigger: 0 }
  const plan = {
    target: { name: 'stick', quantity: 40 },
    craftSteps: [{ times: 10, result: { name: 'stick', count: 4 }, inputs: [{ names: ['oak_planks'], count: 2 }] }]
  }
  const events = []
  const f = fixture({ inputItems, productItems, observedItems, triggers: 10, recoveryPhase: 'crafting',
    stepId: '0:0+10', progressBefore, progress: progressBefore, plan,
    debugCraft: (event, details) => events.push({ event, details }) })
  try {
    const result = await f.controller.recover()

    assert.equal(result.status, 'resumable', JSON.stringify(events))
    assert.equal(result.nextTrigger, 7)
    const batch = f.db.db.prepare('SELECT consumed_json AS consumed, produced_json AS produced FROM craft_batches').get()
    assert.deepEqual(JSON.parse(batch.consumed).map(item => [item.itemKey, item.amount]).sort(), [[f.before[0].itemKey, 14]].sort())
    assert.equal(JSON.parse(batch.produced)[0].amount, 28)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('a mismatched backpack settles through registered diff instead of locking the whole store', async () => {
  // Backpack holds sticks x1: neither the raw inputs nor the full conversion.
  // 按持久化背包证据登记 2 planks missing、1 stick extra；
  // 格子账已经记录取料和回库，异常留痕不能再次扣账或改变回库归属。
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(result.diffRegistered, true)
    assert.equal(f.deposits(), 3, 'each retry attempt parks the backpack once')
    assert.equal(f.confirmed(), 0)
    // Journal closed: no more global lock on deposits/withdraws.
    assert.equal(f.ledger.pending().length, 0)
    // The diff is registered as an inventory mismatch for admin review.
    const mismatches = f.db.db.prepare('SELECT * FROM inventory_mismatches WHERE status = ? ORDER BY kind').all('open')
    assert.equal(mismatches.length, 2)
    const missing = mismatches.find(row => row.kind === 'missing')
    const excess = mismatches.find(row => row.kind === 'extra')
    assert.equal(missing.item_key, f.before[0].itemKey)
    assert.equal(missing.amount, 2)
    assert.equal(excess.item_key, f.products[0].itemKey)
    assert.equal(excess.amount, 1)
    assert.equal(missing.owner_uuid, 'alice')
    assert.equal(missing.balance_adjusted, 2)
    assert.equal(excess.owner_uuid, 'alice')
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0)
  } finally { f.close() }
})

test('recovery fails closed with no registered containers', async () => {
  const f = fixture({})
  f.db.listChests = () => []
  try {
    await assert.rejects(f.controller.recover(), /木桶|容器/)
    assert.equal(f.deposits(), 0)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('an interrupted ready operation with a recorded baseline can close without conversion', async () => {
  const f = fixture({ ready: true })
  try {
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(f.confirmed(), 0)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 2)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery self-heals an open window before parking the backpack', async () => {
  const f = fixture({})
  try {
    // Simulate a mid-click abort: a crafting window left open. Closing it
    // returns grid items to the backpack server-side, so the recovery must
    // park and settle without human intervention.
    f.bot.closeWindow = () => { f.bot.currentWindow = null }
    f.bot.currentWindow = { id: 3, type: 'minecraft:crafting' }
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery parks a cursor holding a crafted stack into a backpack slot first', async () => {
  const f = fixture({})
  try {
    const catalog = f.controller.catalog
    const Item = require('prismarine-item')(catalog.mcData)
    // Mid-pickup abort: cursor holds the crafted sticks, backpack empty.
    // Parking merges the cursor into a backpack slot, then the deposit path
    // returns them to the warehouse and the conversion confirms.
    const cursorStack = new Item(catalog.mcData.itemsByName.stick.id, 4)
    let backpack = []
    f.bot.inventory = {
      items: () => backpack,
      selectedItem: cursorStack,
      slots: new Array(46).fill(null)
    }
    f.bot.clickWindow = async slot => {
      f.bot.inventory.slots[slot] = f.bot.inventory.selectedItem
      backpack = [f.bot.inventory.selectedItem]
      f.bot.inventory.selectedItem = null
    }
    f.bot.closeWindow = () => {}
    let returned = []
    f.warehouse.depositAllPossible = async options => {
      returned = [...backpack]
      const rows = backpack.map((value, index) => ({ ...catalog.fromPrismarineItem(value), slot: index }))
      backpack = []
      f.db.replaceChestSlots(f.chest.chestId, rows, { cause: 'return', owner: options.ownerUuid })
      return { deposited: rows, leftover: [], stopReason: '' }
    }
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(f.bot.inventory.selectedItem, null)
    assert.ok(f.bot.inventory.slots.some(Boolean))
    assert.equal(f.ledger.pending().length, 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
  } finally { f.close() }
})

test('recovery keeps the journal when the deposit leaves items behind (full warehouse)', async () => {
  const f = fixture({})
  try {
    // Warehouse cannot take anything: deposit is a no-op with leftovers.
    f.warehouse.depositAllPossible = async () => ({ deposited: [], leftover: [], stopReason: 'full' })
    await assert.rejects(f.controller.recover(), /空间不足/)
    assert.equal(f.confirmed(), 0)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})


test('craft fallback preserves returned slot ownership before releasing the recovery journal', async () => {
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    f.db.upsertChest({ chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' })
    const result = await f.controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(result.diffRegistered, true)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0)
    assert.equal(f.ledger.pending().length, 0)
    assert.equal(f.openAttempts(), 0, 'fallback reconciliation must not rescan unrelated registered chests')
    assert.doesNotThrow(() => f.db.assertNoPendingCraft())
  } finally { f.close() }
})

test('recovery does not settle an arbitrary retry failure without a verified mismatch', async () => {
  const f = fixture({ held: [] })
  try {
    const operation = f.ledger.pending()[0]
    f.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
      recoveryIntent: { phase: 'crafting', baseline: f.before, observed: [] } })
    f.db.replaceChestSlots(f.chest.chestId, f.products.map((item, slot) => ({ ...item, slot })), { cause: 'deposit', owner: 'alice' })
    f.controller.recoverLocked = async () => { throw new Error('temporary recovery read failure') }

    const balances = f.db.getOwnerBalances('alice')
    await assert.rejects(f.controller.recover(), /temporary recovery read failure/)

    assert.deepEqual(f.db.getOwnerBalances('alice'), balances)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('recovery fallback does not book another bot inventory change to momo', async () => {
  const f = fixture({ held: [] })
  try {
    const operation = f.ledger.pending()[0]
    f.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
      recoveryIntent: { phase: 'crafting', baseline: f.before, observed: [] } })
    const Item = require('prismarine-item')(f.controller.catalog.mcData)
    const extra = f.controller.catalog.aggregatePrismarineItems([
      new Item(f.controller.catalog.mcData.itemsByName.stick.id, 4)
    ])
    f.db.upsertChest({ chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' })
    f.db.runWithBotContext({ botId: 'bot-b' }, () => f.db.replaceChestSlots('1,64,0',
      extra.map((item, slot) => ({ ...item, slot })), { cause: 'deposit', owner: 'bob' }))
    f.controller.recoverLocked = async () => {
      throw Object.assign(new Error('verified physical mismatch'), { recoveryMismatch: true })
    }

    const result = await f.controller.recover()

    assert.equal(result.status, 'recovered')
    assert.equal(f.db.getBalance('bob', extra[0].itemKey), extra[0].amount)
    assert.equal(f.db.getBalance(f.db.momoOwner, extra[0].itemKey), 0)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery fallback does not count a confirmed craft batch twice', async () => {
  const f = fixture({ held: [] })
  try {
    const operation = f.ledger.pending()[0]
    f.ledger.checkpoint(operation.id, 'crafting', operation.data)
    f.ledger.confirm(operation.id, '0:0', f.before, f.products, {
      ...operation.data, before: f.before, after: f.products, held: [], pending: null,
      physicalTotals: f.products, recovery: true
    })
    f.db.replaceChestSlots(f.chest.chestId, f.products.map((item, slot) => ({ ...item, slot })), { cause: 'deposit', owner: 'alice' })
    const confirmed = f.ledger.get(operation.id)
    f.ledger.checkpoint(operation.id, 'ready', { ...confirmed.data, held: [], pending: null,
      physicalTotals: f.products, recoveryBaseline: f.products })
    f.controller.recoverLocked = async () => {
      throw Object.assign(new Error('verified physical mismatch'), { recoveryMismatch: true })
    }

    const result = await f.controller.recover()

    assert.equal(result.status, 'recovered')
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), f.products[0].amount)
    assert.equal(f.db.getBalance(f.db.momoOwner, f.products[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
  } finally { f.close() }
})

test('craft fallback keeps the journal when persisted backpack evidence is incomplete', async () => {
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    const operation = f.ledger.pending()[0]
    const pending = { ...operation.data.pending }
    delete pending.before
    f.ledger.checkpoint(operation.id, operation.phase, { ...operation.data, pending })

    await assert.rejects(f.controller.recover(), /背包证据/)

    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
  } finally { f.close() }
})

test('task fuse cancellation keeps a failed-resume journal pending', async () => {
  const f = fixture({ ready: true })
  try {
    const operation = f.ledger.pending()[0]
    f.controller.recover = async () => ({ status: 'resumable', operationId: operation.id })
    const cancelled = new Error('admin task fuse')
    cancelled.cancelled = true

    await assert.rejects(f.controller.settleResumeFailure(operation.id, cancelled), /admin task fuse/)

    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 2)
  } finally { f.close() }
})

test('fallback sync and finish roll back together and a retry does not duplicate differences', async () => {
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    const finish = f.ledger.finish.bind(f.ledger)
    let first = true
    f.ledger.finish = (...args) => {
      if (first) { first = false; throw new Error('finish unavailable') }
      return finish(...args)
    }
    await assert.rejects(f.controller.recover(), /finish unavailable/)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal((await f.controller.recover()).status, 'recovered')
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 2)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
    assert.equal((await f.controller.recover()).status, 'empty')
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 2)
  } finally { f.close() }
})

test('missing original evidence cannot be mistaken for a completed reconciliation', async () => {
  const f = fixture({ ready: true })
  try {
    f.ledger.checkpoint('craft:server-evidence', 'ready', { held: [], pending: null, stepIndex: 0 })
    await assert.rejects(f.controller.recover(), /缺少实物基线/)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
  } finally { f.close() }
})


test('recovery does not reopen an unrelated registered chest', async () => {
  const f = fixture({})
  try {
    const second = { chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' }
    f.db.upsertChest(second)
    assert.equal((await f.controller.recover()).status, 'recovered')
    assert.equal(f.confirmed(), 1)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 4)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.openAttempts(), 0)
  } finally { f.close() }
})

test('the warehouse mutex remains owned throughout retries and fallback settlement', async () => {
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    const { AsyncMutex } = require('../../src/taskPool')
    const mutex = new AsyncMutex()
    f.warehouse.withWarehouseLock = fn => mutex.run(fn)
    let signal
    const firstDeposit = new Promise(resolve => { signal = resolve })
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async (...args) => { const result = await deposit(...args); signal(); return result }
    const recovery = f.controller.recover()
    await firstDeposit
    let entered = false
    const next = f.warehouse.withWarehouseLock(() => {
      entered = true
      assert.equal(f.ledger.pending().length, 0, 'next inventory task sees the settled journal')
    })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(entered, false)
    assert.equal((await recovery).status, 'recovered')
    await next
    assert.equal(entered, true)
  } finally { f.close() }
})

test('cancellation between recovery attempts never reaches the fallback balance sync', async () => {
  const f = fixture({ held: [{ name: 'stick', count: 1 }] })
  try {
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async (...args) => {
      const result = await deposit(...args)
      setImmediate(() => f.controller.cancel('disconnected during retry'))
      return result
    }
    await assert.rejects(f.controller.recover(), /disconnected during retry/)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
    assert.equal(f.db.getBalance('alice', f.products[0].itemKey), 1)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.controller.isBusy(), false)
  } finally { f.close() }
})


test('cancelling while closing a recovery window prevents a later cursor click', async () => {
  const f = fixture({})
  try {
    const Item = require('prismarine-item')(f.controller.catalog.mcData)
    f.bot.currentWindow = { id: 3 }
    f.bot.inventory.selectedItem = new Item(f.controller.catalog.mcData.itemsByName.stick.id, 1)
    f.bot.inventory.slots = new Array(46).fill(null)
    let clicks = 0
    f.bot.clickWindow = async () => { clicks++; f.bot.inventory.selectedItem = null }
    f.bot.closeWindow = () => {
      f.bot.currentWindow = null
      f.controller.cancel('cancelled during window close')
    }
    await assert.rejects(f.controller.recover(), /cancelled during window close/)
    assert.equal(clicks, 0)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.getBalance('alice', f.before[0].itemKey), 0)
  } finally { f.close() }
})

test('recovery cancellation reaches the return deposit before another item moves', async () => {
  const f = fixture({})
  try {
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async options => {
      f.controller.cancel('disconnected during recovery return')
      options.check?.()
      return deposit(options)
    }
    await assert.rejects(f.controller.recover(), /disconnected during recovery return/)
    assert.equal(f.deposits(), 0)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.controller.inventory()[0].amount, 4)
  } finally { f.close() }
})
