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
  function buttons (input, result, count) {
    const primary = index(input, result, count)
    const menu = recipes().choices.get(input)
    return [primary, ...menu.slice(0, 128).map((_, i) => i).filter(i => i !== primary)]
  }
  return { graph, index, buttons, positions, status: () => ({
    recipes: recipes().choices.size ? entries.length : 0, stations: positions().map(p => [p.x, p.y, p.z])
  }) }
}

// Only a server snapshot can authorize taking slot 1. Selecting a different
// button is reversible. A shift-click is never retried by this search.
async function selectPreview ({ bot, window, click, check, key, inputKey, outputKey, count, buttons, debug }) {
  const before = window.slots.map(item => item && [key(item), item.count])
  const unchanged = slots => slots.length === 38 && before.every((row, i) => i === 1 ||
    (row ? slots[i] && key(slots[i]) === row[0] && slots[i].count === row[1] : !slots[i]))
  const guard = () => {
    check()
    if (bot.currentWindow !== window || window.selectedItem || !before[0] || before[0][0] !== inputKey || !unchanged(window.slots)) {
      throw Object.assign(new Error('选择切石配方时窗口、原料或背包发生变化，已停止取出。'), { recoveryRequired: true })
    }
  }
  const seen = new Set()
  for (const button of buttons) {
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 60))
      guard()
      // Re-select once if the server did not register the button. This never takes an item.
      if (!attempt || !window.slots[1]) {
        bot._client.write('enchant_item', { windowId: window.id, enchantment: button })
      }
      await click.inspect(window, check)
      guard()
      const item = window.slots[1]
      if (item && key(item) === outputKey && item.count === count) return button
      const sameName = item && 'minecraft:' + item.name === outputKey.split('|')[0]
      const actual = item ? item.name + ' ×' + item.count + (sameName && key(item) !== outputKey ? '（物品数据不同）' : '') : '空'
      seen.add(actual)
      debug('executor.stonecutter_preview_mismatch', { button, attempt, actual, expected: outputKey.split('|')[0], count })
    }
  }
  throw Object.assign(new Error('切石机未返回目标产物 ' + outputKey.split('|')[0] + ' ×' + count +
    '，实际预览为 ' + [...seen].slice(0, 4).join('、') + '。未取出结果。'), { recoveryRequired: true })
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

module.exports = { attachStonecutter, selectPreview, verifyCut }
