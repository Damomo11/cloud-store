'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const { DEFAULT_CONFIG } = require('../../src/config')

function fixture (options = {}) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.timing.containerSettleMs = 0
  config.debug = false
  const catalog = new ItemCatalog(config.server.version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const Item = require('prismarine-item')(catalog.mcData)
  const windows = require('prismarine-windows')(config.server.version)
  const make = (count) => new Item(catalog.mcData.itemsByName.stick.id, count)
  const db = new StoreDb(':memory:', config)
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.closeWindow = window => { if (bot.currentWindow === window) bot.currentWindow = null }
  bot.inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const depositAmounts = options.depositAmounts || [4]
  if (!options.withdraw) depositAmounts.forEach((amount, slot) => bot.inventory.updateSlot(9 + slot, make(amount)))
  bot.username = 'CraftBot'
  const server = options.withdraw ? { chest: make(4), player: null } : { chest: null, player: make(4) }
  let packetMode = options.packetMode
  // 格子账下取货只动主人自己的格子：预置的木棍记在 alice 名下。
  if (options.withdraw) db.replaceChestSlots(chest.chestId, [{ ...catalog.fromPrismarineItem(server.chest), slot: 0, amount: 4 }], { cause: 'deposit', owner: 'alice' })
  let opens = 0
  const openedChestIds = []
  let withdrawals = 0
  let transfers = 0
  let probes = 0
  let current
  let serverSlots
  bot.clickWindow = async (slot, mouseButton, mode) => {
    current.acceptClick({ slot, mouseButton, mode, item: current.slots[slot] })
    if (options.accepted !== false) {
      server.chest = make(4)
      server.player = null
    }
  }
  if (options.modern) {
    bot.registry = catalog.mcData
    bot.supportFeature = name => name === 'stateIdUsed'
    bot._client.write = (name, packet) => {
      assert.equal(name, 'window_click')
      assert.equal(packet.stateId, -1)
      if (packet.slot === -1) {
        probes++
        if (options.ignoreProbe) return
        bot._client.emit('window_items', {
          windowId: current.id,
          stateId: 2,
          items: current.slots.map(item => Item.toNotch(item)),
          carriedItem: Item.toNotch(options.cursorOnProbe ? make(1) : null)
        })
        return
      }
      transfers++
      if (options.ignoreTransferAt === transfers) return
      current.acceptClick({ ...packet, item: current.slots[packet.slot] })
      server.chest = make(4)
      server.player = null
      if (options.depositAmounts) serverSlots = [...current.slots]
      if (options.lostReplyAt === transfers) return
      const response = { windowId: current.id, stateId: 1,
        items: current.slots.map(item => Item.toNotch(item)), carriedItem: Item.toNotch(null) }
      if (options.transferMode === 'old') {
        response.items[0] = Item.toNotch(null)
        response.items[current.inventoryStart] = Item.toNotch(make(4))
      }
      if (options.transferMode === 'cursor') response.carriedItem = Item.toNotch(make(1))
      if (options.transferMode === 'missing') delete response.carriedItem
      bot._client.emit('window_items', response)
      if (options.staleDeltaAfterConfirmation) {
        bot._client.emit('set_cursor_item', { contents: Item.toNotch(make(1)) })
      }
      if (options.closeAfterClick && packet.windowId !== 0) bot.closeWindow(current)
    }
    config.craft = { ...config.craft, confirmTimeoutMs: options.lostReplyAt ? 1500 : 250 }
  }
  const warehouse = new Warehouse(bot, db, catalog, config)
  if (options.withdraw) warehouse.tryWithdrawExactFrom = async container => {
    withdrawals++
    if (options.uncertain) {
      const error = new Error('uncertain withdraw')
      error.uncertainTransfer = true
      throw error
    }
    container.updateSlot(0, null)
    container.updateSlot(container.inventoryStart, make(4))
    if (options.accepted !== false) {
      server.chest = null
      server.player = make(4)
    }
    return 4
  }
  warehouse.openContainerAt = async chest => {
    opens++
    openedChestIds.push(chest.chestId)
    current = windows.createWindow(7 + opens, options.containerType || 'minecraft:generic_9x3', 'Barrel')
    current.updateSlot(0, server.chest)
    current.updateSlot(current.inventoryStart, server.player)
    if (serverSlots) serverSlots.forEach((item, slot) => current.updateSlot(slot, item))
    else if (options.depositAmounts) depositAmounts.forEach((amount, slot) => current.updateSlot(current.inventoryStart + slot, make(amount)))
    bot.currentWindow = current
    current.close = () => {
      for (let slot = current.inventoryStart; slot < current.inventoryEnd; slot++) {
        bot.inventory.updateSlot(slot - current.inventoryStart + 9, current.slots[slot])
      }
      bot.currentWindow = null
    }
    const items = current.slots.map(item => Item.toNotch(item))
    const packet = { windowId: current.id, items, carriedItem: Item.toNotch(options.carried && opens > 1 ? make(1) : null) }
    if (options.omitCursor && opens > 1) delete packet.carriedItem
    if (options.noFirstPacket && opens === 1) {
      bot._client.emit('open_window', { windowId: current.id })
    } else if (opens === 1 || packetMode === 'valid' || !packetMode) {
      bot._client.emit(opens > 1 && options.alias ? 'open_screen' : 'open_window', { windowId: current.id })
      bot._client.emit(opens > 1 && options.alias ? 'container_set_content' : 'window_items', packet)
    } else if (packetMode === 'wrong') {
      bot._client.emit('open_window', { windowId: current.id })
      bot._client.emit('window_items', { ...packet, windowId: current.id + 1 })
    } else if (packetMode === 'stale') {
      bot._client.emit('window_items', packet)
      bot._client.emit('open_window', { windowId: current.id })
    } else if (packetMode === 'reused') {
      bot._client.emit('open_window', { windowId: current.id })
      bot._client.emit('window_items', packet)
      bot._client.emit('open_window', { windowId: current.id })
    } else if (packetMode === 'missing') {
      bot._client.emit('open_window', { windowId: current.id })
    }
    return current
  }
  return { db, bot, warehouse, catalog, config, chest, server, opens: () => opens, openedChestIds,
    withdrawals: () => withdrawals, transfers: () => transfers, probes: () => probes,
    setPacketMode: value => { packetMode = value }, close: () => db.close() }
}

function storingOperation (f, emitDebug) {
  const held = f.catalog.aggregatePrismarineItems(f.bot.inventory.items())
  const ledger = new CraftLedger(f.db)
  const operation = ledger.begin({ id: 'craft:strict-deposit', botId: 'bot-a', owner: { uuid: 'alice' },
    allocations: [], data: { held, pending: null, physicalTotals: held, stepIndex: 0 } })
  const controller = new CraftController({ ...f, ledger, executor: { isBusy: () => false }, botId: 'bot-a', debugCraft: emitDebug })
  return { controller, operation, ledger }
}

for (const method of ['verifyCraftContainer', 'refreshUnconfirmedCraftReturn']) {
  test(`${method} waits for a peer return to release the barrel before taking authoritative evidence`, async () => {
    const f = fixture({ withdraw: true })
    const peer = new Warehouse({}, f.db, f.catalog, f.config, null, f.warehouse.warehouseState)
    peer.leaseBarrel(f.chest.chestId)
    const release = setTimeout(() => peer.releaseBarrel(f.chest.chestId), 15)
    try {
      await f.warehouse[method](f.chest, { cause: 'return', owner: 'alice' })
      assert.equal(f.warehouse.warehouseState.barrelLeases.size, 0)
    } finally { clearTimeout(release);peer.releaseBarrel(f.chest.chestId);f.close() }
  })
  test(`${method} keeps a full-barrel lease across its independent server read`, async () => {
    const f = fixture({ withdraw: true })
    try {
      const peer = new Warehouse({}, f.db, f.catalog, f.config, null, f.warehouse.warehouseState)
      const open = f.warehouse.openContainerAt
      f.warehouse.openContainerAt = async chest => {
        assert.ok(f.warehouse.warehouseState.barrelLeases.get(chest.chestId) === f.warehouse.leaseOwner)
        assert.throws(() => peer.leaseBarrel(chest.chestId), /其他任务占用/)
        peer.leaseBarrel('another-barrel')
        peer.releaseBarrel('another-barrel')
        return open(chest)
      }
      await f.warehouse[method](f.chest, { cause: 'return', owner: 'alice' })
      assert.equal(f.warehouse.warehouseState.barrelLeases.size, 0)
      assert.equal(f.db.getBalance('alice', f.catalog.fromPrismarineItem(f.server.chest).itemKey), 4)
    } finally { f.close() }
  })
}

test('multi-barrel evidence waits without holding a partial lease and keeps the peer lease on timeout', async () => {
  const f = fixture({ withdraw: true })
  const peer = new Warehouse({}, f.db, f.catalog, f.config, null, f.warehouse.warehouseState)
  peer.leaseBarrel(f.chest.chestId)
  try {
    await assert.rejects(f.warehouse.withBarrelLeases(['another', f.chest.chestId],
      () => assert.fail('occupied barrel must not be read'), { timeoutMs: 5 }), /其他任务占用/)
    assert.equal(f.warehouse.warehouseState.barrelLeases.has('another'), false)
    assert.equal(f.warehouse.warehouseState.barrelLeases.get(f.chest.chestId), peer.leaseOwner)
  } finally { peer.releaseBarrel(f.chest.chestId);f.close() }
})

test('craft return holds one barrel through the transfer and releases it before the final verification ends', async () => {
  const f = fixture({ modern: true })
  try {
    const open = f.warehouse.openContainerAt
    f.warehouse.openContainerAt = async chest => {
      assert.ok(f.warehouse.warehouseState.barrelLeases.get(chest.chestId) === f.warehouse.leaseOwner)
      return open(chest)
    }
    const result = await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true, barrelLease: true, ownerUuid: 'alice' })
    assert.equal(result.deposited.reduce((sum, value) => sum + value.amount, 0), 4)
    assert.equal(f.warehouse.warehouseState.barrelLeases.size, 0)
    assert.equal(f.warehouse.warehouseState.barrelSlotLeases.size, 0)
  } finally { f.close() }
})

test('craft return stores nine stacks in one barrel and opens it once more for independent verification', async t => {
  const f = fixture({ modern: true, depositAmounts: Array(9).fill(64) })
  t.after(() => f.close())
  const item = f.catalog.fromPrismarineItem(f.bot.inventory.items()[0])

  const result = await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true, barrelLease: true, ownerUuid: 'alice' })

  assert.deepEqual(result.deposited, [{ ...item, amount: 576 }])
  assert.deepEqual(f.openedChestIds, [f.chest.chestId, f.chest.chestId])
  assert.deepEqual(f.bot.inventory.items(), [])
  assert.equal(f.db.getBalance('alice', item.itemKey), 576)
  assert.deepEqual([...f.db.listSlotOwners(f.chest.chestId).values()], Array(9).fill('alice'))
})

for (const stacks of [1, 9]) {
  test(`silent craft return confirms ${stacks} stacks with one read and no repeated shift`, async t => {
    const f = fixture({ modern: true, depositAmounts: Array(stacks).fill(64), lostReplyAt: stacks })
    t.after(() => f.close())
    const item = f.catalog.fromPrismarineItem(f.bot.inventory.items()[0])
    const result = await f.warehouse.depositAllPossible({
      requireServerEvidence: true, craftBatch: true, barrelLease: true, ownerUuid: 'alice'
    })
    assert.deepEqual(result.deposited, [{ ...item, amount: 64 * stacks }])
    assert.equal(f.transfers(), stacks, 'the uncertain shift must never be repeated')
    assert.equal(f.probes(), 1)
    assert.equal(f.db.getBalance('alice', item.itemKey), 64 * stacks)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.opens(), 2, 'the final independent verification must still run')
    assert.deepEqual([...f.db.listSlotOwners(f.chest.chestId).values()], Array(stacks).fill('alice'))
  })
}

for (const change of ['ignoreTransferAt', 'cursorOnProbe', 'ignoreProbe']) {
  test(`silent craft return stays stopped for ${change}`, async t => {
    const f = fixture({ modern: true, lostReplyAt: 1, [change]: change === 'ignoreTransferAt' ? 1 : true })
    t.after(() => f.close())
    await assert.rejects(f.warehouse.depositAllPossible({
      requireServerEvidence: true, craftBatch: true, barrelLease: true, ownerUuid: 'alice'
    }), error => error.uncertainTransfer === true)
    assert.equal(f.transfers(), 1, 'fresh evidence cannot authorize replaying a transfer')
    assert.equal(f.probes(), 1)
    if (change === 'ignoreTransferAt') assert.equal(f.bot.inventory.items()[0]?.count, 4)
  })
}

test('craft withdrawal cannot attribute a peer unconfirmed return to its own slot receipt', async () => {
  const f = fixture({ withdraw: true })
  try {
    const info = f.catalog.fromPrismarineItem(f.server.chest)
    f.db.markSlotLedgerPending(f.chest.chestId, { cause: 'return', owner: 'alice' }, 'peer')
    const Item = require('prismarine-item')(f.catalog.mcData)
    f.server.chest = new Item(f.server.chest.type, 5)
    await assert.rejects(f.warehouse.withdrawCraftBatchAllocationsLocked([{ ...info, amount: 4, ownerUuid: 'alice' }],
      { requireServerEvidence: true }), /待复核/)
    assert.equal(f.opens(), 0)
    assert.equal(f.db.getBalance('alice', info.itemKey), 4)
    assert.equal(f.db.listSlotLedgerPending()[0].botId, 'peer')
    assert.equal(f.db.peerStorageMovements('peer')[info.itemKey] || 0, 0)
  } finally { f.close() }
})

test('craft return selects a different barrel while a peer return is unconfirmed', async () => {
  const f = fixture({ modern: true })
  try {
    const other = { chestId: '1,64,0', x: 1, y: 64, z: 0, blockName: 'barrel' }
    f.db.upsertChest(other)
    f.db.markSlotLedgerPending(f.chest.chestId, { cause: 'return', owner: 'bob' }, 'peer')
    const result = await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true, barrelLease: true, ownerUuid: 'alice' })
    assert.equal(result.deposited.reduce((sum, value) => sum + value.amount, 0), 4)
    assert.ok(f.openedChestIds.every(id => id === other.chestId))
    assert.equal(f.db.listSlotLedgerPending()[0].botId, 'peer')
    assert.equal(f.db.listSlotLedgerPending()[0].chestId, f.chest.chestId)
  } finally { f.close() }
})

test('strict deposit confirms a fresh server container and player snapshot', async () => {
  const f = fixture()
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true })
    assert.equal(f.opens(), 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
  } finally { f.close() }
})

test('strict deposit reports the exact items confirmed into storage', async () => {
  const f = fixture({ modern: true })
  try {
    const expected = { ...f.catalog.fromPrismarineItem(f.bot.inventory.items()[0]), amount: 4 }
    const result = await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true })
    assert.deepEqual(result.deposited, [expected])
  } finally { f.close() }
})

test('modern strict deposit confirms its shift without a fixed settle delay and still reopens the barrel', async () => {
  const f = fixture({ modern: true })
  const originalClick = f.bot.clickWindow
  const originalTimer = global.setTimeout
  let settles = 0
  f.config.timing.containerSettleMs = 123
  global.setTimeout = (fn, ms, ...args) => {
    if (ms === 123) settles++
    return originalTimer(fn, ms, ...args)
  }
  f.bot.clickWindow = () => { throw new Error('must use the confirmed craft deposit') }
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true })
    assert.equal(f.opens(), 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
    assert.equal(f.bot._client.listenerCount('window_items'), 0)
    assert.equal(settles, 0)
  } finally { global.setTimeout = originalTimer; f.bot.clickWindow = originalClick; f.close() }
})

test('craft return resyncs once after a stale delta supersedes a matching snapshot', async () => {
  const f = fixture({ modern: true, staleDeltaAfterConfirmation: true })
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true })
    assert.equal(f.opens(), 2)
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
  } finally { f.close() }
})

test('modern strict deposit keeps a confirmed transfer when the server closes the barrel window', async () => {
  const f = fixture({ modern: true, closeAfterClick: true })
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true })
    assert.deepEqual(f.bot.inventory.items(), [])
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
  } finally { f.close() }
})

test('modern strict deposit still rejects a missing final independent barrel snapshot', async () => {
  const f = fixture({ modern: true, packetMode: 'missing' })
  try {
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), error => error.uncertainTransfer === true)
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

for (const transferMode of ['old', 'cursor', 'missing']) {
  test(`modern strict deposit cannot advance on ${transferMode} transfer evidence`, async () => {
    const f = fixture({ modern: true, transferMode })
    try {
      await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), error => error.uncertainTransfer === true)
      assert.equal(f.opens(), 1)
      assert.equal(f.bot._client.listenerCount('window_items'), 0)
    } finally { f.close() }
  })
}

test('ordinary deposits retain the original click helper on modern protocols', async () => {
  const f = fixture({ modern: true })
  f.bot._client.write = () => { throw new Error('ordinary deposits must not request craft confirmation') }
  try {
    await f.warehouse.depositAllPossible()
    assert.equal(f.opens(), 1)
    assert.deepEqual(f.bot.inventory.items(), [])
  } finally { f.close() }
})

test('strict deposits keep the original adapter for other supported container types', async () => {
  const f = fixture({ modern: true, containerType: 'minecraft:shulker_box' })
  f.bot._client.write = () => { throw new Error('unsupported confirmation model must use the original deposit helper') }
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true })
    assert.equal(f.opens(), 2)
    assert.deepEqual(f.bot.inventory.items(), [])
  } finally { f.close() }
})

for (const packetMode of ['missing', 'wrong', 'stale', 'reused']) {
  test(`strict deposit retains uncertainty after ${packetMode} server packet`, async () => {
    const f = fixture({ packetMode })
    try {
      await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), /服务端|server|快照/)
      assert.equal(f.opens(), 2)
      assert.equal(f.bot._client.listenerCount('window_items'), 0)
      assert.equal(f.bot._client.listenerCount('open_window'), 0)
    } finally { f.close() }
  })
}

test('strict deposit rejects a server transfer refusal', async () => {
  const f = fixture({ accepted: false })
  try {
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), /服务端|server|快照/)
    assert.equal(f.bot.inventory.items()[0].count, 4)
  } finally { f.close() }
})

test('strict deposit rejects a nonempty server cursor', async () => {
  const f = fixture({ carried: true })
  try {
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), /光标|cursor/)
  } finally { f.close() }
})

test('strict deposit fails closed when the protocol snapshot omits cursor evidence', async () => {
  const f = fixture({ omitCursor: true })
  try {
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), /光标|cursor/)
  } finally { f.close() }
})

test('strict deposit verifies a predicted transfer even when the helper reports zero progress', async () => {
  const f = fixture({ packetMode: 'missing' })
  try {
    const deposit = f.warehouse.tryDepositInto.bind(f.warehouse)
    f.warehouse.tryDepositInto = async (...args) => { await deposit(...args); return 0 }
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true }), /服务端|server|快照/)
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('strict deposit accepts equivalent container packet event names', async () => {
  const f = fixture({ alias: true })
  try {
    await f.warehouse.depositAllPossible({ requireServerEvidence: true })
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('controller store cannot mark ready without a fresh server deposit snapshot', async () => {
  const f = fixture({ packetMode: 'missing' })
  try {
    const { controller, operation, ledger } = storingOperation(f)
    await assert.rejects(controller.store(operation), /服务端|server|快照/)
    assert.equal(ledger.get(operation.id).phase, 'storing')
    assert.equal(ledger.pending().length, 1)
  } finally { f.close() }
})

test('controller store marks ready after a matching server deposit snapshot', async () => {
  const f = fixture()
  try {
    const { controller, operation } = storingOperation(f)
    assert.equal((await controller.store(operation)).phase, 'ready')
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('controller store ignores unrelated storage changes after the exact craft return', async () => {
  const f = fixture({ modern: true })
  try {
    const heldRow = f.catalog.fromPrismarineItem(f.bot.inventory.items()[0])
    const unrelated = { chestId: '99,64,0', x: 99, y: 64, z: 0, blockName: 'barrel' }
    f.db.upsertChest(unrelated)
    const verify = f.warehouse.verifyCraftContainer.bind(f.warehouse)
    f.warehouse.verifyCraftContainer = async chest => {
      await verify(chest)
      f.db.replaceChestSlots(unrelated.chestId, [{ ...heldRow, slot: 0, amount: 2 }])
    }
    const { controller, operation } = storingOperation(f)

    assert.equal((await controller.store(operation)).phase, 'ready')
    assert.deepEqual(f.bot.inventory.items(), [])
  } finally { f.close() }
})

test('controller reports the exact return item difference when server confirmation is short', async () => {
  const f = fixture({ modern: true })
  const events = []
  try {
    const deposit = f.warehouse.depositAllPossible.bind(f.warehouse)
    f.warehouse.depositAllPossible = async options => {
      const result = await deposit(options)
      return { ...result, deposited: result.deposited.map(item => ({ ...item, amount: item.amount - 1 })) }
    }
    const { controller, operation } = storingOperation(f, (event, details) => events.push({ event, ...details }))

    await assert.rejects(controller.store(operation), /确认明细与背包减少不一致/)
    const failure = events.find(entry => entry.event === 'controller.return_conservation_failure')
    assert.equal(failure.operationId, operation.id)
    assert.deepEqual(failure.backpackRemoved.map(item => [item.itemId, item.amount]), [['minecraft:stick', 4]])
    assert.deepEqual(failure.depositConfirmed.map(item => [item.itemId, item.amount]), [['minecraft:stick', 3]])
    assert.deepEqual(failure.missingConfirmation.map(item => [item.itemId, item.amount]), [['minecraft:stick', 1]])
    assert.deepEqual(failure.unexpectedConfirmation, [])
    assert.match(failure.missingConfirmation[0].fingerprint, /^[0-9a-f]{6}$/)
  } finally { f.close() }
})

test('controller logs incomplete server click evidence for the pending return barrel', async () => {
  const f = fixture({ modern: true, transferMode: 'missing' })
  const events = []
  try {
    const { controller, operation, ledger } = storingOperation(f, (event, details) => events.push({ event, ...details }))
    await assert.rejects(controller.store(operation), /server did not confirm/)
    const timeout = events.find(entry => entry.event === 'executor.window_confirmation_timeout')
    assert.deepEqual([timeout?.operationId, timeout?.chestId, timeout?.transfer], [operation.id, f.chest.chestId, 'deposit'])
    assert.equal(timeout.responseCount, 1)
    assert.equal(timeout.incompleteResponseCount, 1)
    assert.equal(ledger.get(operation.id).data.pendingReturnChestId, f.chest.chestId)
  } finally { f.close() }
})

test('recovery completes a deposit whose first confirmation packet was missing', async () => {
  const f = fixture({ packetMode: 'missing' })
  try {
    const { controller, operation, ledger } = storingOperation(f)
    await assert.rejects(controller.store(operation), /服务端|server|快照/)
    assert.equal(ledger.pending().length, 1)
    f.setPacketMode('valid')
    f.warehouse.goHomeIfAway = async () => {}
    const result = await controller.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(ledger.pending().length, 0)
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
  } finally { f.close() }
})

test('recovery verifies only the touched barrel after an unconfirmed transfer on the final attempt', async () => {
  const f = fixture({ modern: true, transferMode: 'missing' })
  try {
    const { controller, ledger } = storingOperation(f)
    let attempts = 0
    f.warehouse.goHomeIfAway = async () => {
      if (++attempts < 3) throw new Error('transient navigation failure')
    }
    const result = await controller.recover()
    assert.equal(result.status, 'recovered')
    assert.deepEqual(f.openedChestIds, [f.chest.chestId, f.chest.chestId])
    assert.equal(ledger.pending().length, 0)
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
  } finally { f.close() }
})

test('recovery keeps the return checkpoint when the fresh snapshot does not conserve the items', async () => {
  const f = fixture({ modern: true, transferMode: 'missing' })
  try {
    const { controller, operation, ledger } = storingOperation(f)
    let attempts = 0
    f.warehouse.goHomeIfAway = async () => {
      if (++attempts < 3) throw new Error('transient navigation failure')
    }
    const open = f.warehouse.openContainerAt.bind(f.warehouse)
    f.warehouse.openContainerAt = chest => {
      if (f.opens() === 1) f.server.chest.count = 3
      return open(chest)
    }
    await assert.rejects(controller.recover(), error => error.uncertainTransfer === true && !error.recoveryMismatch)
    assert.deepEqual(f.openedChestIds, [f.chest.chestId, f.chest.chestId])
    assert.equal(ledger.get(operation.id).data.pendingReturnChestId, f.chest.chestId)
    assert.equal(ledger.pending().length, 1)
  } finally { f.close() }
})

test('sync rewrites chest slots without the old global craft lockout', async () => {
  const f = fixture()
  try {
    storingOperation(f)
    const scan = { blocks: [], snapshots: [] }
    // 新行为（2026-11-22 拆锁）：pending 恢复记录不再阻塞同步——在途键
    // 在对账里剔除（deferredForCraft），其余照常落库。
    await assert.doesNotReject(f.warehouse.applyWarehouseScan(scan, 1, { allowShrink: true }))
    // blocks 为空 → clearChests 清空登记；同步本身照常执行。
    assert.equal(f.db.listChests().length, 0)
  } finally { f.close() }
})

test('strict withdrawal verifies the server chest and player after the local click', async () => {
  const f = fixture({ withdraw: true })
  try {
    const item = f.catalog.fromPrismarineItem(f.server.chest)
    const result = await f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true })
    assert.equal(result.withdrawn[0].amount, 4)
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('only strict craft withdrawal opts into fragmented stack packing', async () => {
  for (const requireServerEvidence of [false, true]) {
    const f = fixture({ withdraw: true })
    try {
      let transferOptions
      const withdraw = f.warehouse.tryWithdrawExactFrom
      f.warehouse.tryWithdrawExactFrom = async (...args) => {
        transferOptions = args[4]
        return withdraw(...args)
      }
      const item = f.catalog.fromPrismarineItem(f.server.chest)
      await f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence })
      assert.equal(transferOptions?.requireServerEvidence, requireServerEvidence)
      assert.equal(transferOptions?.confirmServerClicks, true)
    } finally { f.close() }
  }
})

test('strict withdrawal rejects a predicted transfer refused by the server', async () => {
  const f = fixture({ withdraw: true, accepted: false })
  try {
    const item = f.catalog.fromPrismarineItem(f.server.chest)
    await assert.rejects(f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true }), /服务端|server|快照/)
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('strict withdrawal propagates an uncertain click instead of trying another barrel', async () => {
  const f = fixture({ withdraw: true, uncertain: true })
  try {
    const item = f.catalog.fromPrismarineItem(f.server.chest)
    await assert.rejects(f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true }), error => error.uncertainTransfer)
  } finally { f.close() }
})

test('strict withdrawal never clicks without a complete initial server snapshot', async () => {
  const f = fixture({ withdraw: true, noFirstPacket: true })
  try {
    const item = f.catalog.fromPrismarineItem(f.server.chest)
    await assert.rejects(f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true }), error => error.uncertainTransfer)
    assert.equal(f.withdrawals(), 0)
  } finally { f.close() }
})

test('strict withdrawal does not credit unexplained extra stock to momo', async () => {
  const f = fixture({ withdraw: true })
  try {
    const item = f.catalog.fromPrismarineItem(f.server.chest)
    f.server.chest.count = 5
    await assert.rejects(f.warehouse.withdrawAllocationsLocked([{ ...item, amount: 4, ownerUuid: 'alice' }], { requireServerEvidence: true }), /服务端|人工核对/)
    assert.equal(f.withdrawals(), 0)
    assert.equal(f.db.getOwnerBalances(f.config.momoOwner).length, 0)
  } finally { f.close() }
})


test('recovery cannot finish a return while the affected barrel still lacks server evidence', async () => {
  const f = fixture({ packetMode: 'missing' })
  try {
    const { controller, operation, ledger } = storingOperation(f)
    await assert.rejects(controller.store(operation), /服务端|server|快照/)
    f.warehouse.goHomeIfAway = async () => {}
    await assert.rejects(controller.recover(), /服务端|server|快照/)
    assert.equal(ledger.pending().length, 1)
    assert.equal(ledger.get(operation.id).data.pendingReturnChestId, f.chest.chestId)
    f.setPacketMode('valid')
    assert.equal((await controller.recover()).status, 'recovered')
    assert.equal(ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery rechecks an uncertain return even with an empty backpack instead of deducting stale stock', async () => {
  const f = fixture({ modern: true, transferMode: 'missing' })
  try {
    // 格子账下取料时余额已随实物扣减，背包里的合成材料不再挂着账面：回库落地才记回主人名下。
    const held = f.catalog.aggregatePrismarineItems(f.bot.inventory.items())
    f.db.upsertChest({ chestId: '99,64,0', x: 99, y: 64, z: 0, blockName: 'barrel' })
    const { controller, operation, ledger } = storingOperation(f)
    const write = f.bot._client.write
    f.bot._client.write = (...args) => {
      assert.equal(ledger.get(operation.id).data.pendingReturnChestId, f.chest.chestId)
      write(...args)
    }
    await assert.rejects(controller.store(operation), error => error.uncertainTransfer)
    assert.equal(ledger.get(operation.id).data.pendingReturnChestId, f.chest.chestId)
    assert.equal(f.server.chest.count, 4)
    assert.equal(f.bot.inventory.items().length, 0)
    f.warehouse.goHomeIfAway = async () => {}
    const restarted = new CraftController({ ...f, ledger: new CraftLedger(f.db), executor: { isBusy: () => false }, botId: 'bot-a' })
    const result = await restarted.recover()
    assert.equal(result.status, 'recovered')
    assert.equal(Boolean(result.diffRegistered), false)
    assert.equal(f.db.listChestSlots().find(row => row.slot === 0)?.amount, 4)
    assert.equal(f.db.getBalance('alice', held[0].itemKey), 4)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
    assert.equal(ledger.pending().length, 0)
    assert.deepEqual(f.openedChestIds, [f.chest.chestId, f.chest.chestId])
  } finally { f.close() }
})

test('craft container verification clears a stale local cursor proven empty by the server', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    f.bot.inventory.selectedItem = new Item(f.catalog.mcData.itemsByName.stick.id, 1)

    await f.warehouse.verifyCraftContainer(f.chest)

    assert.equal(f.bot.inventory.selectedItem, null)
    assert.equal(f.opens(), 1)
  } finally { f.close() }
})

test('craft container verification rereads once for a local player mirror lag', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const dirt = new Item(f.catalog.mcData.itemsByName.dirt.id, 1)
    const close = f.warehouse.closeContainerQuietly.bind(f.warehouse)
    let closes = 0
    f.warehouse.closeContainerQuietly = container => {
      close(container)
      if (++closes === 1) f.bot.inventory.updateSlot(9, dirt)
    }

    await f.warehouse.verifyCraftContainer(f.chest)

    assert.equal(f.opens(), 2)
    assert.deepEqual(f.bot.inventory.items().map(item => [item.name, item.count]), [['stick', 4]])
  } finally { f.close() }
})

test('craft container verification does not retry a changed recorded barrel', async () => {
  const f = fixture()
  try {
    const row = f.catalog.fromPrismarineItem(f.bot.inventory.items()[0])
    f.db.replaceChestSlots(f.chest.chestId, [{ ...row, slot: 0, amount: 1 }])

    await assert.rejects(f.warehouse.verifyCraftContainer(f.chest), error => {
      assert.deepEqual(error.craftSnapshotDiagnostics.reasons, ['recorded_chest_mismatch'])
      return true
    })
    assert.equal(f.opens(), 1)
  } finally { f.close() }
})

test('pending return refresh clears a stale local cursor after the server proves it is empty', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    f.bot.inventory.selectedItem = new Item(f.catalog.mcData.itemsByName.stick.id, 1)

    await f.warehouse.refreshUnconfirmedCraftReturn(f.chest)

    assert.equal(f.bot.inventory.selectedItem, null)
    assert.equal(f.opens(), 1)
  } finally { f.close() }
})

test('pending return refresh does not retry an occupied crafting slot', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    f.bot.inventory.updateSlot(0, new Item(f.catalog.mcData.itemsByName.dirt.id, 1))

    await assert.rejects(f.warehouse.refreshUnconfirmedCraftReturn(f.chest), error => {
      assert.deepEqual(error.craftSnapshotDiagnostics.reasons, ['crafting_slots_nonempty'])
      return true
    })
    assert.equal(f.opens(), 1)
  } finally { f.close() }
})

test('pending return refresh retries once when the first snapshot exposes local mirror lag', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const dirt = new Item(f.catalog.mcData.itemsByName.dirt.id, 1)
    const close = f.warehouse.closeContainerQuietly.bind(f.warehouse)
    let closes = 0
    f.warehouse.closeContainerQuietly = container => {
      close(container)
      if (++closes === 1) f.bot.inventory.updateSlot(9, dirt)
    }

    await f.warehouse.refreshUnconfirmedCraftReturn(f.chest)

    assert.equal(f.opens(), 2, 'the same pending-return chest is reread exactly once')
    assert.deepEqual(f.bot.inventory.items().map(item => [item.name, item.count]), [['stick', 4]])
  } finally { f.close() }
})

test('pending return refresh reports exact mismatch causes after its safe retry', async () => {
  const f = fixture()
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const dirt = new Item(f.catalog.mcData.itemsByName.dirt.id, 1)
    const close = f.warehouse.closeContainerQuietly.bind(f.warehouse)
    f.warehouse.closeContainerQuietly = container => {
      close(container)
      f.bot.inventory.updateSlot(9, dirt)
    }

    await assert.rejects(f.warehouse.refreshUnconfirmedCraftReturn(f.chest), error => {
      assert.equal(error.uncertainTransfer, true)
      assert.deepEqual(error.craftSnapshotDiagnostics.reasons, ['local_player_mismatch'])
      return true
    })
    assert.equal(f.opens(), 2)
  } finally { f.close() }
})

test('pending return refresh settles its own interrupted journal so a later return does not reopen the barrel', async () => {
  const f = fixture({ withdraw: true })
  try {
    // 上次回库点完物品后中断：这个桶上还挂着本机器人的待确认记录。
    f.warehouse.markSlotLedgerPending(f.chest.chestId, { cause: 'craft', owner: 'alice' })
    await f.warehouse.refreshUnconfirmedCraftReturn(f.chest, { cause: 'return', owner: 'alice' })
    assert.equal(f.opens(), 1)
    assert.deepEqual(f.db.listSlotLedgerPending(), [])
    // 背包已空：接下来的回库没有理由再开一次这个桶。
    await f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true })
    assert.equal(f.opens(), 1)
  } finally { f.close() }
})

test('a cancelled craft return closes the just opened barrel without reopening it', async () => {
  const f = fixture({ modern: true })
  try {
    const open = f.warehouse.openContainerAt
    let cancelled = false
    f.warehouse.openContainerAt = async chest => {
      const window = await open(chest)
      cancelled = true
      return window
    }
    f.warehouse.containerFreeSpaceFor = () => 0
    await assert.rejects(f.warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true,
      check: () => { if (cancelled) throw new Error('craft return cancelled') } }), /craft return cancelled/)
    assert.equal(f.opens(), 1)
    assert.equal(f.bot.currentWindow, null)
  } finally { f.close() }
})

test('withdrawDestinationSlot avoids merging same-itemKey stacks with mismatched raw components', async () => {
  const f = fixture({ modern: true })
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const windows = require('prismarine-windows')(f.catalog.mcData.version.minecraftVersion)
    const plainString = new Item(f.catalog.mcData.itemsByName.string.id, 1)
    const ceString = new Item(f.catalog.mcData.itemsByName.string.id, 40)
    ceString.components = [
      { type: 'block_state', data: { east: 'true' } },
      { type: 'custom_data', data: { 'craftengine:network_data': [51, 62, 53] } }
    ]
    const sameCeString = new Item(f.catalog.mcData.itemsByName.string.id, 4)
    sameCeString.components = structuredClone(ceString.components)

    assert.equal(f.catalog.fromPrismarineItem(plainString).itemKey, f.catalog.fromPrismarineItem(ceString).itemKey)

    const container = windows.createWindow(12, 'minecraft:generic_9x3', 'Barrel')
    container.updateSlot(container.inventoryStart, ceString)
    // Backpack slot has CraftEngine string (40); taking plain string (1) must pick empty slot 28, not merge into slot 27.
    assert.equal(f.warehouse.withdrawDestinationSlot(container, plainString, 1), container.inventoryStart + 1)
    // Taking an identical CraftEngine string (4) CAN merge into slot 27.
    assert.equal(f.warehouse.withdrawDestinationSlot(container, sameCeString, 4), container.inventoryStart)
  } finally { f.close() }
})

test('confirmed craft withdrawal places mismatched-component strings in an empty slot instead of timing out', async () => {
  const f = fixture({ withdraw: true, modern: true })
  try {
    const Item = require('prismarine-item')(f.catalog.mcData)
    const windows = require('prismarine-windows')(f.catalog.mcData.version.minecraftVersion)
    const ceString = new Item(f.catalog.mcData.itemsByName.string.id, 40)
    ceString.components = [
      { type: 'block_state', data: { east: 'true' } },
      { type: 'custom_data', data: { 'craftengine:network_data': [51, 62, 53] } }
    ]
    const plainString = new Item(f.catalog.mcData.itemsByName.string.id, 10)
    const key = f.catalog.fromPrismarineItem(plainString).itemKey

    const container = windows.createWindow(15, 'minecraft:generic_9x3', 'Barrel')
    container.updateSlot(4, plainString)
    container.updateSlot(container.inventoryStart, ceString)
    f.bot.inventory.updateSlot(9, new Item(ceString.type, ceString.count, ceString.metadata, ceString.nbt))
    f.bot.inventory.slots[9].components = structuredClone(ceString.components)
    f.bot.currentWindow = container
    f.bot.registry = f.catalog.mcData
    f.bot.supportFeature = name => f.catalog.mcData.supportFeature(name)

    const { canStackPhysically } = require('../../src/utils')
    f.bot._client.removeAllListeners('window_click')
    f.bot._client.write = (name, packet) => {
      if (name !== 'window_click') return
      const cur = container.selectedItem
      const target = container.slots[packet.slot]
      // Simulate real MC server refusal to merge mismatched components (left-click swaps instead of stacking).
      if (packet.mouseButton === 0 && packet.mode === 0 && cur && target && !canStackPhysically(cur, target, f.catalog)) {
        container.selectedItem = target
        container.updateSlot(packet.slot, cur)
      } else {
        container.acceptClick({ ...packet, item: target })
      }
      f.bot._client.emit('window_items', {
        windowId: container.id,
        stateId: 10,
        items: container.slots.map(v => Item.toNotch(v)),
        carriedItem: Item.toNotch(container.selectedItem)
      })
    }

    // Restore real tryWithdrawExactFrom (fixture({ withdraw: true }) stubs it out).
    const Warehouse = require('../../src/warehouse')
    const moved = await Warehouse.prototype.tryWithdrawExactFrom.call(f.warehouse, container, key, 1, [4], {
      requireServerEvidence: true
    })
    assert.equal(moved, 1)
    assert.equal(container.slots[container.inventoryStart].count, 40)
    assert.equal(container.slots[container.inventoryStart + 1].count, 1)
    assert.equal(container.slots[4].count, 9)
  } finally { f.close() }
})
