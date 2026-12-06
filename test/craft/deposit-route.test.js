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

test('nextDepositChest pre-sorts large negative-coordinate empty chest pools by distance without exhausting approach budget or spamming traces', () => {
  const warehouse = Object.create(Warehouse.prototype)
  const rows = []
  // 模拟线上 3900+ 负坐标空桶：字符串字典序 "-23015" 排在最前，而 bot 站在 -23054，最近空桶在 -23059。
  for (let x = -23015; x >= -23068; x--) {
    for (let y = -45; y >= -58; y--) {
      for (let z = -24774; z >= -24778; z--) {
        rows.push({
          chestId: `${x},${y},${z}`,
          x, y, z,
          blockName: 'barrel',
          slot: null,
          itemKey: null,
          amount: 0
        })
      }
    }
  }
  const traces = []
  let resolveCalls = 0
  const spyResolveContainerApproach = Warehouse.prototype.resolveContainerApproach
  Object.assign(warehouse, {
    config: { warehouse: { containerSlots: 27 } },
    bot: {
      entity: { position: { x: -23054.22, y: -53, z: -24777.5 } },
      inventory: { items: () => [{ name: 'tnt', count: 64, stackSize: 64 }] }
    },
    db: { listChestSlots: () => rows },
    warehouseState: { barrelLeases: new Map() },
    hasForeignSlotLeases: () => false,
    catalog: {
      fromPrismarineItem: item => ({ itemKey: item.name }),
      getStackSize: () => 64
    },
    describeChest: chest => `barrel@${chest.chestId}`,
    trace: (phase, event, fields) => traces.push({ phase, event, ...fields }),
    debug: () => {},
    createContainerGeometryCache: () => ({ blocks: new Map() }),
    resolveContainerApproach (chest, options = {}) {
      resolveCalls++
      // 复现圆筒模式每桶消耗 ~8 点共享预算：预算耗尽后一律返回 budget_exhausted (Infinity)。
      if (options.budget) {
        if (options.budget.remaining < 8) {
          options.budget.remaining = 0
          if (options.trace !== false) this.traceContainerApproach(chest, { status: 'unknown', distance: Infinity, reason: 'budget_exhausted' }, options.fromPosition)
          return { status: 'unknown', distance: Infinity, reason: 'budget_exhausted' }
        }
        options.budget.remaining -= 8
      }
      const from = options.fromPosition
      const approach = {
        status: 'ready',
        position: { x: chest.x + 0.5, y: from.y, z: from.z },
        distance: Math.hypot((chest.x + 0.5) - from.x, (chest.y + 0.5) - from.y, (chest.z + 0.5) - from.z),
        reason: 'openable_stand'
      }
      if (options.trace !== false) this.traceContainerApproach(chest, approach, from)
      return approach
    },
    traceContainerApproach: Warehouse.prototype.traceContainerApproach
  })
  assert.equal(typeof spyResolveContainerApproach, 'function')

  const ordinary = warehouse.nextDepositChest(new Set())
  assert.equal(ordinary?.x, -23055, '普通存货应优先命中身边最近一列空桶（-23054.5 中心距 -23054.22 仅 0.28），而非远端 23+ 格的 -23031')
  assert.ok(ordinary.approach.distance < 1, `expected nearby stand distance, got ${ordinary.approach.distance}`)
  assert.ok(resolveCalls < 1500 && resolveCalls < rows.length / 2, `expected pruned approach checks, got ${resolveCalls}`)
  assert.equal(traces.length, 0, '选桶评估不应向 withdraw-trace 刷出大量 container_approach 日志')

  resolveCalls = 0
  const craftBest = warehouse.nextDepositChest(new Set(), { craftBatch: true })
  assert.equal(craftBest?.x, -23055, '合成回库进入空桶平局层时同样应先命中近处空桶')
  assert.ok(resolveCalls < 1500 && resolveCalls < rows.length / 2, `expected pruned approach checks in craftBatch, got ${resolveCalls}`)
  assert.equal(traces.length, 0)
})
