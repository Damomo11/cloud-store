const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture (sources) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.timing.containerSettleMs = 0
  const db = {
    listChests: () => sources.map(row => ({ ...row, chestId: row.id })),
    listSlotsForItemKey: key => sources.filter(row => row.key === key)
      .map(row => ({ ...row, chestId: row.id, slot: 0, amount: row.count, blockName: 'barrel' })),
    getItemByKey: key => ({ itemKey: key, itemId: key, displayName: key }),
    getBalance: () => 100
  }
  const warehouse = new Warehouse({ entity: { position: { x: 0.5, y: 64, z: 0.5 } }, inventory: { items: () => [] } }, db, {}, config)
  warehouse.resolveContainerApproach = (chest, { fromPosition = warehouse.bot.entity.position } = {}) => {
    const position = { x: chest.x + 0.5, y: chest.y, z: chest.z + 0.5 }
    return { status: 'ready', position, distance: Math.hypot(position.x - fromPosition.x, position.y - fromPosition.y, position.z - fromPosition.z) }
  }
  return warehouse
}

const source = (id, key, x, count = 1, y = 64) => ({ id, key, x, y, z: 0, count })
const box = (key, count = 1) => ({ itemKey: `contents-${key}`, amount: 64 * count, ownerUuid: 'owner', withdrawMode: 'shulker_extract', sourceShulkerItemKey: key, sourceBoxCount: count })

test('one-box extraction chooses a nearby box instead of a distant barrel with more boxes', async () => {
  const warehouse = fixture([source('near', 'box', 1), source('far', 'box', 14, 27)])
  const visited = []
  warehouse.takeOneShulkerFromChest = async chest => { visited.push(chest.chestId); return null }
  await warehouse.withdrawFromShulkerBoxes({ ...box('box'), allowSourceFallback: false })
  assert.deepEqual(visited, ['near', 'far'])
})

test('multi-box extraction still prefers a barrel holding the requested number of boxes', async () => {
  const warehouse = fixture([source('near', 'box', 1), source('enough', 'box', 5, 2)])
  const visited = []
  warehouse.takeOneShulkerFromChest = async chest => { visited.push(chest.chestId); return null }
  await warehouse.withdrawFromShulkerBoxes({ ...box('box', 2), allowSourceFallback: false })
  assert.deepEqual(visited, ['enough', 'near'])
})

test('route and execution both compare box counts rather than contained item counts', () => {
  const warehouse = fixture([source('near', 'box', 1), source('far', 'box', 14, 27), source('middle', 'other', 3)])
  const allocations = [box('other'), box('box')]
  assert.equal(warehouse.orderAllocationsByRoute(allocations)[0], allocations[1])
  assert.deepEqual(allocations.map(row => row.sourceShulkerItemKey), ['other', 'box'])
})

test('route re-selects source barrels from each projected stop', () => {
  const warehouse = fixture([
    source('a', 'a', -2), source('b-left', 'b', -5), source('b-right', 'b', 4), source('c', 'c', -6)
  ])
  assert.deepEqual(warehouse.orderAllocationsByRoute([box('c'), box('b'), box('a')])
    .map(row => row.sourceShulkerItemKey), ['a', 'b', 'c'])
})

test('route uses the same sufficient-quantity policy as loose withdrawal', () => {
  const warehouse = fixture([source('small', 'loose', 1), source('full', 'loose', 20, 64), source('other', 'other', 3)])
  const allocations = [{ itemKey: 'loose', amount: 64 }, box('other')]
  assert.equal(warehouse.orderAllocationsByRoute(allocations)[0], allocations[1])
})

test('execution recalculates the next allocation after movement to a fallback barrel', async () => {
  const warehouse = fixture([source('a', 'a', 1), source('b', 'b', 2), source('c', 'c', 29)])
  const visited = []
  warehouse.withdrawFromShulkerBoxes = async allocation => {
    visited.push(allocation.sourceShulkerItemKey)
    if (visited.length === 1) warehouse.bot.entity.position.x = 30
    return { withdrawn: [], missing: [] }
  }
  await warehouse.withdrawAllocationsLocked([box('a'), box('b'), box('c')])
  assert.deepEqual(visited, ['a', 'c', 'b'])
})

test('source whitelist is respected during route planning', () => {
  const warehouse = fixture([source('excluded', 'a', 1), source('allowed-a', 'a', 20), source('allowed-b', 'b', 3)])
  const allocations = [box('a'), box('b')]
  assert.equal(warehouse.orderAllocationsByRoute(allocations, { firstOnly: true, sourceChestIds: new Set(['allowed-a', 'allowed-b']) })[0], allocations[1])
})

test('unlocated allocations keep their relative order after located items', () => {
  const warehouse = fixture([source('a', 'a', 1)])
  assert.deepEqual(warehouse.orderAllocationsByRoute([box('unknown-1'), box('a'), box('unknown-2')])
    .map(row => row.sourceShulkerItemKey), ['a', 'unknown-1', 'unknown-2'])
})

test('barrels at Y=0 retain their vertical distance', () => {
  const warehouse = fixture([])
  const groups = warehouse.groupSlotsForWithdrawal([
    { chestId: 'zero', x: 0, y: 0, z: 0, slot: 0, amount: 64 },
    { chestId: 'near', x: 2, y: 64, z: 0, slot: 0, amount: 64 }
  ])
  assert.equal(warehouse.orderChestGroupsForWithdrawal(groups, 64)[0].chestId, 'near')
})
