const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const { DEFAULT_CONFIG } = require('../../src/config')
const { createConfirmedWindowClicker } = require('../../src/craft/confirmed-window')

function fixture (t, options = {}) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.craft.confirmTimeoutMs = (options.lostReplyAt || options.ignoreClickAt) ? 1500 : 100
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  const catalog = new ItemCatalog(config.server.version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const Item = require('prismarine-item')(catalog.mcData)
  const windows = require('prismarine-windows')(catalog.mcData)
  const type = options.type || 'minecraft:generic_9x3'
  const server = windows.createWindow(7, type, 'Quick box')
  const window = windows.createWindow(7, type, 'Quick box')
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const copy = value => Item.fromNotch(Item.toNotch(value))
  server.updateSlot(0, make('spruce_planks', 64))
  server.updateSlot(1, make('spruce_planks', 64))
  const updateBox = (name = 'Owned box') => {
    const box = make('shulker_box', 1)
    box.components = [
      { type: 'container', data: { contents: server.slots.slice(0, 27).map(Item.toNotch) } },
      { type: 'custom_name', data: 'Owned box' },
      { type: 'custom_data', data: { type: 'compound', name: '', value: { 'AxShulkers-UUID': { type: 'string', value: name } } } }
    ]
    server.updateSlot(54, box)
  }
  updateBox()
  server.slots.forEach((value, slot) => window.updateSlot(slot, copy(value)))
  for (let i = 0; i < 36; i++) inventory.updateSlot(9 + i, copy(server.slots[27 + i]))
  const client = new EventEmitter()
  const timers = new Set()
  t.after(() => { for (const timer of timers) clearTimeout(timer) })
  const bot = { username: 'CraftBot', registry: catalog.mcData, supportFeature: name => catalog.mcData.supportFeature(name),
    inventory, currentWindow: window, _client: client,
    clickWindow: async () => { throw new Error('raw predicted clicks are forbidden in this fixture') } }
  let clicks = 0
  let probes = 0
  let stateId = 0
  client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    if (packet.slot >= 0) {
      clicks++
      if (options.ignoreClickAt === clicks) return
      server.acceptClick({ slot: packet.slot, mouseButton: packet.mouseButton, mode: packet.mode, item: server.slots[packet.slot] })
      updateBox(options.changedOwner ? 'Another owner' : 'Owned box')
      if (options.unrelatedDelta) server.updateSlot(30, make('stone', 1))
      if (options.movedBox) { server.updateSlot(55, server.slots[54]); server.updateSlot(54, null) }
      if (options.wrongCursor) server.selectedItem = make('spruce_planks', 63)
      if (options.lostReplyAt === clicks) return
    } else {
      probes++
      if (options.changedOwnerOnProbe) updateBox('Another owner')
    }
    const timer = setTimeout(() => {
      timers.delete(timer)
      client.emit('window_items', { windowId: 7, stateId: ++stateId,
        items: server.slots.map(Item.toNotch), carriedItem: Item.toNotch(server.selectedItem) })
    }, 2)
    timers.add(timer)
  }
  const click = createConfirmedWindowClicker(bot, catalog, config, undefined,
    { allowContainer: true, ...(options.strictOrdinary ? {} : { quickSourceSlot: 54 }) })
  return { bot, window, server, inventory, config, catalog, click, get clicks () { return clicks }, get probes () { return probes },
    changeBoundShell () { updateBox('Another owner'); window.updateSlot(54, copy(server.slots[54])) } }
}

for (const type of ['minecraft:generic_9x3', 'minecraft:shulker_box']) {
  test(`quick-box confirmation accepts only source contents changing on ${type}`, async t => {
    const f = fixture(t, { type })
    await f.click(f.window, 0, 0, 0, () => {})
    assert.equal(f.window.selectedItem.count, 64)
    await f.click(f.window, 27, 0, 0, () => {})
    assert.equal(f.window.selectedItem, null)
    assert.equal(f.window.slots[27].count, 64)
    assert.equal(f.window.slots[54].name, 'shulker_box')
  })
}

test('quick-box exact withdrawal confirms 106 items and leaves 22 in the source', async t => {
  const f = fixture(t)
  const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
  const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
  const moved = await warehouse.tryWithdrawExactFrom(f.window, key, 106, [], {
    requireServerEvidence: true, quickSourceSlot: 54, packStacks: true
  })
  assert.equal(moved, 106)
  assert.equal(warehouse.countContainerItem(f.window, key), 22)
  assert.equal(warehouse.inventoryCountByItemKey(key), 106)
  assert.equal(f.window.selectedItem, null)
})

test('multi-item quick-box withdrawal uses native splitting and confirms the changing source box', async t => {
  const f = fixture(t)
  const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
  const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
  const moved = await warehouse.tryWithdrawExactFrom(f.window, key, 32, [], {
    multiItemWithdraw: true, quickSourceSlot: 54
  })
  assert.equal(moved, 32)
  assert.equal(f.clicks, 2)
  assert.equal(warehouse.countContainerItem(f.window, key), 96)
  assert.equal(warehouse.inventoryCountByItemKey(key), 32)
  assert.equal(f.window.selectedItem, null)
  assert.equal(f.window.slots[54].name, 'shulker_box')
})

for (const type of ['minecraft:generic_9x3', 'minecraft:shulker_box']) {
  test(`silent quick-box split re-reads server state on ${type}`, async t => {
    const f = fixture(t, { type, lostReplyAt: 11 })
    const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
    const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
    const moved = await warehouse.tryWithdrawExactFrom(f.window, key, 18, [], {
      multiItemWithdraw: true, quickSourceSlot: 54
    })
    assert.equal(moved, 18)
    assert.equal(f.probes, 1, 'the silent click requires one read, without replaying the transfer')
    assert.equal(warehouse.countContainerItem(f.server, key), 110)
    assert.equal(warehouse.inventoryCountByItemKey(key), 18)
    assert.equal(f.server.selectedItem, null)
    assert.equal(f.window.selectedItem, null)
  })
}

test('silent quick-box split rejects changed source identity on its refresh', async t => {
  const f = fixture(t, { lostReplyAt: 11, changedOwnerOnProbe: true })
  const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
  const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
  await assert.rejects(warehouse.tryWithdrawExactFrom(f.window, key, 18, [], {
    multiItemWithdraw: true, quickSourceSlot: 54
  }), error => error.recoveryRequired)
  assert.equal(f.probes, 1)
  assert.equal(f.clicks, 11, 'a mismatched refresh cannot authorize another transfer')
})

test('silent quick-box split keeps an unapplied click stopped after a fresh snapshot', async t => {
  const f = fixture(t, { ignoreClickAt: 11 })
  const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
  const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
  await assert.rejects(warehouse.tryWithdrawExactFrom(f.window, key, 18, [], {
    multiItemWithdraw: true, quickSourceSlot: 54
  }), error => error.recoveryRequired)
  assert.equal(f.probes, 1)
  assert.equal(f.clicks, 11, 'a snapshot of the previous state cannot authorize replaying the click')
  assert.equal(f.server.selectedItem.count, 23)
  assert.equal(warehouse.countContainerItem(f.server, key), 105)
  assert.equal(warehouse.inventoryCountByItemKey(key), 0)
})

test('silent quick-box strict extraction also confirms the refreshed split', async t => {
  const f = fixture(t, { lostReplyAt: 11 })
  const warehouse = new Warehouse(f.bot, {}, f.catalog, f.config)
  const key = f.catalog.fromItemIdAmount('minecraft:spruce_planks', 1).itemKey
  assert.equal(await warehouse.tryWithdrawExactFrom(f.window, key, 18, [], {
    requireServerEvidence: true, quickSourceSlot: 54, packStacks: true
  }), 18)
  assert.equal(f.probes, 1)
  assert.equal(warehouse.countContainerItem(f.server, key), 110)
  assert.equal(warehouse.inventoryCountByItemKey(key), 18)
  assert.equal(f.server.selectedItem, null)
})

for (const change of ['changedOwner', 'unrelatedDelta', 'movedBox', 'wrongCursor', 'strictOrdinary']) {
  test(`quick-box confirmation rejects ${change}`, async t => {
    const f = fixture(t, { [change]: true })
    await assert.rejects(f.click(f.window, 0, 0, 0, () => {}), error => error.recoveryRequired)
    assert.equal(f.clicks, 1, 'a rejected server state cannot authorize another transfer')
  })
}

test('quick-box source cannot be clicked as a transfer destination', async t => {
  const f = fixture(t)
  await assert.rejects(f.click(f.window, 54, 0, 0, () => {}), /source slot/)
  assert.equal(f.clicks, 0)
})

test('quick-box source identity remains bound between acknowledged clicks', async t => {
  const f = fixture(t)
  await f.click(f.window, 0, 0, 0, () => {})
  f.changeBoundShell()
  await assert.rejects(f.click(f.window, 27, 0, 0, () => {}), /identity changed/)
  assert.equal(f.clicks, 1)
})
