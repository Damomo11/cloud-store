'use strict'
const test = require('node:test')
const assert = require('node:assert/strict')
const { fixture, item, row } = require('./helpers/packing-server')
const Warehouse = require('../src/warehouse')

function ownedFixture (options) {
  const f = fixture(options)
  const chests = f.db.listChests()
  for (const balance of f.db.getOwnerBalances('alice')) f.db.adjustBalance('alice', balance.itemKey, -balance.amount)
  f.db.removeChests(chests.map(chest => chest.chestId))
  for (const chest of chests) {
    const slots = f.barrels.get(chest.chestId)
    f.barrels.delete(chest.chestId)
    const chestId = `${chest.x},${chest.y},${chest.z}`
    f.barrels.set(chestId, slots)
    f.db.upsertChest({ ...chest, chestId })
    f.db.replaceChestSlots(chestId, slots.flatMap((value, slot) => value ? [{ ...f.catalog.fromPrismarineItem(value), slot }] : []), { owner: 'alice', cause: 'deposit' })
  }
  return f
}

test('slot-ledger packing lands one owned product and debits inputs only on take', async t => {
  const f = ownedFixture(); t.after(() => f.close())
  const result = await f.controller().run(f.request)
  assert.equal(result.status, 'completed')
  assert.equal(f.db.getBalance('alice', result.batches[0].product.itemKey), 1)
  for (const input of f.request.items) assert.equal(f.db.getBalance('alice', input.itemKey), 0)
})

for (const mode of ['lost', 'overdrawn']) test(`slot-ledger withdrawal rejects ${mode} evidence without contextual writes`, async t => {
  const f = ownedFixture(); t.after(() => f.close())
  const storage = f.controller().storage
  const snapshot = await storage.read('0,64,0', () => {}, false)
  const stone = f.request.items[0]
  const operation = { owner: f.owner, plan: { boxes: [{ inputs: [{ ...stone, amount: mode === 'overdrawn' ? 2 : 3 }], box: { ...row(item('blue_shulker_box')), amount: 1 } }] },
    data: { batchIndex: 0, withdrawalIntent: { chests: [{ chestId: '0,64,0', before: snapshot.items }] } } }
  const recorded = f.db.listChestSlots()
  const balances = f.db.getOwnerBalances('alice')
  f.barrels.get('0,64,0')[0].count -= 3
  if (mode === 'overdrawn') { f.player.updateSlot(9, item('stone', 3)); f.sync() }
  await assert.rejects(storage.withdrawal(operation, () => {}), /conservation|exceeds/)
  assert.deepEqual(f.db.listChestSlots(), recorded)
  assert.deepEqual(f.db.getOwnerBalances('alice'), balances)
})

test('slot-ledger return rejects unrelated gains without crediting any snapshot', async t => {
  const f = ownedFixture({ refuseReturn: true }); t.after(() => f.close())
  const controller = f.controller()
  await assert.rejects(controller.run(f.request))
  const operation = controller.ledger.pending('bot-a')[0]
  assert.ok(operation.data.returnIntent)
  const recorded = f.db.listChestSlots()
  const balances = f.db.getOwnerBalances('alice')
  f.barrels.get(operation.data.returnIntent.chests[0].chestId)[26] = item('dirt')
  await assert.rejects(controller.storage.observeReturn(operation, () => {}), /conserve/)
  assert.deepEqual(f.db.listChestSlots(), recorded)
  assert.deepEqual(f.db.getOwnerBalances('alice'), balances)
})

test('slot-ledger packing refuses an unsafe fallback when owner-aware routing has no destination', async t => {
  const f = ownedFixture(); t.after(() => f.close())
  const stone = { ...row(item('stone', 3)), amount: 3 }
  f.player.updateSlot(9, item('stone', 3)); f.sync()
  f.warehouse.nextDepositChest = () => null
  await assert.rejects(f.controller().storage.store({ id: 'packing:test', owner: f.owner, data: { held: [stone] } }, {}, () => {}), /safe registered/)
  assert.equal(f.shifts, 0)
  assert.equal(f.player.items()[0].count, 3)
})

test('slot-ledger packing baselines only the optimized covering source subset', async t => {
  const f = ownedFixture(); t.after(() => f.close())
  for (const [chestId, owner] of [['2,64,0', 'alice'], ['3,64,0', 'bob']]) {
    const contents = item('stone', 5)
    f.db.upsertChest({ chestId, x: Number(chestId[0]), y: 64, z: 0, blockName: 'barrel' })
    f.barrels.set(chestId, [contents, ...Array(26).fill(null)])
    f.db.replaceChestSlots(chestId, [{ ...row(contents), slot: 0 }], { owner })
  }
  const withdraw = f.warehouse.withdrawAllocationsLocked
  f.warehouse.withdrawAllocationsLocked = async (allocations, options) => {
    assert.deepEqual(options.packingSourceChestIds, ['0,64,0'])
    assert.deepEqual(f.calls, ['0,64,0'])
    return withdraw(allocations, options)
  }
  assert.equal((await f.controller().run(f.request)).status, 'completed')
  assert.equal(f.calls.includes('2,64,0'), false)
  assert.equal(f.calls.includes('3,64,0'), false)
  assert.equal(f.db.getBalance('bob', f.request.items[0].itemKey), 5)
})

test('slot-ledger saved return never shift-merges a foreign same-key stack', async t => {
  const f = ownedFixture(); t.after(() => f.close())
  const chestId = '2,64,0'
  const foreign = item('stone', 60)
  const material = row(item('stone', 3))
  f.db.upsertChest({ chestId, x: 2, y: 64, z: 0, blockName: 'barrel' })
  f.barrels.set(chestId, [foreign, ...Array(26).fill(null)])
  f.db.replaceChestSlots(chestId, [{ ...row(foreign), slot: 0 }], { owner: 'bob' })
  f.player.updateSlot(9, item('stone', 3)); f.sync()
  f.warehouse.nextDepositChest = () => null
  const operation = { id: 'packing:test', owner: f.owner, data: { held: [material], returnIntent: {
    returned: [material], chests: [{ chestId, before: [row(foreign)] }]
  } } }
  await assert.rejects(f.controller().storage.store(operation, {}, () => {}), /insufficient/)
  assert.equal(f.shifts, 0)
  assert.equal(f.db.getBalance('bob', material.itemKey), 60)
  assert.equal(f.barrels.get(chestId)[0].count, 60)
  assert.equal(f.player.items()[0].count, 3)
})


test('packing source whitelist rejects malformed or non-strict use before opening any barrel', async t => {
  const f = fixture(); t.after(() => f.close())
  for (const options of [{ packingSourceChestIds: ['source'] }, { requireServerEvidence: true, packingSourceChestIds: [] },
    { requireServerEvidence: true, packingSourceChestIds: ['unknown'] }, { requireServerEvidence: true, packingSourceChestIds: ['source', 'source'] }]) {
    await assert.rejects(Warehouse.prototype.withdrawAllocationsLocked.call(f.warehouse, [], options), /packing/i)
  }
  assert.equal(f.calls.length, 0)
})
test('real warehouse restricts packing source attempts, ordinary callers retain all known groups', async t => {
  const f = fixture(); t.after(() => f.close())
  f.addChest('extra', [item('stone', 10)])
  f.warehouse.tryWithdrawExactFrom = async () => 0
  f.warehouse.verifyCraftContainer = async () => {}
  f.warehouse.inventoryFreeCapacityForItem = () => 64
  const allocation = [f.db.getItemByKey(f.request.items[0].itemKey)].map(row => ({ ...row, amount: 30 }))
  await Warehouse.prototype.withdrawAllocationsLocked.call(f.warehouse, allocation, { requireServerEvidence: true, packingSourceChestIds: ['source'] })
  assert.deepEqual(f.calls, ['source'])
  f.calls.length = 0
  await Warehouse.prototype.withdrawAllocationsLocked.call(f.warehouse, allocation)
  assert.deepEqual(f.calls, ['source', 'extra'])
})

test('storage strict player close rejects hidden zero-count cursor metadata before reservation', async t => {
  const f = fixture({ packet: (packet, id) => { if (id === 0) packet.carriedItem = { itemCount: 0, itemId: 1 } } }); t.after(() => f.close())
  await assert.rejects(f.controller().run(f.request), /confirmed/)
  assert.equal(f.withdrawals, 0)
  assert.equal(f.db.hasPendingPacking(), false)
})

test('initial storage read correlates the current barrel packet despite unrelated player-menu traffic', async t => {
  const f = fixture(); t.after(() => f.close())
  const open = f.warehouse.openContainerAt
  f.warehouse.openContainerAt = async chest => {
    const window = await open(chest)
    f.bot._client.emit('window_items', { windowId: 0, items: [], carriedItem: { itemCount: 0 } })
    return window
  }
  assert.equal((await f.controller().run(f.request)).status, 'completed')
})

for (const delayed of [false, true]) test(`packing read cannot persist a full snapshot superseded by a chest-only slot update${delayed ? ' after the opening helper returns' : ''}`, async t => {
  const f = fixture(); t.after(() => f.close())
  const open = f.warehouse.openContainerAt
  f.warehouse.openContainerAt = async chest => {
    const window = await open(chest)
    const update = () => {
      window.updateSlot(0, null)
      f.bot._client.emit('set_slot', { windowId: window.id, slot: 0, item: { itemCount: 0 } })
    }
    if (delayed) queueMicrotask(() => queueMicrotask(update))
    else update()
    return window
  }
  const before = f.db.listChestSlots()
  await assert.rejects(f.controller().storage.read('source', () => {}))
  assert.deepEqual(f.db.listChestSlots(), before)
})

test('packing read derives records from the latest full packet across the opening helper handoff', async t => {
  const f = fixture(); t.after(() => f.close())
  const Item = require('prismarine-item')(f.bot.registry)
  const open = f.warehouse.openContainerAt
  f.warehouse.openContainerAt = async chest => {
    const window = await open(chest)
    queueMicrotask(() => queueMicrotask(() => {
      window.updateSlot(0, item('dirt', 3))
      f.bot._client.emit('window_items', { windowId: window.id, stateId: 3,
        items: window.slots.map(value => value ? Item.toNotch(value) : { itemCount: 0 }), carriedItem: { itemCount: 0 } })
    }))
    return window
  }
  const result = await f.controller().storage.read('source', () => {})
  assert.equal(result.slots.find(value => value.slot === 0).itemId, 'minecraft:dirt')
  assert.equal(result.slots.find(value => value.slot === 0).amount, 3)
})
