const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const CraftLedger = require('../src/craft/ledger')
const { DEFAULT_CONFIG } = require('../src/config')

const apple = { itemKey: 'apple:plain', itemId: 'minecraft:golden_apple', displayName: '金苹果', nbtJson: '', metaJson: '' }
const bow = { itemKey: 'bow:plain', itemId: 'minecraft:bow', displayName: '弓', nbtJson: '', metaJson: '' }

function fixture (t) {
  const db = new StoreDb(':memory:', structuredClone(DEFAULT_CONFIG))
  const ledger = new CraftLedger(db)
  t.after(() => db.close())
  db.addBalanceItems('alice', [{ ...apple, amount: 10 }, { ...bow, amount: 8 }])
  return { db, ledger }
}

test('targeted availability never parses an unrelated craft journal', t => {
  const { db, ledger } = fixture(t)
  ledger.begin({ id: 'craft:unrelated', botId: 'bot-a', owner: { uuid: 'alice' }, actor: 'Alice',
    allocations: [{ ...bow, amount: 4 }], data: { held: [], pending: null, diagnosticPadding: 'unrelated-journal' } })
  let unrelatedReads = 0
  // Count journal validation instead of asserting wall-clock speed. The old
  // owner-first query evaluates this unrelated reservation before item_id.
  db.db.function('json_valid', { deterministic: true }, value => {
    if (String(value).includes('unrelated-journal')) unrelatedReads++
    try { JSON.parse(value); return 1 } catch { return 0 }
  })
  assert.deepEqual(db.getOwnerItemsByItemId('alice', apple.itemId), [{ ownerUuid: 'alice', ...apple, amount: 10 }])
  assert.deepEqual(db.getOwnerItemsByItemId('alice', 'minecraft:missing'), [])
  assert.equal(unrelatedReads, 0)
  assert.equal(ledger.pending('bot-a').length, 1)
})

test('targeted availability retains held-input and pending-return reservation semantics', t => {
  const { db, ledger } = fixture(t)
  let op = ledger.begin({ id: 'craft:apples', botId: 'bot-a', owner: { uuid: 'alice' }, actor: 'Alice',
    allocations: [{ ...apple, amount: 6 }], data: { held: [], pending: null } })
  const available = () => db.getOwnerItemsByItemId('alice', apple.itemId).reduce((sum, item) => sum + item.amount, 0)
  assert.equal(available(), 4)
  // Three inputs have already left storage and must not be subtracted twice.
  db.adjustBalance('alice', apple.itemKey, -3)
  op = ledger.checkpoint(op.id, 'withdrawing', { ...op.data, held: [{ ...apple, amount: 3 }] })
  assert.equal(available(), 4)
  assert.deepEqual(db.getOwnerItemsByItemId('alice', apple.itemId), db.getOwnerItemsByItemKey('alice', apple.itemKey))
  // A return credits physical stock before its confirmation; reserve all six.
  db.adjustBalance('alice', apple.itemKey, 3)
  op = ledger.checkpoint(op.id, 'storing', { ...op.data })
  assert.equal(available(), 4)
  op = ledger.markRecovery(op.id, 'unconfirmed return', { ...op.data, recoveryPhase: 'storing' })
  assert.equal(available(), 4)
  op = ledger.checkpoint(op.id, 'ready', { ...op.data, held: [], pending: null })
  ledger.finish(op.id, 'failed', 'safely returned')
  assert.equal(available(), 10)
})

test('targeted availability preserves exact variants, ordinary reservations and owner isolation', t => {
  const { db } = fixture(t)
  const named = { ...apple, itemKey: 'apple:named', nbtJson: '{"name":"gift"}' }
  db.addBalanceItems('alice', [{ ...named, amount: 3 }])
  db.addBalanceItems('bob', [{ ...apple, amount: 20 }])
  db.reserveInventory('withdraw:alice', [{ ownerUuid: 'alice', ...apple, amount: 10 }])
  assert.deepEqual(db.getOwnerItemsByItemId('alice', apple.itemId), [{ ownerUuid: 'alice', ...named, amount: 3 }])
  assert.equal(db.getOwnerItemsByItemId('bob', apple.itemId)[0].amount, 20)
  db.releaseInventoryReservation('withdraw:alice')
  assert.deepEqual(db.getOwnerItemsByItemId('alice', apple.itemId).map(item => [item.itemKey, item.amount]),
    [[apple.itemKey, 10], [named.itemKey, 3]])
})
