'use strict'

const { randomUUID } = require('node:crypto')
const { CraftPlanner } = require('./preparation/CraftPlanner')
const { RecipeGraph, getRecipeGraph } = require('./preparation/RecipeGraph')
const DEFAULT_CRAFT_TIMEOUT_MS = 20 * 60 * 1000
const MAX_CRAFT_QUANTITY = 1000000

function getSharedGraph (version = '1.21.11') { return getRecipeGraph(version) }
function normalizeBlockPos (pos) {
  if (!pos || !['x', 'y', 'z'].every(key => Number.isFinite(pos[key]))) return null
  return { x: Math.floor(pos.x), y: Math.floor(pos.y), z: Math.floor(pos.z) }
}
function workstationFromConfig (config) {
  const blockPos = normalizeBlockPos(config?.craft?.table)
  return blockPos ? { blockPos, containerType: 'crafting_table' } : null
}
// Preview allocations protect building stock, but a later craft can select a
// different compatible plank variant. These hints affect client ordering only.
function possiblePlankInputs (graph, steps) {
  const planks = input => input.names.length > 0 && input.names.every(name => name.endsWith('_planks'))
  const signature = recipe => JSON.stringify([
    recipe.type, recipe.requiresTable, recipe.result, recipe.outputs,
    recipe.inputs.map(input => [input.count, planks(input) ? ['#planks'] : [...input.names].sort()])
      .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))
  ])
  const alternatives = new Set()
  for (const step of steps) {
    const recipes = graph.getRecipesFor(step.result.name)
    const selected = recipes.find(recipe => recipe.id === step.recipeId)
    if (!selected?.inputs.some(planks)) continue
    const key = signature(selected)
    for (const recipe of recipes) {
      if (signature(recipe) !== key) continue
      for (const input of recipe.inputs) if (planks(input)) for (const name of input.names) alternatives.add(name)
    }
  }
  return [...alternatives].sort()
}
// Olela supplies planning. Warehouse and CraftLedger own all physical storage
// and accounting; internal movements do not create deposit/withdraw balances.
function planToCraftCommand ({ item, quantity, available, config, forceCraft = false, allowMixedPlanks = false, bot }) {
  if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > MAX_CRAFT_QUANTITY) {
    return { ok: false, reason: 'invalid_quantity' }
  }
  // The 26.3 connection uses recipes from the 26.1 snapshot.
  const version = bot?.registry?.version?.minecraftVersion || config?.server?.version
  const recipeVersion = version === '26.3' ? '26.1' : version
  const base = getSharedGraph(recipeVersion)
  const graph = bot?._stonecutter?.graph(base) || base
  const cleanName = String(item).replace(/^minecraft:/, '')
  // forceCraft keeps planning when the target is already stocked: the planner
  // would otherwise satisfy the request from available stock and return zero
  // craft steps. Hide finished stock except the minimum reusable seed of a
  // productive self-input recipe, such as template duplication. Request that
  // seed in addition to the full new quantity so stock cannot offset the order.
  let planAvailable = available || {}
  let planQuantity = quantity
  if (forceCraft && graph.getRecipesFor(cleanName).length) {
    planAvailable = { ...planAvailable }
    const seeds = graph.getRecipesFor(cleanName).map(recipe => {
      const seed = recipe.inputs.filter(input => input.names.length === 1 && input.names[0] === cleanName)
        .reduce((count, input) => count + input.count, 0)
      return seed > 0 && recipe.result.count > seed && planAvailable[cleanName] >= seed ? seed : 0
    }).filter(Boolean)
    delete planAvailable[cleanName]
    if (seeds.length) {
      const seed = Math.min(...seeds)
      planAvailable[cleanName] = seed
      planQuantity += seed
    }
  }
  // 普通取货的缺料提示也复用此入口；木板混用只由合成命令显式启用。
  const planner = new CraftPlanner(graph, allowMixedPlanks ? {} : { mixedBudget: 0 })
  const plan = planner.plan(cleanName, planQuantity, { available: planAvailable })
  if (!plan.ok) return { ok: false, reason: 'plan_unreachable', plan }
  if (plan.collectGaps?.length) return { ok: false, reason: 'needs_collection', plan }
  if (!plan.craftSteps?.length) return { ok: false, reason: 'already_in_warehouse', plan }
  const alternatives = possiblePlankInputs(graph, plan.craftSteps)
  if (alternatives.length > 1) plan.possiblePlankInputs = alternatives
  const budgetMs = config?.craft?.timeoutMs ?? DEFAULT_CRAFT_TIMEOUT_MS
  if (!Number.isSafeInteger(budgetMs) || budgetMs <= 0) return { ok: false, reason: 'invalid_timeout', plan }
  return {
    ok: true, plan,
    command: {
      type: 'craft_plan', requestId: `craft:${randomUUID()}`,
      target: { name: cleanName, quantity },
      craftSteps: plan.craftSteps, inventoryUses: plan.inventoryUses, budgetMs
    }
  }
}
function attachCraftingExecutor (bot, { config, catalog, warehouse, debugCraft }) {
  const { createInventoryExecutor } = require('./inventory-executor')
  bot._stonecutter = require('./stonecutter').attachStonecutter(bot, config, warehouse)
  bot._craftingExecutor = createInventoryExecutor(bot, catalog, config, warehouse, debugCraft)
  return bot._craftingExecutor
}
module.exports = {
  attachCraftingExecutor, getSharedGraph, normalizeBlockPos, planToCraftCommand,
  workstationFromConfig, RecipeGraph, CraftPlanner, DEFAULT_CRAFT_TIMEOUT_MS,
  MAX_CRAFT_QUANTITY
}
