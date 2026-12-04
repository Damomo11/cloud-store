const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const ItemCatalog = require('../src/itemCatalog')
const StoreDb = require('../src/db')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function createTempDb () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-firework-test-'))
  const dbPath = path.join(dir, 'store.sqlite')
  const db = new StoreDb(dbPath, DEFAULT_CONFIG)
  return {
    db,
    cleanup () {
      try { db.db?.close?.() } catch {}
      fs.rmSync(dir, { recursive: true, force: true })
    }
  }
}

function createCatalog () {
  return new ItemCatalog('1.21.11', DEFAULT_CONFIG.aliases, DEFAULT_CONFIG.language)
}

function createService (db, catalog) {
  return new CloudStoreService(
    { username: 'bot1', players: {}, chat: () => {} },
    db,
    catalog,
    {},
    {
      ...DEFAULT_CONFIG,
      server: { ...DEFAULT_CONFIG.server, botName: 'bot1', username: 'bot1' },
      commands: { ...DEFAULT_CONFIG.commands, adminUsers: ['admin'] }
    }
  )
}

function makeFireworkRecord (catalog, { components = null, customName = null } = {}) {
  const allComponents = components ? [...components] : []
  if (customName) {
    allComponents.push({ type: 'custom_name', data: customName })
  }
  return catalog.fromPrismarineItem({
    name: 'firework_rocket',
    count: 1,
    type: catalog.mcData.itemsByName.firework_rocket.id,
    components: allComponents.length ? allComponents : null,
    removedComponents: null,
    metadata: null,
    nbt: null
  })
}

test('catalog describes plain flight and explosive fireworks with distinct level names', () => {
  const catalog = createCatalog()

  const flight1Null = makeFireworkRecord(catalog, { components: null })
  const flight1Explicit = makeFireworkRecord(catalog, {
    components: [{ type: 'fireworks', data: { flightDuration: 1, explosions: [] } }]
  })
  const flight2 = makeFireworkRecord(catalog, {
    components: [{ type: 'fireworks', data: { flightDuration: 2, explosions: [] } }]
  })
  const flight3Snake = makeFireworkRecord(catalog, {
    components: [{ type: 'fireworks', data: { flight_duration: 3, explosions: [] } }]
  })
  const boom1 = makeFireworkRecord(catalog, {
    components: [{
      type: 'fireworks',
      data: { flightDuration: 1, explosions: [{ shape: 'small_ball', colors: [11743532] }] }
    }]
  })
  const boom2Snake = makeFireworkRecord(catalog, {
    components: [{
      type: 'fireworks',
      data: { flight_duration: 2, explosions: [{ shape: 'large_ball', colors: [3887386] }] }
    }]
  })
  const boom3 = makeFireworkRecord(catalog, {
    components: [{
      type: 'fireworks',
      data: { flightDuration: 3, explosions: [{ shape: 'star', colors: [15790320] }] }
    }]
  })
  const renamed = makeFireworkRecord(catalog, {
    components: [{
      type: 'fireworks',
      data: { flightDuration: 3, explosions: [{ shape: 'star', colors: [15790320] }] }
    }],
    customName: '跨年烟花'
  })

  assert.equal(flight1Null.displayName, '烟花火箭 一')
  assert.equal(flight1Explicit.displayName, '烟花火箭 一')
  assert.equal(flight2.displayName, '烟花火箭 二')
  assert.equal(flight3Snake.displayName, '烟花火箭 三')
  assert.equal(boom1.displayName, '爆炸烟花 一')
  assert.equal(boom2Snake.displayName, '爆炸烟花 二')
  assert.equal(boom3.displayName, '爆炸烟花 三')
  assert.equal(renamed.displayName, '跨年烟花')

  assert.equal(catalog.describeStoredItem(flight2.itemId, flight2.metaJson, flight2.nbtJson), '烟花火箭 二')
  assert.equal(catalog.describeStoredItem(boom1.itemId, boom1.metaJson, boom1.nbtJson), '爆炸烟花 一')
})

test('refreshItemDisplayNames upgrades legacy firework rows and supports exact or spaceless lookup', () => {
  const { db, cleanup } = createTempDb()
  try {
    const catalog = createCatalog()
    const f1 = makeFireworkRecord(catalog, { components: null })
    const f2 = makeFireworkRecord(catalog, {
      components: [{ type: 'fireworks', data: { flightDuration: 2, explosions: [] } }]
    })
    const b1 = makeFireworkRecord(catalog, {
      components: [{
        type: 'fireworks',
        data: { flightDuration: 1, explosions: [{ shape: 'small_ball', colors: [11743532] }] }
      }]
    })

    for (const rec of [f1, f2, b1]) {
      db.upsertItem({ ...rec, displayName: '烟花火箭' })
    }

    const changed = db.refreshItemDisplayNames(catalog)
    assert.equal(changed, 3)
    assert.equal(db.getItemByKey(f1.itemKey).displayName, '烟花火箭 一')
    assert.equal(db.getItemByKey(f2.itemKey).displayName, '烟花火箭 二')
    assert.equal(db.getItemByKey(b1.itemKey).displayName, '爆炸烟花 一')

    assert.equal(db.findItemsByDisplayQuery('烟花火箭 二')[0].itemKey, f2.itemKey)
    assert.equal(db.findItemsByDisplayQuery('烟花火箭二')[0].itemKey, f2.itemKey)
    assert.equal(db.findItemsByDisplayQuery('爆炸烟花一')[0].itemKey, b1.itemKey)
  } finally {
    cleanup()
  }
})

test('withdraw never mixes firework variants and supports spaced/unspaced detail names', () => {
  const { db, cleanup } = createTempDb()
  try {
    const catalog = createCatalog()
    db.upsertPlayer('player-1', 'Alice')
    db.upsertPlayer('player-2', 'Bob')
    const owner = { uuid: 'player-1', username: 'Alice' }
    const otherOwner = { uuid: 'player-2', username: 'Bob' }
    db.upsertChest({ chestId: '1,64,1', x: 1, y: 64, z: 1, blockName: 'barrel' })

    const flight1 = makeFireworkRecord(catalog, { components: null })
    const flight2 = makeFireworkRecord(catalog, {
      components: [{ type: 'fireworks', data: { flightDuration: 2, explosions: [] } }]
    })
    const boom1 = makeFireworkRecord(catalog, {
      components: [{
        type: 'fireworks',
        data: { flightDuration: 1, explosions: [{ shape: 'small_ball', colors: [11743532] }] }
      }]
    })

    db.replaceChestSlots('1,64,1', [
      { slot: 0, ...flight1, amount: 64 },
      { slot: 1, ...boom1, amount: 16 }
    ])
    db.adjustBalance(owner.uuid, flight1.itemKey, 64)
    db.adjustBalance(owner.uuid, boom1.itemKey, 16)
    db.upsertItem(flight2)
    db.adjustBalance(otherOwner.uuid, flight2.itemKey, 64)

    const service = createService(db, catalog)
    const storageOwner = { ...owner, scope: 'personal' }

    // 1. 通用名 "烟花火箭" / "烟花" 在库中有多种烟花时禁止混取，必须明确提示变体短码
    assert.throws(
      () => service.parseWithdraw('烟花火箭 64', owner.uuid, storageOwner),
      /物品名不够精确：烟花火箭.*烟花火箭 一.*爆炸烟花 一/
    )
    assert.throws(
      () => service.parseWithdraw('烟花 64', owner.uuid, storageOwner),
      /物品名不够精确：烟花.*烟花火箭 一.*爆炸烟花 一/
    )

    // 2. 带细节名精确锁定单个 itemKey，绝不把爆炸烟花混进飞行烟花计划里
    const parsedMulti = service.parseWithdraw('烟花火箭 一 32 爆炸烟花 一 8', owner.uuid, storageOwner)
    assert.equal(parsedMulti.length, 2)
    assert.equal(parsedMulti[0].itemKey, flight1.itemKey)
    assert.equal(parsedMulti[0].amount, 32)
    assert.equal(parsedMulti[1].itemKey, boom1.itemKey)
    assert.equal(parsedMulti[1].amount, 8)

    const parsedCompact = service.parseWithdraw('烟花火箭一16 爆炸烟花一4', owner.uuid, storageOwner)
    assert.equal(parsedCompact[0].itemKey, flight1.itemKey)
    assert.equal(parsedCompact[0].amount, 16)
    assert.equal(parsedCompact[1].itemKey, boom1.itemKey)
    assert.equal(parsedCompact[1].amount, 4)

    const plan = service.buildWithdrawPlan(owner.uuid, [parsedMulti[0]])
    assert.equal(plan.allocations.length, 1)
    assert.equal(plan.allocations[0].itemKey, flight1.itemKey)
    assert.equal(plan.allocations[0].amount, 32)

    // 3. 当某玩家仓库里只存了 1 种烟花（如 Bob 只有 烟花火箭 二）时，直接输入 "烟花火箭" 可自动锁定该变体
    const bobStorage = { ...otherOwner, scope: 'personal' }
    const bobParsed = service.parseWithdraw('烟花火箭 10', otherOwner.uuid, bobStorage)
    assert.equal(bobParsed.length, 1)
    assert.equal(bobParsed[0].itemKey, flight2.itemKey)
  } finally {
    cleanup()
  }
})

test('handleQuery accepts spaced firework variant names like !查 烟花火箭 一', async () => {
  const { db, cleanup } = createTempDb()
  try {
    const catalog = createCatalog()
    db.upsertPlayer('player-1', 'Alice')
    const owner = { uuid: 'player-1', username: 'Alice' }
    const flight1 = makeFireworkRecord(catalog, { components: null })
    const boom1 = makeFireworkRecord(catalog, {
      components: [{
        type: 'fireworks',
        data: { flightDuration: 1, explosions: [{ shape: 'small_ball', colors: [11743532] }] }
      }]
    })
    db.upsertItem(flight1)
    db.upsertItem(boom1)
    db.adjustBalance(owner.uuid, flight1.itemKey, 128)
    db.adjustBalance(owner.uuid, boom1.itemKey, 12)

    const service = createService(db, catalog)
    const sent = []
    service.msg = (_username, text) => sent.push(text)

    await service.handleQuery('Alice', '!查 烟花火箭 一')
    assert.equal(sent.length, 1)
    assert.match(sent[0], /烟花火箭 一\([0-9a-f]{6}\) x128/)
    assert.doesNotMatch(sent[0], /爆炸烟花/)
  } finally {
    cleanup()
  }
})
