'use strict'

const test = require('node:test')
const { moveStock } = require('./helpers/physical-stock')
const assert = require('node:assert/strict')
const StoreDb = require('../src/db')
const ItemCatalog = require('../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../src/config')

// activate 必须在 minecraft-data 之前（与 src/index.js 同序）
require('../src/via').activate()
const md = require('minecraft-data')
const LEGACY_NOTE_BLOCK = md('1.21.11').itemsByName.note_block.id // 748
const CURRENT_NOTE_BLOCK = md('26.3').itemsByName.note_block.id // 855
const LEGACY_COBBLESTONE = md('1.21.11').itemsByName.cobblestone.id
const CURRENT_COBBLESTONE = md('26.3').itemsByName.cobblestone.id

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  db.setCatalog(new ItemCatalog('26.3'))
  return { db, config, momo: config.momoOwner, close: () => db.close() }
}

// 内容档案：数字 itemId 按指定目录编码（era='legacy' 模拟迁移前入账，era='current' 模拟 26.3 扫描）
function boxMetaJson (era, numericId, count = 1645) {
  const id = era === 'legacy' ? { note: LEGACY_NOTE_BLOCK, cobble: LEGACY_COBBLESTONE } : { note: CURRENT_NOTE_BLOCK, cobble: CURRENT_COBBLESTONE }
  const chosen = numericId === 'note' ? id.note : id.cobble
  return JSON.stringify({
    metadata: null,
    components: [{ type: 'container', data: { contents: [{ itemId: chosen, itemCount: count, addedComponentCount: 0, removedComponentCount: 0 }] } }]
  })
}

function shulkerItem (key, metaJson, amount = 1) {
  return { itemKey: key, itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: 'null', metaJson, amount }
}

// 连续两次可靠回读：旧格确认消失，再在不同格发现新指纹。总数本身不能推断归属。
function observeDrift (f, owners, newCount, content = 'note') {
  const old = shulkerItem('minecraft:shulker_box|' + 'a1'.repeat(20), boxMetaJson('legacy', 'note'))
  const fresh = shulkerItem('minecraft:shulker_box|' + 'b2'.repeat(20), boxMetaJson('current', content))
  for (const owner of owners) moveStock(f.db, owner, old, 1)
  f.db.replaceChestSlots('0,64,0', [], { cause: 'sync' })
  const observed = Array.from({ length: newCount }, (_, i) => ({ ...fresh, slot: 10 + i }))
  f.db.replaceChestSlots('0,64,0', observed, { cause: 'sync' })
  return { old, fresh, result: f.db.reconcileTotalsToMomo([{ ...fresh, amount: newCount }]) }
}

test('可靠缺格和新格按跨目录盒内容回配给唯一原主', t => {
  const f = fixture(); t.after(f.close)
  const { old, fresh, result } = observeDrift(f, ['vault:a'], 1)
  assert.equal(result.driftRepair.movedAmount, 1)
  assert.equal(f.db.getBalance('vault:a', old.itemKey), 0)
  assert.equal(f.db.getBalance('vault:a', fresh.itemKey), 1)
  assert.equal(f.db.listSlotOwners('0,64,0').get(10), 'vault:a')
})

test('两端盒内物品不同，保留待复核差额', t => {
  const f = fixture(); t.after(f.close)
  const { fresh, result } = observeDrift(f, ['vault:a'], 1, 'cobble')
  assert.equal(result.driftRepair.repaired, 0)
  assert.equal(f.db.getBalance(f.momo, fresh.itemKey), 1)
  assert.deepEqual(f.db.db.prepare("SELECT kind FROM inventory_mismatches WHERE status='open' ORDER BY kind").all().map(r => r.kind), ['extra', 'missing'])
})

test('两人都缺同内容盒子时不按先后把新盒给其中一人', t => {
  const f = fixture(); t.after(f.close)
  const { fresh, result } = observeDrift(f, ['vault:a', 'vault:b'], 1)
  assert.equal(result.driftRepair.repaired, 0)
  assert.equal(f.db.getBalance(f.momo, fresh.itemKey), 1)
  assert.equal(f.db.getBalance('vault:a', fresh.itemKey) + f.db.getBalance('vault:b', fresh.itemKey), 0)
})

test('只将一只实扣过的盒子划回，剩余实物仍有独立归属格', t => {
  const f = fixture(); t.after(f.close)
  const { old, fresh, result } = observeDrift(f, ['vault:a', f.momo], 2)
  assert.equal(result.driftRepair.movedAmount, 1)
  assert.equal(f.db.getBalance(f.momo, old.itemKey) + f.db.getBalance('vault:a', old.itemKey), 0)
  assert.equal(f.db.getBalance('vault:a', fresh.itemKey), 1)
  assert.equal(f.db.getBalance(f.momo, fresh.itemKey), 1)
})

test('兜底回填：上次同步漏配扣走/划入 momo 的盒子，下次同步按异常留痕划回原主', async () => {
  const f = fixture()
  try {
    const oldKey = 'minecraft:shulker_box|' + '07'.repeat(20)
    const newKey = 'minecraft:shulker_box|' + '18'.repeat(20)
    const owner = 'vault:yezhicheng'
    for (const key of [oldKey, newKey]) {
      f.db.upsertItem({ itemKey: key, itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: 'null', metaJson: '{}' })
    }
    // 模拟上次同步漏配后的状态：owner 旧指纹已被 sync_deduct 扣走（余额 0），
    // momo 持有新指纹 ×1；异常留痕 extra(momo,新指纹) + missing(owner,旧指纹,实扣1)。
    f.db.addBalanceItems(f.momo, [shulkerItem(newKey, boxMetaJson('current', 'note'), 1)])
    f.db.addInventoryMismatch('extra', f.momo, 'momo', shulkerItem(newKey, boxMetaJson('current', 'note'), 1), 1, '同步发现仓库实物多于账本，已自动划入 momo。')
    f.db.addInventoryMismatch('missing', owner, '椰汁橙', shulkerItem(oldKey, boxMetaJson('legacy', 'note'), 1), 1, '同步发现仓库实物少于账本，已自动扣除账面 x1。', 1)

    // 下一次同步：实物仍只有新指纹 ×1（与 momo 账面一致，主循环不动账），
    // 但回填通道应把 momo 多持的新指纹划回原主。
    const actualTotals = [shulkerItem(newKey, boxMetaJson('current', 'note'), 1)]
    const result = f.db.reconcileTotalsToMomo(actualTotals)

    assert.equal(result.driftRepair.repaired, 1)
    assert.equal(f.db.getBalance(owner, newKey), 1)
    assert.equal(f.db.getBalance(f.momo, newKey), 0)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='sync_drift_repair'").get().n, 1)
    const open = f.db.db.prepare("SELECT COUNT(*) AS n FROM inventory_mismatches WHERE status='open'").get().n
    assert.equal(open, 0)
  } finally { f.close() }
})

test('兜底回填：内容不同不回配，异常留给人工', async () => {
  const f = fixture()
  try {
    const oldKey = 'minecraft:shulker_box|' + '29'.repeat(20)
    const newKey = 'minecraft:shulker_box|' + '3a'.repeat(20)
    const owner = 'vault:other'
    for (const key of [oldKey, newKey]) {
      f.db.upsertItem({ itemKey: key, itemId: 'minecraft:shulker_box', displayName: '潜影盒', nbtJson: 'null', metaJson: '{}' })
    }
    moveStock(f.db, f.momo, shulkerItem(newKey, boxMetaJson('current', 'note')), 1)
    f.db.addInventoryMismatch('extra', f.momo, 'momo', shulkerItem(newKey, boxMetaJson('current', 'note'), 1), 1, '同步发现仓库实物多于账本，已自动划入 momo。')
    f.db.addInventoryMismatch('missing', owner, '其他', shulkerItem(oldKey, boxMetaJson('legacy', 'cobble'), 1), 1, '同步发现仓库实物少于账本，已自动扣除账面 x1。', 1)

    const actualTotals = [shulkerItem(newKey, boxMetaJson('current', 'note'), 1)]
    const result = f.db.reconcileTotalsToMomo(actualTotals)

    assert.equal(result.driftRepair.repaired, 0)
    assert.equal(f.db.getBalance(f.momo, newKey), 1)
    assert.equal(f.db.getBalance(owner, newKey), 0)
    assert.equal(f.db.db.prepare("SELECT COUNT(*) AS n FROM transactions WHERE type='sync_drift_repair'").get().n, 0)
  } finally { f.close() }
})
