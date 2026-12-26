const test = require('node:test')
const { moveStock } = require('./helpers/physical-stock')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const CloudStoreService = require('../src/service')
const StoreDb = require('../src/db')
const Warehouse = require('../src/warehouse')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')

test('a leased shulker return leaves an unconfirmed peer receipt for its original bot before retrying', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  const catalog = new ItemCatalog(config.server.version)
  const Item = require('prismarine-item')(catalog.mcData)
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  const stone = new Item(catalog.mcData.itemsByName.stone.id, 4)
  const box = new Item(catalog.mcData.itemsByName.blue_shulker_box.id, 1)
  box.slot = 9
  const stoneInfo = catalog.fromPrismarineItem(stone)
  const boxInfo = catalog.fromPrismarineItem(box)
  db.upsertChest(chest)
  db.replaceChestSlots(chest.chestId, [{ ...stoneInfo, slot: 0, amount: 5 }], { cause: 'deposit', owner: 'bob' })
  db.markSlotLedgerPending(chest.chestId, { cause: 'withdraw',
    takes: [{ slot: 0, ownerUuid: 'bob', itemKey: stoneInfo.itemKey, amount: 1 }] }, 'other')
  let inventory = [box]
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.inventory = { items: () => inventory, slots: Array(46).fill(null), selectedItem: null }
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.botId = 'returner'
  const peer = new Warehouse({}, db, catalog, config, null, warehouse.warehouseState)
  peer.botId = 'other'
  let id = 0
  warehouse.openContainerAt = async () => {
    assert.ok(warehouse.warehouseState.barrelLeases.get(chest.chestId) === warehouse.leaseOwner)
    const slots = Array(63).fill(null)
    slots[0] = stone
    inventory.forEach((item, n) => { slots[27 + n] = item })
    const container = { id: ++id, inventoryStart: 27, inventoryEnd: 63, slots,
      close: () => { bot.currentWindow = null } }
    bot.currentWindow = container
    bot._client.emit('open_window', { windowId: container.id })
    bot._client.emit('window_items', { windowId: container.id, items: slots.map(item => Item.toNotch(item)), carriedItem: Item.toNotch(null) })
    return container
  }
  warehouse.tryDepositOwnedInto = async container => {
    assert.equal(db.listSlotLedgerPending().filter(row => row.botId !== warehouse.botId).length, 0)
    assert.throws(() => peer.leaseBarrel(chest.chestId), /其他任务占用/)
    container.slots[27] = null
    container.slots[1] = box
    box.slot = 1
    inventory = []
    return 1
  }
  await assert.rejects(warehouse.returnShulkerToChest(chest, box, { lease: true, ownerUuid: 'alice' }), /待复核/)
  assert.equal(id, 0, 'an unknown peer transfer must not be reread as this bot movement')
  assert.equal(db.getBalance('bob', stoneInfo.itemKey), 5)
  assert.equal(db.listSlotLedgerPending()[0].botId, 'other')
  peer.leaseBarrel(chest.chestId)
  db.runWithBotContext({ botId: 'other' }, () => peer.replaceSyncedChestSlots(chest.chestId, [{ ...stoneInfo, slot: 0, amount: 4 }]))
  peer.releaseBarrel(chest.chestId)
  await db.runWithBotContext({ botId: warehouse.botId }, () => warehouse.returnShulkerToChest(chest, box, { lease: true, ownerUuid: 'alice' }))
  assert.equal(db.getBalance('bob', stoneInfo.itemKey), 4)
  assert.equal(db.getBalance('alice', boxInfo.itemKey), 1)
  assert.deepEqual(db.listSlotLedgerPending(), [])
  assert.equal(warehouse.warehouseState.barrelLeases.size, 0)
  assert.equal(db.peerStorageMovements(warehouse.botId)[stoneInfo.itemKey], -1)
})

function createPlanningService ({ loose = 0, boxes = 1, perBox = 64, singleItem = true } = {}) {
  const target = {
    itemKey: 'target-key',
    itemId: 'minecraft:diamond',
    displayName: '钻石',
    nbtJson: '',
    metaJson: ''
  }
  const shulker = {
    shulkerItemKey: 'box-key',
    shulkerItemId: 'minecraft:purple_shulker_box',
    shulkerDisplayName: '紫色潜影盒',
    shulkerNbtJson: '',
    shulkerMetaJson: '{}',
    shulkerAmount: boxes,
    containedItemId: target.itemId,
    containedItemKey: target.itemKey,
    containedDisplayName: target.displayName,
    containedAmount: perBox,
    slotCount: singleItem ? 27 : 1,
    totalSlotCount: 27,
    boxContainedAmount: singleItem ? perBox : perBox + 1
  }
  const db = {
    getOwnerItemsByItemKey: () => loose > 0 ? [{ ...target, amount: loose }] : [],
    getOwnerItemsByItemId: () => loose > 0 ? [{ ...target, amount: loose }] : [],
    getOwnerShulkersContainingItemKey: () => boxes > 0 ? [shulker] : [],
    getOwnerShulkersContainingItemId: () => boxes > 0 ? [shulker] : []
  }
  const catalog = {
    getDisplayName: () => target.displayName,
    getStackSize: () => 64
  }
  const config = structuredClone(DEFAULT_CONFIG)
  return {
    service: new CloudStoreService({ username: 'bot' }, db, catalog, {}, config),
    target,
    shulker
  }
}

test('disabled quick shulker extraction falls back to whole-box allocations', () => {
  const { service, target } = createPlanningService({ loose: 10, boxes: 2, perBox: 64 })
  service.db.isQuickShulkerExtractionEnabled = () => false
  const plan = service.buildWithdrawPlan('owner', [{ ...target, amount: 70, requestIndex: 0 }])

  assert.equal(plan.allocations.some(item => item.withdrawMode === 'shulker_extract'), false)
  assert.equal(plan.allocations.filter(item => item.itemKey === 'box-key').reduce((sum, item) => sum + item.amount, 0), 1)
  assert.equal(plan.allocations.filter(item => item.itemKey === 'target-key').reduce((sum, item) => sum + item.amount, 0), 6)
})

test('withdraw below 1728 uses loose items first and extracts only the shortfall from a shulker', () => {
  const { service, target } = createPlanningService({ loose: 10, boxes: 2, perBox: 64 })
  const plan = service.buildWithdrawPlan('owner', [{ ...target, amount: 70, requestIndex: 0 }])

  assert.equal(plan.allocations.length, 2)
  assert.equal(plan.allocations[0].withdrawMode, undefined)
  assert.equal(plan.allocations[0].amount, 10)
  assert.equal(plan.allocations[1].withdrawMode, 'shulker_extract')
  assert.equal(plan.allocations[1].amount, 60)
  assert.equal(plan.allocations[1].sourceBoxCount, 1)
  assert.equal(plan.allocations[1].reservationItemKey, 'box-key')
  assert.equal(plan.allocations[1].reservationAmount, 1)
})

test('withdraw uses sufficient loose stock without opening a mixed shulker', () => {
  const { service, target } = createPlanningService({ loose: 64, boxes: 1, perBox: 64, singleItem: false })
  const plan = service.buildWithdrawPlan('owner', [{ ...target, amount: 64, requestIndex: 0 }])

  assert.equal(plan.allocations.length, 1)
  assert.equal(plan.allocations[0].itemKey, target.itemKey)
  assert.equal(plan.allocations[0].amount, 64)
  assert.equal(plan.allocations[0].withdrawMode, undefined)
})

test('shulker extraction plans as much as physically available when inventory is short', () => {
  const { service, target } = createPlanningService({ loose: 10, boxes: 2, perBox: 64 })
  const plan = service.buildWithdrawPlan('owner', [{ ...target, amount: 200, requestIndex: 0 }])

  assert.match(plan.notices[0], /只有 138 个钻石，将尽量取出/)
  assert.equal(plan.allocations.reduce((sum, item) => sum + item.amount, 0), 138)
  const extraction = plan.allocations.find(item => item.withdrawMode === 'shulker_extract')
  assert.equal(extraction.amount, 128)
  assert.equal(extraction.sourceBoxCount, 2)
})

test('withdraw at 1728 keeps whole-shulker delivery behavior', () => {
  const { service, target } = createPlanningService({ loose: 0, boxes: 1, perBox: 1728 })
  const plan = service.buildWithdrawPlan('owner', [{ ...target, amount: 1728, requestIndex: 0 }])

  assert.equal(plan.allocations.length, 1)
  assert.equal(plan.allocations[0].withdrawMode, undefined)
  assert.equal(plan.allocations[0].itemKey, 'box-key')
  assert.equal(plan.allocations[0].amount, 1)
  assert.equal(plan.allocations[0].coverageAmount, 1728)
})

test('large withdrawals extract partial or non-full shulkers instead of delivering whole boxes', () => {
  const partial = createPlanningService({ loose: 42, boxes: 2, perBox: 875 })
  const partialPlan = partial.service.buildWithdrawPlan('owner', [{ ...partial.target, amount: 1792, requestIndex: 0 }])

  assert.equal(partialPlan.allocations.length, 2)
  assert.equal(partialPlan.allocations[0].withdrawMode, undefined)
  assert.equal(partialPlan.allocations[0].amount, 42)
  assert.equal(partialPlan.allocations[1].withdrawMode, 'shulker_extract')
  assert.equal(partialPlan.allocations[1].amount, 1750)
  assert.equal(partialPlan.allocations[1].sourceBoxCount, 2)

  const remainder = createPlanningService({ loose: 0, boxes: 2, perBox: 1728 })
  const remainderPlan = remainder.service.buildWithdrawPlan('owner', [{ ...remainder.target, amount: 2000, requestIndex: 0 }])

  assert.equal(remainderPlan.allocations.length, 2)
  assert.equal(remainderPlan.allocations[0].withdrawMode, undefined)
  assert.equal(remainderPlan.allocations[0].amount, 1)
  assert.equal(remainderPlan.allocations[1].withdrawMode, 'shulker_extract')
  assert.equal(remainderPlan.allocations[1].amount, 272)
  assert.equal(remainderPlan.allocations[1].sourceBoxCount, 1)
})

test('shulker extraction batches reserve one inventory workspace slot', () => {
  const { service, target } = createPlanningService()
  const batches = service.splitAllocationsIntoInventoryBatches([{
    withdrawMode: 'shulker_extract',
    itemKey: target.itemKey,
    itemId: target.itemId,
    amount: 36 * 64
  }], 36)

  assert.equal(batches.length, 2)
  assert.equal(batches[0][0].amount, 35 * 64)
  assert.equal(batches[1][0].amount, 64)
})

function createDb () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-shulker-test-'))
  const db = new StoreDb(path.join(directory, 'store.sqlite'), structuredClone(DEFAULT_CONFIG))
  return {
    db,
    close: () => {
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

test('quick shulker extraction defaults to disabled and persists warehouse overrides', () => {
  const fixture = createDb()
  try {
    assert.equal(fixture.db.isQuickShulkerExtractionEnabled('owner'), false)
    fixture.db.setQuickShulkerExtractionEnabled('owner', true)
    assert.equal(fixture.db.isQuickShulkerExtractionEnabled('owner'), true)
    fixture.db.setQuickShulkerExtractionEnabled('owner', false)
    assert.equal(fixture.db.isQuickShulkerExtractionEnabled('owner'), false)
    assert.equal(fixture.db.getWarehouseFeatureSettings('owner').quickShulkerExtractionEnabled, 0)
  } finally {
    fixture.close()
  }
})

test('shulker reservation reserves the source box instead of nonexistent loose contents', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{}', amount: 1 }
  try {
    fixture.db.addBalanceItems('owner', [oldBox])
    fixture.db.reserveInventory('task', [{
      ownerUuid: 'owner',
      itemKey: 'target-key',
      amount: 20,
      reservationItemKey: oldBox.itemKey,
      reservationAmount: 1
    }])

    const row = fixture.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?').get('task')
    assert.deepEqual(row, { itemKey: oldBox.itemKey, amount: 1 })
  } finally {
    fixture.close()
  }
})

test('shulker extraction keeps the returned box in stock and held loose items in transit', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}', amount: 1 }
  const newBox = { itemKey: 'new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":59}', amount: 1 }
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '', amount: 5 }
  try {
    moveStock(fixture.db, 'owner', oldBox, 1)
    moveStock(fixture.db, 'owner', oldBox, -1)
    moveStock(fixture.db, 'owner', newBox, 1)
    fixture.db.applyShulkerExtraction('owner', oldBox.itemKey, newBox, [target], 'Player')

    assert.equal(fixture.db.getBalance('owner', oldBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', newBox.itemKey), 1)
    assert.equal(fixture.db.getBalance('owner', target.itemKey), 0)
    const movement = fixture.db.db.prepare("SELECT items_json FROM transactions WHERE type='shulker_repack'").get()
    assert.equal(JSON.parse(movement.items_json)[0].amount, 5)
    const transaction = fixture.db.db.prepare('SELECT type, status FROM transactions ORDER BY id DESC LIMIT 1').get()
    assert.deepEqual(transaction, { type: 'shulker_repack', status: 'ok' })
  } finally {
    fixture.close()
  }
})

test('shulker repack recovery commits balances once and removes its journal atomically', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'journal-old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}' }
  const newBox = { itemKey: 'journal-new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":59}' }
  const target = { itemKey: 'journal-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    moveStock(fixture.db, 'owner', oldBox, 1)
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      sourceChestId: '1,2,3',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    moveStock(fixture.db, 'owner', oldBox, -1)
    moveStock(fixture.db, 'owner', newBox, 1)
    fixture.db.markShulkerRepackPhysicalChange('bot-a', newBox, [{ ...target, amount: 5 }])

    const committed = fixture.db.commitShulkerRepackRecovery('bot-a')

    assert.equal(committed.state, 'physical_changed')
    assert.equal(fixture.db.getBalance('owner', oldBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', newBox.itemKey), 1)
    assert.equal(fixture.db.getBalance('owner', target.itemKey), 0)
    const movement = fixture.db.db.prepare("SELECT items_json FROM transactions WHERE type='shulker_repack'").get()
    assert.equal(JSON.parse(movement.items_json)[0].amount, 5)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.commitShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE type = 'shulker_repack'").get().count, 1)
  } finally {
    fixture.close()
  }
})

test('prepared shulker recovery infers the physical change from the held box', () => {
  const fixture = createDb()
  const target = { itemKey: 'infer-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  const other = { itemKey: 'infer-other', itemId: 'minecraft:stone', displayName: '石头', nbtJson: '', metaJson: '' }
  const oldBox = { itemKey: 'infer-old-box', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒', nbtJson: '', metaJson: '{}' }
  const newBoxInfo = { itemKey: 'infer-new-box', itemId: oldBox.itemId, displayName: oldBox.displayName, nbtJson: '', metaJson: '{}' }
  const unrelatedBoxInfo = { itemKey: 'infer-unrelated-box', itemId: oldBox.itemId, displayName: oldBox.displayName, nbtJson: '', metaJson: '{}' }
  const newBox = { name: 'purple_shulker_box', count: 1, slot: 36, normalized: newBoxInfo }
  const unrelatedBox = { name: 'purple_shulker_box', count: 1, slot: 37, normalized: unrelatedBoxInfo }
  try {
    fixture.db.addBalanceItems('owner', [{ ...oldBox, amount: 1 }])
    fixture.db.beginShulkerRepackRecovery('bota', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    const warehouse = new Warehouse(
      { username: 'BotA', inventory: { items: () => [unrelatedBox, newBox] } },
      fixture.db,
      {
        fromPrismarineItem: item => item.normalized,
        isShulkerBox: itemId => /_shulker_box$/.test(itemId),
        extractShulkerContents: item => {
          if (item.itemKey === oldBox.itemKey) return [{ item: target, amount: 64 }, { item: other, amount: 1 }]
          if (item.itemKey === newBoxInfo.itemKey) return [{ item: target, amount: 59 }, { item: other, amount: 1 }]
          return [{ item: target, amount: 10 }, { item: other, amount: 2 }]
        }
      },
      { ...structuredClone(DEFAULT_CONFIG), server: { ...DEFAULT_CONFIG.server, botName: 'BotA' } }
    )

    const recovery = warehouse.resolvePreparedShulkerRepackFromInventory()

    assert.equal(recovery.state, 'physical_changed')
    assert.equal(recovery.newBoxItem.itemKey, newBoxInfo.itemKey)
    assert.equal(recovery.extractedItems[0].amount, 5)
  } finally {
    fixture.close()
  }
})

test('prepared shulker recovery stays pending when the box is temporarily absent', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'missing-old-box', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒', nbtJson: '', metaJson: '{}' }
  const target = { itemKey: 'missing-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    fixture.db.addBalanceItems('owner', [{ ...oldBox, amount: 1 }])
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })

    const warehouse = new Warehouse(
      { username: 'BotA', inventory: { items: () => [] } },
      fixture.db,
      {
        fromPrismarineItem: item => item.normalized,
        isShulkerBox: itemId => /_shulker_box$/.test(itemId)
      },
      { ...structuredClone(DEFAULT_CONFIG), server: { ...DEFAULT_CONFIG.server, botName: 'BotA' } }
    )

    assert.equal(warehouse.resolvePreparedShulkerRepackFromInventory(), null)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a').state, 'prepared')
  } finally {
    fixture.close()
  }
})

test('flushResidual continues normal cleanup when a prepared shulker is absent', async () => {
  const events = []
  const loose = { itemKey: 'residual-loose', itemId: 'minecraft:diamond', displayName: '钻石', amount: 1 }
  const recovery = { state: 'prepared', oldBoxItemKey: 'residual-old-box' }
  const db = {
    getShulkerRepackRecovery: () => recovery,
    getRecoveryTask: () => null,
    addBalanceItems: (...args) => events.push(['balance', ...args]),
    addTransaction: (...args) => events.push(['transaction', ...args])
  }
  const bot = { username: 'BotA', inventory: { items: () => [{ normalized: loose }] } }
  const catalog = { aggregatePrismarineItems: () => [loose] }
  const warehouse = {
    resolvePreparedShulkerRepackFromInventory: () => null,
    depositInventoryWithoutBalance: async () => {
      events.push(['deposit'])
      return { deposited: [loose], leftover: [] }
    }
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  const service = new CloudStoreService(bot, db, catalog, warehouse, config)

  await service.flushResidual()

  assert.deepEqual(events.map(event => event[0]), ['balance', 'transaction', 'deposit'])
  assert.equal(db.getShulkerRepackRecovery(), recovery)
})

test('flushResidual clears an orphaned prepared shulker recovery without held items', async () => {
  const recovery = { state: 'prepared', oldBoxItemKey: 'orphan-old-box' }
  let cleared = 0
  const db = {
    getShulkerRepackRecovery: () => recovery,
    getRecoveryTask: () => null,
    clearShulkerRepackRecovery: () => { cleared++ }
  }
  const bot = { username: 'BotA', inventory: { items: () => [] } }
  const catalog = { aggregatePrismarineItems: () => [] }
  const service = new CloudStoreService(bot, db, catalog, {}, {
    ...structuredClone(DEFAULT_CONFIG),
    server: { ...DEFAULT_CONFIG.server, botName: 'BotA' }
  })

  await service.flushResidual()

  assert.equal(cleared, 1)
})

test('flushResidual keeps a physical-change shulker recovery without held items', async () => {
  const recovery = { state: 'physical_changed', oldBoxItemKey: 'changed-old-box' }
  let cleared = 0
  const db = {
    getShulkerRepackRecovery: () => recovery,
    getRecoveryTask: () => null,
    clearShulkerRepackRecovery: () => { cleared++ }
  }
  const bot = { username: 'BotA', inventory: { items: () => [] } }
  const catalog = { aggregatePrismarineItems: () => [] }
  const service = new CloudStoreService(bot, db, catalog, {}, {
    ...structuredClone(DEFAULT_CONFIG),
    server: { ...DEFAULT_CONFIG.server, botName: 'BotA' }
  })

  await service.flushResidual()

  assert.equal(cleared, 0)
})

test('disconnect recovery stores held items before committing the pending shulker repack', async () => {
  const events = []
  const loose = { itemKey: 'recovery-target', itemId: 'minecraft:diamond', displayName: '钻石', amount: 5 }
  let pending = {
    state: 'physical_changed',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    oldBoxItemKey: 'old-box',
    newBoxItem: { itemKey: 'new-box' },
    extractedItems: [loose]
  }
  let taskCleared = false
  const db = {
    getRecoveryTask: () => ({
      type: 'withdraw',
      actorUsername: 'Player',
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      ownerScope: 'personal',
      targetUsername: 'Player',
      phase: 'withdraw_from_chests',
      items: []
    }),
    getShulkerRepackRecovery: () => pending,
    commitShulkerRepackRecovery: () => {
      events.push('commit')
      const result = pending
      pending = null
      return result
    },
    saveRecoveryTask: task => events.push(task.phase),
    addCommandReply: () => {},
    clearRecoveryTask: () => { taskCleared = true },
    ownerLabel: () => 'Player'
  }
  const bot = { username: 'BotA', inventory: { items: () => [{ normalized: loose }] }, chat: () => {} }
  const catalog = { aggregatePrismarineItems: items => items.map(item => item.normalized) }
  const warehouse = {
    goHome: async () => { events.push('home') },
    depositInventoryWithoutBalance: async () => {
      events.push('deposit')
      return { deposited: [loose], leftover: [] }
    }
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  const service = new CloudStoreService(bot, db, catalog, warehouse, config)

  await service.recoverPersistedTaskOnSpawn()

  assert.deepEqual(events, ['home', 'withdraw_return_home', 'deposit', 'commit'])
  assert.equal(taskCleared, true)
  assert.equal(pending, null)
})

test('quick shulker opening right-clicks the box inside the inventory with an empty cursor', async () => {
  const bot = new EventEmitter()
  const box = { name: 'purple_shulker_box', slot: 30, count: 1 }
  const clicks = []
  let activateCalls = 0
  bot.currentWindow = null
  bot.inventory = { items: () => [box], selectedItem: null }
  bot.activateItem = () => { activateCalls++ }
  bot.clickWindow = async (slot, button, mode) => {
    clicks.push({ slot, button, mode })
    setImmediate(() => bot.emit('windowOpen', {
      type: 'minecraft:shulker_box',
      inventoryStart: 27,
      slots: new Array(63),
      close: () => {}
    }))
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.openContainerTimeoutMs = 200
  const catalog = {
    fromPrismarineItem: () => ({ itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId)
  }
  const warehouse = new Warehouse(bot, {}, catalog, config)

  const window = await warehouse.openQuickShulkerWindow('box-key')

  assert.equal(window.inventoryStart, 27)
  assert.deepEqual(clicks, [{ slot: 30, button: 1, mode: 0 }], '空光标右键点击背包内的盒子')
  assert.equal(activateCalls, 0, '不再对手持物品使用右键手势')
})

test('taking a shulker waits for the delayed inventory update after the barrel closes', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 36, count: 1, normalized: boxInfo }
  const existing = { ...box, slot: 9 }
  let inventory = [existing]
  const container = {
    slots: Array.from({ length: 63 }, (_, n) => n === 4 ? { ...box, slot: 4 }
      : n === 27 ? { ...existing, slot: 27 } : null),
    inventoryStart: 27,
    inventoryEnd: 63,
    close: () => setTimeout(() => { inventory = [existing, box] }, 25)
  }
  const bot = { inventory: { items: () => inventory } }
  const catalog = { fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }) }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => container
  warehouse.countContainerItem = () => 1
  warehouse.tryWithdrawExactFrom = async () => {
    container.slots[4] = null
    container.slots[54] = { ...box, slot: 54 }
    return 1
  }
  warehouse.refreshChestSnapshot = () => {}

  const taken = await warehouse.takeOneShulkerFromChest(
    { chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' },
    boxInfo.itemKey,
    [4]
  )

  assert.equal(taken, box)
})

test('quick shulker opening refuses when the inventory has no shulker box', async () => {
  const bot = new EventEmitter()
  bot.currentWindow = null
  bot.inventory = { items: () => [], selectedItem: null }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  const warehouse = new Warehouse(bot, {}, {}, config)

  await assert.rejects(warehouse.openQuickShulkerWindow(), /背包中找不到/)
})

test('quick opening a tracked source does not click an identical box in another slot', async () => {
  const other = { slot: 9, count: 1, normalized: { itemKey: 'source-box', itemId: 'minecraft:shulker_box' } }
  const bot = { inventory: { items: () => [other] }, clickWindow: () => assert.fail('clicked a different box') }
  const catalog = { fromPrismarineItem: item => item.normalized, isShulkerBox: () => true }
  const warehouse = new Warehouse(bot, {}, catalog, structuredClone(DEFAULT_CONFIG))

  await assert.rejects(warehouse.openQuickShulkerWindow('source-box', 18), /背包中找不到/)
})

test('a transient changed frame still allows rechecking the current source box after timeout', async () => {
  const itemId = 'minecraft:shulker_box'
  const original = { slot: 18, count: 1, normalized: { itemKey: 'old', itemId } }
  const changed = { ...original, normalized: { itemKey: 'changed', itemId } }
  let reads = 0
  const bot = { inventory: { items: () => [reads++ === 0 ? changed : original] } }
  const catalog = { fromPrismarineItem: item => item.normalized, extractShulkerContents: () => [] }
  const config = structuredClone(DEFAULT_CONFIG)
  config.timing.inventoryUpdateTimeoutMs = 500
  const warehouse = new Warehouse(bot, {}, catalog, config)

  assert.equal(await warehouse.waitForChangedShulkerItem('old', itemId, 18, 'target', 3), original)
})

test('taking the last target item from a mixed box waits through a transient empty fingerprint', async () => {
  const itemId = 'minecraft:shulker_box'
  const target = { itemKey: 'quartz_pillar' }
  const other = { itemKey: 'white_concrete' }
  const oldBox = { itemKey: 'old', itemId, contents: [{ item: target, amount: 108 }, { item: other, amount: 17 }] }
  const empty = { slot: 18, count: 1, normalized: { itemKey: 'empty', itemId, contents: [] } }
  const changed = { ...empty, normalized: { itemKey: 'mixed-remainder', itemId, contents: [{ item: other, amount: 17 }] } }
  let reads = 0
  const bot = { inventory: { items: () => [reads++ === 0 ? empty : changed] } }
  const catalog = { fromPrismarineItem: item => item.normalized, extractShulkerContents: box => box.contents }
  const warehouse = new Warehouse(bot, {}, catalog, structuredClone(DEFAULT_CONFIG))
  assert.throws(() => warehouse.verifyShulkerExtraction(empty.normalized, target.itemKey, 108, 108, oldBox), /目标物品之外/)
  assert.equal(await warehouse.waitForChangedShulkerItem('old', itemId, 18, target.itemKey, 0, oldBox), changed)
  assert.ok(reads >= 2)
})

test('quick shulker opening returns the cursor box and retries when no window opens', async () => {
  const bot = new EventEmitter()
  const box = { name: 'purple_shulker_box', slot: 30, count: 1 }
  const clicks = []
  let boxOnCursor = null
  bot.currentWindow = null
  bot.inventory = {
    items: () => [box],
    get selectedItem () { return boxOnCursor },
    slots: new Array(46).fill(null)
  }
  bot.clickWindow = async (slot, button, mode) => {
    clicks.push({ slot, button, mode })
    if (button === 0) {
      // 放回光标物品后服务器同步清空光标
      boxOnCursor = null
      return
    }
    // 手势没被识别时，服务器把盒子拿到光标上；第二次右键才开窗
    boxOnCursor = box
    if (clicks.filter(click => click.button === 1).length >= 2) {
      setImmediate(() => bot.emit('windowOpen', {
        type: 'minecraft:shulker_box',
        inventoryStart: 27,
        slots: new Array(63),
        close: () => {}
      }))
    }
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.openContainerTimeoutMs = 150
  config.timing.containerSettleMs = 0
  const catalog = {
    fromPrismarineItem: () => ({ itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId)
  }
  const warehouse = new Warehouse(bot, {}, catalog, config)

  const window = await warehouse.openQuickShulkerWindow('box-key')

  assert.equal(window.inventoryStart, 27)
  assert.deepEqual(clicks, [
    { slot: 30, button: 1, mode: 0 },
    { slot: 30, button: 0, mode: 0 },
    { slot: 30, button: 1, mode: 0 }
  ], '第一次右键没开窗：放回光标盒子后重试成功')
})

test('quick shulker extraction waits for delayed window contents', async () => {
  const target = { slot: 0, count: 3, normalized: { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石' } }
  let contents = []
  const window = { items: () => contents }
  const catalog = { fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }) }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse({}, {}, catalog, config)
  setTimeout(() => { contents = [target] }, 25)

  const available = await warehouse.waitForContainerItemCount(window, 'target-key')

  assert.equal(available, 3)
})

test('shulker metadata drops AxShulkers UUID while preserving other custom data', () => {
  const catalog = new ItemCatalog('1.21.11')
  const container = {
    type: 'container',
    data: { contents: [{ itemId: 995, itemCount: 16, components: [], removeComponents: [] }] }
  }
  const customData = value => ({
    type: 'custom_data',
    data: { type: 'compound', value }
  })
  const common = {
    name: 'purple_shulker_box',
    count: 1,
    type: 1193,
    metadata: 0
  }
  const withPluginUuid = catalog.fromPrismarineItem({
    ...common,
    components: [
      customData({
        'AxShulkers-UUID': { type: 'string', value: 'ea78f26f-e5f3-4f55-9866-09f863e6832f' },
        KeepMe: { type: 'string', value: 'custom-value' }
      }),
      container
    ]
  })
  const withoutPluginUuid = catalog.fromPrismarineItem({
    ...common,
    components: [customData({ KeepMe: { type: 'string', value: 'custom-value' } }), container]
  })
  const onlyPluginUuid = catalog.fromPrismarineItem({
    ...common,
    components: [customData({ 'AxShulkers-UUID': { type: 'string', value: 'temporary' } }), container]
  })

  assert.equal(withPluginUuid.itemKey, withoutPluginUuid.itemKey)
  assert.equal(withPluginUuid.metaJson.includes('AxShulkers-UUID'), false)
  assert.equal(withPluginUuid.metaJson.includes('KeepMe'), true)
  assert.equal(onlyPluginUuid.metaJson.includes('custom_data'), false)

  const canonical = catalog.canonicalizeStoredItem({
    itemKey: 'old-key',
    itemId: 'minecraft:purple_shulker_box',
    displayName: '潜影盒',
    nbtJson: 'null',
    metaJson: JSON.stringify({
      metadata: 0,
      components: [customData({ 'AxShulkers-UUID': { type: 'string', value: 'stored-value' } }), container]
    }),
    amount: 1
  })
  assert.equal(canonical.metaJson.includes('AxShulkers-UUID'), false)
})

test('component items use the same fingerprint inside a shulker and in an open window', () => {
  const catalog = new ItemCatalog('1.21.11')
  const itemData = catalog.mcData.itemsByName.amethyst_block
  const components = [
    { type: 'custom_name', data: '{"text":"紫水晶母岩"}' },
    { type: 'custom_data', data: { type: 'compound', value: { CustomId: { type: 'string', value: 'amethyst_bedrock' } } } }
  ]
  const removeComponents = ['minecraft:rarity']
  const nested = catalog.fromContainerEntry({
    itemId: itemData.id,
    itemCount: 2,
    components,
    removeComponents
  })
  const opened = catalog.fromPrismarineItem({
    name: itemData.name,
    type: itemData.id,
    count: 2,
    metadata: 0,
    components,
    removedComponents: removeComponents
  })

  assert.equal(opened.itemKey, nested.itemKey)
  assert.equal(JSON.parse(opened.metaJson).metadata, null)
  assert.deepEqual(JSON.parse(opened.metaJson).removeComponents, removeComponents)

  const nestedWithoutComponents = catalog.fromContainerEntry({
    itemId: itemData.id,
    itemCount: 2,
    components: [],
    removeComponents: []
  })
  const openedWithoutComponents = catalog.fromPrismarineItem({
    name: itemData.name,
    type: itemData.id,
    count: 2,
    metadata: 0,
    components: [],
    removedComponents: []
  })
  assert.equal(openedWithoutComponents.itemKey, nestedWithoutComponents.itemKey)
  assert.equal(JSON.parse(openedWithoutComponents.metaJson).components, null)
})

test('bee containers use a fixed fingerprint inside shulkers and open windows', () => {
  const catalog = new ItemCatalog('1.21.11')
  const beeNest = catalog.mcData.itemsByName.bee_nest
  const nested = catalog.fromContainerEntry({
    itemId: beeNest.id,
    itemCount: 1,
    components: [{
      type: 'bees',
      data: { bees: [{ ticksInHive: 20, entityData: { UUID: [1, 2, 3, 4] } }] }
    }],
    removeComponents: ['minecraft:custom_data']
  })
  const opened = catalog.fromPrismarineItem({
    name: beeNest.name,
    type: beeNest.id,
    count: 1,
    metadata: 0,
    components: [{
      type: 'custom_data',
      data: { type: 'compound', value: { 'VV|original_hashes': { type: 'intArray', value: [1, 2] } } }
    }],
    removedComponents: []
  })

  assert.equal(opened.itemKey, nested.itemKey)
  assert.equal(opened.metaJson, JSON.stringify({ components: null, metadata: null }))
  assert.equal(opened.nbtJson, 'null')
})

test('shulker storage strips nested bee container components', () => {
  const catalog = new ItemCatalog('1.21.11')
  const shulker = catalog.mcData.itemsByName.shulker_box
  const beeNest = catalog.mcData.itemsByName.bee_nest
  const corruptedNumericItem = catalog.mcData.itemsByName.copper_nugget
  const normalized = catalog.fromPrismarineItem({
    name: shulker.name,
    type: shulker.id,
    count: 1,
    metadata: 0,
    components: [{
      type: 'container',
      data: {
        contents: [{
          itemId: corruptedNumericItem.id,
          itemCount: 1,
          addedComponentCount: 1,
          components: [{
            type: 'custom_data',
            data: { type: 'compound', value: { 'VV|original_hashes': { type: 'intArray', value: [1, 2] } } }
          }],
          removeComponents: ['minecraft:bees'],
          removedComponentCount: 1
        }]
      }
    }]
  })

  const storedEntry = JSON.parse(normalized.metaJson).components[0].data.contents[0]
  // 落库即全名：带蜂数据的杂牌归一到 bee_nest 的全名字符串（跨版本稳定形状）。
  assert.equal(storedEntry.itemId, `minecraft:${beeNest.name}`)
  assert.deepEqual(storedEntry.components, [])
  assert.deepEqual(storedEntry.removeComponents, [])
  assert.equal(storedEntry.addedComponentCount, 0)
  assert.equal(storedEntry.removedComponentCount, 0)
  assert.equal(normalized.metaJson.includes('VV|original_hashes'), false)
})

test('shulker return accepts a delayed inventory update without clicking twice', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 36, count: 1, normalized: boxInfo }
  let inventory = [box]
  let depositCalls = 0
  let refreshed = false
  const container = { close: () => {} }
  const bot = { inventory: { items: () => inventory } }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId)
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => container
  warehouse.tryDepositInto = async () => {
    depositCalls++
    setTimeout(() => { inventory = [] }, 25)
    return 0
  }
  warehouse.refreshChestSnapshot = () => { refreshed = true }

  const returned = await warehouse.returnShulkerToChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' }, box)

  assert.equal(returned.itemKey, boxInfo.itemKey)
  assert.equal(depositCalls, 1)
  assert.equal(refreshed, true)
})

test('shulker return rechecks the chest after closing when the deposit confirmation arrives late', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 44, count: 1, stackSize: 1, normalized: boxInfo }
  // While a container window is open, server slot packets only update that window.
  // The bot's own inventory is copied from the window when it closes (mineflayer copyInventory).
  const server = { boxInChest: false }
  let inventory = [box]
  let clicks = 0
  let opens = 0
  const snapshots = []
  const openWindow = () => {
    opens++
    const slots = new Array(63).fill(null)
    if (!server.boxInChest) slots[27 + box.slot - 9] = box
    else slots[3] = { ...box, slot: 3 }
    const window = {
      inventoryStart: 27,
      inventoryEnd: 63,
      slots,
      containerItems: () => slots.slice(0, 27).filter(Boolean),
      close () { inventory = server.boxInChest ? [] : [box] }
    }
    return window
  }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    // The server applies the shift-click at once. Its packets do not reach this window
    // before the confirmation timeouts run out.
    clickWindow: async () => { clicks++; server.boxInChest = true }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /shulker_box$/.test(itemId),
    getStackSize: () => 1
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => openWindow()
  warehouse.refreshChestSnapshot = (chest, container) => { snapshots.push(container.containerItems().length) }

  const returned = await warehouse.returnShulkerToChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' }, box)

  assert.equal(returned.itemKey, boxInfo.itemKey)
  assert.equal(clicks, 1, 'the box was already put back, so it must not be clicked twice')
  assert.equal(opens, 2, 'the chest is reopened once to confirm the box by its real contents')
  assert.deepEqual(inventory, [])
  assert.deepEqual(snapshots, [0, 1], 'the chest record ends up listing the returned box')
})

test('shulker return still fails when the box stays in the backpack', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 44, count: 1, stackSize: 1, normalized: boxInfo }
  let inventory = [box]
  let clicks = 0
  let opens = 0
  const openWindow = () => {
    opens++
    const slots = new Array(63).fill(null)
    slots[27 + box.slot - 9] = box
    return {
      inventoryStart: 27,
      inventoryEnd: 63,
      slots,
      containerItems: () => [],
      close () { inventory = [box] }
    }
  }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    // The server rejects the click and the box stays where it was.
    clickWindow: async () => { clicks++ }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /shulker_box$/.test(itemId),
    getStackSize: () => 1
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => openWindow()
  warehouse.refreshChestSnapshot = () => {}

  await assert.rejects(
    () => warehouse.returnShulkerToChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' }, box),
    /失败，实际放入 0 个潜影盒/
  )

  assert.equal(clicks, 1)
  assert.equal(opens, 1, 'no chest recheck when the box never left the backpack')
  assert.deepEqual(inventory, [box])
})

test('shulker return still fails when the box landed with a different fingerprint', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 44, count: 1, stackSize: 1, normalized: boxInfo }
  const server = { boxInChest: false }
  let inventory = [box]
  let clicks = 0
  let opens = 0
  const openWindow = () => {
    opens++
    const slots = new Array(63).fill(null)
    if (!server.boxInChest) slots[27 + box.slot - 9] = box
    else slots[3] = { ...box, slot: 3, normalized: { ...boxInfo, itemKey: 'box-key-as-seen-inside-the-chest' } }
    return {
      inventoryStart: 27,
      inventoryEnd: 63,
      slots,
      containerItems: () => slots.slice(0, 27).filter(Boolean),
      close () { inventory = server.boxInChest ? [] : [box] }
    }
  }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    clickWindow: async () => { clicks++; server.boxInChest = true }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /shulker_box$/.test(itemId),
    getStackSize: () => 1
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => openWindow()
  warehouse.refreshChestSnapshot = () => {}

  await assert.rejects(
    () => warehouse.returnShulkerToChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' }, box),
    /失败，实际放入 0 个潜影盒/
  )

  assert.equal(clicks, 1)
  assert.equal(opens, 2, 'the chest is reopened, but the box in it is not the one that was returned')
})

test('shulker return keeps its own failure when the chest cannot be reopened for the recheck', async () => {
  const boxInfo = { itemKey: 'box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const box = { name: 'purple_shulker_box', slot: 44, count: 1, stackSize: 1, normalized: boxInfo }
  const server = { boxInChest: false }
  let inventory = [box]
  let clicks = 0
  let opens = 0
  const openWindow = () => {
    const slots = new Array(63).fill(null)
    if (!server.boxInChest) slots[27 + box.slot - 9] = box
    else slots[3] = { ...box, slot: 3 }
    return {
      inventoryStart: 27,
      inventoryEnd: 63,
      slots,
      containerItems: () => slots.slice(0, 27).filter(Boolean),
      close () { inventory = server.boxInChest ? [] : [box] }
    }
  }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    clickWindow: async () => { clicks++; server.boxInChest = true }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /shulker_box$/.test(itemId),
    getStackSize: () => 1
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openContainerAt = async () => {
    opens++
    if (opens > 1) throw new Error('open_container_timeout')
    return openWindow()
  }
  warehouse.refreshChestSnapshot = () => {}

  await assert.rejects(
    () => warehouse.returnShulkerToChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' }, box),
    /放回 .* 失败，实际放入 0 个潜影盒。$/
  )

  assert.equal(clicks, 1)
  assert.equal(opens, 2)
})

test('shulker extraction commits the journal when the box return is only confirmed after closing', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:cherry_planks', displayName: '樱花木板', amount: 2 }
  const oldBoxInfo = { itemKey: 'old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒' }
  const newBoxInfo = { itemKey: 'new-box', itemId: oldBoxInfo.itemId, displayName: '潜影盒' }
  const oldBox = { name: 'shulker_box', slot: 44, count: 1, stackSize: 1, normalized: oldBoxInfo }
  const newBox = { ...oldBox, normalized: newBoxInfo }
  const server = { boxInChest: false }
  let inventory = [oldBox]
  const operations = []
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    beginShulkerRepackRecovery: () => { operations.push('prepared') },
    markShulkerRepackPhysicalChange: () => { operations.push('physical_changed') },
    commitShulkerRepackRecovery: () => { operations.push('committed') },
    clearShulkerRepackRecovery: () => {},
    getShulkerRepackRecovery: () => null
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /shulker_box$/.test(itemId),
    getStackSize: () => 64,
    extractShulkerContents: box => box.itemKey === newBoxInfo.itemKey ? [] : [{ item: target, amount: 2 }]
  }
  const openChest = () => {
    const slots = new Array(63).fill(null)
    if (!server.boxInChest) slots[27 + 44 - 9] = newBox
    else slots[3] = { ...newBox, slot: 3 }
    const window = {
      inventoryStart: 27, inventoryEnd: 63, slots,
      containerItems: () => slots.slice(0, 27).filter(Boolean)
    }
    window.close = () => { inventory = server.boxInChest ? [] : [newBox] }
    return window
  }
  const bot = {
    username: 'BotA',
    inventory: { inventoryStart: 9, items: () => inventory },
    clickWindow: async () => { server.boxInChest = true }
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  warehouse.openQuickShulkerWindow = async () => { inventory = [newBox]; return { close () {} } }
  warehouse.waitForContainerItemCount = async () => 2
  warehouse.tryWithdrawExactFrom = async () => 2
  warehouse.openContainerAt = async () => openChest()
  warehouse.refreshChestSnapshot = () => {}

  const result = await warehouse.withdrawFromShulkerBoxes({
    withdrawMode: 'shulker_extract',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1,
    reservationContext: { reservationId: 'craft:1', sourceBox: true }
  })

  assert.equal(result.withdrawn[0].amount, 2)
  assert.deepEqual(operations, ['prepared', 'physical_changed', 'committed'])
})

test('deposit confirms a shulker from the clicked window slot when inventory metadata stays stale', async () => {
  const oldBoxInfo = { itemKey: 'old-box-key', itemId: 'minecraft:purple_shulker_box', displayName: '紫色潜影盒' }
  const mutatedBoxInfo = { ...oldBoxInfo, itemKey: 'plugin-mutated-key' }
  const box = { name: 'purple_shulker_box', slot: 36, count: 1, stackSize: 1, normalized: oldBoxInfo }
  const mutatedBox = { ...box, normalized: mutatedBoxInfo }
  let inventory = [box]
  let clickCalls = 0
  const slots = new Array(63).fill(null)
  slots[54] = box
  const container = { inventoryStart: 27, inventoryEnd: 63, slots }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    clickWindow: async slot => {
      assert.equal(slot, 54)
      clickCalls++
      setTimeout(() => { inventory = [mutatedBox] }, 10)
      setTimeout(() => { slots[54] = null }, 90)
    }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    getStackSize: () => 1
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, {}, catalog, config)

  const startedAt = Date.now()
  const moved = await warehouse.tryDepositInto(container, box)

  assert.equal(moved, 1)
  assert.equal(clickCalls, 1)
  assert.ok(Date.now() - startedAt >= 75, 'metadata-only changes must not confirm the deposit')
})

test('deposit skips stale inventory entries after the open window slot is empty', async () => {
  const itemInfo = { itemKey: 'moss-key', itemId: 'minecraft:moss_block', displayName: '苔藓块' }
  const item = { name: 'moss_block', slot: 36, count: 64, stackSize: 64, normalized: itemInfo }
  let inventory = [item]
  let clickCalls = 0
  const slots = new Array(63).fill(null)
  slots[54] = item
  const container = {
    inventoryStart: 27,
    inventoryEnd: 63,
    slots,
    close: () => { inventory = [] }
  }
  const bot = {
    inventory: { inventoryStart: 9, items: () => inventory },
    clickWindow: async slot => {
      assert.equal(slot, 54)
      clickCalls++
      slots[54] = null
    }
  }
  const db = {
    listChests: () => [{ chestId: '1,2,3' }],
    listChestSlots: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: null }]
  }
  const catalog = {
    fromPrismarineItem: entry => ({ ...entry.normalized, amount: entry.count }),
    getStackSize: () => 64
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.openContainerAt = async () => container
  warehouse.refreshChestSnapshot = () => {}

  await warehouse.depositAllPossible()

  assert.equal(clickCalls, 1)
  assert.deepEqual(inventory, [])
})

test('shulker extraction returns the changed box without an unconditional settle delay before updating balances', async t => {
  const scheduledDelays = []
  const realSetTimeout = global.setTimeout
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    scheduledDelays.push(ms)
    return realSetTimeout(fn, 0, ...args)
  })
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  const newBoxInfo = { itemKey: 'new-box', itemId: oldBoxInfo.itemId, displayName: '潜影盒' }
  const newBox = { slot: 36, count: 1, normalized: newBoxInfo }
  let inventory = [oldBox]
  let returnedTo = null
  let balanceUpdate = null
  let preparedDetails = null
  const operations = []
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    beginShulkerRepackRecovery: (botId, details) => { operations.push('prepared'); preparedDetails = details },
    markShulkerRepackPhysicalChange: (...args) => { operations.push('physical_changed'); balanceUpdate = args },
    commitShulkerRepackRecovery: () => { operations.push('committed') },
    clearShulkerRepackRecovery: () => {},
    getShulkerRepackRecovery: () => null
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    extractShulkerContents: box => box.itemKey === newBoxInfo.itemKey
      ? [{ item: target, amount: 3 }]
      : [{ item: target, amount: 5 }]
  }
  const bot = { inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.containerSettleMs = 250
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async chest => {
    assert.equal(chest.chestId, '1,2,3')
    return oldBox
  }
  warehouse.equipItemInHand = async item => assert.equal(item, oldBox)
  warehouse.openQuickShulkerWindow = async () => ({ close: () => { inventory = [newBox] } })
  warehouse.countContainerItem = () => 5
  warehouse.tryWithdrawExactFrom = async () => 2
  warehouse.returnShulkerToChest = async (chest, item) => {
    operations.push('returned')
    returnedTo = { chest, item }
    inventory = []
  }

  const result = await warehouse.withdrawFromShulkerBoxes({
    withdrawMode: 'shulker_extract',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1,
    reservationContext: { reservationId: 'craft:test' }
  })

  assert.equal(result.withdrawn[0].amount, 2)
  assert.equal(result.missing.length, 0)
  assert.equal(returnedTo.chest.chestId, '1,2,3')
  assert.equal(returnedTo.item, newBox)
  assert.equal(balanceUpdate[0], 'bot')
  assert.equal(balanceUpdate[1].itemKey, newBoxInfo.itemKey)
  assert.equal(balanceUpdate[2][0].amount, 2)
  assert.deepEqual(preparedDetails.reservationContext, { reservationId: 'craft:test' })
  assert.deepEqual(operations, ['prepared', 'physical_changed', 'returned', 'committed'])
  assert.deepEqual(scheduledDelays, [], 'exact box-content verification replaces the fixed pre-verification sleep')
})

test('shulker extraction keeps the physical-change journal when the balance commit fails', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const newBoxInfo = { itemKey: 'new-box', itemId: oldBoxInfo.itemId, displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  const newBox = { slot: 36, count: 1, normalized: newBoxInfo }
  let inventory = [oldBox]
  let recovery = null
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    beginShulkerRepackRecovery: (botId, details) => { recovery = { botId, state: 'prepared', ...details } },
    markShulkerRepackPhysicalChange: (botId, box, items) => { recovery = { ...recovery, state: 'physical_changed', newBoxItem: box, extractedItems: items } },
    commitShulkerRepackRecovery: () => { throw new Error('simulated commit failure') },
    getShulkerRepackRecovery: () => recovery,
    clearShulkerRepackRecovery: () => { recovery = null }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    extractShulkerContents: box => box.itemKey === newBoxInfo.itemKey
      ? [{ item: target, amount: 3 }]
      : [{ item: target, amount: 5 }]
  }
  const bot = { username: 'BotA', inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.debug = false
  config.timing.containerSettleMs = 0
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  warehouse.equipItemInHand = async () => {}
  warehouse.openQuickShulkerWindow = async () => ({ close: () => { inventory = [newBox] } })
  warehouse.countContainerItem = () => 5
  warehouse.tryWithdrawExactFrom = async () => 2
  warehouse.returnShulkerToChest = async () => { inventory = [] }

  await assert.rejects(() => warehouse.withdrawFromShulkerBoxes({
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1
  }), /simulated commit failure/)

  assert.equal(recovery.state, 'physical_changed')
  assert.equal(recovery.oldBoxItemKey, oldBoxInfo.itemKey)
  assert.equal(recovery.newBoxItem.itemKey, newBoxInfo.itemKey)
})

test('shulker extraction skips an unresolved recovery conflict without stopping the bot', async () => {
  const target = { itemKey: 'conflict-target', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'conflict-old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  let inventory = [oldBox]
  let returned = false
  const recovery = {
    state: 'physical_changed',
    oldBoxItemKey: oldBoxInfo.itemKey,
    newBoxItem: { itemKey: 'conflict-new-box', itemId: oldBoxInfo.itemId },
    extractedItems: [{ ...target, amount: 1 }]
  }
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    getShulkerRepackRecovery: () => recovery,
    clearShulkerRepackRecovery: () => { throw new Error('must not clear unresolved recovery') },
    beginShulkerRepackRecovery: () => { throw new Error('must not begin while recovery is unresolved') }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId)
  }
  const bot = { username: 'BotA', inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.debug = false
  config.timing.containerSettleMs = 0
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  warehouse.equipItemInHand = async () => {}
  warehouse.openQuickShulkerWindow = async () => ({ close: () => { inventory = [oldBox] } })
  warehouse.countContainerItem = () => 5
  warehouse.tryWithdrawExactFrom = async () => 2
  warehouse.returnShulkerToChest = async (chest, item) => {
    assert.equal(item, oldBox)
    returned = true
    inventory = []
  }

  const result = await warehouse.withdrawFromShulkerBoxes({
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1
  })

  assert.deepEqual(result.withdrawn, [])
  assert.equal(result.missing[0].amount, 2)
  assert.equal(returned, true)
})

test('shulker extraction clears an unchanged prepared recovery before retrying', async () => {
  const target = { itemKey: 'retry-target', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'retry-old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  let recovery = { state: 'prepared', oldBoxItemKey: oldBoxInfo.itemKey }
  const operations = []
  let inventory = [oldBox]
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    getShulkerRepackRecovery: () => recovery,
    clearShulkerRepackRecovery: () => { operations.push('cleared'); recovery = null },
    beginShulkerRepackRecovery: () => { operations.push('prepared') },
    markShulkerRepackPhysicalChange: () => { operations.push('physical_changed') },
    commitShulkerRepackRecovery: () => { operations.push('committed') }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    extractShulkerContents: () => [{ item: target, amount: 3 }]
  }
  const bot = { username: 'BotA', inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.debug = false
  config.timing.containerSettleMs = 0
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  warehouse.equipItemInHand = async () => {}
  warehouse.openQuickShulkerWindow = async () => ({ close: () => { inventory = [oldBox] } })
  warehouse.countContainerItem = () => 5
  warehouse.tryWithdrawExactFrom = async () => 0
  warehouse.returnShulkerToChest = async () => { inventory = [] }

  const result = await warehouse.withdrawFromShulkerBoxes({
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1
  })

  assert.equal(result.missing[0].amount, 2)
  assert.deepEqual(operations, ['cleared', 'prepared', 'cleared'])
})

test('resolveStuckShulkerRepack commits a stuck physical_changed record and clears its journal', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'stuck-old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}' }
  const newBox = { itemKey: 'stuck-new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":59}' }
  const target = { itemKey: 'stuck-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    moveStock(fixture.db, 'owner', oldBox, 1)
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      sourceChestId: 'chest-1',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    moveStock(fixture.db, 'owner', oldBox, -1)
    fixture.db.markShulkerRepackPhysicalChange('bot-a', newBox, [{ ...target, amount: 5 }], 'source_chest=chest-1')

    const resolved = fixture.db.resolveStuckShulkerRepack('bot-a', [
      { itemKey: newBox.itemKey, amount: 1 },
      { itemKey: target.itemKey, amount: 5 }
    ], 'test')

    assert.equal(resolved.committed, true)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.getBalance('owner', oldBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', newBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', target.itemKey), 0)
    const movement = fixture.db.db.prepare("SELECT items_json FROM transactions WHERE type='shulker_repack'").get()
    assert.equal(JSON.parse(movement.items_json)[0].amount, 5)
    assert.equal(fixture.db.resolveStuckShulkerRepack('bot-a', [], 'again'), null)
    assert.equal(fixture.db.db.prepare("SELECT COUNT(*) AS count FROM inventory_mismatches WHERE status = 'open'").get().count, 0)
  } finally {
    fixture.close()
  }
})

test('resolveStuckShulkerRepack journals only the extracted items actually held by the bot', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'partial-old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}' }
  const newBox = { itemKey: 'partial-new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":62}' }
  const target = { itemKey: 'partial-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    moveStock(fixture.db, 'owner', oldBox, 1)
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      sourceChestId: 'chest-1',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    moveStock(fixture.db, 'owner', oldBox, -1)
    fixture.db.markShulkerRepackPhysicalChange('bot-a', newBox, [{ ...target, amount: 5 }], 'source_chest=chest-1')

    const resolved = fixture.db.resolveStuckShulkerRepack('bot-a', [
      { itemKey: newBox.itemKey, amount: 1 },
      { itemKey: target.itemKey, amount: 2 }
    ], 'test')

    assert.equal(resolved.committed, true)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.getBalance('owner', oldBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', newBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', target.itemKey), 0)
    const movement = fixture.db.db.prepare("SELECT items_json FROM transactions WHERE type='shulker_repack'").get()
    assert.equal(JSON.parse(movement.items_json)[0].amount, 2)
  } finally {
    fixture.close()
  }
})

test('resolveStuckShulkerRepack credits nothing when the bot backpack has no matching items', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'empty-held-old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}' }
  const newBox = { itemKey: 'empty-held-new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":59}' }
  const target = { itemKey: 'empty-held-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    fixture.db.addBalanceItems('owner', [{ ...oldBox, amount: 1 }])
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      sourceChestId: 'chest-1',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    fixture.db.markShulkerRepackPhysicalChange('bot-a', newBox, [{ ...target, amount: 5 }], 'source_chest=chest-1')

    const resolved = fixture.db.resolveStuckShulkerRepack('bot-a', [], 'test')

    assert.equal(resolved.committed, false)
    assert.equal(resolved.error, 'no matching held items')
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.getBalance('owner', oldBox.itemKey), 1)
    assert.equal(fixture.db.getBalance('owner', newBox.itemKey), 0)
    assert.equal(fixture.db.getBalance('owner', target.itemKey), 0)
    const mismatch = fixture.db.db.prepare("SELECT kind, item_key, amount FROM inventory_mismatches WHERE status = 'open'").get()
    assert.equal(mismatch.kind, 'missing')
    assert.equal(mismatch.item_key, oldBox.itemKey)
    assert.equal(mismatch.amount, 1)
  } finally {
    fixture.close()
  }
})

test('resolveStuckShulkerRepack clears an uncommittable record and records a mismatch', () => {
  const fixture = createDb()
  const oldBox = { itemKey: 'orphan-old-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":64}' }
  const newBox = { itemKey: 'orphan-new-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{"contents":59}' }
  const target = { itemKey: 'orphan-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: oldBox.itemKey,
      sourceChestId: 'chest-1',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    fixture.db.markShulkerRepackPhysicalChange('bot-a', newBox, [{ ...target, amount: 5 }], 'source_chest=chest-1')

    fixture.db.db.exec("CREATE TRIGGER reject_repack BEFORE INSERT ON transactions WHEN NEW.type = 'shulker_repack' BEGIN SELECT RAISE(ABORT, 'uncommittable repack'); END")
    const resolved = fixture.db.resolveStuckShulkerRepack('bot-a', [
      { itemKey: newBox.itemKey, amount: 1 },
      { itemKey: target.itemKey, amount: 5 }
    ], 'test')

    assert.equal(resolved.committed, false)
    assert.ok(resolved.error)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    const mismatch = fixture.db.db.prepare("SELECT kind, item_key, amount FROM inventory_mismatches WHERE status = 'open'").get()
    assert.equal(mismatch.kind, 'missing')
    assert.equal(mismatch.item_key, oldBox.itemKey)
    assert.equal(mismatch.amount, 1)
  } finally {
    fixture.close()
  }
})

test('clearInventoryData also clears bot recovery tasks and shulker repack journals', () => {
  const fixture = createDb()
  const target = { itemKey: 'wipe-target', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  try {
    fixture.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      oldBoxItemKey: 'old-box',
      sourceChestId: 'chest-1',
      targetItem: target,
      beforeAmount: 64,
      requestedAmount: 5
    })
    fixture.db.saveRecoveryTask({
      type: 'withdraw',
      actorUsername: 'Player',
      ownerUuid: 'owner',
      ownerUsername: 'Player',
      ownerScope: 'personal',
      targetUsername: 'Player',
      phase: 'withdraw_dropping',
      items: []
    }, 'bot-a')

    const counts = fixture.db.clearInventoryData()

    assert.equal(counts.shulkerRepackRecoveries, 1)
    assert.equal(counts.botRecoveryTasks, 1)
    assert.equal(fixture.db.getShulkerRepackRecovery('bot-a'), null)
    assert.equal(fixture.db.db.prepare('SELECT COUNT(*) AS count FROM bot_recovery_tasks').get().count, 0)
  } finally {
    fixture.close()
  }
})

test('spawn recovery resolves a stuck physical_changed record when the bot holds nothing', async () => {
  const events = []
  const pending = {
    state: 'physical_changed',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    oldBoxItemKey: 'old-box',
    newBoxItem: { itemKey: 'new-box' },
    extractedItems: []
  }
  const db = {
    getRecoveryTask: () => null,
    getShulkerRepackRecovery: () => pending,
    resolveStuckShulkerRepack: (botId, held, reason) => {
      events.push(`resolve:${botId}:${reason}:held=${held.length}`)
      return { recovery: pending, committed: true }
    },
    addCommandReply: () => {},
    clearRecoveryTask: () => {},
    ownerLabel: () => 'Player'
  }
  const bot = { username: 'BotA', inventory: { items: () => [] }, chat: () => {} }
  const catalog = { aggregatePrismarineItems: () => [] }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  const service = new CloudStoreService(bot, db, catalog, {}, config)

  await service.recoverPersistedTaskOnSpawn()

  assert.equal(events.length, 1)
  assert.match(events[0], /^resolve:bota:disconnect recovery with empty inventory:held=0$/)
})

test('death recovery resolves a stuck physical_changed record when the bot holds nothing', async () => {
  const events = []
  const pending = {
    state: 'physical_changed',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    oldBoxItemKey: 'old-box',
    newBoxItem: { itemKey: 'new-box' },
    extractedItems: []
  }
  const db = {
    getRecoveryTask: () => null,
    getShulkerRepackRecovery: () => pending,
    resolveStuckShulkerRepack: (botId, held, reason) => {
      events.push(`resolve:${botId}:${reason}:held=${held.length}`)
      return { recovery: pending, committed: true }
    },
    saveRecoveryTask: task => events.push(task.phase),
    addCommandReply: () => {},
    clearRecoveryTask: () => { events.push('clear-task') },
    ownerLabel: () => 'Player'
  }
  const bot = { username: 'BotA', inventory: { items: () => [] }, chat: () => {} }
  const catalog = { aggregatePrismarineItems: () => [] }
  const warehouse = {
    goHome: async () => { events.push('home') },
    depositInventoryWithoutBalance: async () => ({ deposited: [], leftover: [] })
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  const service = new CloudStoreService(bot, db, catalog, warehouse, config)
  service.deathContext = { type: 'withdraw', username: 'Player', phase: 'withdraw_dropping', owner: { uuid: 'owner', username: 'Player' } }

  await service.handleRespawn()

  assert.ok(events.includes('resolve:bota:death recovery with empty inventory:held=0'))
  assert.ok(events.includes('clear-task'))
})

test('quick shulker extraction retries opening when the server returns an empty window', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  const newBoxInfo = { itemKey: 'new-box', itemId: oldBoxInfo.itemId, displayName: '潜影盒' }
  const newBox = { slot: 36, count: 1, normalized: newBoxInfo }
  let inventory = [oldBox]
  const operations = []
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    beginShulkerRepackRecovery: () => { operations.push('prepared') },
    markShulkerRepackPhysicalChange: () => { operations.push('physical_changed') },
    commitShulkerRepackRecovery: () => { operations.push('committed') },
    clearShulkerRepackRecovery: () => {},
    getShulkerRepackRecovery: () => null
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    extractShulkerContents: box => box.itemKey === newBoxInfo.itemKey
      ? [{ item: target, amount: 3 }]
      : [{ item: target, amount: 5 }]
  }
  const bot = { inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 200
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  warehouse.equipItemInHand = async () => {}
  let opens = 0
  warehouse.openQuickShulkerWindow = async () => {
    opens++
    const items = opens >= 3
      ? [{ normalized: { itemKey: target.itemKey, itemId: target.itemId, displayName: '钻石' }, slot: 0, count: 5 }]
      : []
    return { items: () => items, close: () => { inventory = [newBox] } }
  }
  warehouse.tryWithdrawExactFrom = async () => 2
  warehouse.returnShulkerToChest = async () => { inventory = [] }

  const result = await warehouse.withdrawFromShulkerBoxes({
    withdrawMode: 'shulker_extract',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1
  })

  assert.equal(opens, 3)
  assert.equal(result.withdrawn[0].amount, 2)
  assert.equal(result.missing.length, 0)
  assert.deepEqual(operations, ['prepared', 'physical_changed', 'committed'])
})

test('a bad NBT frame after extraction is rechecked by reopening the box and completes with the real amount', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 2 }
  const oldBoxInfo = { itemKey: 'old-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const oldBox = { slot: 36, count: 1, normalized: oldBoxInfo }
  const newBoxInfo = { itemKey: 'new-box', itemId: oldBoxInfo.itemId, displayName: '潜影盒' }
  const newBox = { slot: 36, count: 1, normalized: newBoxInfo }
  const other = { slot: 9, count: 1, normalized: { ...oldBoxInfo, itemKey: 'other-box' } }
  let inventory = [other, oldBox]
  let nbtFixed = false
  const operations = []
  const db = {
    getItemByKey: key => key === target.itemKey ? target : (key === oldBoxInfo.itemKey ? oldBoxInfo : null),
    getBalance: () => 1,
    listSlotsForItemKey: () => [{ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 4, amount: 1 }],
    beginShulkerRepackRecovery: () => { operations.push('prepared') },
    markShulkerRepackPhysicalChange: () => { operations.push('physical_changed') },
    commitShulkerRepackRecovery: () => { operations.push('committed') },
    clearShulkerRepackRecovery: () => {},
    getShulkerRepackRecovery: () => null
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    // 关窗后盒子 NBT 一开始是坏帧（读到 0），重开盒关窗后才被服务器修正为 3
    extractShulkerContents: box => box.itemKey === oldBoxInfo.itemKey
      ? [{ item: target, amount: 5 }]
      : [{ item: target, amount: nbtFixed ? 3 : 0 }]
  }
  const bot = { inventory: { items: () => inventory } }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 100
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => oldBox
  let opens = 0
  warehouse.openQuickShulkerWindow = async (key, slot) => {
    opens++
    if (opens === 1) {
      return {
        items: () => [{ normalized: { ...target }, slot: 0, count: 5 }],
        close: () => { inventory = inventory.map(item => item === oldBox ? newBox : item) }
      }
    }
    assert.equal(key, newBoxInfo.itemKey, 'recheck must open the source box')
    assert.equal(slot, newBox.slot)
    return {
      items: () => [{ normalized: { ...target }, slot: 0, count: 3 }],
      close: () => { nbtFixed = true }
    }
  }
  warehouse.tryWithdrawExactFrom = async (container, itemKey, amount) => {
    if (opens === 1 && amount > 0) {
      inventory = [...inventory, { normalized: { ...target }, slot: 20, count: amount }]
    }
    return amount
  }
  warehouse.returnShulkerToChest = async (_chest, item) => { assert.equal(item, newBox) }

  const result = await warehouse.withdrawFromShulkerBoxes({
    withdrawMode: 'shulker_extract',
    ownerUuid: 'owner',
    ownerUsername: 'Player',
    itemKey: target.itemKey,
    amount: 2,
    sourceShulkerItemKey: oldBoxInfo.itemKey,
    sourceBoxCount: 1
  })

  assert.equal(opens, 2, '校验失败后重开了盒子复核')
  assert.equal(result.withdrawn[0].amount, 2)
  assert.equal(result.missing.length, 0)
  assert.deepEqual(operations, ['prepared', 'physical_changed', 'committed'])
})

test('extraction mismatch recovery returns the overdrawn amount back into the box', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石' }
  const boxInfo = { itemKey: 'new-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const box = { slot: 30, count: 1, normalized: boxInfo }
  let inventory = [box, { normalized: { ...target }, slot: 20, count: 2 }]
  let windowItems = [{ normalized: { ...target }, slot: 0, count: 0 }]
  let depositCalls = 0
  const bot = {
    currentWindow: null,
    closeWindow: () => {},
    inventory: { items: () => inventory }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    extractShulkerContents: () => [{ item: target, amount: 3 }]
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 100
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openQuickShulkerWindow = async () => ({
    items: () => windowItems,
    close: () => {}
  })
  warehouse.tryDepositInto = async () => {
    depositCalls++
    windowItems = [{ normalized: { ...target }, slot: 0, count: 3 }]
    return 3
  }

  const result = await warehouse.recoverShulkerExtractionMismatch({
    allocation: { itemKey: target.itemKey },
    sourceKey: 'old-box',
    sourceItem: { itemId: boxInfo.itemId },
    sourceSlot: box.slot,
    available: 5,
    planned: 2,
    inventoryBaseline: 0
  })

  assert.equal(result.resolved, true)
  assert.equal(result.moved, 2)
  assert.equal(depositCalls, 1, '多取的 3 个已放回盒内')
})

test('extraction mismatch recovery reports unresolved when the box NBT still disagrees', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石' }
  const boxInfo = { itemKey: 'new-box', itemId: 'minecraft:purple_shulker_box', displayName: '潜影盒' }
  const box = { slot: 30, count: 1, normalized: boxInfo }
  const inventory = [box, { normalized: { ...target }, slot: 20, count: 2 }]
  const bot = {
    currentWindow: null,
    closeWindow: () => {},
    inventory: { items: () => inventory }
  }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count }),
    isShulkerBox: itemId => /_shulker_box$/.test(itemId),
    // 关窗后 NBT 依旧读到 0，与窗口读数 3 对不上
    extractShulkerContents: () => [{ item: target, amount: 0 }]
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  config.timing.inventoryUpdateTimeoutMs = 100
  const warehouse = new Warehouse(bot, {}, catalog, config)
  warehouse.openQuickShulkerWindow = async () => ({
    items: () => [{ normalized: { ...target }, slot: 0, count: 3 }],
    close: () => {}
  })

  const result = await warehouse.recoverShulkerExtractionMismatch({
    allocation: { itemKey: target.itemKey },
    sourceKey: 'old-box',
    sourceItem: { itemId: boxInfo.itemId },
    sourceSlot: box.slot,
    available: 5,
    planned: 2,
    inventoryBaseline: 0
  })

  assert.equal(result.resolved, false)
  assert.match(result.reason, /NBT 与窗口读数不一致/)
})

test('confirmed mismatch dumps the batch items into the chest and refreshes the record', async () => {
  const target = { itemKey: 'target-key', itemId: 'minecraft:diamond', displayName: '钻石' }
  const events = []
  let inventory = [{ normalized: { ...target }, slot: 20, count: 64 }]
  const bot = { inventory: { items: () => inventory } }
  const catalog = {
    fromPrismarineItem: item => ({ ...item.normalized, amount: item.count })
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.debug = false
  config.timing.containerSettleMs = 0
  const warehouse = new Warehouse(bot, {}, catalog, config)
  const container = { items: () => [] }
  warehouse.openContainerAt = async () => { events.push('open'); return container }
  warehouse.tryDepositInto = async () => {
    events.push('deposit')
    inventory = []
    return 64
  }
  warehouse.closeContainerQuietly = () => { events.push('close') }
  warehouse.refreshChestSnapshot = () => { events.push('refresh') }

  await warehouse.dumpInventoryItemsToChest(
    { chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' },
    { itemKey: target.itemKey },
    'test-reason'
  )

  assert.deepEqual(events, ['open', 'deposit', 'refresh', 'close'])
  assert.equal(inventory.length, 0, '背包中的该批物品已全部放进木桶')
})

test('换槽的源盒用唯一新槽 17 重新打开与复核，多个候选不会被点击', async () => {
  const target = { itemKey: 'wood', itemId: 'minecraft:spruce_planks' }
  const box = { name: 'shulker_box', slot: 17, count: 1, itemId: 'minecraft:shulker_box', itemKey: 'changed' }
  const loose = { ...target, count: 2, slot: 20 }
  const held = [box, loose]
  const config = structuredClone(DEFAULT_CONFIG); config.timing.containerSettleMs = 0
  const warehouse = new Warehouse({ inventory: { items: () => held } }, {}, {
    fromPrismarineItem: i => ({ ...i, amount: i.count }),
    extractShulkerContents: () => [{ item: target, amount: 3 }]
  }, config)
  const opened = []
  warehouse.openQuickShulkerWindow = async (key, slot) => {
    opened.push([key, slot])
    return { items: () => [{ ...target, slot: 0, count: 3 }], close () {} }
  }
  const args = { allocation: target, sourceKey: 'old', sourceItem: box, sourceSlot: 9, available: 5, planned: 2, inventoryBaseline: 0 }
  assert.equal((await warehouse.recoverShulkerExtractionMismatch(args)).resolved, true)
  assert.deepEqual(opened, [['changed', 17]])
  held.push({ ...box, slot: 21 })
  assert.equal((await warehouse.recoverShulkerExtractionMismatch(args)).resolved, false)
  assert.equal(opened.length, 1)
})
