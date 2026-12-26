'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Vec3 = require('vec3')
const registry = require('minecraft-data')('1.21.11')
const Item = require('prismarine-item')(registry)
const windows = require('prismarine-windows')(registry.version.minecraftVersion)
const Recipe = require('prismarine-recipe')(registry).Recipe
const ItemCatalog = require('../../src/itemCatalog')
const { createInventoryExecutor } = require('../../src/craft/inventory-executor')
const { createConfirmedWindowClicker } = require('../../src/craft/confirmed-window')

function copy (value, count = value?.count) {
  if (!value || !count) return null
  const result = new Item(value.type, count, value.metadata, value.nbt)
  result.components = structuredClone(value.components)
  result.removedComponents = structuredClone(value.removedComponents)
  return result
}

for (const version of ['1.17.1', '1.20.4', '1.21.4', '1.21.5', '1.21.11']) {
  test(`confirmed craft clicks serialize an empty cursor on ${version}`, async () => {
    const data = require('minecraft-data')(version)
    const VersionItem = require('prismarine-item')(data)
    const window = require('prismarine-windows')(version).createWindow(0, 'minecraft:inventory', 'Inventory')
    const value = new VersionItem(data.itemsByName.stick.id, 1)
    window.updateSlot(9, value)
    const client = new EventEmitter()
    const serializer = require('minecraft-protocol').createSerializer({ state: 'play', version })
    client.write = (name, params) => {
      assert.ok(serializer.createPacketBuffer({ name, params }).length)
      const slots = window.slots.map((entry, slot) => VersionItem.toNotch(slot === 9 ? null : entry))
      client.emit('window_items', { windowId: 0, stateId: 1, items: slots, carriedItem: VersionItem.toNotch(value) })
    }
    const catalog = new ItemCatalog(version, {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
    const bot = { registry: data, supportFeature: data.supportFeature, inventory: window, _client: client }
    const click = createConfirmedWindowClicker(bot, catalog, {})
    await click(window, 9, 0, 0, () => {})
    assert.equal(window.slots[9], null)
    assert.equal(window.selectedItem.count, 1)
  })
}

test('confirmed click wakes immediately when the authoritative menu arrives', async () => {
  const window = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const value = new Item(registry.itemsByName.stick.id, 1)
  window.updateSlot(9, value)
  const client = new EventEmitter()
  client.write = () => {}
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const bot = { registry, supportFeature: () => true, inventory: window, _client: client }
  const click = createConfirmedWindowClicker(bot, catalog, { craft: { confirmTimeoutMs: 1000 } })
  const realSetTimeout = global.setTimeout
  const realClearTimeout = global.clearTimeout
  let pollScheduled = false
  let releasePoll
  global.setTimeout = (callback, delay, ...args) => {
    if (delay === 5) {
      pollScheduled = true
      releasePoll = () => callback(...args)
      return { heldPoll: true }
    }
    return realSetTimeout(callback, delay, ...args)
  }
  global.clearTimeout = timer => {
    if (!timer?.heldPoll) realClearTimeout(timer)
  }

  try {
    let settled = false
    const pending = click(window, 9, 0, 0, () => {}).then(() => { settled = true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(pollScheduled, true, 'the click is waiting for its current polling timer')
    const slots = window.slots.map((item, slot) => Item.toNotch(slot === 9 ? null : item))
    client.emit('window_items', { windowId: 0, stateId: 1, items: slots, carriedItem: Item.toNotch(value) })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(settled, true, 'authoritative confirmation should wake the pending click')
    await pending
  } finally {
    if (releasePoll) releasePoll()
    global.setTimeout = realSetTimeout
    global.clearTimeout = realClearTimeout
  }
})

test('confirmed container click keeps authoritative transfer when the server closes the menu', async () => {
  const container = windows.createWindow(5, 'minecraft:generic_9x3', 'Barrel')
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const value = new Item(registry.itemsByName.stick.id, 1)
  container.updateSlot(27, value)
  const client = new EventEmitter()
  const bot = {
    registry,
    supportFeature: () => true,
    inventory,
    currentWindow: container,
    _client: client
  }
  client.write = () => {}
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const click = createConfirmedWindowClicker(bot, catalog, { craft: { confirmTimeoutMs: 1000 } }, undefined, { allowContainer: true })
  client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    container.updateSlot(27, null)
    container.updateSlot(0, value)
    client.emit('window_items', {
      windowId: container.id,
      stateId: 1,
      items: container.slots.map(Item.toNotch),
      carriedItem: Item.toNotch(null)
    })
    bot.currentWindow = null
  }
  await click(container, 27, 0, 1, () => {}, (slots, cursor) => !slots[27] && slots[0] && !cursor)
  assert.equal(container.slots[0].name, 'stick')
  assert.deepEqual(bot.inventory.items(), [])
})

test('confirmed container clicks validate slot zero as container content', async () => {
  const container = windows.createWindow(5, 'minecraft:generic_9x3', 'Barrel')
  const inventory = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const value = new Item(registry.itemsByName.stick.id, 1)
  container.updateSlot(0, value)
  const client = new EventEmitter()
  const bot = {
    registry,
    supportFeature: () => true,
    inventory,
    currentWindow: container,
    _client: client
  }
  client.write = () => {}
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const click = createConfirmedWindowClicker(
    bot,
    catalog,
    { craft: { confirmTimeoutMs: 20 } },
    undefined,
    { allowContainer: true }
  )
  client.write = (name, packet) => {
    assert.equal(name, 'window_click')
    client.emit('window_items', {
      windowId: container.id,
      stateId: 1,
      items: container.slots.map(Item.toNotch),
      carriedItem: Item.toNotch(value)
    })
  }

  await assert.rejects(
    click(container, 0, 0, 0, () => {}),
    error => error.recoveryRequired === true
  )
})

// Keep server slots and cursor separate from Mineflayer's predictions. Correct
// modern clicks normally receive only result-slot updates; a mismatched stateId
// requests the full menu state, including its authoritative carried item.
function serverFixture (target, triggers, options = {}) {
  const recipe = Recipe.find(registry.itemsByName[target].id).find(value => {
    const ids = (value.inShape?.flat() || value.ingredients).filter(entry => entry.id >= 0).map(entry => entry.id)
    return (target !== 'sugar' || ids.includes(registry.itemsByName.honey_bottle.id)) &&
      !ids.some(id => registry.items[id].name.endsWith('_planks') && registry.items[id].name !== 'crimson_planks')
  })
  assert.ok(recipe)
  const width = recipe.requiresTable ? 3 : 2
  const cells = recipe.inShape
    ? recipe.inShape.flatMap((row, y) => row.flatMap((value, x) => value.id >= 0 ? [{ slot: 1 + x + width * y, id: value.id }] : []))
    : recipe.ingredients.map((value, index) => ({ slot: width * width - index, id: value.id }))
  // A declared mix supplies per-trigger cell counts per material instead of
  // the recipe's own single ingredient (4 oak and 4 spruce planks for a chest).
  const counts = options.materials
    ? new Map(options.materials.map(material => [registry.itemsByName[material.name].id, material.count]))
    : new Map()
  if (!options.materials) for (const cell of cells) counts.set(cell.id, (counts.get(cell.id) || 0) + 1)
  const step = { requiresTable: recipe.requiresTable, result: { name: target, count: recipe.result.count },
    inputs: [...counts].map(([id, count]) => ({ names: [registry.items[id].name], count })) }
  const bot = new EventEmitter()
  Object.assign(bot, { registry, version: registry.version.minecraftVersion, supportFeature: registry.supportFeature,
    _client: new EventEmitter(), entity: { position: new Vec3(10, 64, 9), height: 1.8 },
    pathfinder: { stop () {} }, clearControlStates () {} })
  bot._client.write = () => {}
  require('mineflayer/lib/plugins/inventory')(bot, { hideErrors: true })
  require('mineflayer/lib/plugins/craft')(bot)
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  let nextSlot = 9
  for (const [id, count] of counts) {
    let remaining = count * triggers
    while (remaining) {
      const stack = new Item(id, Math.min(remaining, registry.items[id].stackSize))
      if (options.components) stack.components = [{ type: 'custom_name', data: 'preserve input identity' }]
      player.updateSlot(nextSlot, stack)
      bot.inventory.updateSlot(nextSlot++, copy(stack))
      remaining -= stack.count
    }
  }
  let menu = player
  let stateId = 0
  let inFlight = 0
  let shifts = 0
  const closedWindows = []
  let initialContents
  const clicks = []
  const timers = new Set()
  const events = []
  const schedule = (fn, delay = 1) => {
    const timer = setTimeout(() => { timers.delete(timer); fn() }, delay)
    timers.add(timer)
  }
  const content = () => ({ windowId: menu.id, stateId: ++stateId,
    items: menu.slots.map(value => Item.toNotch(copy(value))), carriedItem: Item.toNotch(copy(menu.selectedItem)) })
  // Vanilla tag rule: with taggedPlanks a plank cell of the recipe accepts any
  // plank material; every other cell must hold exactly the recipe ingredient.
  const accepts = (cell, value) => Boolean(value) && (options.taggedPlanks && registry.items[cell.id].name.endsWith('_planks')
    ? /^[a-z0-9_]+_planks$/.test(registry.items[value.type]?.name || '')
    : value.type === cell.id)
  const matches = () => cells.every(cell => accepts(cell, menu.slots[cell.slot])) &&
    menu.slots.slice(1, width * width + 1).every((value, index) => !value || cells.some(cell => cell.slot === index + 1))
  const result = () => menu.updateSlot(0, matches() ? new Item(recipe.result.id, recipe.result.count) : null)
  const add = value => {
    let remaining = value.count
    for (let slot = menu.inventoryStart; slot < menu.inventoryEnd && remaining; slot++) {
      const current = menu.slots[slot]
      if (!current || !Item.equal(current, value, false)) continue
      const moved = Math.min(current.stackSize - current.count, remaining)
      current.count += moved
      remaining -= moved
    }
    for (let slot = menu.inventoryStart; slot < menu.inventoryEnd && remaining; slot++) {
      if (menu.slots[slot]) continue
      const moved = Math.min(value.stackSize, remaining)
      menu.updateSlot(slot, copy(value, moved))
      remaining -= moved
    }
    assert.equal(remaining, 0, 'server ran out of output slots')
  }
  const craftOnce = () => {
    for (const cell of cells) {
      const value = menu.slots[cell.slot]
      menu.updateSlot(cell.slot, copy(value, value.count - 1))
    }
    for (const cell of cells) {
      const name = registry.items[cell.id].name
      const returned = name === 'honey_bottle' ? 'glass_bottle' : name.endsWith('_bucket') ? 'bucket' : null
      if (!returned) continue
      const remainder = new Item(registry.itemsByName[returned].id, 1)
      if (!menu.slots[cell.slot]) menu.updateSlot(cell.slot, remainder)
      else add(remainder)
    }
    result()
  }
  bot._client.write = (name, packet) => {
    if (name === 'close_window') {
      closedWindows.push(packet.windowId)
      if (options.ignoreClose) return
      const close = () => {
        for (let slot = 1; slot <= width * width; slot++) {
          const value = menu.slots[slot]
          if (value) { menu.updateSlot(slot, null); add(value) }
        }
        if (menu.selectedItem) { add(menu.selectedItem); menu.selectedItem = null }
        if (menu !== player) {
          for (let slot = menu.inventoryStart; slot < menu.inventoryEnd; slot++) player.updateSlot(slot - 1, copy(menu.slots[slot]))
        }
        menu = player
        menu.updateSlot(0, null)
        if (options.sparseClose) {
          menu.slots.forEach((value, slot) => bot._client.emit('set_slot', { windowId: 0, slot, item: Item.toNotch(value) }))
          bot._client.emit('set_cursor_item', { contents: Item.toNotch(null) })
        }
      }
      if (inFlight) schedule(close, (options.delayMs || 1) + 2)
      else close()
      return
    }
    if (name !== 'window_click') return
    clicks.push({
      ...packet,
      grid: menu.slots.slice(1, 1 + width * width).map(value => copy(value)),
      cursor: copy(menu.selectedItem)
    })
    if (packet.slot >= 0) assert.equal(inFlight, 0, 'another material click was sent before the previous server response')
    inFlight++
    if (packet.slot === 0 && packet.mode === 1 && options.replayOldShift) {
      initialContents ??= content()
      schedule(() => bot._client.emit('window_items', initialContents))
    }
    const apply = () => {
      inFlight--
      if (packet.slot === 0 && packet.mode === 1) {
        assert.ok(matches(), 'shift-click reached an incomplete server recipe')
        assert.equal(menu.selectedItem, null)
        shifts++
        while (matches()) {
          add(new Item(recipe.result.id, recipe.result.count))
          craftOnce()
        }
        if (options.wrongRetained && shifts === 1) {
          const slot = cells.find(cell => registry.items[cell.id].name === 'hopper').slot
          menu.updateSlot(slot, copy(menu.slots[slot], menu.slots[slot].count + 1))
        }
        if (options.wrongResidual) menu.updateSlot(0, new Item(registry.itemsByName.crimson_button.id, 1))
        if (options.missingOutput && (!options.missingOutputAt || shifts === options.missingOutputAt)) {
          const slot = menu.slots.findIndex((value, index) => index >= menu.inventoryStart && value?.type === recipe.result.id)
          menu.updateSlot(slot, copy(menu.slots[slot], menu.slots[slot].count - 1))
        }
      } else if (packet.slot === 0 && menu.slots[0]) {
        assert.notEqual(registry.items[menu.slots[0].type].name, 'crimson_button', 'executor collected an unrelated button')
        menu.selectedItem = copy(menu.slots[0])
        craftOnce()
      } else if (packet.slot >= 0) {
        // The independent server applies the click to its own menu, never the
        // client's changedSlots. Preserve modern components through splits.
        const identity = copy(menu.selectedItem || menu.slots[packet.slot])
        menu.acceptClick({ ...packet, item: menu.slots[packet.slot] })
        for (const value of [menu.selectedItem, menu.slots[packet.slot]]) {
          if (value && identity?.type === value.type) {
            value.components = structuredClone(identity.components)
            value.removedComponents = structuredClone(identity.removedComponents)
          }
        }
        result()
      }
      if (options.noConfirmation) return
      if (packet.stateId !== stateId) {
        const snapshot = content()
        bot._client.emit('window_items', snapshot)
        if (options.duplicateSnapshots) schedule(() => bot._client.emit('window_items', snapshot))
      } else {
        bot._client.emit('set_slot', { windowId: menu.id, stateId: ++stateId, slot: 0, item: Item.toNotch(menu.slots[0]) })
      }
    }
    schedule(apply, (options.delayMs || 1) + (packet.slot < 0 ? 3 : 0))
  }
  const table = { name: 'crafting_table', position: new Vec3(10, 64, 10) }
  bot.blockAt = () => table
  bot.findBlocks = () => [table.position]
  let openAttempts = 0
  bot.activateBlock = async () => {
    if (++openAttempts <= (options.ignoreOpens || 0)) return
    menu = windows.createWindow(3, 'minecraft:crafting', 'Crafting')
    for (let slot = 9; slot < 45; slot++) menu.updateSlot(slot + 1, copy(player.slots[slot]))
    bot.currentWindow = windows.createWindow(3, 'minecraft:crafting', 'Crafting')
    const finish = () => {
      initialContents = content()
      bot._client.emit('window_items', initialContents)
      bot.emit('windowOpen', bot.currentWindow)
    }
    if (options.delayedOpen) schedule(finish, 20)
    else finish()
  }
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const config = { craft: { table: { x: 10, y: 64, z: 10 }, confirmTimeoutMs: options.delayMs ? 2000 : 500, settleMs: 5, timeoutMs: 30000 } }
  const executor = createInventoryExecutor(bot, catalog, config, { gotoNear: async () => {} }, (event, details) => events.push({ event, details }))
  const totals = () => catalog.aggregatePrismarineItems(player.slots.slice(9, 45).filter(Boolean)).map(value => [value.itemId, value.amount]).sort()
  return { bot, player, config, executor, step, clicks, events, totals, closedWindows, get shifts () { return shifts },
    get openAttempts () { return openAttempts },
    splitVariantInput () {
      const a = copy(player.slots[9], Math.floor(triggers / 2))
      const b = copy(player.slots[9], triggers - a.count)
      b.components = [{ type: 'custom_name', data: 'different hopper identity' }]
      for (const window of [player, bot.inventory]) {
        window.updateSlot(9, copy(a))
        window.updateSlot(44, copy(b))
      }
    },
    splitInput () {
      const value = copy(player.slots[9], 32)
      player.updateSlot(9, copy(value))
      player.updateSlot(44, copy(value))
      bot.inventory.updateSlot(9, copy(value))
      bot.inventory.updateSlot(44, copy(value))
    },
    close: () => { for (const timer of timers) clearTimeout(timer) } }
}

test('confirmed hopper minecarts stage reusable hoppers once and keep every result shift', async t => {
  const f = serverFixture('hopper_minecart', 24, { components: true, duplicateSnapshots: true, replayOldShift: true })
  t.after(f.close)
  const result = await f.executor.execute({ step: f.step, triggers: 24 })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:hopper_minecart', 24]])
  assert.deepEqual(f.totals(), [['minecraft:hopper_minecart', 24]])
  const shifts = f.clicks.filter(click => click.slot === 0 && click.mode === 1)
  assert.equal(shifts.length, 24)
  assert.deepEqual(shifts.map(click => click.grid.find(value => value?.name === 'hopper')?.count), Array.from({ length: 24 }, (_, i) => 24 - i))
  assert.equal(f.clicks.filter(click => click.slot >= 0).length, 74)
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(f.bot.inventory.selectedItem, null)
})

for (const triggers of [20, 34, 32]) {
  test(`retained hopper batch of ${triggers} needs only ${3 * triggers + 2} material/result clicks`, async t => {
    const f = serverFixture('hopper_minecart', triggers)
    t.after(f.close)
    await f.executor.execute({ step: f.step, triggers })
    assert.deepEqual(f.totals(), [['minecraft:hopper_minecart', triggers]])
    assert.equal(f.shifts, triggers)
    assert.equal(f.clicks.filter(click => click.slot >= 0).length, 3 * triggers + 2)
  })
}

for (const failure of ['wrongRetained', 'missingOutput']) {
  test(`retained hopper wave rejects ${failure} before staging the next minecart`, async t => {
    const f = serverFixture('hopper_minecart', 24, { [failure]: true })
    t.after(f.close)
    await assert.rejects(f.executor.execute({ step: f.step, triggers: 24 }), error => error.recoveryRequired)
    assert.equal(f.shifts, 1)
    const firstShift = f.clicks.findIndex(click => click.slot === 0 && click.mode === 1)
    assert.ok(f.clicks.slice(firstShift + 1).every(click => click.slot < 0))
  })
}

test('mixed hopper identities use the original single-trigger staging', async t => {
  const f = serverFixture('hopper_minecart', 24)
  t.after(f.close)
  f.splitVariantInput()
  const result = await f.executor.execute({ step: f.step, triggers: 24 })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:hopper_minecart', 24]])
  const shifts = f.clicks.filter(click => click.slot === 0 && click.mode === 1)
  assert.ok(shifts.every(click => click.grid.find(value => value?.name === 'hopper')?.count === 1))
})

test('cancelling a retained hopper batch returns all remaining grid materials', async t => {
  const f = serverFixture('hopper_minecart', 24)
  t.after(f.close)
  const abort = new AbortController()
  f.bot._client.on('window_items', packet => {
    if (packet.items.slice(9, 45).some(value => Item.fromNotch(value)?.name === 'hopper_minecart')) abort.abort(new Error('cancel retained batch'))
  })
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 24, signal: abort.signal }), /cancel retained batch/)
  assert.equal(f.shifts, 1)
  assert.deepEqual(f.totals(), [['minecraft:hopper', 23], ['minecraft:hopper_minecart', 1], ['minecraft:minecart', 23]])
  assert.ok(f.closedWindows.includes(0))
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(f.bot.inventory.selectedItem, null)
})

test('a later retained wave still needs its own exact output increase', async t => {
  const f = serverFixture('hopper_minecart', 24, { missingOutput: true, missingOutputAt: 2, replayOldShift: true })
  t.after(f.close)
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 24 }), error => error.recoveryRequired)
  assert.equal(f.shifts, 2)
  const lastShift = f.clicks.findLastIndex(click => click.slot === 0 && click.mode === 1)
  assert.ok(f.clicks.slice(lastShift + 1).every(click => click.slot < 0))
})

for (const [target, triggers, expected, expectedShifts] of [
  ['stick', 100, [['minecraft:stick', 400]], 3],
  ['piston', 100, [['minecraft:piston', 100]], 2],
  ['piston', 200, [['minecraft:piston', 200]], 4],
  ['stick', 400, [['minecraft:stick', 1600]], 7],
  ['piston', 1, [['minecraft:piston', 1]], 1],
  ['cake', 1, [['minecraft:bucket', 3], ['minecraft:cake', 1]], 1],
  ['hopper_minecart', 24, [['minecraft:hopper_minecart', 24]], 24],
  ['honey_block', 2, [['minecraft:glass_bottle', 8], ['minecraft:honey_block', 2]], 1],
  ['sugar', 2, [['minecraft:glass_bottle', 2], ['minecraft:sugar', 6]], 1]
]) {
  test(`real Mineflayer ${target} x${triggers} confirms independent server slots and cursor`, async t => {
    const f = serverFixture(target, triggers, { duplicateSnapshots: true })
    t.after(f.close)
    const result = await f.executor.execute({ step: f.step, triggers })
    assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]).sort(), expected)
    assert.deepEqual(f.totals(), expected)
    assert.equal(f.shifts, expectedShifts)
    assert.ok(f.clicks.length < expectedShifts * 96, `unexpected click count: ${f.clicks.length}`)
    assert.equal(f.bot.inventory.selectedItem, null)
  })
}

test('confirmed crafting transfers a partial 64-stack into the exact grid amount efficiently', async t => {
  const f = serverFixture('chest', 8, { components: true, duplicateSnapshots: true })
  t.after(f.close)

  const result = await f.executor.execute({ step: f.step, triggers: 8 })

  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:chest', 8]])
  assert.deepEqual(f.totals(), [['minecraft:chest', 8]])
  const shift = f.clicks.find(click => click.slot === 0 && click.mode === 1)
  assert.deepEqual(shift.grid.map(value => value?.count || 0), [8, 8, 8, 8, 0, 8, 8, 8, 8])
  assert.ok(shift.grid.filter(Boolean).every(value =>
    JSON.stringify(value.components) === JSON.stringify([{ type: 'custom_name', data: 'preserve input identity' }]))
  )

  const firstCellFilled = f.clicks.findIndex(click => click.grid[0]?.count === 8)
  assert.equal(firstCellFilled, 5, 'the target should be filled before the sixth click returns the excess cursor stack')
  assert.equal(f.clicks[firstCellFilled].slot, 10)
  assert.equal(f.clicks[firstCellFilled].mouseButton, 0)
  assert.equal(f.clicks[firstCellFilled].cursor.count, 8)
  assert.equal(f.bot.inventory.selectedItem, null)
})

test('confirmed crafting preserves component identity through partial-stack splits', async t => {
  const f = serverFixture('piston', 36, { components: true, duplicateSnapshots: true })
  t.after(f.close)
  const result = await f.executor.execute({ step: f.step, triggers: 36 })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:piston', 36]])
  assert.equal(f.shifts, 1)
})

for (const [target, materials, grid, expected] of [
  ['chest', [{ name: 'spruce_planks', count: 4 }, { name: 'oak_planks', count: 4 }],
    ['spruce_planks', 'spruce_planks', 'spruce_planks', 'spruce_planks', null, 'oak_planks', 'oak_planks', 'oak_planks', 'oak_planks'],
    [['minecraft:chest', 1]]],
  ['stick', [{ name: 'oak_planks', count: 1 }, { name: 'spruce_planks', count: 1 }],
    ['oak_planks', null, 'spruce_planks', null],
    [['minecraft:stick', 4]]]
]) {
  test(`single confirmed ${target} trigger places each plank cell from its declared material`, async t => {
    // The independent server accepts any plank in a plank cell, as the vanilla
    // tag does, and refuses to craft from any other grid.
    const f = serverFixture(target, 1, { materials, taggedPlanks: true })
    t.after(f.close)
    const result = await f.executor.execute({ step: f.step, triggers: 1 })
    assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]).sort(), expected)
    assert.deepEqual(f.totals(), expected)
    assert.equal(f.shifts, 1)
    const shift = f.clicks.find(click => click.slot === 0 && click.mode === 1)
    assert.deepEqual(shift.grid.map(value => value?.name || null), grid)
    assert.equal(f.bot.inventory.selectedItem, null)
  })
}

test('a chest planned from two plank materials executes as planned through the confirmed window', async t => {
  const { planToCraftCommand } = require('../../src/craft/index')
  const planned = planToCraftCommand({ item: 'chest', quantity: 1, available: { oak_planks: 4, spruce_planks: 4 },
    config: { server: { version: '1.21.11' } }, forceCraft: true, allowMixedPlanks: true })
  assert.equal(planned.ok, true, planned.reason)
  assert.deepEqual(planned.plan.inventoryUses,
    [{ name: 'oak_planks', quantity: 4 }, { name: 'spruce_planks', quantity: 4 }])
  const step = planned.command.craftSteps[0]
  // The independent server accepts any plank in a plank cell, as the vanilla tag does.
  const f = serverFixture('chest', 1, { taggedPlanks: true,
    materials: step.inputs.map(input => ({ name: input.names[0], count: input.count })) })
  t.after(f.close)
  const result = await f.executor.execute({ step, triggers: step.times })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:chest', 1]])
  assert.deepEqual(result.consumed.map(value => [value.itemId, value.amount]).sort(),
    [['minecraft:oak_planks', 4], ['minecraft:spruce_planks', 4]])
  assert.deepEqual(f.totals(), [['minecraft:chest', 1]])
  assert.equal(f.shifts, 1)
  assert.equal(f.bot.inventory.selectedItem, null)
})

test('crafting stops without another click when the server never confirms a window action', async t => {
  const f = serverFixture('piston', 100, { noConfirmation: true })
  t.after(f.close)
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 100 }), error => error.recoveryRequired)
  assert.equal(f.clicks.filter(click => click.slot >= 0).length, 1)
  assert.equal(f.shifts, 0)
})

test('crafting never collects an unrelated result after a confirmed batch', async t => {
  const f = serverFixture('piston', 64, { wrongResidual: true })
  t.after(f.close)
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 64 }), /unexpected.*result/i)
  assert.equal(f.clicks.some(click => click.slot === 0 && click.mode === 0), false)
})

test('craft compaction confirms each server move before opening the table', async t => {
  const f = serverFixture('piston', 100, { duplicateSnapshots: true })
  t.after(f.close)
  f.splitInput()
  const result = await f.executor.execute({ step: f.step, triggers: 100 }).catch(error => {
    t.diagnostic(JSON.stringify({ clicks: f.clicks.slice(-8), events: f.events.slice(-8) }))
    throw error
  })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:piston', 100]])
  assert.ok(f.clicks.slice(0, 2).every(click => click.windowId === 0))
  assert.equal(f.shifts, 2)
})

test('crafting waits for initial table contents after the window id is assigned', async t => {
  const f = serverFixture('piston', 64, { delayedOpen: true })
  t.after(f.close)
  const result = await f.executor.execute({ step: f.step, triggers: 64 })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:piston', 64]])
  assert.equal(f.openAttempts, 1)
})

test('a missed table activation retries before the first crafting click', async t => {
  const f = serverFixture('piston', 64, { ignoreOpens: 1 })
  t.after(f.close)
  f.config.craft.timeoutMs = 30_000
  const result = await f.executor.execute({ step: f.step, triggers: 64 })
  assert.equal(f.openAttempts, 2)
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:piston', 64]])
  assert.equal(f.events.filter(event => event.event === 'executor.window_open_timeout').length, 1)
})

test('three unopened table activations stop without consuming craft inputs', async t => {
  const f = serverFixture('piston', 64, { ignoreOpens: 10 })
  t.after(f.close)
  f.config.craft.timeoutMs = 30_000
  const before = f.totals()
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 64 }),
    error => error.recoveryRequired && error.message === 'crafting table window did not open')
  assert.equal(f.openAttempts, 3)
  assert.equal(f.shifts, 0)
  assert.deepEqual(f.totals(), before)
  assert.equal(f.bot.listenerCount('windowOpen'), 0)
})

test('an incorrect wave output stops the batch before staging more inputs', async t => {
  const f = serverFixture('piston', 100, { missingOutput: true })
  t.after(f.close)
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 100 }), /server did not confirm/)
  assert.equal(f.shifts, 1)
})

test('an old empty-grid snapshot cannot acknowledge an in-flight result shift', async t => {
  const f = serverFixture('piston', 100, { delayMs: 15, replayOldShift: true })
  t.after(f.close)
  const result = await f.executor.execute({ step: f.step, triggers: 100 })
  assert.deepEqual(result.produced.map(value => [value.itemId, value.amount]), [['minecraft:piston', 100]])
  assert.equal(f.shifts, 2)
})

for (const compact of [false, true]) {
  test(`death cancellation during ${compact ? 'compaction' : 'grid placement'} stops clicks and removes packet listeners`, async t => {
    const f = serverFixture('piston', 100, { delayMs: 30 })
    t.after(f.close)
    if (compact) f.splitInput()
    const listeners = f.bot._client.listenerCount('window_items')
    const abort = new AbortController()
    const pending = f.executor.execute({ step: f.step, triggers: 100, signal: abort.signal })
    const timer = setTimeout(() => abort.abort(new Error('bot died')), 5)
    t.after(() => clearTimeout(timer))
    await assert.rejects(pending, error => /bot died/.test(error.message) && error.recoveryRequired)
    assert.equal(f.clicks.filter(click => click.slot >= 0).length, 1)
    assert.equal(f.executor.isBusy(), false)
    assert.equal(f.bot._client.listenerCount('window_items'), listeners)
  })
}

for (const reason of ['cancelled', 'timeout']) {
  test(`2x2 ${reason} after confirmed staging closes inventory zero and returns real grid materials`, async t => {
    const f = serverFixture('stick', 100, { delayMs: 10, sparseClose: reason === 'timeout' })
    t.after(f.close)
    const abort = new AbortController()
    f.bot._client.on('window_items', packet => {
      if (packet.items.slice(1, 5).some(value => Item.fromNotch(value)) && !Item.fromNotch(packet.carriedItem)) {
        if (reason === 'cancelled') abort.abort(new Error('cancel after staging'))
        else f.executor.cancel('craft deadline timeout')
      }
    })
    await assert.rejects(f.executor.execute({ step: f.step, triggers: 100, signal: abort.signal }), /cancel after staging|deadline timeout/)
    assert.ok(f.closedWindows.includes(0), '2x2 menu was never closed')
    assert.equal(f.shifts, 0)
    assert.ok(f.player.slots.slice(0, 5).every(value => !value))
    assert.deepEqual(f.totals(), [['minecraft:crimson_planks', 200]])
    assert.equal(f.bot.inventory.selectedItem, null)
  })
}

test('the close snapshot probe never drops or clears a server cursor when close is ignored', async t => {
  const f = serverFixture('stick', 100, { ignoreClose: true })
  t.after(f.close)
  const abort = new AbortController()
  f.bot._client.on('window_items', packet => {
    if (Item.fromNotch(packet.carriedItem)) abort.abort(new Error('cancel with carried materials'))
  })
  await assert.rejects(f.executor.execute({ step: f.step, triggers: 100, signal: abort.signal }),
    error => error.recoveryRequired && /cancel with carried/.test(error.message))
  assert.equal(f.shifts, 0)
  assert.ok(f.player.selectedItem.count > 0)
  assert.equal(f.bot.inventory.selectedItem.count, f.player.selectedItem.count)
  assert.ok(f.clicks.some(click => click.slot === -1 && click.mode === 0))
  assert.equal(f.clicks.some(click => click.slot === -999), false)
  assert.ok(f.events.some(entry => entry.event === 'executor.window_close_confirmed' && !entry.details.confirmed))
})

function inputResidueFixture (options = {}) {
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const ink = new Item(registry.itemsByName.ink_sac.id, 4)
  const phantom = new Item(registry.itemsByName[options.phantomItem || 'black_dye'].id, 1)
  const phantomSlot = options.phantomSlot ?? 1
  player.updateSlot(9, ink)
  const serverSlots = player.slots.map(value => Item.toNotch(value))
  if (options.serverGrid) serverSlots[phantomSlot] = Item.toNotch(phantom)
  player.updateSlot(phantomSlot, phantom)
  if (options.cursor !== false) player.selectedItem = copy(phantom)
  const client = new EventEmitter()
  const clicks = []
  client.write = (name, packet) => {
    if (name !== 'window_click') return
    clicks.push(packet)
    if (options.noResponse) return
    client.emit('window_items', { windowId: 0, items: serverSlots,
      carriedItem: Item.toNotch(options.serverCursor ? phantom : null) })
  }
  const bot = { registry, supportFeature: registry.supportFeature, inventory: player, _client: client,
    currentWindow: options.openWindow ? { id: 7 } : null,
    closeWindow: () => { bot.currentWindow = null } }
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const executor = createInventoryExecutor(bot, catalog, { craft: { confirmTimeoutMs: 20 } }, {})
  return { bot, executor, clicks, catalog }
}

test('input preparation rereads stale quick-box grid/cursor state without moving the real inputs', async () => {
  const f = inputResidueFixture({ openWindow: true })
  await f.executor.prepareInputs()
  assert.equal(f.bot.currentWindow, null)
  assert.equal(f.bot.inventory.selectedItem, null)
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(f.bot.inventory.slots[9].count, 4)
  assert.deepEqual(f.clicks.map(packet => [packet.windowId, packet.slot]), [[0, -1]])
})

for (const mode of ['serverGrid', 'serverCursor', 'noResponse']) {
  test(`input preparation refuses unconfirmed cleanup: ${mode}`, async () => {
    const f = inputResidueFixture({ [mode]: true })
    await assert.rejects(f.executor.prepareInputs(), /未能确认/)
    assert.equal(f.bot.inventory.slots[9].count, 4)
    if (mode === 'serverGrid' || mode === 'noResponse') assert.ok(f.bot.inventory.slots[1])
    if (mode === 'serverCursor' || mode === 'noResponse') assert.ok(f.bot.inventory.selectedItem)
    assert.ok(f.clicks.every(packet => packet.slot === -1), 'no item may be dropped or moved by the snapshot probe')
  })
}

// 开工前的本地缓存里，2×2 合成的输出格（第 0 格）留着一个幻影物品：没有窗口可关、光标也空。
for (const mode of ['stale local slot', 'serverGrid']) {
  test(`craft preflight judges a stale crafting result slot by the server menu: ${mode}`, async () => {
    const { CraftController } = require('../../src/craft/controller')
    const f = inputResidueFixture({
      phantomSlot: 0, phantomItem: 'shulker_box', cursor: false, ...(mode === 'serverGrid' ? { serverGrid: true } : {})
    })
    const controller = new CraftController({
      bot: f.bot, db: {}, catalog: f.catalog, config: {}, warehouse: {}, executor: f.executor,
      botId: 'bot-a', ledger: { pending: () => [] }
    })
    assert.match(controller.residueDescription(), /合成格0 .*×1/)

    if (mode === 'stale local slot') {
      await controller.settleStaleMenu()
      assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
      assert.doesNotMatch(controller.residueDescription(), /合成格/)
    } else {
      await assert.rejects(controller.settleStaleMenu(), error => {
        assert.match(error.message, /开工前向服务器重读背包菜单/)
        assert.match(error.message, /合成格0/)
        return true
      })
      assert.ok(f.bot.inventory.slots[0], 'a slot the server still reports is left untouched')
    }

    assert.equal(f.bot.inventory.slots[9].count, 4, 'the real inputs are untouched')
    assert.deepEqual(f.clicks.map(packet => [packet.windowId, packet.slot]), [[0, -1]])
  })
}

function rereadFixture (options = {}) {
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const dye = new Item(registry.itemsByName.black_dye.id, 1)
  const serverSlots = player.slots.map(value => Item.toNotch(value))
  if (options.serverGrid) serverSlots[1] = Item.toNotch(dye)
  const client = new EventEmitter()
  const closes = []
  client.write = (name, packet) => {
    if (name === 'close_window') closes.push(packet.windowId)
    if (name === 'window_click' && !options.noResponse) {
      client.emit('window_items', { windowId: 0, items: serverSlots, carriedItem: Item.toNotch(options.serverCursor ? dye : null) })
    }
  }
  // 和真实的 closeWindow 一样：发关窗包，再清掉当前窗口。
  const bot = { registry, supportFeature: registry.supportFeature, inventory: player, _client: client, currentWindow: null,
    closeWindow: window => { closes.push(window.id); bot.currentWindow = null } }
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const click = createConfirmedWindowClicker(bot, catalog, { craft: { confirmTimeoutMs: 200 } })
  return { click, bot, closes }
}

test('the menu reread answers as soon as the server menu arrives, clean or not', async () => {
  for (const [options, expected] of [
    [{}, { responded: true, clean: true }],
    [{ serverGrid: true }, { responded: true, clean: false }],
    [{ serverCursor: true }, { responded: true, clean: false }]
  ]) {
    const f = rereadFixture(options)
    const startedAt = performance.now()
    assert.deepEqual(await f.click.reread(f.bot.inventory), expected)
    assert.ok(performance.now() - startedAt < 100, 'a menu with residue must not wait out the clean timeout')
  }
})

// 关闭物品栏界面会让服务器把合成格和光标上的物品退回背包，放不下的丢在地上。读菜单是为了
// 决定搬什么，不能先让服务器替自己搬。
test('the menu reread reads the player menu without closing it', async () => {
  const f = rereadFixture({ serverGrid: true, serverCursor: true })
  assert.deepEqual(await f.click.reread(f.bot.inventory), { responded: true, clean: false })
  assert.deepEqual(f.closes, [])
})

test('the menu reread still closes a container window before asking for the player menu', async () => {
  const f = rereadFixture({ serverGrid: true })
  const container = windows.createWindow(7, 'minecraft:generic_9x3', 'Barrel')
  for (let slot = 9; slot < 45; slot++) container.updateSlot(slot + 18, copy(f.bot.inventory.slots[slot]))
  f.bot.currentWindow = container

  assert.deepEqual(await f.click.reread(container), { responded: true, clean: false })
  assert.equal(f.bot.currentWindow, null)
  assert.deepEqual(f.closes, [7])
})

test('close keeps closing the player menu: recovery wants the server to return the materials', async () => {
  const f = rereadFixture({ serverGrid: true })
  assert.equal(await f.click.close(f.bot.inventory), false)
  assert.deepEqual(f.closes, [0])
})

test('the menu reread reports a server that never answers', async () => {
  const f = rereadFixture({ noResponse: true })
  assert.deepEqual(await f.click.reread(f.bot.inventory), { responded: false, clean: false })
})

test('close still waits for a clean menu and keeps answering with a boolean', async () => {
  const residue = rereadFixture({ serverGrid: true })
  const startedAt = performance.now()
  assert.equal(await residue.click.close(residue.bot.inventory), false)
  assert.ok(performance.now() - startedAt >= 150, 'close still gives the server time to return the items')
  const clean = rereadFixture({})
  assert.equal(await clean.click.close(clean.bot.inventory), true)
})

test('confirmed click swaps instead of expecting a merge when raw components differ', async () => {
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const ceString = new Item(registry.itemsByName.string.id, 2)
  ceString.components = [{ type: 'custom_data', data: { 'craftengine:network_data': [1, 2, 3] } }]
  const plainString = new Item(registry.itemsByName.string.id, 3)
  player.updateSlot(9, ceString)
  player.selectedItem = plainString
  const client = new EventEmitter()
  client.write = (name, packet) => {
    if (name !== 'window_click') return
    // Vanilla/Paper swaps mismatched-component items instead of stacking.
    const prevSlot = player.slots[packet.slot]
    const prevCursor = player.selectedItem
    player.updateSlot(packet.slot, prevCursor)
    player.selectedItem = prevSlot
    client.emit('window_items', {
      windowId: 0,
      stateId: 1,
      items: player.slots.map(v => Item.toNotch(v)),
      carriedItem: Item.toNotch(player.selectedItem)
    })
  }
  const bot = { registry, supportFeature: registry.supportFeature, inventory: player, _client: client, currentWindow: null }
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const click = createConfirmedWindowClicker(bot, catalog, { craft: { confirmTimeoutMs: 50 } })

  await click(player, 9, 0, 0, () => {})
  assert.equal(player.slots[9].count, 3)
  assert.equal(player.selectedItem.count, 2)
})

test('compaction skips merging same-itemKey stacks with differing raw components', async () => {
  const player = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const ceString = new Item(registry.itemsByName.string.id, 40)
  ceString.components = [{ type: 'custom_data', data: { 'craftengine:network_data': [1, 2, 3] } }]
  const plainString = new Item(registry.itemsByName.string.id, 1)
  player.updateSlot(9, ceString)
  player.updateSlot(10, plainString)
  const stick = new Item(registry.itemsByName.stick.id, 2)
  const stick2 = new Item(registry.itemsByName.stick.id, 3)
  player.updateSlot(11, stick)
  player.updateSlot(12, stick2)
  const client = new EventEmitter()
  let clickCount = 0
  client.write = (name, packet) => {
    if (name !== 'window_click') return
    clickCount++
    player.acceptClick({ ...packet, item: player.slots[packet.slot] })
    client.emit('window_items', {
      windowId: 0,
      stateId: clickCount,
      items: player.slots.map(v => Item.toNotch(v)),
      carriedItem: Item.toNotch(player.selectedItem)
    })
  }
  const bot = {
    registry,
    supportFeature: registry.supportFeature,
    inventory: player,
    _client: client,
    currentWindow: null,
    moveSlotItem: async () => {}
  }
  const catalog = new ItemCatalog('1.21.11', {}, { serverEnchantmentsFile: '/missing-test-mappings.json' })
  const executor = createInventoryExecutor(bot, catalog, { craft: { confirmTimeoutMs: 50 } }, {})
  // Only the two identical stick stacks should compact; the mismatched string stacks must stay in slots 9 and 10.
  await assert.rejects(
    executor.execute({
      step: {
        requiresTable: false,
        result: { name: 'bow', count: 1 },
        inputs: [{ names: ['stick'], count: 5 }, { names: ['string'], count: 41 }]
      },
      triggers: 1
    }),
    () => true
  )
  assert.ok(clickCount >= 2, 'compaction executed server-confirmed clicks for identical stick stacks')
  assert.equal(player.slots[9].count, 40)
  assert.equal(player.slots[10].count, 1)
  assert.equal(player.slots[11], null)
  assert.equal(player.slots[12].count, 5)
})
