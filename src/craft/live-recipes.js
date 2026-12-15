'use strict'

// minecraft-data keeps only one member of each vanilla log tag. Expand the
// same single-slot recipe for planning (numeric IDs) and execution (items).
// Separate recipes let one order use partial stacks without swapping species.
function withPlankVariants (registry, recipes) {
  const base = recipes[0]
  const result = registry.items[base?.result?.id]?.name
  if (!result?.endsWith('_planks') || base.inShape || base.outShape || base.ingredients?.length !== 1) return recipes
  const wood = result.slice(0, -'_planks'.length)
  const input = base.ingredients[0]
  const inputId = input?.id ?? input
  const name = registry.items[inputId]?.name
  const log = name === wood + '_log'
  const stem = name === wood + '_stem'
  const bamboo = name === 'bamboo_block' && wood === 'bamboo'
  if ((!log && !stem && !bamboo) || base.result.count !== (bamboo ? 2 : 4)) return recipes
  const variants = ['stripped_' + name]
  if (!bamboo) {
    const bark = wood + (log ? '_wood' : '_hyphae')
    variants.push(bark, 'stripped_' + bark)
  }
  const expanded = [...recipes]
  for (const variant of variants) {
    const id = registry.itemsByName[variant]?.id
    if (id == null || registry.items[id]?.name !== variant || recipes.some(r =>
      r.ingredients?.length === 1 && (r.ingredients[0]?.id ?? r.ingredients[0]) === id)) continue
    const recipe = { ...base, ingredients: [typeof input === 'number' ? id : { ...input, id }] }
    if (base.delta) recipe.delta = base.delta.map(d => d.count < 0 && d.id === inputId ? { ...d, id } : d)
    expanded.push(recipe)
  }
  return expanded
}

function findCraftRecipes (bot, registry, itemType, table) {
  if (registry.version.minecraftVersion !== '26.3') return withPlankVariants(registry, bot.recipesAll(itemType, null, table) || [])

  // Via builds the 26.3 item table but keeps the 26.1 recipe table. Resolve
  // its entries by name and translate the raw 26.1 IDs without changing
  // prismarine-recipe's shared registry for other bots.
  const source = require('minecraft-data')('26.1')
  const sourceItem = source.itemsByName[registry.items[itemType]?.name]
  if (!sourceItem) return []
  const ingredient = (id, count) => {
    const live = registry.itemsByName[source.items[id]?.name]
    return live && { id: live.id, metadata: null, count }
  }
  const recipes = []
  for (const entry of source.recipes[sourceItem.id] || []) {
    if (entry.result.id !== sourceItem.id || entry.outShape) continue
    const result = { id: itemType, metadata: entry.result.metadata ?? null, count: entry.result.count }
    const inShape = entry.inShape?.map(row => row.map(id => id === null
      ? { id: -1, metadata: null, count: 1 }
      : ingredient(id, 1))) || null
    const ingredients = entry.ingredients?.map(id => ingredient(id, -1)) || null
    const cells = inShape?.flat() || []
    if (cells.includes(undefined) || ingredients?.includes(undefined)) continue
    const requiresTable = Boolean(inShape?.length > 2 || inShape?.some(row => row.length > 2) || ingredients?.length > 4)
    if (requiresTable && !table) continue
    const delta = [...cells.filter(cell => cell.id >= 0).map(cell => ({ ...cell, count: -1 })), ...(ingredients || []), result]
    recipes.push({ result, inShape, ingredients, requiresTable, delta })
  }
  return withPlankVariants(registry, recipes)
}

module.exports = { findCraftRecipes, withPlankVariants }
