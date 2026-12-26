'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')
const { planToCraftCommand } = require('../../src/craft')

test('warehouse plan binds concrete ingredients to the owner stock and configured timeout', () => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.craft.timeoutMs = 90000
  const result = planToCraftCommand({ item: 'stick', quantity: 4, available: { oak_planks: 2 }, config })
  assert.equal(result.ok, true)
  assert.equal(result.command.budgetMs, 90000)
  assert.deepEqual(result.command.craftSteps[0].inputs, [{ names: ['oak_planks'], count: 2 }])
  assert.deepEqual(result.command.inventoryUses, [{ name: 'oak_planks', quantity: 2 }])
})

test('warehouse planner uses the configured live recipe version', () => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.craft.table = { x: 0, y: 64, z: 0 }
  const result = planToCraftCommand({ item: 'copper_sword', quantity: 1, available: { copper_ingot: 2, stick: 1 }, config })
  assert.equal(result.ok, true)
  assert.equal(result.command.craftSteps[0].requiresTable, true)
})

test('forceCraft plans the full quantity even when the target is already stocked', () => {
  const config = structuredClone(DEFAULT_CONFIG)
  const planned = planToCraftCommand({ item: 'stick', quantity: 4, available: { stick: 64, oak_planks: 2 }, config, forceCraft: true })
  assert.equal(planned.ok, true)
  assert.deepEqual(planned.command.inventoryUses, [{ name: 'oak_planks', quantity: 2 }])
})

test('forceCraft still refuses items the warehouse alone cannot produce', () => {
  const config = structuredClone(DEFAULT_CONFIG)
  // diamond_ore has no recipe: forceCraft must not hide its stock only to
  // fail plan-reachability instead of the clearer stocked answer.
  const planned = planToCraftCommand({ item: 'diamond_ore', quantity: 4, available: { diamond_ore: 64 }, config, forceCraft: true })
  assert.equal(planned.ok, false)
  assert.equal(['plan_unreachable', 'already_in_warehouse'].includes(planned.reason), true)
})

test('warehouse plan cannot collect missing inputs or accept unsafe quantities', () => {
  const config = structuredClone(DEFAULT_CONFIG)
  assert.equal(planToCraftCommand({ item: 'stick', quantity: 4, available: {}, config }).ok, false)
  for (const quantity of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Infinity]) {
    assert.equal(planToCraftCommand({ item: 'stick', quantity, available: { oak_planks: 2 }, config }).ok, false)
  }
})

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(config.server.version)
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const db = new StoreDb(':memory:', config)
  let inventory = []
  const stored = new Map()
  const slotOf = new Map()
  let withdrawCalls = 0
  let depositCalls = 0
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const keyOf = item => catalog.fromPrismarineItem(item).itemKey
  const slotFor = key => {
    if (!slotOf.has(key)) slotOf.set(key, slotOf.size)
    return slotOf.get(key)
  }
  function addToStored (item, count) {
    const key = keyOf(item)
    if (!stored.has(key)) {
      // 保留物品自己的成分/指纹（潜影盒内容、命名物品），只把数量清零后累加。
      stored.set(key, Object.assign(Object.create(Object.getPrototypeOf(item)), item, { count: 0 }))
    }
    slotFor(key)
    stored.get(key).count += count
  }
  // 实物变化带着上下文写进格子账：东西落进谁的格子就记到谁名下，取走的由流程自己解释。
  // 夹具不手工加减余额，记了多少全由 db 的格子账逻辑决定。
  function refresh (context = {}) {
    db.replaceChestSlots(chest.chestId, [...stored.values()].filter(item => item.count > 0)
      .map(item => ({ ...catalog.fromPrismarineItem(item), amount: item.count, slot: slotFor(keyOf(item)) })), context)
  }
  const bot = new (require('node:events').EventEmitter)()
  bot._client = new (require('node:events').EventEmitter)()
  bot.inventory = { items: () => inventory, selectedItem: null, slots: [] }
  bot.username = 'CraftBot'
  const warehouse = {
    withWarehouseLock: fn => fn(),
    goHomeIfAway: async () => {},
    withdrawAllocationsLocked: async allocations => {
      withdrawCalls++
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
      refresh({ cause: 'withdraw', takes: withdrawn.map(row => ({ slot: slotFor(row.itemKey), itemKey: row.itemKey,
        amount: row.amount, ownerUuid: allocations.find(a => a.itemKey === row.itemKey).ownerUuid })) })
      return { withdrawn, missing: allocations.filter(a => !withdrawn.some(w => w.itemKey === a.itemKey && w.amount === a.amount)) }
    },
    depositAllPossible: async options => {
      depositCalls++
      const deposited = catalog.aggregatePrismarineItems(inventory)
      for (const item of inventory) addToStored(item, item.count)
      inventory = []
      refresh({ cause: options?.craftBatch ? 'craft' : 'deposit', owner: String(options?.ownerUuid || config.momoOwner) })
      return { deposited, stopReason: '' }
    },
    openContainerAt: async () => {
      const container = { id: 7, type: 'minecraft:generic_9x3', inventoryStart: 27, inventoryEnd: 63 }
      const items = Array.from({ length: 63 }, () => Item.toNotch(null))
      for (const [key, value] of stored) {
        if (value.count > 0) items[slotOf.get(key)] = Item.toNotch(value)
      }
      inventory.forEach((value, index) => { items[27 + index] = Item.toNotch(value) })
      bot.currentWindow = container
      bot._client.emit('open_window', { windowId: container.id })
      bot._client.emit('window_items', { windowId: container.id, items, carriedItem: Item.toNotch(null) })
      bot.emit('windowOpen', container)
      return container
    },
    refreshChestSnapshot: (target, container, context) => refresh(context),
    closeContainerQuietly: () => { bot.currentWindow = null }
  }
  function seed (owner, name, count) {
    const item = make(name, count)
    const row = catalog.fromPrismarineItem(item)
    // 东西放在这位主人名下的格子里，余额由格子账给出。
    addToStored(item, count)
    refresh({ cause: 'deposit', owner })
    return row
  }
  const executor = {
    execute: async ({ step, triggers = 1 }) => {
      const before = catalog.aggregatePrismarineItems(inventory)
      inventory = [make(step.result.name, step.result.count * triggers)]
      const after = catalog.aggregatePrismarineItems(inventory)
      return { before, after, consumed: before, produced: after }
    },
    preview: (step, triggers = 1) => ({
      expectedConsumed: catalog.aggregatePrismarineItems(inventory),
      expectedProduced: [{ ...catalog.fromPrismarineItem(make(step.result.name, step.result.count * triggers)) }]
    }),
    cancel: () => {},
    isBusy: () => false
  }
  return { db, config, catalog, bot, warehouse, executor, seed, stored, make, refresh, addToStored,
    getInventory: () => inventory, setInventory: items => { inventory = items },
    counts: () => ({ withdrawCalls, depositCalls }) }
}

async function assertOrdinaryPickup (f, result, produced = result.target.quantity) {
  const Service = require('../../src/service')
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal', strictPersonal: true }
  const itemId = 'minecraft:' + result.target.name
  const amount = result.target.quantity
  const before = f.db.getOwnerTotalByItemId(owner.uuid, itemId)
  assert.equal(result.producedAmount, produced)
  assert.equal(result.availableAmount, before)
  f.warehouse.homePosition = { x: 0, y: 64, z: 0 }
  f.warehouse.resolveContainerApproach = chest => ({ status: 'ready', position: { x: chest.x, y: chest.y, z: chest.z + 1 }, distance: 1 })
  const service = new Service(f.bot, f.db, f.catalog, f.warehouse, f.config)
  const { allocations } = await service.refineWithdrawPlanForRequest(owner, owner, [{ itemId, amount, displayName: itemId }])
  assert.equal(allocations.reduce((n, row) => n + row.amount, 0), amount)
  assert.ok(allocations.every(row => row.ownerUuid === owner.uuid && row.sourcePlan.sources.length))
  f.db.reserveInventory('next-withdraw', allocations)
  try {
    const { withdrawn } = await f.warehouse.withdrawAllocationsLocked(allocations)
    assert.equal(withdrawn.reduce((n, row) => n + row.amount, 0), amount)
    assert.equal(f.db.getOwnerTotalByItemId(owner.uuid, itemId), before - amount)
  } finally {
    f.db.releaseInventoryReservation('next-withdraw')
  }
}

test('a table-open failure returns the original resumable order after physical recovery', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const input = f.seed('alice', 'oak_planks', 2)
  const execute = f.executor.execute
  f.executor.execute = async () => {
    throw Object.assign(new Error('crafting table window did not open'), { recoveryRequired: true })
  }
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const recovered = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 })
  assert.equal(recovered.status, 'resumable')
  assert.equal(controller.ledger.pending()[0].id, recovered.operationId)
  assert.deepEqual(f.getInventory(), [])
  assert.equal(f.db.getBalance('alice', input.itemKey), 2)
  assert.equal(f.stored.get(input.itemKey).count, 2)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:stick'), 0)
  f.executor.execute = execute
  const completed = await controller.resume(recovered.operationId)
  assert.equal(completed.status, 'complete')
  assert.equal(completed.operationId, recovered.operationId)
  assert.deepEqual(controller.ledger.pending(), [])
  await assertOrdinaryPickup(f, completed)
})

// Physical box opening is a seam; reservations, fingerprint changes, conversion,
// strict return confirmation and the controller's complete chain are real.
function withBoxedStock (f) {
  const Warehouse = require('../../src/warehouse')
  const Item = require('prismarine-item')(f.catalog.mcData)
  f.db.setCatalog(f.catalog)
  const box = (owner, entries, color = 'blue') => {
    const value = f.make(`${color}_shulker_box`, 1)
    value.components = [{ type: 'container', data: { contents: Object.entries(entries).flatMap(([name, amount]) => {
      const slots = []
      while (amount > 0) { const n = Math.min(64, amount); slots.push(Item.toNotch(f.make(name, n))); amount -= n }
      return slots
    }) } }]
    const row = f.catalog.fromPrismarineItem(value)
    // 盒子放在这位主人名下的木桶格里，余额由格子账给出。
    f.addToStored(value, 1)
    f.refresh({ cause: 'deposit', owner })
    return row
  }
  const original = f.warehouse.withdrawAllocationsLocked
  const extracted = []
  f.warehouse.db = f.db
  f.warehouse.bot = f.bot
  f.warehouse.botId = 'bot-a'
  // 合成批次取料会按当前位置解析木桶落脚点，夹具带上真实方法。
  f.warehouse.createContainerGeometryCache = Warehouse.prototype.createContainerGeometryCache
  f.warehouse.containerRouteResolver = Warehouse.prototype.containerRouteResolver
  f.warehouse.mergeItems = Warehouse.prototype.mergeItems
  f.warehouse.withdrawFromShulkerBoxes = async allocation => {
    extracted.push(allocation)
    const source = f.stored.get(allocation.sourceShulkerItemKey)
    assert.ok(source?.count, 'must use the current reserved source fingerprint')
    const changed = f.make(source.name, 1)
    changed.components = structuredClone(source.components)
    const contents = changed.components.find(c => c.type === 'container').data.contents
    let need = allocation.amount
    const added = []
    for (let slot = 0; slot < contents.length && need; slot++) {
      const item = Item.fromNotch(contents[slot])
      if (!item || f.catalog.fromPrismarineItem(item).itemKey !== allocation.itemKey) continue
      const taken = Math.min(item.count, need)
      added.push(f.make(item.name, taken))
      item.count -= taken; need -= taken
      contents[slot] = Item.toNotch(item.count ? item : null)
    }
    assert.equal(need, 0)
    const product = f.catalog.fromPrismarineItem(changed)
    const withdrawn = f.catalog.aggregatePrismarineItems(added)
    f.db.applyShulkerExtraction(allocation.ownerUuid, allocation.sourceShulkerItemKey, product, withdrawn,
      '', '', allocation.reservationContext)
    source.count--
    if (!source.count) f.stored.delete(allocation.sourceShulkerItemKey)
    f.stored.set(product.itemKey, changed)
    f.setInventory([...f.getInventory(), ...added])
    // 旧盒离桶、拆后的余盒落回主人名下的格子；拆出的原料在机器人手上，没有余额。
    f.refresh({ cause: 'shulker', owner: allocation.ownerUuid, takeKeys: [allocation.sourceShulkerItemKey] })
    return { withdrawn, missing: [] }
  }
  f.warehouse.withdrawAllocationsLocked = async (allocations, options) => {
    const withdrawn = []
    for (const allocation of allocations) {
      const result = allocation.withdrawMode === 'shulker_extract'
        ? await Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(f.warehouse, [allocation], options)
        : await original([allocation], options)
      withdrawn.push(...result.withdrawn)
    }
    return { withdrawn, missing: [] }
  }
  return { box, extracted }
}

test('slab capacity adds identical planks from several source boxes', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  for (const amount of [686, 600, 133]) boxes.box('alice', { spruce_planks: amount })
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'spruce_slab', quantity: 2835 })
  assert.equal(result.status, 'complete')
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:spruce_slab'), 2838)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:spruce_planks'), 0)
  assert.deepEqual(controller.ledger.pending(), [])
  assert.ok(boxes.extracted.length >= 3)
})

test('a two-plank box remainder can join other boxes without a false capacity failure', t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const item = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1)
  const rows = [2, 600, 133].map((amount,index) => ({ ...item, amount, withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: `box-${index}`, sourceContainedAmountPerBox: amount, sourceBoxesAvailable: 1 }))
  const step = { inputs: [{ names: ['spruce_planks'], count: 3 }], result: { name: 'spruce_slab', count: 6 }, requiresTable: true }
  const budget = controller.batchBudget(step, rows, 245)
  assert.equal(budget.triggers, 245)
  assert.ok(budget.usedSlots + budget.reserveSlots <= 36)
  assert.equal(controller.allocate([{ name: 'spruce_planks', quantity: 735 }], rows).length, 3)
})

test('boxed ink-to-dye-to-dark-prismarine runs across batches and releases the correct remaining boxes', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  boxes.box('alice', { prismarine_shard: 1024, ink_sac: 128 })
  const foreign = boxes.box('other', { prismarine_shard: 64 }, 'red')
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const max = controller.maxTriggersPerBatch.bind(controller)
  controller.maxTriggersPerBatch = (step, rows, limit) => Math.min(64, max(step, rows, limit))
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 128 })
  assert.equal(result.status, 'complete')
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 128)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:black_dye'), 0)
  assert.equal(f.db.getBalance('other', foreign.itemKey), 1)
  assert.equal(boxes.extracted.length, 4)
  assert.equal(new Set(boxes.extracted.map(a => a.sourceShulkerItemKey)).size, 4)
  assert.equal(controller.ledger.listCraftReservations(result.operationId).length, 0)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:blue_shulker_box'), 1)
  assert.deepEqual(f.getInventory(), [])
  await assertOrdinaryPickup(f, result)
})

test('two ingredients in one mixed box rebind after the first changes its fingerprint', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  boxes.box('alice', { prismarine_shard: 512, black_dye: 64 })
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 64 })
  assert.equal(result.status, 'complete')
  assert.equal(boxes.extracted.length, 2)
  assert.notEqual(boxes.extracted[0].sourceShulkerItemKey, boxes.extracted[1].sourceShulkerItemKey)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 64)
})

test('same material from different source boxes remains separately reserved and fits one batch', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  boxes.box('alice', { prismarine_shard: 256 })
  boxes.box('alice', { prismarine_shard: 256 }, 'red')
  f.seed('alice', 'black_dye', 64)
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 64 })
  assert.equal(result.status, 'complete')
  assert.equal(boxes.extracted.length, 2)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 64)
})

test('quota accounts for extracted inputs while the remaining source shell is still owned', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  boxes.box('alice', { prismarine_shard: 512, black_dye: 64 })
  const controller = new CraftController({ ...f, botId: 'bot-a', quota: () => ({ quotaSlots: 2 }) })
  await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 64 }), /额度/)
  assert.equal(boxes.extracted.length, 0)
  assert.equal(controller.ledger.pending().length, 0)
})

test('a cancelled boxed chain resumes the original order with reserved remaining-box fingerprints', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const boxes = withBoxedStock(f)
  boxes.box('alice', { prismarine_shard: 1024, ink_sac: 128 })
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const max = controller.maxTriggersPerBatch.bind(controller)
  controller.maxTriggersPerBatch = (step, rows, limit) => Math.min(64, max(step, rows, limit))
  const request = { actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 128 }
  await assert.rejects(controller.run({ ...request, onProgress: () => controller.cancel('boxed chain interrupted') }), /boxed chain interrupted/)
  const pending = controller.ledger.pending()[0]
  assert.ok(pending)
  assert.equal(controller.ledger.getCraftAvailableItems('alice').length, 0)
  const recovered = await controller.recover()
  assert.equal(recovered.status, 'resumable')
  const result = await controller.resume(recovered.operationId)
  assert.equal(result.status, 'complete')
  assert.equal(result.operationId, pending.id)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 128)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:black_dye'), 0)
  assert.deepEqual(controller.ledger.pending(), [])
})

test('interruption immediately after a confirmed extraction preserves ownership and resumes without a false mismatch', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  withBoxedStock(f).box('alice', { prismarine_shard: 512, ink_sac: 64 })
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const extract = f.warehouse.withdrawFromShulkerBoxes
  let interrupt = true
  f.warehouse.withdrawFromShulkerBoxes = async allocation => {
    const result = await extract(allocation)
    if (interrupt) { interrupt = false; controller.cancel('confirmed extraction interrupted'); throw new Error('confirmed extraction interrupted') }
    return result
  }
  await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 64 }), /confirmed extraction interrupted/)
  const recovered = await controller.recover()
  assert.equal(recovered.status, 'resumable')
  assert.equal((await controller.resume(recovered.operationId)).status, 'complete')
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 64)
  assert.equal(f.db.getOwnerBalances(f.db.momoOwner).length, 0)
})

for (const [target, quantity, boxed, loose] of [
  ['dark_prismarine', 64, { prismarine_shard: 512, ink_sac: 16, wither_rose: 32 }, { black_dye: 16 }],
  ['tnt', 1, { gunpowder: 5, sand: 4 }, {}],
  ['sea_lantern', 1, { prismarine_shard: 4, prismarine_crystals: 5 }, {}],
  ['sticky_piston', 1, { slime_ball: 1, piston: 1 }, {}],
  ['nether_brick_slab', 6, { nether_bricks: 3 }, {}],
  ['stick', 8, { oak_log: 1 }, {}]
]) test(`boxed recipe finishes with exact balances and releases reservations: ${target}`, async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  withBoxedStock(f).box('alice', boxed)
  for (const [name, amount] of Object.entries(loose)) f.seed('alice', name, amount)
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: target, quantity })
  assert.equal(result.status, 'complete')
  assert.equal(f.db.getOwnerTotalByItemId('alice', `minecraft:${target}`), quantity)
  assert.deepEqual(controller.ledger.listCraftReservations(result.operationId), [])
  assert.deepEqual(f.getInventory(), [])
  assert.equal(f.db.getOwnerBalances(f.db.momoOwner).length, 0)
})

test('new and resumed boxed batches settle the player menu before previewing inputs', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  withBoxedStock(f).box('alice', { prismarine_shard: 1024, ink_sac: 128 })
  const extract = f.warehouse.withdrawFromShulkerBoxes
  f.warehouse.withdrawFromShulkerBoxes = async allocation => {
    const result = await extract(allocation)
    f.bot.currentWindow = { id: 7 }
    return result
  }
  const withdraw = f.warehouse.withdrawAllocationsLocked
  f.warehouse.withdrawAllocationsLocked = async (allocations, options) => {
    const withdrawn = []
    for (const allocation of allocations) {
      if (allocation.withdrawMode !== 'shulker_extract') {
        assert.equal(f.bot.currentWindow, null, 'a loose withdrawal must not inherit the quick-box menu')
      }
      const result = await withdraw([allocation], options)
      withdrawn.push(...result.withdrawn)
    }
    return { withdrawn, missing: [] }
  }
  let preparations = 0
  f.executor.prepareInputs = async check => {
    check(); preparations++
    f.bot.currentWindow = null
  }
  const preview = f.executor.preview
  f.executor.preview = (...args) => {
    assert.equal(f.bot.currentWindow, null, 'menu preparation must precede recipe preview')
    return preview(...args)
  }
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const max = controller.maxTriggersPerBatch.bind(controller)
  controller.maxTriggersPerBatch = (step, rows, limit) => Math.min(64, max(step, rows, limit))
  await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'dark_prismarine', quantity: 128,
    onProgress: () => controller.cancel('pause after prepared batch') }), /pause after prepared batch/)
  const recovered = await controller.recover()
  assert.equal(recovered.status, 'resumable')
  assert.equal((await controller.resume(recovered.operationId)).status, 'complete')
  assert.ok(preparations >= 4)
  assert.equal(f.db.getOwnerTotalByItemId('alice', 'minecraft:dark_prismarine'), 128)
})

test('forced template duplication reuses reserved seeds across real controller batches and credits only net growth', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  const name = 'netherite_upgrade_smithing_template'
  const template = f.seed('alice', name, 12)
  const diamond = f.seed('alice', 'diamond', 21)
  const material = f.seed('alice', 'netherrack', 3)
  const batches = []
  const execute = f.executor.execute
  f.executor.execute = async args => {
    batches.push(args.triggers)
    return execute(args)
  }
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: name, quantity: 3 })
  assert.equal(result.status, 'complete')
  assert.deepEqual(batches, [1, 2])
  assert.equal(f.db.getBalance('alice', template.itemKey), 15)
  assert.equal(f.stored.get(template.itemKey).count, 15)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 0)
  assert.equal(f.db.getBalance('alice', material.itemKey), 0)
  assert.equal(controller.ledger.pending().length, 0)
  assert.deepEqual(f.getInventory(), [])
})

test('batch budget fits ten pistons in one crafting transaction', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 30)
    f.seed('alice', 'cobblestone', 40)
    f.seed('alice', 'iron_ingot', 10)
    f.seed('alice', 'redstone', 10)
    const calls = []
    const debugEvents = []
    const execute = f.executor.execute
    f.executor.execute = async args => {
      calls.push({ item: args.step.result.name, triggers: args.triggers, operationId: args.operationId, stepId: args.stepId })
      return execute(args)
    }
    const controller = new CraftController({ ...f, botId: 'bot-a', debugCraft: (event, details) => debugEvents.push({ event, details }) })

    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'piston', quantity: 10 })

    assert.equal(result.status, 'complete')
    assert.equal(calls.length, 1)
    assert.equal(calls[0].item, 'piston')
    assert.equal(calls[0].triggers, 10)
    assert.match(calls[0].operationId, /^craft:/)
    assert.equal(calls[0].stepId, '0:0+10')
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:piston')[0].amount, 10)
    assert.ok(debugEvents.some(event => event.event === 'controller.plan_ready' && event.details.target.quantity === 10))
    assert.ok(debugEvents.some(event => event.event === 'controller.batch_budget' && event.details.triggers === 10))
    assert.ok(debugEvents.some(event => event.event === 'controller.withdraw_confirmed' && event.details.items.length > 0))
    assert.ok(debugEvents.some(event => event.event === 'controller.batch_confirmed' && event.details.produced[0][1] === 10))
    assert.ok(debugEvents.some(event => event.event === 'controller.return_complete'))
  } finally { f.db.close() }
})

test('100 pistons use one warehouse batch and one return while the executor receives all triggers', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 300)
    f.seed('alice', 'cobblestone', 400)
    f.seed('alice', 'iron_ingot', 100)
    f.seed('alice', 'redstone', 100)
    const waves = []
    const execute = f.executor.execute
    f.executor.execute = async args => {
      waves.push(args.triggers)
      return execute(args)
    }
    const controller = new CraftController({ ...f, botId: 'bot-a' })

    const result = await controller.run({
      actor: 'Alice',
      owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'piston',
      quantity: 100
    })

    assert.equal(result.status, 'complete')
    assert.deepEqual(waves, [100])
    assert.deepEqual(f.counts(), { withdrawCalls: 1, depositCalls: 1 })
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:piston')[0].amount, 100)
  } finally { f.db.close() }
})

test('1000 pistons finish across capacity-limited batches with exact owner balances', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    for (const [name, amount] of [['oak_planks', 3000], ['cobblestone', 4000], ['iron_ingot', 1000], ['redstone', 1000]]) {
      f.seed('alice', name, amount)
    }
    const batches = []
    const execute = f.executor.execute
    f.executor.execute = async args => {
      batches.push(args.triggers)
      return execute(args)
    }
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'piston', quantity: 1000 })
    assert.equal(result.status, 'complete')
    assert.ok(batches.length > 1)
    assert.equal(batches.reduce((sum, value) => sum + value, 0), 1000)
    assert.deepEqual(f.counts(), { withdrawCalls: batches.length, depositCalls: batches.length })
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:piston')[0].amount, 1000)
    for (const name of ['oak_planks', 'cobblestone', 'iron_ingot', 'redstone']) {
      assert.equal(f.db.getOwnerItemsByItemId('alice', `minecraft:${name}`).reduce((sum, entry) => sum + entry.amount, 0), 0)
    }
    assert.deepEqual(f.getInventory(), [])
    await assertOrdinaryPickup(f, result)
  } finally { f.db.close() }
})

test('resets the craft timeout after each confirmed batch so long orders can continue', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  const originalNow = Date.now
  let now = 1000
  Date.now = () => now
  try {
    f.config.craft.timeoutMs = 50
    f.seed('alice', 'oak_planks', 6)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const originalBudget = controller.maxTriggersPerBatch.bind(controller)
    controller.maxTriggersPerBatch = (...args) => Math.min(1, originalBudget(...args))
    const execute = f.executor.execute
    f.executor.execute = async args => {
      now += 30
      return execute(args)
    }

    const result = await controller.run({
      actor: 'Alice',
      owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'stick',
      quantity: 12
    })

    assert.equal(result.status, 'complete')
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 12)
  } finally {
    Date.now = originalNow
    f.db.close()
  }
})

test('does not start another batch when returning the confirmed batch exceeds its timeout', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  const originalNow = Date.now
  let now = 1000
  Date.now = () => now
  try {
    f.config.craft.timeoutMs = 50
    f.seed('alice', 'oak_planks', 6)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    controller.maxTriggersPerBatch = () => 1
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async (...args) => {
      const result = await deposit(...args)
      now += 51
      return result
    }

    const recovered = await controller.run({
      actor: 'Alice',
      owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'stick',
      quantity: 12
    })
    assert.equal(recovered.status, 'resumable')
    assert.deepEqual(controller.ledger.get(recovered.operationId).data.progress, { stepIndex: 0, nextTrigger: 1 })

    const stickKey = f.catalog.fromPrismarineItem(f.make('stick', 1)).itemKey
    const plankKey = f.catalog.fromPrismarineItem(f.make('oak_planks', 1)).itemKey
    assert.equal(f.db.getBalance('alice', stickKey), 4)
    assert.equal(f.db.getBalance('alice', plankKey), 4)
    assert.equal(f.stored.get(stickKey).count, 4)
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick').length, 0, 'returned output stays reserved until the order finishes')
    assert.deepEqual(controller.ledger.listCraftReservations(recovered.operationId).map(row => [row.itemKey, row.amount]).sort(),
      [[plankKey, 4], [stickKey, 4]].sort())
    assert.equal(f.counts().withdrawCalls, 1)
  } finally {
    Date.now = originalNow
    f.db.close()
  }
})

test('resets the craft timeout between resumed batches', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  const originalNow = Date.now
  let now = 1000
  Date.now = () => now
  try {
    f.config.craft.timeoutMs = 50
    f.seed('alice', 'oak_planks', 6)
    let controller
    const execute = f.executor.execute
    f.executor.execute = async args => {
      now += 30
      return execute(args)
    }
    const events = []
    controller = new CraftController({ ...f, botId: 'bot-a', debugCraft: (event, details) => events.push({ event, details }) })
    controller.maxTriggersPerBatch = () => 1

    await assert.rejects(controller.run({
      actor: 'Alice',
      owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'stick',
      quantity: 12,
      onProgress: () => controller.cancel('death between batches')
    }), /death between batches/)
    const recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')
    assert.deepEqual(controller.ledger.get(recovered.operationId).data.progress, { stepIndex: 0, nextTrigger: 1 })

    f.executor.execute = async args => {
      now += 30
      return execute(args)
    }
    const result = await controller.resume(recovered.operationId)

    assert.equal(result.status, 'complete')
    assert.equal(result.operationId, recovered.operationId)
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 12)
    assert.equal(controller.ledger.pending('bot-a').length, 0)
    const resumed = events.filter(entry => entry.event === 'controller.phase_complete' && entry.details.resumed)
    assert.deepEqual(resumed.filter(entry => entry.details.phase === 'withdraw').map(entry => entry.details.stepId), ['0:1+1', '0:2+1'])
    assert.ok(events.some(entry => entry.event === 'controller.operation_complete' && entry.details.resumed && entry.details.elapsedMs >= 0))
  } finally {
    Date.now = originalNow
    f.db.close()
  }
})

test('does not commit a late executor result after cancellation', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  let entered
  let release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  try {
    f.seed('alice', 'oak_planks', 2)
    let controller
    const execute = f.executor.execute
    f.executor.execute = async args => {
      entered()
      await gate
      return execute(args)
    }
    controller = new CraftController({ ...f, botId: 'bot-a' })
    const running = controller.run({
      actor: 'Alice',
      owner: { uuid: 'alice', username: 'Alice', scope: 'personal' },
      item: 'stick',
      quantity: 4
    })
    await started
    controller.cancel('断线取消')
    release()

    await assert.rejects(running, /断线取消/)
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick').length, 0)
    assert.equal(controller.ledger.pending('bot-a').length, 1)
  } finally { f.db.close() }
})

test('death recovery resumes the same order from its confirmed cursor without duplicate reservation', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    let controller
    let interrupt = true
    const execute = f.executor.execute
    const operationIds = []
    f.executor.execute = async args => {
      operationIds.push(args.operationId)
      if (interrupt) {
        interrupt = false
        controller.cancel('death during crafting')
        throw controller.active.abort.signal.reason
      }
      return execute(args)
    }
    controller = new CraftController({ ...f, botId: 'bot-a' })
    const request = { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: 4 }

    await assert.rejects(controller.run(request), /death during crafting/)
    const interrupted = controller.ledger.pending('bot-a')[0]
    assert.ok(interrupted)
    const recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')

    const result = await controller.resume(recovered.operationId)

    assert.equal(result.status, 'complete')
    assert.equal(result.operationId, interrupted.id)
    assert.deepEqual(operationIds, [interrupted.id, interrupted.id])
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 4)
    assert.equal(controller.ledger.pending('bot-a').length, 0)
    assert.equal(controller.ledger.listCraftReservations(interrupted.id).length, 0)
  } finally { f.db.close() }
})

test('partial failure during resumed batch recovers from the proven trigger cursor', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 4)
    let controller
    let executions = 0
    const execute = f.executor.execute
    f.executor.execute = async args => {
      executions++
      if (executions === 1) {
        controller.cancel('death before crafting')
        throw controller.active.abort.signal.reason
      }
      if (executions === 2) {
        const before = f.catalog.aggregatePrismarineItems(f.getInventory())
        const consumed = f.catalog.aggregatePrismarineItems([f.make('oak_planks', 2)])
        const produced = f.catalog.aggregatePrismarineItems([f.make('stick', 4)])
        f.setInventory([f.make('oak_planks', 2), f.make('stick', 4)])
        const after = f.catalog.aggregatePrismarineItems(f.getInventory())
        throw Object.assign(new Error('partial resumed craft failure'), {
          recoveryRequired: true,
          partial: true,
          before,
          after,
          consumed,
          produced
        })
      }
      return execute(args)
    }
    controller = new CraftController({ ...f, botId: 'bot-a' })
    const request = { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: 8 }

    await assert.rejects(controller.run(request), /death before crafting/)
    let recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')
    await assert.rejects(controller.resume(recovered.operationId), /partial resumed craft failure/)

    recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')
    assert.equal(recovered.stepIndex, 0)
    assert.equal(recovered.nextTrigger, 1)
    const result = await controller.resume(recovered.operationId)

    assert.equal(result.status, 'complete')
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 8)
    assert.equal(controller.ledger.pending('bot-a').length, 0)
  } finally { f.db.close() }
})

test('recovery after a resumed craft is interrupted again uses the latest confirmed cursor', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 4)
    let controller
    let execution = 0
    let deaths = 0
    const execute = f.executor.execute
    const operationIds = []
    f.executor.execute = async args => {
      execution++
      operationIds.push(args.operationId)
      if (execution === 2 || execution === 3) {
        deaths++
        controller.cancel(`death ${deaths}`)
        throw controller.active.abort.signal.reason
      }
      return execute(args)
    }
    controller = new CraftController({ ...f, botId: 'bot-a' })
    const maxTriggersPerBatch = controller.maxTriggersPerBatch.bind(controller)
    controller.maxTriggersPerBatch = (...args) => Math.min(1, maxTriggersPerBatch(...args))
    const request = { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: 8 }

    await assert.rejects(controller.run(request), /death 1/)
    let recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')
    await assert.rejects(controller.resume(recovered.operationId), /death 2/)

    const interrupted = controller.ledger.get(recovered.operationId)
    assert.deepEqual(interrupted.data.progress, { stepIndex: 0, nextTrigger: 1 })
    assert.equal(interrupted.data.recoveryIntent, undefined)
    recovered = await controller.recover()
    assert.equal(recovered.status, 'resumable')
    assert.equal(recovered.stepIndex, 0)
    assert.equal(recovered.nextTrigger, 1)
    assert.equal(controller.ledger.get(interrupted.id).data.recoveryIntent.pending.stepId, '0:1+1')
    const result = await controller.resume(recovered.operationId)

    assert.equal(result.status, 'complete')
    assert.deepEqual(operationIds, [interrupted.id, interrupted.id, interrupted.id, interrupted.id])
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 8)
    assert.equal(controller.ledger.pending('bot-a').length, 0)
    assert.equal(controller.ledger.listCraftReservations(interrupted.id).length, 0)
    await assertOrdinaryPickup(f, result)
  } finally { f.db.close() }
})

test('resume clears stale recovery evidence and journals pre-craft failures for another recovery attempt', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const input = f.seed('alice', 'oak_planks', 2)
    const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const planned = planToCraftCommand({ item: 'stick', quantity: 4, available: controller.availableStock(owner.uuid), config: f.config, forceCraft: true })
    const id = 'craft:resume-navigation-failure'
    const allocations = controller.allocate(planned.plan.inventoryUses, controller.availableItems(owner.uuid))
    const data = {
      held: [],
      pending: null,
      physicalTotals: controller.physicalTotals(),
      progress: { stepIndex: 0, nextTrigger: 0 },
      plan: planned.command,
      recoveryPhase: 'crafting',
      recoveryBaseline: controller.physicalTotals(),
      recoveryIntent: { phase: 'crafting', baseline: controller.physicalTotals(), pending: { stepId: 'old-batch' } }
    }
    controller.ledger.begin({ id, botId: 'bot-a', owner, actor: 'Alice', target: planned.command.target, allocations, data })
    controller.ledger.checkpoint(id, 'ready', data)
    f.warehouse.goHomeIfAway = async () => { throw new Error('temporary navigation failure') }

    await assert.rejects(controller.resume(id), /temporary navigation failure/)

    const pending = controller.ledger.get(id)
    assert.equal(pending.phase, 'recovery_required')
    assert.equal(pending.data.recoveryPhase, 'ready')
    assert.equal(pending.data.recoveryIntent, undefined)
    assert.equal(pending.data.recoveryBaseline, undefined)
    assert.deepEqual(pending.data.progress, { stepIndex: 0, nextTrigger: 0 })
    assert.equal(controller.ledger.listCraftReservations(id).find(row => row.itemKey === input.itemKey).amount, 2)
  } finally { f.db.close() }
})

test('resume preserves fuse cancellation when an operation error races with the abort', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const planned = planToCraftCommand({ item: 'stick', quantity: 4, available: controller.availableStock(owner.uuid), config: f.config, forceCraft: true })
    const id = 'craft:resume-cancel-race'
    const allocations = controller.allocate(planned.plan.inventoryUses, controller.availableItems(owner.uuid))
    const data = {
      held: [], pending: null, physicalTotals: controller.physicalTotals(),
      progress: { stepIndex: 0, nextTrigger: 0 }, plan: planned.command
    }
    controller.ledger.begin({ id, botId: 'bot-a', owner, actor: 'Alice', target: planned.command.target, allocations, data })
    controller.ledger.checkpoint(id, 'ready', data)
    f.warehouse.goHomeIfAway = async () => {
      controller.cancel('admin task fuse')
      throw new Error('executor failure raced with cancellation')
    }

    await assert.rejects(controller.resume(id), error => {
      assert.equal(error.message, 'admin task fuse')
      assert.equal(error.cancelled, true)
      return true
    })

    assert.equal(controller.ledger.pending('bot-a').length, 1)
    assert.equal(controller.ledger.get(id).state, 'running')
  } finally { f.db.close() }
})

test('batch budget respects input and output stack limits while reserving one slot', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const pool = (name, amount) => [{ ...f.catalog.fromItemIdAmount(`minecraft:${name}`, amount), amount }]
    const step = (input, output) => ({
      times: 64,
      inputs: [{ names: [input], count: 1 }],
      outputs: [{ name: output, count: 1 }],
      result: { name: output, count: 1 }
    })

    assert.equal(controller.maxTriggersPerBatch(step('oak_log', 'ender_pearl'), pool('oak_log', 64)), 64)
    assert.equal(controller.maxTriggersPerBatch(step('oak_log', 'stick'), pool('oak_log', 64)), 64)
    // Stack limits cap each workbench wave; they no longer cap the whole
    // warehouse withdrawal. The executor will split this into four waves.
    assert.equal(controller.maxTriggersPerBatch(step('ender_pearl', 'stick'), pool('ender_pearl', 64)), 64)
    assert.equal(controller.maxTriggersPerBatch(step('iron_pickaxe', 'stick'), pool('iron_pickaxe', 64)), 35)
    assert.equal(controller.batchBudget(step('oak_log', 'ender_pearl'), pool('oak_log', 64)).outputSlots, 4)
    assert.equal(controller.maxTriggersPerBatch(step('oak_log', 'iron_pickaxe'), pool('oak_log', 64)), 35)
  } finally { f.db.close() }
})

test('batch budget keeps 100 pistons in one withdrawal when the 36-slot inventory fits', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const pool = (name, amount) => [{ ...f.catalog.fromItemIdAmount(`minecraft:${name}`, amount), amount }]
    const inputs = [
      { names: ['oak_planks'], count: 3 },
      { names: ['cobblestone'], count: 4 },
      { names: ['iron_ingot'], count: 1 },
      { names: ['redstone'], count: 1 }
    ]
    const sourceRows = [
      ...pool('oak_planks', 300),
      ...pool('cobblestone', 400),
      ...pool('iron_ingot', 100),
      ...pool('redstone', 100)
    ]
    const budget = controller.batchBudget({
      times: 100,
      inputs,
      outputs: [{ name: 'piston', count: 1 }],
      result: { name: 'piston', count: 1 }
    }, sourceRows, 100)

    assert.equal(budget.triggers, 100)
    assert.equal(budget.gridStackLimit, 64)
    assert.ok(budget.usedSlots + budget.reserveSlots <= 36)
  } finally { f.db.close() }
})

test('batch budget fits 16 hopper minecarts despite the unstackable minecart input', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const pool = (name, amount) => [{ ...f.catalog.fromItemIdAmount(`minecraft:${name}`, amount), amount }]
    const budget = controller.batchBudget({
      times: 16,
      inputs: [{ names: ['hopper'], count: 1 }, { names: ['minecart'], count: 1 }],
      outputs: [{ name: 'hopper_minecart', count: 1 }],
      result: { name: 'hopper_minecart', count: 1 }
    }, [...pool('hopper', 16), ...pool('minecart', 16)], 16)

    assert.equal(budget.triggers, 16)
    assert.equal(budget.gridStackLimit, 1)
    assert.ok(budget.usedSlots + budget.reserveSlots <= 36)
  } finally { f.db.close() }
})

test('batch budget keeps input and accumulated output stacks plus one empty slot', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const step = {
      times: 64,
      inputs: [{ names: ['oak_log'], count: 1 }],
      outputs: [{ name: 'iron_pickaxe', count: 1 }],
      result: { name: 'iron_pickaxe', count: 1 }
    }
    const budget = controller.batchBudget(step, [{ ...f.catalog.fromItemIdAmount('minecraft:oak_log', 64), amount: 64 }])

    assert.equal(budget.triggers, 35)
    assert.equal(budget.inputSlots, 1)
    assert.equal(budget.outputSlots, 35)
    assert.equal(budget.usedSlots, 35)
    assert.equal(budget.freeSlots, 0)
  } finally { f.db.close() }
})

test('preflight rejects a single craft whose input and output cannot preserve one empty slot', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_log', 1)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const step = {
      times: 1,
      inputs: [{ names: ['oak_log'], count: 1 }],
      outputs: [{ name: 'iron_pickaxe', count: 36 }],
      result: { name: 'iron_pickaxe', count: 36 }
    }
    const plan = {
      inventoryUses: [{ name: 'oak_log', quantity: 1 }],
      craftSteps: [step]
    }

    assert.throws(() => controller.checkQuota({ uuid: 'alice' }, plan), /无法在保留 1 个保险槽位时装入单次合成材料和产物/)
    assert.deepEqual(f.getInventory(), [])
  } finally { f.db.close() }
})

test('multi-step log to planks to sticks to pickaxes remains batch-compatible', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_log', 3)
    f.seed('alice', 'iron_ingot', 30)
    const calls = []
    const execute = f.executor.execute
    f.executor.execute = async args => {
      calls.push({ item: args.step.result.name, triggers: args.triggers })
      return execute(args)
    }
    const controller = new CraftController({ ...f, botId: 'bot-a' })

    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'iron_pickaxe', quantity: 10 })

    assert.equal(result.status, 'complete')
    assert.deepEqual(calls, [
      { item: 'oak_planks', triggers: 3 },
      { item: 'stick', triggers: 5 },
      { item: 'iron_pickaxe', triggers: 10 }
    ])
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:iron_pickaxe')[0].amount, 10)
  } finally { f.db.close() }
})

test('whole warehouse craft flow converts only Alice stock and returns products to the same warehouse', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    const bob = f.seed('bob', 'spruce_planks', 100)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: 4 })
    assert.equal(result.status, 'complete')
    assert.equal(f.db.getBalance('alice', plank.itemKey), 0)
    assert.equal(f.db.getBalance('bob', bob.itemKey), 100)
    const sticks = f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')
    assert.equal(sticks[0].amount, 4)
    assert.equal(f.stored.get(sticks[0].itemKey).count, 4)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_reservations').get().n, 0)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_consume'").get().n, 1)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_produce'").get().n, 1)
    assert.deepEqual(controller.ledger.pending(), [])
  } finally { f.db.close() }
})

test('controller timings separate preflight, home, withdrawal, execution, ledger and return', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const events = []
    const controller = new CraftController({ ...f, botId: 'bot-a', debugCraft: (event, details) => events.push({ event, details }) })
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice', scope: 'personal' }, item: 'stick', quantity: 4 })
    assert.equal(result.status, 'complete')
    for (const phase of ['preflight', 'home', 'withdraw', 'execute', 'return']) {
      const entry = events.find(entry => entry.event === 'controller.phase_complete' && entry.details.phase === phase)
      assert.ok(entry?.details.elapsedMs >= 0, phase)
      if (['withdraw', 'execute', 'return'].includes(phase)) {
        assert.equal(entry.details.operationId, result.operationId)
        assert.equal(entry.details.stepId, '0:0+1')
      }
    }
    assert.ok(events.find(entry => entry.event === 'controller.ledger_confirmed').details.elapsedMs >= 0)
    assert.ok(events.find(entry => entry.event === 'controller.operation_complete').details.elapsedMs >= 0)
    assert.deepEqual(f.counts(), { withdrawCalls: 1, depositCalls: 1 })
    assert.equal(controller.ledger.pending().length, 0)
  } finally { f.db.close() }
})

test('real executor completes a confirmed batch through warehouse and owner ledger', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const { createInventoryExecutor } = require('../../src/craft/inventory-executor')
  const f = fixture()
  try {
    const registry = f.catalog.mcData
    const Recipe = require('prismarine-recipe')(registry).Recipe
    const Item = require('prismarine-item')(registry)
    const planks = f.seed('alice', 'oak_planks', 4)
    f.bot.registry = registry
    f.bot.inventory.id = 0
    f.bot.inventory.inventoryStart = 9
    f.bot.inventory.inventoryEnd = 45
    f.bot.inventory.slots = new Array(46).fill(null)
    f.bot.recipesAll = (id, metadata, block) => Recipe.find(id, metadata).filter(recipe => !recipe.requiresTable || block)
    f.bot.clickWindow = async () => {}
    f.bot.pathfinder = { stop: () => {} }
    f.bot.clearControlStates = () => {}
    let craftCount = 0
    f.bot.craft = async (recipe, count) => {
      craftCount = count
      f.setInventory([f.make('stick', 8)])
      f.bot._client.emit('set_slot', { windowId: 0, slot: 0, item: Item.toNotch(f.make('stick', recipe.result.count)) })
      await f.bot.clickWindow(0, 0, 0)
      const items = Array.from({ length: 46 }, () => Item.toNotch(null))
      items[9] = Item.toNotch(f.getInventory()[0])
      f.bot._client.emit('window_items', { windowId: 0, items })
      f.bot._client.emit('set_cursor_item', { contents: Item.toNotch(null) })
    }
    f.config.craft.confirmTimeoutMs = 60
    f.config.craft.settleMs = 5
    f.executor = createInventoryExecutor(f.bot, f.catalog, f.config, f.warehouse)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 8 })
    assert.equal(result.status, 'complete')
    assert.equal(craftCount, 2)
    assert.equal(f.db.getBalance('alice', planks.itemKey), 0)
    const sticks = f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0]
    assert.equal(sticks.amount, 8)
    assert.equal(f.stored.get(sticks.itemKey).count, 8)
    assert.deepEqual(f.getInventory(), [])
    assert.deepEqual(controller.ledger.pending(), [])
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_reservations').get().n, 0)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_consume'").get().n, 1)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_produce'").get().n, 1)
  } finally { f.db.close() }
})

test('initial craft journal records the physical baseline before navigation', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const planks = f.seed('alice', 'oak_planks', 2)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    let observed
    f.warehouse.goHomeIfAway = async () => {
      observed ||= controller.ledger.pending()[0]
      throw new Error('navigation interrupted')
    }
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /navigation interrupted/)
    assert.equal(observed.phase, 'ready')
    assert.deepEqual(observed.data.physicalTotals.map(item => [item.itemKey, item.amount]), [[planks.itemKey, 2]])
  } finally { f.db.close() }
})

test('a partial withdrawal is returned without creating a new deposit balance', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    f.stored.get(plank.itemKey).count = 1
    f.warehouse.refreshChestSnapshot()
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice', username: 'Alice' }, item: 'stick', quantity: 4 }), /原料|material/)
    // 余额跟着实物走：桶里实际只有 1 个；取走又退回的那一个不会多出一份额外余额。
    assert.equal(f.db.getBalance('alice', plank.itemKey), 1)
    assert.equal(f.stored.get(plank.itemKey).count, 1)
    assert.deepEqual(f.getInventory(), [])
    assert.deepEqual(controller.ledger.pending(), [])
  } finally { f.db.close() }
})

test('multi-step recipes keep intermediates reserved and return surplus output to the owner', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const log = f.seed('alice', 'oak_log', 1)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    const run = f.executor.execute
    let batches = 0
    f.executor.execute = async args => {
      batches++
      assert.equal(controller.ledger.pending().length, 1)
      assert.ok(controller.ledger.listCraftReservations(controller.ledger.pending()[0].id).length)
      // 新行为（2026-11-22 拆锁）：无 bot 上下文的裸 adjustBalance 放行；
      // 在途机器人的机器人锁（botId 命中 pending 记录）才会拦截。
      assert.doesNotThrow(() => f.db.adjustBalance('alice', log.itemKey, 1))
      return run(args)
    }
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 5 })
    assert.equal(result.status, 'complete')
    // Two steps (log→planks 1 trigger, planks→stick 2 triggers) but batching
    // merges each step's triggers into one batch: 2 batches total.
    assert.equal(batches, 2)
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 8)
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:oak_planks').length, 0)
    assert.deepEqual(controller.ledger.pending(), [])
  } finally { f.db.close() }
})

test('requested quantity is crafted on top of existing finished items', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 4)
    const sticks = f.seed('alice', 'stick', 2)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    // 6 requested with 2 already stored: forceCraft crafts the full 6.
    // The graph's cheapest stick recipe yields 4 per trigger (2 planks),
    // so two triggers cover 6: 2 existing + 8 crafted = 10 final.
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 6 })
    assert.equal(f.db.getBalance('alice', sticks.itemKey), 10)
    assert.equal(f.stored.get(sticks.itemKey).count, 10)
    await assertOrdinaryPickup(f, result, 8)
  } finally { f.db.close() }
})

test('stock and owner authorization are rechecked when the queued task starts', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    const request = { actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }
    assert.equal(planToCraftCommand({ ...request, available: { oak_planks: 2 }, config: f.config }).ok, true)
    const controller = new CraftController({ ...f, botId: 'bot-a', validateOwner: () => { throw new Error('member removed') } })
    await assert.rejects(controller.run(request), /member removed/)
    controller.validateOwner = () => {}
    f.db.adjustBalance('alice', plank.itemKey, -2)
    await assert.rejects(controller.run(request), /原料|配方/)
    assert.deepEqual(controller.ledger.pending(), [])
    assert.deepEqual(f.getInventory(), [])
  } finally { f.db.close() }
})

test('quota checks every trigger including temporary peak before consuming all inputs', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 64)
    const controller = new CraftController({ ...f, botId: 'bot-a', quota: () => ({ quotaSlots: 2 }) })
    f.seed('alice', 'oak_planks', 16)
    const plan = planToCraftCommand({ item: 'stick', quantity: 160, available: { oak_planks: 80 }, config: f.config }).plan
    assert.throws(() => controller.checkQuota({ uuid: 'alice' }, plan), /额度/)
  } finally { f.db.close() }
})

test('quota includes returned containers as well as the main craft output', () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'honey_bottle', 64)
    const controller = new CraftController({ ...f, botId: 'bot-a', quota: () => ({ quotaSlots: 5 }) })
    const plan = { inventoryUses: [{ name: 'honey_bottle', quantity: 4 }], craftSteps: [{ times: 1, inputs: [{ names: ['honey_bottle'], count: 4 }],
      result: { name: 'honey_block', count: 1 }, outputs: [{ name: 'honey_block', count: 1 }, { name: 'glass_bottle', count: 4 }] }] }
    assert.throws(() => controller.checkQuota({ uuid: 'alice' }, plan), /额度/)
  } finally { f.db.close() }
})

test('full warehouse keeps settled outputs reserved and never issues a second deposit credit', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    const plank = f.seed('alice', 'oak_planks', 2)
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async () => ({ stopReason: 'full' })
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /空间不足/)
    assert.equal(f.db.getBalance('alice', plank.itemKey), 0)
    const stickKey = f.catalog.fromPrismarineItem(f.make('stick', 1)).itemKey
    // 成品还在机器人手上：确认只记预留、不记余额，仓库里没有可取的木棍。
    assert.equal(f.db.getBalance('alice', stickKey), 0)
    const operation = controller.ledger.pending()[0]
    assert.equal(controller.ledger.listCraftReservations(operation.id).find(row => row.itemKey === stickKey).amount, 4)
    assert.equal(controller.ledger.pending().length, 1)
    assert.equal(controller.ledger.getCraftAvailableItems('alice').length, 0)
    // 新行为（2026-11-22 拆锁）：裸 adjustBalance 放行；产出由预留行
    //（getCraftAvailableItems=0 可见）保护而非全局锁。
    assert.doesNotThrow(() => f.db.adjustBalance('bob', stickKey, 1))
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_produce'").get().n, 1)
    // 仓库腾出空间后恢复：木棍回库只记一次余额，也不会再记一笔产出。
    f.warehouse.depositAllPossible = deposit
    const recovery = await controller.recover()
    assert.equal(recovery.status, 'resumable')
    const result = await controller.resume(recovery.operationId)
    assert.equal(result.status, 'complete')
    assert.equal(f.db.getBalance('alice', stickKey), 4)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_produce'").get().n, 1)
    await assertOrdinaryPickup(f, result)
  } finally { f.db.close() }
})

test('cancel after a confirmed batch returns that output and releases only safely stored reservations', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 8)
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    // 8 sticks = 2 triggers = one batch (4 planks withdrawn at once).
    // The cancel fires after the only batch confirmed and stored, so the run
    // has no remaining work to abort: it completes with the full output.
    const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 8,
      onProgress: () => controller.cancel('cancel test') })
    assert.equal(result.status, 'complete')
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 8)
    // 8 planks seeded, 4 consumed by the single batch: 4 remain in stock.
    assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:oak_planks')[0].amount, 4)
    assert.deepEqual(f.getInventory(), [])
    assert.deepEqual(controller.ledger.pending(), [])
  } finally { f.db.close() }
})

test('cancel between batches keeps confirmed progress resumable', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 4)
    let controller
    let cancelAfterDeposit = true
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async (...args) => {
      const result = await deposit(...args)
      if (cancelAfterDeposit) {
        cancelAfterDeposit = false
        controller.cancel('cancel test')
      }
      return result
    }
    controller = new CraftController({ ...f, botId: 'bot-a' })
    // Force one trigger per batch so cancellation lands between two batches.
    const original = controller.maxTriggersPerBatch.bind(controller)
    controller.maxTriggersPerBatch = () => 1
    try {
      await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 8 }), /cancel test/)
      assert.deepEqual(f.getInventory(), [])
      const recovered = await controller.recover()
      assert.equal(recovered.status, 'resumable')
      assert.deepEqual(controller.ledger.get(recovered.operationId).data.progress, { stepIndex: 0, nextTrigger: 1 })
      const result = await controller.resume(recovered.operationId)
      assert.equal(result.status, 'complete')
      assert.equal(result.operationId, recovered.operationId)
      assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, 8)
      assert.deepEqual(controller.ledger.pending(), [])
    } finally {
      controller.maxTriggersPerBatch = original
    }
  } finally { f.db.close() }
})

test('cursor residue after an otherwise complete deposit keeps the craft journal and reservations', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async () => {
      const result = await deposit()
      f.bot.inventory.selectedItem = f.make('stick', 1)
      return result
    }
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /残留/)
    assert.equal(controller.ledger.pending().length, 1)
    assert.equal(controller.ledger.pending()[0].phase, 'recovery_required')
    assert.equal(controller.ledger.listCraftReservations(controller.ledger.pending()[0].id)[0].amount, 4)
  } finally { f.db.close() }
})

module.exports = { fixture }

test('partial return resumes from server snapshots without crediting settled products twice', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const deposit = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async () => {
      const item = f.getInventory()[0]
      const key = f.catalog.fromPrismarineItem(item).itemKey
      f.stored.set(key, f.make('stick', 2))
      f.setInventory([f.make('stick', 2)])
      // 先落地的 2 个记在合成主人名下。
      f.refresh({ cause: 'return', owner: 'alice' })
      return { deposited: [{ ...f.catalog.fromPrismarineItem(item), amount: 2 }], stopReason: '' }
    }
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /空间不足/)
    f.warehouse.depositAllPossible = deposit
    const recovery = await controller.recover()
    assert.equal(recovery.status, 'resumable')
    await controller.resume(recovery.operationId)
    assert.equal((await controller.recover()).status, 'empty')
    const sticks = f.db.getOwnerBalances('alice').find(item => item.itemId === 'minecraft:stick')
    assert.equal(sticks.amount, 4)
    assert.equal(f.stored.get(sticks.itemKey).count, 4)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='craft_produce'").get().n, 1)
    assert.deepEqual(controller.ledger.pending(), [])
  } finally { f.db.close() }
})

test('unexplained loss cannot release reservations or turn into a successful recovery', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.warehouse.depositAllPossible = async () => {}
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /空间不足/)
    // Backpack holds 3 sticks: neither the raw inputs nor the full conversion.
    // The deposit is a no-op here (depositAllPossible stubbed empty), so the
    // recovery cannot park them and must refuse with leftovers; the journal
    // and reservations survive for the audit.
    f.setInventory([f.make('stick', 3)])
    await assert.rejects(controller.recover(), /空间不足|实物与记录不一致|人工核对/)
    assert.equal(controller.ledger.pending().length, 1)
    // 成品从未落库：账面没有木棍，只有本单的预留行记着这 4 个。
    const stickKey = f.catalog.fromPrismarineItem(f.make('stick', 1)).itemKey
    assert.equal(f.db.getBalance('alice', stickKey), 0)
    assert.equal(controller.ledger.listCraftReservations(controller.ledger.pending()[0].id)[0].amount, 4)
  } finally { f.db.close() }
})

test('recovery holds a cancellable lease until an outstanding deposit has drained', async () => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture()
  try {
    // A full warehouse leaves the crafted sticks stranded, so recovery
    // first tries depositing them; block mid-deposit to exercise the lease.
    f.seed('alice', 'oak_planks', 2)
    f.warehouse.depositAllPossible = async () => ({ stopReason: 'full' })
    const controller = new CraftController({ ...f, botId: 'bot-a' })
    await assert.rejects(controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 }), /空间不足/)
    let release, entered
    const waiting = new Promise(resolve => { entered = resolve })
    const blocked = f.warehouse.depositAllPossible
    f.warehouse.depositAllPossible = async (...args) => {
      entered()
      await new Promise(resolve => { release = resolve })
      return blocked(...args)
    }
    const recovering = controller.recover()
    recovering.catch(() => {})
    await waiting
    assert.equal(controller.isBusy(), true)
    await assert.rejects(controller.recover(), /旧合成操作/)
    controller.cancel('recovery death test')
    release()
    await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(controller.isBusy(), false)
    assert.equal(controller.ledger.pending().length, 1)
    // The failed deposit left the crafted sticks in the backpack (1 stack).
    assert.equal(f.getInventory().length, 1)
    assert.equal(f.getInventory()[0].count, 4)
  } finally { f.db.close() }
})

for (const resumed of [false, true]) {
  for (const inventoryFull of [false, true]) {
    test(`${resumed ? 'resumed' : 'new'} craft distinguishes ${inventoryFull ? 'inventory full' : 'other withdrawal shortage'} and preserves recovery`, async () => {
      const { CraftController } = require('../../src/craft/controller')
      const f = fixture()
      try {
        const plank = f.seed('alice', 'oak_planks', resumed ? 4 : 2)
        const controller = new CraftController({ ...f, botId: 'bot-a' })
        const request = { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: resumed ? 8 : 4 }
        let operationId
        let executions = 0
        const execute = f.executor.execute
        f.executor.execute = async args => { executions++; return execute(args) }
        if (resumed) {
          controller.maxTriggersPerBatch = () => 1
          await assert.rejects(controller.run({ ...request, onProgress: () => controller.cancel('death between batches') }), /death between batches/)
          const recovered = await controller.recover()
          assert.equal(recovered.status, 'resumable')
          operationId = recovered.operationId
        }
        const withdraw = f.warehouse.withdrawAllocationsLocked
        f.warehouse.withdrawAllocationsLocked = async allocations => {
          const result = await withdraw(allocations.map(item => ({ ...item, amount: item.amount - 1 })))
          return { ...result, missing: allocations.map(item => ({ ...item, amount: 1, inventoryFull })) }
        }
        const attemptsBefore = executions
        const attempt = resumed ? controller.resume(operationId) : controller.run(request)
        if (resumed) {
          await assert.rejects(attempt, inventoryFull ? /合成取料时机器人背包已满，本批原料未取齐/ : /仓库原料取出失败或不足/)
        } else {
          const recovered = await attempt
          assert.equal(recovered.status, 'resumable')
          operationId = recovered.operationId
        }
        assert.equal(executions, attemptsBefore, 'incomplete inputs must never reach the executor')
        assert.equal(controller.isBusy(), false)
        if (resumed) {
          const pending = controller.ledger.pending('bot-a')
          assert.equal(pending.length, 1, 'resume retains its durable recovery evidence')
          assert.equal(pending[0].id, operationId)
          assert.deepEqual(pending[0].data.progress, { stepIndex: 0, nextTrigger: 1 })
          const recovered = await controller.recover()
          assert.equal(recovered.status, 'resumable')
          assert.equal(recovered.operationId, operationId)
        } else {
          const pending = controller.ledger.pending('bot-a')
          assert.equal(pending.length, 1, 'proven unchanged ingredients retain the original order for continuation')
          assert.equal(pending[0].id, operationId)
          assert.deepEqual(pending[0].data.progress, { stepIndex: 0, nextTrigger: 0 })
        }
        assert.deepEqual(f.getInventory(), [])
        assert.equal(f.db.getBalance('alice', plank.itemKey), 2)
        assert.equal(f.stored.get(plank.itemKey).count, 2)
        f.warehouse.withdrawAllocationsLocked = withdraw
        const finished = await controller.resume(operationId)
        assert.equal(finished.status, 'complete')
        assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, request.quantity)
        assert.equal(controller.ledger.pending('bot-a').length, 0)
        assert.equal(controller.ledger.listCraftReservations(finished.operationId).length, 0)
      } finally { f.db.close() }
    })
  }

  test(`${resumed ? 'resumed' : 'new'} craft accepts exact live inputs despite stale inventory-full metadata`, async () => {
    const { CraftController } = require('../../src/craft/controller')
    const f = fixture()
    try {
      f.seed('alice', 'oak_planks', resumed ? 4 : 2)
      const controller = new CraftController({ ...f, botId: 'bot-a' })
      const request = { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity: resumed ? 8 : 4 }
      let operationId
      if (resumed) {
        controller.maxTriggersPerBatch = () => 1
        await assert.rejects(controller.run({ ...request, onProgress: () => controller.cancel('death between batches') }), /death between batches/)
        operationId = (await controller.recover()).operationId
      }
      const withdraw = f.warehouse.withdrawAllocationsLocked
      f.warehouse.withdrawAllocationsLocked = async allocations => ({
        ...await withdraw(allocations),
        missing: allocations.map(item => ({ ...item, amount: 1, inventoryFull: true }))
      })
      const result = resumed ? await controller.resume(operationId) : await controller.run(request)
      assert.equal(result.status, 'complete')
      assert.equal(f.db.getOwnerItemsByItemId('alice', 'minecraft:stick')[0].amount, request.quantity)
      assert.deepEqual(f.getInventory(), [])
      assert.equal(controller.ledger.pending('bot-a').length, 0)
    } finally { f.db.close() }
  })
}

test('最终交货不能用外仓、无着账、他单预留或旧存量冒充本单可以取出的成品', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const f = fixture(); t.after(() => f.db.close())
  f.seed('alice', 'oak_planks', 2)
  const controller = new CraftController({ ...f, botId: 'bot-a' })
  const finish = controller.ledger.completeDelivery.bind(controller.ledger)
  let checks = 0
  controller.ledger.completeDelivery = id => {
    const item = f.catalog.fromPrismarineItem(f.make('stick', 4))
    const db = f.db.db
    const cases = [
      () => db.prepare("UPDATE slot_ledger SET owner_uuid='bob' WHERE item_key=?").run(item.itemKey),
      () => { db.prepare('DELETE FROM slot_ledger WHERE item_key=?').run(item.itemKey); f.db.addBalanceItems('alice', [item]) },
      () => db.prepare("INSERT INTO inventory_reservations(reservation_id,owner_uuid,item_key,amount) VALUES('other','alice',?,1)").run(item.itemKey),
      () => db.prepare('DELETE FROM chest_slots WHERE item_key=?').run(item.itemKey),
      () => db.prepare("UPDATE craft_batches SET produced_json='[]' WHERE operation_id=?").run(id),
      () => f.db.markSlotLedgerPending('0,64,0', { cause: 'craft' }, 'bot-a')
    ]
    for (const disturb of cases) {
      db.exec('SAVEPOINT delivery_case')
      try {
        disturb()
        assert.throws(() => finish(id), /交货数量|待确认回库/)
        assert.ok(controller.ledger.pending().some(order => order.id === id))
        checks++
      } finally { db.exec('ROLLBACK TO delivery_case; RELEASE delivery_case') }
    }
    return finish(id)
  }
  const result = await controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 4 })
  assert.equal(checks, 6)
  await assertOrdinaryPickup(f, result)
})

test('split order reserves disjoint inputs and releases all products before the original receiver returns', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const { createGroup, dispatchGroups, reportGroups } = require('../../src/craft/groups')
  const f = fixture()
  t.after(() => f.db.close())
  f.seed('alice', 'oak_planks', 66)
  const c = new CraftController({ ...f, botId: 'worker' })
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  const target = { name: 'stick', quantity: 129 }
  const original = planToCraftCommand({ item: target.name, quantity: target.quantity, available: c.availableStock(owner.uuid),
    config: f.config, forceCraft: true })
  const scheduled = []
  const sent = []
  const { BotTaskPool } = require('../../src/taskPool')
  const pool = new BotTaskPool()
  for (let i = 0; i < 4; i++) pool.register({ ready: true })
  const s = { ...f, ready: true, botId: 'receiver', taskPool: pool, getCraftController: () => c, craftLedger: () => c.ledger,
    msg: (_user, msg) => sent.push(msg), enqueueTask: (_user, _type, run) => new Promise(resolve => scheduled.push(() => run({
      runCraftCommand: request => c.run({ actor: request.player, owner, item: target.name,
        quantity: request.target.quantity, part: request.part })
    }).then(resolve))) }
  const group = createGroup(s, { owner, target, player: 'Alice' }, original)
  assert.equal(group.count, 2)
  assert.equal(c.availableStock('alice').oak_planks || 0, 0)
  dispatchGroups(s)
  dispatchGroups(s)
  assert.equal(scheduled.length, 2)
  await scheduled[0]()
  reportGroups(s)
  assert.equal(sent.length, 0)
  assert.equal(c.availableStock('alice').stick || 0, 0)
  s.ready = false
  await scheduled[1]()
  reportGroups({ ...s, botId: 'worker' })
  assert.equal(c.availableStock('alice').stick, 132)
  assert.equal(sent.length, 0)
  reportGroups(s)
  reportGroups(s)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /合成完成.*129.*新增 132/)
  const receipt = f.db.db.prepare('SELECT SUM(p.produced) AS producedAmount, g.deliverable AS availableAmount FROM craft_parts p JOIN craft_groups g ON p.group_id=g.id WHERE g.id=?').get(group.groupId)
  await assertOrdinaryPickup(f, { target, ...receipt }, 132)
})

test('split delivery waits for a sibling still returning its reserved output', async t => {
  const { CraftController } = require('../../src/craft/controller')
  const { createGroup, reportGroups } = require('../../src/craft/groups')
  const f = fixture(); t.after(() => f.db.close())
  const log = f.seed('alice', 'oak_log', 50)
  const c = new CraftController({ ...f, botId: 'worker-a' })
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal' }
  const target = { name: 'oak_planks', quantity: 197 }
  const planned = planToCraftCommand({ item: target.name, quantity: target.quantity,
    available: c.availableStock(owner.uuid), config: f.config, forceCraft: true })
  const sent = []
  const service = { ...f, botId: 'receiver', taskPool: { scheduledCraftParts: new Set(), craftLimit: () => 2 },
    getCraftController: () => c, craftLedger: () => c.ledger, msg: (_user, message) => sent.push(message) }
  const group = createGroup(service, { owner, target, player: 'Alice' }, planned)
  const [first, peer] = f.db.db.prepare('SELECT * FROM craft_parts WHERE group_id=? ORDER BY rowid').all(group.groupId)
  const finish = c.ledger.completeDelivery.bind(c.ledger)
  let attempts = 0
  let peerReturned = false
  c.ledger.completeDelivery = id => {
    if (++attempts === 1) {
      const command = JSON.parse(peer.command_json)
      c.ledger.begin({ id: peer.id, preReserved: true, botId: 'worker-b', owner, actor: 'Alice',
        target: command.target, allocations: JSON.parse(peer.allocations_json), data: { held: [], pending: null } })
      const consumed = [{ ...log, amount: 25 }]
      const produced = [{ ...f.catalog.fromPrismarineItem(f.make('oak_planks', 100)), amount: 100 }]
      f.stored.get(log.itemKey).count -= 25
      f.refresh({ cause: 'withdraw', takes: [{ slot: 0, ownerUuid: owner.uuid, itemKey: log.itemKey, amount: 25 }] })
      c.ledger.checkpoint(peer.id, 'crafting', { held: consumed,
        pending: { stepId: 'peer-batch', before: consumed, expectedConsumed: consumed, expectedProduced: produced } })
      c.ledger.confirm(peer.id, 'peer-batch', consumed, produced, { held: produced, after: produced })
      assert.equal(c.ledger.deliverableStock(owner.uuid, produced[0].itemKey, id), 0)
      assert.throws(() => finish(id), /已定位且可交付 0/)
      setImmediate(() => {
        f.addToStored(f.make('oak_planks', 100), 100)
        f.refresh({ cause: 'craft', owner: owner.uuid })
        c.ledger.checkpoint(peer.id, 'ready', { held: [], pending: null })
        finish(peer.id)
        peerReturned = true
      })
    }
    return finish(id)
  }
  const result = await c.run({ actor: 'Alice', owner, item: target.name, quantity: 100,
    part: { id: first.id, command: JSON.parse(first.command_json), allocations: JSON.parse(first.allocations_json) } })
  assert.equal(result.status, 'complete')
  assert.equal(peerReturned, true)
  assert.equal(attempts, 2)
  reportGroups(service)
  assert.equal(sent.length, 1)
  assert.match(sent[0], /合成完成.*197.*新增 200/)
  assert.equal(c.availableStock(owner.uuid).oak_planks, 200)
  assert.deepEqual(c.ledger.pending(), [])
})
