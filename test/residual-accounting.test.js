'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { moveStock } = require('./helpers/physical-stock')
const StoreDb = require('../src/db')
const Warehouse = require('../src/warehouse')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

// 残留物先记入 momo、再把实物入库，两步之间进程可能重启（热重载、崩溃）。
// 真实 SQLite 落盘 + 真实服务层，只替换背包内容和实物搬运。
const planks = { itemKey: 'cherry|plain', itemId: 'minecraft:cherry_planks', displayName: '樱花木板', nbtJson: '', metaJson: '' }
const diamond = { itemKey: 'diamond|plain', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }

function fixture (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cs-residual-'))
  const dbPath = path.join(directory, 'store.sqlite')
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  const state = { held: [], store: async () => ({ deposited: [], leftover: [] }), take: null }
  let db = new StoreDb(dbPath, structuredClone(config))

  // 每次都给出全新的服务实例，不带任何内存状态。
  function boot () {
    const bot = { username: 'BotA', inventory: { inventoryStart: 9, items: () => state.held.map(item => ({ ...item })) } }
    const catalog = { aggregatePrismarineItems: items => items }
    // 带账入库（!清空背包）用真实入库记账，只模拟实物搬运：拿出 take() 返回的部分，默认全部。
    const warehouse = new Warehouse(bot, db, catalog, structuredClone(config))
    warehouse.trace = () => {}
    warehouse.debug = () => {}
    warehouse.depositInventoryWithoutBalance = (...args) => state.store(...args)
    warehouse.depositAllPossible = async options => {
      for (const taken of (state.take ? state.take() : state.held).map(item => ({ ...item }))) {
        const owner = options.ownersByKey?.get(taken.itemKey) || options.ownerUuid
        const limit = Math.min(taken.amount, options.alreadyCredited?.get(taken.itemKey) || 0)
        moveStock(db, owner, taken, taken.amount, { creditClaims: [{ ownerUuid: owner, itemKey: taken.itemKey, limit }] })
        state.held.find(item => item.itemKey === taken.itemKey).amount -= taken.amount
      }
      state.held = state.held.filter(item => item.amount > 0)
      return {}
    }
    const service = new CloudStoreService(bot, db, catalog, warehouse, structuredClone(config))
    service.msg = () => {}
    return service
  }

  t.after(() => {
    if (db.db.open) db.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return {
    state,
    boot,
    db: () => db,
    // 关库重开：等价于进程重启后什么都不留在内存里。
    restart () {
      db.close()
      db = new StoreDb(dbPath, structuredClone(config))
    },
    momoPlanks: () => db.getBalance(db.momoOwner, planks.itemKey),
    momoDiamonds: () => db.getBalance(db.momoOwner, diamond.itemKey),
    credits: () => db.db.prepare("SELECT COUNT(*) AS count FROM transactions WHERE type = 'residual_to_momo' AND items_json LIKE ?")
      .get(`%${planks.itemKey}%`).count,
    // 某一类流水里各物品记了多少（流水表只反映账面变化）。
    booked: type => db.db.prepare('SELECT items_json AS itemsJson FROM transactions WHERE type = ? ORDER BY id').all(type)
      .flatMap(row => JSON.parse(row.itemsJson).map(item => [item.itemKey, item.amount]))
  }
}

// 记账完成后实物入库卡住（比如仓库被占着），直到进程重启。
async function creditThenBlock (f) {
  f.state.store = () => new Promise(() => {})
  f.boot().flushResidual().catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
}

// 把背包里现有物品全部入库的入库桩。
function storeEverything (f) {
  f.state.store = async () => {
    const deposited = f.state.held
    f.state.held = []
    return { deposited, leftover: [] }
  }
}

test('a residual credited to momo is not credited again after the process restarts', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)
  assert.equal(f.momoPlanks(), 128)

  f.restart()
  f.state.held = [{ ...planks, amount: 128 }]
  storeEverything(f)
  await f.boot().flushResidual()

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.credits(), 1)
})

test('a new residual of the same item is credited once the earlier one is stored', async t => {
  const f = fixture(t)
  storeEverything(f)

  f.state.held = [{ ...planks, amount: 64 }]
  await f.boot().flushResidual()
  f.restart()
  f.state.held = [{ ...planks, amount: 64 }]
  await f.boot().flushResidual()

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.credits(), 2)
})

test('a partly stored residual keeps only what is still in the backpack marked', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  f.state.store = async () => {
    f.state.held = [{ ...planks, amount: 64 }]
    return { deposited: [{ ...planks, amount: 64 }], leftover: [{ ...planks, amount: 64 }] }
  }
  await assert.rejects(f.boot().flushResidual(), /无法入库/)
  assert.equal(f.momoPlanks(), 128)

  f.restart()
  storeEverything(f)
  await f.boot().flushResidual()

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.credits(), 1)
})

test('a credited residual that left the backpack does not reduce a later residual', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)

  // 这批实物没有经过残留入库就离开了背包；之后任务前清的是别的物品。
  f.restart()
  f.state.held = [{ ...diamond, amount: 1 }]
  storeEverything(f)
  await f.boot().flushResidual()

  // 再出现的同种物品是新的一批，照常记账。
  f.state.held = [{ ...planks, amount: 32 }]
  await f.boot().flushResidual()

  assert.equal(f.momoPlanks(), 160)
  assert.equal(f.credits(), 2)
})

test('clearing the backpack retires the credited residual it stored', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)

  f.restart()
  f.state.held = [{ ...planks, amount: 128 }]
  storeEverything(f)
  await f.boot().handleClearBackpack('Admin')
  assert.equal(f.db().getAccountedResidual('bota', planks.itemKey), 0)

  f.state.held = [{ ...planks, amount: 32 }]
  await f.boot().flushResidual()

  assert.equal(f.credits(), 2)
})

test('clearing the backpack does not credit an already credited residual again', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)

  f.restart()
  await f.boot().handleClearBackpack('Admin')

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.credits(), 1)
  // 实物入库照常留痕，只是不再产生一次账面入账。
  assert.deepEqual(f.booked('deposit'), [])
  assert.deepEqual(f.booked('momo_residual_physical_store'), [[planks.itemKey, 128]])
})

test('clearing the backpack still credits the items that were never credited', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)

  f.restart()
  f.state.held = [{ ...planks, amount: 128 }, { ...diamond, amount: 64 }]
  await f.boot().handleClearBackpack('Admin')

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.momoDiamonds(), 64)
  assert.deepEqual(f.booked('deposit'), [[diamond.itemKey, 64]])
})

test('clearing the backpack keeps the marker for a credited residual it could not store', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }]
  await creditThenBlock(f)

  f.restart()
  f.state.take = () => [{ ...planks, amount: 64 }]
  await f.boot().handleClearBackpack('Admin')

  assert.equal(f.momoPlanks(), 128)
  assert.equal(f.db().getAccountedResidual('bota', planks.itemKey), 64)
})

test('depositing for an owner skips the balance for amounts marked as already credited', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }, { ...diamond, amount: 64 }]

  f.db().addBalanceItems('owner', [{ ...planks, amount: 128 }])
  const result = await f.boot().warehouse.depositInventoryForOwner('owner', 'Owner', {
    alreadyCredited: new Map([[planks.itemKey, 200], [diamond.itemKey, 0]])
  })

  assert.deepEqual(result.deposited.map(item => [item.itemKey, item.amount]), [[planks.itemKey, 128], [diamond.itemKey, 64]])
  assert.deepEqual(result.storedWithoutCredit.map(item => [item.itemKey, item.amount]), [[planks.itemKey, 128]])
  assert.equal(f.db().getBalance('owner', planks.itemKey), 128)
  assert.equal(f.db().getBalance('owner', diamond.itemKey), 64)
  assert.deepEqual(f.booked('deposit'), [[diamond.itemKey, 64]])
})

test('depositing for an owner is unchanged when nothing is marked as already credited', async t => {
  const f = fixture(t)
  f.state.held = [{ ...planks, amount: 128 }, { ...diamond, amount: 64 }]

  const warehouse = f.boot().warehouse
  const plain = await warehouse.depositInventoryForOwner('owner', 'Owner')
  f.state.held = [{ ...planks, amount: 128 }, { ...diamond, amount: 64 }]
  const withEmptyMark = await warehouse.depositInventoryForOwner('owner', 'Owner', { alreadyCredited: new Map() })

  assert.deepEqual(plain.storedWithoutCredit, [])
  assert.deepEqual(withEmptyMark.storedWithoutCredit, [])
  assert.equal(f.db().getBalance('owner', planks.itemKey), 256)
  assert.equal(f.db().getBalance('owner', diamond.itemKey), 128)
  assert.deepEqual(f.booked('deposit'), [
    [planks.itemKey, 128], [diamond.itemKey, 64], [planks.itemKey, 128], [diamond.itemKey, 64]
  ])
})

test('accounted residual amounts are kept per bot and never drop below zero', t => {
  const f = fixture(t)
  const db = f.db()

  assert.equal(db.addAccountedResidual('bota', planks.itemKey, 128), 128)
  assert.equal(db.addAccountedResidual('bota', planks.itemKey, 32), 160)
  assert.equal(db.getAccountedResidual('botb', planks.itemKey), 0)
  assert.equal(db.addAccountedResidual('bota', planks.itemKey, -200), 0)
  assert.equal(db.getAccountedResidual('bota', planks.itemKey), 0)
  assert.throws(() => db.addAccountedResidual('bota', planks.itemKey, 1.5), /整数/)
})

test('clearInventoryData also clears credited residual markers', t => {
  const f = fixture(t)
  const db = f.db()

  db.addAccountedResidual('bota', planks.itemKey, 128)

  assert.equal(db.clearInventoryData().accountedResiduals, 1)
  assert.equal(db.getAccountedResidual('bota', planks.itemKey), 0)
})

test('credited residual markers follow an item key that is canonicalized', t => {
  const f = fixture(t)
  const db = f.db()
  const canonicalKey = 'cherry|canonical'
  db.upsertItem(planks)
  db.upsertItem({ ...planks, itemKey: canonicalKey })
  db.addAccountedResidual('bota', planks.itemKey, 128)
  db.addAccountedResidual('bota', canonicalKey, 10)
  db.catalog = { canonicalizeStoredItem: row => (row.itemKey === planks.itemKey ? { ...row, itemKey: canonicalKey } : null) }

  assert.equal(db.canonicalizeItemKeys().moved, 1)

  assert.equal(db.getAccountedResidual('bota', canonicalKey), 138)
  assert.equal(db.getAccountedResidual('bota', planks.itemKey), 0)
})
