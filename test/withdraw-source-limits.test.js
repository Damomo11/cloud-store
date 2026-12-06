'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  const bot = { inventory: { items: () => [] }, clickWindow: async () => assert.fail('limited partial sources must not shift whole stacks') }
  const warehouse = new Warehouse(bot, {}, { fromPrismarineItem: item => item }, config)
  const container = { inventoryStart: 27, inventoryEnd: 63, slots: Array(63).fill(null), selectedItem: null }
  container.slots[0] = { slot: 0, count: 64, itemKey: 'stone' }
  container.slots[1] = { slot: 1, count: 64, itemKey: 'stone' }
  let lastMoved = 0
  const transfers = []
  warehouse.hasInventoryItems = () => false
  warehouse.hasWindowItems = () => false
  warehouse.movePartialContainerSlotToInventory = async (window, slot, take) => {
    transfers.push({ slot, take })
    window.slots[slot].count -= take
    lastMoved = take
  }
  warehouse.waitForInventoryTransfer = async () => lastMoved
  warehouse.ensureWindowCursorCleared = async () => true
  return { warehouse, container, transfers }
}

test('pinned per-slot limits cap physical withdrawal even when the source contains more', async () => {
  const { warehouse, container, transfers } = fixture()
  const limits = new Map([[0, 2], [1, 3]])
  const moved = await warehouse.tryWithdrawExactFrom(container, 'stone', 20, [], {
    allowedSlots: new Set([0, 1]), slotLimits: limits, confirmServerClicks: false
  })
  assert.equal(moved, 5)
  assert.deepEqual(transfers, [{ slot: 0, take: 2 }, { slot: 1, take: 3 }])
  assert.equal(container.slots[0].count, 62)
  assert.equal(container.slots[1].count, 61)
  assert.deepEqual([...limits], [[0, 2], [1, 3]], 'caller budget remains unchanged')
})

test('zero and absent pinned limits cannot be spent from another allowed same-key slot', async () => {
  const { warehouse, container, transfers } = fixture()
  const moved = await warehouse.tryWithdrawExactFrom(container, 'stone', 2, [], {
    allowedSlots: new Set([0, 1]), slotLimits: new Map([[0, 0]]), confirmServerClicks: false
  })
  assert.equal(moved, 0)
  assert.deepEqual(transfers, [])
})
