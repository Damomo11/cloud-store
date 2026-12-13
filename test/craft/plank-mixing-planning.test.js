'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { RecipeGraph } = require('../../src/craft/preparation/RecipeGraph')
const { CraftPlanner } = require('../../src/craft/preparation/CraftPlanner')
const { planToCraftCommand } = require('../../src/craft/index')
const { DEFAULT_CONFIG } = require('../../src/config')

const config = { server: { version: '1.21.11' } }
const plan = (item, quantity, available, options = {}) =>
  planToCraftCommand({ item, quantity, available, config, forceCraft: true, allowMixedPlanks: true, ...options })
// [[material, amount over all triggers], …] of every step
const materials = result => result.plan.craftSteps.map(step =>
  step.inputs.map(input => [input.names[0], input.count * step.times]).sort())
// [[triggers, [[material, amount over all triggers], …]], …] of every step
const batches = result => result.plan.craftSteps.map(step => [step.times, step.inputs.map(input => [input.names[0], input.count * step.times]).sort()])
const uses = result => Object.fromEntries(result.plan.inventoryUses.map(use => [use.name, use.quantity]))

test('Trier bookshelf order keeps intermediate slab crafts ahead of the consumers that need them', () => {
  const available = {
    birch_planks: 3684, birch_slab: 1842, crimson_planks: 42, crimson_slab: 21,
    jungle_planks: 36, jungle_slab: 18, spruce_planks: 180, spruce_slab: 90,
    warped_planks: 4467, warped_slab: 261
  }
  const result = plan('chiseled_bookshelf', 1270, available, { config: { server: { version: '26.3' } } })
  assert.equal(result.ok, true)
  const stock = uses(result)
  for (const step of result.command.craftSteps) {
    for (const input of step.inputs) {
      const name = input.names[0]
      assert.ok(stock[name] >= input.count * step.times, `${step.recipeId} used ${name} before it was crafted`)
      stock[name] -= input.count * step.times
    }
    for (const out of step.outputs || [step.result]) stock[out.name] = (stock[out.name] || 0) + out.count * step.times
  }
  assert.equal(stock.chiseled_bookshelf, 1270)
  const { CraftController } = require('../../src/craft/controller')
  const ItemCatalog = require('../../src/itemCatalog')
  const catalog = new ItemCatalog(DEFAULT_CONFIG.server.version, {}, DEFAULT_CONFIG.language)
  const rows = Object.entries(available).map(([name, amount]) => ({ ...catalog.fromItemIdAmount('minecraft:' + name, amount), amount }))
  const controller = Object.assign(Object.create(CraftController.prototype), {
    catalog, db: { getOwnerBalances: () => rows }, ledger: { getCraftAvailableRows: () => rows }
  })
  controller.checkQuota({ uuid: 'alice' }, result.plan)
  const bookshelf = result.plan.craftSteps.find(step => step.inputs.some(input => input.names[0] === 'warped_slab'))
  const missingSlabs = rows.filter(row => row.itemId !== 'minecraft:warped_slab')
  assert.throws(() => controller.maxTriggersPerBatch(bookshelf, missingSlabs, 1), /原料不足.*诡异木台阶 ×3.*当前可用 0/)
})

test('a chest is planned from 4 oak and 4 spruce planks', () => {
  const result = plan('chest', 1, { oak_planks: 4, spruce_planks: 4 })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.plan.craftSteps.length, 1)
  assert.match(result.plan.craftSteps[0].recipeId, /^chest__/)
  assert.deepEqual(batches(result), [[1, [['oak_planks', 4], ['spruce_planks', 4]]]])
  assert.deepEqual(uses(result), { oak_planks: 4, spruce_planks: 4 })
  assert.deepEqual(result.plan.collectGaps, [])
  assert.equal(result.plan.craftSteps[0].requiresTable, true)
})

test('shared planning and ordinary withdrawal shortage previews keep plank mixing opt-in', () => {
  const { planShortages } = require('../../src/shortagePlanner')
  const available = { oak_planks: 4, spruce_planks: 4 }
  const request = { item: 'chest', quantity: 1, available, config, forceCraft: true }
  const ordinary = planToCraftCommand(request)
  const explicit = planToCraftCommand({ ...request, allowMixedPlanks: true })
  const preview = planShortages({ requests: [{ itemId: 'minecraft:chest', amount: 1 }], availableCraftStock: available, config })

  assert.equal(ordinary.ok, false, 'shared callers retain the original single-material planning')
  assert.equal(explicit.ok, true)
  assert.equal(preview.craft[0].status, 'unavailable', 'ordinary withdrawal previews do not enable mixed crafting')
  assert.deepEqual(available, { oak_planks: 4, spruce_planks: 4 })
})

test('sticks are planned from 1 oak and 1 spruce plank', () => {
  const result = plan('stick', 4, { oak_planks: 1, spruce_planks: 1 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [[1, [['oak_planks', 1], ['spruce_planks', 1]]]])
  assert.deepEqual(uses(result), { oak_planks: 1, spruce_planks: 1 })
})

test('a crafting table is planned from 2 oak and 2 spruce planks', () => {
  const result = plan('crafting_table', 1, { oak_planks: 2, spruce_planks: 2 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.plan.craftSteps.map(step => [step.result.name, step.requiresTable, materials(result)[0]]),
    [['crafting_table', false, [['oak_planks', 2], ['spruce_planks', 2]]]])
})

test('only the plank cells of a recipe are mixed; its other inputs stay as they are', () => {
  const result = plan('piston', 1, { oak_planks: 2, spruce_planks: 1, cobblestone: 4, iron_ingot: 1, redstone: 1 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.plan.craftSteps.map(step => [step.result.name, materials(result)[0]]), [['piston', [
    ['cobblestone', 4], ['iron_ingot', 1], ['oak_planks', 2], ['redstone', 1], ['spruce_planks', 1]
  ]]])
  assert.equal(result.plan.craftSteps[0].requiresTable, true)
})

test('an intermediate product is planned from mixed planks and consumed by the later step', () => {
  const result = plan('torch', 1, { oak_planks: 1, spruce_planks: 1, coal: 1 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.plan.craftSteps.map((step, index) => [step.result.name, materials(result)[index]]), [
    ['stick', [['oak_planks', 1], ['spruce_planks', 1]]],
    ['torch', [['coal', 1], ['stick', 1]]]
  ])
  assert.deepEqual(uses(result), { coal: 1, oak_planks: 1, spruce_planks: 1 })
})

test('the triggers of an intermediate product mix only when one material cannot fill them', () => {
  // 7 sticks are 2 triggers of 2 planks: oak 3 fills the first alone, oak 1 + spruce 1 the second.
  const result = plan('ladder', 1, { oak_planks: 3, spruce_planks: 1 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.plan.craftSteps.map((step, index) => [step.result.name, batches(result)[index]]), [
    ['stick', [1, [['oak_planks', 2]]]],
    ['stick', [1, [['oak_planks', 1], ['spruce_planks', 1]]]],
    ['ladder', [1, [['stick', 7]]]]
  ])
  assert.deepEqual(uses(result), { oak_planks: 3, spruce_planks: 1 })
})

test('three plank materials share the cells of one trigger', () => {
  const result = plan('chest', 1, { birch_planks: 2, oak_planks: 4, spruce_planks: 2 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [[1, [['birch_planks', 2], ['oak_planks', 4], ['spruce_planks', 2]]]])
})

test('a batch whose split is not whole per trigger is planned as separate single-trigger steps', () => {
  // 2 chests need 16 planks, but oak 3 + spruce 13 has no whole split for both triggers.
  const result = plan('chest', 2, { oak_planks: 3, spruce_planks: 13 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [
    [1, [['spruce_planks', 8]]],
    [1, [['oak_planks', 3], ['spruce_planks', 5]]]
  ])
  assert.deepEqual(uses(result), { oak_planks: 3, spruce_planks: 13 })
})

test('the sharing across alternative recipes stays; only a trigger that no material can fill is mixed', () => {
  // 8 chests need 64 planks. The existing sharing plans 3 triggers from spruce and 4
  // from oak; only the last trigger needs oak 4 + spruce 4.
  const result = plan('chest', 8, { oak_planks: 36, spruce_planks: 28 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [
    [3, [['spruce_planks', 24]]],
    [4, [['oak_planks', 32]]],
    [1, [['oak_planks', 4], ['spruce_planks', 4]]]
  ])
  assert.deepEqual(uses(result), { oak_planks: 36, spruce_planks: 28 })
})

test('a split that is whole for every material covers several triggers in one step', () => {
  // No plank type fills a chest alone (6, 6 and 4 are all below 8), but 2 + 3 + 3
  // per trigger covers both triggers.
  const result = plan('chest', 2, { oak_planks: 6, spruce_planks: 6, birch_planks: 4 })
  assert.equal(result.ok, true, result.reason)
  assert.equal(result.plan.craftSteps.length, 1)
  assert.deepEqual(batches(result), [[2, [['birch_planks', 4], ['oak_planks', 6], ['spruce_planks', 6]]]])
  assert.deepEqual(uses(result), { birch_planks: 4, oak_planks: 6, spruce_planks: 6 })
})

test('steps of one recipe that declare different materials stay separate', () => {
  // The first trigger is planned from cherry alone, the second from oak and spruce.
  const result = plan('chest', 2, { cherry_planks: 8, oak_planks: 4, spruce_planks: 4 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [
    [1, [['cherry_planks', 8]]],
    [1, [['oak_planks', 4], ['spruce_planks', 4]]]
  ])
  assert.deepEqual(uses(result), { cherry_planks: 8, oak_planks: 4, spruce_planks: 4 })
})

test('triggers that mixed planks cannot fill are left to the normal planning', () => {
  // 4 chests need 32 planks. Oak 20 + spruce 10 fill 3 triggers with 6 + 2; the last
  // trigger is planned from the 4 spruce left plus 4 more crafted from the log in stock.
  const result = plan('chest', 4, { oak_planks: 20, spruce_planks: 10, spruce_log: 1 })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(result.plan.craftSteps.map((step, index) => [step.result.name, batches(result)[index]]), [
    ['chest', [3, [['oak_planks', 18], ['spruce_planks', 6]]]],
    ['spruce_planks', [1, [['spruce_log', 1]]]],
    ['chest', [1, [['spruce_planks', 8]]]]
  ])
  assert.deepEqual(uses(result), { oak_planks: 18, spruce_log: 1, spruce_planks: 10 })
})

test('a request already satisfied by one plank material is planned exactly as before', () => {
  const single = plan('chest', 1, { oak_planks: 8, spruce_planks: 8 })
  assert.equal(single.ok, true, single.reason)
  assert.deepEqual(batches(single), [[1, [['spruce_planks', 8]]]])
  assert.deepEqual(uses(single), { spruce_planks: 8 })

  // Existing sharing across alternative recipes is unchanged: 4 triggers per material.
  const shared = plan('chest', 8, { oak_planks: 32, spruce_planks: 32 })
  assert.equal(shared.ok, true, shared.reason)
  assert.deepEqual(batches(shared), [
    [4, [['spruce_planks', 32]]],
    [4, [['oak_planks', 32]]]
  ])
  assert.deepEqual(uses(shared), { oak_planks: 32, spruce_planks: 32 })
})

test('mixed planks that are still short keep reporting the gap', () => {
  const result = plan('chest', 1, { oak_planks: 4, spruce_planks: 3 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'needs_collection')
  assert.deepEqual(result.plan.collectGaps.map(gap => [gap.name, gap.qty]), [['oak_log', 1]])
})

test('mixed planks are not combined with crafting the rest of a trigger', () => {
  // Mixing only spends planks that are already in stock; oak 4 + spruce 3 + 1 spruce log
  // would be enough for a chest, but the remaining trigger is still planned from one material.
  const result = plan('chest', 1, { oak_planks: 4, spruce_planks: 3, spruce_log: 1 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'needs_collection')
})

test('ingredient families other than planks are not mixed', () => {
  const result = plan('tnt', 1, { gunpowder: 5, sand: 2, red_sand: 2 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'needs_collection')
})

test('the 26.3 connection plans mixed planks from the 26.1 recipe table', () => {
  const result = plan('chest', 1, { oak_planks: 4, spruce_planks: 4 }, { bot: { registry: { version: { minecraftVersion: '26.3' } } } })
  assert.equal(result.ok, true, result.reason)
  assert.deepEqual(batches(result), [[1, [['oak_planks', 4], ['spruce_planks', 4]]]])
})

test('a recipe snapshot that keeps the plank tag in its cells is mixed the same way', () => {
  const graph = new RecipeGraph({ recipesPath: require.resolve('../../data/recipes.json') })
  const keepsTheTag = graph.getRecipesFor('chest').some(recipe => recipe.inputs.some(input => input.names.includes('oak_planks') && input.names.includes('spruce_planks')))
  assert.ok(keepsTheTag, 'the snapshot is expected to keep the plank tag candidates in the chest recipe')
  const result = new CraftPlanner(graph).plan('chest', 1, { available: { oak_planks: 4, spruce_planks: 2, birch_planks: 2 } })
  assert.equal(result.ok, true)
  assert.deepEqual(result.craftSteps.map(step => step.inputs.map(input => [input.names[0], input.count * step.times]).sort()),
    [[['birch_planks', 2], ['oak_planks', 4], ['spruce_planks', 2]]])
  assert.deepEqual(result.inventoryUses, [
    { name: 'birch_planks', quantity: 2 }, { name: 'oak_planks', quantity: 4 }, { name: 'spruce_planks', quantity: 2 }
  ])
})

test('mixing can be switched off through its planning budget', () => {
  const graph = new RecipeGraph({ version: '1.21.11' })
  const available = { oak_planks: 4, spruce_planks: 4 }
  // Without a budget no mix is tried and the plan still asks for a log.
  const plain = new CraftPlanner(graph, { mixedBudget: 0 }).plan('chest', 1, { available })
  assert.deepEqual(plain.collectGaps.map(gap => [gap.name, gap.qty]), [['spruce_log', 1]])
  // A small budget is enough for a mix that only consumes stock.
  const mixed = new CraftPlanner(graph, { mixedBudget: 20 }).plan('chest', 1, { available })
  assert.deepEqual(mixed.collectGaps, [])
  assert.deepEqual(mixed.craftSteps.map(step => step.inputs.map(input => [input.names[0], input.count])),
    [[['spruce_planks', 4], ['oak_planks', 4]]])
})

test('the planning that mixing adds to a large short order stays within its budget', () => {
  // 100 campfires need 300 sticks. Mixing is tried at every stick node that is
  // left short, so its planning calls are capped per plan.
  let used = 0
  const planItem = CraftPlanner.prototype.planItem
  CraftPlanner.prototype.planItem = function (item, qty, state, resolver, depth) {
    used = Math.max(used, state.mixedWork.used)
    return planItem.call(this, item, qty, state, resolver, depth)
  }
  try {
    const result = plan('campfire', 100, { oak_planks: 8, spruce_planks: 3, birch_planks: 7, oak_log: 7, spruce_log: 3, stick: 8, coal: 32 })
    assert.equal(result.ok, false)
  } finally {
    CraftPlanner.prototype.planItem = planItem
  }
  assert.ok(used > 0, 'mixing is expected to be tried')
  assert.ok(used <= 20000, `mixing used ${used} planning calls`)
})
