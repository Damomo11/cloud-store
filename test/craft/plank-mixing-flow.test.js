'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const { CraftController } = require('../../src/craft/controller')
const { planToCraftCommand } = require('../../src/craft')
const { AsyncMutex } = require('../../src/taskPool')
const { DEFAULT_CONFIG } = require('../../src/config')

const alice = { uuid: 'alice', username: 'Alice', scope: 'personal' }

// 真实 SQLite + 控制器 + 合成批次的拆盒入口和入库记账封装；只模拟容器、移动和物品搬运。
// 余额由格子账给出：预置、取料和回存都带着主人写进同一个桶，夹具不手工加减余额。
function fixture (t) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(config.server.version)
  const make = (name, count = 1) => new Item(catalog.mcData.itemsByName[name].id, count)
  const rowOf = value => catalog.fromPrismarineItem(value)
  const db = new StoreDb(':memory:', config)
  db.setCatalog(catalog)
  t.after(() => db.close())
  let inventory = []
  const stored = new Map()
  const slotOf = new Map()
  const boxes = new Map()
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const refresh = (context = {}) => db.replaceChestSlots(chest.chestId,
    [...stored.values()].filter(item => item.count > 0)
      .map(item => ({ ...rowOf(item), slot: slotOf.get(rowOf(item).itemKey) })), context)
  const addToStored = (item, count) => {
    const key = rowOf(item).itemKey
    if (!stored.has(key)) {
      stored.set(key, make(item.name, 0))
      if (item.components) stored.get(key).components = structuredClone(item.components)
      slotOf.set(key, slotOf.size)
    }
    stored.get(key).count += count
  }
  const boxItem = contents => {
    const value = make('blue_shulker_box', 1)
    value.components = [{ type: 'container', data: { contents: Object.entries(contents).flatMap(([name, amount]) => {
      const slots = []
      while (amount > 0) { const n = Math.min(64, amount); slots.push(Item.toNotch(make(name, n))); amount -= n }
      return slots
    }) } }]
    return value
  }
  const bot = new (require('node:events').EventEmitter)()
  bot._client = new (require('node:events').EventEmitter)()
  bot.inventory = { items: () => inventory, selectedItem: null, slots: new Array(46).fill(null) }
  bot.username = 'CraftBot'
  bot.currentWindow = null
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  bot.closeWindow = () => { bot.currentWindow = null }

  const executed = []
  const prepared = []
  const executor = {
    execute: async ({ step, triggers = 1 }) => {
      executed.push(step)
      const before = catalog.aggregatePrismarineItems(inventory)
      inventory = [make(step.result.name, step.result.count * triggers)]
      const after = catalog.aggregatePrismarineItems(inventory)
      return { before, after, consumed: before, produced: after }
    },
    preview: (step, triggers = 1) => ({
      expectedConsumed: catalog.aggregatePrismarineItems(inventory),
      expectedProduced: [{ ...rowOf(make(step.result.name, step.result.count * triggers)) }]
    }),
    prepareInputs: async () => { prepared.push(1) },
    cancel: () => {},
    isBusy: () => false
  }

  function storeAll (context) {
    const deposited = catalog.aggregatePrismarineItems(inventory)
    for (const item of inventory) addToStored(item, item.count)
    inventory = []
    bot.inventory.slots.forEach((value, slot) => { if (slot >= 9) bot.inventory.slots[slot] = null })
    refresh(context)
    return { deposited, leftover: [] }
  }

  const withdrawn = []
  const extracted = []
  let warehouse
  warehouse = Object.assign(new Warehouse(bot, db, catalog, config, new AsyncMutex()), {
    botId: 'bot-a',
    withWarehouseLock: Warehouse.prototype.withWarehouseLock,
    goHomeIfAway: async () => {},
    // 散装只模拟搬运并记入格子账；盒装原料交给真实的合成批次拆料入口。
    withdrawAllocationsLocked: async (allocations, options) => {
      const boxed = allocations.filter(allocation => allocation.withdrawMode === 'shulker_extract')
      const loose = allocations.filter(allocation => allocation.withdrawMode !== 'shulker_extract')
      const result = boxed.length
        ? await Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, boxed, options)
        : { withdrawn: [], missing: [] }
      const takes = []
      for (const allocation of loose) {
        const source = stored.get(allocation.itemKey)
        const count = Math.min(allocation.amount, source?.count || 0)
        if (!count) {
          result.missing.push({ ...allocation })
          continue
        }
        source.count -= count
        takes.push({ slot: slotOf.get(allocation.itemKey), ownerUuid: allocation.ownerUuid, itemKey: allocation.itemKey, amount: count })
        inventory.push(make(source.name, count))
        result.withdrawn.push({ ...db.getItemByKey(allocation.itemKey), amount: count })
        withdrawn.push({ ...db.getItemByKey(allocation.itemKey), amount: count })
      }
      if (takes.length) refresh({ cause: 'craft', takes })
      return result
    },
    // 只模拟搬运：从当前预留的源盒取出原料，余盒和取出的散料按原预留转入本订单。
    withdrawFromShulkerBoxes: async request => {
      const sourceKey = request.sourceShulkerItemKey
      const box = boxes.get(sourceKey)
      assert.ok(box, 'must use the current reserved source fingerprint')
      const name = request.itemId.replace(/^minecraft:/, '')
      assert.ok(box.contents[name] >= request.amount)
      const source = stored.get(sourceKey)
      assert.ok(source?.count, 'the reserved source box must be in the barrel')
      const contents = { ...box.contents, [name]: box.contents[name] - request.amount }
      const remainingItem = boxItem(contents)
      const remaining = rowOf(remainingItem)
      const taken = { ...db.getItemByKey(request.itemKey), amount: request.amount }
      db.applyShulkerExtraction(request.ownerUuid, sourceKey, remaining, [taken], request.ownerUsername || alice.username, '',
        request.reservationContext)
      boxes.set(remaining.itemKey, { contents })
      source.count--
      if (!source.count) stored.delete(sourceKey)
      addToStored(remainingItem, 1)
      refresh({ cause: 'shulker', owner: request.ownerUuid, takes: [
        { slot: slotOf.get(sourceKey), ownerUuid: request.ownerUuid, itemKey: sourceKey, amount: 1 }
      ] })
      inventory.push(make(name, request.amount))
      extracted.push({ sourceKey, remainingKey: remaining.itemKey, itemId: db.getItemByKey(request.itemKey).itemId,
        amount: request.amount, allowSourceFallback: request.allowSourceFallback, context: db.transactionContext?.getStore?.() })
      return { withdrawn: [taken], missing: [] }
    },
    depositAllPossible: async options => {
      const result = storeAll({
        cause: options.craftBatch ? 'craft' : 'deposit',
        owner: String(options.ownerUuid || config.momoOwner),
        creditClaims: options.alreadyCredited
      })
      return { deposited: result.deposited, stopReason: '' }
    }
  })

  const controller = new CraftController({ bot, db, catalog, config, warehouse, executor, botId: 'bot-a' })
  // 预置某位主人名下的库存：东西落在他名下的格子里，余额由格子账给出。
  const seed = (ownerUuid, name, count) => {
    addToStored(make(name, count), count)
    refresh({ cause: 'deposit', owner: ownerUuid })
  }
  const seedBox = (ownerUuid, contents) => {
    const value = boxItem(contents)
    addToStored(value, 1)
    refresh({ cause: 'deposit', owner: ownerUuid })
    const key = rowOf(value).itemKey
    boxes.set(key, { contents: { ...contents } })
    return key
  }
  const plan = (item, quantity) => planToCraftCommand({
    item, quantity, available: controller.availableStock(alice.uuid), config, forceCraft: true, allowMixedPlanks: true })
  return {
    db, catalog, config, controller, plan, seed, seedBox, withdrawn, extracted, executed, prepared,
    getInventory: () => inventory,
    heldItems: () => catalog.aggregatePrismarineItems(inventory).map(item => [item.itemId, item.amount]).sort(),
    balance: (ownerUuid, name) => (db.getOwnerItemsByItemId(ownerUuid, `minecraft:${name}`) || []).reduce((sum, item) => sum + item.amount, 0),
    transactionCount: type => db.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE type=?').get(type).n
  }
}

test('a chest is planned, withdrawn, crafted and credited from two loose plank materials', async t => {
  const f = fixture(t)
  f.seed(alice.uuid, 'oak_planks', 4)
  f.seed(alice.uuid, 'spruce_planks', 4)
  f.seed('bob', 'birch_planks', 8)

  const result = await f.controller.run({ actor: 'Alice', owner: alice, item: 'chest', quantity: 1 })

  assert.equal(result.status, 'complete')
  // 两种木板各取 4 块，同一批取料；另一位主人的木板不动。
  assert.deepEqual(f.withdrawn.map(item => [item.itemId, item.amount]).sort(),
    [['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.deepEqual(f.executed.map(step => step.inputs.map(input => [input.names[0], input.count * step.times]).sort()),
    [[['oak_planks', 4], ['spruce_planks', 4]]])
  assert.equal(f.balance(alice.uuid, 'chest'), 1)
  assert.equal(f.balance(alice.uuid, 'oak_planks'), 0)
  assert.equal(f.balance(alice.uuid, 'spruce_planks'), 0)
  assert.equal(f.balance('bob', 'birch_planks'), 8)
  assert.deepEqual(f.getInventory(), [])
  // 消耗流水按原料各记一笔，产出记一笔。
  assert.equal(f.transactionCount('craft_consume'), 2)
  assert.equal(f.transactionCount('craft_produce'), 1)
  assert.deepEqual(f.controller.ledger.pending(), [])
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_reservations').get().n, 0)
})

test('two plank materials in one box are allocated from that box', async t => {
  const f = fixture(t)
  const key = f.seedBox(alice.uuid, { oak_planks: 4, spruce_planks: 4 })

  const planned = f.plan('chest', 1)

  assert.equal(planned.ok, true, planned.reason)
  assert.deepEqual(planned.plan.inventoryUses, [{ name: 'oak_planks', quantity: 4 }, { name: 'spruce_planks', quantity: 4 }])
  const allocations = f.controller.allocate(planned.plan.inventoryUses, f.controller.ledger.getCraftAvailableRows(alice.uuid))
  assert.deepEqual(allocations.map(allocation => [allocation.itemId.replace(/^minecraft:/, ''), allocation.amount, allocation.withdrawMode,
    allocation.sourceShulkerItemKey === key, allocation.reservationAmount]).sort(),
  [['oak_planks', 4, 'shulker_extract', true, 1], ['spruce_planks', 4, 'shulker_extract', true, 1]])
})

test('a loose plank material and a boxed one are allocated from their own sources', async t => {
  const f = fixture(t)
  f.seed(alice.uuid, 'oak_planks', 4)
  const key = f.seedBox(alice.uuid, { spruce_planks: 4 })

  const planned = f.plan('chest', 1)

  assert.equal(planned.ok, true, planned.reason)
  const allocations = f.controller.allocate(planned.plan.inventoryUses, f.controller.ledger.getCraftAvailableRows(alice.uuid))
  assert.deepEqual(allocations.map(allocation => [allocation.itemId.replace(/^minecraft:/, ''), allocation.amount,
    allocation.withdrawMode || 'loose', allocation.sourceShulkerItemKey === key || null]).sort(),
  [['oak_planks', 4, 'loose', null], ['spruce_planks', 4, 'shulker_extract', true]])
})

test('a mixed step takes both plank materials out of one box in two confirmed extractions', async t => {
  const f = fixture(t)
  const key = f.seedBox(alice.uuid, { oak_planks: 4, spruce_planks: 4 })
  const ledger = f.controller.ledger
  const planned = f.plan('chest', 1)
  assert.equal(planned.ok, true, planned.reason)
  const allocations = f.controller.allocate(planned.plan.inventoryUses, ledger.getCraftAvailableRows(alice.uuid))
  ledger.begin({ id: 'craft:mixed-box', botId: 'bot-a', owner: alice, actor: 'Alice', target: planned.command.target,
    allocations, data: { held: [], pending: null, stepIndex: 0 } })
  // 两种木板共用一次整盒预留。
  assert.deepEqual(ledger.listCraftReservations('craft:mixed-box').map(row => [row.itemKey, row.amount]), [[key, 1]])

  const result = await f.controller.withdrawBatchInputs(ledger.get('craft:mixed-box'), planned.command.craftSteps[0], 1, () => {})

  const itemId = item => f.db.getItemByKey(item.itemKey).itemId
  assert.deepEqual(result.inputs.map(item => [itemId(item), item.amount]).sort(),
    [['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.deepEqual(result.withdrawal.missing, [])
  assert.equal(f.extracted.length, 2)
  assert.deepEqual(f.extracted.map(entry => entry.itemId.replace(/^minecraft:/, '')).sort(), ['oak_planks', 'spruce_planks'])
  // 同一个源盒分两次拆料：第二次绑定的是第一次拆完后变化了的盒子指纹。
  assert.equal(f.extracted[0].sourceKey, key)
  assert.notEqual(f.extracted[1].sourceKey, key)
  assert.deepEqual(f.extracted.map(entry => entry.context),
    [{ craftOperationId: 'craft:mixed-box', botId: 'bot-a' }, { craftOperationId: 'craft:mixed-box', botId: 'bot-a' }])
  assert.ok(f.extracted.every(entry => entry.allowSourceFallback === false))
  assert.equal(f.prepared.length, 2, 'the player menu is checked after every extraction')
  // 第二次拆料用的是第一次拆完后留下的盒子；余盒和背包中的两种原料都继续由本单预留。
  assert.equal(f.extracted[1].sourceKey, f.extracted[0].remainingKey)
  const reservations = ledger.listCraftReservations('craft:mixed-box')
  assert.deepEqual(reservations.map(row => [itemId(row), row.amount]).sort(),
    [['minecraft:blue_shulker_box', 1], ['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.equal(reservations.find(row => row.itemKey === f.extracted[1].remainingKey)?.amount, 1)
  // 拆出的两种木板在机器人手上，盒子已经空了：原料有预留但没有余额，余盒按新指纹落库。
  assert.deepEqual(f.heldItems(), [['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.deepEqual(ledger.getReservedCraftRows(ledger.get('craft:mixed-box')).map(row => [row.itemId, row.amount]).sort(),
    [['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.equal(f.balance(alice.uuid, 'oak_planks'), 0)
  assert.equal(f.balance(alice.uuid, 'spruce_planks'), 0)
  assert.equal(f.db.getBalance(alice.uuid, key), 0)
  assert.equal(f.db.getBalance(alice.uuid, f.extracted[1].remainingKey), 1)
})

for (const source of ['one-box', 'loose-and-boxed']) {
  test(`a mixed-plank chest completes and settles from ${source} stock`, async t => {
    const f = fixture(t)
    const original = source === 'one-box'
      ? f.seedBox(alice.uuid, { oak_planks: 4, spruce_planks: 4 })
      : f.seedBox(alice.uuid, { spruce_planks: 4 })
    if (source === 'loose-and-boxed') f.seed(alice.uuid, 'oak_planks', 4)
    f.seed('bob', 'birch_planks', 8)

    const result = await f.controller.run({ actor: 'Alice', owner: alice, item: 'chest', quantity: 1 })

    assert.equal(result.status, 'complete')
    assert.equal(f.balance(alice.uuid, 'chest'), 1)
    assert.equal(f.balance(alice.uuid, 'oak_planks'), 0)
    assert.equal(f.balance(alice.uuid, 'spruce_planks'), 0)
    assert.equal(f.balance(alice.uuid, 'blue_shulker_box'), 1)
    assert.equal(f.balance('bob', 'birch_planks'), 8)
    assert.equal(f.db.getBalance(alice.uuid, original), 0)
    assert.equal(f.db.getBalance(alice.uuid, f.extracted.at(-1).remainingKey), 1)
    assert.equal(f.db.getOwnerBalances(f.config.momoOwner).length, 0)
    assert.deepEqual(f.getInventory(), [])
    assert.deepEqual(f.controller.ledger.pending(), [])
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_reservations').get().n, 0)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(f.transactionCount('craft_consume'), 2)
    assert.equal(f.transactionCount('craft_produce'), 1)
    assert.equal(f.extracted.length, source === 'one-box' ? 2 : 1)
  })
}
