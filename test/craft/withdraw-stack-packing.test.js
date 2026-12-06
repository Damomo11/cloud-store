const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Warehouse = require('../../src/warehouse')
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  const catalog = new ItemCatalog(config.server.version)
  const Item = require('prismarine-item')(catalog.mcData)
  const windows = require('prismarine-windows')(config.server.version)
  const window = windows.createWindow(7, 'minecraft:generic_9x3', 'Barrel')
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const clicks = []
  const accept = (slot, mouseButton, mode) => {
    window.acceptClick({ slot, mouseButton, mode, item: window.slots[slot] })
    // 同步副本：updateSlot 会改写 item.slot，同一个物品对象不能被两个窗口共用，
    // 否则并堆时模拟窗口按槽位找物品会死循环。
    for (let index = 0; index < 36; index++) {
      const source = window.slots[window.inventoryStart + index]
      inventory.updateSlot(9 + index, source ? Object.assign(Object.create(Object.getPrototypeOf(source)), source) : null)
    }
  }
  const client = new EventEmitter()
  const bot = {
    username: 'CraftBot',
    inventory,
    currentWindow: window,
    registry: catalog.mcData,
    supportFeature: name => catalog.mcData.supportFeature(name),
    _client: client,
    clickWindow: async (slot, mouseButton, mode) => {
      clicks.push({ slot, mouseButton, mode })
      accept(slot, mouseButton, mode)
    }
  }
  let stateId = 0
  client.write = (name, packet) => {
    if (name === 'close_window') {
      bot.currentWindow = null
      return
    }
    assert.equal(name, 'window_click')
    clicks.push({ slot: packet.slot, mouseButton: packet.mouseButton, mode: packet.mode })
    accept(packet.slot, packet.mouseButton, packet.mode)
    client.emit('window_items', {
      windowId: window.id,
      stateId: ++stateId,
      items: window.slots.map(Item.toNotch),
      carriedItem: Item.toNotch(window.selectedItem)
    })
  }
  const warehouse = new Warehouse(bot, {}, catalog, config)
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const key = name => catalog.fromPrismarineItem(make(name, 1)).itemKey
  const load = (name, counts) => {
    for (let index = 0; index < window.inventoryStart; index++) window.updateSlot(index, counts[index] ? make(name, counts[index]) : null)
  }
  return { warehouse, window, inventory, catalog, make, key, load, clicks }
}

const pistonInputs = [
  ['birch_planks', [...Array(9).fill(64), 36, 36, 36, 36]],
  ['cobblestone', [...Array(13).fill(64), 41, 48, 39]],
  ['iron_ingot', [64, 64, 64, 48]],
  ['redstone', [64, 64, 64, 48]]
]

test('ordinary barrel withdrawal confirms each split-stack click without enabling craft packing', async () => {
  const f = fixture()
  f.load('spruce_stairs', [56])
  let rawClicks = 0
  const raw = f.warehouse.bot.clickWindow
  f.warehouse.bot.clickWindow = async (...args) => { rawClicks++; return raw(...args) }

  assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key('spruce_stairs'), 40, [], { confirmServerClicks: true }), 40)
  assert.equal(f.warehouse.countContainerItem(f.window, f.key('spruce_stairs')), 16)
  assert.equal(f.warehouse.inventoryCountByItemKey(f.key('spruce_stairs')), 40)
  assert.equal(rawClicks, 0, 'local click predictions cannot substitute for server confirmation')
  assert.equal(f.window.selectedItem, null)
})

test('craft withdrawal packs fragmented inputs for 240 pistons into the budgeted 35 slots', async () => {
  const f = fixture()
  for (const [name, counts] of pistonInputs) {
    f.load(name, counts)
    const amount = counts.reduce((sum, count) => sum + count, 0)
    assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key(name), amount, [], { requireServerEvidence: true }), amount, name)
    assert.equal(f.warehouse.countContainerItem(f.window, f.key(name)), 0)
    assert.equal(f.window.selectedItem, null)
  }
  assert.equal(f.inventory.items().length, 35)
  assert.equal(f.warehouse.emptyInventorySlotCount(), 1)
})

test('quick-box craft inputs pack fragmented stacks without the ordinary snapshot contract', async () => {
  const f = fixture()
  f.warehouse.config.timing.inventoryUpdateTimeoutMs = 1
  f.warehouse.config.timing.withdrawConfirmPasses = 1
  f.warehouse.config.timing.withdrawUncertainRetries = 0
  for (const [name, counts] of pistonInputs) {
    f.load(name, counts)
    const amount = counts.reduce((sum, count) => sum + count, 0)
    assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key(name), amount, [], {
      confirmServerClicks: false, packStacks: true
    }), amount, name)
    assert.equal(f.window.selectedItem, null)
  }
  assert.equal(f.inventory.items().length, 35)
  assert.equal(f.warehouse.emptyInventorySlotCount(), 1)
})

test('ordinary withdrawal retains its existing transfer path for fragmented stacks', async () => {
  const f = fixture()
  for (const [name, counts] of pistonInputs) {
    f.load(name, counts)
    const amount = counts.reduce((sum, count) => sum + count, 0)
    const moved = await f.warehouse.tryWithdrawExactFrom(f.window, f.key(name), amount)
    // 普通取货整组 shift-click，会并入背包里已有的同款半堆，四种材料都取得齐。
    assert.equal(moved, amount)
  }
  assert.equal(f.inventory.items().length, 35)
  assert.equal(f.window.selectedItem, null)
})

test('craft withdrawal fills a partial stack with left clicks and returns the source remainder', async () => {
  const f = fixture()
  f.load('cobblestone', [41, 48, 39])
  assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key('cobblestone'), 128, [], { requireServerEvidence: true }), 128)
  assert.deepEqual(f.inventory.items().map(item => item.count).sort((a, b) => a - b), [64, 64])
  assert.ok(f.clicks.every(click => click.mouseButton === 0))
  assert.ok(f.clicks.length <= 12, 'filling stack headroom should not right-click each individual item')
  assert.equal(f.window.selectedItem, null)
})

test('craft packing keeps exact requested amounts and does not merge different item fingerprints', async () => {
  const f = fixture()
  const custom = f.make('cobblestone', 40)
  custom.components = [{ type: 'custom_name', data: 'Reserved stone' }]
  f.window.updateSlot(f.window.inventoryStart, custom)
  f.load('cobblestone', [64])
  assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key('cobblestone'), 17, [], { requireServerEvidence: true }), 17)
  assert.equal(f.window.slots[f.window.inventoryStart].count, 40)
  assert.equal(f.window.slots[0].count, 47)
  assert.equal(f.window.slots[f.window.inventoryStart + 1].count, 17)
  assert.equal(f.window.selectedItem, null)
})

test('craft packing can fill multiple matching partial stacks without any empty inventory slot', async () => {
  const f = fixture()
  for (let index = 0; index < 36; index++) f.window.updateSlot(f.window.inventoryStart + index, f.make('stone', 64))
  f.window.updateSlot(f.window.inventoryStart, f.make('cobblestone', 50))
  f.window.updateSlot(f.window.inventoryStart + 1, f.make('cobblestone', 50))
  for (let index = 0; index < 36; index++) f.inventory.updateSlot(9 + index, f.window.slots[f.window.inventoryStart + index])
  f.load('cobblestone', [64])
  assert.equal(await f.warehouse.tryWithdrawExactFrom(f.window, f.key('cobblestone'), 28, [], { requireServerEvidence: true }), 28)
  assert.equal(f.window.slots[0].count, 36)
  assert.equal(f.window.slots[f.window.inventoryStart].count, 64)
  assert.equal(f.window.slots[f.window.inventoryStart + 1].count, 64)
  assert.equal(f.clicks.length, 6)
  assert.equal(f.window.selectedItem, null)
})
