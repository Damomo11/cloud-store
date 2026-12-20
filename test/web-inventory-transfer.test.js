'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const WebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

const item = name => ({
  itemKey: `minecraft:${name}|test`, itemId: `minecraft:${name}`, displayName: name, nbtJson: '', metaJson: ''
})
const stone = item('stone')
const box = item('shulker_box')

function fixture (t) {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  const server = new WebServer(db, config, () => null)
  const session = { user: { uuid: 'alice', username: 'Alice' } }
  t.after(() => db.close())
  for (const [uuid, name] of [['alice', 'Alice'], ['bob', 'Bob'], ['guest', 'Guest']]) db.upsertPlayer(uuid, name)
  db.createPersonalWarehouse('alice', 'Alice')
  db.createPersonalWarehouse('bob', 'Bob')
  db.createCustomWarehouse('Team', 'bob', 'Bob')
  db.createCustomWarehouse('AliceTeam', 'bob', 'Bob')
  db.addCustomWarehouseMember('AliceTeam', 'alice', 'Alice')
  db.upsertChest({ chestId: '1,64,1', x: 1, y: 64, z: 1, blockName: 'barrel' })
  db.replaceChestSlots('1,64,1', [
    { ...stone, slot: 0, amount: 64 },
    { ...box, slot: 1, amount: 1 }
  ], { ownerBySlot: { 0: 'alice', 1: 'alice' } })
  db.adjustUnlocated('alice', stone.itemKey, 3)
  const transfer = (body = {}, who = session) => server.apiInventoryTransfer(who, {
    ownerUuid: 'alice', targetType: 'personal', target: 'Bob',
    items: [{ itemKey: stone.itemKey, amount: 67 }, { itemKey: box.itemKey, amount: 1 }],
    ...body
  })
  return { db, server, session, transfer }
}

test('a non-admin can transfer multiple items atomically and both warehouses get transaction records', async t => {
  const { db, server, session, transfer } = fixture(t)
  assert.equal(server.requireUser(session).isAdmin, false)
  const result = transfer({ target: ' bOB ' })
  assert.equal(result.total, 68)
  assert.equal(db.getBalance('alice', stone.itemKey), 0)
  assert.equal(db.getBalance('bob', stone.itemKey), 67)
  assert.equal(db.getUnlocatedAmount('bob', stone.itemKey), 3)
  assert.deepEqual([...db.listSlotOwners('1,64,1').values()], ['bob', 'bob'])
  const rows = db.db.prepare('SELECT type, player_uuid, message FROM transactions ORDER BY id').all()
  assert.deepEqual(rows.map(row => [row.type, row.player_uuid]), [
    ['web_transfer_out', 'alice'], ['web_transfer_in', 'bob']
  ])
  assert.equal(server.transactionOperator(rows[1], server.transactionDetails(rows[1].message)), 'Alice')
  const summary = await server.apiTransactions(session, new URL('http://localhost/api/transactions?owner=alice&view=summary'))
  assert.equal(summary.owners[0].out.reduce((sum, row) => sum + row.amount, 0), 68)
})

test('transfer requires an authorized source and an exact existing target of the selected type', t => {
  const { db, transfer } = fixture(t)
  assert.throws(() => transfer({}, {}), { status: 401 })
  for (const ownerUuid of ['bob', 'vault:team']) assert.throws(() => transfer({ ownerUuid }), { status: 403 })
  for (const target of ['Bo', 'Guest', 'Team']) assert.throws(() => transfer({ target }), /目标仓库不存在/)
  assert.throws(() => transfer({ target: 'Tea', targetType: 'custom' }), /目标仓库不存在/)
  assert.throws(() => transfer({ target: 'Alice' }), /相同/)
  assert.equal(db.getBalance('alice', stone.itemKey), 67)
  assert.equal(db.hasPersonalWarehouse('guest'), false)

  assert.equal(transfer({ target: 'Team', targetType: 'custom' }).total, 68)
  db.addBalanceItems('vault:aliceteam', [{ ...stone, amount: 2 }])
  assert.equal(transfer({ ownerUuid: 'vault:aliceteam', items: [{ itemKey: stone.itemKey, amount: 2 }] }).total, 2)
  assert.equal(db.getBalance('vault:team', box.itemKey), 1)
  assert.equal(db.getBalance('bob', stone.itemKey), 2)
})

test('a rejected item or a quota failure rolls back the whole batch and leaves no transaction records', t => {
  const { db, transfer } = fixture(t)
  db.reserveInventory('pending', [{ ownerUuid: 'alice', itemKey: box.itemKey, amount: 1 }])
  assert.throws(() => transfer(), /任务预留/)
  db.releaseInventoryReservation('pending')
  assert.throws(() => transfer({ items: [{ itemKey: stone.itemKey, amount: 1 }, { itemKey: stone.itemKey, amount: 1 }] }), /无效/)
  assert.throws(() => transfer({ items: [{ itemKey: stone.itemKey, amount: 4 }] }), /整格/)
  db.setQuotaSlots('bob', 1)
  assert.throws(() => transfer(), /额度不足/)
  assert.equal(db.getBalance('alice', stone.itemKey), 67)
  assert.equal(db.getBalance('alice', box.itemKey), 1)
  assert.equal(db.getBalance('bob', stone.itemKey), 0)
  assert.deepEqual([...db.listSlotOwners('1,64,1').values()], ['alice', 'alice'])
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM transactions').get().n, 0)
})
