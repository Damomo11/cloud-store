'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Warehouse = require('../src/warehouse')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')

const catalog = new ItemCatalog('1.21.11')
const registry = catalog.mcData
const Item = require('prismarine-item')(registry)
const windows = require('prismarine-windows')('1.21.11')
const box = () => new Item(registry.itemsByName.shulker_box.id, 1)

function fixture (count, capacity, replies) {
  const container = windows.createWindow(14, 'minecraft:generic_9x3', 'Barrel')
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  for (let i = 0; i < count; i++) container.updateSlot(27 + i, box())
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  // Large batches deliver several full snapshots in separate event-loop turns.
  config.craft.confirmTimeoutMs = count > 2 ? 2000 : 250
  const clicks = []
  const bot = {
    registry, inventory, currentWindow: container, supportFeature: registry.supportFeature,
    _client: new EventEmitter(),
    async clickWindow (slot, mouseButton, mode) {
      clicks.push(slot)
      container.acceptClick({ slot, mouseButton, mode, item: container.slots[slot] })
    }
  }
  // Each earlier pickup / placement can still produce a full menu while
  // the no-op read is in flight. Deliver these in separate socket turns.
  let stateId = 40
  const probes = []
  const pending = []
  bot._client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    probes.push(packet.slot)
    const idle = !pending.length
    pending.push(...(replies.shift() || []))
    function respond () {
      const [placed, carried = false] = pending.shift()
      const slots = Array(63).fill(null)
      for (let i = 0; i < placed; i++) slots[i] = box()
      for (let i = placed + Number(carried); i < count; i++) slots[27 + i] = box()
      bot._client.emit('window_items', {
        windowId: 14, stateId: ++stateId, items: slots.map(value => Item.toNotch(value)),
        carriedItem: Item.toNotch(carried ? box() : null)
      })
      if (pending.length) setImmediate(respond)
    }
    if (idle && pending.length) setImmediate(respond)
  }
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.leaseBarrelSlots('barrel', Array.from({ length: capacity }, (_, i) => i))
  const deposit = () => warehouse.depositQuotaBatch(container, warehouse.currentDepositItemsFromContainer(container), 'barrel')
  return { container, inventory, deposit, clicks, probes }
}

test('quota ignores a late pickup snapshot and settles all 23 boxes without replay', async () => {
  const f = fixture(23, 24, [[[22, true], [23]], [[23]]])
  const result = await f.deposit()
  assert.equal(result.moved, 23)
  assert.equal(f.container.selectedItem, null)
  assert.equal(f.inventory.items().length, 0)
  assert.equal(f.clicks.length, 46)
  assert.deepEqual(f.probes, [-1, -1])
})

test('an empty cursor between pairs does not settle a partially observed barrel', async () => {
  const f = fixture(31, 27, [[[21], [21, true], [22], [27]], [[27]]])
  const result = await f.deposit()
  assert.equal(result.moved, 27)
  assert.equal(f.inventory.items().length, 4)
  assert.equal(f.clicks.length, 54)
})

test('a stable server correction overrides the local prediction for quota', async () => {
  const f = fixture(27, 27, [[[24]], [[24]]])
  assert.equal((await f.deposit()).moved, 24)
  assert.equal(f.inventory.items().length, 3)
})

test('a real carried stack is never discarded or clicked again', async () => {
  const f = fixture(2, 2, [[[1, true]], [[1, true]]])
  await assert.rejects(f.deposit(), /光标/)
  // 桶格从不被再次点击（4 次 = 2 叠 ×（拿起+放下），历史契约不变）。
  assert.equal(f.clicks.length, 4)
  // 读探测全部为 -1，唯一例外是一次把残余寄回背包空格的确认点击
  // （目标一定是背包区槽位，不是桶格、不是丢弃位 -999）。
  const parkSlots = f.probes.filter(slot => slot !== -1)
  assert.equal(parkSlots.length, 1)
  assert.ok(parkSlots[0] >= 27, `cursor parking must target a backpack slot, got ${parkSlots[0]}`)
})

test('parkDepositCursorResidue moves a confirmed cursor stack into a backpack slot via a confirmed click', async () => {
  const container = windows.createWindow(14, 'minecraft:generic_9x3', 'Barrel')
  container.updateSlot(0, box())
  container.selectedItem = box()
  const seen = []
  const click = async (window, slot, mouseButton, mode, check, accept) => {
    seen.push({ slot, mouseButton, mode })
    check()
    const slots = container.slots.map((value, index) => index === slot ? box() : value)
    const before = container.slots.map(value => value || null)
    assert.equal(accept(slots, null), true)
    const unchanged = slots.every((value, index) => index === slot
      ? true
      : (before[index] ? before[index].count : 0) === (value ? value.count : 0))
    assert.equal(unchanged, true)
    container.selectedItem = null
    return { slots }
  }
  const warehouse = new Warehouse({}, {}, catalog, structuredClone(DEFAULT_CONFIG))
  const parked = await warehouse.parkDepositCursorResidue(container, click)
  assert.ok(parked)
  assert.equal(container.selectedItem, null)
  assert.deepEqual(seen, [{ slot: 27, mouseButton: 0, mode: 0 }])
})

test('parkDepositCursorResidue reports failure when the confirmed placement does not clear the cursor', async () => {
  const container = windows.createWindow(14, 'minecraft:generic_9x3', 'Barrel')
  container.updateSlot(0, box())
  container.selectedItem = box()
  const click = async () => { throw Object.assign(new Error('no confirmation'), { uncertainTransfer: true }) }
  const warehouse = new Warehouse({}, {}, catalog, structuredClone(DEFAULT_CONFIG))
  const parked = await warehouse.parkDepositCursorResidue(container, click)
  assert.equal(parked, null)
  assert.ok(container.selectedItem)
})

test('one partial response without a matching follow-up cannot settle quota', async () => {
  const f = fixture(2, 2, [[[1]]])
  await assert.rejects(f.deposit(), { uncertainTransfer: true })
  assert.equal(f.clicks.length, 4)
  assert.deepEqual(f.probes, [-1, -1])
})
