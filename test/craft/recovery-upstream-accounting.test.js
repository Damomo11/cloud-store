const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const CloudStoreWebServer = require('../../src/webServer')
const { DEFAULT_CONFIG } = require('../../src/config')

const diamond = { itemKey: 'diamond|plain', itemId: 'minecraft:diamond', displayName: 'Diamond', nbtJson: '', metaJson: '' }
const stick = { itemKey: 'stick|plain', itemId: 'minecraft:stick', displayName: 'Stick', nbtJson: '', metaJson: '' }
const qty = (item, amount) => ({ ...item, amount })

function fixture (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-recovery-accounting-'))
  const dbPath = path.join(directory, 'store.sqlite')
  const config = structuredClone(DEFAULT_CONFIG)
  let db = new StoreDb(dbPath, config)
  const ledger = new CraftLedger(db)
  const server = new CloudStoreWebServer(db, config, () => null)
  server.requireAdmin = () => ({ username: 'Admin' })
  db.addBalanceItems('alice', [qty(diamond, 10)])
  t.after(() => { if (db.db.open) db.close(); fs.rmSync(directory, { recursive: true, force: true }) })
  return {
    get db () { return db }, ledger, server,
    begin (id = 'craft:a', botId = 'bot-a', data = {}) {
      return ledger.begin({ id, botId, owner: { uuid: 'alice', username: 'Alice' }, target: {}, allocations: [],
        data: { held: [], pending: null, stepIndex: 0, physicalTotals: [qty(diamond, 10)], ...data } })
    },
    reopen () { db.close(); db = new StoreDb(dbPath, config); server.db = db }
  }
}

test('slot refresh records owner losses and unknown extras while a craft journal remains open', t => {
  const f = fixture(t)
  const chestId = '0,64,0'
  f.db.upsertChest({ chestId, x: 0, y: 64, z: 0, blockName: 'barrel' })
  // 把原有无着账实物落库，不能同时保留两份余额。
  f.db.replaceChestSlots(chestId, [{ ...diamond, slot: 0, amount: 10 }], {
    cause: 'deposit', owner: 'alice', creditClaims: [{ ownerUuid: 'alice', itemKey: diamond.itemKey, limit: 10 }]
  })
  f.begin()
  f.db.replaceChestSlots(chestId, [{ ...diamond, slot: 0, amount: 8 }, { ...stick, slot: 1, amount: 4 }], { cause: 'sync' })
  const plain = f.db.reconcileTotalsToMomo([qty(diamond, 8), qty(stick, 4)])
  assert.deepEqual(plain.addedToMomo, [], 'slot refresh has already booked the unknown extra to momo')
  assert.deepEqual(plain.unresolved, [])
  const result = f.db.reconcileTotalsToMomo([qty(diamond, 8), qty(stick, 4)], 'craft:a')
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  assert.equal(f.db.getBalance(f.db.momoOwner, stick.itemKey), 4)
  assert.deepEqual(result.addedToMomo, [])
  const missing = f.db.db.prepare("SELECT amount, balance_adjusted FROM inventory_mismatches WHERE kind = 'missing'").get()
  assert.deepEqual(missing, { amount: 2, balance_adjusted: 2 })
  const extra = f.db.db.prepare("SELECT owner_uuid AS owner, amount FROM inventory_mismatches WHERE kind = 'extra'").get()
  assert.deepEqual(extra, { owner: f.db.momoOwner, amount: 4 })
  assert.doesNotThrow(() => f.db.adjustBalance('alice', diamond.itemKey, 1))
})

test('plain reconciliation defers pending-craft reservation keys instead of draining them', t => {
  const f = fixture(t)
  // 与上一条同形状，但恢复单带着 diamond 预留：同步对账必须剔除该键，
  // 不能把恢复中的原料当缺失抽干账面。
  f.ledger.begin({ id: 'craft:r', botId: 'bot-a', owner: { uuid: 'alice', username: 'Alice' }, target: {},
    allocations: [qty(diamond, 10)],
    data: { held: [], pending: null, stepIndex: 0 } })
  const result = f.db.reconcileTotalsToMomo([])
  assert.ok(result.deferredForCraft?.includes(diamond.itemKey), 'pending craft reservation keys are reported as deferred')
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10, 'deferred keys are not swept into momo or deducted')
})

test('craft fallback does not deduct unrelated stock omitted by a stale chest cache', t => {
  const f = fixture(t)
  const staleCache = [qty(diamond, 8)]
  f.begin('craft:a', 'bot-a', { physicalTotals: staleCache, recoveryBaseline: staleCache })
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 1, 'pre-existing shortage')
  const controller = new CraftController({ db: f.db, ledger: f.ledger, botId: 'bot-a',
    bot: { inventory: { items: () => [] } }, catalog: { aggregatePrismarineItems: items => items } })

  const result = controller.settleRecoveryDiff(new Error('verified physical mismatch'), staleCache, () => {})

  assert.equal(result.status, 'recovered')
  assert.equal(result.diffRegistered, false)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10)
  assert.equal(f.db.db.prepare("SELECT status FROM inventory_mismatches WHERE note = 'pre-existing shortage'").get().status, 'open')
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 1)
  assert.equal(f.ledger.pending().length, 0)
})

test('craft fallback records only its backpack delta without changing returned slot owners', t => {
  const f = fixture(t)
  const before = [qty(diamond, 10)]
  const observed = [qty(diamond, 8), qty(stick, 3)]
  f.begin('craft:a', 'bot-a', { recoveryIntent: { baseline: before, observed, pending: { before } } })
  const chestId = '0,64,0'
  f.db.upsertChest({ chestId, x: 0, y: 64, z: 0, blockName: 'barrel' })
  f.db.adjustUnlocated('alice', diamond.itemKey, -10)
  f.db.replaceChestSlots(chestId, observed.map((item, slot) => ({ ...item, slot })), { cause: 'return', owner: 'alice' })
  const controller = new CraftController({ db: f.db, ledger: f.ledger, botId: 'bot-a',
    bot: { inventory: { items: () => [] } }, catalog: { aggregatePrismarineItems: items => items } })

  const result = controller.settleRecoveryDiff(new Error('unproven conversion'), observed, () => {})

  assert.equal(result.diffRegistered, true)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  assert.equal(f.db.getBalance('alice', stick.itemKey), 3)
  assert.equal(f.db.getBalance(f.db.momoOwner, stick.itemKey), 0)
  const missing = f.db.db.prepare("SELECT owner_uuid AS owner, amount, balance_adjusted FROM inventory_mismatches WHERE kind = 'missing'").get()
  assert.deepEqual(missing, { owner: 'alice', amount: 2, balance_adjusted: 2 })
  const extra = f.db.db.prepare("SELECT owner_uuid AS owner, amount FROM inventory_mismatches WHERE kind = 'extra'").get()
  assert.deepEqual(extra, { owner: 'alice', amount: 3 })
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'sync_deduct'").get().n, 0)
})

test('Web review of a craft loss cannot deduct surviving stock and extras keep their recorded source', t => {
  const f = fixture(t)
  const before = [qty(diamond, 10)]
  const observed = [qty(diamond, 8), qty(stick, 3)]
  f.begin('craft:a', 'bot-a', { recoveryIntent: { baseline: before, observed, pending: { before } } })
  const chestId = '0,64,0'
  f.db.upsertChest({ chestId, x: 0, y: 64, z: 0, blockName: 'barrel' })
  f.db.adjustUnlocated('alice', diamond.itemKey, -10)
  f.db.replaceChestSlots(chestId, observed.map((item, slot) => ({ ...item, slot })), { cause: 'return', owner: 'alice' })
  const controller = new CraftController({ db: f.db, ledger: f.ledger, botId: 'bot-a',
    bot: { inventory: { items: () => [] } }, catalog: { aggregatePrismarineItems: items => items } })
  controller.settleRecoveryDiff(new Error('unproven conversion'), observed, () => {})
  const rows = f.db.db.prepare('SELECT id, kind FROM inventory_mismatches').all()

  f.server.apiAdminMismatchDeduct({}, { id: rows.find(row => row.kind === 'missing').id })
  f.server.apiAdminMismatchResolve({}, { id: rows.find(row => row.kind === 'extra').id, targetOwnerUuid: f.db.momoOwner })

  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  assert.equal(f.db.getBalance('alice', stick.itemKey), 0)
  assert.equal(f.db.getBalance(f.db.momoOwner, stick.itemKey), 3)
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'web_admin_mismatch_deduct'").get().n, 0)
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM inventory_mismatches WHERE status = 'open'").get().n, 0)
})

test('craft fallback finishes only its own journal and leaves another bot claims unchanged', t => {
  const f = fixture(t)
  f.begin()
  f.begin('craft:b', 'bot-b')
  f.db.reserveInventory('craft:b', [{ ownerUuid: 'alice', ...diamond, amount: 4 }])
  const controller = new CraftController({ db: f.db, ledger: f.ledger, botId: 'bot-a',
    bot: { inventory: { items: () => [] } }, catalog: { aggregatePrismarineItems: items => items } })

  const result = controller.settleRecoveryDiff(new Error('verified physical mismatch'), [], () => {})

  assert.equal(result.status, 'recovered')
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10)
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
  assert.deepEqual(f.ledger.pending().map(operation => operation.id), ['craft:b'])
  assert.equal(f.ledger.listCraftReservations('craft:b')[0].amount, 4)
})

test('craft fallback still reconciles its owner unlocated claims within the exact order keys', t => {
  const f = fixture(t)
  f.begin('craft:a', 'bot-a', { inputs: [qty(diamond, 10)], recoveryBaseline: [qty(diamond, 10)] })
  const controller = new CraftController({ db: f.db, ledger: f.ledger, botId: 'bot-a',
    bot: { inventory: { items: () => [] } }, catalog: { aggregatePrismarineItems: items => items } })

  const result = controller.settleRecoveryDiff(new Error('verified physical mismatch'), [qty(diamond, 8)], () => {})

  assert.equal(result.diffRegistered, true)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  const missing = f.db.db.prepare("SELECT owner_uuid AS owner, amount, balance_adjusted FROM inventory_mismatches WHERE kind = 'missing'").get()
  assert.deepEqual(missing, { owner: 'alice', amount: 2, balance_adjusted: 2 })
  assert.equal(f.ledger.pending().length, 0)
})

test('a failed recovery transaction rolls back upstream reconciliation and mismatch notes together', t => {
  const f = fixture(t)
  f.begin()
  assert.throws(() => f.db.transaction(() => {
    f.db.reconcileTotalsToMomo([qty(diamond, 8)], 'craft:a')
    throw new Error('finish failed')
  }), /finish failed/)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10)
  assert.equal(f.db.db.prepare('SELECT COUNT(*) AS n FROM inventory_mismatches').get().n, 0)
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'sync_deduct'").get().n, 0)
})

test('Web closes an already adjusted sync shortage without deducting surviving stock again', t => {
  const f = fixture(t)
  f.db.reconcileTotalsToMomo([qty(diamond, 8)])
  const row = f.db.db.prepare("SELECT id FROM inventory_mismatches WHERE kind = 'missing'").get()
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  assert.equal(f.db.db.prepare('SELECT status FROM inventory_mismatches WHERE id = ?').get(row.id).status, 'resolved')
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'web_admin_mismatch_deduct'").get().n, 0)
})

test('Web deducts only the unadjusted part and repeated handling cannot deduct twice', t => {
  const f = fixture(t)
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 5, 'partly adjusted', 2)
  const row = f.db.db.prepare('SELECT id FROM inventory_mismatches').get()
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 7)
  assert.equal(f.db.db.prepare('SELECT balance_adjusted FROM inventory_mismatches WHERE id = ?').get(row.id).balance_adjusted, 5)
  assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type = 'web_admin_mismatch_deduct'").get().n, 1)
})

test('manual missing rows keep the legacy default of no prior deduction', t => {
  const f = fixture(t)
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 3)
  const row = f.db.db.prepare('SELECT id, balance_adjusted FROM inventory_mismatches').get()
  assert.equal(row.balance_adjusted, 0)
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 7)
})

test('withdraw shortage reports stay unadjusted until reliable slot evidence or Web review deducts them', t => {
  const f = fixture(t)
  f.db.deductConfirmedMissing('alice', 'Alice', [qty(diamond, 2)])
  const row = f.db.db.prepare('SELECT id, balance_adjusted FROM inventory_mismatches').get()
  assert.equal(row.balance_adjusted, 0)
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10)
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  f.server.apiAdminMismatchDeduct({}, { id: row.id })
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 8)
  assert.equal(f.db.db.prepare('SELECT balance_adjusted FROM inventory_mismatches WHERE id = ?').get(row.id).balance_adjusted, 2)
})

test('upgrading old sync shortage notes prevents a second deduction while unrelated old notes stay unadjusted', t => {
  const f = fixture(t)
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 2, '同步发现仓库实物少于账本，已自动扣除账面 x2；留痕待管理员复核。')
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 1, 'manual review')
  if (f.db.db.prepare('PRAGMA table_info(inventory_mismatches)').all().some(column => column.name === 'balance_adjusted')) {
    f.db.db.exec('ALTER TABLE inventory_mismatches DROP COLUMN balance_adjusted')
  }
  f.reopen()
  const rows = f.db.db.prepare('SELECT id, balance_adjusted FROM inventory_mismatches ORDER BY id').all()
  assert.deepEqual(rows.map(row => row.balance_adjusted), [2, 0])
  f.server.apiAdminMismatchDeduct({}, { id: rows[0].id })
  assert.equal(f.db.getBalance('alice', diamond.itemKey), 10)
})

test('a failed historical adjustment migration rolls back its new column and can safely retry', t => {
  const f = fixture(t)
  f.db.addInventoryMismatch('missing', 'alice', 'Alice', diamond, 2, '同步发现仓库实物少于账本，已自动扣除账面 x2；留痕待管理员复核。')
  f.db.db.exec('ALTER TABLE inventory_mismatches DROP COLUMN balance_adjusted')
  f.db.db.exec("CREATE TRIGGER fail_adjustment_migration BEFORE UPDATE ON inventory_mismatches BEGIN SELECT RAISE(ABORT, 'migration backfill failed'); END")
  assert.throws(() => f.db.init(), /migration backfill failed/)
  assert.equal(f.db.db.prepare('PRAGMA table_info(inventory_mismatches)').all().some(column => column.name === 'balance_adjusted'), false,
    'the column must not signal a completed migration when its historical backfill failed')
  f.db.db.exec('DROP TRIGGER fail_adjustment_migration')
  f.db.init()
  assert.equal(f.db.db.prepare('SELECT balance_adjusted FROM inventory_mismatches').get().balance_adjusted, 2)
  f.reopen()
  assert.equal(f.db.db.prepare('SELECT balance_adjusted FROM inventory_mismatches').get().balance_adjusted, 2)
})
