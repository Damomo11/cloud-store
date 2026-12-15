'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Vec3 = require('vec3')
require('../../src/via').activate()
const registry = require('minecraft-data')('26.3')
const windows = require('prismarine-windows')(registry)
const Item = require('prismarine-item')(registry)
const catalog = new (require('../../src/itemCatalog'))('26.3', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
const serializer = require('minecraft-protocol').createSerializer({ state: 'play', version: '26.3' })
const { attachStonecutter } = require('../../src/craft/stonecutter')
const { planToCraftCommand } = require('../../src/craft')
const { createInventoryExecutor } = require('../../src/craft/inventory-executor')

const input = 'crimson_hyphae'
const target = 'stripped_crimson_hyphae'
const other = 'stripped_crimson_stem'
const id = name => registry.itemsByName[name].id
const stack = (name, count = 1) => new Item(id(name), count)

// The server owns its own slots, independent from the executor's local mirror.
function fixture (preview, quantity = 1) {
  const pos = new Vec3(1, 64, 0)
  const bot = Object.assign(new EventEmitter(), {
    registry, _client: new EventEmitter(), supportFeature: registry.supportFeature,
    entity: { position: pos }, findBlocks: () => [pos], blockAt: position => ({ name: 'stonecutter', position }),
    inventory: windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  })
  bot._stonecutter = attachStonecutter(bot, {}, {})
  bot._client.emit('declare_recipes', { stoneCutterRecipes: [other, target].map(name => ({
    input: { ids: [id(input)] }, slotDisplay: { type: 'item_stack', data: { itemId: id(name), itemCount: 1 } }
  })) })
  bot.inventory.updateSlot(9, stack(input, quantity))
  const slots = Array(38).fill(null)
  slots[2] = stack(input, quantity)
  let cursor = null, button, stateId = 0
  const stats = { buttons: [], reads: 0, shifts: 0 }
  bot.activateBlock = () => {
    bot.currentWindow = windows.createWindow(3, 'minecraft:stonecutter', 'Stonecutter')
    bot.currentWindow.updateSlot(2, stack(input, quantity))
    bot.emit('windowOpen', bot.currentWindow)
  }
  bot.closeWindow = () => { bot.currentWindow = null }
  bot._client.write = (name, params) => {
    assert.ok(serializer.createPacketBuffer({ name, params }).length)
    if (name === 'enchant_item') {
      assert.equal(params.windowId, 3)
      button = params.enchantment
      stats.buttons.push(button)
      return
    }
    assert.equal(name, 'window_click')
    const { windowId, slot, mode } = params
    let contents = slots
    if (!windowId) {
      contents = Array(46).fill(null)
      contents[9] = slots[0] || slots[2]
    } else if (mode === 1) {
      stats.shifts++
      assert.equal(slot, 1)
      assert.equal(slots[1]?.name, target)
      assert.equal(slots[1].count, 1)
      slots[2] = stack(target, (slots[2]?.count || 0) + 1)
      if (!--slots[0].count) slots[0] = null
      slots[1] = null
    } else if (slot === -1) {
      slots[1] = preview(button, ++stats.reads, slots)
    } else {
      assert.ok(slot === 2 || slot === 0)
      ;[slots[slot], cursor] = [cursor, slots[slot]]
    }
    bot._client.emit('window_items', { windowId, stateId: ++stateId, items: contents.map(item => Item.toNotch(item)), carriedItem: Item.toNotch(cursor) })
  }
  const executor = createInventoryExecutor(bot, catalog, { craft: { confirmTimeoutMs: 200 } }, { gotoNear: async () => {} })
  const plan = planToCraftCommand({ bot, item: target, quantity, available: { [input]: quantity }, forceCraft: true })
  const step = plan.command.craftSteps.at(-1)
  assert.equal(step.recipeId, 'stonecutting/' + input + '/' + target)
  return { stats, run: () => executor.execute({ step, triggers: quantity }) }
}

test('26.3 stripping takes the matching preview once and checks the resulting player menu', async () => {
  const { run, stats } = fixture(() => stack(target))
  const result = await run()
  assert.equal(result.produced[0].itemId, 'minecraft:' + target)
  assert.deepEqual(stats, { buttons: [1], reads: 1, shifts: 1 })
})

test('empty first preview and per-cut reset only retry the button, not a transfer', async () => {
  const { run, stats } = fixture((button, read) => read === 1 ? null : stack(target), 2)
  assert.equal((await run()).produced[0].amount, 2)
  assert.deepEqual(stats, { buttons: [1, 1, 1], reads: 3, shifts: 2 })
})

test('swapped menu order finds the hyphae without taking a stem', async () => {
  const { run, stats } = fixture(button => stack(button === 1 ? other : target))
  await run()
  assert.deepEqual(stats, { buttons: [1, 0], reads: 3, shifts: 1 })
})

test('empty, wrong type, count and component variants cannot release the output', async () => {
  const custom = stack(target)
  custom.components = [{ type: 'custom_name', data: 'custom' }]
  for (const item of [null, stack(other), stack(target, 2), custom]) {
    const { run, stats } = fixture(() => item)
    await assert.rejects(run(), err => err.recoveryRequired && !err.partial && /实际预览/.test(err.message))
    assert.equal(stats.shifts, 0)
    assert.equal(stats.reads, 4)
  }
})

test('a changed input invalidates even a matching preview', async () => {
  const { run, stats } = fixture((button, read, slots) => { slots[0] = stack(other); return stack(target) })
  await assert.rejects(run(), /原料或背包发生变化/)
  assert.equal(stats.shifts, 0)
})
