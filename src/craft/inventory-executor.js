'use strict'

const { isDeepStrictEqual } = require('node:util')
const { serialize, deserialize } = require('node:v8')
const Vec3 = require('vec3')
const { standardRecipeOutputs, withStandardRecipeOutputs } = require('./recipe-outputs')
const { readServerContainer } = require('./server-container-evidence')
const { shortKey } = require('../traceLog')
const { createConfirmedWindowClicker } = require('./confirmed-window')
const { planTransfer } = require('./transfer-plan')
const { findCraftRecipes } = require('./live-recipes')
const { canStackPhysically, physicalStackKey } = require('../utils')

// A fragmented source stack can be split with right-clicks, but each click is
// a separate server window action.  Keep small legacy batches compatible while
// refusing the unbounded click storm seen in the 36-piston wave (142 clicks).
const MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS = 96

// This boundary performs no warehouse accounting or material withdrawal. The
// controller supplies the batch's concrete inputs in an empty bag.
function createInventoryExecutor (bot, catalog, config, warehouse, debugCraft = () => {}) {
  let active = null
  let registry = bot.registry || catalog.mcData
  let Item = require('prismarine-item')(registry)
  // 字典热切换：bot login 后按协商版本换字典时，executor 闭包里的 catalog 与
  // 数字 registry/Item 必须一起换（26.3 部署前初始字典是 1.21.11，resolveName
  // 拿 1.21.11 的数字 id 喂 26.3 的 bot.recipesAll → 查成完全不相干的配方：
  // piston 的 id 在 26.3 是 orange_concrete_slab，ingredient_mismatch 循环失败）。
  const setCatalog = nextCatalog => {
    if (!nextCatalog) return
    const nextRegistry = bot.registry || nextCatalog.mcData
    if (nextCatalog === catalog && nextRegistry === registry) return
    catalog = nextCatalog
    if (nextRegistry !== registry) {
      registry = nextRegistry
      Item = require('prismarine-item')(registry)
    }
    // The clicker captures both the catalog and its Item decoder. Rebuild it so
    // authoritative packets are never decoded with the pre-login registry.
    confirmedClick = createConfirmedWindowClicker(bot, catalog, config, emitDebug, {
      resyncInvalidatedConfirmation: true
    })
  }
  let confirmedClick = createConfirmedWindowClicker(bot, catalog, config, emitDebug, {
    resyncInvalidatedConfirmation: true
  })
  const snapshot = () => catalog.aggregatePrismarineItems(bot.inventory.items())

  function error (message, recoveryRequired = false, cause, playerMessage = message) {
    const result = new Error(message, cause ? { cause } : undefined)
    result.recoveryRequired = recoveryRequired
    result.playerMessage = playerMessage
    return result
  }

  function itemSummary (item) {
    if (!item) return null
    const normalized = item.itemId ? item : catalog.fromPrismarineItem(item)
    return {
      itemId: normalized.itemId,
      amount: normalized.amount ?? item.count,
      fingerprint: shortKey(normalized.itemKey)
    }
  }

  function amountSummary (items) {
    return (items || []).map(item => [item.itemId, item.amount]).sort((a, b) => a[0].localeCompare(b[0]))
  }

  function emitDebug (event, details = {}) {
    try {
      debugCraft(event, {
        ...(active?.operationId ? { operationId: active.operationId } : {}),
        ...(active?.stepId ? { stepId: active.stepId } : {}),
        ...details
      })
    } catch { /* Diagnostics must never interrupt a live craft operation. */ }
  }

  const emptyClicks = () => ({ attempted: 0, completed: 0, failed: 0, left: 0, right: 0, shift: 0, elapsedMs: 0 })
  const clickDelta = before => Object.fromEntries(Object.keys(before).map(key => [key, active.clicks[key] - before[key]]))

  async function measurePhase (phase, action) {
    const operation = active
    const previousPhase = operation.phase
    const clicksBefore = { ...operation.clicks }
    const details = { phase, ...operation.wave }
    operation.phase = phase
    emitDebug('executor.phase_start', details)
    const startedAt = performance.now()
    const report = (status, extra = {}) => {
      const elapsedMs = performance.now() - startedAt
      operation.phaseElapsedMs[phase] = (operation.phaseElapsedMs[phase] || 0) + elapsedMs
      emitDebug('executor.phase_' + status, { ...details, elapsedMs, clicks: clickDelta(clicksBefore), ...extra })
    }
    try {
      const result = await action()
      report('complete')
      return result
    } catch (cause) {
      report('failure', { message: cause?.message || String(cause) })
      throw cause
    } finally {
      operation.phase = previousPhase
    }
  }

  function stop (window = bot.currentWindow || active?.window) {
    try { bot.pathfinder?.stop() } catch {}
    try { bot.clearControlStates?.() } catch {}
    try {
      if (window && confirmedClick && active) {
        active.closings ||= []
        active.closings.push(confirmedClick.close(window))
      } else if (window) bot.closeWindow(window)
      if (active?.window === window) active.window = null
    } catch {}
  }

  function cancel (reason = 'craft cancelled') {
    if (!active) return false
    if (!active.reason) active.reason = error(String(reason?.message || reason))
    stop()
    return true
  }

  function sameAmounts (left, right, key) {
    const totals = entries => {
      const result = new Map()
      for (const entry of entries) {
        const id = key(entry)
        result.set(id, (result.get(id) || 0) + entry.amount)
      }
      for (const [id, amount] of result) if (amount === 0) result.delete(id)
      return result
    }
    const a = totals(left)
    const b = totals(right)
    return a.size === b.size && [...a].every(([id, amount]) => b.get(id) === amount)
  }

  function declaration (step) {
    if (!step || !Array.isArray(step.inputs) || !step.inputs.length || typeof step.requiresTable !== 'boolean') {
      throw error('craft step must declare concrete inputs and requiresTable')
    }
    if (step.type && !['shaped', 'shapeless'].includes(step.type)) throw error('unsupported craft recipe type')
    const resolve = name => catalog.resolveName(name)
    const inputs = step.inputs.map(input => {
      if (!Array.isArray(input.names) || input.names.length !== 1 || !Number.isSafeInteger(input.count) || input.count <= 0) {
        throw error('craft input must have one concrete name and a positive trigger count')
      }
      return { ...resolve(input.names[0]), amount: input.count }
    })
    if (!Number.isSafeInteger(step.result?.count) || step.result.count <= 0) throw error('invalid craft result count')
    return { inputs, result: { ...resolve(step.result.name), count: step.result.count } }
  }

  // Batched execution scales every declared single-trigger amount by the
  // trigger count: ensureBaseline then requires the backpack to hold exactly
  // the whole batch, and bot.craft(recipe, count, table) works the same window
  // count times without reopening it.
  function batchDeclaration (step, triggers) {
    const count = Number(triggers)
    if (!Number.isSafeInteger(count) || count <= 0) throw error('craft batch trigger count must be a positive integer')
    const declared = declaration(step)
    const inputs = declared.inputs.map(input => ({ ...input, amount: input.amount * count }))
    return { ...declared, inputs, triggers: count }
  }

  function recipeMaterials (recipe) {
    if (!recipe || (recipe.type && !['shaped', 'shapeless'].includes(recipe.type))) return null
    const inputs = []
    let slots = 0
    if (recipe.inShape) {
      if (!Array.isArray(recipe.inShape) || !recipe.inShape.length || recipe.inShape.length > 3) return null
      for (const row of recipe.inShape) {
        if (!Array.isArray(row) || !row.length || row.length > 3) return null
        for (const ingredient of row) {
          if (ingredient?.id === -1) continue
          if (!validItem(ingredient) || ingredient.count !== 1) return null
          inputs.push({ ...ingredient, amount: 1 })
          slots++
        }
      }
    }
    if (recipe.ingredients) {
      if (!Array.isArray(recipe.ingredients) || !recipe.ingredients.length) return null
      for (const ingredient of recipe.ingredients) {
        if (!validItem(ingredient) || Math.abs(ingredient.count) !== 1) return null
        inputs.push({ ...ingredient, amount: 1 })
        slots++
      }
    }
    if (!slots || slots > (recipe.requiresTable ? 9 : 4)) return null
    const outputs = [recipe.result]
    if (recipe.outShape) {
      if (!Array.isArray(recipe.outShape) || recipe.outShape.length > 3) return null
      for (const row of recipe.outShape) {
        if (!Array.isArray(row) || row.length > 3) return null
        for (const remainder of row) if (remainder?.id !== -1) outputs.push(remainder)
      }
    }
    if (!outputs.every(entry => validItem(entry) && Number.isSafeInteger(entry.count) && entry.count > 0)) return null
    if (!Array.isArray(recipe.delta) || !recipe.delta.every(entry => validItem(entry) && Number.isSafeInteger(entry.count))) return null
    const net = [...inputs.map(entry => ({ ...entry, amount: -entry.amount })), ...outputs.map(entry => ({ ...entry, amount: entry.count }))]
    if (!sameAmounts(net, recipe.delta.map(entry => ({ ...entry, amount: entry.count })), entry => entry.id)) return null
    return { inputs, outputs }
  }

  function validItem (entry) {
    return Number.isSafeInteger(entry?.id) && entry.id >= 0 && Boolean(registry.items[entry.id]) &&
      (entry.metadata == null || Number.isSafeInteger(entry.metadata))
  }

  // Some vanilla recipes are represented by Mineflayer with one concrete
  // member of an item tag (for example oak planks), while the planner may have
  // reserved another member (for example cherry planks). Keep this equivalence
  // deliberately narrow: only the vanilla planks family is interchangeable.
  // A family declared with several members (4 oak and 4 spruce planks for a
  // chest) shares that family's recipe cells: each member owns its declared
  // per-trigger cell count, taken in declared order, so a cell still holds one
  // material and the amounts stay comparable by family.
  function ingredientFamily (id) {
    const name = registry.items[id]?.name
    return name && /^[a-z0-9_]+_planks$/.test(name) ? 'minecraft:planks' : `minecraft:item:${id}`
  }

  function normalizeRecipeVariants (recipe, declaredInputs, triggers = 1) {
    const idOf = input => input.id ?? input.type
    const declaredByFamily = new Map()
    for (const input of declaredInputs) {
      const family = ingredientFamily(idOf(input))
      const ids = declaredByFamily.get(family) || new Set()
      ids.add(idOf(input))
      declaredByFamily.set(family, ids)
    }
    const recipeCells = recipe.inShape?.flat() || recipe.ingredients || []
    const recipeInputFamilies = new Set()
    for (const value of recipeCells) {
      if (validItem(value)) recipeInputFamilies.add(ingredientFamily(value.id))
    }
    const ownersByFamily = new Map()
    for (const [family, ids] of declaredByFamily) {
      if (ids.size < 2) continue
      const owners = []
      for (const input of declaredInputs) {
        if (ingredientFamily(idOf(input)) !== family) continue
        const cells = input.amount / triggers
        if (!Number.isSafeInteger(cells) || cells <= 0) return recipe
        for (let index = 0; index < cells; index++) owners.push(idOf(input))
      }
      const familyCells = recipeCells.filter(value => validItem(value) && ingredientFamily(value.id) === family).length
      const consumed = (recipe.delta || []).reduce((total, value) =>
        validItem(value) && value.count < 0 && ingredientFamily(value.id) === family ? total - value.count : total, 0)
      // A declaration that does not cover exactly this family's cells is not a
      // mix; leave the recipe untouched so the amount checks reject it.
      if (owners.length !== familyCells || owners.length !== consumed) return recipe
      ownersByFamily.set(family, owners)
    }
    let cursor = new Map()
    const replace = value => {
      if (!validItem(value)) return value
      const family = ingredientFamily(value.id)
      const owners = ownersByFamily.get(family)
      if (owners) {
        const index = cursor.get(family) || 0
        cursor.set(family, index + 1)
        return { ...value, id: owners[index] }
      }
      const ids = declaredByFamily.get(family)
      return ids?.size === 1 ? { ...value, id: ids.values().next().value } : value
    }
    const normalized = { ...recipe }
    if (recipe.inShape) normalized.inShape = recipe.inShape.map(row => row.map(replace))
    if (recipe.ingredients) normalized.ingredients = recipe.ingredients.map(replace)
    if (recipe.delta) {
      cursor = new Map()
      normalized.delta = recipe.delta.flatMap(value => {
        if (!(value.count < 0) || !validItem(value) || !recipeInputFamilies.has(ingredientFamily(value.id))) return [value]
        // A mixed family consumes a different material per cell; its grouped
        // consumption entry is split so each cell names its own material.
        return ownersByFamily.has(ingredientFamily(value.id))
          ? Array.from({ length: -value.count }, () => replace({ ...value, count: -1 }))
          : [replace(value)]
      })
    }
    return normalized
  }

  function matchesMetadata (requirements, items, triggers) {
    const remaining = items.map(entry => ({ ...entry, remaining: entry.count }))
    // Satisfy specific metadata before wildcards so a wildcard cannot consume
    // the only item satisfying a later, more specific recipe slot.
    for (const input of [...requirements].sort((a, b) => Number(a.metadata == null) - Number(b.metadata == null))) {
      for (let index = 0; index < triggers; index++) {
        const source = remaining.find(entry => entry.remaining > 0 && ingredientFamily(entry.type) === ingredientFamily(input.id ?? input.type) &&
          (input.metadata == null || entry.metadata === input.metadata))
        if (!source) return false
        source.remaining--
      }
    }
    return remaining.every(entry => entry.remaining === 0)
  }

  function selectRecipe (step, declared, table, items) {
    const recipes = findCraftRecipes(bot, registry, declared.result.type, table)
    const candidates = []
    for (const recipe of recipes) {
      const candidate = {
        result: recipe?.result?.id == null ? null : catalog.fromPrismarineItem(new Item(recipe.result.id, 1, recipe.result.metadata)).itemId,
        resultCount: Number(recipe?.result?.count || 0),
        requiresTable: Boolean(recipe?.requiresTable)
      }
      if (recipe?.result?.id !== declared.result.type || recipe.result.count !== declared.result.count) {
        candidates.push({ ...candidate, rejection: 'result_mismatch' })
        continue
      }
      if (recipe.requiresTable !== step.requiresTable) {
        candidates.push({ ...candidate, rejection: 'table_requirement_mismatch' })
        continue
      }
      let executable
      try {
        executable = withStandardRecipeOutputs(registry, normalizeRecipeVariants(recipe, declared.inputs, declared.triggers))
      } catch (cause) {
        candidates.push({ ...candidate, rejection: 'invalid_standard_recipe', message: cause.message })
        continue
      }
      const materials = recipeMaterials(executable)
      if (!materials || !sameAmounts(materials.inputs.map(input => ({ ...input, amount: input.amount * declared.triggers })),
        declared.inputs, entry => ingredientFamily(entry.id ?? entry.type))) {
        candidates.push({ ...candidate, rejection: 'ingredient_mismatch' })
        continue
      }
      if (!matchesMetadata(materials.inputs, items, declared.triggers)) {
        candidates.push({ ...candidate, rejection: 'metadata_or_variant_mismatch' })
        continue
      }
      const expected = catalog.aggregatePrismarineItems(standardRecipeOutputs(registry, executable).map(entry => new Item(entry.id, entry.count, entry.metadata)))
      return { recipe: executable, expected }
    }
    emitDebug('executor.recipe_selection_failed', {
      requested: {
        result: catalog.fromPrismarineItem(new Item(declared.result.type, 1)).itemId,
        resultCount: declared.result.count,
        triggers: declared.triggers,
        requiresTable: step.requiresTable,
        inputs: amountSummary(declared.inputs.map(input => ({ ...input, count: input.amount })))
      },
      inventory: amountSummary(items.map(item => ({ ...catalog.fromPrismarineItem(item), count: item.count }))),
      candidates
    })
    throw error('no standard recipe matches the concrete input ids, counts, result and table requirement', false, undefined,
      '没有匹配当前原料、数量和产物要求的原版配方。')
  }

  function proportionalCells (recipe) {
    const width = recipe.requiresTable ? 3 : 2
    const cells = []
    if (recipe.inShape) {
      if (!Array.isArray(recipe.inShape) || recipe.inShape.length > width) return null
      for (let y = 0; y < recipe.inShape.length; y++) {
        const row = recipe.inShape[y]
        if (!Array.isArray(row) || row.length > width) return null
        for (let x = 0; x < row.length; x++) {
          const ingredient = row[x]
          if (ingredient?.id === -1) continue
          if (!validItem(ingredient) || ingredient.count !== 1) return null
          cells.push({ slot: 1 + x + width * y, ingredient })
        }
      }
    } else if (Array.isArray(recipe.ingredients)) {
      if (!recipe.ingredients.length || recipe.ingredients.length > width * width) return null
      recipe.ingredients.forEach((ingredient, index) => {
        if (!validItem(ingredient) || Math.abs(ingredient.count) !== 1) return
        // Match Mineflayer's free.pop() order and its enriched remainder grid.
        cells.push({ slot: width * width - index, ingredient })
      })
      if (cells.length !== recipe.ingredients.length) return null
    } else {
      return null
    }
    return cells.length ? cells : null
  }

  function inventoryWindowSnapshot (window) {
    const items = []
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
      const value = window.slots[slot]
      if (value) items.push(value)
    }
    return catalog.aggregatePrismarineItems(items)
  }

  function itemKeyAmount (window, itemKey) {
    let amount = 0
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
      const value = window.slots[slot]
      if (value && catalog.fromPrismarineItem(value).itemKey === itemKey) amount += Number(value.count) || 0
    }
    return amount
  }

  async function waitForCompactionMove (window, move, beforeAmount, check) {
    const timeout = Math.max(500, Number(config?.craft?.confirmTimeoutMs) || 5000)
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      check()
      const source = window.slots[move.sourceSlot]
      const target = window.slots[move.targetSlot]
      const sourceReady = move.sourceAfter === 0
        ? !source
        : Boolean(source && catalog.fromPrismarineItem(source).itemKey === move.itemKey && Number(source.count) === move.sourceAfter)
      const targetReady = Boolean(target && catalog.fromPrismarineItem(target).itemKey === move.itemKey && Number(target.count) === move.targetAfter)
      if (sourceReady && targetReady && itemKeyAmount(window, move.itemKey) === beforeAmount) return
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    throw error('server did not confirm inventory stack compaction', true)
  }

  function compactNeedsMove (entries) {
    if (!entries.length) return false
    const stackSize = entries[0].stackSize
    const total = entries.reduce((sum, entry) => sum + entry.count, 0)
    return entries.length > Math.ceil(total / stackSize)
  }

  // Consolidates only identical, stackable items in the current crafting
  // inventory. The operation is deliberately bounded and preserves the total
  // amount for every itemKey; it never touches warehouse state or non-stackable
  // items. This runs before a crafting window opens so moveSlotItem uses the
  // normal player inventory window and its server transaction confirmation.
  async function compactInventoryStacks (window = bot.inventory, check = () => {}) {
    if (!window || !Array.isArray(window.slots) || !Number.isInteger(window.inventoryStart) || !Number.isInteger(window.inventoryEnd)) {
      throw error('craft inventory stack compaction requires a complete inventory window', true)
    }
    if (window !== bot.inventory) throw error('craft inventory stack compaction requires the player inventory window', true)
    if (window.selectedItem || bot.inventory.selectedItem) throw error('craft inventory stack compaction requires an empty cursor', true)
    const before = inventoryWindowSnapshot(window)
    if (typeof bot.moveSlotItem !== 'function' || bot.currentWindow) {
      return { changed: false, moves: 0, before, after: before, skipped: true }
    }
    const assertSafeWindow = () => {
      if (window !== bot.inventory || bot.currentWindow) {
        throw error('craft inventory stack compaction lost the player inventory window', true)
      }
      if (window.selectedItem || bot.inventory.selectedItem) {
        throw error('craft inventory stack compaction requires an empty cursor', true)
      }
    }
    let moves = 0
    const maxMoves = Math.max(1, window.inventoryEnd - window.inventoryStart) ** 2
    while (moves < maxMoves) {
      check()
      assertSafeWindow()
      const groups = new Map()
      for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
        const value = window.slots[slot]
        if (!value) continue
        const normalized = catalog.fromPrismarineItem(value)
        const stackSize = Math.max(1, Number(value.stackSize || catalog.getStackSize(normalized.itemId) || 1))
        if (stackSize <= 1) continue
        const stackKey = physicalStackKey(value, catalog)
        const entries = groups.get(stackKey) || []
        entries.push({ slot, count: Number(value.count) || 0, stackSize, itemKey: normalized.itemKey })
        groups.set(stackKey, entries)
      }
      let selected = null
      for (const entries of groups.values()) {
        if (!compactNeedsMove(entries)) continue
        const targets = entries.filter(entry => entry.count > 0 && entry.count < entry.stackSize)
        if (!targets.length || entries.length < 2) continue
        targets.sort((a, b) => b.count - a.count)
        const target = targets[0]
        const free = target.stackSize - target.count
        const sources = entries.filter(entry => entry.slot !== target.slot && entry.count > 0)
        sources.sort((a, b) => {
          const aFits = a.count <= free
          const bFits = b.count <= free
          if (aFits !== bFits) return Number(bFits) - Number(aFits)
          // If neither stack fits, drain the smaller partial stack. Moving a
          // full stack into the target merely swaps the partial stack's slot
          // and can repeat forever without freeing any inventory space.
          return a.count - b.count
        })
        if (!sources.length) continue
        selected = { source: sources[0], target }
        break
      }
      if (!selected) break
      const { source, target } = selected
      const moved = Math.min(source.count, target.stackSize - target.count)
      if (moved <= 0) break
      const move = {
        sourceSlot: source.slot,
        targetSlot: target.slot,
        itemKey: source.itemKey,
        sourceAfter: source.count - moved,
        targetAfter: target.count + moved
      }
      const beforeAmount = itemKeyAmount(window, move.itemKey)
      try {
        if (active) {
          active.craftStarted = true
          active.window = window
        }
        emitDebug('executor.inventory_compaction_start', { itemKey: move.itemKey, sourceSlot: move.sourceSlot, targetSlot: move.targetSlot,
          sourceBefore: source.count, targetBefore: target.count, sourceAfter: move.sourceAfter, targetAfter: move.targetAfter })
        if (confirmedClick) {
          await confirmedClick(window, move.sourceSlot, 0, 0, check)
          await confirmedClick(window, move.targetSlot, 0, 0, check)
          if (window.selectedItem) await confirmedClick(window, move.sourceSlot, 0, 0, check)
        } else await bot.moveSlotItem(move.sourceSlot, move.targetSlot)
        assertSafeWindow()
        await waitForCompactionMove(window, move, beforeAmount, check)
        emitDebug('executor.inventory_compaction_complete', { itemKey: move.itemKey, sourceSlot: move.sourceSlot, targetSlot: move.targetSlot,
          sourceAfter: move.sourceAfter, targetAfter: move.targetAfter })
      } catch (cause) {
        if (cause?.recoveryRequired) throw cause
        throw error('inventory stack compaction was not server-confirmed', true, cause)
      }
      moves++
    }
    if (moves >= maxMoves) throw error('inventory stack compaction exceeded its safety bound', true)
    assertSafeWindow()
    const after = inventoryWindowSnapshot(window)
    if (!sameAmounts(before, after, entry => entry.itemKey)) throw error('inventory stack compaction changed item totals', true)
    return { changed: moves > 0, moves, before, after }
  }

  function proportionalPlacementPlan (window, cells, triggers) {
    const remaining = new Map()
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
      const value = window.slots[slot]
      if (value) remaining.set(slot, {
        count: Number(value.count) || 0,
        itemKey: catalog.fromPrismarineItem(value).itemKey,
        stackKey: physicalStackKey(value, catalog)
      })
    }
    const plan = []
    const groups = new Map()
    for (const [index, cell] of cells.entries()) {
      const signature = `${cell.ingredient.id}|${cell.ingredient.metadata ?? '*'}`
      const entries = groups.get(signature) || { cells: [], ingredient: cell.ingredient }
      entries.cells.push(index)
      groups.set(signature, entries)
    }
    const orderedGroups = [...groups.values()].sort((left, right) =>
      Number(right.ingredient.metadata != null) - Number(left.ingredient.metadata != null))
    for (const group of orderedGroups) {
      const candidatesByKey = new Map()
      for (const [slot, source] of remaining) {
        const value = window.slots[slot]
        if (!value || source.count <= 0 || value.type !== group.ingredient.id ||
          (group.ingredient.metadata != null && value.metadata !== group.ingredient.metadata)) continue
        const candidate = candidatesByKey.get(source.stackKey) || { itemKey: source.itemKey, total: 0, maxStack: 0, entries: [] }
        candidate.total += source.count
        candidate.maxStack = Math.max(candidate.maxStack, Number(value.stackSize || 1))
        candidate.entries.push({ slot, count: source.count, stackSize: Number(value.stackSize || 1) })
        candidatesByKey.set(source.stackKey, candidate)
      }
      const selectedKeys = []
      const candidates = [...candidatesByKey.entries()]
        .filter(([, candidate]) => candidate.maxStack >= triggers && candidate.total >= triggers)
        .sort((left, right) => right[1].total - left[1].total)
      for (const [stackKey, candidate] of candidates) {
        const availableCells = Math.floor(candidate.total / triggers)
        for (let index = 0; index < availableCells && selectedKeys.length < group.cells.length; index++) {
          selectedKeys.push(stackKey)
        }
      }
      if (selectedKeys.length < group.cells.length) return null
      for (const [index, cellIndex] of group.cells.entries()) {
        const cell = cells[cellIndex]
        const selectedKey = selectedKeys[index]
        const candidate = candidatesByKey.get(selectedKey)
        let needed = triggers
        const sources = []
        const matching = [...(candidate?.entries || [])]
        matching.sort((left, right) => {
          const leftCount = remaining.get(left.slot)?.count || 0
          const rightCount = remaining.get(right.slot)?.count || 0
          const leftExact = leftCount === needed
          const rightExact = rightCount === needed
          if (leftExact !== rightExact) return Number(rightExact) - Number(leftExact)
          return 0
        })
        for (const source of matching) {
          if (needed <= 0) break
          const current = remaining.get(source.slot)
          if (!current || current.count <= 0) continue
          const count = Math.min(needed, current.count)
          sources.push({ slot: source.slot, count, sourceCount: current.count, itemKey: candidate.itemKey })
          remaining.set(source.slot, { ...current, count: current.count - count })
          needed -= count
        }
        if (needed > 0) return null
        plan.push({ ...cell, sources })
      }
    }
    return plan
  }

  function placementClickCount (plan) {
    return plan.reduce((total, placement) => {
      let targetCount = 0
      for (const source of placement.sources) {
        total += planTransfer(source.sourceCount, source.count, targetCount).length
        targetCount += source.count
      }
      return total
    }, 0)
  }

  function cloneInventoryWindow (window) {
    return {
      ...window,
      slots: window.slots.map(value => {
        if (!value) return null
        const copy = new Item(value.type, value.count, value.metadata, value.nbt)
        if (value.components) copy.components = structuredClone(value.components)
        if (value.removedComponents) copy.removedComponents = structuredClone(value.removedComponents)
        return copy
      })
    }
  }

  function placeVirtualOutputs (window, outputs, triggers) {
    for (const output of outputs) {
      const name = registry.items[output.type]?.name
      if (!name) throw error(`craft output item id ${output.type} is unknown`, true)
      const itemKey = catalog.fromPrismarineItem(output).itemKey
      const stackSize = Math.max(1, Number(output.stackSize || catalog.getStackSize(`minecraft:${name}`) || 1))
      let remaining = output.count * triggers
      for (let slot = window.inventoryStart; slot < window.inventoryEnd && remaining > 0; slot++) {
        const current = window.slots[slot]
        if (!current || catalog.fromPrismarineItem(current).itemKey !== itemKey || current.count >= stackSize) continue
        const moved = Math.min(stackSize - current.count, remaining)
        current.count += moved
        remaining -= moved
      }
      while (remaining > 0) {
        const slot = window.slots.findIndex((current, index) => index >= window.inventoryStart && index < window.inventoryEnd && !current)
        if (slot < 0) throw error('craft batch outputs cannot fit in the simulated inventory', true)
        const moved = Math.min(stackSize, remaining)
        window.slots[slot] = new Item(output.type, moved, output.metadata, output.nbt)
        remaining -= moved
      }
    }
  }

  function simulatePlacementWaves (window, cells, triggers, waveLimit, outputs) {
    const applyWave = (simulated, plan, waveTriggers) => {
      for (const placement of plan) {
        for (const source of placement.sources) {
          const item = simulated.slots[source.slot]
          if (!item || item.count < source.count) throw error('craft wave simulation lost an input stack', true)
          item.count -= source.count
          if (!item.count) simulated.slots[source.slot] = null
        }
      }
      placeVirtualOutputs(simulated, outputs, waveTriggers)
    }
    const nextWave = (simulated, completed) => {
      let waveTriggers
      let plan
      let clickCount
      for (let candidate = Math.min(waveLimit, triggers - completed); candidate >= 1; candidate--) {
        const candidatePlan = proportionalPlacementPlan(simulated, cells, candidate)
        if (!candidatePlan) continue
        const candidateClicks = placementClickCount(candidatePlan)
        if (candidateClicks > MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS) continue
        waveTriggers = candidate
        plan = candidatePlan
        clickCount = candidateClicks
        break
      }
      if (!plan) {
        const rejection = error('craft batch cannot be staged as safe proportional grid waves', true)
        rejection.fragmentedClickCount = clickCount ?? null
        throw rejection
      }
      return { start: completed, triggers: waveTriggers, clickCount, plan }
    }
    const greedyTail = (simulated, completed) => {
      const waves = []
      for (; completed < triggers;) {
        const wave = nextWave(simulated, completed)
        applyWave(simulated, wave.plan, wave.triggers)
        waves.push({ start: wave.start, triggers: wave.triggers, clickCount: wave.clickCount })
        completed += wave.triggers
      }
      return waves
    }

    const initial = cloneInventoryWindow(window)
    const baseline = greedyTail(cloneInventoryWindow(initial), 0)
    // Every wave is forced to one trigger. The complete baseline has already
    // validated identities, click limits and output capacity; no alternate
    // trigger count exists, so replaying all its prefixes cannot improve it.
    if (waveLimit === 1) return baseline
    let best = baseline
    let bestActions = baseline.reduce((sum, wave) => sum + wave.clickCount + 1, 0)
    // Each nonempty cell needs at least pickup + placement; every wave needs
    // one result shift. An already optimal baseline needs no alternate search.
    const minimumWaveActions = cells.length * 2 + 1
    if (bestActions === Math.ceil(triggers / waveLimit) * minimumWaveActions) return baseline

    // Try one alternate wave at each greedy boundary, then finish it greedily.
    // Inventory and outputs are re-simulated so stack variants and capacity
    // remain part of every candidate's cost.
    for (let index = 0, completed = 0; index < baseline.length; index++) {
      const prefix = baseline.slice(0, index)
      const prefixActions = prefix.reduce((sum, wave) => sum + wave.clickCount + 1, 0)
      const state = cloneInventoryWindow(initial)
      for (const wave of prefix) {
        const plan = proportionalPlacementPlan(state, cells, wave.triggers)
        if (!plan) throw error('craft wave baseline could not be replayed', true)
        applyWave(state, plan, wave.triggers)
      }
      const greedyWave = baseline[index]
      completed = greedyWave.start
      for (let candidate = Math.min(waveLimit, triggers - completed); candidate >= 1; candidate--) {
        if (candidate === greedyWave.triggers) continue
        const plan = proportionalPlacementPlan(state, cells, candidate)
        if (!plan) continue
        const clickCount = placementClickCount(plan)
        if (clickCount > MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS) continue
        const minimumTail = Math.ceil((triggers - completed - candidate) / waveLimit) * minimumWaveActions
        if (prefixActions + clickCount + 1 + minimumTail >= bestActions) continue
        const candidateState = cloneInventoryWindow(state)
        try {
          applyWave(candidateState, plan, candidate)
          const tail = greedyTail(candidateState, completed + candidate)
          const route = [...prefix, { start: completed, triggers: candidate, clickCount }, ...tail]
          const actions = prefixActions + clickCount + 1 + tail.reduce((sum, wave) => sum + wave.clickCount + 1, 0)
          if (actions < bestActions) {
            best = route
            bestActions = actions
          }
        } catch (cause) {
          if (!cause?.recoveryRequired) throw cause
        }
      }
    }
    return best
  }

  async function openCraftingWindow (table, check, station = 'crafting_table') {
    if (bot.currentWindow) throw error('unexpected window before opening crafting table', true)
    if (typeof bot.activateBlock !== 'function') return null
    let resolveWindow
    let openedWindow
    const pending = new Promise(resolve => { resolveWindow = resolve })
    const onOpen = window => { openedWindow = window; resolveWindow(window) }
    bot.on?.('windowOpen', onOpen)
    // currentWindow exists as soon as open_window arrives; windowOpen means
    // Mineflayer has also received the initial inventory contents.
    let window
    try {
      for (let attempt = 1; attempt <= 3 && !window; attempt++) {
        check()
        // Repeating activation is safe only before a menu has opened and
        // before any crafting click. A menu still receiving its contents is
        // waited on rather than activated again.
        if (!openedWindow && !bot.currentWindow) {
          validateArrival(table.position, station)
          emitDebug('executor.window_open_attempt', { attempt,
            position: { x: table.position.x, y: table.position.y, z: table.position.z } })
          try { await bot.activateBlock(table) } catch (cause) {
            throw error('crafting table window could not be opened', true, cause)
          }
        }
        window = openedWindow
        const windowDeadline = Date.now() + 5_000
        while (!window && Date.now() < windowDeadline) {
          check()
          window = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve(null), 25))])
        }
        if (!window) emitDebug('executor.window_open_timeout', { attempt,
          windowId: bot.currentWindow?.id ?? null, windowType: bot.currentWindow?.type ?? null })
      }
      check()
    } finally {
      bot.removeListener?.('windowOpen', onOpen)
    }
    if (!window) throw error('crafting table window did not open', true)
    if (window.type !== (station === 'stonecutter' ? 'minecraft:stonecutter' : 'minecraft:crafting')) throw error('unexpected workstation window: ' + window.type, true)
    return window
  }

  function proportionalOutputsFit (recipe, triggers, slots) {
    const outputs = standardRecipeOutputs(registry, recipe)
    const required = outputs.reduce((sum, output) => {
      const name = registry.items[output.id]?.name
      const stackSize = Math.max(1, Number(catalog.getStackSize(`minecraft:${name}`) || 64))
      return sum + Math.ceil((output.count * triggers) / stackSize)
    }, 0)
    return required <= slots
  }

  async function craftProportionally (recipe, triggers, table, check, evidence) {
    if (triggers <= 1 && !confirmedClick) return false
    const window = table ? await measurePhase('window_open', () => openCraftingWindow(table, check)) : bot.inventory
    if (!window || !Array.isArray(window.slots) || !Number.isInteger(window.inventoryStart) || !Number.isInteger(window.inventoryEnd)) return false
    const fallback = () => {
      if (table && bot.currentWindow === window) bot.closeWindow(window)
      return false
    }
    // The proportional path needs Mineflayer's real inventory/window model so
    // every source stack can be planned before the first click. Lightweight
    // callers and legacy adapters continue through bot.craft unchanged.
    if (typeof window.findInventoryItem !== 'function') return fallback()
    active.confirmWindowClicks = true
    const cells = proportionalCells(recipe)
    if (!cells) return fallback()
    // A crafting cell can hold only one stack. Split a warehouse batch into
    // waves whose trigger count fits every ingredient stack. The window stays
    // open and each wave is collected with one result shift-click.
    const waveLimit = Math.min(...cells.map(cell => {
      const name = registry.items[cell.ingredient.id]?.name
      return Math.max(1, Number(catalog.getStackSize(`minecraft:${name}`) || 1))
    }))
    const gridSize = recipe.requiresTable ? 9 : 4
    if (!proportionalOutputsFit(recipe, triggers, window.inventoryEnd - window.inventoryStart)) {
      throw error('craft batch outputs do not fit in the open inventory', true)
    }
    const outputItems = standardRecipeOutputs(registry, recipe)
      .map(output => new Item(output.id, output.count, output.metadata))
    // Start with the standard two-input recipe whose unstackable minecart
    // limits every result shift to one trigger. Other recipes and identities
    // continue to stage their complete grid independently for every wave.
    let retained = null
    const hopperCell = cells.find(cell => registry.items[cell.ingredient.id]?.name === 'hopper')
    const minecartCell = cells.find(cell => registry.items[cell.ingredient.id]?.name === 'minecart')
    if (confirmedClick && triggers > 1 && waveLimit === 1 && !recipe.requiresTable && cells.length === 2 &&
      hopperCell && minecartCell && registry.items[recipe.result.id]?.name === 'hopper_minecart' &&
      recipe.result.count === 1 && outputItems.length === 1 && !recipe.outShape?.flat().some(value => value?.id >= 0)) {
      const plan = proportionalPlacementPlan(window, [hopperCell], triggers)
      const other = proportionalPlacementPlan(window, [minecartCell], 1)
      if (plan && other && placementClickCount([...plan, ...other]) <= MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS) {
        retained = { cell: hopperCell, plan, item: catalog.fromPrismarineItem(window.slots[plan[0].sources[0].slot]), other }
      }
    }
    let preflightWaves
    const planningStartedAt = performance.now()
    try {
      preflightWaves = simulatePlacementWaves(window, cells, triggers, waveLimit, outputItems)
      if (retained) preflightWaves = preflightWaves.map((wave, index) => ({ ...wave,
        clickCount: placementClickCount(index === 0 ? [...retained.plan, ...retained.other] : retained.other) }))
    } catch (cause) {
      emitDebug('executor.grid_placement_rejected', {
        reason: cause?.message || 'unsafe proportional placement',
        fragmentedClickCount: cause?.fragmentedClickCount ?? null,
        maxSafeFragmentedPlacementClicks: MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS
      })
      throw cause
    }
    if (!preflightWaves) throw error('craft batch cannot be staged as safe proportional grid waves', true)
    emitDebug('executor.grid_waves_planned', {
      elapsedMs: performance.now() - planningStartedAt,
      windowId: window.id,
      triggers,
      waveCount: preflightWaves.length,
      waves: preflightWaves
    })
    const describeItem = item => item ? {
      name: item.name || registry.items[item.type]?.name || `item:${item.type}`,
      metadata: item.metadata ?? null,
      count: item.count
    } : null
    const describeWindow = () => {
      const current = evidence.current()
      return {
        windowId: window.id,
        windowType: window.type,
        cursor: describeItem(window.selectedItem),
        result: describeItem(window.slots[0]),
        grid: window.slots.slice(1, gridSize + 1).flatMap((item, index) => item ? [{ slot: index + 1, ...describeItem(item) }] : []),
        server: {
          resultObserved: current.resultObserved,
          resultPresent: current.resultPresent,
          cursorKnown: current.cursorKnown,
          cursor: describeItem(current.cursor),
          slots: Array.from({ length: gridSize + 1 }, (_, slot) => {
            const item = current.windowSlot(window.id, slot)
            return { slot, version: current.slotVersion(window.id, slot), item: item && {
              itemKey: item.itemKey,
              itemId: item.itemId,
              amount: item.amount
            } }
          })
        }
      }
    }
    let completed = 0
    let waveIndex = 0
    let collectResultResidual
    while (completed < triggers) {
      const waveStartedAt = performance.now()
      const waveClicksBefore = { ...active.clicks }
      check()
      const plannedWave = preflightWaves[waveIndex]
      const waveTriggers = plannedWave?.triggers
      if (!Number.isSafeInteger(waveTriggers) || waveTriggers <= 0) {
        throw error('craft batch wave plan became invalid before execution', true)
      }
      if (!proportionalOutputsFit(recipe, waveTriggers, window.inventoryEnd - window.inventoryStart)) {
        throw error('craft wave outputs no longer fit in the open inventory', true)
      }
      let plan = proportionalPlacementPlan(window, retained ? cells.filter(cell => cell !== retained.cell) : cells, waveTriggers)
      if (retained && completed === 0 && plan) plan = [...retained.plan, ...plan]
      if (!plan) {
        throw error(`craft wave ${completed}+${waveTriggers} cannot be placed from confirmed inventory stacks`, true)
      }
      // Modern confirmed clicks request a full snapshot; legacy transactions
      // may report only changed slots, leaving unused recipe cells untouched.
      const placementSlots = confirmedClick
        ? Array.from({ length: gridSize }, (_, index) => index + 1)
        : plan.map(placement => placement.slot)
      // Capture intent before clicks: a late correction may overwrite the live
      // grid with an earlier state, which must never become the expected state.
      const expectedPlacement = new Map(Array.from({ length: gridSize }, (_, index) => [index + 1, null]))
      for (const placement of plan) {
        expectedPlacement.set(placement.slot, {
          ...catalog.fromPrismarineItem(window.slots[placement.sources[0].slot]), amount: placement.sources.reduce((sum, source) => sum + source.count, 0)
        })
      }
      if (retained) expectedPlacement.set(retained.cell.slot, { ...retained.item, amount: triggers - completed })
      const expectedWaveWindow = cloneInventoryWindow(window)
      for (const placement of plan) for (const source of placement.sources) {
        const item = expectedWaveWindow.slots[source.slot]
        item.count -= source.count
        if (!item.count) expectedWaveWindow.slots[source.slot] = null
      }
      placeVirtualOutputs(expectedWaveWindow, outputItems, waveTriggers)
      const retainedAmount = retained ? triggers - completed - waveTriggers : 0
      const expectedWaveInventory = inventoryWindowSnapshot(expectedWaveWindow)
      if (retainedAmount > 0) expectedWaveInventory.push({ ...retained.item, amount: retainedAmount })
      const fragmentedClickCount = placementClickCount(plan)
      active.wave = { waveIndex, waveStart: completed, waveTriggers }
      emitDebug('executor.grid_placement_plan', {
        windowId: window.id,
        windowType: window.type,
        gridSize,
        triggers,
        waveStart: completed,
        waveTriggers,
        plannedPlacementClicks: fragmentedClickCount,
        placements: plan.map(placement => ({
          slot: placement.slot,
          item: itemSummary(window.slots[placement.sources[0]?.slot]),
          amount: placement.count,
          sources: placement.sources.map(source => ({
            slot: source.slot,
            amount: source.count,
            availableBefore: source.sourceCount
          }))
        }))
      })
      if (fragmentedClickCount > MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS) {
        emitDebug('executor.grid_placement_rejected', {
          reason: 'fragmented proportional placement',
          fragmentedClickCount,
          maxSafeFragmentedPlacementClicks: MAX_SAFE_FRAGMENTED_PLACEMENT_CLICKS,
          waveStart: completed,
          waveTriggers
        })
        throw error(`fragmented proportional placement requires ${fragmentedClickCount} clicks`, true)
      }
      const placementBaselines = new Map(placementSlots.map(slot => [slot, evidence.current().slotVersion(window.id, slot)]))
      const transferPartial = async (sourceSlot, targetSlot, amount) => {
        const available = Number(window.slots[sourceSlot]?.count || 0)
        const targetCount = Number(window.slots[targetSlot]?.count || 0)
        const actions = planTransfer(available, amount, targetCount)
        for (const action of actions) {
          check()
          await bot.clickWindow(action.target ? targetSlot : sourceSlot, action.button, 0)
        }
        if (Number(window.slots[targetSlot]?.count || 0) !== targetCount + amount ||
          Number(window.slots[sourceSlot]?.count || 0) !== available - amount || window.selectedItem) {
          throw error('craft wave partial transfer did not confirm the exact source and target amounts', true)
        }
      }
      await measurePhase('placement', async () => {
        for (const placement of plan) {
          for (const source of placement.sources) {
            check()
            if (source.count === source.sourceCount) {
              await bot.clickWindow(source.slot, 0, 0)
              await bot.clickWindow(placement.slot, 0, 0)
            } else {
              await transferPartial(source.slot, placement.slot, source.count)
            }
          }
        }
      })
      check()
      try {
        await measurePhase('placement_confirmation', () => evidence.waitForSlots(window.id, placementSlots, placementBaselines, check,
          'server did not confirm the proportional crafting grid', expectedPlacement, { emptyCursor: true }))
      } catch (cause) {
        warehouse?.debug?.(`craft window placement update timeout item=${registry.items[recipe.result.id]?.name || recipe.result.id} wave=${completed}+${waveTriggers} ${JSON.stringify(describeWindow())}`)
        throw cause
      }
      const targetResult = catalog.fromPrismarineItem(new Item(recipe.result.id, recipe.result.count, recipe.result.metadata))
      const assertTargetResult = () => {
        const result = evidence.current().windowSlot(window.id, 0)
        if (!result || result.itemKey !== targetResult.itemKey || result.amount !== targetResult.amount ||
          !window.slots[0] || window.slots[0].count !== recipe.result.count ||
          catalog.fromPrismarineItem(window.slots[0]).itemKey !== targetResult.itemKey) {
          throw error('unexpected or unconfirmed craft result slot', true)
        }
      }
      assertTargetResult()
      const activeGridSlots = placementSlots
      // A result-slot update can arrive before the server applies the grid
      // transaction. Wait for the concrete post-craft grid state, rather than
      // treating any slot update as permission to start cleanup.
      const expectedGrid = new Map()
      for (const slot of activeGridSlots) expectedGrid.set(slot, null)
      const gridWidth = recipe.requiresTable ? 3 : 2
      for (let y = 0; y < gridWidth; y++) {
        for (let x = 0; x < gridWidth; x++) {
          const remainder = recipe.outShape?.[y]?.[x]
          if (!remainder || remainder.id === -1) continue
          expectedGrid.set(1 + x + gridWidth * y, catalog.fromPrismarineItem(new Item(
            remainder.id, remainder.count, remainder.metadata
          )))
        }
      }
      if (retainedAmount > 0) expectedGrid.set(retained.cell.slot, { ...retained.item, amount: retainedAmount })
      const watchedGridSlots = [...new Set([...activeGridSlots, ...expectedGrid.keys()])]
      const watchedSlots = [0, ...watchedGridSlots]
      const updateBaselines = new Map(watchedSlots.map(slot => [slot, evidence.current().slotVersion(window.id, slot)]))
      active.shiftConfirmation = (slots, cursor) => {
        if (cursor || ![...expectedGrid].every(([slot, expected]) => {
          const value = slots[slot] && catalog.fromPrismarineItem(slots[slot])
          return expected ? value?.itemKey === expected.itemKey && value.amount === expected.amount : !value
        })) return false
        // An earlier empty-grid snapshot also matches the consumed grid. Only
        // this wave's outputs plus its legal grid remainders can acknowledge
        // the shift; never release an in-flight click on that older snapshot.
        const items = slots.slice(window.inventoryStart, window.inventoryEnd)
          .concat(slots.slice(1, gridSize + 1)).filter(Boolean)
        return sameAmounts(catalog.aggregatePrismarineItems(items), expectedWaveInventory, entry => entry.itemKey)
      }
      warehouse?.debug?.(`craft window shift-click start item=${registry.items[recipe.result.id]?.name || recipe.result.id} wave=${completed}+${waveTriggers} ${JSON.stringify(describeWindow())}`)
      await measurePhase('result_collection', () => bot.clickWindow(0, 0, 1))
      active.shiftConfirmation = null
      try {
        await measurePhase('shift_confirmation', () => evidence.waitForSlots(window.id, watchedSlots, updateBaselines, check,
          'server did not confirm the crafting window after shift-click', expectedGrid))
      } catch (cause) {
        warehouse?.debug?.(`craft window shift-click update timeout item=${registry.items[recipe.result.id]?.name || recipe.result.id} wave=${completed}+${waveTriggers} ${JSON.stringify(describeWindow())}`)
        throw cause
      }
      warehouse?.debug?.(`craft window shift-click confirmed item=${registry.items[recipe.result.id]?.name || recipe.result.id} wave=${completed}+${waveTriggers} ${JSON.stringify(describeWindow())}`)
      collectResultResidual = async () => {
        if (!evidence.current().resultPresent) return false
        assertTargetResult()
        if (!window.slots[0]) throw error('server result slot disagrees with the crafting window', true)
        const baselines = new Map([[0, evidence.current().slotVersion(window.id, 0)]])
        await bot.clickWindow(0, 0, 0)
        await evidence.waitForSlots(window.id, [0], baselines, check, 'server did not confirm collection of the residual crafting result')
        await bot.putSelectedItemRange(window.inventoryStart, window.inventoryEnd, window)
        return true
      }
      // Some servers leave the last result in slot 0 when the shift-click stops
      // early. Collect that concrete item before clearing the next wave.
      await measurePhase('cleanup', async () => {
        if (retainedAmount > 0) {
          const observed = catalog.aggregatePrismarineItems(window.slots.slice(window.inventoryStart, window.inventoryEnd)
            .concat(window.slots.slice(1, gridSize + 1)).filter(Boolean))
          if (window.selectedItem || window.slots[0] || evidence.current().resultPresent ||
            ![...expectedGrid].every(([slot, expected]) => {
              const value = window.slots[slot] && catalog.fromPrismarineItem(window.slots[slot])
              return expected ? value?.itemKey === expected.itemKey && value.amount === expected.amount : !value
            }) || !sameAmounts(observed, expectedWaveInventory, entry => entry.itemKey)) {
            throw error('confirmed retained craft grid or wave inventory does not match the planned output', true)
          }
          return
        }
        await collectResultResidual()
        const maxCleanupPasses = gridSize + 2
        let cleanupPass = 0
        while (cleanupPass++ < maxCleanupPasses) {
          for (let slot = 1; slot <= gridSize; slot++) {
            if (!window.slots[slot]) continue
            const baselines = new Map([[slot, evidence.current().slotVersion(window.id, slot)]])
            await bot.clickWindow(slot, 0, 0)
            await evidence.waitForSlots(window.id, [slot], baselines, check, `server did not confirm clearing crafting grid slot ${slot}`)
            await bot.putSelectedItemRange(window.inventoryStart, window.inventoryEnd, window)
          }
          if (await collectResultResidual()) continue
          if (!window.selectedItem && !window.slots.slice(0, gridSize + 1).some(Boolean)) break
        }
        if (window.selectedItem || window.slots.slice(0, gridSize + 1).some(Boolean)) {
          const current = describeWindow()
          const residual = [
            window.slots[0] && 'result slot',
            current.grid.length && 'crafting grid',
            window.selectedItem && 'cursor'
          ].filter(Boolean)
          warehouse?.debug?.(`craft window cleanup residual item=${registry.items[recipe.result.id]?.name || recipe.result.id} wave=${completed}+${waveTriggers} residual=${residual.join('+')} ${JSON.stringify(current)}`)
          throw error(`proportional craft left ${residual.join(', ') || 'unknown'} residual`, true)
        }
        if (!sameAmounts(inventoryWindowSnapshot(window), expectedWaveInventory, entry => entry.itemKey)) {
          throw error('confirmed craft wave inventory does not match the planned output', true)
        }
      })
      completed += waveTriggers
      waveIndex++
      active.completedWaves = waveIndex
      active.completedTriggers = completed
      emitDebug('executor.grid_wave_complete', { ...active.wave, completed, total: triggers,
        elapsedMs: performance.now() - waveStartedAt, clicks: clickDelta(waveClicksBefore) })
      active.wave = null
    }
    return { window, collectResultResidual }
  }

  async function prepareInputs (check = () => {}, unconfirmedMessage = '合成取料后未能确认窗口、光标及合成格已清空。') {
    check()
    if (!bot.currentWindow && !bot.inventory.selectedItem && !bot.inventory.slots?.slice(0, 5).some(Boolean)) return
    emitDebug('executor.inputs_residue', {
      windowId: bot.currentWindow?.id ?? null,
      cursor: itemSummary(bot.inventory.selectedItem),
      grid: (bot.inventory.slots?.slice(0, 5) || []).map(itemSummary)
    })
    // Quick-box extraction can leave stale player-menu slots after returning
    // the shell. Reuse the authoritative close probe; never clear local slots
    // or park a cursor until the server proves the actual player-menu state.
    if (!confirmedClick || !await confirmedClick.close(bot.currentWindow || bot.inventory)) {
      throw error(unconfirmedMessage, true)
    }
    check()
  }

  // 收进背包的落点（背包格 9–44）：先找同物品且整堆放得下的堆，再找空格；allowPartial
  // 时也接受只放得下一部分的同物品堆，余量留在光标上继续找下一个落点。
  function backpackTarget (item, allowPartial = false) {
    const key = catalog.fromPrismarineItem(item).itemKey
    let empty = -1
    let partial = -1
    for (let slot = 9; slot < 45; slot++) {
      const value = bot.inventory.slots[slot]
      if (!value) { if (empty < 0) empty = slot; continue }
      if (value.count >= value.stackSize || catalog.fromPrismarineItem(value).itemKey !== key || !canStackPhysically(value, item, catalog)) continue
      if (value.count + item.count <= value.stackSize) return slot
      if (partial < 0) partial = slot
    }
    return empty >= 0 ? empty : allowPartial ? partial : -1
  }

  // 非背包区域全清理：打开的窗口、光标和 2×2 合成格。先让服务器重发完整玩家菜单（有容器
  // 窗口时先关窗），此后只搬服务器确认存在的物品：用确认点击收进背包，不点结果格、不丢弃。
  // 物品栏界面本身不关：原版在它关闭时把合成格和光标上的物品退回背包，放不下的丢在地上，
  // 而这里要的是先看清服务器上有什么、背包放不放得下。背包放不下时不取，留给调用方先回存
  // 背包再重来。
  async function collectNonBackpackResidue (check = () => {}) {
    check()
    if (active) throw error('inventory executor is busy')
    if (!confirmedClick) throw error('当前连接协议不支持服务端确认点击，无法自动清理窗口、光标或合成格残留。', true)
    const collected = new Map()
    const menu = await confirmedClick.reread(bot.currentWindow || bot.inventory)
    check()
    if (!menu.responded) throw error('向服务器重读背包菜单未获确认，窗口、光标及合成格保持原样；请稍后重试或人工核对。', true)
    const outside = () => ({
      cursor: itemSummary(bot.inventory.selectedItem),
      grid: (bot.inventory.slots?.slice(0, 5) || []).map(itemSummary)
    })
    emitDebug('executor.residue_collect_start', outside())
    let blocked = false
    for (let moves = 0; ; moves++) {
      if (moves >= 40) throw error('窗口、光标或合成格残留收取多次仍未清空，需要人工核对。', true)
      // 光标上的物品先放下；合成格按 1–4 的顺序取。第 0 格是结果格，永远不点。
      const cursor = bot.inventory.selectedItem
      const gridSlot = cursor ? 0 : [1, 2, 3, 4].find(slot => bot.inventory.slots[slot]) || 0
      const item = cursor || (gridSlot ? bot.inventory.slots[gridSlot] : null)
      if (!item) break
      const target = backpackTarget(item, Boolean(cursor))
      if (target < 0) { blocked = true; break }
      if (!cursor) await confirmedClick(bot.inventory, gridSlot, 0, 0, check)
      await confirmedClick(bot.inventory, target, 0, 0, check)
      const normalized = catalog.fromPrismarineItem(item)
      const amount = item.count - (bot.inventory.selectedItem?.count || 0)
      collected.set(normalized.itemKey, { ...normalized, amount: (collected.get(normalized.itemKey)?.amount || 0) + amount })
    }
    const result = bot.inventory.slots?.[0]
    if (!blocked && result) {
      throw error(`合成输出格仍显示 ${catalog.fromPrismarineItem(result).displayName || result.name}×${result.count}，不能点击领取，需要人工核对。`, true)
    }
    emitDebug('executor.residue_collect_complete', { ...outside(), collected: amountSummary([...collected.values()]), blocked })
    return { collected: [...collected.values()], blocked }
  }

  // Read-only intent used by the controller's durable pre-mutation journal.
  // Supplying the configured coordinate to recipesAll includes 3x3 candidates;
  // execute still navigates and validates the actual block before calling craft.
  function preview (step, triggers = 1) {
    if (active) throw error('inventory executor is busy')
    const declared = batchDeclaration(step, triggers)
    const before = ensureBaseline(declared)
    // Planning preview only needs recipe candidates for expected outputs; the
    // concrete table block is discovered and validated at execution time.
    if (step.recipeId?.startsWith('stonecutting/')) {
      const output = catalog.fromPrismarineItem(new Item(declared.result.type, step.result.count * triggers, declared.result.metadata))
      return { expectedConsumed: before, expectedProduced: [output] }
    }
    const table = step.requiresTable ? { position: tableSearchOrigin() } : undefined
    const { expected } = selectRecipe(step, declared, table, bot.inventory.items())
    return {
      expectedConsumed: before,
      expectedProduced: expected.map(item => ({ ...item, amount: item.amount * triggers }))
    }
  }

  function installMovementFence (check) {
    const pathfinder = bot.pathfinder
    const originalGoto = pathfinder?.goto
    const originalControl = bot.setControlState
    let released = false
    const goto = function (...args) { if (!released) check(); return originalGoto.apply(pathfinder, args) }
    const control = function (name, enabled) { if (enabled && !released) check(); return originalControl.call(bot, name, enabled) }
    if (typeof originalGoto === 'function') pathfinder.goto = goto
    if (typeof originalControl === 'function') bot.setControlState = control
    return () => {
      // Terrain controllers can capture these wrappers during table navigation.
      // Disarm that captured fence even when a later wrapper must stay installed.
      released = true
      if (pathfinder?.goto === goto) pathfinder.goto = originalGoto
      if (bot.setControlState === control) bot.setControlState = originalControl
    }
  }

  function installCraftFence (operation, check) {
    if (typeof bot.clickWindow !== 'function') throw error('craft click API is unavailable')
    const original = {
      clickWindow: bot.clickWindow,
      putAway: bot.putAway,
      putSelectedItemRange: bot.putSelectedItemRange
    }
    const clickWindow = async function (slot, ...args) {
      check()
      const window = bot.currentWindow || bot.inventory
      operation.window = window
      const mouseButton = args[0]
      const mode = args[1]
      const supportedClick = (mode === 0 && [0, 1].includes(mouseButton)) ||
        (mode === 1 && slot === 0 && mouseButton === 0)
      if (!Number.isInteger(slot) || slot < 0 || slot >= window.slots.length || !supportedClick) {
        throw error('craft cannot drop items or use an unsupported click', true)
      }
      operation.clickEpoch++
      operation.craftStarted = true
      const click = { windowId: window.id, slot, mouseButton, mode, epoch: operation.clickEpoch }
      operation.clicks.attempted++
      operation.clicks[mode === 1 ? 'shift' : mouseButton === 1 ? 'right' : 'left']++
      emitDebug('executor.window_click_start', { ...click, phase: operation.phase, ...operation.wave })
      const startedAt = performance.now()
      try {
        const result = confirmedClick && operation.confirmWindowClicks
          ? await confirmedClick(window, slot, mouseButton, mode, check, operation.shiftConfirmation)
          : await original.clickWindow.call(bot, slot, ...args)
        operation.clicks.completed++
        const elapsedMs = performance.now() - startedAt
        operation.clicks.elapsedMs += elapsedMs
        emitDebug('executor.window_click_complete', { ...click, phase: operation.phase, ...operation.wave, elapsedMs })
        return result
      } catch (cause) {
        operation.clicks.failed++
        const elapsedMs = performance.now() - startedAt
        operation.clicks.elapsedMs += elapsedMs
        emitDebug('executor.window_click_failure', { ...click, phase: operation.phase, ...operation.wave,
          elapsedMs, message: cause?.message || String(cause) })
        throw cause
      }
    }
    const park = async window => {
      const start = window.inventoryStart
      const end = window.inventoryEnd
      if (!Number.isInteger(start) || !Number.isInteger(end) || !Array.isArray(window.slots)) throw error('invalid cursor parking range', true)
      let attempts = 0
      while (window.selectedItem) {
        check()
        const cursor = catalog.fromPrismarineItem(window.selectedItem)
        let target = -1
        for (let slot = start; slot < end; slot++) {
          const value = window.slots[slot]
          if (value && value.count < value.stackSize && catalog.fromPrismarineItem(value).itemKey === cursor.itemKey) { target = slot; break }
        }
        if (target < 0) {
          for (let slot = start; slot < end; slot++) if (!window.slots[slot]) { target = slot; break }
        }
        if (target < 0 || attempts++ > end - start) throw error('no safe inventory space for craft cursor', true)
        await clickWindow(target, 0, 0)
      }
    }
    const putSelectedItemRange = async (start, end, window) => park(window || bot.currentWindow || bot.inventory)
    const putAway = async slot => {
      const window = bot.currentWindow || bot.inventory
      await clickWindow(slot, 0, 0)
      await park(window)
    }
    bot.clickWindow = clickWindow
    bot.putSelectedItemRange = putSelectedItemRange
    bot.putAway = putAway
    return () => {
      if (bot.clickWindow === clickWindow) bot.clickWindow = original.clickWindow
      if (bot.putSelectedItemRange === putSelectedItemRange) bot.putSelectedItemRange = original.putSelectedItemRange
      if (bot.putAway === putAway) bot.putAway = original.putAway
    }
  }

  function observeServerInventory (operation, recipe, table) {
    if (typeof bot._client?.on !== 'function') throw error('authoritative craft server updates are unavailable')
    const ranges = new Map([[0, { start: 9, end: 45 }]])
    const shadow = new Map()
    const rawPlayerSlots = new Map()
    for (let slot = 9; slot < 45; slot++) {
      const value = bot.inventory.slots[slot]
      if (value) shadow.set(slot - 9, catalog.fromPrismarineItem(value))
    }
    let resultObserved = false
    let resultPresent = false
    let updateEpoch = -1
    let version = 0
    let invalid = false
    let cursorKnown = false
    let cursor = null
    let rawCursor
    let cursorEpoch = -1
    const slotVersions = new Map()
    const windowSlots = new Map()
    const resultWindows = new Set(table ? [] : [0])
    const expectedResult = catalog.fromPrismarineItem(new Item(recipe.result.id, recipe.result.count, recipe.result.metadata))
    const open = window => {
      // The final warehouse read also needs a player-slot range. Only actual
      // crafting windows may contribute independent result-slot evidence.
      if (Number.isInteger(window?.id) && Number.isInteger(window.inventoryStart) && Number.isInteger(window.inventoryEnd)) {
        ranges.set(window.id, { start: window.inventoryStart ?? 10, end: window.inventoryEnd ?? 46 })
        if (table && window.type?.startsWith('minecraft:crafting')) resultWindows.add(window.id)
        emitDebug('executor.window_opened', {
          windowId: window.id,
          windowType: window.type,
          inventoryStart: window.inventoryStart,
          inventoryEnd: window.inventoryEnd,
          craftingTable: Boolean(table)
        })
      }
    }
    const slot = (windowId, index, raw) => {
      const range = ranges.get(windowId)
      if (!range) return
      let value
      try { value = Item.fromNotch(raw) } catch { invalid = true; return }
      const slotKey = `${windowId}:${index}`
      const craftSlot = resultWindows.has(windowId) && index >= 0 && index < range.start
      const previous = craftSlot
        ? windowSlots.get(windowId)?.get(index)
        : (index >= range.start && index < range.end ? shadow.get(index - range.start) : null)
      const normalized = value && catalog.fromPrismarineItem(value)
      const changed = (!previous && normalized) || (previous && !normalized) ||
        (previous && normalized && (previous.itemKey !== normalized.itemKey || previous.amount !== normalized.amount))
      slotVersions.set(slotKey, (slotVersions.get(slotKey) || 0) + 1)
      if (craftSlot) {
        const slots = windowSlots.get(windowId) || new Map()
        if (normalized) slots.set(index, normalized)
        else slots.delete(index)
        windowSlots.set(windowId, slots)
      }
      if (index === 0 && resultWindows.has(windowId) && value) {
        resultPresent = true
        const normalized = catalog.fromPrismarineItem(value)
        if (normalized.itemKey === expectedResult.itemKey && value.count === recipe.result.count) resultObserved = true
      } else if (index === 0 && resultWindows.has(windowId)) {
        resultPresent = false
      }
      const inventorySlot = index >= range.start && index < range.end
      if (inventorySlot) {
        const playerSlot = index - range.start
        if (normalized) shadow.set(playerSlot, normalized)
        else shadow.delete(playerSlot)
        // A duplicate still supplies fresh evidence for this click, but only
        // a wire value change should restart the final stability timer.
        if (!rawPlayerSlots.has(playerSlot) || !isDeepStrictEqual(raw, rawPlayerSlots.get(playerSlot))) {
          try { rawPlayerSlots.set(playerSlot, deserialize(serialize(raw))) } catch { invalid = true; return }
          version++
        }
        updateEpoch = operation.clickEpoch
      }
      if (changed && (craftSlot || inventorySlot)) {
        emitDebug('executor.server_slot_update', {
          windowId,
          slot: index,
          area: craftSlot ? 'crafting' : 'inventory',
          item: itemSummary(normalized)
        })
      }
    }
    const onSlot = packet => slot(packet.windowId, packet.slot, packet.item)
    const markResultObserved = () => {
      // After bot.craft resolves, the loop's clicks have placed every trigger;
      // the server's last result-slot packet may have raced the final putAway
      // epoch, so post-loop confirmation trusts the completed call instead.
      resultObserved = true
      updateEpoch = operation.clickEpoch
    }
    const onContent = packet => {
      const values = packet.items ?? packet.slots
      if (Array.isArray(values)) values.forEach((value, index) => slot(packet.windowId ?? packet.containerId, index, value))
      const rawCursor = Object.hasOwn(packet, 'carriedItem') ? packet.carriedItem : packet.cursorItem
      if (Object.hasOwn(packet, 'carriedItem') || Object.hasOwn(packet, 'cursorItem')) setCursor(rawCursor)
    }
    const onPlayer = packet => slot(0, packet.slotId, packet.contents)
    const setCursor = raw => {
      if (raw === undefined) { invalid = true; return }
      try {
        cursor = Item.fromNotch(raw)
        if (!cursorKnown || !isDeepStrictEqual(raw, rawCursor)) {
          rawCursor = deserialize(serialize(raw))
          version++
        }
        cursorKnown = true
        cursorEpoch = operation.clickEpoch
        emitDebug('executor.server_cursor_update', { item: itemSummary(cursor && catalog.fromPrismarineItem(cursor)) })
      } catch { invalid = true }
    }
    const onCursor = packet => setCursor(Object.hasOwn(packet, 'contents') ? packet.contents :
      (Object.hasOwn(packet, 'item') ? packet.item : packet.carriedItem))
    const onLegacyCursor = packet => {
      if ((packet.windowId === -1 || packet.windowId === 255) && (packet.slot === -1 || packet.slot === 255)) setCursor(packet.item)
      else onSlot(packet)
    }
    const listeners = [['set_slot', onLegacyCursor], ['container_set_slot', onLegacyCursor], ['window_items', onContent],
      ['container_set_content', onContent], ['set_player_inventory', onPlayer], ['set_cursor_item', onCursor], ['container_set_cursor_item', onCursor]]
    bot.on('windowOpen', open)
    for (const [name, listener] of listeners) bot._client.on(name, listener)
    return {
      current: () => {
        const byKey = new Map()
        for (const entry of shadow.values()) {
          const previous = byKey.get(entry.itemKey)
          if (previous) previous.amount += entry.amount
          else byKey.set(entry.itemKey, { ...entry })
        }
        return {
          items: [...byKey.values()], resultObserved, resultPresent, updateEpoch, version, invalid,
          cursorKnown, cursor, cursorEpoch,
          slotVersion: (windowId, slot) => slotVersions.get(`${windowId}:${slot}`) || 0,
          windowSlot: (windowId, slot) => {
            const item = windowSlots.get(windowId)?.get(slot)
            return item ? { ...item } : null
          }
        }
      },
      waitForSlots: async (windowId, slots, baselines, check, message, expectedSlots = null, { emptyCursor = false } = {}) => {
        const expires = Date.now() + Math.max(1, Number(config?.craft?.confirmTimeoutMs) || 5000)
        while (true) {
          check()
          const ready = slots.every(slot => {
            if ((slotVersions.get(`${windowId}:${slot}`) || 0) <= (baselines.get(slot) || 0)) return false
            if (!expectedSlots) return true
            if (!expectedSlots.has(slot)) return true
            const expected = expectedSlots.get(slot)
            const current = windowSlots.get(windowId)?.get(slot)
            if (!expected) return !current
            return current?.itemKey === expected.itemKey && current.amount === expected.amount
          })
          if (ready && (!emptyCursor || (cursorKnown && !cursor))) return
          if (Date.now() >= expires) throw error(message, true)
          await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, expires - Date.now()))))
        }
      },
      markResultObserved,
      acceptSnapshot: serverSnapshot => {
        const window = serverSnapshot.container
        shadow.clear()
        rawPlayerSlots.clear()
        for (let index = window.inventoryStart; index < window.inventoryEnd; index++) {
          const value = window.slots[index]
          if (value) shadow.set(index - window.inventoryStart, catalog.fromPrismarineItem(value))
        }
        updateEpoch = operation.clickEpoch
        setCursor(Item.toNotch(null))
      },
      close: () => {
        bot.removeListener('windowOpen', open)
        for (const [name, listener] of listeners) bot._client.removeListener(name, listener)
      }
    }
  }

  async function confirmServerInventory (operation, evidence, expected, check, { requireEmptyResult = false, collectResultResidual } = {}) {
    const startedAt = performance.now()
    const confirmationMs = Math.max(1, Number(config?.craft?.confirmTimeoutMs) || 5000)
    const settleMs = Math.max(1, Number(config?.craft?.settleMs) || 150)
    const expires = Date.now() + confirmationMs
    let stableSince = null
    let lastVersion = -1
    while (true) {
      check()
      let current = evidence.current()
      if (requireEmptyResult && current.resultPresent && collectResultResidual) {
        await collectResultResidual()
        stableSince = null
        lastVersion = -1
        current = evidence.current()
      }
      const confirmed = !current.invalid && current.resultObserved && current.updateEpoch === operation.clickEpoch &&
        (!requireEmptyResult || !current.resultPresent) &&
        current.cursorKnown && !current.cursor && current.cursorEpoch === operation.clickEpoch &&
        sameAmounts(current.items, expected, entry => entry.itemKey) && sameAmounts(snapshot(), expected, entry => entry.itemKey)
      if (!confirmed || lastVersion !== current.version) stableSince = confirmed ? Date.now() : null
      lastVersion = current.version
      if (stableSince != null && Date.now() - stableSince >= settleMs) {
        current = evidence.current()
        emitDebug('executor.inventory_confirmed', {
          source: 'window_updates', elapsedMs: performance.now() - startedAt, settleMs,
          expected: amountSummary(expected),
          observed: amountSummary(snapshot()),
          serverObserved: amountSummary(current.items),
          resultPresent: current.resultPresent,
          cursor: itemSummary(current.cursor && catalog.fromPrismarineItem(current.cursor))
        })
        return
      }
      if (Date.now() >= expires) break
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, expires - Date.now()), settleMs)))
    }

    const current = evidence.current()
    if (!current.resultObserved) throw error('authoritative crafting result slot was not confirmed', true)
    if (requireEmptyResult && current.resultPresent) throw error('proportional craft result slot still contains an item', true)
    if (current.cursorKnown && current.cursor) throw error('server craft cursor still holds an item', true)
    const chests = warehouse?.db?.listChests?.() || []
    if (!chests.length) throw error('authoritative server craft inventory and cursor were not confirmed', true)
    if (bot.currentWindow) {
      try { bot.closeWindow(bot.currentWindow) } catch {}
    }
    let serverSnapshot
    emitDebug('executor.inventory_confirmation_fallback', { elapsedMs: performance.now() - startedAt,
      resultObserved: current.resultObserved, cursorKnown: current.cursorKnown, updateEpoch: current.updateEpoch, clickEpoch: operation.clickEpoch })
    try {
      serverSnapshot = await readServerContainer(warehouse, chests[0], catalog, bot, { validateOffhand: true })
    } catch (cause) {
      throw error('authoritative server craft inventory and cursor snapshot was not confirmed', true, cause)
    }
    check()
    const matched = sameAmounts(serverSnapshot.playerItems, expected, entry => entry.itemKey) &&
      sameAmounts(snapshot(), expected, entry => entry.itemKey)
    if (!matched) {
      emitDebug('executor.inventory_mismatch', {
        expected: amountSummary(expected),
        observed: amountSummary(snapshot()),
        serverObserved: amountSummary(serverSnapshot.playerItems),
        serverCursor: itemSummary(evidence.current().cursor && catalog.fromPrismarineItem(evidence.current().cursor)),
        resultPresent: evidence.current().resultPresent
      })
      throw error('authoritative server craft inventory snapshot does not match the expected output', true)
    }
    evidence.acceptSnapshot(serverSnapshot)
    emitDebug('executor.inventory_confirmed', {
      source: 'container_snapshot', elapsedMs: performance.now() - startedAt, settleMs,
      expected: amountSummary(expected),
      observed: amountSummary(snapshot()),
      serverObserved: amountSummary(serverSnapshot.playerItems),
      resultPresent: evidence.current().resultPresent,
      cursor: itemSummary(evidence.current().cursor && catalog.fromPrismarineItem(evidence.current().cursor))
    })

    const fallbackExpires = Date.now() + settleMs
    while (true) {
      check()
      const latest = evidence.current()
      if (latest.invalid || !latest.resultObserved || !latest.cursorKnown || latest.cursor ||
        (requireEmptyResult && latest.resultPresent) ||
        !sameAmounts(latest.items, expected, entry => entry.itemKey) ||
        !sameAmounts(snapshot(), expected, entry => entry.itemKey)) {
        throw error('server craft inventory or cursor changed after the final snapshot', true)
      }
      if (Date.now() >= fallbackExpires) return
      await new Promise(resolve => setTimeout(resolve, Math.min(25, Math.max(1, fallbackExpires - Date.now()))))
    }
  }

  function ensureBaseline (declared) {
    if (bot.currentWindow || bot.inventory.selectedItem || bot.inventory.slots?.slice(0, 5).some(Boolean)) {
      throw error('craft requires a closed window, empty cursor and empty crafting grid', true)
    }
    const before = snapshot()
    if (!sameAmounts(before, declared.inputs, entry => entry.itemId)) {
      throw error('craft inventory must contain exactly the one-trigger inputs; historical inventory is not allowed', true)
    }
    return before
  }

  function configuredTable () {
    const position = config?.craft?.table
    if (!position || !['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]))) throw error('crafting table is not configured')
    return new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
  }

  function tableSearchOrigin () {
    if (configuredTable) {
      try { return configuredTable() } catch { /* fall through to auto discovery */ }
    }
    const position = warehouse?.homePosition || bot.entity?.position
    if (!position || !['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]))) {
      throw error('crafting table autodiscovery has no scan origin (no bot position)')
    }
    return new Vec3(Math.floor(position.x), Math.floor(position.y), Math.floor(position.z))
  }

  // Automatic discovery: scan loaded chunks around the warehouse for crafting
  // tables, then walk to the nearest reachable one. A configured coordinate
  // (if any) is tried first and autodiscovery is the fallback; the recovery
  // journal never depends on which table was used — every craft step re-reads
  // server container evidence before settling accounts.
  function discoverTablePositions (origin, radius) {
    if (typeof bot.findBlocks !== 'function') {
      throw error('crafting table autodiscovery is unavailable (no findBlocks)')
    }
    const positions = bot.findBlocks({
      matching: block => block?.name === 'crafting_table',
      maxDistance: Math.max(1, radius || 64),
      count: 64
    })
    const unique = []
    const seen = new Set()
    for (const position of positions) {
      const key = `${position.x},${position.y},${position.z}`
      if (seen.has(key)) continue
      seen.add(key)
      const block = bot.blockAt(position)
      if (block?.name === 'crafting_table') unique.push(new Vec3(position.x, position.y, position.z))
    }
    unique.sort((a, b) => a.distanceTo(origin) - b.distanceTo(origin))
    return unique
  }

  async function resolveTable (check) {
    if (typeof warehouse?.gotoNear !== 'function') throw error('Warehouse.gotoNear is required for table navigation')
    const candidates = []
    if (config?.craft?.table && ['x', 'y', 'z'].every(axis => Number.isFinite(config.craft.table[axis]))) {
      candidates.push(configuredTable())
    }
    const origin = tableSearchOrigin()
    for (const position of discoverTablePositions(origin, config?.craft?.tableSearchRadius)) {
      if (!candidates.some(candidate => candidate.equals(position))) candidates.push(position)
    }
    if (!candidates.length) {
      throw error('no reachable crafting table: none configured and none discovered nearby', true)
    }
    let lastError = null
    for (const position of candidates) {
      check()
      emitDebug('executor.table_candidate_start', { position: { x: position.x, y: position.y, z: position.z }, candidateCount: candidates.length })
      const startedAt = performance.now()
      try {
        // Await the original navigation promise even after abort. Releasing the
        // lock early would allow a late path operation to overlap the next task.
        await warehouse.gotoNear(position.x, position.y, position.z)
        check()
        const block = validateArrival(position)
        emitDebug('executor.table_candidate_reached', { position: { x: position.x, y: position.y, z: position.z }, elapsedMs: performance.now() - startedAt })
        return block
      } catch (navigationError) {
        emitDebug('executor.table_candidate_failure', { position: { x: position.x, y: position.y, z: position.z },
          elapsedMs: performance.now() - startedAt, message: navigationError?.message || String(navigationError) })
        lastError = navigationError
      }
    }
    throw error(`no reachable crafting table among ${candidates.length} candidate(s): ${lastError?.message || 'navigation failed'}`, true)
  }

  function validateArrival (position, station = 'crafting_table') {
    const block = bot.blockAt(position)
    if (block?.name !== station || !block.position || !['x', 'y', 'z'].every(axis => block.position[axis] === position[axis])) {
      throw error(station + ' block is missing or changed')
    }
    const feet = bot.entity?.position
    if (!feet || !['x', 'y', 'z'].every(axis => Number.isFinite(feet[axis]))) throw error('cannot confirm crafting table arrival')
    const eye = new Vec3(feet.x, feet.y + Number(bot.entity.height || 1.8) * 0.9, feet.z)
    if (eye.distanceTo(position.offset(0.5, 0.5, 0.5)) > 4.5) throw error(station + ' remains out of reach after navigation')
    return block
  }

  async function cutStone (step, triggers, declared, operation, check) {
    const click = createConfirmedWindowClicker(bot, catalog, config, emitDebug, { allowStonecutter: true, resyncInvalidatedConfirmation: true })
    if (!click || declared.inputs.length !== 1 || step.inputs[0].count !== 1) throw error('切石机需要单一原料和服务器窗口确认。')
    const input = step.inputs[0].names[0]
    const output = catalog.fromPrismarineItem(new Item(declared.result.type, step.result.count, declared.result.metadata))
    const key = item => catalog.fromPrismarineItem(item).itemKey
    let window
    let last
    for (const pos of bot._stonecutter.positions(true)) {
      check()
      try {
        await warehouse.gotoNear(pos.x, pos.y, pos.z)
        check()
        const block = validateArrival(pos, 'stonecutter')
        window = await openCraftingWindow(block, check, 'stonecutter')
        break
      } catch (cause) {
        check()
        if (bot.currentWindow) throw cause
        last = cause
      }
    }
    if (!window) throw error('仓库附近没有可到达并打开的切石机。' + (last?.message || ''))
    operation.window = window
    if (!window || window.inventoryStart !== 2 || window.slots.length !== 38 || window.selectedItem || window.slots[0] || window.slots[1]) {
      throw error('切石机初始槽位与预期不符。', true)
    }
    const { selectPreview, verifyCut } = require('./stonecutter')
    let remaining = triggers
    while (remaining > 0) {
      check()
      const source = window.slots.findIndex((item, slot) => slot >= 2 && item?.type === declared.inputs[0].type)
      if (source < 0 || window.slots[source].count > remaining) throw error('切石原料与分批计划不符。', true)
      const inputKey = key(window.slots[source])
      const buttons = bot._stonecutter.buttons(input, step.result.name, step.result.count)
      await click(window, source, 0, 0, check)
      await click(window, 0, 0, 0, check)
      let select = true
      do {
        if (select || !window.slots[1]) {
          await selectPreview({ bot, window, click, check, key, inputKey, outputKey: output.itemKey,
            count: step.result.count, buttons, debug: emitDebug })
          select = false
        }
        check()
        const result = window.slots[1]
        if (bot.currentWindow !== window || window.selectedItem || !window.slots[0] || key(window.slots[0]) !== inputKey ||
            !result || key(result) !== output.itemKey || result.count !== step.result.count) throw error('切石机窗口或预览在取出前发生变化。', true)
        const before = window.slots.slice()
        operation.craftStarted = true
        await click(window, 1, 0, 1, check, (slots, carried) =>
          verifyCut(before, slots, carried, inputKey, output.itemKey, step.result.count, key))
        remaining -= before[0].count - (window.slots[0]?.count || 0)
      } while (window.slots[0])
    }
    if (!await click.close(window)) throw error('服务器尚未确认切石成品进入背包。', true)
    operation.window = null
    const after = snapshot()
    if (!sameAmounts(after, [{ ...output, amount: step.result.count * triggers }], entry => entry.itemKey)) {
      throw error('切石成品数量与库存证据不一致。', true)
    }
    return after
  }

  async function execute ({ step, triggers = 1, signal, deadline, operationId, stepId } = {}) {
    if (active) throw error('inventory executor is busy')
    const operation = { reason: null, craftStarted: false, before: null, clickEpoch: 0, operationId, stepId,
      startedAt: performance.now(), phase: 'preflight', path: 'preflight', status: 'failed',
      clicks: emptyClicks(), phaseElapsedMs: {}, completedWaves: 0, completedTriggers: 0 }
    active = operation
    let timer
    let restoreFence
    let restoreMovement
    let evidence
    const onAbort = () => cancel(signal.reason || 'craft cancelled')
    const onWindow = window => { if (operation.reason) stop(window) }
    const expires = deadline ?? (Date.now() + (Number(config?.craft?.timeoutMs) || 1200000))
    const check = () => {
      if (!operation.reason && Date.now() >= expires) operation.reason = error('craft deadline timeout')
      if (operation.reason) throw operation.reason
    }
    try {
      if (!Number.isFinite(expires)) throw error('invalid craft deadline')
      if (signal?.aborted) throw error(String(signal.reason?.message || signal.reason || 'craft cancelled'))
      check()
      signal?.addEventListener('abort', onAbort, { once: true })
      bot.on?.('windowOpen', onWindow)
      timer = setTimeout(() => cancel('craft deadline timeout'), Math.min(expires - Date.now(), 2147483647))
      const declared = batchDeclaration(step, triggers)
      operation.before = ensureBaseline(declared)
      restoreMovement = installMovementFence(check)
      // Consolidate only craft inputs in the player's inventory before opening
      // the table. This frees no warehouse state and preserves item totals,
      // while turning fragmented stacks into whole-stack wave sources.
      const compacted = await measurePhase('compaction', () => compactInventoryStacks(bot.inventory, check))
      emitDebug('executor.compaction_summary', { moves: compacted.moves, changed: compacted.changed, skipped: Boolean(compacted.skipped) })
      if (step.recipeId?.startsWith('stonecutting/')) {
        operation.path = 'stonecutter'
        const produced = await cutStone(step, triggers, declared, operation, check)
        operation.status = 'complete'
        operation.completedTriggers = triggers
        return { before: operation.before, after: produced, consumed: operation.before, produced }
      }
      let table
      if (step.requiresTable) {
        table = await measurePhase('table_navigation', () => resolveTable(check))
      }
      const before = ensureBaseline(declared)
      if (!sameAmounts(before, operation.before, entry => entry.itemKey)) throw error('inventory changed before crafting', true)
      const { recipe, expected } = selectRecipe(step, declared, table, bot.inventory.items())
      const batchExpected = expected.map(item => ({ ...item, amount: item.amount * triggers }))
      operation.expected = batchExpected
      emitDebug('executor.start', {
        result: `minecraft:${step.result.name}`,
        triggers,
        requiresTable: step.requiresTable,
        recipeType: recipe.type || null,
        inputs: amountSummary(before),
        expected: amountSummary(batchExpected)
      })
      check()
      evidence = observeServerInventory(operation, recipe, table)
      restoreFence = installCraftFence(operation, check)
      // Mineflayer has no abortable craft API. Cancellation requests stop/close
      // immediately, but this await must drain before finally releases busy.
      // A permanently pending craft intentionally keeps this executor busy.
      // Fill the 2x2 or 3x3 grid proportionally and take the result once when
      // the concrete input stacks can satisfy every grid cell. If a batch is
      // split across undersized stacks, retain Mineflayer's safe fallback.
      const craftWindowModel = table ? bot.currentWindow : bot.inventory
      operation.path = 'proportional'
      const proportional = await craftProportionally(recipe, triggers, table, check, evidence)
      if (!proportional) {
        if (triggers > 1 && typeof craftWindowModel?.findInventoryItem === 'function') {
          throw error('multi-trigger craft could not be staged as a confirmed grid wave', true)
        }
        operation.craftStarted = true
        operation.path = 'native'
        await measurePhase('native_craft', () => bot.craft(recipe, triggers, table))
      }
      check()
      // The proportional path must receive a real result-slot packet. The
      // native fallback uses Mineflayer's completed call as its existing
      // compatibility signal.
      if (!proportional) evidence.markResultObserved()
      await measurePhase('final_confirmation', () => confirmServerInventory(operation, evidence, batchExpected, check, {
        requireEmptyResult: Boolean(proportional),
        collectResultResidual: proportional?.collectResultResidual
      }))
      if (proportional?.window && bot.currentWindow === proportional.window) bot.closeWindow(proportional.window)
      const after = snapshot()
      if (!sameAmounts(after, batchExpected, entry => entry.itemKey)) throw error('unexpected physical craft inventory delta', true)
      if (bot.currentWindow || bot.inventory.selectedItem || bot.inventory.slots?.slice(0, 5).some(Boolean)) {
        throw error('craft left an open window, cursor item or crafting-grid residue', true)
      }
      emitDebug('executor.complete', {
        consumed: amountSummary(before),
        produced: amountSummary(after),
        triggers
      })
      operation.status = 'complete'
      operation.completedTriggers = triggers
      // These are gross input/output movements, including returned containers.
      // Every item in before was an input and every item in after is an output.
      return { before, after, consumed: before, produced: after }
    } catch (cause) {
      const rejection = operation.reason || cause
      const failure = rejection instanceof Error ? rejection : error(String(rejection || 'craft failed'))
      const serverEvidence = evidence?.current()
      let snapshotError = null
      if (operation.craftStarted || failure.recoveryRequired) {
        stop()
        await Promise.all(operation.closings || [])
        failure.recoveryRequired = true
        failure.before = operation.before
        try {
          failure.after = snapshot()
          // A mid-batch failure with both boundary snapshots captured is a
          // provable partial conversion: consumed = before minus what remains,
          // produced = what the batch actually created. The controller settles
          // it immediately instead of leaving a recovery journal.
          const consumedTotals = new Map()
          for (const item of operation.before || []) {
            const remains = (failure.after || []).find(entry => entry.itemKey === item.itemKey)
            const remaining = Math.max(0, item.amount - (remains?.amount || 0))
            if (remaining > 0) consumedTotals.set(item.itemKey, { ...item, amount: remaining })
          }
          const producedTotals = new Map()
          for (const item of failure.after || []) {
            const preExisting = (operation.before || []).find(entry => entry.itemKey === item.itemKey)
            const net = item.amount - (preExisting?.amount || 0)
            if (net > 0) producedTotals.set(item.itemKey, { ...item, amount: net })
          }
          failure.consumed = [...consumedTotals.values()]
          failure.produced = [...producedTotals.values()]
          if (failure.consumed.length || failure.produced.length) failure.partial = true
        } catch (cause) { snapshotError = cause }
      }
      emitDebug('executor.failure', {
        message: failure.message,
        recoveryRequired: Boolean(failure.recoveryRequired),
        partial: Boolean(failure.partial),
        expected: amountSummary(operation.expected),
        before: amountSummary(operation.before),
        observedInventory: amountSummary(failure.after || serverEvidence?.items || []),
        consumed: amountSummary(failure.consumed),
        produced: amountSummary(failure.produced),
        serverCursor: itemSummary(serverEvidence?.cursor && catalog.fromPrismarineItem(serverEvidence.cursor)),
        localCursor: itemSummary(bot.inventory.selectedItem && catalog.fromPrismarineItem(bot.inventory.selectedItem)),
        resultPresent: serverEvidence?.resultPresent ?? null,
        snapshotError: snapshotError?.message || null
      })
      throw failure
    } finally {
      clearTimeout(timer)
      restoreFence?.()
      restoreMovement?.()
      evidence?.close()
      signal?.removeEventListener('abort', onAbort)
      bot.removeListener?.('windowOpen', onWindow)
      emitDebug('executor.timing_summary', { status: operation.status, path: operation.path,
        elapsedMs: performance.now() - operation.startedAt, clicks: operation.clicks,
        phaseElapsedMs: operation.phaseElapsedMs, completedWaves: operation.completedWaves, completedTriggers: operation.completedTriggers })
      active = null
    }
  }

  return { execute, preview, prepareInputs, collectNonBackpackResidue, supportsConfirmedClicks: () => Boolean(confirmedClick),
    cancel, compactInventoryStacks, setCatalog, isBusy: () => active !== null }
}

module.exports = { createInventoryExecutor }
