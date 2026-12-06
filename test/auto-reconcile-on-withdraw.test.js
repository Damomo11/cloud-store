const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const StoreDb = require('../src/db')
const { DEFAULT_CONFIG } = require('../src/config')

function createDb () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-auto-reconcile-'))
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)
  return {
    db,
    close: () => {
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

function diamond (amount) {
  return { itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '', amount }
}

const { moveStock } = require('./helpers/physical-stock')

test('可靠整桶刷新扣去三颗钻石，重复报告缺货不会扣第二次', t => {
  const { db, close } = createDb()
  t.after(close)
  moveStock(db, 'player-a', diamond(4), 4)
  db.replaceChestSlots('0,64,0', [{ ...diamond(1), slot: 0 }], { cause: 'sync' })
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(db.deductConfirmedMissing('player-a', 'A', [diamond(3)]), [{ itemKey: 'diamond-key', requested: 3, deducted: 0 }])
  }
  assert.equal(db.getBalance('player-a', 'diamond-key'), 1)
  const rows = db.db.prepare("SELECT amount, balance_adjusted FROM inventory_mismatches WHERE status='open' AND kind='missing'").all()
  assert.deepEqual(rows, [{ amount: 3, balance_adjusted: 3 }])
})

test('只有缺货报告时保留已有余额并记录待复核的全量', t => {
  const { db, close } = createDb()
  t.after(close)
  db.addBalanceItems('player-a', [diamond(1)])
  db.deductConfirmedMissing('player-a', 'A', [diamond(5)])
  assert.equal(db.getBalance('player-a', 'diamond-key'), 1)
  assert.deepEqual(db.db.prepare("SELECT amount, balance_adjusted FROM inventory_mismatches WHERE kind='missing'").all(),
    [{ amount: 5, balance_adjusted: 0 }])
})

test('空格中发现的额外实物在回读时只入一次账', t => {
  const { db, close } = createDb()
  t.after(close)
  db.upsertChest({ chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' })
  for (let i = 0; i < 2; i++) {
    db.replaceChestSlots('0,64,0', [{ ...diamond(2), slot: 0 }], { cause: 'sync' })
    db.creditExtraToMomo(diamond(2), 2)
  }
  assert.equal(db.getBalance(db.momoOwner, 'diamond-key'), 2)
  assert.deepEqual(db.db.prepare("SELECT kind, amount FROM inventory_mismatches WHERE status='open'").all(), [{ kind: 'extra', amount: 2 }])
})
