'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
require('../src/via').activate()
const injectInventory = require('mineflayer/lib/plugins/inventory')
const Warehouse = require('../src/warehouse')
const CloudStoreService = require('../src/service')
const StoreDb = require('../src/db')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')
const { installInventorySync } = require('../src/via/sync-compat')

const catalog = new ItemCatalog('1.21.11')
const Item = require('prismarine-item')(catalog.mcData)
const notch = item => item ? Item.toNotch(item) : { itemCount: 0 }
const makeItem = (name, amount = 1) => new Item(catalog.mcData.itemsByName[name].id, amount)

function fixture (t, { box = 'purple_shulker_box', amount = 1, timeout = 60, version = '1.21.11', onMove } = {}) {
  const game = version === '1.21.11' ? catalog : new ItemCatalog(version)
  const windows = require('prismarine-windows')(version)
  const VersionItem = require('prismarine-item')(game.mcData)
  const encode = item => item ? VersionItem.toNotch(item) : { itemCount: 0 }
  const serializer = require('minecraft-protocol').createSerializer({ state: 'play', version })
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'EvidenceBot'
  config.timing.containerClickIntervalMs = 0
  config.timing.containerSettleMs = 0
  config.craft.confirmTimeoutMs = timeout
  const chest = { chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' }
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const source = new VersionItem(game.mcData.itemsByName[box].id, amount)
  const info = game.fromPrismarineItem(source)
  const barrel = Array(27).fill(null)
  barrel[1] = source
  db.upsertChest(chest)
  db.replaceChestSlots(chest.chestId, [{ ...info, slot: 1 }], { cause: 'deposit', owner: 'alice' })
  const bot = Object.assign(new EventEmitter(), {
    username: 'EvidenceBot', version, registry: game.mcData, supportFeature: game.mcData.supportFeature,
    _client: new EventEmitter(), entity: { position: { x: 1, y: 64, z: 0 } }
  })
  const packets = []
  let stateId = 0
  let current
  let replyToPlayer = true
  const contents = window => bot._client.emit('window_items', {
    windowId: window.id, stateId: ++stateId, items: window.slots.map(encode), carriedItem: encode(window.selectedItem)
  })
  const saveWindow = () => {
    if (!current) return
    for (let slot = 0; slot < 27; slot++) barrel[slot] = current.slots[slot]
    for (let index = 0; index < 36; index++) player.updateSlot(index + 9, current.slots[27 + index])
    player.selectedItem = current.selectedItem
    current = null
  }
  bot._client.write = (name, data) => {
    assert.ok(serializer.createPacketBuffer({ name, params: data }).length)
    packets.push({ name, ...data })
    if (name === 'close_window') return saveWindow()
    assert.equal(name, 'window_click')
    if (data.windowId === 0) {
      assert.equal(data.slot, -1, 'window 0 reread must not touch an item')
      if (replyToPlayer) contents(player)
      return
    }
    assert.equal(current?.id, data.windowId)
    if (data.slot === -1) return contents(current)
    const apply = () => current.acceptClick({ ...data, item: current.slots[data.slot] })
    if (onMove?.({ data, apply, window: current, reply: contents })) return
    apply()
    contents(current)
  }
  injectInventory(bot, { hideErrors: false })
  installInventorySync(bot)
  let windowId = 5
  const open = async () => {
    current = windows.createWindow(windowId++, 'minecraft:generic_9x3', 'Barrel')
    for (let slot = 0; slot < 27; slot++) current.updateSlot(slot, barrel[slot])
    for (let index = 0; index < 36; index++) current.updateSlot(27 + index, player.slots[index + 9])
    bot._client.emit('open_window', { windowId: current.id, inventoryType: current.type, windowTitle: 'Barrel' })
    contents(current)
    const window = bot.currentWindow
    window.close = () => bot.closeWindow(window)
    return window
  }
  const warehouse = new Warehouse(bot, db, game, config)
  warehouse.openContainerAt = open
  const events = []
  warehouse.trace = (phase, event, data) => events.push({ event, ...data })
  return {
    warehouse, db, bot, chest, info, packets, events, barrel, player, config, open,
    setPlayerReply: value => { replyToPlayer = value },
    balance: () => db.getBalance('alice', info.itemKey),
    take: () => warehouse.takeOneShulkerFromChest(chest, info.itemKey, [1], { lease: true, ownerUuid: 'alice' }),
    transfers: () => packets.filter(p => p.name === 'window_click' && p.slot >= 0),
    closeByServer: () => {
      const id = current.id
      saveWindow()
      bot._client.emit('close_window', { windowId: id })
    }
  }
}

for (const version of ['1.21.11', '26.3']) {
  test(`source shulker uses one confirmed shift click and finds slot 44 after a stale slot on ${version}`, async t => {
    const f = fixture(t, { version })
    const GameItem = require('prismarine-item')(f.bot.registry)
    f.bot.inventory.updateSlot(44, new GameItem(f.bot.registry.itemsByName.cobblestone.id, 1))
    const take = await f.take()
    assert.equal(take.slot, 44)
    assert.equal(f.warehouse.catalog.fromPrismarineItem(take).itemKey, f.info.itemKey)
    assert.deepEqual(f.transfers().map(p => [p.slot, p.mode, p.stateId]), [[1, 1, -1]])
    assert.equal(f.balance(), 0)
    assert.deepEqual(f.db.listSlotLedgerPending(), [])
    assert.deepEqual(f.events.find(e => e.event === 'shulker_take_box_baseline').staleBotOnlySlots.map(row => row.slot), [44])
    assert.equal(f.events.find(e => e.event === 'shulker_take_box_confirmed').destinationSlot, 44)
  })
}

test('late rejection never debits the source or reports delivery from predicted slots', async t => {
  const f = fixture(t, { timeout: 400, onMove ({ window, reply }) {
    setTimeout(() => reply(window), 285)
    return true
  } })
  const check = f.take()
  await new Promise(resolve => setTimeout(resolve, 260))
  assert.equal(f.balance(), 1)
  assert.equal(f.db.listSlotLedgerPending().length, 1)
  await assert.rejects(check, error => error.uncertainTransfer === true && !error.withdrawalUnresolved)
  assert.equal(f.balance(), 1)
  assert.equal(f.barrel[1].count, 1)
  assert.equal(f.player.slots[44], null)
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
  assert.equal(f.transfers().length, 1)
  const failed = f.events.find(e => e.event === 'shulker_take_box_failed')
  assert.equal(failed.chestRefreshed, false)
  assert.equal(failed.confirmation.lastMismatch.sourceEmpty, false)
})

test('lost take reply rolls the actual shulker back to the original slot with its original owner', async t => {
  const f = fixture(t, { onMove ({ data, apply }) {
    if (data.mode !== 1) return false
    apply()
    return true
  } })
  f.player.updateSlot(9, makeItem('purple_shulker_box'))
  await assert.rejects(f.take(), error => error.uncertainTransfer === true && !error.withdrawalUnresolved)
  assert.equal(f.balance(), 1)
  assert.equal(f.barrel[1].count, 1)
  assert.equal(f.player.slots[9].name, 'purple_shulker_box', 'existing identical box is untouched')
  assert.equal(f.player.slots[44], null)
  assert.equal(f.db.listSlotOwners(f.chest.chestId).get(1), 'alice')
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
  assert.deepEqual(f.transfers().map(p => [p.slot, p.mode]), [[1, 1], [62, 0], [1, 0]])
  assert.equal(f.events.find(e => e.event === 'shulker_take_box_recovered').result, 'source_returned')
  const service = Object.create(CloudStoreService.prototype)
  const owners = service.withdrawOwnersByKey([{
    itemKey: 'material', withdrawMode: 'shulker_extract', sourceShulkerItemKey: f.info.itemKey, ownerUuid: 'alice'
  }], { uuid: 'other' })
  assert.equal(owners.get(f.info.itemKey), 'alice')
})

for (const issue of ['ambiguous', 'identity-changed']) {
  test(`unknown source box result keeps its pending row and logs the actual backpack: ${issue}`, async t => {
    const f = fixture(t, { onMove ({ data, apply, window, reply }) {
      if (data.mode !== 1) return false
      apply()
      if (issue === 'ambiguous') window.updateSlot(61, makeItem('purple_shulker_box'))
      else window.updateSlot(62, makeItem('cyan_shulker_box'))
      reply(window)
      return true
    } })
    await assert.rejects(f.take(), error => error.uncertainTransfer === true && error.withdrawalUnresolved === true)
    assert.equal(f.balance(), 1)
    assert.equal(f.db.listSlotLedgerPending()[0].context.sourceBoxTake.itemKey, f.info.itemKey)
    assert.equal(f.transfers().length, 1)
    assert.throws(() => f.warehouse.replaceSyncedChestSlots(f.chest.chestId, []), /源潜影盒待核对/)
    const failed = f.events.find(e => e.event === 'shulker_take_box_failed')
    assert.equal(failed.serverInventoryConfirmed, true)
    assert.equal(failed.exactKeyMatches.length, issue === 'ambiguous' ? 2 : 0)
    assert.equal(failed.confirmation.lastMismatch.sourceEmpty, true)
    assert.equal(failed.confirmation.lastMismatch.playerChanges.length, issue === 'ambiguous' ? 2 : 1)
    const recovery = f.events.find(e => e.event === 'shulker_take_box_recovery_failed')
    assert.match(recovery.message, /无法唯一/)
  })
}

test('authoritative close evidence is required and a later recovery honors durable source ownership', async t => {
  const f = fixture(t)
  f.setPlayerReply(false)
  await assert.rejects(f.take(), error => error.withdrawalUnresolved === true)
  assert.equal(f.balance(), 1)
  assert.equal(f.db.listSlotLedgerPending()[0].context.sourceBoxTake.slot, 1)
  assert.equal(f.barrel[1], null)
  assert.equal(f.player.slots[44].name, 'purple_shulker_box')

  f.setPlayerReply(true)
  const next = new Warehouse(f.bot, f.db, catalog, f.config)
  next.openContainerAt = f.open
  await next.recoverWithdrawBeforeInventory()
  assert.equal(f.barrel[1].name, 'purple_shulker_box')
  assert.equal(f.player.slots[44], null)
  assert.equal(f.balance(), 1)
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
})

test('a lost split acknowledgment and lost in-flight snapshot still return the real cursor before retrying once', async t => {
  let loseReply = true
  const f = fixture(t, { box: 'stone', amount: 64, onMove ({ data, apply }) {
    if (!loseReply || data.slot !== 1) return false
    loseReply = false
    apply()
    return true
  } })
  const write = f.bot._client.write
  let missedProbe = false
  f.bot._client.write = (name, data) => {
    if (!loseReply && !missedProbe && name === 'window_click' && data.windowId > 0 && data.slot === -1) {
      missedProbe = true
      return
    }
    return write(name, data)
  }
  f.warehouse.resolveContainerApproach = () => ({ status: 'ready', distance: 0 })
  f.warehouse.planWithdrawRoute = (jobs, { visited }) => !jobs.length || visited.has(f.chest.chestId) ? [] : [{
    ...f.chest, serves: new Map([[jobs[0], { own: 64, claim: 0 }]])
  }]
  const service = new CloudStoreService(f.bot, f.db, catalog, f.warehouse, f.config)
  const plan = [{ ...f.info, ownerUuid: 'alice', amount: 32 }]
  const result = await service.withdrawBatchWithQuantityGuard(plan, { storageOwner: { uuid: 'alice' }, multiItemWithdraw: true })
  assert.equal(result.withdrawn[0].amount, 32)
  assert.equal(f.balance(), 32)
  assert.equal(f.barrel[1].count, 32)
  assert.equal(f.player.selectedItem, null)
  assert.equal(f.player.items().reduce((n, item) => n + item.count, 0), 32)
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
  const error = f.events.find(e => e.event === 'slot_take_failed')
  assert.equal(missedProbe, true)
  assert.match(error.message, /木桶取货/)
  assert.doesNotMatch(error.message, /craft window/)
  assert.ok(f.packets.some(p => p.windowId > 0 && p.slot === -1), 'recovery reads the live window without guessing')
  assert.equal(f.transfers().filter(p => p.slot === 1).length, 3, 'one lost click, one cursor return, one retry')
})

test('direct player inventory updates map to menu slots without changing the wire event', t => {
  const f = fixture(t)
  const observed = []
  f.bot._client.on('set_player_inventory', packet => observed.push(packet.slotId))
  for (const slotId of [0, 8, 12, 36, 37, 38, 39, 40, 41]) {
    f.bot._client.emit('set_player_inventory', { slotId, contents: notch(makeItem('stone')) })
  }
  assert.deepEqual(observed, [0, 8, 12, 36, 37, 38, 39, 40, 41])
  assert.deepEqual(f.bot.inventory.items().map(item => item.slot), [12, 36, 44])
  assert.deepEqual(f.bot.inventory.slots.flatMap((item, slot) => item ? [slot] : []), [5, 6, 7, 8, 12, 36, 44, 45])
})

test('passive window closure requires an independent backpack reread before using its contents', async t => {
  const f = fixture(t)
  await f.open()
  f.player.updateSlot(44, makeItem('dirt'))
  // Place server-side residue in the active menu before closing it passively.
  f.bot._client.emit('set_slot', { windowId: f.bot.currentWindow.id, slot: 62, item: notch(makeItem('dirt')) })
  f.closeByServer()
  f.player.updateSlot(44, makeItem('dirt'))
  assert.equal(f.bot.inventory.slots[44], null)
  assert.equal(f.bot.playerMenuNeedsReread, true)
  await f.warehouse.ensureWithdrawPlayerMenuFresh()
  assert.equal(f.bot.inventory.slots[44].name, 'dirt')
  assert.equal(f.bot.playerMenuNeedsReread, false)
})
