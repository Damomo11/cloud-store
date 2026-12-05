'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const ItemCatalog = require('../src/itemCatalog')
const StoreDb = require('../src/db')
const { normalizeUpdateComponents, sameSlotName } = require('../src/itemUpdateIdentity')

const catalog = new ItemCatalog('1.21.11')
const c = (type, data) => ({ type, data })
function record (components, name = 'paper') {
  return catalog.fromPrismarineItem({ name, count: 1, metadata: null, nbt: null, components })
}
function charm (nbtShape = false, model = false, version = 1) {
  return [
    c('custom_name', { text: '引雷符', italic: 0 }),
    c('lore', [{ text: '晴天召雷 · 消耗道具' }]),
    c('custom_data', { PublicBukkitValues: { 'tslplugins:thunder_charm': 1, 'tslplugins:thunder_charm_version': version } }),
    c('enchantment_glint_override', nbtShape ? 1 : true),
    c('consumable', nbtShape
      ? { animation: 'bow', consume_seconds: 1.2000000476837158, has_consume_particles: 0, sound: 'minecraft:intentionally_empty' }
      : { animation: 'bow', consume_seconds: 1.2000000476837158, makes_particles: false, effects: [], sound: { soundId: 1119 } }),
    ...(model ? [c('item_model', 'tsl:thunder_charm')] : [])
  ]
}

test('three production charm representations keep one identity without altering saved metadata', () => {
  const variants = [charm(), charm(true), charm(false, true)]
  const saved = variants.map(x => JSON.stringify(x))
  const rows = variants.map(x => record(x))
  assert.equal(new Set(rows.map(x => x.itemKey)).size, 1)
  assert.notEqual(rows[0].metaJson, rows[1].metaJson)
  assert.match(rows[2].metaJson, /tsl:thunder_charm/)
  assert.deepEqual(variants.map(x => JSON.stringify(x)), saved)
  for (const row of rows) assert.equal(catalog.canonicalizeStoredItem(row).itemKey, rows[0].itemKey)
})

test('charm version, functional effects and actual custom name remain distinct', () => {
  const base = record(charm())
  assert.notEqual(record(charm(false, false, 2)).itemKey, base.itemKey)
  const effects = charm()
  effects.find(x => x.type === 'consumable').data.effects = [{ type: 'teleport_randomly', diameter: 8 }]
  assert.notEqual(record(effects).itemKey, base.itemKey)
  const renamed = charm()
  renamed[0].data.text = '另一张引雷符'
  assert.notEqual(record(renamed).itemKey, base.itemKey)
  const untagged = charm().filter(x => x.type !== 'custom_data')
  assert.notEqual(record(untagged).itemKey, record([...untagged, c('item_model', 'other:model')]).itemKey)
})

test('generic consumables do not guess sound registry equivalence', () => {
  const a = [c('consumable', { sound: { soundId: 1119 }, effects: [] })]
  const b = [c('consumable', { sound: 'minecraft:intentionally_empty' })]
  assert.notEqual(record(a).itemKey, record(b).itemKey)
})

test('model defaults and glint booleans normalize while real model variants stay distinct', () => {
  const a = record([c('custom_model_data', { floats: [720] }), c('enchantment_glint_override', true)], 'ominous_trial_key')
  const b = record([c('custom_model_data', { floats: [720], flags: [], strings: [], colors: [] }), c('enchantment_glint_override', 1)], 'ominous_trial_key')
  assert.equal(a.itemKey, b.itemKey)
  assert.notEqual(a.itemKey, record([c('custom_model_data', { floats: [721] }), c('enchantment_glint_override', 1)], 'ominous_trial_key').itemKey)
})

test('CraftEngine network updates normalize only with a stable plugin identity', () => {
  const a = record([c('custom_data', { 'craftengine:id': 'me1odya:mooncake', 'craftengine:network_data': [1, 2], flavor: 'bean' })], 'pumpkin_pie')
  const b = record([c('custom_data', { 'craftengine:id': 'me1odya:mooncake', 'craftengine:network_data': [9], flavor: 'bean' })], 'pumpkin_pie')
  assert.equal(a.itemKey, b.itemKey)
  assert.notEqual(a.itemKey, record([c('custom_data', { 'craftengine:id': 'other:pie', flavor: 'bean' })], 'pumpkin_pie').itemKey)
  assert.notEqual(a.itemKey, record([c('custom_data', { 'craftengine:id': 'me1odya:mooncake', flavor: 'fruit' })], 'pumpkin_pie').itemKey)
  assert.notEqual(record([c('custom_data', { 'craftengine:network_data': [1] })]).itemKey,
    record([c('custom_data', { 'craftengine:network_data': [2] })]).itemKey)
})

test('normalization is idempotent and nested charm identities match loose items', () => {
  const boxes = []
  for (const components of [charm(), charm(true), charm(false, true)]) {
    assert.deepEqual(normalizeUpdateComponents(normalizeUpdateComponents(components)), normalizeUpdateComponents(components))
    const nested = catalog.fromContainerEntry({ itemId: 'minecraft:paper', count: 1, components })
    assert.equal(nested.itemKey, record(components).itemKey)
    boxes.push(record([c('container', { contents: [{ itemId: 'minecraft:paper', count: 3, components }] })], 'shulker_box').itemKey)
  }
  assert.equal(new Set(boxes).size, 1)
  assert.notEqual(boxes[0], record([c('container', { contents: [{ itemId: 'minecraft:paper', count: 4, components: charm() }] })], 'shulker_box').itemKey)
})

test('catalog migration merges equivalent charm keys while preserving owners, locations and summaries', t => {
  const db = new StoreDb(':memory:', { admins: [] })
  t.after(() => db.close())
  const rows = [charm(), charm(true), charm(false, true)].map((components, index) => ({ ...record(components), itemKey: `historical-${index}` }))
  db.upsertChest({ chestId: '1,2,3', x: 1, y: 2, z: 3, blockName: 'barrel' })
  db.replaceChestSlots('1,2,3', rows.map((r, slot) => ({ ...r, slot, amount: slot + 1 })), { ownerBySlot: { 0: 'alice', 1: 'alice', 2: 'bob' } })
  db.adjustUnlocated('carol', rows[1].itemKey, 4)
  const result = db.setCatalog(catalog)
  assert.equal(result.moved, 3)
  const key = record(charm()).itemKey
  assert.equal(db.getBalance('alice', key), 3)
  assert.equal(db.getBalance('bob', key), 3)
  assert.equal(db.getBalance('carol', key), 4)
  assert.equal(db.getUnlocatedAmount('carol', key), 4)
  assert.deepEqual(db.db.prepare('SELECT slot,owner_uuid FROM slot_ledger ORDER BY slot').all(), [
    { slot: 0, owner_uuid: 'alice' }, { slot: 1, owner_uuid: 'alice' }, { slot: 2, owner_uuid: 'bob' }
  ])
  assert.equal(db.db.prepare('SELECT COUNT(DISTINCT item_key) n FROM chest_slots').get().n, 1)
})

test('same-slot continuity never treats containers or different item types as ordinary renamed metadata', () => {
  const before = { itemId: 'minecraft:paper', displayName: '引雷符', metaJson: '{}' }
  assert.equal(sameSlotName(before, { ...before }), true)
  assert.equal(sameSlotName(before, { ...before, itemId: 'minecraft:stone' }), false)
  assert.equal(sameSlotName(before, { ...before, displayName: '纸' }), false)
  const box = { ...before, itemId: 'minecraft:shulker_box', displayName: '潜影盒' }
  assert.equal(sameSlotName(box, box), false)
  assert.equal(sameSlotName(before, { ...before, metaJson: JSON.stringify({ components: [c('container', {})] }) }), false)
})
