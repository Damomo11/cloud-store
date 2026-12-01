const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture () {
  const items = [
    enchantedBook('durability-1', '耐久一', '耐久', 1),
    enchantedBook('durability-3', '耐久三', '耐久', 3),
    enchantedBook('durability-3-alt', '耐久三', '耐久', 3),
    enchantedBook('durability-5', '耐久五', '耐久', 5),
    enchantedBook('efficiency-5', '效率五', '效率', 5),
    compositeBook('durability-3-mending', '耐久三，经验修补', [['耐久', 3], ['经验修补', 1]])
  ]
  const looseStock = new Map()
  const shulkerStock = new Set()
  const customWarehouses = []
  const ordinary = new Map([
    ['石头', { itemId: 'minecraft:stone', displayName: '石头' }],
    ['绿宝石', { itemId: 'minecraft:emerald', displayName: '绿宝石' }],
    ['钻石', { itemId: 'minecraft:diamond', displayName: '钻石' }]
  ])
  const db = {
    findItemByPlayerAlias: () => null,
    findItemByGlobalAlias: () => null,
    isGlobalItemAliasDisabled: () => false,
    findItemsByDisplayQuery: query => items.filter(item => item.displayName.includes(query)),
    getOwnerItemsByItemKey: (ownerUuid, itemKey) => {
      const amount = looseStock.get(`${ownerUuid}:${itemKey}`) || 0
      const item = items.find(entry => entry.itemKey === itemKey)
      return amount > 0 ? [{ ...item, amount }] : []
    },
    getOwnerShulkersContainingItemKey: (ownerUuid, itemKey) => (
      shulkerStock.has(`${ownerUuid}:${itemKey}`) ? [{ shulkerItemKey: 'box-1' }] : []
    ),
    listCustomWarehousesForPlayer: () => customWarehouses
  }
  const catalog = {
    resolveName: name => {
      const item = ordinary.get(name)
      if (!item) throw new Error(`未知物品：${name}`)
      return item
    },
    parseStoredJson: text => JSON.parse(text || '{}'),
    extractEnchantments: components => components?.enchantments || [],
    extractCustomName: () => '',
    getDisplayName: () => '附魔书',
    getStackSize: () => 64
  }
  const bot = { username: 'BotA', players: {}, chat: () => {} }
  const config = structuredClone(DEFAULT_CONFIG)
  const service = new CloudStoreService(bot, db, catalog, {}, config)
  const owner = { uuid: 'vault:test', username: '仓库:测试', scope: 'custom', vaultName: '测试' }

  return {
    service,
    owner,
    items,
    compositeBook,
    stockLoose: (itemKey, amount = 1, ownerUuid = owner.uuid) => looseStock.set(`${ownerUuid}:${itemKey}`, amount),
    stockInShulker: (itemKey, ownerUuid = owner.uuid) => shulkerStock.add(`${ownerUuid}:${itemKey}`),
    addAccessibleWarehouse: (name, nameLower = name.toLowerCase()) => customWarehouses.push({ name, nameLower })
  }
}

function enchantedBook (itemKey, displayName, enchantmentName, level) {
  return compositeBook(itemKey, displayName, [[enchantmentName, level]])
}

function compositeBook (itemKey, displayName, entries) {
  return {
    itemKey,
    itemId: 'minecraft:enchanted_book',
    displayName,
    metaJson: JSON.stringify({
      components: {
        enchantments: entries.map(([name, level]) => ({ displayName: name, level }))
      }
    })
  }
}

test('items without quantities default to one', () => {
  const fixture = createFixture()

  const requests = fixture.service.parseWithdraw('石头 绿宝石1 钻石', 'player-1', fixture.owner)

  assert.deepEqual(requests.map(request => [request.itemId, request.amount]), [
    ['minecraft:stone', 1],
    ['minecraft:emerald', 1],
    ['minecraft:diamond', 1]
  ])
})

test('spaced quantities still apply to the preceding item', () => {
  const fixture = createFixture()

  const requests = fixture.service.parseWithdraw('石头 64 绿宝石', 'player-1', fixture.owner)

  assert.deepEqual(requests.map(request => [request.itemId, request.amount]), [
    ['minecraft:stone', 64],
    ['minecraft:emerald', 1]
  ])
})

test('a trailing target player is still separated from a quantity-less item', () => {
  const fixture = createFixture()

  const parsed = fixture.service.parseWithdrawCommand('!取 石头 Bob', fixture.owner, 'Alice', 'player-1')

  assert.equal(parsed.targetUsername, 'Bob')
  assert.equal(parsed.requests.length, 1)
  assert.equal(parsed.requests[0].itemId, 'minecraft:stone')
  assert.equal(parsed.requests[0].amount, 1)
})

test('bare enchantment name uses the highest level currently in stock', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-1', 10)
  fixture.stockLoose('durability-3', 10)

  const [request] = fixture.service.parseWithdraw('耐久2', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-3')
  assert.equal(request.displayName, '耐久三')
  assert.equal(request.amount, 2)
})

test('bare enchantment name also considers stock inside shulker boxes', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-1', 10)
  fixture.stockInShulker('durability-5')

  const [request] = fixture.service.parseWithdraw('耐久', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-5')
  assert.equal(request.amount, 1)
})

test('bare enchantment name considers organization warehouses used for personal fallback', () => {
  const fixture = createFixture()
  const personalOwner = { uuid: 'player-1', username: 'Alice', scope: 'personal' }
  fixture.addAccessibleWarehouse('团队仓库', 'team')
  fixture.stockLoose('durability-1', 10, personalOwner.uuid)
  fixture.stockLoose('durability-5', 10, 'vault:team')

  const [request] = fixture.service.parseWithdraw('耐久', 'player-1', personalOwner)

  assert.equal(request.itemKey, 'durability-5')
})

test('explicit Chinese enchantment level stays fixed and defaults quantity to one', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-1', 10)

  const [request] = fixture.service.parseWithdraw('耐久五', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-5')
  assert.equal(request.amount, 1)
})

test('Arabic suffix after an enchantment name is quantity', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-1', 10)
  fixture.stockLoose('efficiency-5', 10)

  const requests = fixture.service.parseWithdraw('耐久2 效率五3', 'player-1', fixture.owner)

  assert.deepEqual(requests.map(request => [request.itemKey, request.amount]), [
    ['durability-1', 2],
    ['efficiency-5', 3]
  ])
})

test('bare enchantment name prefers the pure book over composite at the same level', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-3', 10)
  fixture.stockLoose('durability-3-mending', 10)

  const [request] = fixture.service.parseWithdraw('耐久', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-3')
  assert.equal(request.displayName, '耐久三')
})

test('a stocked pure book wins over the drawable ambiguity error (production regression)', () => {
  // 2026-12-01 生产回归：模糊匹配（resolveStoredItem）命中 纯书 耐久三 与
  // 复合书 剧毒免疫一，刺穿三，亡灵杀手三，耐久三，且两本都有库存 →
  // drawable.length > 1 直接报"物品名不够精确"，轮不到 #155 修过的
  // 最高级纯书回退。修复：drawable > 1 时也先走裸附魔名回退。
  const fixture = createFixture()
  fixture.items.push(
    fixture.compositeBook('durability-3-crossbow', '剧毒免疫一，刺穿三，亡灵杀手三，耐久三',
      [['剧毒免疫', 1], ['刺穿', 3], ['亡灵杀手', 3], ['耐久', 3]]))
  fixture.stockLoose('durability-3', 10)
  fixture.stockLoose('durability-3-crossbow', 10)

  const [request] = fixture.service.parseWithdraw('耐久2', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-3')
  assert.equal(request.displayName, '耐久三')
  assert.equal(request.amount, 2)
})

test('ambiguous non-book stock still reports the drawable names', () => {
  // 回归护栏：非附魔书的真歧义（多件普通物品都取得到）仍报不够精确，
  // 不能被附魔书回退吞掉。
  const fixture = createFixture()
  fixture.items.push(
    { itemKey: 'stone-a|00000a', itemId: 'minecraft:stone', displayName: '耐久石A', metaJson: '{}', nbtJson: '' },
    { itemKey: 'stone-b|00000b', itemId: 'minecraft:stone', displayName: '耐久石B', metaJson: '{}', nbtJson: '' })
  fixture.stockLoose('stone-a|00000a', 10)
  fixture.stockLoose('stone-b|00000b', 10)

  assert.throws(() => fixture.service.parseWithdraw('耐久石', 'player-1', fixture.owner),
    /物品名不够精确：耐久石，匹配到 耐久石A\(00000a\)，耐久石B\(00000b\)/)
})

test('bare enchantment name falls back to composite book when pure book is absent', () => {
  const fixture = createFixture()
  fixture.stockLoose('durability-1', 10)
  fixture.stockLoose('durability-3-mending', 10)

  const [request] = fixture.service.parseWithdraw('耐久', 'player-1', fixture.owner)

  assert.equal(request.itemKey, 'durability-3-mending')
  assert.equal(request.displayName, '耐久三，经验修补')
})
