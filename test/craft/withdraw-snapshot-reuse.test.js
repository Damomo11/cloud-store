'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const windows = require('prismarine-windows')('1.21.11')
const injectInventory = require('mineflayer/lib/plugins/inventory')
const { CraftController } = require('../../src/craft/controller')
const Warehouse = require('../../src/warehouse')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')

function fixture ({ mutateRevision = false, sendContent = true, rejectTransfer = false, dirtyCraftSlot = false,
  responseDelayMs = 0, beforeOpen, afterOpen } = {}) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.version = '1.21.11'
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  const catalog = new ItemCatalog('1.21.11')
  const Item = require('prismarine-item')(catalog.mcData)
  const stoneRow = catalog.fromItemIdAmount('minecraft:stone', 12)
  const db = new StoreDb(':memory:', config)
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  // 格子账下合成取料只动主人自己的格子：桶里的石头记在 alice 名下。
  db.replaceChestSlots(chest.chestId, [{ ...stoneRow, slot: 0 }], { cause: 'deposit', owner: 'alice' })
  const server = windows.createWindow(5, 'minecraft:generic_9x3', 'Barrel')
  server.updateSlot(0, new Item(catalog.mcData.itemsByName.stone.id, 12))
  const bot = Object.assign(new EventEmitter(), {
    username: 'craft-bot',
    version: '1.21.11',
    registry: catalog.mcData,
    supportFeature: name => catalog.mcData.supportFeature(name),
    _client: new EventEmitter(),
    entity: { position: { x: 0, y: 64, z: 0 } }
  })
  const emitContent = () => bot._client.emit('window_items', {
    windowId: server.id,
    stateId: 1,
    items: server.slots.map(Item.toNotch),
    carriedItem: Item.toNotch(server.selectedItem)
  })
  let pendingResponses = 0
  let maxPendingResponses = 0
  bot._client.write = (name, packet) => {
    if (name === 'close_window') return
    assert.equal(name, 'window_click')
    if (packet.windowId === 0 && packet.slot === -1) {
      const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
      for (let index = 0; index < 36; index++) player.updateSlot(9 + index, server.slots[server.inventoryStart + index])
      bot._client.emit('window_items', { windowId: 0, stateId: 2,
        items: player.slots.map(Item.toNotch), carriedItem: Item.toNotch(null) })
      return
    }
    pendingResponses++
    maxPendingResponses = Math.max(maxPendingResponses, pendingResponses)
    const respond = () => {
      pendingResponses--
      if (!rejectTransfer) server.acceptClick({ ...packet, item: server.slots[packet.slot] })
      if (sendContent) emitContent()
      if (mutateRevision) warehouse.warehouseState.chestRevisions.set(chest.chestId, 99)
      if (dirtyCraftSlot && !server.selectedItem) {
        bot._client.emit('set_slot', { windowId: 0, slot: 1, item: Item.toNotch(new Item(catalog.mcData.itemsByName.stone.id, 1)) })
      }
    }
    if (responseDelayMs > 0) setTimeout(respond, responseDelayMs)
    else respond()
  }
  injectInventory(bot, { hideErrors: false })
  const warehouse = new Warehouse(bot, db, catalog, config)
  const listenerCounts = () => Object.fromEntries(bot._client.eventNames().map(name => [name, bot._client.listenerCount(name)]))
  const initialListeners = listenerCounts()
  let openCalls = 0
  warehouse.openContainerAt = async () => {
    openCalls++
    beforeOpen?.(bot, openCalls)
    bot._client.emit('open_window', { windowId: server.id, inventoryType: server.type, windowTitle: 'Barrel' })
    emitContent()
    const opened = bot.currentWindow
    afterOpen?.(bot, openCalls)
    return opened
  }
  return {
    warehouse, bot, db, server, catalog, chest, stoneKey: stoneRow.itemKey,
    initialListeners, listenerCounts,
    maxPendingResponses: () => maxPendingResponses,
    get openCalls () { return openCalls }
  }
}

async function runBatch (options, verify) {
  const f = fixture(options)
  try {
    const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true })
    assert.deepEqual(result.withdrawn.map(value => [value.itemId, value.amount]), [['minecraft:stone', 4]])
    assert.deepEqual(f.bot.inventory.items().map(value => [value.name, value.count]), [['stone', 4]])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0).amount, 8)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
    verify(f)
  } finally { f.db.close() }
}

test('craft batch reuses confirmed content with real clicks and inventory mirrored only on close', async () => {
  await runBatch({}, f => assert.equal(f.openCalls, 1))
})

for (const boxed of [false, true]) {
  test(`craft withdrawal excludes peer writes from the first read through the slot receipt (boxed=${boxed})`, async () => {
    let f
    f = fixture({ beforeOpen () {
      assert.ok(f.warehouse.warehouseState.barrelLeases.get(f.chest.chestId) === f.warehouse.leaseOwner)
      const peer = new Warehouse({}, f.db, f.catalog, f.warehouse.config, null, f.warehouse.warehouseState)
      assert.throws(() => peer.leaseBarrel(f.chest.chestId), /其他任务占用/)
    } })
    try {
      if (boxed) {
        const Item = require('prismarine-item')(f.catalog.mcData)
        const box = new Item(f.catalog.mcData.itemsByName.shulker_box.id, 1)
        const info = f.catalog.fromPrismarineItem(box)
        f.server.updateSlot(0, box)
        f.db.replaceChestSlots(f.chest.chestId, [{ ...info, slot: 0 }], { cause: 'deposit', owner: 'alice' })
        const taken = await f.warehouse.takeOneShulkerFromChest(f.chest, info.itemKey, [0], { lease: true, ownerUuid: 'alice' })
        assert.equal(f.catalog.fromPrismarineItem(taken).itemKey, info.itemKey)
        assert.equal(f.db.getBalance('alice', info.itemKey), 0)
      } else {
        const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([{ itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true })
        assert.equal(result.withdrawn.reduce((sum, value) => sum + value.amount, 0), 4)
      }
      assert.equal(f.warehouse.warehouseState.barrelLeases.size, 0)
      assert.equal(f.warehouse.warehouseState.barrelSlotLeases.size, 0)
      assert.deepEqual(f.listenerCounts(), f.initialListeners)
    } finally { f.db.close() }
  })
}

test('a stale route amount uses fresh matching owner stock after a peer completed its withdrawal', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const planned = f.db.listSlotsForItemKey(f.stoneKey, 'alice')
    const remaining = f.catalog.fromItemIdAmount('minecraft:stone', 8)
    f.server.updateSlot(0, new Item(f.catalog.mcData.itemsByName.stone.id, 8))
    f.db.runWithBotContext({ botId: 'peer' }, () => f.db.replaceChestSlots(f.chest.chestId, [{ ...remaining, slot: 0 }], {
      cause: 'withdraw', takes: [{ slot: 0, ownerUuid: 'alice', itemKey: f.stoneKey, amount: 4 }]
    }))
    // Route selection saw 12 before the peer's completed receipt; the new
    // independent packet and current slot ledger both prove the remaining 8.
    f.db.listSlotsForItemKey = () => planned
    const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([{ itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true })
    assert.equal(result.withdrawn.reduce((sum, value) => sum + value.amount, 0), 4)
    assert.deepEqual(result.missing, [])
    assert.equal(f.db.getBalance('alice', f.stoneKey), 4)
    assert.equal(f.bot.inventory.items()[0].count, 4)
  } finally { f.db.close() }
})

test('craft split withdrawal waits for each server response before sending the next click', async () => {
  const f = fixture({ responseDelayMs: 20 })
  try {
    const container = await f.warehouse.openContainerAt(f.chest)
    const moved = await f.warehouse.tryWithdrawExactFrom(container, f.stoneKey, 4, [], { requireServerEvidence: true })
    assert.equal(moved, 4)
    assert.deepEqual(f.bot.inventory.items().map(value => [value.name, value.count]), [['stone', 4]])
    assert.equal(container.selectedItem, null)
    assert.equal(f.maxPendingResponses(), 1)
  } finally { f.db.close() }
})

test('craft split withdrawal refuses a protocol without click confirmation', async () => {
  const f = fixture()
  try {
    const container = await f.warehouse.openContainerAt(f.chest)
    f.bot.supportFeature = () => false
    await assert.rejects(
      f.warehouse.tryWithdrawExactFrom(container, f.stoneKey, 4, [], { requireServerEvidence: true }),
      /无法逐次确认合成拆分点击/
    )
    assert.equal(f.maxPendingResponses(), 0)
    assert.deepEqual(f.bot.inventory.items(), [])
  } finally { f.db.close() }
})

test('craft batch rereads the same barrel once after a transient local window mismatch', async () => {
  await runBatch({
    afterOpen: (bot, openCount) => {
      if (openCount !== 1) return
      const Item = require('prismarine-item')(bot.registry)
      bot.currentWindow.updateSlot(0, new Item(bot.registry.itemsByName.dirt.id, 1))
    }
  }, f => assert.equal(f.openCalls, 2))
})

test('craft batch stops after one reread when the target barrel window is still inconsistent', async () => {
  const f = fixture({
    afterOpen: bot => {
      const Item = require('prismarine-item')(bot.registry)
      bot.currentWindow.updateSlot(0, new Item(bot.registry.itemsByName.dirt.id, 1))
    }
  })
  try {
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.openCalls, 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0).amount, 12)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch refreshes only the stable target barrel record when the ledger drifted', async () => {
  const f = fixture({
    beforeOpen: bot => {
      const Item = require('prismarine-item')(bot.registry)
      f.server.updateSlot(0, new Item(bot.registry.itemsByName.stone.id, 8))
      f.server.updateSlot(1, new Item(bot.registry.itemsByName.dirt.id, 2))
    }
  })
  try {
    const unrelated = { chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' }
    f.db.upsertChest(unrelated)
    f.db.replaceChestSlots(unrelated.chestId, [{ ...f.catalog.fromItemIdAmount('minecraft:dirt', 3), slot: 0 }])
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true, operationId: 'craft:test' }), error => {
      assert.equal(error.uncertainTransfer, true)
      assert.equal(error.recoveryChestDiff.chestId, '0,64,0')
      assert.deepEqual(error.recoveryChestDiff.chest, { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' })
      assert.deepEqual(error.recoveryChestDiff.missing.map(item => [item.itemId, item.amount]), [['minecraft:stone', 4]])
      assert.deepEqual(error.recoveryChestDiff.extra.map(item => [item.itemId, item.amount]), [['minecraft:dirt', 2]])
      assert.deepEqual(error.recoveryChestDiff.addedToMomo.map(item => [item.itemId, item.amount]), [['minecraft:dirt', 2]])
      assert.deepEqual(error.recoveryChestDiff.removedFromMomo, [])
      // 格子账跟着实物走：少掉的 4 个石头记在石头格的主人名下，留一条缺失异常，不再有定不了归属的差额。
      assert.deepEqual(error.recoveryChestDiff.unresolved, [])
      assert.deepEqual(f.db.db.prepare(
        "SELECT kind, owner_uuid AS ownerUuid, item_id AS itemId, amount FROM inventory_mismatches WHERE kind = 'missing'").all(),
      [{ kind: 'missing', ownerUuid: 'alice', itemId: 'minecraft:stone', amount: 4 }])
      return true
    })
    assert.equal(f.openCalls, 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.chestId === '0,64,0' && row.slot === 0).amount, 8)
    assert.equal(f.db.listChestSlots().find(row => row.chestId === '0,64,0' && row.slot === 1).amount, 2)
    assert.equal(f.db.listChestSlots().find(row => row.chestId === '1,64,0' && row.slot === 0).amount, 3)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch rolls back the target barrel refresh when reconciliation fails', async () => {
  const f = fixture({
    beforeOpen: bot => {
      const Item = require('prismarine-item')(bot.registry)
      f.server.updateSlot(0, new Item(bot.registry.itemsByName.stone.id, 8))
      f.server.updateSlot(1, new Item(bot.registry.itemsByName.dirt.id, 2))
    }
  })
  try {
    // 对账在整桶改写之后登记差异：让这一步失败，刷新必须一起回滚。
    f.db.recordSlotLedgerAnomalies = () => { throw new Error('注入对账失败') }
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true, operationId: 'craft:test' }), /注入对账失败/)
    assert.equal(f.openCalls, 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.deepEqual(f.db.listChestSlots().filter(row => row.chestId === '0,64,0')
      .map(row => [row.slot, row.amount]), [[0, 12]])
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch accepts the live player slots when bot inventory still has an old mirror', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    f.bot.inventory.updateSlot(9, new Item(f.catalog.mcData.itemsByName.dirt.id, 1))
    const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true })
    assert.deepEqual(result.withdrawn.map(value => [value.itemId, value.amount]), [['minecraft:stone', 4]])
    assert.deepEqual(f.bot.inventory.items().map(value => [value.name, value.count]), [['stone', 4]])
    assert.equal(f.bot.currentWindow, null)
  } finally { f.db.close() }
})

test('failed craft withdrawal logs window and invalidating packet metadata', async () => {
  const f = fixture({ afterOpen: bot => bot._client.emit('set_cursor_item', {
    contents: { itemCount: 1, itemId: f.catalog.mcData.itemsByName.stone.id }
  }) })
  const events = []
  try {
    await assert.rejects(CraftController.prototype.measurePhase.call({
      debug: (event, details) => events.push({ event, ...details })
    }, 'withdraw', { operationId: 'craft:test', stepId: '0:0+4' }, () => f.warehouse.withdrawCraftBatchAllocationsLocked([
      { itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }
    ], { requireServerEvidence: true })), /没有收到当前容器完整的服务端快照/)
    const failure = events.find(event => event.event === 'controller.phase_failure')
    const snapshot = failure.containerSnapshot
    assert.equal(snapshot.reason, 'no_current_content')
    assert.equal(snapshot.protocolVersion, 774)
    assert.equal(snapshot.windowId, 5)
    assert.equal(snapshot.currentWindowId, 5)
    assert.equal(snapshot.expectedSlotCount, 63)
    assert.equal(snapshot.chestId, '0,64,0')
    assert.deepEqual(snapshot.lastInvalidation.previousContent, { windowId: 5, stateId: 1, slotCount: 63 })
    assert.deepEqual(JSON.parse(JSON.stringify(snapshot.packets)), [
      { event: 'open_window', windowId: 5 },
      { event: 'window_items', windowId: 5, stateId: 1, slotCount: 63 },
      { event: 'set_cursor_item', invalidated: true }
    ])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0).amount, 12)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('failed craft opening does not overwrite the inventory refreshed after a server close', async () => {
  const f = fixture({ afterOpen: bot => {
    const Item = require('prismarine-item')(bot.registry)
    bot._client.emit('close_window', { windowId: bot.currentWindow.id })
    const items = Array.from({ length: 46 }, () => ({ itemCount: 0 }))
    items[36] = Item.toNotch(new Item(bot.registry.itemsByName.iron_ingot.id, 1))
    bot._client.emit('window_items', { windowId: 0, stateId: 2, items, carriedItem: { itemCount: 0 } })
  } })
  const writes = []
  f.bot._client.write = (name, packet) => writes.push([name, packet.windowId])
  try {
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([
      { itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }
    ], { requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.bot.inventory.slots[36]?.name, 'iron_ingot')
    assert.deepEqual(writes, [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0).amount, 12)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})
test('craft batch reopens a barrel when its revision changes during transfer', async () => {
  await runBatch({ mutateRevision: true }, f => assert.equal(f.openCalls, 2))
})

test('craft batch fails closed when a partial split receives no cursor evidence', async () => {
  const f = fixture({ sendContent: false })
  try {
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([{
      itemKey: f.stoneKey,
      amount: 4,
      ownerUuid: 'alice',
      displayName: '石头'
    }], { requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch reuses one confirmed barrel for different materials', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const iron = new Item(f.catalog.mcData.itemsByName.iron_ingot.id, 4)
    const ironRow = f.catalog.fromPrismarineItem(iron)
    f.server.updateSlot(1, iron)
    f.db.replaceChestSlots('0,64,0', [
      { ...f.catalog.fromItemIdAmount('minecraft:stone', 12), slot: 0 },
      { ...ironRow, slot: 1, amount: 4 }
    ], { cause: 'deposit', owner: 'alice' })
    const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([
      { itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' },
      { itemKey: ironRow.itemKey, amount: 2, ownerUuid: 'alice' }
    ], { requireServerEvidence: true })
    assert.deepEqual(result.withdrawn.map(value => [value.itemId, value.amount]).sort(), [['minecraft:iron_ingot', 2], ['minecraft:stone', 4]])
    assert.deepEqual(f.bot.inventory.items().map(value => [value.name, value.count]).sort(), [['iron_ingot', 2], ['stone', 4]])
    assert.equal(f.openCalls, 1)
    assert.deepEqual(f.db.listChestSlots().map(row => [row.slot, row.amount]), [[0, 8], [1, 2]])
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch refuses a partial split when the server never supplies cursor evidence', async () => {
  const f = fixture({ sendContent: false, rejectTransfer: true })
  try {
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([
      { itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }
    ], { requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.openCalls, 1)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0).amount, 12)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('craft batch refuses to finish when the player crafting grid becomes occupied', async () => {
  const f = fixture({ dirtyCraftSlot: true })
  try {
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([
      { itemKey: f.stoneKey, amount: 4, ownerUuid: 'alice' }
    ], { requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.bot.currentWindow, null)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  } finally { f.db.close() }
})

test('取盒初读为空，独立完整回包与窗口一致才核销原格', async t => {
  for (const mismatch of [true, false]) {
    const f = fixture({ afterOpen (bot, n) {
      if (mismatch && n === 2) {
        const Item = require('prismarine-item')(bot.registry)
        bot.currentWindow.updateSlot(0, new Item(bot.registry.itemsByName.stone.id, 1))
      }
    } })
    t.after(() => f.db.close())
    const box = f.catalog.fromItemIdAmount('minecraft:shulker_box', 1)
    f.db.replaceChestSlots(f.chest.chestId, [{ ...box, slot: 0 }], { cause: 'deposit', owner: 'alice' })
    f.server.updateSlot(0, null)
    const take = f.warehouse.takeOneShulkerFromChest(f.chest, box.itemKey, [0], { lease: true, ownerUuid: 'alice' })
    if (mismatch) await assert.rejects(take, /不一致/)
    else assert.equal(await take, null)
    assert.equal(f.openCalls, 2)
    assert.equal(f.db.getBalance('alice', box.itemKey), mismatch ? 1 : 0)
    assert.deepEqual(f.listenerCounts(), f.initialListeners)
  }
})
