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
const notch = item => item ? Item.toNotch(item) : { itemCount: 0 }
const item = (name, count) => count ? new Item(registry.itemsByName[name].id, count) : null

function fixture (sourceCount = 64, targetCount = 0, name = 'stone') {
  const container = windows.createWindow(5, 'minecraft:generic_9x3', 'Barrel')
  const server = windows.createWindow(5, 'minecraft:generic_9x3', 'Barrel')
  for (const window of [container, server]) {
    window.updateSlot(0, item(name, sourceCount))
    if (targetCount) window.updateSlot(window.inventoryStart, item(name, targetCount))
  }
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  config.craft.confirmTimeoutMs = 300
  const packets = []
  const bot = {
    registry, inventory, currentWindow: container, supportFeature: registry.supportFeature,
    _client: new EventEmitter(),
    clickWindow: async () => assert.fail('confirmed multi-item withdrawal must not send a predicted click')
  }
  bot._client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    if (packet.slot >= 0) {
      packets.push(packet)
      server.acceptClick({ ...packet, item: server.slots[packet.slot] })
    }
    bot._client.emit('window_items', {
      windowId: server.id, stateId: packets.length,
      items: server.slots.map(notch), carriedItem: notch(server.selectedItem)
    })
  }
  const warehouse = new Warehouse(bot, {}, catalog, config)
  const events = []
  warehouse.trace = (phase, event, data) => events.push({ event, ...data })
  return { warehouse, bot, container, server, packets, events }
}

test('native half-stack and near-half withdrawal confirm exact amounts with fewer clicks', async () => {
  for (const [sourceCount, take, expected] of [
    [64, 32, 2], [64, 31, 3], [5, 3, 2], [64, 22, 12], [5, 4, 3],
    [56, 31, 7], [64, 33, 5]
  ]) {
    const f = fixture(sourceCount)
    const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
    const receipts = []
    let confirmed = false
    const moved = await f.warehouse.tryWithdrawExactFrom(f.container, key, take, [], {
      multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, take]]),
      onSlotsTaken: rows => receipts.push(...rows),
      onServerConfirmed: () => { confirmed = true }
    })
    assert.equal(moved, take)
    assert.equal(f.packets.length, expected)
    assert.equal(f.server.slots[0]?.count || 0, sourceCount - take)
    assert.equal(f.bot.inventory.items()[0].count, take)
    assert.equal(f.server.selectedItem, null)
    assert.deepEqual(receipts, [{ slot: 0, count: take }])
    assert.equal(confirmed, true)
    assert.equal(f.events.find(row => row.event === 'withdraw_settle').serverConfirmed, true)
  }
})

test('fast partial transfers preserve quantities and never temporarily exceed the requested amount', async () => {
  for (const [capacity, name] of [[16, 'snowball'], [64, 'stone']]) {
    for (let available = 2; available <= capacity; available++) {
      for (let take = 1; take < available; take++) {
        for (const target of new Set([0, 1, capacity - take])) {
          const f = fixture(available, target, name)
          const clicks = []
          const click = async (slot, mouseButton, mode) => {
            clicks.push([slot, mouseButton])
            f.container.acceptClick({ slot, mouseButton, mode, item: f.container.slots[slot] })
            assert.ok((f.container.slots[27]?.count || 0) <= target + take)
          }
          await f.warehouse.movePartialContainerSlotToInventory(f.container, 0, take, click, { multiItemWithdraw: true })
          assert.equal(f.container.slots[0]?.count || 0, available - take)
          assert.equal(f.container.slots[27].count, target + take)
          assert.equal(f.container.selectedItem, null)
          assert.ok(clicks.length <= (target && capacity - target === take ? 3 : take + 2))
        }
      }
    }
  }
})

test('single-item partial transfer retains its existing click sequence', async () => {
  const f = fixture()
  let clicks = 0
  const click = async (slot, mouseButton, mode) => {
    clicks++
    f.container.acceptClick({ slot, mouseButton, mode, item: f.container.slots[slot] })
  }
  await f.warehouse.movePartialContainerSlotToInventory(f.container, 0, 32, click)
  assert.equal(clicks, 34)
})

test('whole-slot fast withdrawal requires server evidence and preserves foreign leased slots', async () => {
  const f = fixture(64, 50)
  for (const window of [f.container, f.server]) window.updateSlot(1, item('dirt', 7))
  const send = f.bot._client.write
  f.bot._client.write = (name, packet) => {
    f.server.updateSlot(1, item('dirt', 3))
    send(name, packet)
  }
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  const moved = await f.warehouse.tryWithdrawExactFrom(f.container, key, 64, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 64]]),
    foreignSlotCheck: slot => slot === 1
  })
  assert.equal(moved, 64)
  assert.equal(f.packets.length, 1)
  assert.equal(f.packets[0].mode, 1)
  assert.equal(f.bot.inventory.items().reduce((sum, entry) => sum + entry.count, 0), 114)
})

test('partial per-slot limits cannot turn into whole-slot fast withdrawal', async () => {
  const f = fixture()
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  const moved = await f.warehouse.tryWithdrawExactFrom(f.container, key, 64, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 2]])
  })
  assert.equal(moved, 2)
  assert.equal(f.server.slots[0].count, 62)
  assert.ok(f.packets.every(packet => packet.mode === 0))
})

test('a silent fourth split click is checked once without repeating the transfer', async () => {
  const f = fixture(64)
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  const write = f.bot._client.write
  let reads = 0
  f.bot._client.write = (name, packet) => {
    if (packet.slot === -1) reads++
    else if (f.packets.length === 3) {
      f.packets.push(packet)
      f.server.acceptClick({ ...packet, item: f.server.slots[packet.slot] })
      return // the transfer succeeded, only the reply is missing
    }
    write(name, packet)
  }
  const receipts = []
  const moved = await f.warehouse.tryWithdrawExactFrom(f.container, key, 40, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 40]]),
    onSlotsTaken: rows => receipts.push(...rows)
  })
  assert.equal(moved, 40)
  assert.equal(reads, 1)
  assert.equal(f.server.slots[0].count, 24)
  assert.equal(f.server.selectedItem, null)
  assert.equal(f.bot.inventory.items()[0].count, 40)
  assert.deepEqual(receipts, [{ slot: 0, count: 40 }])
  assert.equal(f.events.filter(e => e.event === 'executor.window_split_snapshot_requested').length, 1)
})

test('a split snapshot with a mismatched cursor never authorizes another transfer', async () => {
  const f = fixture()
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  const writes = []
  f.bot._client.write = (name, packet) => {
    writes.push(packet.slot)
    if (packet.slot !== -1) return
    if (writes.length === 2) {
      // Right-clicking the source would yield 32 on the cursor, not 31.
      const items = f.server.slots.map(notch)
      items[0] = notch(item('stone', 32))
      f.bot._client.emit('window_items', {
        windowId: f.server.id, stateId: 2, items, carriedItem: notch(item('stone', 31))
      })
    }
  }
  await assert.rejects(f.warehouse.tryWithdrawExactFrom(f.container, key, 32, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 32]]),
    onServerConfirmed: () => assert.fail('unverified withdrawal')
  }), error => error.uncertainTransfer && error.withdrawalUnresolved && error.windowConfirmation.rejectedResponseCount === 1)
  assert.deepEqual(writes, [0, -1, -1]) // one in-flight probe and the existing recovery read
})

test('an unconfirmed whole-slot transfer stops before repeating a physical click', async () => {
  const f = fixture()
  f.warehouse.config.craft.confirmTimeoutMs = 5
  f.bot._client.write = (name, packet) => {
    f.packets.push(packet)
    if (packet.slot >= 0) f.server.acceptClick({ ...packet, item: f.server.slots[packet.slot] })
  }
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  let confirmed = false
  await assert.rejects(f.warehouse.tryWithdrawExactFrom(f.container, key, 64, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 64]]),
    onServerConfirmed: () => { confirmed = true }
  }), error => error.uncertainTransfer && error.withdrawalUnresolved && !error.recoveryRequired && /木桶取货/.test(error.message))
  assert.deepEqual(f.packets.map(packet => packet.slot), [0, -1])
  assert.equal(confirmed, false)
})

test('an unsupported confirmation protocol retains settling and the ordinary transfer path', async () => {
  const f = fixture()
  f.bot.supportFeature = () => false
  f.bot.clickWindow = async (slot, mouseButton, mode) => {
    f.packets.push({ slot, mouseButton, mode })
    f.container.acceptClick({ slot, mouseButton, mode, item: f.container.slots[slot] })
  }
  const key = catalog.fromPrismarineItem(f.container.slots[0]).itemKey
  let confirmed = false
  const moved = await f.warehouse.tryWithdrawExactFrom(f.container, key, 64, [], {
    multiItemWithdraw: true, allowedSlots: new Set([0]), slotLimits: new Map([[0, 64]]),
    onServerConfirmed: () => { confirmed = true }
  })
  assert.equal(moved, 64)
  assert.equal(f.packets.length, 1)
  assert.equal(confirmed, false)
  assert.equal(f.events.find(row => row.event === 'withdraw_settle').serverConfirmed, false)
})
