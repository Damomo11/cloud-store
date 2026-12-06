'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const { planToCraftCommand, getSharedGraph } = require('../../src/craft')
const { DEFAULT_CONFIG } = require('../../src/config')

function fixture (t) {
  const config = structuredClone(DEFAULT_CONFIG)
  const catalog = new ItemCatalog(config.server.version)
  const Item = require('prismarine-item')(catalog.mcData)
  const make = (name, count = 1) => new Item(catalog.mcData.itemsByName[name].id, count)
  const db = new StoreDb(':memory:', config)
  db.setCatalog(catalog)
  t.after(() => db.close())
  const loose = (owner, name, amount) => {
    const value = catalog.fromPrismarineItem(make(name, amount))
    db.addBalanceItems(owner, [value])
    return value
  }
  const shell = (contents, color = 'blue') => {
    const value = make(`${color}_shulker_box`)
    value.components = [{ type: 'container', data: { contents: Object.entries(contents).flatMap(([name, amount]) => {
      const slots = []
      while (amount > 0) { const n = Math.min(64, amount); slots.push(Item.toNotch(make(name, n))); amount -= n }
      return slots
    }) } }]
    return catalog.fromPrismarineItem(value)
  }
  let boxIndex = 0
  // 格子账下余额跟着实物走：盒子放进这位主人名下的木桶格子，由格子账记到主人名下。
  // replacing：放回的是拆过的盒子，落在原来源盒的格子里。
  const land = (owner, row, { replacing = null } = {}) => {
    const chestId = replacing
      ? db.listChestSlots().find(slot => slot.itemKey === replacing.itemKey).chestId
      : `${boxIndex++},64,0`
    const [x, y, z] = chestId.split(',').map(Number)
    db.upsertChest({ chestId, x, y, z, blockName: 'barrel' })
    db.replaceChestSlots(chestId, [{ ...row, slot: 0 }], { cause: 'deposit', owner, takeKeys: replacing ? [replacing.itemKey] : [] })
    return row
  }
  const box = (owner, contents, color) => land(owner, shell(contents, color))
  return { db, catalog, config, loose, box, shell, land, make }
}

test('craft snapshots include owned unreserved box contents without exposing them to loose-only packing', t => {
  const f = fixture(t)
  const own = f.box('alice', { prismarine_shard: 512, ink_sac: 64 })
  f.box('other', { prismarine_shard: 1024 }, 'red')
  f.loose('alice', 'prismarine_shard', 8)
  const before = f.db.getLedgerTotals()
  assert.equal(f.db.getCraftAvailableItems('alice').filter(r => r.itemId === 'minecraft:prismarine_shard').reduce((n, r) => n + r.amount, 0), 8)
  const rows = f.db.getCraftAvailableRows('alice')
  assert.equal(rows.filter(r => r.itemId === 'minecraft:prismarine_shard').reduce((n, r) => n + r.amount, 0), 520)
  assert.equal(rows.some(r => r.itemKey === own.itemKey), false, 'a filled shell cannot also be consumed as a recipe input')
  assert.deepEqual(f.db.getLedgerTotals(), before, 'preview must not unpack or change balances')
  assert.equal(f.db.db.prepare("SELECT name FROM sqlite_master WHERE name='craft_operations'").get(), undefined)
  f.db.reserveInventory('other-task', [{ ownerUuid: 'alice', itemKey: own.itemKey, amount: 1 }])
  assert.equal(f.db.getCraftAvailableRows('alice').some(r => r.withdrawMode === 'shulker_extract'), false)
})

test('mixed ingredients reserve their shared source box once and retain it after partial extraction', t => {
  const f = fixture(t)
  const source = f.box('alice', { prismarine_shard: 512, ink_sac: 64 })
  const ledger = new CraftLedger(f.db)
  const controller = new CraftController({ ...f, bot: {}, warehouse: {}, executor: {}, ledger, botId: 'bot-a' })
  const allocations = controller.allocate([{ name: 'prismarine_shard', quantity: 256 }, { name: 'ink_sac', quantity: 32 }], ledger.getCraftAvailableRows('alice'))
  ledger.begin({ id: 'craft:boxed', botId: 'bot-a', owner: { uuid: 'alice' }, allocations })
  assert.deepEqual(ledger.listCraftReservations('craft:boxed').map(r => [r.itemKey, r.amount]), [[source.itemKey, 1]])
  assert.equal(ledger.getCraftAvailableRows('alice').length, 0)
  const remaining = f.shell({ prismarine_shard: 256, ink_sac: 64 })
  const shard = f.catalog.fromPrismarineItem(f.make('prismarine_shard', 256))
  // 旧盒离桶、拆后的余盒放回原格，是实物搬运：余盒记到主人名下。
  f.land('alice', remaining, { replacing: source })
  f.db.applyShulkerExtraction('alice', source.itemKey, remaining, [shard], '', '', { reservationId: 'craft:boxed', sourceBox: true })
  const reserved = ledger.getReservedCraftRows(ledger.get('craft:boxed'))
  assert.equal(reserved.filter(r => r.itemId === shard.itemId).reduce((n, r) => n + r.amount, 0), 512)
  assert.equal(reserved.find(r => r.itemId === 'minecraft:ink_sac').sourceShulkerItemKey, remaining.itemKey)
  assert.equal(ledger.getCraftAvailableRows('alice').length, 0)
  ledger.finish('craft:boxed', 'failed')
  assert.equal(ledger.getCraftAvailableRows('alice').some(r => r.sourceShulkerItemKey === remaining.itemKey), true)
})

test('crafting preserves the owner quick-extraction switch', t => {
  const f = fixture(t)
  f.box('alice', { prismarine_shard: 512 })
  f.db.setQuickShulkerExtractionEnabled('alice', false)
  assert.equal(new CraftLedger(f.db).getCraftAvailableRows('alice').some(row => row.withdrawMode === 'shulker_extract'), false)
  f.db.setQuickShulkerExtractionEnabled('alice', true)
  assert.equal(new CraftLedger(f.db).getCraftAvailableRows('alice').some(row => row.withdrawMode === 'shulker_extract'), true)
})

test('dark prismarine recursively makes missing black dye from owned boxed ink sacs', t => {
  const f = fixture(t)
  f.box('alice', { prismarine_shard: 512, ink_sac: 64 })
  const ledger = new CraftLedger(f.db)
  const available = Object.fromEntries(ledger.getCraftAvailableRows('alice').map(r => [r.itemId.replace('minecraft:', ''), r.amount]))
  const result = planToCraftCommand({ item: 'dark_prismarine', quantity: 64, available, config: f.config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.command.craftSteps.map(s => [s.result.name, s.times]), [['black_dye', 64], ['dark_prismarine', 64]])
  assert.deepEqual(result.command.inventoryUses, [{ name: 'ink_sac', quantity: 64 }, { name: 'prismarine_shard', quantity: 512 }])
})

test('an invalid extraction baseline rolls back balances and both source/input reservations atomically', t => {
  const f = fixture(t)
  const source = f.box('alice', { ink_sac: 64 })
  const changed = f.box('temporary', { ink_sac: 32 })
  const ink = f.catalog.fromPrismarineItem(f.make('ink_sac', 32))
  const ledger = new CraftLedger(f.db)
  const controller = new CraftController({ ...f, bot: {}, warehouse: {}, executor: {}, ledger, botId: 'bot-a' })
  const allocations = controller.allocate([{ name: 'ink_sac', quantity: 32 }], ledger.getCraftAvailableRows('alice'))
  ledger.begin({ id: 'craft:invalid-baseline', botId: 'bot-a', owner: { uuid: 'alice' }, allocations,
    data: { held: [], pending: null, stepIndex: 0, physicalTotals: [] } })
  assert.throws(() => f.db.applyShulkerExtraction('alice', source.itemKey, changed, [ink], '', '',
    { reservationId: 'craft:invalid-baseline', sourceBox: true }), /baseline/)
  assert.equal(f.db.getBalance('alice', source.itemKey), 1)
  assert.equal(f.db.getBalance('alice', changed.itemKey), 0)
  assert.equal(f.db.getBalance('alice', ink.itemKey), 0)
  assert.deepEqual(ledger.listCraftReservations('craft:invalid-baseline').map(r => [r.itemKey, r.amount]), [[source.itemKey, 1]])
})

test('black dye combines available ink sacs and wither roses when neither alone covers the order', t => {
  const f = fixture(t)
  const result = planToCraftCommand({ item: 'dark_prismarine', quantity: 64,
    available: { prismarine_shard: 512, ink_sac: 32, wither_rose: 32 }, config: f.config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.equal(result.plan.collectGaps.length, 0)
  assert.equal(result.plan.unreachable.length, 0)
  assert.deepEqual(result.command.inventoryUses, [{ name: 'ink_sac', quantity: 32 }, { name: 'prismarine_shard', quantity: 512 }, { name: 'wither_rose', quantity: 32 }])
})

for (const [target, quantity, contents] of [
  ['nether_brick_slab', 6, { nether_bricks: 3 }],
  ['sticky_piston', 1, { slime_ball: 1, piston: 1 }],
  ['tnt', 1, { gunpowder: 5, sand: 4 }],
  ['sea_lantern', 1, { prismarine_shard: 4, prismarine_crystals: 5 }],
  ['glowstone', 1, { glowstone_dust: 4 }],
  ['quartz_stairs', 4, { quartz: 24 }],
  ['magma_cream', 1, { slime_ball: 1, blaze_rod: 1 }]
]) test(`boxed collection-excluded materials remain valid crafting inputs: ${target}`, t => {
  const f = fixture(t)
  f.box('alice', contents)
  const rows = new CraftLedger(f.db).getCraftAvailableRows('alice')
  const available = Object.fromEntries(rows.map(r => [r.itemId.replace('minecraft:', ''), r.amount]))
  const result = planToCraftCommand({ item: target, quantity, available, config: f.config, forceCraft: true })
  assert.equal(result.ok, true)
  assert.deepEqual(result.plan.collectGaps, [])
  assert.deepEqual(result.plan.unreachable, [])
})

test('shortage preview includes boxed chains but excludes shells already assigned to a pickup', t => {
  const f = fixture(t)
  const source = f.box('alice', { prismarine_shard: 512, ink_sac: 64 })
  const Service = require('../../src/service')
  const request = [{ itemId: 'minecraft:dark_prismarine', displayName: '暗海晶石', amount: 64, requestIndex: 0 }]
  f.craftAvailableRows = ownerUuid => f.db.getCraftAvailableRows(ownerUuid)
  f.buildShortageCraftStock = Service.prototype.buildShortageCraftStock
  const plan = allocations => Service.prototype.buildShortageCraftPlan.call(f, { uuid: 'alice' }, request, allocations)
  assert.equal(plan([]).craft[0].status, 'planned')
  assert.notEqual(plan([{ ...source, ownerUuid: 'alice', amount: 1 }]).craft[0].status, 'planned')
  const shard = f.catalog.fromPrismarineItem(f.make('prismarine_shard', 1))
  assert.notEqual(plan([{ ...shard, ownerUuid: 'alice', amount: 1, withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: source.itemKey, reservationAmount: 1 }]).craft[0].status, 'planned')
  assert.equal(f.db.db.prepare("SELECT name FROM sqlite_master WHERE name='craft_operations'").get(), undefined)
})

test('pickup preview counts a shared mixed source box once and leaves the other box available', t => {
  const f = fixture(t)
  const source = f.box('alice', { prismarine_shard: 512, ink_sac: 64 })
  f.db.addBalanceItems('alice', [{ ...source, amount: 1 }])
  f.db.db.prepare('UPDATE chest_slots SET amount = 2 WHERE item_key = ?').run(source.itemKey)
  const Service = require('../../src/service')
  f.craftAvailableRows = ownerUuid => f.db.getCraftAvailableRows(ownerUuid)
  f.buildShortageCraftStock = Service.prototype.buildShortageCraftStock
  const allocations = ['prismarine_shard', 'ink_sac'].map(name => ({
    ...f.catalog.fromPrismarineItem(f.make(name)), ownerUuid: 'alice', amount: 1,
    withdrawMode: 'shulker_extract', sourceShulkerItemKey: source.itemKey,
    sourceBoxCount: 1, reservationAmount: 1
  }))
  const result = Service.prototype.buildShortageCraftPlan.call(f, { uuid: 'alice' }, [{
    itemId: 'minecraft:dark_prismarine', displayName: '暗海晶石', amount: 64, requestIndex: 0
  }], allocations)
  assert.equal(result.craft[0].status, 'planned')
})

test('every live crafting result can be planned from one recipe worth of its actual ingredients', () => {
  const blocked = []
  for (const version of ['1.21.11', '26.1']) {
    const graph = getSharedGraph(version)
    for (const name of graph.producibleItems()) {
      const possible = graph.getRecipesFor(name).some(recipe => {
        const available = {}
        for (const input of recipe.inputs) available[input.names[0]] = (available[input.names[0]] || 0) + input.count
        const seed = recipe.inputs.filter(input => input.names[0] === name).reduce((n, input) => n + input.count, 0)
        return planToCraftCommand({ item: name, quantity: recipe.result.count - seed, available,
          config: { ...DEFAULT_CONFIG, server: { ...DEFAULT_CONFIG.server, version } }, forceCraft: true }).ok
      })
      if (!possible) blocked.push(`${version}:${name}`)
    }
  }
  assert.deepEqual(blocked, [])
})
