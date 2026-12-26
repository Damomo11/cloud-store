'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const ItemCatalog = require('../src/itemCatalog')
const Service = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture (t) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const catalog = new ItemCatalog(config.server.version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const target = catalog.fromItemIdAmount('minecraft:spruce_planks', 1)
  db.upsertItem(target)
  const user = { uuid: 'alice', username: 'Alice' }
  db.createPersonalWarehouse(user.uuid, user.username, { username: 'Test' })
  const service = new Service({ username: 'Bot', players: {}, inventory: { items: () => [] }, chat: () => {} }, db, catalog, {}, config)
  let nextBarrel = 0
  const locate = (row, owner) => {
    const x = nextBarrel++
    const chestId = `${x},64,0`
    db.upsertChest({ chestId, x, y: 64, z: 0, blockName: 'barrel' })
    db.replaceChestSlots(chestId, [{ ...row, slot: 0 }], { owner })
  }
  const box = (key, contents, { located = false, owner = user.uuid } = {}) => {
    const row = { itemKey: key, itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: '', metaJson: '{}', amount: 1 }
    if (located) locate(row, owner)
    else db.addBalanceItems(owner, [row])
    db.db.prepare('INSERT INTO shulker_contents (shulker_item_key,contained_item_key,contained_item_id,amount,slot_count) VALUES (?,?,?,?,1)')
      .run(key, target.itemKey, target.itemId, contents)
    return row
  }
  const seed = (name, amount) => {
    const row = catalog.fromItemIdAmount(`minecraft:${name}`, amount)
    locate(row, user.uuid)
  }
  const preview = amount => service.previewWithdrawShortage(user, user.uuid, [{ itemKey: target.itemKey, amount }])
  return { db, service, user, target, box, seed, preview }
}

test('unlocated boxed planks remain owned but become a craftable withdrawal shortage', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.seed('spruce_log', 16)
  const before = f.db.getLedgerTotals()
  const result = f.preview(62)
  assert.deepEqual(result.allocations, [])
  assert.equal(result.shortages[0].missing, 62)
  assert.equal(result.craft[0].status, 'planned')
  assert.equal(f.db.getBalance(f.user.uuid, 'missing-box'), 1)
  assert.equal(f.db.getOwnerShulkersContainingItemKey(f.user.uuid, f.target.itemKey)[0].totalContainedAmount, 64)
  assert.deepEqual(f.db.getLedgerTotals(), before)
  assert.equal(f.db.db.prepare('SELECT count(*) n FROM inventory_reservations').get().n, 0)
})

for (const byKey of [true, false]) test(`located boxes cover only the reachable part of a request (${byKey ? 'key' : 'id'})`, t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.box('located-box', 8, { located: true })
  const request = { itemId: f.target.itemId, displayName: '云杉木板', amount: 20 }
  if (byKey) request.itemKey = f.target.itemKey
  const plan = f.service.buildWithdrawPlan(f.user.uuid, [request])
  assert.equal(plan.allocations.reduce((sum, row) => sum + row.amount, 0), 8)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'located-box')
  assert.equal(f.db.getBalance(f.user.uuid, 'missing-box'), 1)
})

test('an unlocated full box cannot be planned for whole-box delivery', t => {
  const f = fixture(t)
  f.box('missing-full-box', 1728)
  const result = f.preview(1728)
  assert.deepEqual(result.allocations, [])
  assert.equal(result.shortages[0].missing, 1728)
})

test('disabling quick extraction does not make an unlocated box deliverable', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.db.setQuickShulkerExtractionEnabled(f.user.uuid, false)
  assert.deepEqual(f.preview(62).allocations, [])
})

test('a located source already reserved by another task stays unavailable', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.box('reserved-box', 64, { located: true })
  f.db.reserveInventory('other-task', [{ ownerUuid: f.user.uuid, itemKey: 'reserved-box', amount: 1 }])
  assert.deepEqual(f.preview(62).allocations, [])
  assert.equal(f.db.db.prepare('SELECT amount FROM inventory_reservations WHERE reservation_id=?').get('other-task').amount, 1)
})

test('located boxes belonging to another owner cannot replace an unlocated owned box', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.box('foreign-box', 64, { located: true, owner: 'bob' })
  assert.deepEqual(f.preview(62).allocations, [])
  assert.equal(f.db.getBalance('bob', 'foreign-box'), 1)
})

test('a zero-count source slot does not make an unlocated box available', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.db.upsertChest({ chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' })
  f.db.db.prepare('INSERT INTO chest_slots (chest_id,slot,item_key,amount) VALUES (?,?,?,0)')
    .run('0,64,0', 0, 'missing-box')
  assert.deepEqual(f.preview(62).allocations, [])
})

test('blueprint withdrawal planning also reports an unlocated box as a craftable shortage', t => {
  const f = fixture(t)
  f.box('missing-box', 64)
  f.seed('spruce_log', 16)
  const WebServer = require('../src/webServer')
  const server = new WebServer(f.db, DEFAULT_CONFIG, () => f.service)
  const plan = server.buildLitematicWithdrawPlan(f.user.uuid, {
    materials: [{ itemId: f.target.itemId, displayName: '云杉木板', amount: 62, stackSize: 64 }]
  }, f.user.uuid, { includeBoxed: true })
  assert.deepEqual(plan.selected, [])
  assert.equal(plan.missing[0].missing, 62)
  assert.equal(plan.craft[0].status, 'planned')
  assert.equal(f.db.getBalance(f.user.uuid, 'missing-box'), 1)
})
