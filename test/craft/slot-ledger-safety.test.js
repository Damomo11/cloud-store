'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const { BotTaskPool } = require('../../src/taskPool')
const Warehouse = require('../../src/warehouse')
const ItemCatalog = require('../../src/itemCatalog')
const { EventEmitter } = require('node:events')
const { DEFAULT_CONFIG } = require('../../src/config')
const owner = { uuid: 'alice', username: 'Alice' }
const material = { itemKey: 'audit:planks', itemId: 'minecraft:oak_planks', displayName: '橡木木板', nbtJson: '', metaJson: '' }
const output = { itemKey: 'audit:sticks', itemId: 'minecraft:stick', displayName: '木棍', nbtJson: '', metaJson: '' }
const other = { itemKey: 'audit:diamond', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'minecraft:barrel' }
const qty = (item, amount) => ({ ...item, amount })

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  db.upsertChest(chest)
  return { db, config, ledger: new CraftLedger(db) }
}

function seed (db, item, amount, slot = 0, who = owner.uuid) {
  db.replaceChestSlots(chest.chestId, [...db.listChestSlots()
    .filter(row => row.chestId === chest.chestId && Number.isInteger(row.slot) && row.slot !== slot)
    .map(row => ({ ...db.getItemByKey(row.itemKey), ...row })), { ...item, slot, amount }], { owner: who })
}

function begin (f, allocations, extra = {}) {
  return f.ledger.begin({ id: 'craft:audit', botId: 'bot-a', owner, actor: 'Alice', target: {}, allocations,
    data: { held: [], pending: null, stepIndex: 0, physicalTotals: f.db.getLedgerTotals(),
      boxReservations: f.ledger.boxReservations(allocations), ...extra } })
}

test('loose inputs confirm correctly with physical slot ledger movements', () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    let op = begin(f, [qty(material, 2)])
    f.db.replaceChestSlots(chest.chestId, [], { cause: 'craft', takeKeys: [material.itemKey] })
    op = f.ledger.checkpoint(op.id, 'crafting', { ...op.data, held: [qty(material, 2)],
      pending: { stepId: '0:0+1', before: [qty(material, 2)], expectedConsumed: [qty(material, 2)], expectedProduced: [qty(output, 4)] } })
    f.ledger.confirm(op.id, '0:0+1', [qty(material, 2)], [qty(output, 4)], { ...op.data, held: [qty(output, 4)] })
    assert.deepEqual(f.ledger.listCraftReservations(op.id).map(x => [x.itemKey, x.amount]), [[output.itemKey, 4]])
    assert.equal(f.db.getBalance(owner.uuid, material.itemKey), 0)
  } finally { f.db.close() }
})

test('a confirmed craft source-box extraction must reserve its extracted inputs', () => {
  const f = fixture()
  const source = { itemKey: 'audit:box-full', itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{}' }
  const shell = { ...source, itemKey: 'audit:box-remaining' }
  try {
    seed(f.db, source, 1)
    let op = begin(f, [{ ...qty(material, 2), ownerUuid: owner.uuid, withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: source.itemKey, sourceBoxCount: 1, reservationItemKey: source.itemKey, reservationAmount: 1 }])
    f.db.replaceChestSlots(chest.chestId, [], { cause: 'craft', takeKeys: [source.itemKey] })
    seed(f.db, shell, 1)
    f.db.applyShulkerExtraction(owner.uuid, source.itemKey, shell, [qty(material, 2)], owner.username, 'audit confirmed extraction',
      { reservationId: op.id, sourceBox: true })
    op = f.ledger.get(op.id)
    op = f.ledger.checkpoint(op.id, 'crafting', { ...op.data, held: [qty(material, 2)],
      pending: { stepId: '0:0+1', before: [qty(material, 2)], expectedConsumed: [qty(material, 2)], expectedProduced: [qty(output, 4)] } })
    assert.doesNotThrow(() => f.ledger.confirm(op.id, '0:0+1', [qty(material, 2)], [qty(output, 4)],
      { ...op.data, held: [qty(output, 4)] }))
  } finally { f.db.close() }
})

test('returned craft outputs remain reserved while return verification is pending', () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    let op = begin(f, [qty(material, 2)])
    f.db.replaceChestSlots(chest.chestId, [], { cause: 'craft', takeKeys: [material.itemKey] })
    op = f.ledger.checkpoint(op.id, 'crafting', { ...op.data, held: [qty(material, 2)],
      pending: { stepId: '0:0+1', before: [qty(material, 2)], expectedConsumed: [qty(material, 2)], expectedProduced: [qty(output, 4)] } })
    op = f.ledger.confirm(op.id, '0:0+1', [qty(material, 2)], [qty(output, 4)], { ...op.data, held: [qty(output, 4)] })
    // depositAllPossible refreshes the physical slot, then awaits verifyCraftContainer.
    // CraftController.store has not yet checkpointed the now-empty backpack.
    seed(f.db, output, 4)
    const available = f.db.getOwnerItemsByItemKey(owner.uuid, output.itemKey)
    assert.equal(available.length, 0)
    assert.throws(() => f.db.reserveInventory('withdraw:other-bot', [{ ownerUuid: owner.uuid, ...qty(output, 4) }]), /库存已被其他任务占用/)
  } finally { f.db.close() }
})

test('a running exclusive recovery prevents an ordinary task from entering the warehouse', async () => {
  const pool = new BotTaskPool()
  const events = []
  const mkWorker = botId => ({ botId, ready: true, bot: { username: botId },
    runExclusive: async (_username, _type, fn) => fn(), handleCommandError: (_u, e) => { throw e } })
  const a = mkWorker('bot-a')
  const b = mkWorker('bot-b')
  pool.register(a)
  pool.register(b)
  let release, started
  const held = new Promise(resolve => { release = resolve })
  const running = new Promise(resolve => { started = resolve })
  const recovery = pool.enqueue({ username: 'Alice', type: 'craft_recovery', stickyWorker: a, exclusive: true,
    run: async () => { events.push('recovery-start'); started(); await held; events.push('recovery-end') } })
  await running
  const ordinary = pool.enqueue({ username: 'Bob', type: 'withdraw', stickyWorker: b,
    run: async () => { events.push('ordinary-start') } })
  await new Promise(resolve => setImmediate(resolve))
  const enteredBeforeRelease = events.includes('ordinary-start')
  release()
  await Promise.all([recovery, ordinary])
  assert.deepEqual(events, ['recovery-start', 'recovery-end', 'ordinary-start'])
  assert.equal(enteredBeforeRelease, false)
})

test('safe recovery is not rejected by an unrelated completed deposit on another bot', async () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    let op = begin(f, [qty(material, 2)])
    op = f.ledger.checkpoint(op.id, 'withdrawing', { ...op.data })
    const bot = { inventory: { items: () => [], slots: Array(46).fill(null), selectedItem: null }, currentWindow: null }
    const controller = new CraftController({ db: f.db, ledger: f.ledger, config: f.config, bot, botId: 'bot-a',
      catalog: { aggregatePrismarineItems: x => x },
      executor: {}, warehouse: { goHomeIfAway: async () => {},
        depositAllPossible: async () => ({ deposited: [], leftover: [] }) } })
    // All of A's inputs are unchanged. B completed an unrelated diamond deposit
    // since A's global recovery baseline was taken; physical and ledger agree.
    seed(f.db, other, 1, 1, 'bob')
    await assert.doesNotReject(() => controller.recoverLocked(() => {}))
  } finally { f.db.close() }
})

test('unchanged recovery succeeds when unrelated storage has not changed', async () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    const op = begin(f, [qty(material, 2)])
    f.ledger.checkpoint(op.id, 'withdrawing', { ...op.data })
    const controller = new CraftController({ db: f.db, ledger: f.ledger, config: f.config,
      bot: { inventory: { items: () => [], slots: Array(46).fill(null), selectedItem: null }, currentWindow: null },
      botId: 'bot-a', catalog: { aggregatePrismarineItems: x => x }, executor: {},
      warehouse: { goHomeIfAway: async () => {}, depositAllPossible: async () => ({ deposited: [], leftover: [] }) } })
    const result = await controller.recoverLocked(() => {})
    assert.equal(result.status, 'recovered')
  } finally { f.db.close() }
})

test('craft revalidates the slot owner after waiting or walking to its source chest', async () => {
  const f = serverWithdrawalFixture()
  try {
    f.warehouse.containerRouteResolver = () => () => ({ status: 'ready', position: { x: 0, y: 64, z: 0 }, distance: 0 })
    const key = f.catalog.fromPrismarineItem(f.server.chest).itemKey
    f.db.transferSlots(f.db.momoOwner, 'alice', key, { slots: [{ ...f.chest, slot: 0, amount: 4 }] })
    const liveLedger = new CraftLedger(f.db)
    liveLedger.begin({ id: 'craft:owner-race', botId: f.warehouse.botId, owner, actor: owner.username,
      allocations: [{ ...f.catalog.fromPrismarineItem(f.server.chest), ownerUuid: 'alice', amount: 4 }],
      data: { held: [], pending: null, stepIndex: 0, physicalTotals: f.db.getLedgerTotals() } })
    const initialWait = f.warehouse.waitBarrelLeaseRelease.bind(f.warehouse)
    let changed = false
    f.warehouse.waitBarrelLeaseRelease = async chestId => {
      await initialWait(chestId)
      if (!changed) {
        // Simulate an external ledger edit. The admin API now protects this reservation.
        assert.throws(() => f.db.transferSlots('alice', 'bob', key, { slots: [{ ...f.chest, slot: 0, amount: 4 }] }), /预留/)
        f.db.db.prepare("UPDATE slot_ledger SET owner_uuid='bob' WHERE chest_id=? AND slot=0").run(f.chest.chestId)
        changed = true
      }
    }
    let error
    try {
      await f.warehouse.withdrawCraftBatchAllocationsLocked([{ ...f.catalog.fromPrismarineItem(f.server.chest),
        ownerUuid: 'alice', amount: 4 }], { requireServerEvidence: true, operationId: 'craft:owner-race' })
    } catch (cause) { error = cause }
    if (error) assert.match(error.message, /实物与记录不一致/)
    assert.equal(changed, true, 'race injection reached')
    assert.equal(f.withdrawals(), 0, 'must not click a source slot now owned by Bob')
  } finally { f.close() }
})

test('numeric and explicit slot transfers both reject an unconfirmed craft click', () => {
  const f = fixture()
  try {
    seed(f.db, material, 4)
    f.db.markSlotLedgerPending(chest.chestId, { cause: 'craft', takeKeys: [material.itemKey] }, 'bot-a')
    assert.throws(() => f.db.transferBalance('alice', 'bob', material.itemKey, 4), /未确认/)
    assert.throws(() => f.db.transferSlots('alice', 'bob', material.itemKey,
      { slots: [{ ...chest, slot: 0, amount: 4 }] }), /未确认/)
    assert.equal(f.db.getBalance('alice', material.itemKey), 4)
    assert.equal(f.db.getBalance('bob', material.itemKey), 0)
  } finally { f.db.close() }
})

test('a failed boxed extraction commit rolls back all reservations and baselines', () => {
  const f = fixture()
  const source = { ...material, itemKey: 'box:full', itemId: 'minecraft:shulker_box' }
  const shell = { ...source, itemKey: 'box:remaining' }
  try {
    seed(f.db, source, 1)
    const op = begin(f, [{ ...qty(material, 2), withdrawMode: 'shulker_extract', sourceShulkerItemKey: source.itemKey,
      sourceBoxCount: 1, reservationItemKey: source.itemKey, reservationAmount: 1 }])
    const rows = f.ledger.listCraftReservations(op.id)
    f.db.addTransaction = () => { throw new Error('audit unavailable') }
    assert.throws(() => f.db.applyShulkerExtraction('alice', source.itemKey, shell, [qty(material, 2)], '', '',
      { reservationId: op.id, sourceBox: true }), /audit unavailable/)
    assert.deepEqual(f.ledger.get(op.id), op)
    assert.deepEqual(f.ledger.listCraftReservations(op.id), rows)
    assert.equal(f.db.getItemByKey(shell.itemKey), null)
    assert.equal(f.db.getBalance('alice', source.itemKey), 1)
  } finally { f.db.close() }
})

test('partial returns retain their full reservation after interruption and release only on completion', () => {
  const f = fixture()
  try {
    seed(f.db, output, 8)
    let op = begin(f, [qty(output, 8)])
    f.db.replaceChestSlots(chest.chestId, [], { cause: 'craft', takeKeys: [output.itemKey] })
    op = f.ledger.checkpoint(op.id, 'storing', { ...op.data, held: [qty(output, 8)] })
    seed(f.db, output, 4)
    op = f.ledger.markRecovery(op.id, 'return interrupted', { ...op.data, held: [qty(output, 4)], recoveryPhase: 'storing' })
    assert.throws(() => f.db.reserveInventory('other', [{ ownerUuid: 'alice', ...qty(output, 1) }]), /库存已被其他任务占用/)
    seed(f.db, output, 8)
    op = f.ledger.checkpoint(op.id, 'ready', { ...op.data, held: [], pending: null })
    assert.equal(op.data.returning, undefined)
    assert.equal(f.db.getOwnerItemsByItemKey('alice', output.itemKey).length, 0)
    f.ledger.finish(op.id, 'failed', 'safely returned')
    assert.equal(f.db.getOwnerItemsByItemKey('alice', output.itemKey)[0].amount, 8)
  } finally { f.db.close() }
})

test('recovery still rejects a change to its own exact source identity', async () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    const op = begin(f, [qty(material, 2)])
    f.ledger.checkpoint(op.id, 'withdrawing', { ...op.data })
    seed(f.db, material, 1)
    seed(f.db, other, 1, 1, 'bob')
    const controller = new CraftController({ db: f.db, ledger: f.ledger, config: f.config,
      bot: { inventory: { items: () => [], slots: Array(46).fill(null) }, currentWindow: null },
      botId: 'bot-a', catalog: { aggregatePrismarineItems: x => x }, executor: {},
      warehouse: { goHomeIfAway: async () => {}, depositAllPossible: async () => ({ deposited: [] }) } })
    await assert.rejects(() => controller.recoverLocked(() => {}), error => error.recoveryMismatch === true)
    assert.equal(f.ledger.pending('bot-a').length, 1)
    assert.equal(f.db.getBalance('bob', other.itemKey), 1)
  } finally { f.db.close() }
})

test('recovery proves one exact conversion despite an unrelated completed deposit', async () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    let op = begin(f, [qty(material, 2)])
    f.db.replaceChestSlots(chest.chestId, [], { cause: 'craft', takeKeys: [material.itemKey] })
    op = f.ledger.checkpoint(op.id, 'crafting', { ...op.data, held: [qty(material, 2)],
      physicalTotals: [qty(material, 2)], pending: { stepId: '0:0+1', before: [qty(material, 2)],
        expectedConsumed: [qty(material, 2)], expectedProduced: [qty(output, 4)] } })
    seed(f.db, other, 1, 1, 'bob')
    let inventory = [qty(output, 4)]
    const controller = new CraftController({ db: f.db, ledger: f.ledger, config: f.config,
      bot: { inventory: { items: () => inventory, slots: Array(46).fill(null) }, currentWindow: null },
      botId: 'bot-a', catalog: { aggregatePrismarineItems: x => x }, executor: {},
      warehouse: { goHomeIfAway: async () => {}, depositAllPossible: async () => {
        seed(f.db, output, 4)
        inventory = []
        return { deposited: [qty(output, 4)] }
      } } })
    const result = await controller.recoverLocked(() => {})
    assert.equal(result.status, 'recovered')
    assert.equal(f.db.getBalance('alice', material.itemKey), 0)
    assert.equal(f.db.getBalance('alice', output.itemKey), 4)
    assert.equal(f.db.getBalance('bob', other.itemKey), 1)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM craft_batches').get().n, 1)
  } finally { f.db.close() }
})

test('scoped recovery fallback does not deduct another owner or an unrelated unlocated claim', () => {
  const f = fixture()
  try {
    seed(f.db, material, 2)
    const op = begin(f, [qty(material, 2)])
    f.db.addBalanceItems('bob', [qty(material, 5), qty(other, 7)])
    const result = f.db.reconcileRecoveryDeltaToMomo([qty(material, 2)], [], op.id,
      { itemKeys: [material.itemKey], ownerUuid: 'alice' })
    assert.equal(f.db.getBalance('bob', material.itemKey), 5)
    assert.equal(f.db.getBalance('bob', other.itemKey), 7)
    assert.equal(result.deductedUnlocated.length, 0)
    assert.equal(result.unresolved.some(item => item.itemKey === other.itemKey), false)
    assert.throws(() => f.db.reconcileRecoveryDeltaToMomo([], [], op.id,
      { itemKeys: [material.itemKey], ownerUuid: 'bob' }), /owner does not match/)
  } finally { f.db.close() }
})

test('craft rechecks ownership after a slot-lease wait and server window reopen', async () => {
  const f = serverWithdrawalFixture()
  try {
    f.warehouse.containerRouteResolver = () => () => ({ status: 'ready', distance: 0, position: chest })
    const key = f.catalog.fromPrismarineItem(f.server.chest).itemKey
    f.db.transferSlots(f.db.momoOwner, 'alice', key, { slots: [{ ...chest, slot: 0, amount: 4 }] })
    let changed = false
    f.warehouse.waitBarrelSlotsFree = async () => {
      if (changed) return false
      changed = true
      f.db.transferBalance('alice', 'bob', key, 4)
      return true
    }
    const result = await f.warehouse.withdrawCraftBatchAllocationsLocked([
      { ...f.catalog.fromPrismarineItem(f.server.chest), ownerUuid: 'alice', amount: 4 }
    ], { requireServerEvidence: true, operationId: 'craft:reopen' })
    assert.equal(changed, true)
    assert.equal(f.withdrawals(), 0)
    assert.equal(result.missing[0].amount, 4)
    assert.equal(f.db.getBalance('bob', key), 4)
  } finally { f.close() }
})

test('a waiting exclusive request does not starve ordinary work on a healthy bot', async () => {
  const pool = new BotTaskPool()
  const worker = { botId: 'healthy', ready: true, bot: { username: 'Healthy' },
    runExclusive: async (_user, _type, fn) => fn(), handleCommandError: (_u, e) => { throw e } }
  pool.register(worker)
  const recovery = pool.enqueue({ type: 'craft_recovery', exclusive: true,
    stickyWorker: { botId: 'offline' }, run: () => { throw new Error('offline recovery must not start') } })
  const ordinary = pool.enqueue({ type: 'withdraw', run: () => 'completed' })
  assert.equal(await ordinary, 'completed')
  assert.equal(pool.queue.length, 1)
  pool.cancelQueuedCraftRecovery('offline')
  assert.equal(await recovery, null)
})

test('a legacy interrupted-return journal keeps landed outputs reserved', () => {
  const f = fixture()
  try {
    seed(f.db, output, 8)
    const op = begin(f, [qty(output, 8)])
    f.db.db.prepare("UPDATE craft_operations SET phase='recovery_required', data_json=? WHERE id=?")
      .run(JSON.stringify({ ...op.data, held: [qty(output, 4)], recoveryPhase: 'storing' }), op.id)
    assert.throws(() => f.db.reserveInventory('other', [{ ownerUuid: 'alice', ...qty(output, 1) }]), /库存已被其他任务占用/)
  } finally { f.db.close() }
})

function serverWithdrawalFixture () {
  const f = fixture()
  const catalog = new ItemCatalog(f.config.server.version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const Item = require('prismarine-item')(catalog.mcData)
  const windows = require('prismarine-windows')(f.config.server.version)
  const make = () => new Item(catalog.mcData.itemsByName.stick.id, 4)
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.username = 'AuditBot'
  bot.inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  bot.closeWindow = window => window.close()
  const server = { chest: make(), player: null }
  seed(f.db, catalog.fromPrismarineItem(server.chest), 4, 0, f.db.momoOwner)
  const warehouse = new Warehouse(bot, f.db, catalog, f.config)
  let opens = 0, withdrawals = 0
  warehouse.tryWithdrawExactFrom = async window => {
    withdrawals++
    window.updateSlot(0, null)
    window.updateSlot(window.inventoryStart, make())
    server.chest = null
    server.player = make()
    return 4
  }
  warehouse.openContainerAt = async () => {
    const window = windows.createWindow(++opens, 'minecraft:generic_9x3', 'Barrel')
    window.updateSlot(0, server.chest)
    window.updateSlot(window.inventoryStart, server.player)
    window.close = () => {
      for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
        bot.inventory.updateSlot(slot - window.inventoryStart + 9, window.slots[slot])
      }
      bot.currentWindow = null
    }
    bot.currentWindow = window
    bot._client.emit('open_window', { windowId: window.id })
    bot._client.emit('window_items', { windowId: window.id, items: window.slots.map(item => Item.toNotch(item)), carriedItem: Item.toNotch(null) })
    return window
  }
  return { ...f, warehouse, catalog, server, chest, bot, withdrawals: () => withdrawals, close: () => f.db.close() }
}

test('a craft protects its sources and pending conversion while unrelated inventory still reconciles', t => {
  const f = fixture()
  t.after(() => f.db.close())
  seed(f.db, material, 2)
  f.db.addBalanceItems('bob', [qty(other, 5)])
  f.db.upsertItem(output)
  const op = begin(f, [qty(material, 2)])
  const pending = { before: [qty(material, 2)], expectedConsumed: [qty(material, 2)], expectedProduced: [{ itemId: output.itemId, amount: 4 }] }
  f.ledger.checkpoint(op.id, 'crafting', { ...op.data, held: [qty(material, 2)], pending })
  f.db.beginShulkerRepackRecovery('bot-a', { ownerUuid: 'alice', oldBoxItemKey: 'box:source',
    targetItem: material, beforeAmount: 2, requestedAmount: 1, reservationContext: { reservationId: op.id } })
  assert.deepEqual([...f.db.pendingCraftReconciliationKeys()].sort(), ['box:source', material.itemKey, output.itemKey].sort())
  assert.equal(f.db.pendingCraftReconciliationKeys({ excludeOperationId: op.id }).size, 0)
  for (let i = 0; i < 2; i++) f.db.reconcileTotalsToMomo([])
  assert.equal(f.db.getBalance('bob', other.itemKey), 0)
  assert.equal(f.db.getBalance('alice', material.itemKey), 2)
  assert.equal(f.db.db.prepare("SELECT amount FROM inventory_mismatches WHERE owner_uuid='bob' AND kind='missing'").get().amount, 5)
})

test('an unreadable active craft journal blocks reconciliation with its order id', t => {
  const f = fixture()
  t.after(() => f.db.close())
  seed(f.db, material, 2)
  const op = begin(f, [qty(material, 2)])
  f.db.db.prepare('UPDATE craft_operations SET data_json=? WHERE id=?').run('{broken', op.id)
  assert.throws(() => f.db.reconcileTotalsToMomo([]), /craft:audit/)
  assert.equal(f.db.getBalance('alice', material.itemKey), 2)
})
