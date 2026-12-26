const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const ItemCatalog = require('../../src/itemCatalog')
const { isPlainCraftInput } = require('../../src/craft/ingredients')
const Service = require('../../src/service')
const { DEFAULT_CONFIG } = require('../../src/config')

const owner = { uuid: 'alice', username: 'Alice', scope: 'personal', vaultName: '' }
const catalog = new ItemCatalog(DEFAULT_CONFIG.server.version, {}, DEFAULT_CONFIG.language)
const plank = { itemKey: 'oak|plain', itemId: 'minecraft:oak_planks', displayName: '橡木木板', nbtJson: '', metaJson: '' }
const named = { ...plank, itemKey: 'oak|named', nbtJson: '{"name":"souvenir"}' }
const stick = { itemKey: 'stick|plain', itemId: 'minecraft:stick', displayName: '木棍', nbtJson: '', metaJson: '' }
const boxedPlank = {
  itemKey: 'box|oak',
  itemId: 'minecraft:shulker_box',
  displayName: '潜影盒',
  nbtJson: '',
  metaJson: '{}'
}
const boxedDiamond = {
  itemKey: 'diamond|plain',
  itemId: 'minecraft:diamond',
  displayName: '钻石',
  nbtJson: '',
  metaJson: ''
}
const qty = (item, amount) => ({ ...item, amount })

// 格子账下余额跟着实物走：合成单只动预留，取料和回库是实物搬运。
// 库存放主人名下的一个木桶格里，登记入口和线上 Warehouse 一样是 replaceChestSlots。
function barrel (db) {
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const stored = new Map()
  return (ownerUuid, items, context = {}) => {
    for (const item of items) {
      if (!stored.has(item.itemKey)) stored.set(item.itemKey, { ...db.getItemByKey(item.itemKey), ...item, slot: stored.size })
      stored.get(item.itemKey).amount = item.amount
    }
    return db.replaceChestSlots(chest.chestId,
      [...stored.values()].filter(item => item.amount > 0),
      { cause: 'deposit', owner: ownerUuid, ...context })
  }
}

function fixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-craft-ledger-'))
  const dbPath = path.join(directory, 'store.sqlite')
  const db = new StoreDb(dbPath, structuredClone(DEFAULT_CONFIG))
  const ledger = new CraftLedger(db)
  const store = barrel(db)
  store(owner.uuid, [qty(plank, 8), qty(named, 3)])
  return { db, dbPath, ledger, store, close () { if (db.db.open) db.close(); fs.rmSync(directory, { recursive: true, force: true }) } }
}

function input (overrides = {}) {
  return { id: 'craft:1', botId: 'bot-a', owner, actor: 'Alice', target: { itemId: stick.itemId, amount: 8 },
    allocations: [qty(plank, 4)], data: { held: [], pending: null, stepIndex: 0, plan: { steps: 2 } }, ...overrides }
}

function prepare (f, stepId = 'step-1', before = [qty(plank, 4)], consumed = [qty(plank, 2)], produced = [qty(stick, 4)]) {
  return f.ledger.checkpoint('craft:1', 'crafting', { ...f.ledger.get('craft:1').data, held: before,
    pending: { stepId, before, expectedConsumed: consumed, expectedProduced: produced.map(({ itemId, amount }) => ({ itemId, amount })) } })
}

const stepData = () => ({ held: [qty(plank, 2), qty(stick, 4)], pending: null, stepIndex: 1 })
const confirm = f => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], stepData())

test('held-only checkpoints retain the ledger paired with the physical baseline until a fresh read', () => {
  const f = fixture()
  try {
    let op = f.ledger.begin(input({ data: { held: [], pending: null, physicalTotals: [qty(plank, 8), qty(named, 3)] } }))
    const baseline = op.data.physicalLedgerTotals
    f.store(owner.uuid, [qty(plank, 4)], { cause: 'withdraw', takes: [{ slot: 0, ownerUuid: owner.uuid, itemKey: plank.itemKey, amount: 4 }] })
    op = f.ledger.markRecovery(op.id, 'interrupted', { ...op.data, held: [qty(plank, 4)] })
    assert.deepEqual(op.data.physicalLedgerTotals, baseline)
    const fresh = [qty(plank, 8), qty(named, 3)]
    Object.defineProperty(fresh, 'peerMoves', { value: {} })
    op = f.ledger.checkpoint(op.id, 'withdrawing', { ...op.data, physicalTotals: fresh })
    assert.deepEqual(op.data.physicalLedgerTotals, f.db.getLedgerTotals())
    assert.notDeepEqual(op.data.physicalLedgerTotals, baseline)
  } finally { f.close() }
})

function controllerFor (ledger) {
  return Object.assign(Object.create(CraftController.prototype), { ledger, catalog, assertCleanInventory () {} })
}

test('vanilla ID aliases never supply a recipe in service previews, split planning or mixed source boxes', () => {
  const iron = { itemId: 'minecraft:iron_ingot', itemKey: 'iron', amount: 49, nbtJson: 'null', metaJson: '{"metadata":null,"components":null}' }
  const tea = { ...iron, amount: 8, itemKey: 'tea', metaJson: '{"components":[{"data":{"craftengine:id":"tsl:ice_red_tea"}}]}' }
  const boxed = { ...tea, withdrawMode: 'shulker_extract', sourceShulkerItemKey: 'box', sourceContainedAmountPerBox: 8 }
  const db = { getCraftAvailableRows: () => [tea, boxed, iron] }
  const service = Object.assign(Object.create(Service.prototype), { db })
  const controller = controllerFor(db)
  assert.deepEqual(service.availableCraftStock('alice'), { iron_ingot: 49 })
  assert.deepEqual(controller.availableStock('alice'), { iron_ingot: 49 })
  assert.deepEqual(controller.allocate([{ name: 'iron_ingot', quantity: 8 }], db.getCraftAvailableRows()), [qty(iron, 8)])
  assert.throws(() => controller.allocate([{ name: 'iron_ingot', quantity: 50 }], db.getCraftAvailableRows()), /不足/)
  assert.equal(isPlainCraftInput({ ...iron, metaJson: '{"components":[],"metadata":0}', sourceShulkerMetaJson: tea.metaJson }), true)
  for (const row of [named, tea, boxed, { metaJson: '{' }, { metaJson: '{"removeComponents":["foo"]}' }]) assert.equal(isPlainCraftInput(row), false)
})

test('legacy reservations replace only the remaining deficit from this owner without changing balances or cursor', () => {
  const f = fixture()
  try {
    const controller = controllerFor(f.ledger)
    const progress = { stepIndex: 1, nextTrigger: 757 }
    const op = f.ledger.begin(input({ allocations: [qty(named, 3), qty(plank, 1)], data: { progress, held: [], pending: null } }))
    const step = { inputs: [{ names: ['oak_planks'], count: 1 }] }
    const repaired = controller.inputsForStep(op, step, 4)
    assert.deepEqual(repaired.operation.data.progress, progress)
    assert.deepEqual(repaired.rows.map(row => [row.itemKey, row.amount]), [[plank.itemKey, 4]])
    assert.equal(f.db.getBalance(owner.uuid, named.itemKey), 3)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.ledger.listCraftReservations(op.id).length, 1)
    assert.equal(controller.inputsForStep(repaired.operation, step, 4).rows[0].amount, 4)
    prepare(f)
    assert.throws(() => f.ledger.replaceCraftInputs(op.id, [], [qty(plank, 1)]), /尚未确认回仓/)
    assert.equal(f.ledger.listCraftReservations(op.id)[0].amount, 4)
  } finally { f.close() }
})

test('lack of ordinary equivalents after return closes only the original reservation', () => {
  const f = fixture()
  try {
    f.ledger.begin(input({ id: 'craft:other', botId: 'busy', allocations: [qty(plank, 8)] }))
    const op = f.ledger.begin(input({ allocations: [qty(named, 3)] }))
    const step = { inputs: [{ names: ['oak_planks'], count: 1 }] }
    assert.throws(() => controllerFor(f.ledger).inputsForStep(op, step, 3), /缺普通原料 橡木木板 ×3/)
    assert.equal(f.ledger.get(op.id).state, 'failed')
    assert.deepEqual(f.ledger.listCraftReservations(op.id), [])
    assert.equal(f.ledger.listCraftReservations('craft:other')[0].amount, 8)
    assert.equal(f.db.getBalance(owner.uuid, named.itemKey), 3)
  } finally { f.close() }
})

test('committed batches follow the group when a worker finishes or a recovery takes over', () => {
  const f = fixture()
  try {
    const op = f.ledger.begin(input())
    prepare(f)
    confirm(f)
    assert.equal(f.db.craftTaskProgress(op.id, 'alice').confirmedBatches, 1)
    assert.equal(f.db.craftTaskProgress(op.id, 'Bob'), null)
    f.db.db.exec(`INSERT INTO craft_groups(id, actor, receiver, owner_json, item, quantity)
      VALUES ('group1','Alice','bot-a','{}','stick',12);
      INSERT INTO craft_parts(id,group_id,command_json,allocations_json,state,produced)
      VALUES ('craft:1','group1','{}','[]','running',0), ('craft:2','group1','{}','[]','completed',4)`)
    assert.deepEqual(f.db.craftTaskProgress(op.id, 'Alice'), {
      operationId: 'group1', itemId: 'minecraft:stick', ownerUuid: owner.uuid, confirmedBatches: 1, batchIndex: 1, stored: 4
    })
  } finally { f.close() }
})

test('begin reserves the exact owner and itemKey without changing balances', () => {
  const f = fixture()
  try {
    f.db.addBalanceItems('vault:team', [qty(plank, 6)])
    const op = f.ledger.begin(input())
    assert.equal(op.state, 'running')
    assert.equal(op.phase, 'ready')
    assert.deepEqual(op.owner, owner)
    assert.deepEqual(op.data, input().data)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, plank.itemKey)[0].amount, 4)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, named.itemKey)[0].amount, 3)
    assert.equal(f.db.getOwnerItemsByItemKey('vault:team', plank.itemKey)[0].amount, 6)
    assert.equal(f.ledger.pending('bot-a').length, 1)
    assert.equal(f.ledger.pending('bot-b').length, 0)
  } finally { f.close() }
})

test('begin reserves the source shulker box for a boxed craft allocation', () => {
  const f = fixture()
  try {
    f.db.addBalanceItems(owner.uuid, [qty(boxedPlank, 1)])
    const op = f.ledger.begin(input({
      allocations: [{
        ...qty(boxedDiamond, 4),
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: boxedPlank.itemKey,
        sourceBoxCount: 1,
        reservationItemKey: boxedPlank.itemKey,
        reservationAmount: 1
      }]
    }))

    assert.equal(op.state, 'running')
    assert.equal(f.db.getBalance(owner.uuid, boxedPlank.itemKey), 1)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?').all('craft:1'),
      [{ itemKey: boxedPlank.itemKey, amount: 1 }]
    )
  } finally { f.close() }
})

test('confirmed shulker repack transfers the craft reservation to extracted materials', () => {
  const f = fixture()
  const remainingBox = { ...boxedPlank, itemKey: 'box|oak-remaining', metaJson: '{"contents":56}' }
  try {
    f.db.addBalanceItems(owner.uuid, [qty(boxedPlank, 1)])
    f.ledger.begin(input({
      allocations: [{
        ...qty(stick, 4),
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: boxedPlank.itemKey,
        sourceBoxCount: 1,
        reservationItemKey: boxedPlank.itemKey,
        reservationAmount: 1
      }]
    }))
    const initial = f.ledger.get('craft:1')
    f.ledger.checkpoint(initial.id, 'withdrawing', { ...initial.data,
      boxReservations: [{ itemKey: boxedPlank.itemKey, amount: 1 }] })
    f.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: owner.uuid,
      ownerUsername: owner.username,
      oldBoxItemKey: boxedPlank.itemKey,
      sourceChestId: 'chest-a',
      targetItem: stick,
      beforeAmount: 60,
      requestedAmount: 4,
      reservationContext: { reservationId: 'craft:1', sourceBox: true }
    })
    f.db.markShulkerRepackPhysicalChange('bot-a', remainingBox, [qty(stick, 4)])
    const balances = f.db.getOwnerBalances(owner.uuid)

    f.db.transactionContext.run({ botId: 'bot-a' }, () => f.db.commitShulkerRepackRecovery('bot-a'))

    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key').all('craft:1'),
      [{ itemKey: remainingBox.itemKey, amount: 1 }, { itemKey: stick.itemKey, amount: 4 }]
    )
    // 余额跟着实物搬运走，拆盒提交只整理预留：拆出来的东西在机器人手上，有预留、没有余额。
    assert.deepEqual(f.db.getOwnerBalances(owner.uuid), balances)
    assert.equal(f.db.getBalance(owner.uuid, stick.itemKey), 0)

    const operation = f.ledger.get('craft:1')
    f.ledger.checkpoint('craft:1', 'crafting', {
      ...operation.data,
      held: [qty(stick, 4)],
      pending: {
        stepId: 'boxed-step',
        before: [qty(stick, 4)],
        expectedConsumed: [qty(stick, 4)],
        expectedProduced: [qty(plank, 4)]
      }
    })
    f.ledger.confirm('craft:1', 'boxed-step', [qty(stick, 4)], [qty(plank, 4)], {
      held: [qty(plank, 4)],
      pending: null,
      stepIndex: 1
    })
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key').all('craft:1'),
      [{ itemKey: remainingBox.itemKey, amount: 1 }, { itemKey: plank.itemKey, amount: 4 }]
    )
  } finally { f.close() }
})

test('confirmed shulker repack moves the craft source-box ledger and baselines to the new box', () => {
  const f = fixture()
  const remainingBox = { ...boxedPlank, itemKey: 'box|oak-remaining', metaJson: '{"contents":56}' }
  try {
    f.db.addBalanceItems(owner.uuid, [qty(boxedPlank, 1), qty(plank, 8)])
    const allocations = [{
      ...qty(stick, 4),
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: boxedPlank.itemKey,
      sourceBoxCount: 1,
      reservationItemKey: boxedPlank.itemKey,
      reservationAmount: 1
    }]
    f.ledger.begin(input({
      allocations,
      data: { held: [], pending: null, stepIndex: 0, plan: { steps: 2 },
        physicalTotals: [qty(boxedPlank, 1), qty(plank, 8)], boxReservations: f.ledger.boxReservations(allocations) }
    }))
    f.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: owner.uuid,
      ownerUsername: owner.username,
      oldBoxItemKey: boxedPlank.itemKey,
      sourceChestId: 'chest-a',
      targetItem: stick,
      beforeAmount: 60,
      requestedAmount: 4,
      reservationContext: { reservationId: 'craft:1', sourceBox: true }
    })
    f.db.markShulkerRepackPhysicalChange('bot-a', remainingBox, [qty(stick, 4)])

    f.db.commitShulkerRepackRecovery('bot-a')

    // The remaining shell stays reserved until the order ends, and the extracted
    // inputs stay reserved for the batch that is about to consume them.
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key').all('craft:1'),
      [{ itemKey: remainingBox.itemKey, amount: 1 }, { itemKey: stick.itemKey, amount: 4 }]
    )
    const data = f.ledger.get('craft:1').data
    assert.deepEqual(data.boxReservations, [{ itemKey: remainingBox.itemKey, amount: 1 }])
    // Baselines follow the confirmed box -> shell + inputs change, so a later
    // recovery does not compare against the pre-extraction warehouse.
    assert.deepEqual(Object.fromEntries(data.physicalTotals.map(item => [item.itemKey, item.amount])),
      { [plank.itemKey]: 8, [remainingBox.itemKey]: 1, [stick.itemKey]: 4 })
  } finally { f.close() }
})

test('repack commit for a released craft reservation writes no reservations and leaves balances alone', () => {
  const f = fixture()
  const remainingBox = { ...boxedPlank, itemKey: 'box|oak-released', metaJson: '{"contents":56}' }
  try {
    f.db.addBalanceItems(owner.uuid, [qty(boxedPlank, 1)])
    // Nothing holds `craft:missing` any more: the operation already ended, for
    // example aborted with !合成清空, and released its reservation.
    f.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: owner.uuid,
      ownerUsername: owner.username,
      oldBoxItemKey: boxedPlank.itemKey,
      sourceChestId: 'chest-a',
      targetItem: stick,
      beforeAmount: 60,
      requestedAmount: 4,
      reservationContext: { reservationId: 'craft:missing', sourceBox: true }
    })
    f.db.markShulkerRepackPhysicalChange('bot-a', remainingBox, [qty(stick, 4)])
    const balances = f.db.getOwnerBalances(owner.uuid)

    f.db.commitShulkerRepackRecovery('bot-a')

    // 余额只跟着实物搬运走，提交既不记余额也不写预留。
    assert.deepEqual(f.db.getOwnerBalances(owner.uuid), balances)
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?').all('craft:missing'),
      []
    )
    assert.equal(f.db.getShulkerRepackRecovery('bot-a'), null)
  } finally { f.close() }
})

test('live craft reservation without its source box rolls back the physical balance update', () => {
  const f = fixture()
  const remainingBox = { ...boxedPlank, itemKey: 'box|oak-rollback', metaJson: '{"contents":56}' }
  try {
    f.db.addBalanceItems(owner.uuid, [qty(boxedPlank, 1)])
    // craft:1 is still running and reserves planks, but never reserved this box.
    // Craft extraction always reports its source box; it may not fall back to an
    // unreserved box the way an ordinary withdrawal can.
    f.ledger.begin(input())
    f.db.beginShulkerRepackRecovery('bot-a', {
      ownerUuid: owner.uuid,
      ownerUsername: owner.username,
      oldBoxItemKey: boxedPlank.itemKey,
      sourceChestId: 'chest-a',
      targetItem: stick,
      beforeAmount: 60,
      requestedAmount: 4,
      reservationContext: { reservationId: 'craft:1', sourceBox: true }
    })
    f.db.markShulkerRepackPhysicalChange('bot-a', remainingBox, [qty(stick, 4)])

    assert.throws(() => f.db.commitShulkerRepackRecovery('bot-a'), /reservation|预留/)
    assert.equal(f.db.getBalance(owner.uuid, boxedPlank.itemKey), 1)
    assert.equal(f.db.getBalance(owner.uuid, remainingBox.itemKey), 0)
    assert.equal(f.db.getBalance(owner.uuid, stick.itemKey), 0)
    assert.equal(f.db.getShulkerRepackRecovery('bot-a').state, 'physical_changed')
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?').all('craft:1'),
      [{ itemKey: plank.itemKey, amount: 4 }]
    )
  } finally { f.close() }
})

test('begin checks existing reservations atomically and rejects foreign owner allocations', () => {
  const f = fixture()
  try {
    f.db.reserveInventory('other-task', [{ ...qty(plank, 6), ownerUuid: owner.uuid }])
    assert.throws(() => f.ledger.begin(input()), /占用|available|reservation/i)
    assert.equal(f.ledger.get('craft:1'), null)
    assert.throws(() => f.ledger.begin(input({ allocations: [{ ...qty(named, 1), ownerUuid: 'other' }] })), /owner/i)
  } finally { f.close() }
})

test('begin rolls back earlier reservations when a later allocation cannot be reserved', () => {
  const f = fixture()
  try {
    assert.throws(() => f.ledger.begin(input({ allocations: [qty(plank, 2), qty(named, 4)] })), /占用|available|reservation/i)
    assert.equal(f.ledger.get('craft:1'), null)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, plank.itemKey)[0].amount, 8)
  } finally { f.close() }
})

test('confirm is idempotent and reserves exact output keys until physical return', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    prepare(f)
    const op = confirm(f)
    assert.equal(op.phase, 'storing')
    assert.deepEqual(op.data, { ...stepData(), returning: true })
    // 余额跟着实物搬运走，确认只把预留从原料换到成品；成品还在机器人手上，仓库里没有可取的。
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, stick.itemKey).length, 0)
    assert.deepEqual(f.ledger.listCraftReservations('craft:1').map(row => [row.itemKey, row.amount]),
      [[plank.itemKey, 2], [stick.itemKey, 4]])
    assert.deepEqual(confirm(f), op)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM craft_batches').get().n, 1)
    assert.deepEqual(f.db.db.prepare('SELECT type, deduction_key AS key FROM transactions ORDER BY id').all(), [
      { type: 'craft_consume', key: 'craft:1:step-1:consume' }, { type: 'craft_produce', key: 'craft:1:step-1:produce' }
    ])
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 1)], [qty(stick, 4)], stepData()), /idempot|mismatch/i)
    // 成品回库落地后才有余额；回库收尾前它仍归本单预留，别的任务拿不走。
    f.store(owner.uuid, [qty(stick, 4)], { cause: 'return' })
    f.ledger.checkpoint('craft:1', 'stored', { ...stepData(), held: [] })
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, stick.itemKey).length, 0)
    f.ledger.finish('craft:1', 'complete', 'returned')
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, stick.itemKey)[0].amount, 4)
  } finally { f.close() }
})

test('confirm stores resumable craft progress in the same operation update', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    prepare(f)
    f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], {
      ...stepData(),
      progress: { stepIndex: 0, nextTrigger: 4 }
    })
    assert.deepEqual(f.ledger.getCraftProgress('craft:1'), { stepIndex: 0, nextTrigger: 4 })
    assert.deepEqual(f.ledger.get('craft:1').data.progress, { stepIndex: 0, nextTrigger: 4 })
  } finally { f.close() }
})

test('partial batches settle independently and finishing records one summary', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    prepare(f)
    confirm(f)
    prepare(f, 'step-2', stepData().held)
    f.ledger.confirm('craft:1', 'step-2', [qty(plank, 2)], [qty(stick, 4)], { held: [qty(stick, 8)], pending: null, stepIndex: 2 })
    assert.throws(() => f.ledger.finish('craft:1', 'complete'), /held|pending|return/i)
    f.ledger.checkpoint('craft:1', 'stored', { held: [], pending: null, stepIndex: 2 })
    // 成品回库落地后才记到主人名下。
    f.store(owner.uuid, [qty(stick, 8)], { cause: 'return' })
    assert.equal(f.ledger.finish('craft:1', 'complete', 'returned').state, 'completed')
    assert.equal(f.ledger.pending().length, 0)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, stick.itemKey)[0].amount, 8)
    assert.throws(() => f.ledger.confirm('craft:1', 'late-step', [], [], { held: [], pending: null }), /already completed/i)
    f.ledger.finish('craft:1', 'complete', 'retry')
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'craft'").get().n, 1)
  } finally { f.close() }
})

test('confirm rejects unprepared steps and mismatched snapshots or recipe deltas', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    assert.throws(() => confirm(f), /prepared|pending|phase/i)
    prepare(f)
    assert.throws(() => f.ledger.confirm('craft:1', 'wrong', [qty(plank, 2)], [qty(stick, 4)], stepData()), /pending/i)
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(named, 2)], [qty(stick, 4)], stepData()), /consumed/i)
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 5)], stepData()), /produced/i)
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], { held: [qty(stick, 4)] }), /after|held/i)
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], {
      after: [qty(stick, 8)], held: [qty(stick, 4)]
    }), /after.*held|held.*after/i)
    const op = f.ledger.get('craft:1')
    op.data.pending.before = [qty(plank, 3)]
    f.ledger.checkpoint('craft:1', 'crafting', op.data)
    assert.throws(() => confirm(f), /before/i)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getBalance(owner.uuid, stick.itemKey), 0)
  } finally { f.close() }
})

test('prepared produced itemKeys prevent same itemId variants from being substituted', () => {
  const f = fixture()
  const variantStick = { ...stick, itemKey: 'stick|named', nbtJson: '{"name":"souvenir"}' }
  try {
    f.ledger.begin(input())
    f.ledger.checkpoint('craft:1', 'crafting', { ...f.ledger.get('craft:1').data, held: [qty(plank, 4)],
      pending: { stepId: 'step-1', before: [qty(plank, 4)], expectedConsumed: [qty(plank, 2)], expectedProduced: [qty(stick, 4)] } })
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(variantStick, 4)], {
      held: [qty(variantStick, 4)], pending: null, stepIndex: 1
    }), /produced/i)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getBalance(owner.uuid, variantStick.itemKey), 0)

    const operation = f.ledger.get('craft:1')
    f.ledger.checkpoint('craft:1', 'crafting', { ...operation.data,
      pending: { ...operation.data.pending, expectedProduced: [qty(stick, 2), { itemId: stick.itemId, amount: 2 }] } })
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], stepData()), /all include itemKey/i)
  } finally { f.close() }
})

test('confirm carries the craft operation through the balance transaction context', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    prepare(f)
    const contexts = []
    const upsertItem = f.db.upsertItem.bind(f.db)
    f.db.upsertItem = (...args) => {
      contexts.push(f.db.transactionContext.getStore())
      return upsertItem(...args)
    }
    f.db.transactionContext.run({ botId: 'bot-a', botName: 'Bot A' }, () => confirm(f))
    // 消耗品和成品各写一次物品档案，都带着本单的操作号和机器人身份。
    assert.equal(contexts.length, 2)
    assert.ok(contexts.every(context => context?.craftOperationId === 'craft:1'))
    assert.ok(contexts.every(context => context?.botId === 'bot-a' && context?.botName === 'Bot A'))
  } finally { f.close() }
})

test('confirm cannot consume spare owner balance outside this operation reservation', () => {
  const f = fixture()
  try {
    f.ledger.begin(input({ allocations: [qty(plank, 1)] }))
    prepare(f, 'step-1', [qty(plank, 2)])
    assert.throws(() => f.ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], { held: [qty(stick, 4)] }), /reservation/i)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
  } finally { f.close() }
})

test('SQL failure rolls back balance, reservations, batch and transaction changes', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    prepare(f)
    f.db.db.exec("CREATE TRIGGER fail_craft_output BEFORE INSERT ON transactions WHEN NEW.type = 'craft_produce' BEGIN SELECT RAISE(ABORT, 'test craft failure'); END")
    assert.throws(() => confirm(f), /test craft failure/)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getBalance(owner.uuid, stick.itemKey), 0)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM craft_batches').get().n, 0)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 0)
    assert.equal(f.ledger.get('craft:1').data.pending.stepId, 'step-1')
    assert.equal(f.db.db.prepare('SELECT amount FROM inventory_reservations WHERE reservation_id = ?').get('craft:1').amount, 4)
  } finally { f.close() }
})

test('quantities must remain positive safe integers after grouping duplicate keys', () => {
  const f = fixture()
  try {
    for (const amount of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => f.ledger.begin(input({ allocations: [qty(plank, amount)] })), /integer/i)
    assert.throws(() => f.ledger.begin(input({ allocations: [qty(plank, Number.MAX_SAFE_INTEGER), qty(plank, 1)] })), /integer/i)
    assert.equal(f.ledger.pending().length, 0)
  } finally { f.close() }
})

test('recovery preserves held/pending data and reservation until physical return', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    const prepared = prepare(f)
    // 本批取走 4 个木板是实物搬运，余额随之减少。
    f.store(owner.uuid, [qty(plank, 4)], { cause: 'craft', takeKeys: [plank.itemKey] })
    const op = f.ledger.markRecovery('craft:1', 'connection lost')
    assert.equal(op.phase, 'recovery_required')
    assert.deepEqual(op.data, prepared.data)
    assert.equal(f.ledger.pending().length, 1)
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, plank.itemKey)[0].amount, 4)
    assert.throws(() => f.ledger.finish('craft:1', 'failed'), /held|pending|return/i)
    f.ledger.checkpoint('craft:1', 'stored', { held: [], pending: null })
    // 材料回库落地，余额恢复。
    f.store(owner.uuid, [qty(plank, 8)], { cause: 'return' })
    f.ledger.finish('craft:1', 'failed', 'materials returned')
    assert.equal(f.db.getOwnerItemsByItemKey(owner.uuid, plank.itemKey)[0].amount, 8)
  } finally { f.close() }
})

test('reopen retains pending craft output reservations while releasing ordinary stale reservations', () => {
  const f = fixture()
  let reopened
  try {
    f.ledger.begin(input())
    prepare(f)
    confirm(f)
    f.ledger.markRecovery('craft:1', 'restart')
    f.db.reserveInventory('ordinary-stale', [{ ...qty(named, 1), ownerUuid: owner.uuid }])
    f.db.close()
    reopened = new StoreDb(f.dbPath, structuredClone(DEFAULT_CONFIG))
    const ledger = new CraftLedger(reopened)
    assert.equal(ledger.pending('bot-a').length, 1)
    assert.deepEqual(ledger.get('craft:1').data, { ...stepData(), returning: true })
    assert.equal(reopened.getOwnerItemsByItemKey(owner.uuid, stick.itemKey).length, 0)
    assert.equal(reopened.getOwnerItemsByItemKey(owner.uuid, named.itemKey)[0].amount, 3)
    ledger.confirm('craft:1', 'step-1', [qty(plank, 2)], [qty(stick, 4)], stepData())
    // 成品还在机器人手上：确认不记余额，只保留它的预留，回库前不会被重复结算。
    assert.equal(reopened.getBalance(owner.uuid, stick.itemKey), 0)
    assert.deepEqual(ledger.listCraftReservations('craft:1').map(row => [row.itemKey, row.amount]),
      [[plank.itemKey, 2], [stick.itemKey, 4]])
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM craft_batches').get().n, 1)
  } finally { if (reopened?.db.open) reopened.close(); f.close() }
})

test('corrupt persisted operation data fails closed instead of releasing reservations', () => {
  const f = fixture()
  try {
    f.ledger.begin(input())
    f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?').run('{', 'craft:1')
    assert.throws(() => f.ledger.get('craft:1'), /invalid persisted operation data/i)
    assert.throws(() => f.ledger.finish('craft:1', 'complete'), /invalid persisted operation data/i)
    assert.equal(f.db.db.prepare('SELECT amount FROM inventory_reservations WHERE reservation_id = ?').get('craft:1').amount, 4)
    f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?')
      .run('{"held":"unknown","pending":null,"stepIndex":0}', 'craft:1')
    assert.throws(() => f.ledger.get('craft:1'), /held.*array/i)
  } finally { f.close() }
})

test('pending craft blocks direct identity, warehouse, and inventory clearing mutations', () => {
  const f = fixture()
  try {
    f.db.upsertPlayer('uuid-primary', 'TwinGuy')
    f.db.upsertPlayer('uuid-secondary', 'TwinGuy')
    f.db.createPersonalWarehouse(owner.uuid, owner.username)
    f.db.createCustomWarehouse('TeamVault', owner.uuid, owner.username)
    f.ledger.begin(input())

    const blocked = /合成仍在进行|pending craft/i
    assert.throws(() => f.db.mergePlayerIdentities('uuid-primary', 'uuid-secondary'), blocked)
    assert.throws(() => f.db.renameCustomWarehouse('TeamVault', 'RenamedVault'), blocked)
    assert.throws(() => f.db.deletePersonalWarehouseToMomo(owner.uuid), blocked)
    assert.throws(() => f.db.deleteCustomWarehouseToMomo('TeamVault'), blocked)
    assert.throws(() => f.db.deleteOwnerWarehouseToMomo(owner.uuid, owner.username, 'personal', 'Admin', () => {}), blocked)
    assert.throws(() => f.db.clearInventoryData(), blocked)

    assert.ok(f.db.hasPersonalWarehouse(owner.uuid))
    assert.ok(f.db.getCustomWarehouse('TeamVault'))
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.ledger.pending().length, 1)
  } finally { f.close() }
})

test('pending craft blocks direct catalog item-key canonicalization', () => {
  const f = fixture()
  try {
    f.db.catalog = { canonicalizeStoredItem: value => ({ ...value, itemKey: 'oak|canonical' }) }
    f.ledger.begin(input())
    assert.throws(() => f.db.canonicalizeItemKeys(), /合成仍在进行|pending craft/i)
    assert.equal(f.db.getBalance(owner.uuid, plank.itemKey), 8)
    assert.equal(f.db.getBalance(owner.uuid, 'oak|canonical'), 0)
    assert.equal(f.db.getItemByKey(plank.itemKey).itemKey, plank.itemKey)
  } finally { f.close() }
})

test('startup and explicit offline identity merges wait for pending craft operations', () => {
  const f = fixture()
  f.db.config.server.mergeOfflineIdentities = true
  let reopened
  const mojangUuid = 'eea2e783-d003-468b-a831-33d5185cde5e'
  const offlineUuid = 'b419bf89-1f25-3fd5-bc6a-ede63b0da311'
  try {
    f.db.upsertPlayer(mojangUuid, 'TwinGuy')
    f.db.db.prepare("INSERT INTO players (uuid, username, last_seen_at) VALUES (?, 'TwinGuy', CURRENT_TIMESTAMP)").run(offlineUuid)
    f.db.addBalanceItems(offlineUuid, [qty(plank, 7)])
    f.ledger.begin(input())
    assert.equal(f.db.listOfflineUuidPairsToMerge().length, 1)
    assert.deepEqual(f.db.autoMergeOfflineIdentities(), [])
    assert.equal(f.db.getBalance(offlineUuid, plank.itemKey), 7)

    f.db.close()
    reopened = new StoreDb(f.dbPath, structuredClone(f.db.config))
    const reopenedLedger = new CraftLedger(reopened)
    assert.equal(reopenedLedger.pending().length, 1)
    assert.equal(reopened.db.prepare('SELECT COUNT(*) AS n FROM players WHERE uuid = ?').get(offlineUuid).n, 1)
    assert.equal(reopened.getBalance(offlineUuid, plank.itemKey), 7)
    assert.equal(reopened.getBalance(mojangUuid, plank.itemKey), 0)
  } finally { if (reopened?.db.open) reopened.close(); f.close() }
})

test('legacy complete operations are terminal for pending guards and confirmations', () => {
  const f = fixture()
  try {
    f.ledger.begin(input({ allocations: [] }))
    f.db.db.prepare("UPDATE craft_operations SET state = 'complete', phase = 'complete' WHERE id = ?").run('craft:1')
    assert.equal(f.db.hasPendingCraft(), false)
    assert.deepEqual(f.ledger.pending(), [])
    assert.throws(() => f.ledger.confirm('craft:1', 'late-step', [], [], { held: [], pending: null }), /already complete/i)
    assert.equal(f.db.adjustBalance(owner.uuid, plank.itemKey, 1), 9)
  } finally { f.close() }
})

test('terminal craft transition runs deferred catalog migration after all pending work clears', () => {
  const f = fixture()
  const legacy = { ...plank, itemKey: 'oak|legacy' }
  const canonical = { ...legacy, itemKey: 'oak|canonical' }
  let failMigration = false
  let canonicalizeCalls = 0
  let rebuildCalls = 0
  const catalog = {
    canonicalizeStoredItem: row => {
      canonicalizeCalls++
      if (failMigration) throw new Error('catalog unavailable')
      return row.itemKey === legacy.itemKey ? { ...canonical, amount: row.amount } : row
    }
  }
  try {
    f.db.addBalanceItems(owner.uuid, [qty(legacy, 5)])
    f.ledger.begin(input({ allocations: [qty(legacy, 1)] }))
    f.ledger.begin(input({ id: 'craft:waiting', botId: 'bot-b', allocations: [] }))
    const rebuild = f.db.rebuildShulkerContentIndex.bind(f.db)
    f.db.rebuildShulkerContentIndex = () => { rebuildCalls++; return rebuild() }
    assert.deepEqual(f.db.setCatalog(catalog), { deferred: true })
    assert.equal(f.db.catalogMigrationDeferred, true)
    assert.equal(f.db.getBalance(owner.uuid, legacy.itemKey), 5)
    assert.equal(f.db.getBalance(owner.uuid, canonical.itemKey), 0)
    f.ledger.finish('craft:1', 'complete', 'returned')
    assert.equal(canonicalizeCalls, 0)
    assert.equal(rebuildCalls, 0)

    failMigration = true
    f.ledger.finish('craft:waiting', 'complete', 'returned')
    assert.equal(f.db.catalogMigrationDeferred, true)
    assert.equal(f.db.getBalance(owner.uuid, legacy.itemKey), 5)
    assert.equal(f.db.getBalance(owner.uuid, canonical.itemKey), 0)

    failMigration = false
    f.ledger.finish('craft:waiting', 'complete', 'retry deferred catalog')
    assert.equal(f.db.catalogMigrationDeferred, false)
    assert.equal(rebuildCalls, 1)
    assert.equal(f.db.getBalance(owner.uuid, legacy.itemKey), 0)
    assert.equal(f.db.getBalance(owner.uuid, canonical.itemKey), 5)
    assert.equal(f.db.getItemByKey(legacy.itemKey), null)
    assert.equal(f.ledger.get('craft:1').reservations[0].itemKey, legacy.itemKey)
    const scansAfterMigration = canonicalizeCalls
    f.ledger.finish('craft:waiting', 'complete', 'ordinary retry')
    assert.equal(canonicalizeCalls, scansAfterMigration)
    assert.equal(rebuildCalls, 1)
  } finally { f.close() }
})

test('deferred offline identity merge runs after the last pending craft ends', () => {
  const f = fixture()
  f.db.config.server.mergeOfflineIdentities = true
  const mojangUuid = 'eea2e783-d003-468b-a831-33d5185cde5e'
  const offlineUuid = 'b419bf89-1f25-3fd5-bc6a-ede63b0da311'
  try {
    f.db.upsertPlayer(mojangUuid, 'TwinGuy')
    f.db.db.prepare("INSERT INTO players (uuid, username, last_seen_at) VALUES (?, 'TwinGuy', CURRENT_TIMESTAMP)").run(offlineUuid)
    f.db.addBalanceItems(offlineUuid, [qty(plank, 7)])
    f.ledger.begin(input({ id: 'craft:pending-1', allocations: [] }))
    f.ledger.begin(input({ id: 'craft:pending-2', botId: 'bot-b', allocations: [] }))

    assert.deepEqual(f.db.autoMergeOfflineIdentities(), [])
    assert.equal(f.db.offlineIdentityMergeDeferred, true)
    f.ledger.finish('craft:pending-1', 'complete')
    assert.equal(f.db.getBalance(offlineUuid, plank.itemKey), 7)
    assert.equal(f.db.offlineIdentityMergeDeferred, true)

    const mergePlayerIdentities = f.db.mergePlayerIdentities.bind(f.db)
    let failMerge = true
    f.db.mergePlayerIdentities = (...args) => {
      if (failMerge) {
        failMerge = false
        throw new Error('identity migration unavailable')
      }
      return mergePlayerIdentities(...args)
    }
    f.ledger.finish('craft:pending-2', 'complete')
    assert.equal(f.db.offlineIdentityMergeDeferred, true)
    assert.equal(f.db.getBalance(offlineUuid, plank.itemKey), 7)
    f.ledger.finish('craft:pending-2', 'complete')
    assert.equal(f.db.offlineIdentityMergeDeferred, false)
    assert.equal(f.db.getBalance(offlineUuid, plank.itemKey), 0)
    assert.equal(f.db.getBalance(mojangUuid, plank.itemKey), 7)
    assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM players WHERE uuid = ?').get(offlineUuid).n, 0)
  } finally { f.close() }
})
