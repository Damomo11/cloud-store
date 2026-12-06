'use strict'

const Vec3 = require('vec3')

function attachStonecutter (bot, config, warehouse) {
  let entries = []
  let tags = new Map()
  let cached
  let scannedAt = 0
  let nearby = []
  const onRecipes = packet => { entries = packet.stoneCutterRecipes || []; cached = null }
  const onTags = packet => {
    const items = packet.tags?.find?.(row => row.tagType === 'minecraft:item')
    if (items) { tags = new Map(items.tags.map(tag => [tag.tagName, tag.entries])); cached = null }
  }
  bot._client?.on?.('declare_recipes', onRecipes)
  bot._client?.on?.('tags', onTags)

  function recipes () {
    if (cached?.registry === bot.registry) return cached
    const registry = bot.registry
    const results = new Map()
    const choices = new Map()
    for (const entry of entries) {
      const ids = entry.input?.ids || tags.get(entry.input?.name)
      // Missing tag membership makes every subsequent menu index ambiguous.
      if (!Array.isArray(ids)) { results.clear(); choices.clear(); break }
      const display = entry.slotDisplay
      const stack = display?.data
      const result = display?.type === 'item' ? registry.items[stack] :
        display?.type === 'item_stack' && !(stack.components?.length || stack.removeComponents?.length || stack.removedComponents?.length) ? registry.items[stack.itemId] : null
      const count = display?.type === 'item' ? 1 : stack?.itemCount
      for (const id of new Set(ids)) {
        const input = registry.items[id]?.name
        if (!input) continue
        if (!choices.has(input)) choices.set(input, [])
        const menu = choices.get(input)
        const index = menu.length
        menu.push(result?.name && Number.isSafeInteger(count) && count > 0 ? { name: result.name, count } : null)
        if (!menu[index] || index > 127 || result.name === input) continue
        const recipe = { id: 'stonecutting/' + input + '/' + result.name, type: 'stonecutting',
          result: { name: result.name, count }, requiresTable: false, inputs: [{ names: [input], count: 1 }] }
        if (!results.has(result.name)) results.set(result.name, [])
        results.get(result.name).push(recipe)
      }
    }
    return (cached = { registry, results, choices })
  }

  function positions (refresh = false) {
    if (!refresh && Date.now() - scannedAt < 5000) return nearby
    const feet = bot.entity?.position
    const table = config?.craft?.table
    const home = warehouse?.homePosition || (table && [table.x, table.y, table.z].every(Number.isFinite) ? table : feet)
    if (!feet || !home || !bot.findBlocks || !bot.registry?.blocksByName?.stonecutter) return []
    const point = new Vec3(home.x, home.y, home.z)
    const found = bot.findBlocks({ point, matching: bot.registry.blocksByName.stonecutter.id,
      maxDistance: config?.craft?.tableSearchRadius || 64, count: 32 })
    const configured = Array.isArray(config?.craft?.stonecutters) ? config.craft.stonecutters : []
    const unique = new Map()
    for (const p of [...configured, ...found]) {
      if (!p || ![p.x, p.y, p.z].every(Number.isInteger)) continue
      const pos = new Vec3(p.x, p.y, p.z)
      if (bot.blockAt(pos)?.name === 'stonecutter') unique.set(pos.toString(), pos)
    }
    scannedAt = Date.now()
    nearby = [...unique.values()].sort((a, b) => a.distanceTo(feet) - b.distanceTo(feet))
    return nearby
  }
  function graph (base) {
    const { results } = recipes()
    if (!results.size || !positions().length) return base
    const view = Object.create(base)
    view.getRecipesFor = name => [...(results.get(name) || []), ...base.getRecipesFor(name)]
    view.isProducible = name => results.has(name) || base.isProducible(name)
    return view
  }
  function index (input, result, count) {
    const id = recipes().choices.get(input)?.findIndex(row => row?.name === result && row.count === count) ?? -1
    if (id < 0 || id > 127) throw new Error('服务器当前切石配方与订单不一致。')
    return id
  }
  return { graph, index, positions, status: () => ({
    recipes: recipes().choices.size ? entries.length : 0, stations: positions().map(p => [p.x, p.y, p.z])
  }) }
}

// Shift-click can take one result or several, depending on the server. Accept
// only an exact material debit and matching credits into the 36 player slots.
function verifyCut (before, slots, carried, itemKey, outputKey, perCut, key) {
  if (carried || before.length !== 38 || slots.length !== 38 || !before[0]) return false
  if (slots[0] && key(slots[0]) !== itemKey) return false
  const spent = before[0].count - (slots[0]?.count || 0)
  if (spent < 1 || !before[1] || key(before[1]) !== outputKey || before[1].count !== perCut) return false
  if (slots[1] && (key(slots[1]) !== outputKey || slots[1].count !== perCut || !slots[0])) return false
  let gained = 0
  for (let i = 2; i < slots.length; i++) {
    const a = before[i], b = slots[i]
    if (a && (!b || key(a) !== key(b) || b.count < a.count)) return false
    const delta = (b?.count || 0) - (a?.count || 0)
    if (delta && key(b) !== outputKey) return false
    gained += delta
  }
  return gained === spent * perCut
}

module.exports = { attachStonecutter, verifyCut }
