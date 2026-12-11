const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Warehouse = require('../src/warehouse')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture ({ noReply = false, realCursor = false, moveSource = false, retry = false } = {}) {
  const catalog = new ItemCatalog('1.21.11')
  const registry = catalog.mcData
  const Item = require('prismarine-item')(registry)
  const inventory = require('prismarine-windows')('1.21.11').createWindow(0, 'minecraft:inventory', 'Inventory')
  const source = new Item(registry.itemsByName.shulker_box.id, 1)
  source.components = [{ type: 'container', data: { contents: [
    { itemId: registry.itemsByName.stone.id, itemCount: 4, components: [], removeComponents: [] }
  ] } }]
  inventory.updateSlot(34, source)
  const stale = new Item(registry.itemsByName.shulker_box.id, 1)
  inventory.selectedItem = stale
  const server = inventory.slots.map(item => Item.toNotch(item))
  let carried = Item.toNotch(realCursor ? new Item(registry.itemsByName.stick.id, 3) : null)
  if (moveSource) {
    server[18] = server[34]
    server[34] = Item.toNotch(null)
  }
  const client = new EventEmitter()
  const reads = []
  const transfers = []
  const gestures = []
  const bot = new EventEmitter()
  Object.assign(bot, { inventory, registry, supportFeature: registry.supportFeature, _client: client, currentWindow: null })
  client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    if (packet.slot === -1) {
      reads.push(packet)
      if (noReply) return
    } else {
      transfers.push(packet)
      assert.equal(packet.mode, 0)
      assert.equal(packet.mouseButton, 0)
      assert.equal(Item.fromNotch(server[packet.slot]), null, 'cursor must be parked in an empty server slot')
      assert.ok(Item.fromNotch(carried), 'stale local cursor caused a physical click')
      server[packet.slot] = carried
      carried = Item.toNotch(null)
    }
    client.emit('window_items', { windowId: 0, stateId: 7, items: structuredClone(server), carriedItem: carried })
  }
  bot.clickWindow = async (slot, button, mode) => {
    gestures.push({ slot, button, mode })
    assert.equal(slot, 34)
    assert.equal(button, 1, 'cursor placement must use a confirmed click')
    assert.equal(mode, 0)
    assert.equal(inventory.selectedItem, null, 'opening used an unconfirmed cursor')
    if (retry && gestures.length === 1) {
      carried = server[34]
      server[34] = Item.toNotch(null)
      inventory.updateSlot(34, null)
      inventory.selectedItem = stale
      return
    }
    setImmediate(() => bot.emit('windowOpen', {
      type: 'minecraft:shulker_box', inventoryStart: 27, slots: Array(63), close () {}
    }))
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.openContainerTimeoutMs = 500
  config.craft.confirmTimeoutMs = 60
  const warehouse = new Warehouse(bot, {}, catalog, config)
  const key = catalog.fromPrismarineItem(source).itemKey
  return { warehouse, bot, key, reads, transfers, gestures }
}

test('quick opening rereads a stale empty-box cursor before touching a source box', async () => {
  const f = fixture()
  const window = await f.warehouse.openQuickShulkerWindow(f.key, 34)
  assert.equal(window.inventoryStart, 27)
  assert.equal(f.reads.length, 1)
  assert.equal(f.transfers.length, 0)
  assert.deepEqual(f.gestures, [{ slot: 34, button: 1, mode: 0 }])
  assert.equal(f.bot.inventory.selectedItem, null)
})

test('a real cursor is parked only after a server snapshot and a confirmed transfer', async () => {
  const f = fixture({ realCursor: true })
  await f.warehouse.openQuickShulkerWindow(f.key, 34)
  assert.equal(f.reads.length, 1)
  assert.equal(f.transfers.length, 1)
  assert.equal(f.transfers[0].slot, 9)
  assert.equal(f.bot.inventory.slots[9].count, 3)
  assert.equal(f.bot.inventory.slots[9].name, 'stick')
})

test('missing server cursor evidence stops before any item click', async () => {
  const f = fixture({ noReply: true })
  await assert.rejects(f.warehouse.openQuickShulkerWindow(f.key, 34), /光标.*服务端|服务端.*光标/)
  assert.equal(f.transfers.length, 0)
  assert.equal(f.gestures.length, 0)
})

test('rereading does not substitute the same source fingerprint in another slot', async () => {
  const f = fixture({ moveSource: true })
  await assert.rejects(f.warehouse.openQuickShulkerWindow(f.key, 34), /背包中找不到|原背包槽位/)
  assert.equal(f.transfers.length, 0)
  assert.equal(f.gestures.length, 0)
})

test('a failed open restores the confirmed source cursor to its original slot before retry', async () => {
  const f = fixture({ retry: true })
  await f.warehouse.openQuickShulkerWindow(f.key, 34)
  assert.equal(f.reads.length, 2)
  assert.equal(f.transfers.length, 1)
  assert.equal(f.transfers[0].slot, 34)
  assert.equal(f.gestures.length, 2)
  assert.equal(f.bot.inventory.selectedItem, null)
})
