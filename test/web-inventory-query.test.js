const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const Web = require('../src/webServer')
const Service = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  const server = new Web(db, config, () => null)
  server.requireUser = session => session.user
  server.requireOwnerAccess = (_, owner) => { if (owner !== 'alice') throw new Error('forbidden') }
  const item = (key, id, amount, metaJson = '') => ({ itemKey: key, itemId: id, displayName: key, amount, nbtJson: '', metaJson })
  db.addBalanceItems('alice', [item('stone', 'minecraft:stone', 64), item('box', 'minecraft:shulker_box', 2, JSON.stringify({ components: [{ type: 'container', data: { contents: Array(27).fill({ itemId: 'minecraft:stone', itemCount: 64 }) } }, { type: 'custom_name', data: '石头盒' }] }))])
  db.addBalanceItems('bob', [item('private', 'minecraft:diamond', 1)])
  db.db.prepare('INSERT INTO shulker_contents VALUES (?, ?, ?, ?, ?)').run('box', 'stone', 'minecraft:stone', 1728, 27)
  db.reserveInventory('pending', [{ ownerUuid: 'alice', itemKey: 'box', amount: 1 }, { ownerUuid: 'alice', itemKey: 'stone', amount: 16 }])
  return { db, server, session: { user: { uuid: 'alice', username: 'Alice' } } }
}

test('summary aggregates available loose/boxed stock, removes full containers, and invalidates unchanged revisions', () => {
  const { db, server, session } = fixture()
  try {
    const url = new URL('http://local/api/inventory?owner=alice&view=summary')
    const response = server.apiInventory(session, url)
    assert.equal(response.format, 2)
    const stone = response.items.find(row => row.itemKey === 'stone')
    assert.equal(stone.loose, 48)
    assert.equal(stone.boxed, 1728)
    const box = response.items.find(row => row.itemKey === 'box')
    assert.deepEqual(JSON.parse(box.metaJson).components, [{ type: 'custom_name', data: '石头盒' }])
    assert.equal(box.shulkerContents, undefined)
    assert.ok(box.contentsText.includes('minecraft:stone'))
    const detail = server.apiInventoryDetails(session, { itemKeys: ['box'] }).items[0]
    assert.equal(detail.detailsVersion, box.detailsVersion)
    assert.equal(detail.shulkerContents[0].amount, 1728)
    url.searchParams.set('since', response.revision)
    assert.equal(server.apiInventory(session, url).unchanged, true)
    db.db.prepare("UPDATE balances SET amount = amount + 1 WHERE owner_uuid = 'alice' AND item_key = 'stone'").run()
    const delta = server.apiInventory(session, url)
    assert.notEqual(delta.revision, response.revision)
    assert.equal(delta.delta, true)
    assert.equal(delta.baseRevision, response.revision)
    assert.deepEqual(delta.items.map(row => row.itemKey), ['stone'])
    assert.deepEqual(delta.removed, [])
    db.db.prepare("DELETE FROM balances WHERE owner_uuid='alice' AND item_key='box'").run()
    url.searchParams.set('since', delta.revision)
    assert.deepEqual(server.apiInventory(session, url).removed, ['box'])
  } finally { db.close() }
})

test('detail lookup enforces ownership, including boxed-only contents and size limits', () => {
  const { db, server, session } = fixture()
  try {
    db.db.prepare("DELETE FROM balances WHERE owner_uuid='alice' AND item_key='stone'").run()
    assert.equal(server.apiInventoryDetails(session, { itemKeys: ['stone'] }).items.length, 1)
    assert.deepEqual(server.apiInventoryDetails(session, { itemKeys: ['private'] }).items, [])
    assert.throws(() => server.apiInventoryDetails(session, { ownerUuid: 'bob', itemKeys: ['private'] }), /forbidden/)
    assert.throws(() => server.apiInventoryDetails(session, { itemKeys: Array(17).fill('stone') }), /16/)
  } finally { db.close() }
})

test('stock-only preview counts boxed coverage in units, strips metadata, and never calls crafting', () => {
  const owner = { uuid: 'alice', scope: 'personal' }
  const context = {
    resolveWebStorageOwner: () => owner,
    normalizeWebWithdrawRequests: (_, rows) => rows.map(row => ({ itemId: row.item, amount: row.amount, metaJson: 'private metadata' })),
    buildWithdrawPlanForRequest: () => ({ allocations: [{ requestIndex: 0, itemId: 'minecraft:shulker_box', amount: 1, coverageAmount: 64, metaJson: 'private metadata' }], notices: [] }),
    withdrawSourceOwners: () => [owner],
    buildShortageCraftPlan: () => { throw new Error('entered craft planner') }
  }
  const result = Service.prototype.previewWithdrawShortage.call(context, { uuid: 'alice', username: 'Alice' }, 'alice', [{ item: 'minecraft:stone', amount: 100 }, { item: 'minecraft:diamond', amount: 5 }], { stockOnly: true })
  assert.equal(result.allocated[0].amount, 64)
  assert.deepEqual(result.shortages.map(row => row.missing), [36, 5])
  assert.deepEqual(result.craft, [])
  assert.equal(JSON.stringify(result).includes('private metadata'), false)
  assert.equal(result.allocations, undefined)
  const covered = Service.prototype.previewWithdrawShortage.call(context, { uuid: 'alice', username: 'Alice' }, 'alice', [{ item: 'minecraft:stone', amount: 32 }])
  assert.deepEqual(covered.shortages, [])
  assert.deepEqual(covered.craft, [])
  assert.ok(covered.allocations.length)
})

test('material query bounds inputs, preserves access checks, and forwards only requested IDs', () => {
  const { db, server, session } = fixture()
  try {
    let received
    server.serviceProvider = () => ({ previewWithdrawShortage: (...args) => { received = args; return { allocated: [] } } })
    server.apiInventoryQuery(session, { items: [{ item: 'minecraft:stone', amount: 10 }] })
    assert.deepEqual(received.slice(1), ['alice', [{ item: 'minecraft:stone', amount: 10 }], { stockOnly: true }])
    for (const items of [[], Array(513).fill({ item: 'minecraft:stone', amount: 1 }), [{ item: 'stone', amount: 1 }], [{ item: 'minecraft:stone', amount: -1 }]]) assert.throws(() => server.apiInventoryQuery(session, { items }))
    assert.throws(() => server.apiInventoryQuery(session, { ownerUuid: 'bob', items: [{ item: 'minecraft:stone', amount: 1 }] }), /forbidden/)
  } finally { db.close() }
})

test('alias queries handle more unique item keys than SQLite bind variables', () => {
  const { db } = fixture()
  try {
    const keys = Array.from({ length: 33000 }, (_, index) => `key-${index}`)
    assert.equal(db.getGlobalAliasesForItems(keys, 'alice').size, 0)
    assert.equal(db.getPlayerItemAliases('alice', keys).size, 0)
    assert.equal(db.getPlayerItemDisplayNames('alice', keys).size, 0)
  } finally { db.close() }
})

test('material query retains explicit loose delivery and rejects ambiguous option values', () => {
  const { db, server, session } = fixture()
  try {
    let received
    server.serviceProvider = () => ({ previewWithdrawShortage: (...args) => { received = args; return { allocated: [] } } })
    server.apiInventoryQuery(session, { items: [{ item: 'minecraft:stone', amount: 64, looseOnly: true }] })
    assert.deepEqual(received.slice(1), ['alice', [{ item: 'minecraft:stone', amount: 64, looseOnly: true }], { stockOnly: true }])
    for (const looseOnly of ['true', 1, null, {}]) assert.throws(() =>
      server.apiInventoryQuery(session, { items: [{ item: 'minecraft:stone', amount: 64, looseOnly }] }), /布尔值/)
  } finally { db.close() }
})
