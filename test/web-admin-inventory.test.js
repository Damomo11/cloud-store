const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const StoreDb = require('../src/db')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-admin-inventory-'))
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

function url (query) {
  return new URL(`http://localhost/api/admin/inventory?${query}`)
}

function shulkerBox (key, name, amount, contents = []) {
  return {
    itemKey: key,
    itemId: 'minecraft:blue_shulker_box',
    displayName: name,
    nbtJson: '{}',
    metaJson: '{}',
    amount,
    contents
  }
}

test('admin inventory returns full rows beyond the old 500 cap', () => {
  const fixture = createFixture()
  try {
    const items = []
    for (let index = 0; index < 900; index++) {
      items.push({
        itemKey: `key-${index}`,
        itemId: 'minecraft:cobblestone',
        displayName: `圆石${String(index).padStart(4, '0')}`,
        nbtJson: '',
        metaJson: '',
        amount: 1
      })
    }
    fixture.db.upsertItem(items[0]) // upsertItem 单条；批量用 addBalanceItems 前先插 items
    for (const item of items) fixture.db.upsertItem(item)
    fixture.db.addBalanceItems(fixture.db.momoOwner, items.map(item => ({ ...item, amount: 1 })))

    const result = fixture.server.apiAdminInventory({}, url(''))
    assert.equal(result.ok, true)
    // 老上限 500 会把 401 种截掉；新上限应全量返回且 truncated=false。
    assert.equal(result.rows.length, 900)
    assert.equal(result.truncated, false)
    assert.equal(result.stats.itemTypes, 900)
    assert.equal(result.stats.totalAmount, 900)
  } finally {
    fixture.close()
  }
})

test('admin inventory marks truncated instead of silently dropping rows', () => {
  const fixture = createFixture()
  try {
    const items = []
    for (let index = 0; index < 20500; index++) {
      items.push({
        itemKey: `bulk-key-${index}`,
        itemId: 'minecraft:dirt',
        displayName: `泥土${index}`,
        nbtJson: '',
        metaJson: '',
        amount: 1
      })
    }
    for (const item of items) fixture.db.upsertItem(item)
    fixture.db.addBalanceItems(fixture.db.momoOwner, items.map(item => ({ ...item, amount: 1 })))

    const result = fixture.server.apiAdminInventory({}, url(''))
    assert.equal(result.rows.length, 20000)
    assert.equal(result.truncated, true)
  } finally {
    fixture.close()
  }
})

test('admin inventory keeps owner filtering and shulker contents intact', () => {
  const fixture = createFixture()
  try {
    const box = shulkerBox('blue-box-key', '蓝色潜影盒', 3)
    const diamond = { itemKey: 'diamond-key', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '', amount: 0 }
    fixture.db.upsertItem(box)
    fixture.db.upsertItem(diamond)
    fixture.db.addBalanceItems(fixture.db.momoOwner, [{ ...box, amount: 3 }])
    fixture.db.db.prepare(`
      INSERT INTO shulker_contents (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
      VALUES (?, ?, ?, ?, ?)
    `).run(box.itemKey, diamond.itemKey, diamond.itemId, 12, 1)

    const all = fixture.server.apiAdminInventory({}, url(''))
    assert.equal(all.rows.length, 1)
    assert.equal(all.rows[0].shulkerContents.length, 1)
    assert.equal(all.rows[0].shulkerContents[0].displayName, '钻石')

    const filtered = fixture.server.apiAdminInventory({}, url('owner=momo'))
    assert.equal(filtered.rows.length, 1)
    assert.equal(filtered.stats.owners, 1)

    const missing = fixture.server.apiAdminInventory({}, url('owner=nobody'))
    assert.deepEqual(missing.rows, [])
    assert.equal(missing.stats.owners, 0)
  } finally {
    fixture.close()
  }
})
