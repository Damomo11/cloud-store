const test = require('node:test')
const assert = require('node:assert/strict')
const { planShortages } = require('../src/shortagePlanner')

test('craft stock is loaded lazily once only when direct allocations leave a shortage', () => {
  let reads = 0
  const options = {
    requests: [{ itemId: 'minecraft:stick', amount: 4 }],
    loadAvailableCraftStockByOwner: () => { reads++; return new Map([['alice', { oak_planks: 2 }]]) },
    craftPlanner: () => ({ ok: true, plan: { inventoryUses: [], craftSteps: [] } })
  }
  const complete = planShortages({ ...options, allocations: [{ itemId: 'minecraft:stick', amount: 4 }] })
  assert.deepEqual(complete.shortages, [])
  assert.equal(reads, 0)
  const partial = planShortages({ ...options, allocations: [{ itemId: 'minecraft:stick', amount: 2 }] })
  assert.equal(reads, 1)
  assert.equal(partial.shortages[0].missing, 2)
  assert.equal(partial.craft[0].ownerUuid, 'alice')
})

test('aggregates direct allocations and reports a craftable shortage without mutating stock', () => {
  const availableCraftStock = { oak_planks: 4 }
  const result = planShortages({
    requests: [
      { itemId: 'minecraft:stick', displayName: '木棍', amount: 8 },
      { itemId: 'minecraft:torch', displayName: '火把', amount: 2 }
    ],
    allocations: [
      { requestIndex: 0, itemId: 'minecraft:stick', amount: 4 },
      { requestIndex: 1, itemId: 'minecraft:torch', amount: 2 }
    ],
    availableCraftStock,
    craftPlanner: ({ item, quantity, available }) => {
      assert.equal(item, 'stick')
      assert.equal(quantity, 4)
      assert.equal(available.oak_planks, 4)
      return {
        ok: true,
        plan: { inventoryUses: [{ name: 'oak_planks', quantity: 2 }], craftSteps: [], estimatedSlots: 1 }
      }
    }
  })

  assert.deepEqual(result.shortages, [{
    itemId: 'minecraft:stick',
    displayName: '木棍',
    requested: 8,
    allocated: 4,
    missing: 4,
    reason: 'short'
  }])
  assert.deepEqual(result.craft, [{
    itemId: 'minecraft:stick',
    displayName: '木棍',
    amount: 4,
    status: 'planned',
    plan: { inventoryUses: [{ name: 'oak_planks', quantity: 2 }], craftSteps: [], estimatedSlots: 1 }
  }])
  assert.deepEqual(availableCraftStock, { oak_planks: 4 })
})

test('sequential craft candidates cannot reuse shared raw stock', () => {
  const availableCraftStock = { wheat: 1 }
  const calls = []
  const result = planShortages({
    requests: [
      { itemId: 'minecraft:bread', displayName: '面包', amount: 1 },
      { itemId: 'minecraft:cake', displayName: '蛋糕', amount: 1 }
    ],
    allocations: [],
    availableCraftStock,
    craftPlanner: ({ item, quantity, available }) => {
      calls.push({ item, quantity, available: { ...available } })
      if (available.wheat < 1) return { ok: false, reason: 'needs_collection' }
      return { ok: true, plan: { inventoryUses: [{ name: 'wheat', quantity: 1 }], craftSteps: [] } }
    }
  })

  assert.equal(calls.length, 2)
  assert.deepEqual(calls[0].available, { wheat: 1 })
  assert.deepEqual(calls[1].available, { wheat: 0 }, '未记录产出的规划不能给下一个请求增加库存')
  assert.equal(result.craft[0].status, 'planned')
  assert.equal(result.craft[1].status, 'unavailable')
  assert.equal(result.craft[1].reason, 'needs_collection')
  assert.deepEqual(availableCraftStock, { wheat: 1 })
})

test('craft batch surplus is available to later shortage candidates', () => {
  const calls = []
  const result = planShortages({
    requests: [
      { itemId: 'minecraft:stick', amount: 1 },
      { itemId: 'minecraft:torch', amount: 1 }
    ],
    allocations: [],
    availableCraftStock: { oak_planks: 1 },
    craftPlanner: ({ item, available }) => {
      calls.push({ item, available: { ...available } })
      if (item === 'stick') {
        return {
          ok: true,
          plan: {
            inventoryUses: [{ name: 'oak_planks', quantity: 1 }],
            craftSteps: [{
              result: { name: 'stick', count: 4 },
              outputs: [{ name: 'stick', count: 4 }],
              times: 1
            }]
          }
        }
      }
      assert.equal(item, 'torch')
      assert.equal(available.stick, 3)
      return {
        ok: true,
        plan: { inventoryUses: [{ name: 'stick', quantity: 1 }], craftSteps: [] }
      }
    }
  })

  assert.equal(calls.length, 2)
  assert.equal(result.craft[0].status, 'planned')
  assert.equal(result.craft[1].status, 'planned')
})

test('unsupported shortage is returned as data instead of throwing', () => {
  const result = planShortages({
    requests: [{ itemId: 'minecraft:diamond_block', amount: 2 }],
    allocations: [],
    availableCraftStock: {},
    craftPlanner: () => ({ ok: false, reason: 'plan_unreachable' })
  })

  assert.deepEqual(result.craft, [{
    itemId: 'minecraft:diamond_block',
    displayName: 'minecraft:diamond_block',
    amount: 2,
    status: 'unsupported',
    reason: 'plan_unreachable'
  }])
})

test('owner-scoped craft candidates never combine stock from separate warehouses', () => {
  const seen = []
  const result = planShortages({
    requests: [{ itemId: 'minecraft:stick', amount: 2 }],
    allocations: [],
    availableCraftStock: {},
    availableCraftStockByOwner: {
      alice: { oak_planks: 1 },
      team: { oak_planks: 1 }
    },
    craftPlanner: ({ available }) => {
      seen.push({ ...available })
      return available.oak_planks >= 2
        ? { ok: true, plan: { inventoryUses: [{ name: 'oak_planks', quantity: 2 }], craftSteps: [] } }
        : { ok: false, reason: 'needs_collection' }
    }
  })

  assert.deepEqual(seen, [{ oak_planks: 1 }, { oak_planks: 1 }])
  assert.equal(result.craft[0].status, 'unavailable')
})

test('mixed item variants do not produce a generic craft candidate', () => {
  const result = planShortages({
    requests: [
      { itemId: 'minecraft:stick', itemKey: 'minecraft:stick|plain', amount: 1 },
      { itemId: 'minecraft:stick', itemKey: 'minecraft:stick|named', amount: 1 }
    ],
    allocations: [],
    availableCraftStock: { oak_planks: 1 },
    catalog: { fromItemIdAmount: () => ({ itemKey: 'minecraft:stick|plain' }) },
    craftPlanner: () => ({ ok: true, plan: { inventoryUses: [{ name: 'oak_planks', quantity: 1 }], craftSteps: [] } })
  })

  assert.equal(result.craft[0].status, 'unsupported')
  assert.equal(result.craft[0].reason, 'item_variant_not_craftable')
})

test('four planks fund sticks and a pressure plate in either order, three fund only one request', () => {
  const requests = [{ itemId: 'minecraft:stick', amount: 4 }, { itemId: 'minecraft:oak_pressure_plate', amount: 1 }]
  for (const order of [requests, [...requests].reverse()]) {
    const preview = count => planShortages({ requests: order, availableCraftStockByOwner: { alice: { oak_planks: count } } }).craft
    assert.deepEqual(preview(4).map(row => row.status), ['planned', 'planned'])
    assert.equal(preview(3).filter(row => row.status === 'planned').length, 1)
  }
})
test('shortage previews use the connected recipe version and the plain physical item identity', () => {
  const ItemCatalog = require('../src/itemCatalog')
  const catalog = new ItemCatalog('1.21.11')
  const Item = require('prismarine-item')(catalog.mcData)
  for (const name of ['note_block', 'shulker_box']) {
    const physical = catalog.fromPrismarineItem(new Item(catalog.mcData.itemsByName[name].id, 1))
    assert.equal(catalog.fromItemIdAmount(physical.itemId, 1).itemKey, physical.itemKey)
  }
  const args = { requests: [{ itemId: 'minecraft:name_tag', amount: 1 }], availableCraftStock: { paper: 1, gold_nugget: 1 },
    config: { server: { version: '1.21.11' } }, bot: { registry: { version: { minecraftVersion: '26.3' } } } }
  assert.equal(planShortages(args).craft[0].status, 'planned')
})
