'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')

const StoreDb = require('../src/db')
const ItemCatalog = require('../src/itemCatalog')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture (t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-slot-transfer-'))
  const config = structuredClone(DEFAULT_CONFIG)
  config.momoOwner = '__momo__'
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)
  const catalog = new ItemCatalog('1.21.11', {}, { file: path.join(process.cwd(), 'data', 'zh_cn.json') })
  db.setCatalog(catalog)
  const server = new CloudStoreWebServer(db, config, () => null)
  server.requireAdmin = () => ({ username: 'admin' })
  t.after(() => {
    db.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  return { db, catalog, server, config }
}

function seedItemsAndChests ({ db, catalog }) {
  const stone = { itemKey: 'minecraft:stone|slot-ui', itemId: 'minecraft:stone', displayName: '石头', nbtJson: '', metaJson: '' }
  const dirt = { itemKey: 'minecraft:dirt|slot-ui', itemId: 'minecraft:dirt', displayName: '泥土', nbtJson: '', metaJson: '' }
  const diamondNumeric = Object.values(catalog.mcData.items).find(entry => entry.name === 'diamond')
  const shulkerMeta = JSON.stringify({
    components: [{ type: 'container', data: { contents: [{ itemId: diamondNumeric.id, itemCount: 5, components: [] }] } }]
  })
  const shulker = {
    itemKey: 'minecraft:blue_shulker_box|slot-ui',
    itemId: 'minecraft:blue_shulker_box',
    displayName: '蓝色潜影盒',
    nbtJson: '',
    metaJson: shulkerMeta
  }
  const diamond = { itemKey: 'minecraft:diamond|plain', itemId: 'minecraft:diamond', displayName: '钻石', nbtJson: '', metaJson: '' }
  for (const item of [stone, dirt, shulker, diamond]) db.upsertItem(item)
  db.upsertChest({ chestId: '10,64,-5', x: 10, y: 64, z: -5, blockName: 'barrel' })
  db.upsertChest({ chestId: '12,64,-5', x: 12, y: 64, z: -5, blockName: 'barrel' })
  db.upsertPlayer('alice-uuid', 'Alice')
  db.upsertPlayer('bob-uuid', 'Bob')
  db.createPersonalWarehouse('alice-uuid', 'Alice')
  db.createPersonalWarehouse('bob-uuid', 'Bob')
  db.replaceChestSlots('10,64,-5', [
    { ...stone, slot: 0, amount: 64 },
    { ...stone, slot: 1, amount: 32 },
    { ...shulker, slot: 2, amount: 1 },
    { ...dirt, slot: 3, amount: 16 }
  ], {
    ownerBySlot: { 0: 'alice-uuid', 1: 'alice-uuid', 2: 'alice-uuid', 3: 'bob-uuid' }
  })
  db.replaceChestSlots('12,64,-5', [
    { ...stone, slot: 4, amount: 15 }
  ], {
    ownerBySlot: { 4: 'alice-uuid' }
  })
  return { stone, dirt, shulker, diamond }
}

test('admin inventory and slot detail APIs expose per-slot locations, pending flags, and shulker contents', t => {
  const fixture = createFixture(t)
  const { stone, shulker } = seedItemsAndChests(fixture)
  fixture.db.adjustUnlocated('alice-uuid', stone.itemKey, 5)
  fixture.db.markSlotLedgerPending('12,64,-5', { cause: 'withdraw', owner: 'alice-uuid' }, 'bot-1')
  fixture.db.markSlotLedgerPending('12,64,-5', { cause: 'withdraw', owner: 'alice-uuid' }, 'bot-2')

  const inv = fixture.server.apiAdminInventory({}, new URL('http://localhost/api/admin/inventory?owner=alice'))
  const stoneRow = inv.rows.find(row => row.itemKey === stone.itemKey)
  assert.equal(stoneRow.amount, 116)
  assert.equal(stoneRow.slotCount, 3)
  assert.equal(stoneRow.locatedAmount, 111)
  assert.equal(stoneRow.unlocatedAmount, 5)

  const details = fixture.server.apiAdminInventorySlots(
    {},
    new URL(`http://localhost/api/admin/inventory/slots?ownerUuid=alice-uuid&itemKey=${encodeURIComponent(stone.itemKey)}`)
  )
  assert.equal(details.ok, true)
  assert.equal(details.balance, 116)
  assert.equal(details.locatedAmount, 111)
  assert.equal(details.unlocatedAmount, 5)
  assert.equal(details.slots.length, 3)
  assert.deepEqual(details.slots.map(slot => [slot.chestId, slot.slot, slot.amount, slot.pending]), [
    ['10,64,-5', 0, 64, false],
    ['10,64,-5', 1, 32, false],
    ['12,64,-5', 4, 15, true]
  ])

  const shulkerDetails = fixture.server.apiAdminInventorySlots(
    {},
    new URL(`http://localhost/api/admin/inventory/slots?ownerUuid=alice-uuid&itemKey=${encodeURIComponent(shulker.itemKey)}`)
  )
  assert.equal(shulkerDetails.slots.length, 1)
  assert.equal(shulkerDetails.item.shulkerContents.length, 1)
  assert.equal(shulkerDetails.item.shulkerContents[0].displayName, '钻石')
})

test('explicit slot transfer moves selected whole slots and unlocated amounts atomically and formats logs cleanly', t => {
  const fixture = createFixture(t)
  const { stone } = seedItemsAndChests(fixture)
  fixture.db.adjustUnlocated('alice-uuid', stone.itemKey, 5)

  const result = fixture.server.apiAdminTransfer({}, {
    toOwnerText: 'Bob',
    items: [{
      fromOwnerUuid: 'alice-uuid',
      itemKey: stone.itemKey,
      slots: [{ chestId: '10,64,-5', slot: 1, amount: 32 }],
      unlocatedAmount: 3
    }]
  })

  assert.equal(result.ok, true)
  assert.equal(result.total, 35)
  assert.equal(result.slotCount, 1)
  assert.equal(result.unlocated, 3)
  assert.match(result.message, /1 格/)
  assert.equal(fixture.db.getBalance('alice-uuid', stone.itemKey), 81)
  assert.equal(fixture.db.getBalance('bob-uuid', stone.itemKey), 35)
  assert.equal(fixture.db.getUnlocatedAmount('alice-uuid', stone.itemKey), 2)
  assert.equal(fixture.db.getUnlocatedAmount('bob-uuid', stone.itemKey), 3)
  assert.equal(fixture.db.listSlotOwners('10,64,-5').get(0), 'alice-uuid')
  assert.equal(fixture.db.listSlotOwners('10,64,-5').get(1), 'bob-uuid')

  const txs = fixture.db.db.prepare('SELECT type, message FROM transactions ORDER BY id DESC LIMIT 2').all()
  assert.equal(txs.length, 2)
  const formatted = fixture.server.transactionMessageLabel(txs[0].message)
  assert.match(formatted, /转移格数：1/)
  assert.match(formatted, /无着账数量：3/)
})

test('explicit slot transfer rejects pending barrels, changed slot quantities, and duplicate slots without mutating ledger', t => {
  const fixture = createFixture(t)
  const { stone, dirt } = seedItemsAndChests(fixture)
  fixture.db.markSlotLedgerPending('12,64,-5', { cause: 'withdraw', owner: 'alice-uuid' }, 'bot-1')

  assert.throws(() => fixture.server.apiAdminTransfer({}, {
    toOwnerText: 'Bob',
    items: [{
      fromOwnerUuid: 'alice-uuid',
      itemKey: stone.itemKey,
      slots: [
        { chestId: '10,64,-5', slot: 0, amount: 64 },
        { chestId: '12,64,-5', slot: 4, amount: 15 }
      ]
    }]
  }), /未确认的实物操作/)
  assert.equal(fixture.db.getBalance('alice-uuid', stone.itemKey), 111)

  assert.throws(() => fixture.server.apiAdminTransfer({}, {
    toOwnerText: 'Bob',
    items: [{
      fromOwnerUuid: 'alice-uuid',
      itemKey: stone.itemKey,
      slots: [{ chestId: '10,64,-5', slot: 0, amount: 63 }]
    }]
  }), /归属或数量已变化/)

  assert.throws(() => fixture.server.apiAdminTransfer({}, {
    toOwnerText: 'Bob',
    items: [
      { fromOwnerUuid: 'alice-uuid', itemKey: stone.itemKey, slots: [{ chestId: '10,64,-5', slot: 0, amount: 64 }] },
      { fromOwnerUuid: 'alice-uuid', itemKey: dirt.itemKey, slots: [{ chestId: '10,64,-5', slot: 0, amount: 64 }] }
    ]
  }), /重复勾选/)
  assert.equal(fixture.db.getBalance('alice-uuid', stone.itemKey), 111)
})

test('admin chest detail and live resync expose slot owners, temp disputes, and support in-chest slot transfer', async t => {
  const fixture = createFixture(t)
  const { stone, dirt } = seedItemsAndChests(fixture)
  fixture.db.replaceChestSlots('12,64,-5', [
    { ...stone, slot: 4, amount: 15 },
    { ...dirt, slot: 5, amount: 9 }
  ], {
    ownerBySlot: { 4: 'alice-uuid' }
  })
  // Simulate an unresolved disputed/unowned slot record in slot_ledger_temp.
  fixture.db.db.prepare(`
    INSERT INTO chest_slots (chest_id, slot, item_key, amount) VALUES ('12,64,-5', 6, ?, 3)
  `).run(dirt.itemKey)
  fixture.db.db.prepare(`
    INSERT INTO slot_ledger_temp (x, y, z, slot, item_key, amount, reason, candidate_json)
    VALUES (12, 64, -5, 6, ?, 3, 'disputed', '[]')
  `).run(dirt.itemKey)

  const detail = fixture.server.apiAdminChest({}, new URL('http://localhost/api/admin/chest?chest=12,64,-5'))
  const s4 = detail.items.find(row => row.slot === 4)
  const s6 = detail.items.find(row => row.slot === 6)
  assert.equal(s4.ownerUuid, 'alice-uuid')
  assert.equal(s4.ownerLabel, 'Alice')
  assert.equal(s4.chestId, '12,64,-5')
  assert.equal(s6.ownerUuid, '')
  assert.match(s6.ownerLabel, /争议/)

  // Verify live resync enriches items with full itemKey & owners from DB rather than truncated live fields.
  fixture.server.serviceProvider = () => ({
    resyncBarrelForAdmin: async () => ({
      chest: { chestId: '10,64,-5', x: 10, y: 64, z: -5, describe: 'barrel@10,64,-5' },
      types: 1,
      total: 64,
      items: [{ slot: 0, id: 'minecraft:stone', name: '石头', amount: 64, keyTail: 'slot-ui' }]
    })
  })
  const live = await fixture.server.apiAdminChestLive({}, { chest: '10,64,-5' })
  assert.equal(live.chestLabel, '10,64,-5')
  assert.equal(live.items[0].itemKey, stone.itemKey)
  assert.equal(live.items[0].ownerUuid, 'alice-uuid')
  assert.equal(live.items[0].ownerLabel, 'Alice')
})

test('rendered client slot matcher and bulk flattener work accurately in a JS VM', async t => {
  const fixture = createFixture(t)
  let html = ''
  await fixture.server.handle({ method: 'GET', url: '/', headers: {}, socket: {} }, {
    setHeader: () => {},
    writeHead: () => {},
    end: data => { html = Buffer.from(data).toString('utf8') }
  })
  assert.match(html, /id="slotTransferModal"/)
  assert.match(html, /id="slotPickMatchBtn"/)
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)

  const stubEl = () => ({
    addEventListener: () => {},
    classList: { toggle: () => {}, add: () => {}, remove: () => {}, contains: () => true },
    querySelectorAll: () => [],
    querySelector: () => stubEl(),
    style: {},
    innerHTML: '',
    textContent: '',
    value: ''
  })
  const context = {
    URL,
    Blob,
    Map,
    Set,
    Math,
    Number,
    String,
    Array,
    Object,
    JSON,
    console,
    navigator: {},
    localStorage: { getItem: () => null, setItem: () => {} },
    location: { origin: 'http://localhost', href: 'http://localhost' },
    window: { addEventListener: () => {}, matchMedia: () => ({ matches: false }) },
    document: {
      getElementById: () => stubEl(),
      querySelectorAll: () => [],
      querySelector: () => stubEl(),
      addEventListener: () => {}
    }
  }
  vm.runInNewContext(script, context)

  const slots = [
    { chestId: '1,2,3', slot: 0, amount: 6, pending: false },
    { chestId: '1,2,3', slot: 1, amount: 5, pending: false },
    { chestId: '1,2,3', slot: 2, amount: 5, pending: false },
    { chestId: '9,9,9', slot: 3, amount: 10, pending: true }
  ]
  const exact = context.matchWholeSlotsForTarget(slots, 0, 10)
  assert.equal(exact.unlocated, 0)
  assert.deepEqual(Array.from(exact.slots, s => s.slot).sort(), [1, 2])
  assert.equal(context.matchWholeSlotsForTarget(slots, 0, 4), null)
  const combined = context.matchWholeSlotsForTarget(slots, 3, 13)
  assert.equal(combined.slots.reduce((s, r) => s + r.amount, 0) + combined.unlocated, 13)

  const bulk = context.flattenAdminBulkItems([
    {
      ownerUuid: 'alice-uuid',
      ownerLabel: 'Alice',
      itemKey: 'minecraft:stone|slot-ui',
      itemId: 'minecraft:stone',
      displayName: '石头',
      amount: 10,
      slotCount: 2,
      locatedAmount: 8,
      unlocatedAmount: 2,
      shulkerContents: []
    },
    {
      ownerUuid: 'alice-uuid',
      ownerLabel: 'Alice',
      itemKey: 'minecraft:blue_shulker_box|box',
      itemId: 'minecraft:blue_shulker_box',
      displayName: '蓝色潜影盒',
      amount: 1,
      slotCount: 1,
      locatedAmount: 1,
      unlocatedAmount: 0,
      shulkerContents: [{ itemKey: 'minecraft:stone|slot-ui', itemId: 'minecraft:stone', displayName: '石头', amount: 64 }]
    }
  ])
  assert.equal(bulk.length, 1)
  assert.equal(bulk[0].looseAmount, 10)
  assert.equal(bulk[0].boxedAmount, 64)
  assert.equal(bulk[0].slotCount, 2)
  assert.equal(bulk[0].locatedAmount, 8)
  assert.equal(bulk[0].unlocatedAmount, 2)
})

test('ordinary reservations protect owner changes and both transfer modes in their transactions', t => {
  const f = createFixture(t)
  const { stone, dirt } = seedItemsAndChests(f)
  const { db, server } = f
  const owner = 'alice-uuid', other = 'bob-uuid'
  db.createCustomWarehouse('Team', owner, 'Alice')
  db.addBalanceItems('vault:team', [{ ...stone, amount: 10 }])
  db.reserveInventory('ordinary:team', [{ ownerUuid: 'vault:team', ...stone, amount: 6 }])
  assert.throws(() => db.renameCustomWarehouse('Team', 'NewTeam'), /预留/)
  assert.throws(() => db.deleteCustomWarehouseToMomo('Team'), /预留/)
  assert.equal(db.getOwnerItemsByItemKey('vault:team', stone.itemKey)[0].amount, 4)
  db.reserveInventory('ordinary:alice', [{ ownerUuid: owner, ...stone, amount: 100 }])
  assert.throws(() => db.deletePersonalWarehouseToMomo(owner), /预留/)
  const entry = { fromOwnerUuid: owner, itemKey: stone.itemKey }
  assert.throws(() => server.apiAdminTransfer({}, { ...entry, toOwnerUuid: other, amount: 111 }), /预留/)
  assert.throws(() => server.apiAdminTransfer({}, { ...entry, toOwnerUuid: other, slots: [{ chestId: '10,64,-5', slot: 0 }] }), /预留/)
  db.addBalanceItems(owner, [{ ...dirt, amount: 2 }])
  assert.throws(() => server.apiAdminTransfer({}, { toOwnerUuid: other, items: [
    { fromOwnerUuid: owner, itemKey: dirt.itemKey, amount: 2 }, { ...entry, amount: 111 }
  ] }), /预留/)
  assert.equal(db.getBalance(owner, dirt.itemKey), 2)
  assert.equal(db.getBalance(other, stone.itemKey), 0)
  db.releaseInventoryReservation('ordinary:team')
  db.renameCustomWarehouse('Team', 'NewTeam')
  assert.equal(db.getBalance('vault:newteam', stone.itemKey), 10)
  db.releaseInventoryReservation('ordinary:alice')
  assert.equal(db.transferSlots(owner, other, stone.itemKey, { slots: [{ chestId: '10,64,-5', slot: 0 }] }).total, 64)
  server.apiAdminAdjust({}, { ownerUuid: owner, itemKey: stone.itemKey, action: 'add', amount: 2 })
  db.rebuildBalancesFromSlotLedger()
  assert.equal(db.getBalance(owner, stone.itemKey), 49)
})
