const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const Vec3 = require('vec3')
const { DEFAULT_CONFIG } = require('../src/config')

const ITEM = { itemKey: 'minecraft:stone|plain', itemId: 'minecraft:stone', displayName: '石头' }

// 假木桶窗口：contents 为 [{ itemKey, count, slot }]
function createContainer (contents) {
  const slots = new Array(27).fill(null)
  for (const entry of contents) {
    slots[entry.slot] = { name: 'stone', itemKey: entry.itemKey, count: entry.count, slot: entry.slot }
  }
  const container = {
    inventoryStart: 27,
    inventoryEnd: 63,
    slots,
    selectedItem: null,
    items: () => slots.filter(Boolean),
    containerItems: () => slots.map((item, slot) => (item ? { ...item, slot } : null)).filter(Boolean),
    close: () => {}
  }
  return container
}

function createFixture (options = {}) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.timing.containerSettleMs = 0
  config.timing.containerClickIntervalMs = 0
  config.timing.dropIntervalMs = 0
  config.timing.withdrawMaxUnlocatedBarrels = options.limit ?? 12
  config.timing.unlocatedBarrelWaitMs = options.waitMs ?? 50

  const chests = options.chests || [
    { chestId: 'a', x: 1, y: 64, z: 1, blockName: 'barrel' },
    { chestId: 'b', x: 2, y: 64, z: 1, blockName: 'barrel' }
  ]
  const refreshed = []
  const inventory = []

  const db = {
    transaction: fn => fn(),
    listChests: () => chests,
    listSlotsForItemKey: () => [],          // 账本没有任何位置记录
    getItemByKey: () => ({ ...ITEM }),
    upsertChest: () => {},
    replaceChestSlots: (chestId, slots, context) => {
      refreshed.push({ chestId, cause: context.cause, slots: slots.map(s => ({ itemKey: s.itemKey, slot: s.slot, amount: s.amount })) })
    },
    addInventoryMismatch: () => {},
    hasOpenInventoryMismatch: () => false
  }

  const catalog = {
    fromPrismarineItem: item => ({ ...item, itemKey: item.itemKey || ITEM.itemKey })
  }

  const opened = []
  const bot = {
    players: {},
    currentWindow: null,
    entity: { position: new Vec3(0, 64, 0) },
    inventory: { items: () => inventory.slice() },
    blockAt: pos => (options.blockAt ? options.blockAt(pos) : { name: 'barrel', position: pos })
  }

  const warehouse = new Warehouse(bot, db, catalog, config)
  warehouse.homePosition = new Vec3(0, 64, 0)

  warehouse.resolveContainerApproach = chest => ({ status: 'ready', distance: warehouse.homePosition.distanceTo(chest), position: new Vec3(chest.x, chest.y, chest.z + 1) })
  warehouse.gotoForContainer = async chest => warehouse.resolveContainerApproach(chest)
  // 覆盖打开逻辑：按 chest 顺序返回预设结果
  const openPlan = options.openPlan || []
  warehouse.openContainerBlock = async block => {
    const index = opened.length
    opened.push(block.position)
    const step = openPlan[index] || { kind: 'timeout' }
    if (step.kind === 'timeout') {
      const error = new Error('打开箱子超时')
      error.openResult = 'timeout'
      throw error
    }
    if (step.kind === 'refused') {
      const error = new Error('打开箱子后没有收到窗口')
      error.openResult = 'refused'
      throw error
    }
    return createContainer(step.contents || [])
  }

  warehouse.tryWithdrawExactFrom = async (container, itemKey, amount, slots, options) => {
    let left = amount
    for (const slot of slots) {
      const item = container.slots[slot]
      if (!item || item.itemKey !== itemKey) continue
      const taken = Math.min(item.count, left)
      item.count -= taken
      if (!item.count) container.slots[slot] = null
      left -= taken
      inventory.push({ ...item, count: taken })
      options.onSlotsTaken?.([{ slot, count: taken }])
      if (!left) break
    }
    return amount - left
  }
  return { warehouse, config, bot, db, catalog, opened, refreshed, inventory }
}

test('unlocated search opens barrels, takes the item and refreshes the record', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    openPlan: [
      { kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 6, slot: 0 }] },
      { kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 4, slot: 1 }] }
    ]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2, '两批各开一个桶')
  assert.equal(result.searchedUnlocatedBarrels, 2)
  assert.equal(result.withdrawn[0].amount, 10)
  assert.equal(refreshed.length, 4, '取货前后每个读到内容的桶都要刷新记录')
  assert.equal(result.missing.length, 0)
})

test('unlocated search refreshes a barrel that does not hold the item and keeps searching', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    openPlan: [
      { kind: 'ok', contents: [{ itemKey: 'minecraft:dirt|plain', count: 3, slot: 0 }] },
      { kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 10, slot: 2 }] }
    ]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2)
  assert.equal(refreshed.length, 4, '没有目标物品的桶也要按实测内容刷新')
  assert.equal(refreshed[0].slots[0].itemKey, 'minecraft:dirt|plain')
  assert.equal(result.withdrawn[0].amount, 10)
})

test('an empty window is skipped without writing an empty record', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    openPlan: [
      { kind: 'ok', contents: [] },
      { kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 10, slot: 0 }] }
    ]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2)
  assert.equal(refreshed.length, 2, '空桶不能写空记录')
  assert.equal(result.withdrawn[0].amount, 10)
})

test('a barrel that never answers is skipped without changing its stock', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    waitMs: 30,
    openPlan: [{ kind: 'timeout' }, { kind: 'timeout' }]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2, '超时后继续下一个桶')
  assert.equal(refreshed.length, 0, '超时不写记录')
  assert.equal(result.withdrawn.length, 0)
  assert.equal(result.missing[0].amount, 10)
  assert.equal(result.unlocated.length, 1, '无位置标记保留，供上层跳过重试')
})

test('close_window alone is refused, not counted as an empty barrel', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    openPlan: [
      { kind: 'refused' },
      { kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 10, slot: 0 }] }
    ]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2, '被拒绝后继续下一个桶')
  assert.equal(refreshed.length, 2, '被拒绝的桶不写记录')
  assert.equal(result.withdrawn[0].amount, 10)
})

test('a coordinate that is no longer a barrel is skipped without throwing', async () => {
  const { warehouse, opened } = createFixture({
    blockAt: () => ({ name: 'stone' }),
    openPlan: []
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 0, '不是木桶的坐标不该尝试打开')
  assert.equal(result.withdrawn.length, 0)
  assert.equal(result.missing[0].amount, 10)
})

test('the barrel search cap is honoured', async () => {
  const { warehouse, opened } = createFixture({
    limit: 2,
    chests: [
      { chestId: 'a', x: 1, y: 64, z: 1, blockName: 'barrel' },
      { chestId: 'b', x: 2, y: 64, z: 1, blockName: 'barrel' },
      { chestId: 'c', x: 3, y: 64, z: 1, blockName: 'barrel' },
      { chestId: 'd', x: 4, y: 64, z: 1, blockName: 'barrel' },
      { chestId: 'e', x: 5, y: 64, z: 1, blockName: 'barrel' }
    ],
    openPlan: [{ kind: 'timeout' }, { kind: 'timeout' }, { kind: 'timeout' }]
  })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 2, '上限 2 时最多只开 2 个桶')
  assert.equal(result.searchedUnlocatedBarrels, 2)
})

test('a limit of 0 restores the old behavior and opens nothing', async () => {
  const { warehouse, opened } = createFixture({ limit: 0 })

  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 10, ownerUuid: 'vault-1' }])

  assert.equal(opened.length, 0)
  assert.equal(result.searchedUnlocatedBarrels, 0)
  assert.equal(result.missing[0].amount, 10)
  assert.equal(result.unlocated.length, 1)
})

test('candidate barrels are ordered by distance from home', () => {
  const { warehouse } = createFixture({
    chests: [
      { chestId: 'far', x: 40, y: 64, z: 0, blockName: 'barrel' },
      { chestId: 'near', x: 2, y: 64, z: 0, blockName: 'barrel' },
      { chestId: 'mid', x: 10, y: 64, z: 0, blockName: 'barrel' }
    ]
  })

  const groups = warehouse.buildUnlocatedSearchGroups()

  assert.deepEqual(groups.map(group => group.chestId), ['near', 'mid', 'far'])
  assert.equal(groups[0].recordedAmount, null, '无记录不能伪装成 0')
})

test('未定位搜索跳过仍被占用的木桶，在下一桶取货并保留原租约', async () => {
  const { warehouse, opened, refreshed } = createFixture({
    openPlan: [{ kind: 'ok', contents: [{ itemKey: ITEM.itemKey, count: 2, slot: 0 }] }]
  })
  const other = {}
  warehouse.warehouseState.barrelSlotLeases.set('a', new Map([[other, new Set([0])]]))
  warehouse.waitBarrelSlotsFree = async () => true
  const result = await warehouse.withdrawAllocations([{ ...ITEM, amount: 2, ownerUuid: 'vault-1' }])
  assert.equal(result.withdrawn[0].amount, 2)
  assert.deepEqual(opened.map(pos => pos.x), [2])
  assert.ok(refreshed.every(row => row.chestId === 'b'))
  assert.ok(warehouse.warehouseState.barrelSlotLeases.get('a').get(other).has(0))
  assert.equal(warehouse.warehouseState.barrelLeases.size, 0)
})

test('buildUnlocatedSearchGroups pre-sorts huge negative-coordinate chest pools by distance before approach resolution', () => {
  const chests = []
  for (let x = -23015; x >= -23068; x--) {
    for (let y = -45; y >= -58; y--) {
      for (let z = -24774; z >= -24778; z--) {
        chests.push({ chestId: `${x},${y},${z}`, x, y, z, blockName: 'barrel' })
      }
    }
  }
  const { warehouse } = createFixture({ limit: 5, chests })
  warehouse.bot.entity.position = new Vec3(-23054.22, -53, -24777.5)
  let resolveCalls = 0
  warehouse.resolveContainerApproach = (chest, options = {}) => {
    resolveCalls++
    if (options.budget) {
      if (options.budget.remaining < 8) {
        options.budget.remaining = 0
        return { status: 'unknown', distance: Infinity, reason: 'budget_exhausted' }
      }
      options.budget.remaining -= 8
    }
    const from = options.fromPosition || warehouse.bot.entity.position
    return {
      status: 'ready',
      distance: Math.hypot((chest.x + 0.5) - from.x, (chest.y + 0.5) - from.y, (chest.z + 0.5) - from.z),
      position: new Vec3(chest.x, chest.y, chest.z + 1)
    }
  }

  const groups = warehouse.buildUnlocatedSearchGroups()
  assert.equal(groups.length, 5)
  assert.ok(groups.every(group => Math.abs(group.slots[0].x - (-23054)) <= 2), '无记录搜索也应命中身边近处木桶')
  assert.ok(resolveCalls < 1500 && resolveCalls < chests.length / 2, `expected bounded resolution checks, got ${resolveCalls}`)
})
