const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

const TARGET = {
  itemKey: 'target-key',
  itemId: 'minecraft:white_stained_glass',
  displayName: '白色染色玻璃'
}

const STALE_BOX = {
  itemKey: 'box-stale',
  itemId: 'minecraft:shulker_box',
  displayName: '潜影盒',
  nbtJson: 'null',
  metaJson: '{}'
}

const REAL_BOX = {
  itemKey: 'box-real',
  itemId: 'minecraft:shulker_box',
  displayName: '潜影盒',
  nbtJson: 'null',
  metaJson: '{}'
}

function createFixture ({ realBoxPhysical = true, realRow = true } = {}) {
  const mismatches = []
  const fallbackQueries = []
  const slotLookups = []

  const db = {
    getItemByKey: key => {
      if (key === TARGET.itemKey) return { ...TARGET }
      if (key === STALE_BOX.itemKey) return { ...STALE_BOX }
      if (key === REAL_BOX.itemKey) return { ...REAL_BOX }
      return null
    },
    // 计划源盒（stale）没有任何木桶位置记录；回退盒有
    listSlotsForItemKey: key => {
      slotLookups.push(key)
      if (key === REAL_BOX.itemKey && realBoxPhysical) {
        return [{ chestId: 'chest-1', x: 1, y: 2, z: 3, blockName: 'barrel', slot: 0, amount: 1 }]
      }
      return []
    },
    getOwnerShulkersContainingItemKey: (ownerUuid, itemKey) => {
      fallbackQueries.push({ ownerUuid, itemKey })
      if (!realRow) return []
      return [{
        shulkerItemKey: REAL_BOX.itemKey,
        shulkerAmount: 1,
        containedAmount: 1728
      }]
    },
    getShulkerRepackRecovery: () => null,
    clearShulkerRepackRecovery: () => {},
    beginShulkerRepackRecovery: () => {},
    markShulkerRepackPhysicalChange: () => ({}),
    commitShulkerRepackRecovery: () => {},
    getBalance: (ownerUuid, key) => key === STALE_BOX.itemKey || key === REAL_BOX.itemKey ? 1 : 0,
    hasOpenInventoryMismatch: () => false,
    addInventoryMismatch: (kind, ownerUuid, username, item, amount, note) => {
      mismatches.push({ kind, ownerUuid, username, itemKey: item.itemKey, amount, note })
    }
  }
  const catalog = {
    fromPrismarineItem: item => item.name === 'shulker_box'
      ? { ...(item.itemKeyHint === 'after' ? { ...REAL_BOX, itemKey: 'box-real-after' } : REAL_BOX) }
      : { ...TARGET },
    isShulkerBox: itemId => String(itemId).endsWith('shulker_box')
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.debug = false
  config.timing.containerSettleMs = 0

  const warehouse = new Warehouse({ username: 'BotA', inventory: { items: () => [] } }, db, catalog, config)
  warehouse.takeOneShulkerFromChest = async () => {
    const box = { name: 'shulker_box', slot: 36, count: 1 }
    warehouse.bot.inventory.items = () => [box]
    return box
  }
  warehouse.equipItemInHand = async () => {}
  warehouse.openQuickShulkerWindow = async () => ({
    inventoryStart: 27,
    inventoryEnd: 63,
    items: () => [{ slot: 0, count: 1728, name: 'glass' }],
    close: () => {}
  })
  warehouse.waitForContainerItemCount = async () => 1728
  warehouse.tryWithdrawExactFrom = async () => 64
  warehouse.waitForChangedShulkerItem = async () => ({ name: 'shulker_box', itemKeyHint: 'after', slot: 36, count: 1 })
  warehouse.verifyShulkerExtraction = () => {}
  warehouse.returnShulkerToChest = async () => ({ ...REAL_BOX })

  return { warehouse, mismatches, fallbackQueries, slotLookups }
}

const allocation = {
  ...TARGET,
  amount: 64,
  ownerUuid: 'vault:椰汁橙',
  ownerUsername: '椰汁橙',
  withdrawMode: 'shulker_extract',
  sourceShulkerItemKey: STALE_BOX.itemKey,
  sourceBoxCount: 1
}

test('planned source box without physical records falls back to another owned box', async () => {
  const { warehouse, mismatches, fallbackQueries } = createFixture()

  const result = await warehouse.withdrawFromShulkerBoxes(structuredClone(allocation))

  assert.deepEqual(fallbackQueries, [{ ownerUuid: 'vault:椰汁橙', itemKey: TARGET.itemKey }])
  assert.equal(result.withdrawn.reduce((sum, item) => sum + item.amount, 0), 64)
  assert.equal(result.missing.length, 0)
  // 漂移的计划源盒记一条 missing 异常，供 Web 管理页对账
  assert.equal(mismatches.length, 1)
  assert.equal(mismatches[0].kind, 'missing')
  assert.equal(mismatches[0].itemKey, STALE_BOX.itemKey)
  assert.equal(mismatches[0].amount, 1)
  assert.equal(mismatches[0].ownerUuid, 'vault:椰汁橙')
})

test('strict craft extraction does not use an unreserved fallback box', async () => {
  const { warehouse, mismatches, fallbackQueries } = createFixture()
  const strictAllocation = { ...structuredClone(allocation), allowSourceFallback: false }

  const result = await warehouse.withdrawFromShulkerBoxes(strictAllocation)

  assert.deepEqual(fallbackQueries, [])
  assert.equal(result.withdrawn.length, 0)
  assert.deepEqual(result.missing.map(item => item.amount), [64])
  assert.equal(mismatches.length, 1)
})

test('no physical box anywhere reports missing without throwing', async () => {
  const { warehouse, mismatches } = createFixture({ realBoxPhysical: false })

  const result = await warehouse.withdrawFromShulkerBoxes(structuredClone(allocation))

  assert.equal(result.withdrawn.length, 0)
  assert.deepEqual(result.missing.map(item => item.amount), [64])
  assert.equal(mismatches.length, 1, 'the stale planned box is still reported as mismatched')
})

test('no fallback row available still reports missing', async () => {
  const { warehouse, mismatches } = createFixture({ realRow: false })

  const result = await warehouse.withdrawFromShulkerBoxes(structuredClone(allocation))

  assert.equal(result.withdrawn.length, 0)
  assert.deepEqual(result.missing.map(item => item.amount), [64])
  assert.equal(mismatches.length, 1)
})


test('a failed box return retried with the fresh changed box continues the original extraction exactly once', async () => {
  const { warehouse } = createFixture()
  const returned = []
  const committed = []
  const physical = []
  const changed = { name: 'shulker_box', itemKeyHint: 'after', slot: 41, count: 1 }
  const resynced = { ...changed, slot: 42 }
  warehouse.waitForChangedShulkerItem = async () => {
    warehouse.bot.inventory.items = () => [changed]
    return changed
  }
  warehouse.db.markShulkerRepackPhysicalChange = (...args) => physical.push(args)
  warehouse.db.commitShulkerRepackRecovery = botId => committed.push(botId)
  warehouse.returnShulkerToChest = async (chest, item, options) => {
    returned.push({ chest, item, options })
    if (returned.length === 1) {
      warehouse.bot.inventory.items = () => [resynced]
      throw new Error('放回木桶失败，实际放入 0 个潜影盒。')
    }
    assert.equal(item, resynced, 'retry must locate the changed box in the live inventory')
    assert.equal(item.slot, 42, 'retry must not reuse the old inventory slot')
    warehouse.bot.inventory.items = () => []
  }

  const result = await warehouse.withdrawFromShulkerBoxes(structuredClone(allocation))

  assert.equal(returned.length, 2)
  assert.equal(returned[1].options.ownerUuid, allocation.ownerUuid)
  assert.deepEqual(returned[1].options, returned[0].options)
  assert.equal(physical.length, 1, 'physical extraction must not be repeated')
  assert.equal(physical[0][1].itemKey, 'box-real-after')
  assert.deepEqual(committed, [warehouse.botId], 'only the confirmed return commits the repack')
  assert.equal(result.withdrawn.reduce((sum, item) => sum + item.amount, 0), 64)
  assert.deepEqual(result.missing, [])
})

test('persistently failed changed-box returns preserve the repack and do not claim withdrawal success', async () => {
  const { warehouse } = createFixture()
  let committed = 0
  let physical = 0
  const changed = { name: 'shulker_box', itemKeyHint: 'after', slot: 41, count: 1 }
  warehouse.waitForChangedShulkerItem = async () => {
    warehouse.bot.inventory.items = () => [changed]
    return changed
  }
  warehouse.db.markShulkerRepackPhysicalChange = () => { physical++ }
  warehouse.db.commitShulkerRepackRecovery = () => { committed++ }
  warehouse.returnShulkerToChest = async () => { throw new Error('放回木桶失败，实际放入 0 个潜影盒。') }

  await assert.rejects(warehouse.withdrawFromShulkerBoxes(structuredClone(allocation)), /实际放入 0/)

  assert.equal(physical, 1)
  assert.equal(committed, 0)
  assert.deepEqual(warehouse.bot.inventory.items(), [changed])
})
