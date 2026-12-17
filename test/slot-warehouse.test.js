'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

const stone = { itemKey: 'minecraft:stone|slot-test', itemId: 'minecraft:stone', displayName: '石头', nbtJson: '', metaJson: '' }
const dirt = { itemKey: 'minecraft:dirt|slot-test', itemId: 'minecraft:dirt', displayName: '泥土', nbtJson: '', metaJson: '' }
const raw = (item, count) => ({ ...item, count, stackSize: 64 })

function fixture (t) {
  const db = new StoreDb(':memory:', { admins: [] })
  t.after(() => db.close())
  const config = structuredClone(DEFAULT_CONFIG)
  config.timing.containerSettleMs = 0
  config.debug = false
  config.server.botName = 'slot-test'
  const catalog = {
    fromPrismarineItem: item => ({ ...item, amount: item.count }),
    aggregatePrismarineItems: () => [],
    getStackSize: () => 64
  }
  const bot = { username: 'slot-test', entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => [] } }
  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.resolveContainerApproach = (chest, { fromPosition = bot.entity.position } = {}) => {
    const position = { x: chest.x + 0.5, y: chest.y, z: chest.z + 0.5 }
    return { status: 'ready', position, distance: Math.hypot(position.x - fromPosition.x, position.y - fromPosition.y, position.z - fromPosition.z) }
  }
  warehouse.inventoryFreeCapacityForItem = () => 2304
  const chest = (x, slots) => {
    const record = { chestId: `${x},64,0`, x, y: 64, z: 0, blockName: 'barrel' }
    db.upsertChest(record)
    if (slots.length) {
      db.replaceChestSlots(record.chestId, slots.map(({ ownerUuid, ...row }) => row), {
        ownerBySlot: Object.fromEntries(slots.map(row => [row.slot, row.ownerUuid]))
      })
    }
    return record
  }
  const window = slots => ({ slots: [...slots, ...Array(63 - slots.length).fill(null)], inventoryStart: 27, close () {} })
  warehouse.tryWithdrawExactFrom = async (container, key, amount, preferred, options) => {
    let moved = 0
    for (const slot of options.allowedSlots) {
      const stack = container.slots[slot]
      if (!stack || stack.itemKey !== key) continue
      const n = Math.min(stack.count, amount - moved)
      stack.count -= n
      options.onSlotsTaken?.([{ slot, count: n }])
      moved += n
      if (!stack.count) container.slots[slot] = null
      if (moved === amount) break
    }
    return moved
  }
  return { db, warehouse, chest, window }
}

function quotaFixture (t, count) {
  const { db, warehouse, chest, window } = fixture(t)
  chest(1, [])
  chest(2, [])
  const box = { ...stone, itemId: 'minecraft:shulker_box', itemKey: 'minecraft:shulker_box|test', stackSize: 1, count: 1 }
  let backpack = Array.from({ length: count }, () => ({ ...box }))
  warehouse.bot.clickWindow = async slot => {
    const container = warehouse.bot.currentWindow
    const cursor = container.selectedItem
    container.selectedItem = container.slots[slot]
    container.slots[slot] = cursor || null
  }
  warehouse.bot.inventory.items = () => backpack
  warehouse.catalog.aggregatePrismarineItems = items => warehouse.mergeItems(items.map(warehouse.catalog.fromPrismarineItem))
  warehouse.catalog.getStackSize = () => 1
  const barrels = new Map()
  warehouse.openContainerAt = async chest => {
    const container = window(barrels.get(chest.chestId) || [])
    warehouse.bot.currentWindow = container
    container.inventoryEnd = 63
    container.slots.splice(27, backpack.length, ...backpack)
    container.close = () => {
      warehouse.bot.currentWindow = null
      backpack = container.slots.slice(27).filter(Boolean)
      barrels.set(chest.chestId, container.slots.slice(0, 27))
    }
    return container
  }
  const deposit = limit => warehouse.depositInventoryForOwner('owner', 'Owner', { depositLimits: new Map([[box.itemKey, limit]]) })
  const balance = () => db.getBalance('owner', box.itemKey)
  return { warehouse, deposit, balance, box }
}

test('quota follows settled barrel slots when predicted box moves roll back', async t => {
  const { warehouse, deposit, balance, box } = quotaFixture(t, 29)
  let returned = 0
  warehouse.withdrawWindowClicker = () => ({
    async inspect (container) {
      if (returned) return
      // The server puts three boxes back, leaving only 24 in this barrel.
      for (let slot = 24; slot < 27; slot++) {
        container.slots[slot] = null
        container.slots[27 + slot] = { ...box }
        returned++
      }
    }
  })
  const result = await deposit(29)
  assert.equal(returned, 3)
  assert.equal(result.stopReason, '')
  assert.deepEqual(result.leftover, [])
  assert.equal(result.deposited[0].amount, 29)
  assert.equal(balance(), 29)
})

test('a corrected prediction cannot spend the protected part of a real quota', async t => {
  const { warehouse, deposit, balance, box } = quotaFixture(t, 4)
  let first = true
  const click = warehouse.bot.clickWindow
  warehouse.bot.clickWindow = async slot => {
    await click(slot)
    const container = warehouse.bot.currentWindow
    if (first && slot === 2) {
      first = false
      // Roll back the first predicted click pair before the last pair completes.
      container.slots[0] = null
      container.slots[27] = { ...box }
    }
  }
  const result = await deposit(3)
  assert.match(result.stopReason, /仓库额度不足/)
  assert.equal(result.leftover[0].amount, 1)
  assert.equal(balance(), 3)
})

test('an uncertain quota batch keeps the owner journal and never retries the click', async t => {
  const { warehouse, deposit, balance } = quotaFixture(t, 1)
  warehouse.withdrawWindowClicker = () => ({
    async inspect () { throw new Error('missing server snapshot') }
  })
  await assert.rejects(deposit(1), /missing server snapshot/)
  assert.equal(balance(), 0)
  assert.equal(warehouse.db.listSlotLedgerPending()[0].context.owner, 'owner')
})

test('slot-ledger withdrawal visits one barrel for multiple item kinds', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 7, ownerUuid: 'owner' }, { ...dirt, slot: 1, amount: 4, ownerUuid: 'owner' }])
  const container = window([raw(stone, 7), raw(dirt, 4)])
  let opens = 0
  warehouse.openContainerAt = async () => { opens++; return container }
  const result = await warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'owner', amount: 7 }, { ...dirt, ownerUuid: 'owner', amount: 4 }])
  assert.equal(opens, 1)
  assert.equal(result.withdrawn.reduce((sum, row) => sum + row.amount, 0), 11)
  assert.equal(db.getBalance('owner', stone.itemKey), 0)
  assert.equal(db.getBalance('owner', dirt.itemKey), 0)
  assert.equal(db.listSlotsForItemKey(stone.itemKey, 'owner').length, 0)
  assert.equal(db.db.prepare('SELECT reason FROM slot_ledger_temp WHERE chest_id=? AND slot=0').get(source.chestId).reason, 'empty')
  assert.deepEqual(db.listSlotLedgerPending(), [])
})

test('slot-ledger withdrawal never takes another owner same-key stack', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  chest(1, [{ ...stone, slot: 0, amount: 3, ownerUuid: 'other' }, { ...stone, slot: 1, amount: 5, ownerUuid: 'owner' }])
  const container = window([raw(stone, 3), raw(stone, 5)])
  warehouse.openContainerAt = async () => container
  const result = await warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'owner', amount: 5 }])
  assert.equal(result.withdrawn[0].amount, 5)
  assert.equal(container.slots[0].count, 3)
  assert.equal(db.getBalance('other', stone.itemKey), 3)
  assert.equal(db.getBalance('owner', stone.itemKey), 0)
})

test('slot-ledger claim withdrawals cap momo stock to the unlocated claim', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 2, ownerUuid: 'owner' }, { ...stone, slot: 1, amount: 10, ownerUuid: db.momoOwner }])
  db.addBalanceItems('owner', [{ ...stone, amount: 3 }])
  const container = window([raw(stone, 2), raw(stone, 10)])
  warehouse.openContainerAt = async () => container
  const job = { allocation: { itemKey: stone.itemKey, ownerUuid: 'owner' }, itemInfo: stone, remaining: 20, claimAmount: 3, hops: 0 }
  const result = await warehouse.withdrawFromOneBarrel({ ...source, serves: new Map([[job, { own: 2, claim: 10 }]]) })
  assert.equal(result.moved, 5)
  assert.equal(job.remaining, 15)
  assert.equal(container.slots[1].count, 7)
  assert.equal(db.getUnlocatedAmount('owner', stone.itemKey), 0)
  assert.equal(db.getBalance(db.momoOwner, stone.itemKey), 7)
})

test('interrupted slot-ledger withdrawal keeps its durable source journal', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }])
  const container = window([raw(stone, 5)])
  warehouse.openContainerAt = async () => container
  warehouse.tryWithdrawExactFrom = async () => { container.slots[0] = null; throw Object.assign(new Error('late receipt'), { uncertainTransfer: true }) }
  await assert.rejects(warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'owner', amount: 5 }]), /late receipt/)
  const pending = db.listSlotLedgerPending()
  assert.equal(pending.length, 1)
  assert.equal(pending[0].chestId, source.chestId)
  assert.deepEqual(pending[0].context.takeKeys, [stone.itemKey])
})

test('owned return leases only safe destinations and restores its prior lease', async t => {
  const { warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 3, ownerUuid: 'other' }])
  const container = window([raw(stone, 3), null])
  warehouse.leaseBarrelSlots(source.chestId, [2])
  warehouse.warehouseState.barrelSlotLeases.get(source.chestId).set('other-bot', new Set([3]))
  warehouse.tryDepositPlannedInto = async () => {
    const leased = warehouse.warehouseState.barrelSlotLeases.get(source.chestId).get(warehouse.leaseOwner)
    assert.equal(leased.has(0), false)
    assert.equal(leased.has(1), true)
    assert.equal(leased.has(3), false)
    return { moved: 1 }
  }
  assert.equal(await warehouse.tryDepositOwnedInto(container, raw(stone, 1), source.chestId, 'owner'), 1)
  assert.deepEqual([...warehouse.warehouseState.barrelSlotLeases.get(source.chestId).get(warehouse.leaseOwner)], [2])
})

test('snapshot refresh preserves another bot occupied and newly empty slots', t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'other' }])
  warehouse.warehouseState.barrelSlotLeases.set(source.chestId, new Map([['other-bot', new Set([0, 1])]]))
  warehouse.refreshChestSnapshot(source, window([null, raw(dirt, 4)]), { owner: 'owner', cause: 'deposit' })
  assert.equal(db.getBalance('other', stone.itemKey), 5)
  assert.equal(db.getBalance('owner', dirt.itemKey), 0)
  assert.equal(db.listChestSlots().filter(row => row.itemKey).length, 1)
})

test('slot-ledger sync replays interrupted deposits with the original owner', t => {
  const { db, warehouse, chest } = fixture(t)
  const source = chest(1, [])
  db.markSlotLedgerPending(source.chestId, { cause: 'deposit', owner: 'owner' }, warehouse.botId)
  warehouse.replaceSyncedChestSlots(source.chestId, [{ ...stone, slot: 0, amount: 5 }])
  assert.equal(db.getBalance('owner', stone.itemKey), 5)
  assert.equal(db.getBalance(db.momoOwner, stone.itemKey), 0)
  assert.deepEqual(db.listSlotLedgerPending(), [])
})

test('slot-ledger sync refuses conflicting interrupted deposit owners atomically', t => {
  const { db, warehouse, chest } = fixture(t)
  const source = chest(1, [])
  db.markSlotLedgerPending(source.chestId, { ownerByKey: { [stone.itemKey]: 'owner' } }, 'bot-a')
  db.markSlotLedgerPending(source.chestId, { ownerByKey: { [stone.itemKey]: 'other' } }, 'bot-b')
  assert.throws(() => warehouse.replaceSyncedChestSlots(source.chestId, [{ ...stone, slot: 0, amount: 5 }]))
  assert.equal(db.getBalance('owner', stone.itemKey), 0)
  assert.equal(db.getBalance('other', stone.itemKey), 0)
  assert.equal(db.listSlotLedgerPending().length, 2)
})

test('fixed-destination deposit can use an empty slot beside another owner same-key stack', t => {
  const { warehouse, chest } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 3, ownerUuid: 'other' }])
  warehouse.currentDepositSpaceByItemKey = () => new Map([[stone.itemKey, { stackSize: 64 }]])
  assert.equal(warehouse.nextDepositChest(new Set(), { ownerFor: () => 'owner' }), null)
  const chosen = warehouse.nextDepositChest(new Set(), { ownerFor: () => 'owner', fixedDestinations: true })
  assert.equal(chosen.chestId, source.chestId)
  assert.equal(chosen.sameItemFree, 0)
  assert.equal(chosen.emptySlots, 26)
})

test('pinned withdrawal does not leave its selected chest or take another same-key slot', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }, { ...stone, slot: 1, amount: 5, ownerUuid: 'owner' }])
  chest(2, [{ ...stone, slot: 0, amount: 64, ownerUuid: 'owner' }])
  const container = window([raw(stone, 5), raw(stone, 5)])
  const opened = []
  warehouse.openContainerAt = async value => { opened.push(value.chestId); return container }
  const allocation = { ...stone, ownerUuid: 'owner', amount: 5, sourcePlan: { sources: [{ ...source, amount: 5, slots: [{ slot: 1, count: 5 }] }] } }
  const result = await warehouse.withdrawAllocationsLocked([allocation])
  assert.equal(result.withdrawn[0].amount, 5)
  assert.deepEqual(opened, [source.chestId])
  assert.equal(container.slots[0].count, 5)
  assert.equal(container.slots[1], null)
  assert.equal(db.getBalance('owner', stone.itemKey), 69)
})

test('pinned missing source never searches unplanned barrels', async t => {
  const { warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }])
  chest(2, [{ ...stone, slot: 0, amount: 64, ownerUuid: 'owner' }])
  const container = window([null, raw(dirt, 1)])
  const opened = []
  warehouse.openContainerAt = async value => { opened.push(value.chestId); return container }
  warehouse.searchUnlocatedBarrel = async () => assert.fail('must replan instead of unreserved search')
  const result = await warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'owner', amount: 5, sourcePlan: { sources: [{ ...source, amount: 5, slots: [{ slot: 0, count: 5 }] }] } }])
  assert.deepEqual(opened, [source.chestId])
  assert.equal(result.missing[0].amount, 5)
})

test('pinned route index keeps the selected mixed-source route order', async t => {
  const { warehouse, chest } = fixture(t)
  const loose = chest(1, [{ ...stone, slot: 0, amount: 1, ownerUuid: 'owner' }])
  const box = chest(20, [{ ...dirt, slot: 0, amount: 1, ownerUuid: 'owner' }])
  const order = []
  warehouse.withdrawFromOneBarrel = async stop => {
    order.push(stop.chestId)
    for (const [job] of stop.serves) job.remaining = 0
    return { withdrawn: [{ ...stone, amount: 1 }] }
  }
  warehouse.withdrawFromShulkerBoxes = async (allocation, options) => {
    order.push(options.firstSource.chestId)
    return { withdrawn: [{ ...stone, amount: 1 }], missing: [] }
  }
  await warehouse.withdrawAllocationsLocked([
    { ...stone, ownerUuid: 'owner', amount: 1, sourcePlan: { sources: [{ ...loose, slots: [{ slot: 0, count: 1 }], amount: 1, routeIndex: 1 }] } },
    { ...stone, ownerUuid: 'owner', amount: 1, withdrawMode: 'shulker_extract', sourceShulkerItemKey: dirt.itemKey, sourceBoxCount: 1,
      sourcePlan: { sources: [{ ...box, slots: [{ slot: 0, count: 1 }], boxCount: 1, routeIndex: 0 }] } }
  ])
  assert.deepEqual(order, [box.chestId, loose.chestId])
})

test('pinned box extraction refuses alternative fingerprints without moving them', async t => {
  const { warehouse, chest } = fixture(t)
  const box = chest(20, [{ ...dirt, slot: 0, amount: 1, ownerUuid: 'owner' }])
  const attempts = []
  warehouse.takeOneShulkerFromChest = async (source, key, preferred, options) => {
    attempts.push(source.chestId)
    assert.deepEqual([...options.allowedSlots], [0])
    return null
  }
  warehouse.db.upsertItem(stone)
  warehouse.db.getOwnerShulkersContainingItemKey = () => assert.fail('pinned extraction cannot switch unreserved fingerprints')
  const result = await warehouse.withdrawFromShulkerBoxes({
    ...stone, amount: 1, ownerUuid: 'owner', withdrawMode: 'shulker_extract', sourceShulkerItemKey: dirt.itemKey, sourceBoxCount: 1,
    sourcePlan: { sources: [{ ...box, slots: [{ slot: 0, count: 1 }], boxCount: 1 }] }
  })
  assert.deepEqual(attempts, [box.chestId])
  assert.equal(result.missing[0].amount, 1)
})

test('slot-ledger withdrawals refuse missing owner before opening a barrel', async t => {
  const { warehouse } = fixture(t)
  warehouse.openContainerAt = async () => assert.fail('must not open')
  await assert.rejects(warehouse.withdrawAllocationsLocked([{ ...stone, amount: 1 }]), /缺少物品主人/)
})

test('same-slot fingerprint update stops stale pinned withdrawal before clicks or missing deductions', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }])
  const updated = { ...stone, itemKey: 'minecraft:stone|server-update' }
  const container = window([raw(updated, 5)])
  warehouse.openContainerAt = async () => container
  warehouse.tryWithdrawExactFrom = async () => assert.fail('stale plan must not click')
  const allocation = { ...stone, amount: 3, ownerUuid: 'owner', sourcePlan: { sources: [{ ...source, slots: [{ slot: 0, count: 3 }], amount: 3 }] } }
  db.reserveInventory('task', [allocation])
  await assert.rejects(warehouse.withdrawAllocationsLocked([allocation]), error => {
    assert.equal(error.code, 'ITEM_IDENTITY_UPDATED')
    assert.equal(error.identityTransferStarted, false)
    assert.deepEqual(error.keyUpdates, [{ slot: 0, ownerUuid: 'owner', oldItemKey: stone.itemKey, itemKey: updated.itemKey, amount: 5 }])
    return true
  })
  assert.equal(db.getBalance('owner', updated.itemKey), 5)
  assert.equal(db.getBalance(db.momoOwner, updated.itemKey), 0)
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM inventory_mismatches').get().n, 0)
  assert.equal(warehouse.warehouseState.barrelSlotLeases.size, 0)
  assert.equal(container.slots[0].count, 5)
})

test('identity update after another barrel transfer forbids automatic replay', async t => {
  const { warehouse, chest } = fixture(t)
  const a = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }])
  const b = chest(2, [{ ...dirt, slot: 0, amount: 5, ownerUuid: 'owner' }])
  let calls = 0
  warehouse.withdrawFromOneBarrel = async stop => {
    if (++calls === 2) throw Object.assign(new Error('identity updated'), { code: 'ITEM_IDENTITY_UPDATED' })
    for (const [job] of stop.serves) job.remaining = 0
    return { withdrawn: [{ ...stone, amount: 1 }] }
  }
  await assert.rejects(warehouse.withdrawAllocationsLocked([
    { ...stone, ownerUuid: 'owner', amount: 1, sourcePlan: { sources: [{ ...a, amount: 1, slots: [{ slot: 0, count: 1 }], routeIndex: 0 }] } },
    { ...dirt, ownerUuid: 'owner', amount: 1, sourcePlan: { sources: [{ ...b, amount: 1, slots: [{ slot: 0, count: 1 }], routeIndex: 1 }] } }
  ]), error => error.code === 'ITEM_IDENTITY_UPDATED' && error.identityTransferStarted === true)
})

test('an update outside pinned slots preserves that slot owner without redirecting the exact request', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'owner' }, { ...stone, slot: 1, amount: 5, ownerUuid: 'owner' }])
  const updated = { ...stone, itemKey: 'minecraft:stone|updated-outside-plan' }
  warehouse.openContainerAt = async () => window([raw(stone, 5), raw(updated, 5)])
  const result = await warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'owner', amount: 3,
    sourcePlan: { sources: [{ ...source, amount: 3, slots: [{ slot: 0, count: 3 }] }] } }])
  assert.equal(result.withdrawn[0].itemKey, stone.itemKey)
  assert.equal(result.withdrawn[0].amount, 3)
  assert.equal(db.getBalance('owner', updated.itemKey), 5)
  assert.equal(db.getBalance('owner', stone.itemKey), 2)
})

test('same-slot acquisition rechecks after waiting and a whole barrel conflicts with every slot', async t => {
  const { warehouse: first } = fixture(t)
  const { warehouse: second } = fixture(t)
  second.warehouseState = first.warehouseState
  second.botId = 'second'
  const id = '1,64,0'
  const acquire = async (worker, slots) => {
    await worker.waitBarrelSlotsFree(id, slots, 0)
    worker.leaseBarrelSlots(id, slots)
  }
  const results = await Promise.allSettled([acquire(first, [0]), acquire(second, [0])])
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'rejected'])
  await acquire(second, [1])
  assert.throws(() => second.leaseBarrel(id), /占用/)
  first.releaseBarrelSlots(id)
  second.releaseBarrelSlots(id)
  first.leaseBarrel(id)
  assert.throws(() => second.leaseBarrelSlots(id, [1]), /占用/)
  first.releaseBarrel(id)
  second.leaseBarrelSlots(id, [1])
  second.releaseBarrelSlots(id)
  first.invalidateConnection('断线测试')
  await assert.rejects(acquire(first, [0]), /失效/)
})

test('a late release from an old task cannot clear the next task on the same bot', t => {
  const { BotTaskPool } = require('../src/taskPool')
  const { warehouse } = fixture(t)
  const context = new BotTaskPool().warehouseState.taskContext
  warehouse.warehouseState.taskContext = context
  const old = {}, next = {}, id = '2,64,0'
  context.run(old, () => { warehouse.leaseBarrelSlots(id, [2]); warehouse.releaseBarrelSlots(id) })
  context.run(next, () => warehouse.leaseBarrelSlots(id, [2]))
  context.run(old, () => { warehouse.releaseBarrelSlots(id); assert.equal(warehouse.isSlotLeasedByOther(id, 2), true) })
  context.run(next, () => warehouse.releaseBarrelSlots(id))
})

test('a confirmed withdrawal explains only its owner and slot, including on repeated review', async t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [ { ...stone, slot: 0, amount: 5, ownerUuid: 'alice' }, { ...stone, slot: 1, amount: 5, ownerUuid: 'bob' } ])
  const container = window([raw(stone, 5), raw(stone, 5)])
  warehouse.openContainerAt = async () => container
  const physicalTake = warehouse.tryWithdrawExactFrom.bind(warehouse)
  warehouse.tryWithdrawExactFrom = async (...args) => {
    const moved = await physicalTake(...args)
    container.slots[1].count--
    return moved
  }
  await warehouse.withdrawAllocationsLocked([{ ...stone, ownerUuid: 'alice', amount: 1 }])
  warehouse.refreshChestSnapshot(source, container)
  const rows = db.db.prepare("SELECT id, owner_uuid AS owner, amount, balance_adjusted AS adjusted FROM inventory_mismatches WHERE kind='missing'").all()
  assert.deepEqual(rows.map(({ id, ...row }) => row), [{ owner: 'bob', amount: 1, adjusted: 1 }])
  const Web = require('../src/webServer')
  const web = new Web(db, { web: {} }, () => null)
  web.deductMismatchRow({ username: 'admin' }, rows[0].id)
  web.deductMismatchRow({ username: 'admin' }, rows[0].id)
  assert.equal(db.getBalance('alice', stone.itemKey), 4)
  assert.equal(db.getBalance('bob', stone.itemKey), 4)
})

test('a later window cannot restore stock already taken by the other bot from a different slot', t => {
  const { db, warehouse: first, chest, window } = fixture(t)
  const second = new Warehouse({ username: 'second' }, db, first.catalog, first.config, null, first.warehouseState)
  second.botId = 'second'
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'alice' }, { ...stone, slot: 1, amount: 5, ownerUuid: 'bob' }])
  const a = window([raw(stone, 5), raw(stone, 5)])
  const b = window([raw(stone, 5), raw(stone, 5)])
  first.refreshChestSnapshot(source, a, { cause: 'withdraw_observe' })
  first.leaseBarrelSlots(source.chestId, [0])
  second.refreshChestSnapshot(source, b, { cause: 'withdraw_observe' })
  second.leaseBarrelSlots(source.chestId, [1])
  const take = (slot, ownerUuid) => ({ cause: 'withdraw', takes: [{ slot, ownerUuid, itemKey: stone.itemKey, amount: 1 }] })
  a.slots[0].count--
  first.refreshChestSnapshot(source, a, take(0, 'alice'))
  first.releaseBarrelSlots(source.chestId)
  b.slots[1].count--
  second.refreshChestSnapshot(source, b, take(1, 'bob'))
  second.releaseBarrelSlots(source.chestId)
  assert.equal(db.getBalance('alice', stone.itemKey), 4)
  assert.equal(db.getBalance('bob', stone.itemKey), 4)
  assert.equal(db.listChestSlots().reduce((sum, row) => sum + row.amount, 0), 8)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
})

test('a confirmed take is durable while the next network call is still pending', async t => {
  const { db, warehouse } = fixture(t)
  const firstReceipt = Promise.withResolvers()
  const next = Promise.withResolvers()
  warehouse.tryWithdrawExactFrom = async (_container, _key, _amount, _slots, options) => {
    options.onSlotsTaken([{ slot: 2, count: 3 }])
    firstReceipt.resolve()
    await next.promise
    throw Object.assign(new Error('disconnected'), { uncertainTransfer: true })
  }
  const take = warehouse.withdrawTrackedSlots('1,64,0', { cause: 'withdraw' }, 'alice', {}, stone.itemKey, 5, [2], {})
  await Promise.race([firstReceipt.promise, take])
  const recorded = db.listSlotLedgerPending()[0].context.takes
  next.resolve()
  await assert.rejects(take, /disconnected/)
  assert.deepEqual(recorded, [{ slot: 2, ownerUuid: 'alice', itemKey: stone.itemKey, amount: 3 }])
})

test('another active bot in the same barrel cannot stand in for a disconnected owner’s receipt', t => {
  const { db, warehouse, chest, window } = fixture(t)
  const source = chest(1, [{ ...stone, slot: 0, amount: 5, ownerUuid: 'alice' }])
  const other = new Warehouse({ username: 'other' }, db, warehouse.catalog, warehouse.config, null, warehouse.warehouseState)
  other.botId = 'other'
  other.leaseBarrelSlots(source.chestId, [1])
  db.markSlotLedgerPending(source.chestId, { cause: 'withdraw', takeKeys: [stone.itemKey] }, 'disconnected')
  assert.throws(() => other.leaseBarrelSlots(source.chestId, [2]), /待复核/)
  assert.throws(() => warehouse.refreshChestSnapshot(source, window([raw(stone, 4)])), /待复核/)
  assert.equal(db.getBalance('alice', stone.itemKey), 5)
  assert.equal(db.listSlotLedgerPending()[0].botId, 'disconnected')
})
