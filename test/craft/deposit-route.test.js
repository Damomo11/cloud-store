'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../../src/warehouse')

function candidateFixture (amounts = { far: 32, near: 32 }) {
  const warehouse = Object.create(Warehouse.prototype)
  const rows = [
    { chestId: 'far', x: 20, y: 64, z: 0, blockName: 'barrel', slot: 0, itemKey: 'stone', amount: amounts.far },
    { chestId: 'near', x: 2, y: 64, z: 0, blockName: 'barrel', slot: 0, itemKey: 'stone', amount: amounts.near }
  ]
  Object.assign(warehouse, {
    config: { warehouse: { containerSlots: 27 } },
    bot: {
      entity: { position: { x: 0, y: 64, z: 0 } },
      inventory: { items: () => [{ name: 'stone', count: 32, stackSize: 64 }] }
    },
    db: { listChestSlots: () => rows },
    warehouseState: { barrelLeases: new Map() },
    // 选桶比较的是机器人到木桶落脚点的距离；夹具按木桶坐标算直线距离。
    resolveContainerApproach: (chest, { fromPosition }) => ({
      status: 'ready',
      distance: Math.hypot(chest.x - fromPosition.x, chest.y - fromPosition.y, chest.z - fromPosition.z)
    }),
    catalog: {
      fromPrismarineItem: item => ({ itemKey: item.name }),
      getStackSize: () => 64
    },
    debug: () => {}
  })
  return warehouse
}

test('craft return chooses the nearest matching chest when capacities tie', () => {
  const warehouse = candidateFixture()
  const chest = warehouse.nextDepositChest(new Set(), { craftBatch: true })
  assert.equal(chest.chestId, 'near')
})

test('craft return keeps capacity ahead of distance when capacities differ', () => {
  // 近桶可并的容量略小：合成回库仍按容量优先选远桶。
  const warehouse = candidateFixture({ far: 32, near: 34 })
  const chest = warehouse.nextDepositChest(new Set(), { craftBatch: true })
  assert.equal(chest.chestId, 'far')
})

test('ordinary deposit picks the nearest chest among near-equal capacities', () => {
  // 普通存入：与最优桶差距不超过 8 格的桶里选最近的，省跑路。
  const warehouse = candidateFixture({ far: 32, near: 34 })
  const chest = warehouse.nextDepositChest(new Set())
  assert.equal(chest.chestId, 'near')
})

test('craft return does not reopen a chest after its pass is complete', async () => {
  const warehouse = Object.create(Warehouse.prototype)
  const chests = [
    { chestId: 'near', x: 2, y: 64, z: 0, blockName: 'barrel', sameItemFree: 2, emptySlots: 1 },
    { chestId: 'far', x: 20, y: 64, z: 0, blockName: 'barrel', sameItemFree: 2, emptySlots: 1 }
  ]
  let inventory = [
    { name: 'stone', slot: 9, count: 1 },
    { name: 'dirt', slot: 10, count: 1 }
  ]
  const opened = []
  Object.assign(warehouse, {
    config: { timing: { containerSettleMs: 0 }, warehouse: { maxEmptyDepositAttempts: 3, maxFullDepositAttempts: 3 } },
    bot: { entity: { position: { x: 0, y: 64, z: 0 } }, inventory: { items: () => inventory } },
    db: { listChests: () => chests },
    catalog: { fromPrismarineItem: item => ({ itemKey: item.name }) },
    nextDepositChest: (skipped, options) => {
      opened.push({ skipped: [...skipped].sort(), options })
      return chests.find(chest => !skipped.has(chest.chestId)) || null
    },
    openContainerAt: async chest => ({ chestId: chest.chestId }),
    closeContainerQuietly: () => {},
    currentDepositItemsFromContainer: () => inventory.map(item => ({ ...item, windowSlot: item.slot })),
    containerFreeSpaceFor: () => 1,
    tryDepositInto: async (container, item) => {
      if (container.chestId === 'near' && item.name === 'stone') {
        inventory = inventory.filter(value => value.name !== item.name)
        return 1
      }
      if (container.chestId === 'far' && item.name === 'dirt') {
        inventory = inventory.filter(value => value.name !== item.name)
        return 1
      }
      return 0
    },
    refreshChestSnapshot: () => {},
    verifyCraftContainer: async () => {},
    describeChest: chest => chest.chestId,
    debug: () => {},
    trace: () => {}
  })

  // 合成回库始终要求服务端实物证据。
  await warehouse.depositAllPossible({ craftBatch: true, requireServerEvidence: true })
  assert.deepEqual(opened.map(entry => entry.options.craftBatch), [true, true])
  assert.deepEqual(opened.map(entry => entry.skipped), [[], ['near']])
  assert.deepEqual(inventory, [])
})
