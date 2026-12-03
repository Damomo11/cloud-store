'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../../src/warehouse')

test('craft recovery continues to the next registered barrel after one fills', async () => {
  const warehouse = Object.create(Warehouse.prototype)
  let inventory = [{ name: 'stone_bricks', itemKey: 'stone-bricks', slot: 9, count: 2, stackSize: 64 }]
  const chests = [
    { chestId: 'first', x: 0, y: 64, z: 0, blockName: 'barrel' },
    { chestId: 'second', x: 2, y: 64, z: 0, blockName: 'barrel' }
  ]
  let firstFree = 1
  const opened = []
  const verifiedAt = []
  Object.assign(warehouse, {
    config: {
      timing: { containerSettleMs: 0 },
      warehouse: { maxEmptyDepositAttempts: 3, maxFullDepositAttempts: 3 }
    },
    bot: {
      entity: { position: { x: 0, y: 64, z: 0 } },
      inventory: { items: () => inventory.map(item => ({ ...item })) }
    },
    catalog: {
      fromPrismarineItem: item => ({ itemKey: item.itemKey }),
      getStackSize: () => 64
    },
    db: { listChests: () => chests },
    nextDepositChest: (skipped, options) => {
      opened.push({ skipped: [...skipped], craftBatch: options.craftBatch })
      return chests.find(chest => !skipped.has(chest.chestId)) || null
    },
    openContainerAt: async chest => ({ chestId: chest.chestId }),
    currentDepositItemsFromContainer: () => inventory.map(item => ({ ...item, windowSlot: item.slot })),
    containerFreeSpaceFor: container => container.chestId === 'first' ? firstFree : 64,
    tryDepositInto: async (container, item) => {
      const moved = Math.min(item.count, container.chestId === 'first' ? 1 : item.count)
      if (container.chestId === 'first') firstFree -= moved
      inventory = inventory
        .map(value => value.name === item.name ? { ...value, count: value.count - moved } : value)
        .filter(value => value.count > 0)
      return moved
    },
    refreshChestSnapshot: () => {},
    verifyCraftContainer: async chest => {
      verifiedAt.push({ chestId: chest.chestId, remaining: inventory.length })
      assert.equal(inventory.length, 0, 'a full barrel must not abort the remaining registered route')
    },
    closeContainerQuietly: () => {},
    describeChest: chest => chest.chestId,
    debug: () => {},
    trace: () => {}
  })

  await warehouse.depositAllPossible({ requireServerEvidence: true, craftBatch: true })

  assert.deepEqual(opened.map(entry => entry.skipped), [[], ['first']])
  assert.ok(opened.every(entry => entry.craftBatch === true))
  assert.deepEqual(verifiedAt, [
    { chestId: 'first', remaining: 0 },
    { chestId: 'second', remaining: 0 }
  ])
  assert.deepEqual(inventory, [])
})
