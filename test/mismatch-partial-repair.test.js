'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')

function fixture (t) {
  const db = new StoreDb(':memory:', { admins: [], momoOwner: '__momo__' })
  t.after(() => db.close())
  const oldBox = { itemKey: 'old-box', itemId: 'minecraft:shulker_box', displayName: 'Box', nbtJson: '', metaJson: '' }
  const box = { ...oldBox, itemKey: 'new-box' }
  db.upsertItem(oldBox)
  db.upsertItem(box)
  db.upsertChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' })
  const slots = count => Array.from({ length: count }, (_, slot) => ({ ...box, slot, amount: 1 }))
  db.replaceChestSlots('1,2,3', slots(4), { cause: 'deposit', owner: db.momoOwner })
  db.addInventoryMismatch('extra', db.momoOwner, 'momo', box, 4, '', 4)
  db.addInventoryMismatch('missing', 'alice', 'Alice', oldBox, 2, '', 2)
  // Both archives identify the same contents; this regression targets the
  // remaining audit counters after the existing ownership transfer succeeds.
  db.catalog = { shulkerLooseSignatures: () => ({ current: 'same-content', legacy: '' }), extractShulkerContents: () => [] }
  const extraId = db.db.prepare("SELECT id FROM inventory_mismatches WHERE kind='extra'").get().id
  const extra = () => db.db.prepare('SELECT amount,balance_adjusted AS adjusted,status,note FROM inventory_mismatches WHERE id=?').get(extraId)
  assert.equal(db.repairMomoExtrasViaMismatches().movedAmount, 2)
  return { db, box, extraId, extra, add: () => db.replaceChestSlots('1,2,3', slots(5), { cause: 'sync' }) }
}

test('partial fingerprint repair reduces both remaining counters before a later slot addition', t => {
  const f = fixture(t)
  assert.deepEqual({ amount: f.extra().amount, adjusted: f.extra().adjusted }, { amount: 2, adjusted: 2 })
  f.add()
  assert.deepEqual({ amount: f.extra().amount, adjusted: f.extra().adjusted }, { amount: 3, adjusted: 3 })
  assert.equal(f.db.getBalance('alice', f.box.itemKey), 2)
  assert.equal(f.db.getBalance(f.db.momoOwner, f.box.itemKey), 3)
  assert.equal(f.db.db.prepare('SELECT SUM(amount) AS n FROM slot_ledger').get().n, 5)
})

test('legacy partial-repair counters remain reviewable while new physical additions get their own row', t => {
  const f = fixture(t)
  f.db.db.prepare("UPDATE inventory_mismatches SET balance_adjusted=4,note='已回配 2，剩余留待人工复核' WHERE id=?").run(f.extraId)
  f.add()
  assert.equal(f.extra().amount, 2)
  assert.equal(f.extra().adjusted, 4)
  assert.equal(f.extra().status, 'open')
  assert.match(f.extra().note, /新增变化另列/)
  const next = f.db.db.prepare("SELECT amount,balance_adjusted AS adjusted FROM inventory_mismatches WHERE kind='extra' AND id>?").all(f.extraId)
  assert.deepEqual(next, [{ amount: 1, adjusted: 1 }])
  assert.equal(f.db.getBalance('alice', f.box.itemKey), 2)
  assert.equal(f.db.getBalance(f.db.momoOwner, f.box.itemKey), 3)
})

test('unexplained invalid counters still roll back the slot refresh', t => {
  const f = fixture(t)
  f.db.db.prepare("UPDATE inventory_mismatches SET balance_adjusted=4,note='unexplained' WHERE id=?").run(f.extraId)
  assert.throws(f.add, /异常累计数量无效/)
  assert.equal(f.db.getBalance(f.db.momoOwner, f.box.itemKey), 2)
  assert.equal(f.db.db.prepare('SELECT SUM(amount) AS n FROM slot_ledger').get().n, 4)
})

test('legacy recovery never accepts an invalid new increment', t => {
  const f = fixture(t)
  f.db.db.prepare("UPDATE inventory_mismatches SET balance_adjusted=4,note='已回配 2，剩余留待人工复核' WHERE id=?").run(f.extraId)
  for (const [amount, adjusted] of [[1, 2], [0, 0], [-1, 0], [0.5, 0], [1, -1], [NaN, 0]]) {
    assert.throws(() => f.db.accumulateInventoryMismatch('extra', f.db.momoOwner, 'momo', f.box, amount, '', adjusted), /异常累计数量无效/)
  }
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM inventory_mismatches WHERE kind='extra'").get().n, 1)
})
