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

function invalidateOpening (f, window) {
  // Mineflayer mirrors this superseded player view into bot.inventory on close.
  // The server's real backpack in the fixture is separate.
  window.updateSlot(27, makeItem('bamboo_slab', 64))
  window.updateSlot(28, makeItem('bamboo_slab', 14))
  f.bot._client.emit('set_slot', { windowId: window.id, slot: 27, item: notch(window.slots[27]) })
}

test('a superseded opening rereads the server backpack and reopens the leased barrel before one take', async t => {
  const f = fixture(t)
  f.player.updateSlot(9, makeItem('oak_trapdoor', 8))
  let opens = 0
  const listeners = f.bot._client.listenerCount('window_items')
  f.warehouse.openContainerAt = async () => {
    assert.equal(f.warehouse.warehouseState.barrelLeases.get(f.chest.chestId), f.warehouse.leaseOwner)
    const window = await f.open()
    if (++opens === 1) invalidateOpening(f, window)
    else assert.equal(f.bot.inventory.slots[9].name, 'oak_trapdoor')
    return window
  }
  const take = await f.take()
  assert.equal(take.slot, 44)
  assert.equal(opens, 2)
  assert.deepEqual(f.transfers().map(p => [p.windowId, p.slot, p.mode]), [[6, 1, 1]])
  assert.equal(f.bot._client.listenerCount('window_items'), listeners)
  assert.equal(f.balance(), 0)
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
  const retry = f.events.find(e => e.event === 'shulker_source_snapshot_retry')
  assert.equal(retry.containerSnapshot.reason, 'no_current_content')
  assert.equal(retry.containerSnapshot.lastInvalidation.event, 'set_slot')
  assert.equal(retry.containerSnapshot.lastInvalidation.slot, 27)
})

test('two short source snapshots on 26.3 produce an empty original web receipt without a second job', async t => {
  const f = fixture(t, { version: '26.3' })
  const { db, warehouse, bot, config } = f
  const game = warehouse.catalog
  const GameItem = require('prismarine-item')(bot.registry)
  const target = game.fromPrismarineItem(new GameItem(bot.registry.itemsByName.smooth_quartz.id, 1))
  db.upsertItem(target)
  const allocation = { ...target, amount: 51, ownerUuid: 'alice', withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: f.info.itemKey, sourceBoxCount: 1, sourceContainedAmountPerBox: 162 }
  let opens = 0
  warehouse.openContainerAt = async () => {
    const window = await f.open()
    opens++
    bot._client.emit('container_set_content', { containerId: window.id, slots: [], carriedItem: { itemCount: 0 } })
    return window
  }
  warehouse.orderChestGroupsForWithdrawal = groups => groups
  warehouse.goHomeIfAway = async () => {}
  const service = new CloudStoreService(bot, db, game, warehouse, config)
  const user = { uuid: 'alice', username: 'Alice' }
  const requestId = require('node:crypto').randomUUID()
  const jobs = []
  service.getPlayer = () => user
  service.resolveWebStorageOwner = () => user
  service.normalizeWebWithdrawRequests = (_, requests) => requests
  service.planAndReserveWithdraw = async () => ({ notices: [], allocations: [allocation] })
  service.msg = () => {}
  service.enqueueTask = (_, type, run) => { jobs.push(run); return Promise.resolve() }
  const submit = () => service.startWebWithdrawMany(user, user.uuid, [allocation], user.username, { requestId })
  submit()
  await jobs[0](service)
  submit()
  const result = db.withdrawRequest(user.uuid, user.uuid, requestId)
  assert.equal(opens, 2)
  assert.equal(jobs.length, 1)
  assert.equal(result.status, 'no_delivery')
  assert.deepEqual(result.receipt.delivered, [])
  assert.equal(f.transfers().length, 0)
  assert.equal(f.balance(), 1)
  assert.equal(db.getRecoveryTask(service.botId), null)
})

test('two failed opens never click and recovery reads the six real stacks instead of stale bamboo', async t => {
  const f = fixture(t)
  const stacks = [['oak_trapdoor', 8], ['diorite_wall', 10], ['smooth_quartz_stairs', 21],
    ['lantern', 8], ['dark_oak_trapdoor', 15], ['cherry_planks', 60]]
  stacks.forEach(([name, n], index) => f.player.updateSlot(index + 9, makeItem(name, n)))
  let opens = 0
  f.warehouse.openContainerAt = async () => {
    const window = await f.open()
    opens++
    invalidateOpening(f, window)
    return window
  }
  await assert.rejects(f.take(), /没有收到当前容器完整的服务端快照/)
  assert.equal(opens, 2)
  assert.equal(f.balance(), 1)
  assert.equal(f.transfers().length, 0)
  assert.deepEqual(f.db.listSlotLedgerPending(), [])
  assert.equal(f.bot.playerMenuNeedsReread, true)
  assert.equal(f.events.find(e => e.event === 'shulker_take_box_failed').containerSnapshot.windowId, 6)
  await f.warehouse.recoverWithdrawBeforeInventory()
  assert.deepEqual(f.bot.inventory.items().map(i => [i.name, i.count]), stacks)
  let recorded
  f.warehouse.recordOwnerDeposit = (type, status, owner, label, items) => { recorded = items }
  f.warehouse.depositAllPossible = async () => {
    const deposited = catalog.aggregatePrismarineItems(f.player.items())
    for (const item of f.bot.inventory.items()) f.bot.inventory.updateSlot(item.slot, null)
    return { deposited }
  }
  await f.warehouse.depositInventoryWithoutBalance('withdraw_residual_recovery', '', { ownerUuid: 'alice' })
  assert.equal(recorded.reduce((sum, row) => sum + row.amount, 0), 122)
  assert.equal(recorded.some(row => row.itemId === 'minecraft:bamboo_slab'), false)
})

for (const issue of ['none', 'different inventory', 'no final reply', 'pending ledger']) {
  test(`returning a pre-click pick needs matching physical inventory and a clean finish: ${issue}`, async t => {
    const f = fixture(t)
    f.player.updateSlot(9, makeItem('oak_trapdoor', 8))
    const picked = catalog.aggregatePrismarineItems(f.player.items())
    if (issue === 'different inventory') f.player.updateSlot(9, makeItem('dirt', 8))
    if (issue === 'pending ledger') f.warehouse.hasPendingOwnSlotLedger = () => true
    f.bot.inventory.updateSlot(9, makeItem('bamboo_slab', 64))
    f.warehouse.nextDepositChest = () => f.chest
    if (issue === 'no final reply') {
      const deposit = f.warehouse.depositInventoryWithoutBalance.bind(f.warehouse)
      f.warehouse.depositInventoryWithoutBalance = async (...args) => {
        const result = await deposit(...args)
        f.setPlayerReply(false)
        return result
      }
    }
    const returned = f.warehouse.returnUndeliveredPick(picked, 'alice', 'original-id')
    if (issue === 'none') {
      await returned
      assert.equal(f.db.getBalance('alice', picked[0].itemKey), 8)
      assert.equal(f.player.items().length, 0)
      assert.equal(f.bot.playerMenuNeedsReread, false)
    } else {
      await assert.rejects(returned)
      if (issue === 'no final reply') assert.equal(f.bot.playerMenuNeedsReread, true)
      else assert.equal(f.transfers().length, 0)
    }
    assert.equal(f.balance(), 1)
  })
}

for (const issue of ['no player reply', 'changed offhand', 'changed cursor', 'foreign window']) {
  test(`a failed source open stops without a take or retry on ${issue}`, async t => {
    const f = fixture(t)
    let opens = 0
    f.warehouse.openContainerAt = async () => {
      const window = await f.open()
      opens++
      const item = notch(makeItem('stone'))
      if (issue === 'no player reply') f.setPlayerReply(false)
      if (issue === 'changed offhand') f.bot._client.emit('set_slot', { windowId: 0, slot: 45, item })
      if (issue === 'changed cursor') f.bot._client.emit('set_cursor_item', { contents: item })
      if (issue === 'foreign window') f.bot.currentWindow = { id: 77 }
      invalidateOpening(f, window)
      return window
    }
    await assert.rejects(f.take())
    assert.equal(opens, 1)
    assert.equal(f.transfers().length, 0)
    assert.equal(f.balance(), 1)
    assert.equal(f.bot.playerMenuNeedsReread, true)
    if (issue === 'foreign window') assert.equal(f.bot.currentWindow.id, 77)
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
