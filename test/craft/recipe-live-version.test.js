'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const ItemCatalog = require('../../src/itemCatalog')
const { createInventoryExecutor } = require('../../src/craft/inventory-executor')
const { planShortages } = require('../../src/shortagePlanner')
const { planToCraftCommand } = require('../../src/craft')

require('../../src/via').activate()

const registry = require('prismarine-registry')('26.3')
const Item = require('prismarine-item')(registry)
const catalog = new ItemCatalog('26.3', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })

test('wooden plank quotes, orders and live recipes agree on the exact log variant', () => {
  const config = { server: { version: '26.3' } }
  const item = 'mangrove_planks'
  const quantity = 24
  for (const available of [
    { mangrove_log: 2, stripped_mangrove_log: 65 },
    { mangrove_log: 2, stripped_mangrove_log: 4 },
    { mangrove_wood: 3, stripped_mangrove_wood: 3 }
  ]) {
    const quote = planShortages({ config, availableCraftStockByOwner: { vault: available },
      requests: [{ itemId: item, amount: quantity }] })
    const [entry] = quote.craft
    assert.equal(entry.status, 'planned')
    assert.equal(entry.ownerUuid, 'vault')
    const result = planToCraftCommand({ config, item, quantity, available, forceCraft: true, allowMixedPlanks: true })
    assert.equal(result.ok, true)
    assert.deepEqual(result.command.inventoryUses, entry.plan.inventoryUses)
    assert.deepEqual(result.command.craftSteps, entry.plan.craftSteps)
    const remaining = { ...available }
    let made = 0
    for (const step of result.command.craftSteps) {
      assert.equal(step.inputs.length, 1)
      const [input] = step.inputs[0].names
      assert.ok(remaining[input] >= step.times)
      remaining[input] -= step.times
      const stack = new Item(registry.itemsByName[input].id, step.times)
      const bot = { registry, inventory: { items: () => [stack] } }
      const batch = createInventoryExecutor(bot, catalog, config, {}).preview(step, step.times)
      assert.deepEqual(batch.expectedConsumed.map(row => [row.itemId, row.amount]), [['minecraft:' + input, step.times]])
      assert.deepEqual(batch.expectedProduced.map(row => [row.itemId, row.amount]), [['minecraft:mangrove_planks', 4 * step.times]])
      made += 4 * step.times
    }
    assert.equal(made, quantity)
  }
  const short = planToCraftCommand({ item, quantity, available: { stripped_mangrove_log: 5, stripped_oak_log: 64 }, config })
  assert.equal(short.reason, 'needs_collection')
})

test('plank variants keep species, recipe yields and the shared registry intact', () => {
  const { findCraftRecipes } = require('../../src/craft/live-recipes')
  for (const version of ['26.3', '1.21.11']) {
    const current = version === '26.3' ? registry : require('prismarine-registry')(version)
    const bot = { registry: current }
    if (version !== '26.3') require('mineflayer/lib/plugins/craft')(bot)
    for (const [species, input, count] of [['oak', 'stripped_oak_wood', 4], ['warped', 'stripped_warped_stem', 4],
      ['crimson', 'crimson_hyphae', 4], ['bamboo', 'stripped_bamboo_block', 2]]) {
      const name = species + '_planks'
      const id = current.itemsByName[name].id
      const before = JSON.stringify(current.recipes?.[id])
      const recipes = findCraftRecipes(bot, current, id, null)
      const recipe = recipes.find(r => r.ingredients?.[0].id === current.itemsByName[input].id)
      assert.ok(recipe, version + ' ' + input)
      assert.equal(recipe.result.count, count)
      assert.equal(recipe.delta.find(e => e.count < 0).id, current.itemsByName[input].id)
      assert.equal(JSON.stringify(current.recipes?.[id]), before)
      assert.equal(recipes.some(r => r.ingredients?.[0].id === current.itemsByName.mangrove_log.id), false)
    }
  }
})

function copyItem (value) {
  if (!value) return null
  const copy = new Item(value.type, value.count, value.metadata, value.nbt)
  if (value.components) copy.components = structuredClone(value.components)
  if (value.removedComponents) copy.removedComponents = structuredClone(value.removedComponents)
  return copy
}

test('26.3 selects piston recipes without replacing the legacy recipe table', () => {
  const legacyBot = { registry: require('prismarine-registry')('1.21.4') }
  const legacyPiston = legacyBot.registry.itemsByName.piston.id
  const table = { position: { x: 0, y: 64, z: 0 } }
  require('mineflayer/lib/plugins/craft')({ registry })
  require('mineflayer/lib/plugins/craft')(legacyBot)
  const originalRecipes = legacyBot.recipesAll(legacyPiston, null, table)
  assert.ok(originalRecipes.length)
  for (const [name, requiresTable, inputs] of [
    ['sticky_piston', false, { piston: 1, slime_ball: 1 }],
    ['piston', true, { cherry_planks: 3, cobblestone: 4, iron_ingot: 1, redstone: 1 }]
  ]) {
    const inventory = Object.entries(inputs).map(([input, count]) => new Item(registry.itemsByName[input].id, count))
    const bot = { registry, inventory: { items: () => inventory } }
    const executor = createInventoryExecutor(bot, catalog, { craft: { table: { x: 0, y: 64, z: 0 } } }, {})
    const step = {
      requiresTable,
      result: { name, count: 1 },
      inputs: Object.entries(inputs).map(([input, count]) => ({ names: [input], count }))
    }
    const result = executor.preview(step)
    assert.deepEqual(result.expectedProduced.map(item => [item.itemId, item.amount]), [[`minecraft:${name}`, 1]])
  }
  assert.deepEqual(legacyBot.recipesAll(legacyPiston, null, table), originalRecipes)
})

test('confirmed clicks follow the catalog switched after login', async () => {
  const previousRegistry = require('prismarine-registry')('1.21.11')
  const previousCatalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const inventory = require('prismarine-windows')('26.3').createWindow(0, 'minecraft:inventory', 'Inventory')
  inventory.updateSlot(9, new Item(registry.itemsByName.stick.id, 2))
  inventory.updateSlot(10, new Item(registry.itemsByName.stick.id, 3))
  const client = new EventEmitter()
  const bot = Object.assign(new EventEmitter(), {
    registry: previousRegistry,
    supportFeature: () => true,
    inventory,
    currentWindow: null,
    _client: client,
    moveSlotItem: async () => {}
  })
  let cursor = null
  client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    const clicked = inventory.slots[packet.slot]
    if (cursor) {
      const target = clicked && clicked.type === cursor.type ? copyItem(clicked) : null
      if (target) target.count += cursor.count
      inventory.updateSlot(packet.slot, target || copyItem(cursor))
      cursor = null
    } else {
      cursor = copyItem(clicked)
      inventory.updateSlot(packet.slot, null)
    }
    client.emit('window_items', {
      windowId: 0,
      stateId: 1,
      items: inventory.slots.map(Item.toNotch),
      carriedItem: Item.toNotch(cursor)
    })
  }
  const executor = createInventoryExecutor(bot, previousCatalog, {
    craft: { confirmTimeoutMs: 100 }
  }, {})

  bot.registry = registry
  executor.setCatalog(catalog)
  const result = await executor.compactInventoryStacks()

  assert.equal(result.moves, 1)
  assert.deepEqual(inventory.items().map(item => [item.name, item.count]), [['stick', 5]])
})
