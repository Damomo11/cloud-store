const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const StoreDb = require('../src/db')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-tx-summary-'))
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)
  const server = new CloudStoreWebServer(db, config, () => null)
  server.requireAdmin = () => ({ username: 'admin' })
  return {
    db,
    server,
    close: () => {
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

function ensureItem (db, item) {
  db.upsertItem(item)
}

test('summary view aggregates deposits and withdrawals per owner without time ordering', async () => {
  const fixture = createFixture()
  try {
    const { db, server } = fixture
    ensureItem(db, { itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', nbtJson: '', metaJson: '' })
    ensureItem(db, { itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' })
    ensureItem(db, { itemKey: 'blue-box-key', itemId: 'minecraft:blue_shulker_box', displayName: '蓝色潜影盒', nbtJson: '{}', metaJson: '{}' })

    // Damomo1 今天：取了两次圆石（1 + 63），存了一次圆石（10）、一次钻石（5）。
    db.addTransaction('withdraw', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', amount: 1 }], '')
    db.addTransaction('withdraw', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', amount: 63 }], '')
    db.addTransaction('deposit', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', amount: 10 }], '')
    db.addTransaction('deposit', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 5 }], '')
    // 失败的取货不应计入（汇总口径 = 真实出库）。
    db.addTransaction('withdraw', 'failed', 'player-damomo1', 'Damomo1', [{ itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 99 }], '')
    // 其他人的记录：无 owner 筛选时也要按人分块。
    db.addTransaction('withdraw', 'ok', 'player-momo2', 'Momo2', [{ itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', amount: 7 }], '')

    const result = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary'))
    assert.equal(result.view, 'summary')
    const owners = result.owners
    assert.equal(owners.length, 2)

    const damomo = owners.find(owner => owner.ownerLabel === 'player-damomo1')
    assert.ok(damomo, 'Damomo1 块存在')
    // 汇总只统计实际移动的数量，失败请求仍可在明细中找到。
    assert.equal(damomo.out.length, 1)
    assert.equal(damomo.out.find(item => item.itemKey === 'cobble-key').amount, 64) // 两次取货合并
    assert.ok(!damomo.out.some(item => item.itemKey === 'diamond-key'))
    assert.equal((await server.apiAdminTransactions({}, new URL('http://localhost/?status=failed'))).rows[0].items[0].amount, 99)
    assert.equal(damomo.in.length, 2) // 圆石 10 + 钻石 5
    assert.equal(damomo.in.find(item => item.itemKey === 'cobble-key').amount, 10)
    assert.equal(damomo.in.find(item => item.itemKey === 'diamond-key').amount, 5)

    const momo2 = owners.find(owner => owner.ownerLabel === 'player-momo2')
    assert.equal(momo2.out[0].amount, 7)
    assert.equal(momo2.in.length, 0)

    // 状态筛选 status=ok：失败的钻石取货被剔除。
    const okOnly = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary&owner=damomo1&status=ok'))
    assert.equal(okOnly.owners[0].out.length, 1)
    assert.equal(okOnly.owners[0].out[0].itemKey, 'cobble-key')
  } finally {
    fixture.close()
  }
})

test('summary view honours owner filter, date range and ok-only status', async () => {
  const fixture = createFixture()
  try {
    const { db, server } = fixture
    ensureItem(db, { itemKey: 'stone-key', itemId: 'minecraft:stone', displayName: '石头', nbtJson: '', metaJson: '' })
    db.addTransaction('deposit', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'stone-key', itemId: 'minecraft:stone', displayName: '石头', amount: 3 }], '')

    const byOwner = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary&owner=damomo1'))
    assert.equal(byOwner.owners.length, 1)
    assert.equal(byOwner.owners[0].ownerLabel, 'player-damomo1')

    const noneOwner = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary&owner=notexist'))
    assert.equal(noneOwner.owners.length, 0)

    // created_at 是今天（UTC）；dateTo 用昨天/明天的北京日期验证区间过滤。
    const todayLabel = server.formatBeijingTime(db.db.prepare('SELECT created_at AS createdAt FROM transactions ORDER BY id LIMIT 1').get().createdAt)
    const today = todayLabel.slice(0, 10)
    const inRange = await server.apiAdminTransactions({}, new URL(`http://localhost/api/admin/transactions?view=summary&owner=damomo1&dateFrom=${today}&dateTo=${today}`))
    assert.equal(inRange.owners.length, 1)
    assert.equal(inRange.owners[0].in[0].amount, 3)

    const outOfRange = await server.apiAdminTransactions({}, new URL(`http://localhost/api/admin/transactions?view=summary&owner=damomo1&dateFrom=2020-01-01&dateTo=2020-01-02`))
    assert.equal(outOfRange.owners.length, 0)
  } finally {
    fixture.close()
  }
})

test('summary view filters by item including shulker contents and keeps box tooltip data', async () => {
  const fixture = createFixture()
  try {
    const { db, server } = fixture
    ensureItem(db, { itemKey: 'blue-box-key', itemId: 'minecraft:blue_shulker_box', displayName: '蓝色潜影盒', nbtJson: '{}', metaJson: '{}' })
    ensureItem(db, { itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' })
    ensureItem(db, { itemKey: 'stick-key', itemId: 'minecraft:stick', displayName: '木棍', nbtJson: '', metaJson: '' })

    db.addTransaction('deposit', 'ok', 'player-damomo1', 'Damomo1', [
      { itemKey: 'blue-box-key', itemId: 'minecraft:blue_shulker_box', displayName: '蓝色潜影盒', amount: 2 },
      { itemKey: 'stick-key', itemId: 'minecraft:stick', displayName: '木棍', amount: 8 }
    ], '')
    db.db.prepare(`
      INSERT INTO shulker_contents (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
      VALUES (?, ?, ?, ?, ?)
    `).run('blue-box-key', 'diamond-key', 'minecraft:diamond', 12, 1)

    // 按盒内物品"钻石"筛选：应该只剩那 2 个盒子。
    const byInner = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary&owner=damomo1&item=%E9%92%BB%E7%9F%B3'))
    assert.equal(byInner.owners.length, 1)
    assert.equal(byInner.owners[0].in.length, 1)
    const boxEntry = byInner.owners[0].in[0]
    assert.equal(boxEntry.itemKey, 'blue-box-key')
    assert.equal(boxEntry.shulkerContents.length, 1)
    assert.equal(boxEntry.shulkerContents[0].displayName, '钻石')
    assert.equal(boxEntry.shulkerContents[0].amount, 12)

    // 不筛选时也带盒内清单（前端 hover 展示用）。
    const full = await server.apiAdminTransactions({}, new URL('http://localhost/api/admin/transactions?view=summary&owner=damomo1'))
    const boxes = full.owners[0].in.find(item => item.itemKey === 'blue-box-key')
    assert.equal(boxes.shulkerContents.length, 1)
    assert.equal(boxes.amount, 2)
  } finally {
    fixture.close()
  }
})

test('user transactions endpoint serves summary scoped to own warehouse', async () => {
  const fixture = createFixture()
  try {
    const { db, server } = fixture
    ensureItem(db, { itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', nbtJson: '', metaJson: '' })
    db.addTransaction('withdraw', 'ok', 'player-damomo1', 'Damomo1', [{ itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', amount: 32 }], '')
    db.addTransaction('deposit', 'ok', 'player-other', 'Other', [{ itemKey: 'cobble-key', itemId: 'minecraft:cobblestone', displayName: '圆石', amount: 5 }], '')

    server.requireUser = () => ({ uuid: 'player-damomo1' })
    server.requireOwnerAccess = () => true
    server.db.hasPersonalWarehouse = () => true
    const result = await server.apiTransactions({}, new URL('http://localhost/api/transactions?view=summary'))
    assert.equal(result.view, 'summary')
    assert.equal(result.owners.length, 1) // 只有自己的仓库，别人的不出现
    assert.equal(result.owners[0].ownerLabel, 'player-damomo1')
    assert.equal(result.owners[0].out[0].amount, 32)
  } finally {
    fixture.close()
  }
})

test('第一万零一条历史流水仍能按物品查到，统计只计已落仓数量', async t => {
  const { db, server, close } = createFixture(); t.after(close)
  const diamond = { itemKey: 'rare', itemId: 'minecraft:diamond', displayName: '钻石', amount: 5 }
  db.addTransaction('deposit', 'ok', 'alice', 'Alice', [diamond], '')
  db.transaction(() => {
    for (let i = 0; i < 10000; i++) db.addTransaction('deposit_session', 'ok', 'alice', 'Alice', [], '')
  })
  db.addTransaction('deposit_session', 'ok', 'alice', 'Alice', [diamond], '')
  db.addTransaction('deposit', 'failed', 'alice', 'Alice', [{ ...diamond, amount: 7 }], '')
  db.addTransaction('deposit', 'ok', 'bob', 'Bob', [{ ...diamond, amount: 32 }], '')
  const query = params => new URL('http://localhost/?' + params)
  let otherWorkRan = false
  setImmediate(() => { otherWorkRan = true })
  const page = await server.apiAdminTransactions({}, query('owner=alice&item=钻石&status=ok&page=200&pageSize=1'))
  assert.ok(otherWorkRan)
  assert.equal(page.total, 2)
  assert.equal(page.page, 2)
  assert.equal(page.rows[0].id, 1)
  const summary = await server.apiAdminTransactions({}, query('view=summary&owner=alice&q=钻石'))
  assert.equal(summary.owners[0].in[0].amount, 5)
  db.createPersonalWarehouse('alice', 'Alice')
  const alice = { user: { uuid: 'alice', username: 'Alice' } }
  const own = await server.apiTransactions(alice, query('owner=alice&item=钻石'))
  assert.ok(own.rows.every(row => row.playerUuid === 'alice'))
  await assert.rejects(server.apiTransactions(alice, query('owner=bob')), /没有权限/)
})

test('三万三千个别名键跨批查询，个人停用项不影响其他用户', t => {
  const { db, close } = createFixture(); t.after(close)
  const keys = Array.from({ length: 33000 }, (_, n) => 'key-' + n)
  for (const n of [0, 500, 32999]) {
    db.upsertItem({ itemKey: keys[n], itemId: 'minecraft:stone', displayName: '石', nbtJson: '', metaJson: '{}' })
    db.saveGlobalItemAlias(keys[n], '别名' + n)
  }
  db.setGlobalItemAliasEnabled('alice', '别名500', false)
  assert.equal(db.getGlobalAliasesForItems([]).size, 0)
  assert.deepEqual([...db.getGlobalAliasesForItems([...keys, keys[0]], 'alice')], [[keys[0], ['别名0']], [keys.at(-1), ['别名32999']]])
  assert.equal(db.getGlobalAliasesForItems(keys, 'bob').get(keys[500])[0], '别名500')
})
