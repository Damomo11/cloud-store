'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')

const item = { itemKey: 'slot-test-stone', itemId: 'minecraft:stone', displayName: 'Stone', nbtJson: '', metaJson: '' }
const other = { ...item, itemKey: 'slot-test-dirt', itemId: 'minecraft:dirt', displayName: 'Dirt' }

function fixture (t) {
  const db = new StoreDb(':memory:', { admins: [], momoOwner: '__momo__' })
  t.after(() => db.close())
  db.upsertItem(item)
  db.upsertItem(other)
  db.upsertChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'minecraft:barrel' })
  return db
}

function seed (db, owner, amounts, key = item.itemKey, offset = 0) {
  // Explicit fields make direct seeding independent of physical snapshot helpers.
  const stmt = db.db.prepare('INSERT INTO slot_ledger (x,y,z,slot,owner_uuid,item_key,amount) VALUES (1,2,3,?,?,?,?)')
  for (let i = 0; i < amounts.length; i++) stmt.run(offset + i, owner, key, amounts[i])
}

function assertSummary (db) {
  const actual = db.db.prepare('SELECT owner_uuid, item_key, amount FROM balances WHERE amount > 0 ORDER BY owner_uuid,item_key').all()
  const expected = db.db.prepare(`SELECT owner_uuid,item_key,SUM(amount) AS amount FROM (
    SELECT owner_uuid,item_key,amount FROM slot_ledger UNION ALL
    SELECT owner_uuid,item_key,amount FROM slot_ledger_unlocated
  ) GROUP BY owner_uuid,item_key ORDER BY owner_uuid,item_key`).all()
  assert.deepEqual(actual, expected)
}

const snapshot = amounts => amounts.map((amount, slot) => ({ ...item, slot, amount })).filter(row => row.amount > 0)

test('startup trusts allocated slots over stale physical cache and inconsistent old balances', t => {
  const db = fixture(t)
  seed(db, 'alice', [8, 5])
  db.db.prepare('INSERT INTO chest_slots (chest_id,slot,item_key,amount) VALUES (?,0,?,2)').run('1,2,3', other.itemKey)
  db.db.prepare('UPDATE balances SET amount = 1').run()
  db.db.prepare('DELETE FROM slot_ledger_state').run()
  db.slotLedgerReady = false
  db.markSlotLedgerPending('1,2,3', { owner: 'alice', takeKeys: [item.itemKey] }, 'bot-a')
  db.ensureSlotLedgerReady()
  assert.equal(db.getBalance('alice', item.itemKey), 13)
  assert.equal(db.listSlotOwners('1,2,3').get(0), 'alice')
  assert.equal(db.listSlotLedgerPending().length, 1)
  assert.equal(db.db.prepare('SELECT item_key FROM chest_slots').get().item_key, other.itemKey)
  assertSummary(db)
})

test('legacy data without allocated slots fails cutover without destroying old summaries', t => {
  const db = fixture(t)
  db.db.prepare('DELETE FROM slot_ledger_state').run()
  db.db.prepare('INSERT INTO balances(owner_uuid,item_key,amount) VALUES (?,?,4)').run('alice', item.itemKey)
  db.slotLedgerReady = false
  assert.throws(() => db.ensureSlotLedgerReady(), /尚未预填/)
  assert.equal(db.slotLedgerReady, false)
  assert.equal(db.getBalance('alice', item.itemKey), 4)
})

test('exact whole-slot transfer finds non-greedy combinations and never overshoots', t => {
  const db = fixture(t)
  seed(db, 'alice', [6, 5, 5])
  assert.deepEqual(db.transferBalance('alice', 'bob', item.itemKey, 10), { unlocated: 0, located: 10, total: 10 })
  assert.equal(db.getBalance('alice', item.itemKey), 6)
  assert.throws(() => db.transferBalance('alice', 'bob', item.itemKey, 4), /整格/)
  assert.equal(db.getBalance('bob', item.itemKey), 10)
  assert.deepEqual(db.transferBalance('bob', 'bob', item.itemKey, 5), { unlocated: 0, located: 0, total: 0 })
  assertSummary(db)
})

test('transfer combines unlocated and whole slots without greedy false failure', t => {
  const db = fixture(t)
  seed(db, 'alice', [8])
  db.adjustUnlocated('alice', item.itemKey, 3)
  assert.deepEqual(db.transferBalance('alice', 'bob', item.itemKey, 10), { unlocated: 2, located: 8, total: 10 })
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 1)
  assertSummary(db)
})

test('failed transfers and owner moves roll back unlocated, slots, and summary together', t => {
  const db = fixture(t)
  seed(db, 'alice', [5])
  db.adjustUnlocated('alice', item.itemKey, 2)
  db.db.exec("CREATE TRIGGER reject_bob BEFORE UPDATE OF owner_uuid ON slot_ledger WHEN NEW.owner_uuid = 'bob' BEGIN SELECT RAISE(ABORT, 'injected owner failure'); END")
  assert.throws(() => db.transferBalance('alice', 'bob', item.itemKey, 6), /injected/)
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 2)
  assert.equal(db.getBalance('bob', item.itemKey), 0)
  assert.throws(() => db.moveOwnerLedger('alice', 'bob'), /injected/)
  assert.equal(db.listSlotOwners('1,2,3').get(0), 'alice')
  assert.throws(() => db.adjustUnlocated('alice', item.itemKey, -3), /不够扣/)
  assert.throws(() => db.adjustUnlocated('alice', item.itemKey, Number.MAX_SAFE_INTEGER), /安全整数/)
  assertSummary(db)
})

test('admin subtraction cancels claims; momo located subtraction rejects without pretending success', t => {
  const db = fixture(t)
  seed(db, db.momoOwner, [5])
  db.adjustUnlocated(db.momoOwner, item.itemKey, 3)
  assert.equal(db.adjustBalance(db.momoOwner, item.itemKey, -2), 6)
  assert.throws(() => db.adjustBalance(db.momoOwner, item.itemKey, -2), /已定位实物/)
  assert.equal(db.getUnlocatedAmount(db.momoOwner, item.itemKey), 1)
  db.adjustUnlocated('alice', item.itemKey, 3)
  db.adjustBalance('alice', item.itemKey, -3)
  assert.equal(db.getUnlocatedAmount(db.momoOwner, item.itemKey), 1)
  assertSummary(db)
})

test('mixed admin subtraction chooses representable slots rather than greedily exhausting claims', t => {
  const db = fixture(t)
  seed(db, 'alice', [8])
  db.adjustUnlocated('alice', item.itemKey, 3)
  assert.equal(db.adjustBalance('alice', item.itemKey, -10), 1)
  assert.equal(db.getBalance(db.momoOwner, item.itemKey), 8)
  assert.equal(db.getUnlocatedAmount(db.momoOwner, item.itemKey), 0)
  assertSummary(db)
})

test('slot losses accumulate by kind and remain open after totals reconciliation', t => {
  const db = fixture(t)
  seed(db, 'alice', [5, 6])
  db.addInventoryMismatch('extra', 'alice', 'Alice', item, 1)
  db.replaceChestSlots('1,2,3', snapshot([3, 2]), { cause: 'sync' })
  db.replaceChestSlots('1,2,3', snapshot([2, 2]), { cause: 'sync' })
  db.reconcileTotalsToMomo([{ ...item, amount: 4 }])
  const missing = db.db.prepare("SELECT amount,balance_adjusted AS adjusted,status FROM inventory_mismatches WHERE kind='missing'").all()
  assert.deepEqual(missing, [{ amount: 7, adjusted: 7, status: 'open' }])
  db.replaceChestSlots('1,2,3', [...snapshot([2, 2]), { ...other, slot: 2, amount: 3 }, { ...other, slot: 3, amount: 4 }], { cause: 'sync' })
  const extra = db.db.prepare("SELECT amount FROM inventory_mismatches WHERE kind='extra' AND owner_uuid=? AND item_key=?").get(db.momoOwner, other.itemKey)
  assert.equal(extra.amount, 7)
  assertSummary(db)
})

test('unlocated missing reports never fabricate deducted amounts or duplicate report coverage', t => {
  const db = fixture(t)
  seed(db, 'alice', [4])
  const report = [{ ...item, amount: 3 }]
  assert.equal(db.deductConfirmedMissing('alice', 'Alice', report)[0].deducted, 0)
  db.deductConfirmedMissing('alice', 'Alice', report)
  assert.equal(db.getBalance('alice', item.itemKey), 4)
  const row = db.db.prepare("SELECT SUM(amount) AS amount,SUM(balance_adjusted) AS adjusted FROM inventory_mismatches WHERE kind='missing'").get()
  assert.deepEqual(row, { amount: 3, adjusted: 0 })
  assert.equal(db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='sync_deduct'").get().n, 0)
})

test('pending contexts preserve bot scope, merge evidence, and reject conflicting ownership', t => {
  const db = fixture(t)
  db.markSlotLedgerPending('1,2,3', { takeKeys: [item.itemKey], ownerByKey: new Map([[item.itemKey, 'alice']]) }, 'a')
  db.markSlotLedgerPending('1,2,3', { takeKeys: [other.itemKey], ownerBySlot: { 2: 'bob' } }, 'a')
  db.markSlotLedgerPending('1,2,3', { cause: 'withdraw' }, 'b')
  assert.equal(db.listSlotLedgerPending().length, 2)
  assert.deepEqual(db.listSlotLedgerPending()[0].context.takeKeys, [item.itemKey, other.itemKey])
  assert.throws(() => db.markSlotLedgerPending('1,2,3', { ownerByKey: { [item.itemKey]: 'bob' } }, 'a'), /主人冲突/)
  db.clearSlotLedgerPending('1,2,3', 'a')
  assert.equal(db.listSlotLedgerPending()[0].botId, 'b')
  db.saveRecoveryTask({ type: 'return', ownersByKey: [[item.itemKey, 'alice']], items: [{ ...item, amount: 2, ownerUuid: 'alice' }] }, 'b')
  assert.deepEqual(db.getRecoveryTask('b').ownersByKey, [[item.itemKey, 'alice']])
})

test('pending snapshot evidence defers key migration and blocks destructive maintenance', t => {
  const db = fixture(t)
  seed(db, 'alice', [4])
  db.markSlotLedgerPending('1,2,3', { owner: 'alice' }, 'a')
  assert.deepEqual(db.setCatalog({}), { deferred: true })
  assert.throws(() => db.removeChests(['1,2,3']), /待确认/)
  assert.equal(db.listChests().length, 1)
  assert.equal(db.getBalance('alice', item.itemKey), 4)
  assert.throws(() => db.clearInventoryData(), /未确认/)
  assert.equal(db.listSlotLedgerPending().length, 1)
})

test('authoritative removal atomically consumes only matching momo-source claim and retry is idempotent', t => {
  const db = fixture(t)
  seed(db, db.momoOwner, [10])
  seed(db, 'carol', [5], item.itemKey, 1)
  db.adjustUnlocated('alice', item.itemKey, 5)
  const context = { takeKeys: [item.itemKey], claims: [{ ownerUuid: 'alice', itemKey: item.itemKey, slots: [0, 1], limit: 4 }] }
  db.markSlotLedgerPending('1,2,3', context, 'a')
  const rows = snapshot([6, 3])
  db.replaceChestSlots('1,2,3', rows, context)
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 1)
  db.replaceChestSlots('1,2,3', rows, context)
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 1)
  assert.equal(db.listSlotLedgerPending().length, 1)
  assertSummary(db)
})

test('credit claims settle only owner-matching increases and failed snapshot rolls everything back', t => {
  const db = fixture(t)
  db.adjustUnlocated('alice', item.itemKey, 6)
  const context = { owner: 'alice', creditClaims: [{ ownerUuid: 'alice', itemKey: item.itemKey, limit: 4 }] }
  db.db.exec("CREATE TRIGGER reject_claim BEFORE UPDATE ON slot_ledger_unlocated BEGIN SELECT RAISE(ABORT, 'injected claim failure'); END")
  assert.throws(() => db.replaceChestSlots('1,2,3', snapshot([4]), context), /injected/)
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM slot_ledger').get().n, 0)
  assert.equal(db.getBalance('alice', item.itemKey), 6)
  db.db.exec('DROP TRIGGER reject_claim')
  const changes = db.replaceChestSlots('1,2,3', snapshot([4]), context)
  assert.deepEqual(changes.creditedClaims, [{ ownerUuid: 'alice', itemKey: item.itemKey, amount: 4 }])
  assert.equal(db.getBalance('alice', item.itemKey), 6)
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 2)
  db.replaceChestSlots('1,2,3', snapshot([4]), context)
  assert.equal(db.getUnlocatedAmount('alice', item.itemKey), 2)
  assertSummary(db)
})

test('effective reservations avoid subtracting already-taken held stock twice across lazy tables', t => {
  const db = fixture(t)
  seed(db, 'alice', [10])
  db.reserveInventory('craft:x', [{ ownerUuid: 'alice', ...item, amount: 8 }])
  assert.equal(db.getCraftAvailableItems('alice')[0].amount, 2)
  db.db.exec('CREATE TABLE craft_operations(id TEXT PRIMARY KEY,state TEXT,phase TEXT,owner_json TEXT,data_json TEXT)')
  db.db.prepare('INSERT INTO craft_operations VALUES (?,?,?,?,?)').run('craft:x', 'running', 'withdrawing', JSON.stringify({ uuid: 'alice' }), JSON.stringify({ held: [{ ...item, amount: 3 }] }))
  db.replaceChestSlots('1,2,3', snapshot([7]), { takeKeys: [item.itemKey] })
  assert.equal(db.getCraftAvailableItems('alice')[0].amount, 2)
  db.db.exec('CREATE TABLE packing_operations(id TEXT PRIMARY KEY,state TEXT,owner_json TEXT,data_json TEXT)')
  db.db.prepare('UPDATE inventory_reservations SET reservation_id=?').run('packing:x')
  db.db.prepare('INSERT INTO packing_operations VALUES (?,?,?,?)').run('packing:x', 'running', JSON.stringify({ uuid: 'alice' }), JSON.stringify({ held: [], product: item, packedInputs: [{ ...item, amount: 3 }], withdrawalProof: { withdrawn: [{ ...item, amount: 3 }] } }))
  assert.equal(db.getCraftAvailableItems('alice')[0].amount, 2)
  db.db.prepare('UPDATE packing_operations SET data_json=?').run(JSON.stringify({ held: [], storedProof: {} }))
  assert.equal(db.getCraftAvailableItems('alice').length, 0)
  assertSummary(db)
})

test('same slot, name and quantity retain ownership across an unknown server update without globally merging variants', t => {
  const db = fixture(t)
  const updated = { ...item, itemKey: 'stone-new-components', metaJson: '{"components":[{"type":"item_model","data":"plugin:new"}]}' }
  seed(db, 'alice', [5, 7])
  const changes = db.replaceChestSlots('1,2,3', [{ ...updated, slot: 0, amount: 5 }, { ...item, slot: 1, amount: 7 }], { cause: 'sync' })
  assert.equal(db.getBalance('alice', updated.itemKey), 5)
  assert.equal(db.getBalance('alice', item.itemKey), 7)
  assert.equal(db.getBalance(db.momoOwner, updated.itemKey), 0)
  assert.equal(changes.reidentified.length, 1)
  assert.deepEqual([changes.added.length, changes.removed.length], [0, 0])
  assert.equal(db.db.prepare('SELECT COUNT(*) n FROM inventory_mismatches').get().n, 0)
  assert.equal(db.db.prepare("SELECT COUNT(*) n FROM transactions WHERE type='item_identity_update'").get().n, 1)
  db.replaceChestSlots('1,2,3', [{ ...updated, slot: 0, amount: 5 }, { ...item, slot: 1, amount: 7 }])
  assert.equal(db.db.prepare("SELECT COUNT(*) n FROM transactions WHERE type='item_identity_update'").get().n, 1)
  assertSummary(db)
})

test('continuity does not infer ownership across slots, quantities, explicit owners or manual labels', t => {
  for (const mode of ['moved', 'count', 'owner', 'manual', 'container', 'name', 'type']) {
    const db = fixture(t)
    const old = mode === 'container' ? { ...item, itemKey: 'box-old', itemId: 'minecraft:shulker_box' } : item
    db.upsertItem(old)
    seed(db, 'alice', [5], old.itemKey)
    const updated = { ...old, itemKey: `new-${mode}`,
      ...(mode === 'name' ? { displayName: 'Different' } : {}),
      ...(mode === 'type' ? { itemId: 'minecraft:dirt' } : {}) }
    if (mode === 'manual') db.db.prepare('UPDATE items SET display_name_manual=1 WHERE item_key=?').run(old.itemKey)
    const changes = db.replaceChestSlots('1,2,3', [{ ...updated, slot: mode === 'moved' ? 1 : 0, amount: mode === 'count' ? 4 : 5 }], mode === 'owner' ? { owner: 'bob' } : {})
    assert.equal(changes.reidentified.length, 0, mode)
    assert.equal(db.getBalance('alice', updated.itemKey), 0, mode)
    assert.equal(db.getBalance(mode === 'owner' ? 'bob' : db.momoOwner, updated.itemKey), mode === 'count' ? 4 : 5, mode)
    assertSummary(db)
  }
})

test('failed identity-update audit rolls back slot, summary and physical cache together', t => {
  const db = fixture(t)
  seed(db, 'alice', [5])
  db.db.exec("CREATE TRIGGER fail_identity_audit BEFORE INSERT ON transactions WHEN NEW.type='item_identity_update' BEGIN SELECT RAISE(ABORT,'audit failure'); END")
  const updated = { ...item, itemKey: 'new-failing-identity' }
  assert.throws(() => db.replaceChestSlots('1,2,3', [{ ...updated, slot: 0, amount: 5 }]), /audit failure/)
  assert.equal(db.getBalance('alice', item.itemKey), 5)
  assert.equal(db.getBalance('alice', updated.itemKey), 0)
  assert.equal(db.getItemByKey(updated.itemKey), null)
  assertSummary(db)
})

test('slot evidence caps explanations and old pending keys retain a reviewable adjustment', t => {
  const db = fixture(t)
  seed(db, 'alice', [5, 5])
  const context = { takeKeys: [item.itemKey], takes: [{ slot: 0, ownerUuid: 'alice', itemKey: item.itemKey, amount: 1 }] }
  db.markSlotLedgerPending('1,2,3', context, 'a')
  db.markSlotLedgerPending('1,2,3', context, 'a')
  db.replaceChestSlots('1,2,3', snapshot([3, 4]), db.listSlotLedgerPending()[0].context)
  db.replaceChestSlots('1,2,3', snapshot([2, 4]), { takeKeys: [item.itemKey] })
  const row = db.db.prepare("SELECT amount, balance_adjusted AS adjusted, note FROM inventory_mismatches WHERE owner_uuid='alice'").get()
  assert.equal(row.amount, 3)
  assert.equal(row.adjusted, 3)
  assert.match(row.note, /复核/)
})
