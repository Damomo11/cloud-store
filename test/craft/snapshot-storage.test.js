'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { DEFAULT_CONFIG } = require('../../src/config')

const owner = { uuid: 'alice', username: 'Alice' }
const plain = { itemKey: 'plank|plain', itemId: 'minecraft:oak_planks', displayName: 'Planks', nbtJson: '', metaJson: '' }
const named = { ...plain, itemKey: 'plank|named', displayName: 'Named planks', nbtJson: '{"name":"keepsake"}' }
const qty = (item, amount) => ({ ...item, amount })

function fixture (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-snapshot-storage-'))
  const dbPath = path.join(directory, 'store.sqlite')
  const config = structuredClone(DEFAULT_CONFIG)
  let db = new StoreDb(dbPath, config)
  let ledger = new CraftLedger(db)
  db.addBalanceItems(owner.uuid, [qty(plain, 8), qty(named, 3)])
  t.after(() => { if (db.db.open) db.close(); fs.rmSync(directory, { recursive: true, force: true }) })
  return {
    get db () { return db },
    get ledger () { return ledger },
    begin (data) {
      return ledger.begin({ id: 'craft:snapshot', botId: 'bot-a', owner, allocations: [qty(plain, 4)],
        data: { held: [], pending: null, stepIndex: 0, ...data } })
    },
    stored () {
      return JSON.parse(db.db.prepare('SELECT data_json FROM craft_operations WHERE id = ?').get('craft:snapshot').data_json)
    },
    reopen () { db.close(); db = new StoreDb(dbPath, config); ledger = new CraftLedger(db) }
  }
}

test('warehouse snapshots persist quantities without duplicating catalog metadata', t => {
  const f = fixture(t)
  const large = { ...named, nbtJson: JSON.stringify({ name: 'large', data: 'x'.repeat(128 * 1024) }) }
  f.db.upsertItem(large)
  const totals = [qty(plain, 8), qty(large, 3)]
  const data = {
    physicalTotals: totals,
    physicalLedgerTotals: totals,
    accountTotalsAtStart: totals,
    recoveryBaseline: totals,
    recoveryLedgerBaseline: totals,
    recoveryIntent: { phase: 'withdrawing', baseline: totals, ledgerBaseline: totals, observed: [] }
  }
  const original = structuredClone(data)
  const operation = f.begin(data)
  const stored = f.stored()
  const quantities = totals.map(({ itemKey, amount }) => ({ itemKey, amount }))
  const sorted = rows => [...rows].sort((a, b) => a.itemKey.localeCompare(b.itemKey))
  for (const field of ['physicalTotals', 'physicalLedgerTotals', 'accountTotalsAtStart', 'recoveryBaseline', 'recoveryLedgerBaseline']) {
    assert.deepEqual(sorted(stored[field]), sorted(quantities))
    assert.deepEqual(sorted(operation.data[field]), sorted(totals))
  }
  assert.deepEqual(stored.recoveryIntent.baseline, quantities)
  assert.deepEqual(stored.recoveryIntent.ledgerBaseline, quantities)
  assert.deepEqual(operation.data.recoveryIntent.baseline, totals)
  assert.ok(Buffer.byteLength(JSON.stringify(stored)) < Buffer.byteLength(JSON.stringify(data)) / 20)
  assert.deepEqual(data, original, 'encoding may not mutate the caller or its recovery baseline')
  assert.equal(f.db.getBalance(owner.uuid, plain.itemKey), 8)
  assert.equal(f.db.getBalance(owner.uuid, named.itemKey), 3)
})

test('old full snapshots reopen unchanged and become compact at the next checkpoint', t => {
  const f = fixture(t)
  f.begin({})
  const legacy = { held: [], pending: null, stepIndex: 0, physicalTotals: [qty(named, 3)] }
  const encoded = JSON.stringify(legacy)
  f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?').run(encoded, 'craft:snapshot')
  f.reopen()
  assert.deepEqual(f.ledger.get('craft:snapshot').data, legacy)
  assert.equal(f.db.db.prepare('SELECT data_json FROM craft_operations WHERE id = ?').get('craft:snapshot').data_json, encoded)
  f.ledger.checkpoint('craft:snapshot', 'withdrawing', legacy)
  assert.deepEqual(f.stored().physicalTotals, [{ itemKey: named.itemKey, amount: 3 }])
  f.reopen()
  assert.deepEqual(f.ledger.get('craft:snapshot').data.physicalTotals, legacy.physicalTotals)
  assert.equal(f.ledger.listCraftReservations('craft:snapshot')[0].amount, 4)
})

test('unregistered items and batch evidence keep their complete recovery metadata', t => {
  const f = fixture(t)
  const unknown = { ...named, itemKey: 'output|not-yet-registered', metaJson: '{"custom":"output"}' }
  const pending = { stepId: '0:0+1', before: [qty(plain, 2)], expectedProduced: [qty(unknown, 1)] }
  const operation = f.begin({ physicalTotals: [qty(plain, 8), qty(unknown, 1)], held: [qty(unknown, 1)], pending,
    recoveryIntent: { baseline: [qty(unknown, 1)], pending, observed: [qty(unknown, 1)] } })
  const stored = f.stored()
  assert.deepEqual(stored.physicalTotals[1], qty(unknown, 1))
  assert.deepEqual(stored.held, operation.data.held)
  assert.deepEqual(stored.pending, pending)
  assert.deepEqual(stored.recoveryIntent.pending, pending)
  assert.deepEqual(stored.recoveryIntent.observed, [qty(unknown, 1)])
  f.reopen()
  assert.deepEqual(f.ledger.get('craft:snapshot').data.physicalTotals, [qty(plain, 8), qty(unknown, 1)])
})

test('historical metadata differences are preserved instead of replaced by the current catalog', t => {
  const f = fixture(t)
  const historical = { ...named, nbtJson: '{"name":"original evidence"}', metaJson: '{"version":"old"}' }
  f.begin({ physicalTotals: [qty(plain, 8), qty(historical, 3)], accountTotalsAtStart: [qty(historical, 3)] })
  const stored = f.stored()
  assert.deepEqual(stored.physicalTotals[0], { itemKey: plain.itemKey, amount: 8 })
  assert.deepEqual(stored.physicalTotals[1], qty(historical, 3))
  assert.deepEqual(stored.accountTotalsAtStart, [qty(historical, 3)])
  assert.deepEqual(stored.physicalLedgerTotals.find(row => row.itemKey === named.itemKey), { itemKey: named.itemKey, amount: 3 })
  f.reopen()
  const operation = f.ledger.get('craft:snapshot')
  assert.deepEqual(operation.data.physicalTotals[1], qty(historical, 3))
  assert.deepEqual(operation.data.physicalLedgerTotals.find(row => row.itemKey === named.itemKey), qty(named, 3))
})

test('a missing catalog reference fails closed without releasing the operation reservation', t => {
  const f = fixture(t)
  f.begin({ physicalTotals: [qty(plain, 8)] })
  const stored = f.stored()
  stored.physicalTotals = [{ itemKey: 'missing|catalog-entry', amount: 8 }]
  f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?').run(JSON.stringify(stored), 'craft:snapshot')
  assert.throws(() => f.ledger.get('craft:snapshot'), /snapshot.*(catalog|metadata|missing)/i)
  assert.equal(f.ledger.listCraftReservations('craft:snapshot')[0].amount, 4)
  assert.equal(f.db.getBalance(owner.uuid, plain.itemKey), 8)
})

test('malformed compact quantities and unknown snapshot formats retain reservations', t => {
  const f = fixture(t)
  f.begin({ physicalTotals: [qty(plain, 8)] })
  const stored = f.stored()
  for (const amount of [0.5, -1, Number.MAX_SAFE_INTEGER + 1]) {
    const corrupt = { ...stored, physicalTotals: [{ itemKey: plain.itemKey, amount }] }
    f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?').run(JSON.stringify(corrupt), 'craft:snapshot')
    assert.throws(() => f.ledger.get('craft:snapshot'), /snapshot quantity/)
    assert.equal(f.ledger.listCraftReservations('craft:snapshot')[0].amount, 4)
  }
  f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?')
    .run(JSON.stringify({ ...stored, snapshotFormat: 'unknown-version' }), 'craft:snapshot')
  assert.throws(() => f.ledger.get('craft:snapshot'), /snapshot format/)
  assert.equal(f.ledger.listCraftReservations('craft:snapshot')[0].amount, 4)
  f.db.db.prepare('UPDATE craft_operations SET data_json = ? WHERE id = ?').run(JSON.stringify(stored), 'craft:snapshot')
  assert.throws(() => f.ledger.checkpoint('craft:snapshot', 'withdrawing', { ...stored, snapshotFormat: 'unknown-version' }), /snapshot format/)
  assert.deepEqual(f.stored(), stored, 'a writer may not silently downgrade an unknown format')
})

test('completed history stays readable after an explicit inventory catalog clear', t => {
  const f = fixture(t)
  f.begin({ physicalTotals: [qty(plain, 8)] })
  f.ledger.finish('craft:snapshot', 'complete')
  f.db.clearInventoryData()
  const operation = f.ledger.get('craft:snapshot')
  assert.equal(operation.state, 'completed')
  assert.deepEqual(operation.data.physicalTotals, [{ itemKey: plain.itemKey, amount: 8 }])
  assert.equal(f.ledger.finish('craft:snapshot', 'complete').state, 'completed')
})

test('batch confirmation keeps snapshots compact and remains idempotent after restart', t => {
  const f = fixture(t)
  const output = { ...plain, itemKey: 'stick|produced', itemId: 'minecraft:stick', displayName: 'Sticks' }
  const before = [qty(plain, 4)]
  const consumed = [qty(plain, 2)]
  const produced = [qty(output, 4)]
  const after = [qty(plain, 2), ...produced]
  let operation = f.begin({ physicalTotals: [qty(plain, 8), qty(named, 3)] })
  operation = f.ledger.checkpoint(operation.id, 'crafting', { ...operation.data, held: before,
    pending: { stepId: 'batch-1', before, expectedConsumed: consumed, expectedProduced: produced } })
  const data = { ...operation.data, before, after, held: after, pending: null,
    physicalTotals: [qty(plain, 6), qty(named, 3), ...produced] }
  f.ledger.confirm(operation.id, 'batch-1', consumed, produced, data)
  assert.deepEqual(f.stored().physicalTotals.find(row => row.itemKey === output.itemKey), { itemKey: output.itemKey, amount: 4 })
  f.reopen()
  const confirmed = f.ledger.confirm(operation.id, 'batch-1', consumed, produced, data)
  assert.deepEqual(confirmed.data.physicalTotals.find(row => row.itemKey === output.itemKey), qty(output, 4))
  assert.deepEqual(confirmed.data.held, after)
  // The slot ledger changes owner balances on confirmed physical transfers.
  // A conversion journal alone must not debit or credit warehouse slots.
  assert.equal(f.db.getBalance(owner.uuid, plain.itemKey), 8)
  assert.equal(f.db.getBalance(owner.uuid, output.itemKey), 0)
  assert.equal(f.ledger.listCraftReservations(operation.id).find(row => row.itemKey === output.itemKey).amount, 4)
  assert.equal(f.db.db.prepare('SELECT count(*) AS n FROM craft_batches WHERE operation_id = ?').get(operation.id).n, 1)
})

test('confirmed source-box changes keep compact snapshots and exact recovery identities', t => {
  const f = fixture(t)
  const box = { itemKey: 'box|original', itemId: 'minecraft:shulker_box', displayName: 'Box', nbtJson: '', metaJson: '{"contents":8}' }
  const remaining = { ...box, itemKey: 'box|remaining', metaJson: '{"contents":4}' }
  f.db.addBalanceItems(owner.uuid, [qty(box, 1)])
  const allocations = [{ ...qty(plain, 4), withdrawMode: 'shulker_extract', sourceShulkerItemKey: box.itemKey,
    sourceBoxCount: 1, reservationItemKey: box.itemKey, reservationAmount: 1 }]
  f.ledger.begin({ id: 'craft:snapshot', botId: 'bot-a', owner, allocations,
    data: { held: [], pending: null, stepIndex: 0, physicalTotals: [qty(box, 1), qty(plain, 8), qty(named, 3)],
      boxReservations: f.ledger.boxReservations(allocations) } })
  f.db.applyShulkerExtraction(owner.uuid, box.itemKey, remaining, [qty(plain, 4)], owner.username, '',
    { reservationId: 'craft:snapshot', sourceBox: true })
  const stored = f.stored()
  assert.deepEqual(stored.physicalTotals.find(row => row.itemKey === remaining.itemKey), { itemKey: remaining.itemKey, amount: 1 })
  assert.deepEqual(stored.physicalTotals.find(row => row.itemKey === plain.itemKey), { itemKey: plain.itemKey, amount: 12 })
  f.reopen()
  const operation = f.ledger.get('craft:snapshot')
  assert.deepEqual(operation.data.physicalTotals.find(row => row.itemKey === remaining.itemKey), qty(remaining, 1))
  assert.deepEqual(operation.data.boxReservations, [{ itemKey: remaining.itemKey, amount: 1 }])
  // Extracted inputs are held by the bot until a confirmed return updates slots.
  assert.equal(f.db.getBalance(owner.uuid, plain.itemKey), 8)
  assert.equal(f.ledger.listCraftReservations('craft:snapshot').find(row => row.itemKey === plain.itemKey).amount, 4)
  assert.equal(f.db.getBalance(owner.uuid, box.itemKey), 1, 'journal-only source rebasing must not pretend a physical slot transfer occurred')
  assert.equal(f.ledger.listCraftReservations('craft:snapshot').find(row => row.itemKey === remaining.itemKey).amount, 1)
})
