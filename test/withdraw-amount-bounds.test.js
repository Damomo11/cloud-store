'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

const ITEM_KEY = 'minecraft:stone|plain'

function fixture (counts) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.withdrawConfirmPasses = 1
  const slots = new Array(63).fill(null)
  counts.forEach((count, slot) => {
    slots[slot] = { slot, name: 'stone', count }
  })
  const container = {
    inventoryStart: 27,
    inventoryEnd: 63,
    slots,
    items: () => slots.map((item, slot) => item ? { ...item, slot } : null).filter(Boolean),
    selectedItem: null
  }
  const trace = []
  const warehouse = new Warehouse({
    inventory: { items: () => [] },
    entity: { position: { x: 0, y: 64, z: 0 } }
  }, {}, {
    fromPrismarineItem: item => ({ itemKey: ITEM_KEY, itemId: 'minecraft:stone' }),
    getStackSize: () => 64
  }, config)
  warehouse.bot.clickWindow = (slot, button, mode) => { assert.equal(mode, 1); return warehouse.moveContainerSlotToInventory(container, slot) }
  warehouse.trace = (phase, event, details) => trace.push({ phase, event, ...details })
  warehouse.ensureWindowCursorCleared = async () => true
  warehouse.waitForInventoryTransfer = async (_container, _itemKey, _inventoryBefore, _windowBefore, expected) => expected
  return { warehouse, container, slots, trace }
}

test('ordinary withdrawal fails closed instead of crediting an oversized container decrease', async () => {
  const f = fixture([10, 10, 10])
  f.warehouse.moveContainerSlotToInventory = async () => {
    for (let slot = 0; slot < f.slots.length; slot++) f.slots[slot] = null
  }

  await assert.rejects(
    f.warehouse.tryWithdrawExactFrom(f.container, ITEM_KEY, 10),
    error => {
      assert.equal(error.code, 'WITHDRAW_AMOUNT_EXCEEDED')
      assert.equal(error.uncertainTransfer, true)
      assert.equal(error.withdrawAmountExceeded, true)
      assert.equal(error.requestedMoved, 10)
      assert.equal(error.observedMoved, 30)
      assert.equal(error.excessMoved, 20)
      return true
    }
  )
  const trace = f.trace.find(entry => entry.event === 'take_pass_amount_exceeded')
  assert.equal(trace.requested, 10)
  assert.equal(trace.observed, 30)
  assert.equal(trace.excess, 20)
  assert.equal(f.trace.filter(entry => entry.event === 'take_pass_result').length, 0)
})

test('ordinary withdrawal keeps its remaining count nonnegative after a normal transfer', async () => {
  const f = fixture([10, 10, 10])
  f.warehouse.moveContainerSlotToInventory = async () => {
    f.slots[0] = null
  }

  const moved = await f.warehouse.tryWithdrawExactFrom(f.container, ITEM_KEY, 10)

  assert.equal(moved, 10)
  const result = f.trace.find(entry => entry.event === 'take_pass_result')
  assert.equal(result.moved, 10)
  assert.equal(result.remaining, 0)
})

test('partial withdrawal counts the source remainder by its window index when item.slot was remapped', async () => {
  const f = fixture([56])
  f.container.containerItems = () => f.slots.slice(0, 27).filter(Boolean)
  f.warehouse.movePartialContainerSlotToInventory = async () => {
    // Mineflayer shares Item instances across windows and changes item.slot.
    // The window still holds 16 in source slot 0 and 40 in inventory slot 27.
    f.slots[0] = { slot: 40, name: 'stone', count: 16 }
    f.slots[27] = { slot: 9, name: 'stone', count: 40 }
  }

  assert.equal(await f.warehouse.tryWithdrawExactFrom(f.container, ITEM_KEY, 40), 40)
  assert.equal(f.warehouse.countContainerItem(f.container, ITEM_KEY), 16)
  assert.equal(f.warehouse.windowInventoryCountByItemKey(f.container, ITEM_KEY), 40)
  assert.equal(f.slots[0].slot, 40, 'counting must not mutate the shared Item')
  assert.equal(f.slots[27].slot, 9, 'counting must not mutate the shared Item')
  assert.deepEqual(f.warehouse.containerContentItems(f.container).map(item => item.slot), [0])
  assert.equal(f.trace.some(entry => entry.event === 'take_pass_amount_exceeded'), false)
})
