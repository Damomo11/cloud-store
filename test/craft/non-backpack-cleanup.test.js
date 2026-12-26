'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const Vec3 = require('vec3')
const registry = require('minecraft-data')('1.21.11')
const Item = require('prismarine-item')(registry)
const windows = require('prismarine-windows')(registry.version.minecraftVersion)
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')
const { createInventoryExecutor } = require('../../src/craft/inventory-executor')
const { CraftController } = require('../../src/craft/controller')

function copy (value, count = value?.count) {
  if (!value || !count) return null
  const result = new Item(value.type, count, value.metadata, value.nbt)
  result.components = structuredClone(value.components)
  result.removedComponents = structuredClone(value.removedComponents)
  return result
}

const clickTrace = clicks => clicks.map(packet => [packet.windowId, packet.slot, packet.mouseButton, packet.mode])
const sorted = values => values.map(value => [value.itemId, value.amount]).sort((a, b) => a[0].localeCompare(b[0]))
const PROBE = [0, -1, 0, 0]

// 真实 Mineflayer 背包插件 + 真实执行器 + 真实确认点击；服务器是一份独立的权威菜单，
// 只按收到的包更新自己，再把完整菜单发回来。默认像原版那样在关闭界面时把 2×2 合成格
// 和光标上的物品退回背包，背包放不下就丢在地上；keepGrid / keepCursor 模拟关窗后不
// 退回的服务器。
function menuFixture (options = {}) {
  const server = windows.createWindow(0, 'minecraft:inventory', 'Inventory')
  const client = new EventEmitter()
  const clicks = []
  const closes = []
  const dropped = []
  const events = []
  const add = value => {
    let remaining = value.count
    for (let slot = 9; slot < 45 && remaining; slot++) {
      const current = server.slots[slot]
      if (!current || !Item.equal(current, value, false)) continue
      const moved = Math.min(current.stackSize - current.count, remaining)
      current.count += moved
      remaining -= moved
    }
    for (let slot = 9; slot < 45 && remaining; slot++) {
      if (server.slots[slot]) continue
      const moved = Math.min(value.stackSize, remaining)
      server.updateSlot(slot, copy(value, moved))
      remaining -= moved
    }
    return remaining
  }
  const returnToBackpack = value => {
    const remaining = add(value)
    if (remaining) dropped.push([registry.items[value.type].name, remaining])
  }
  client.write = (name, packet) => {
    if (name === 'close_window') {
      closes.push(packet.windowId)
      if (packet.windowId === 0 && !options.keepGrid) {
        for (let slot = 1; slot <= 4; slot++) {
          const value = server.slots[slot]
          if (value) { server.updateSlot(slot, null); returnToBackpack(value) }
        }
      }
      if (server.selectedItem && !options.keepCursor) {
        const value = server.selectedItem
        server.selectedItem = null
        returnToBackpack(value)
      }
      return
    }
    if (name !== 'window_click') return
    clicks.push(packet)
    if (options.noResponse) return
    // 服务端只按自己的菜单处理这次点击，不看客户端自带的变更槽位。
    if (packet.slot >= 0) server.acceptClick({ ...packet, item: server.slots[packet.slot] })
    client.emit('window_items', { windowId: 0, stateId: 1,
      items: server.slots.map(value => Item.toNotch(value)), carriedItem: Item.toNotch(server.selectedItem) })
  }
  const bot = new EventEmitter()
  Object.assign(bot, { registry, version: registry.version.minecraftVersion, supportFeature: registry.supportFeature,
    _client: client, entity: { position: new Vec3(10, 64, 9), height: 1.8 }, pathfinder: { stop () {} }, clearControlStates () {} })
  require('mineflayer/lib/plugins/inventory')(bot, { hideErrors: true })
  const catalog = new ItemCatalog('1.21.11', {}, {
    ...DEFAULT_CONFIG.language,
    serverEnchantmentsFile: '/missing-test-mappings.json'
  })
  const config = { craft: { table: { x: 10, y: 64, z: 10 }, confirmTimeoutMs: 200, settleMs: 5, timeoutMs: 5000 } }
  const executor = createInventoryExecutor(bot, catalog, config, options.warehouse || {},
    (event, details) => events.push({ event, details }))
  const item = (name, count) => new Item(registry.itemsByName[name].id, count)
  const totals = slots => sorted(catalog.aggregatePrismarineItems(slots.filter(Boolean)))
  return {
    bot, server, executor, catalog, config, clicks, closes, dropped, events, item,
    serverTotals: () => totals(server.slots.slice(9, 45)),
    clientTotals: () => totals(bot.inventory.slots.slice(9, 45))
  }
}

// 线上现象：机器人物品栏第 0 格（2×2 合成的输出格）在本地视图里留着一个潜影盒，背包
// 看起来是空的。Mineflayer 把服务器 set_player_inventory 的原版背包序号直接当成自己的
// 格子下标用，原版快捷栏第 0 格（序号 0）因此被写进本地第 0 格。
function staleResultSlot (f) {
  f.server.updateSlot(36, copy(f.item('shulker_box', 1)))
  f.bot._client.emit('set_player_inventory', { slotId: 0, contents: Item.toNotch(f.item('shulker_box', 1)) })
  assert.equal(f.bot.inventory.slots[0].name, 'shulker_box')
  assert.deepEqual(f.clientTotals(), [])
}

test('stale local result slot: the cleanup takes the server menu as truth and surfaces the real backpack item', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  staleResultSlot(f)

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [], blocked: false })
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.deepEqual(f.clientTotals(), [['minecraft:shulker_box', 1]])
  assert.deepEqual(f.serverTotals(), [['minecraft:shulker_box', 1]])
  assert.deepEqual(clickTrace(f.clicks), [PROBE], 'only the no-op menu request was sent')
  assert.deepEqual(f.closes, [], 'the player menu is read without closing it')
  assert.deepEqual(f.dropped, [])
})

test('stale local result slot with nothing on the server: the local view is cleared without any item click', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  f.bot._client.emit('set_player_inventory', { slotId: 0, contents: Item.toNotch(f.item('shulker_box', 1)) })

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [], blocked: false })
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.deepEqual(f.clientTotals(), [])
  assert.deepEqual(clickTrace(f.clicks), [PROBE])
})

// 同一个错记的另一种样子：快捷栏第 5 格（原版序号 5）被写进本地第 5 格。那是护甲格，
// 背包和合成格的检查都看不到它，但物品确实在服务器上的机器人身上。
test('an item the server put into hotbar slot 5 is misfiled into a local armor slot: the reread puts it back into the backpack', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  f.server.updateSlot(41, copy(f.item('shulker_box', 1)))
  f.bot._client.emit('set_player_inventory', { slotId: 5, contents: Item.toNotch(f.item('shulker_box', 1)) })
  assert.equal(f.bot.inventory.slots[5].name, 'shulker_box')
  assert.deepEqual(f.clientTotals(), [])

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [], blocked: false })
  assert.equal(f.bot.inventory.slots[5], null)
  assert.deepEqual(f.clientTotals(), [['minecraft:shulker_box', 1]])
  assert.deepEqual(clickTrace(f.clicks), [PROBE])
})

test('a vanilla server: the cleanup never asks it to return items, it moves them itself', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  f.server.updateSlot(9, copy(f.item('crimson_planks', 20)))
  f.server.updateSlot(1, copy(f.item('crimson_planks', 10)))
  f.server.updateSlot(4, copy(f.item('glass_bottle', 2)))
  f.server.selectedItem = copy(f.item('diamond', 3))

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:crimson_planks', 10], ['minecraft:diamond', 3], ['minecraft:glass_bottle', 2]])
  // 光标上的先放下；合成格按 1–4 取：木板并入背包里已有的堆，其余放进空格。
  assert.deepEqual(clickTrace(f.clicks), [
    PROBE,
    [0, 10, 0, 0],
    [0, 1, 0, 0], [0, 9, 0, 0],
    [0, 4, 0, 0], [0, 11, 0, 0]
  ])
  assert.deepEqual(f.closes, [], 'closing the menu would make the server return the items')
  assert.deepEqual(f.dropped, [])
  assert.ok(f.server.slots.slice(0, 5).every(value => !value))
  assert.equal(f.server.selectedItem, null)
  assert.deepEqual(f.serverTotals(), [['minecraft:crimson_planks', 30], ['minecraft:diamond', 3], ['minecraft:glass_bottle', 2]])
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(f.bot.inventory.selectedItem, null)
  assert.deepEqual(f.clientTotals(), f.serverTotals())
})

test('a clean backpack and menu: one menu reread, no item click, no close', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [], blocked: false })
  assert.deepEqual(clickTrace(f.clicks), [PROBE])
  assert.deepEqual(f.closes, [])
})

// 清理不关物品栏界面，所以结果不取决于服务器关窗后是否留着物品；下面这组用例用「关窗后
// 仍留着物品」的服务器再走一遍同一条路径。
const keepsResidue = { keepGrid: true, keepCursor: true }

test('grid items are moved into the backpack by confirmed clicks', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  f.server.updateSlot(9, copy(f.item('crimson_planks', 20)))
  for (const slot of [1, 2, 3]) f.server.updateSlot(slot, copy(f.item('crimson_planks', 10)))
  f.server.updateSlot(4, copy(f.item('glass_bottle', 2)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:crimson_planks', 30], ['minecraft:glass_bottle', 2]])
  // 先从合成格取出，再放进背包：同物品并入背包里已有的堆，其余放进空格。
  assert.deepEqual(clickTrace(f.clicks), [
    PROBE,
    [0, 1, 0, 0], [0, 9, 0, 0],
    [0, 2, 0, 0], [0, 9, 0, 0],
    [0, 3, 0, 0], [0, 9, 0, 0],
    [0, 4, 0, 0], [0, 10, 0, 0]
  ])
  assert.ok(f.server.slots.slice(0, 5).every(value => !value))
  assert.equal(f.server.selectedItem, null)
  assert.equal(f.server.slots[9].count, 50)
  assert.equal(f.server.slots[10].name, 'glass_bottle')
  // 背包原有的 20 块 + 合成格取回的 30 块木板、2 个玻璃瓶：不多不少。
  assert.deepEqual(f.serverTotals(), [['minecraft:crimson_planks', 50], ['minecraft:glass_bottle', 2]])
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(f.bot.inventory.selectedItem, null)
  assert.deepEqual(f.clientTotals(), f.serverTotals())
  assert.deepEqual(f.dropped, [])
})

test('a cursor item is placed into an empty backpack slot', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  f.server.selectedItem = copy(f.item('shulker_box', 1))

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:shulker_box', 1]])
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 9, 0, 0]])
  assert.equal(f.server.selectedItem, null)
  assert.equal(f.server.slots[9].name, 'shulker_box')
  assert.equal(f.bot.inventory.selectedItem, null)
  assert.deepEqual(f.clientTotals(), [['minecraft:shulker_box', 1]])
})

test('a cursor stack goes into one empty backpack slot in a single click', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  f.server.updateSlot(9, copy(f.item('crimson_planks', 60)))
  f.server.selectedItem = copy(f.item('crimson_planks', 10))

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [{ ...f.catalog.fromPrismarineItem(f.item('crimson_planks', 10)), amount: 10 }], blocked: false })
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 10, 0, 0]])
  assert.equal(f.server.slots[10].count, 10)
  assert.equal(f.server.selectedItem, null)
})

test('a cursor stack that only partly fits is merged as far as it goes; the rest stays on the cursor as blocked', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  f.server.updateSlot(9, copy(f.item('crimson_planks', 60)))
  fill(f.server, range(10, 45), f.item('shulker_box', 1))
  f.server.selectedItem = copy(f.item('crimson_planks', 10))

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(sorted(result.collected), [['minecraft:crimson_planks', 4]])
  assert.equal(result.blocked, true)
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 9, 0, 0]])
  assert.equal(f.server.slots[9].count, 64)
  assert.equal(f.server.selectedItem.count, 6)
  assert.deepEqual(f.dropped, [])
})

test('the result slot is never clicked and nothing is ever dropped', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  // 两块木板摆进 2×2 后，服务器在输出格给出配方预览；原料取走后预览消失。
  f.server.updateSlot(1, copy(f.item('crimson_planks', 1)))
  f.server.updateSlot(2, copy(f.item('crimson_planks', 1)))
  f.server.updateSlot(0, copy(f.item('crimson_slab', 1)))
  const write = f.bot._client.write
  f.bot._client.write = (name, packet) => {
    write(name, packet)
    if (name === 'window_click' && packet.slot >= 0 && !f.server.slots[1] && !f.server.slots[2]) f.server.updateSlot(0, null)
  }

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:crimson_planks', 2]])
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 1, 0, 0], [0, 9, 0, 0], [0, 2, 0, 0], [0, 9, 0, 0]])
  assert.ok(f.server.slots.slice(0, 5).every(value => !value))
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.deepEqual(f.serverTotals(), [['minecraft:crimson_planks', 2]])
  assert.deepEqual(f.dropped, [])
})

test('a server that keeps showing an item in the result slot is reported, not clicked', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  // 只有输出格有东西、四格原料全空：取不走也不能点，留给人工核对。
  f.server.updateSlot(0, copy(f.item('shulker_box', 1)))

  await assert.rejects(f.executor.collectNonBackpackResidue(), error => {
    assert.match(error.message, /合成输出格/)
    assert.equal(error.recoveryRequired, true)
    return true
  })

  assert.deepEqual(clickTrace(f.clicks), [PROBE], 'the result slot must never be clicked')
  assert.equal(f.server.slots[0].name, 'shulker_box')
  assert.equal(f.server.selectedItem, null)
})

// 背包放不下光标上的物品：物品留在光标上。清理不关物品栏界面——原版会在界面关闭时把
// 放不回背包的物品丢在地上。
test('a full backpack and a cursor item: the item stays on the cursor and nothing is dropped', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  for (let slot = 9; slot < 45; slot++) {
    f.server.updateSlot(slot, copy(boxes))
    f.bot.inventory.updateSlot(slot, copy(boxes))
  }
  f.server.selectedItem = copy(f.item('emerald', 5))
  f.bot.inventory.selectedItem = copy(f.item('emerald', 5))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(result, { collected: [], blocked: true })
  assert.deepEqual(f.closes, [], 'closing the menu would make the server drop the items')
  assert.deepEqual(clickTrace(f.clicks), [PROBE], 'nothing is picked up that could not be put down')
  assert.deepEqual(f.dropped, [])
  assert.equal(f.server.selectedItem.count, 5)
  assert.equal(f.server.slots[1].count, 2)
})

test('after the backpack is stored, the same cleanup goes ahead and collects the rest', async t => {
  const f = menuFixture({ keepGrid: true })
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  for (let slot = 9; slot < 45; slot++) {
    f.server.updateSlot(slot, copy(boxes))
    f.bot.inventory.updateSlot(slot, copy(boxes))
  }
  f.server.selectedItem = copy(f.item('emerald', 5))
  f.bot.inventory.selectedItem = copy(f.item('emerald', 5))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  assert.deepEqual(await f.executor.collectNonBackpackResidue(), { collected: [], blocked: true })

  // 调用方把背包入库之后：光标上的绿宝石先放下，合成格里的钻石再由点击取出。
  for (let slot = 9; slot < 45; slot++) {
    f.server.updateSlot(slot, null)
    f.bot.inventory.updateSlot(slot, null)
  }
  const result = await f.executor.collectNonBackpackResidue()
  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:diamond', 2], ['minecraft:emerald', 5]])
  assert.deepEqual(clickTrace(f.clicks), [PROBE, PROBE, [0, 9, 0, 0], [0, 1, 0, 0], [0, 10, 0, 0]])
  assert.equal(f.server.slots[9].name, 'emerald')
  assert.equal(f.server.slots[9].count, 5)
  assert.equal(f.server.slots[10].name, 'diamond')
  assert.deepEqual(f.dropped, [])
})

test('a full backpack reported by a stale local view alone does not block: the server menu decides', async t => {
  const f = menuFixture({ keepGrid: true })
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  for (let slot = 9; slot < 45; slot++) f.bot.inventory.updateSlot(slot, copy(boxes))
  // 本地视图说背包是满的、光标上有东西；服务器上背包是空的、光标是空的。
  f.bot.inventory.selectedItem = copy(f.item('emerald', 5))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:diamond', 2]])
  assert.deepEqual(f.closes, [])
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 1, 0, 0], [0, 9, 0, 0]])
  assert.equal(f.bot.inventory.selectedItem, null)
})

test('a stale full local view with a container window open: the window must close, so the server menu decides', async t => {
  const f = menuFixture({ keepGrid: true })
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  for (let slot = 9; slot < 45; slot++) f.bot.inventory.updateSlot(slot, copy(boxes))
  f.server.updateSlot(9, copy(f.item('stick', 12)))
  const chest = windows.createWindow(7, 'minecraft:generic_9x3', 'Barrel')
  for (let slot = 9; slot < 45; slot++) chest.updateSlot(slot + 18, copy(f.server.slots[slot]))
  f.bot.currentWindow = chest
  f.server.selectedItem = copy(f.item('dirt', 3))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.equal(f.bot.currentWindow, null)
  assert.deepEqual(f.closes, [7])
  assert.deepEqual(result, { collected: [{ ...f.catalog.fromPrismarineItem(f.item('diamond', 2)), amount: 2 }], blocked: false })
  // 关窗退回的泥土不需要点击；合成格里的钻石由一次取出、一次放下完成。
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 1, 0, 0], [0, 11, 0, 0]])
  assert.equal(f.server.selectedItem, null)
  assert.equal(f.server.slots[9].count, 12)
  assert.equal(f.server.slots[10].name, 'dirt')
  assert.equal(f.server.slots[11].name, 'diamond')
  assert.deepEqual(f.clientTotals(), [['minecraft:diamond', 2], ['minecraft:dirt', 3], ['minecraft:stick', 12]])
  assert.deepEqual(f.dropped, [])
})

test('a backpack with one free slot takes one stack and reports the rest as blocked', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  fill(f.server, range(10, 45), f.item('shulker_box', 1))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  f.server.updateSlot(2, copy(f.item('emerald', 3)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(sorted(result.collected), [['minecraft:diamond', 2]])
  assert.equal(result.blocked, true)
  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 1, 0, 0], [0, 9, 0, 0]])
  assert.equal(f.server.slots[2].count, 3)
  assert.equal(f.server.slots[9].count, 2)
})

test('a server that does not answer the menu request: nothing moves and the caller is told it is unconfirmed', async t => {
  const f = menuFixture({ ...keepsResidue, noResponse: true })
  t.after(() => f.executor.cancel())
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  f.server.selectedItem = copy(f.item('emerald', 5))
  f.bot.inventory.updateSlot(1, copy(f.item('diamond', 2)))
  const listeners = f.bot._client.listenerCount('window_items')

  await assert.rejects(f.executor.collectNonBackpackResidue(), error => {
    assert.match(error.message, /未获确认/)
    assert.equal(error.recoveryRequired, true)
    return true
  })

  assert.deepEqual(clickTrace(f.clicks), [PROBE])
  assert.equal(f.server.slots[1].count, 2)
  assert.equal(f.server.selectedItem.count, 5)
  assert.equal(f.bot.inventory.slots[1].count, 2, 'the stale local view is left untouched')
  assert.equal(f.bot._client.listenerCount('window_items'), listeners)
})

test('cancellation after one collected item stops before the next pickup', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  for (const slot of [1, 2, 3]) f.server.updateSlot(slot, copy(f.item('diamond', 1)))

  await assert.rejects(f.executor.collectNonBackpackResidue(() => {
    if (f.clicks.length >= 3) throw new Error('bot died')
  }), /bot died/)

  assert.deepEqual(clickTrace(f.clicks), [PROBE, [0, 1, 0, 0], [0, 9, 0, 0]])
  assert.equal(f.server.selectedItem, null)
  assert.equal(f.server.slots[2].count, 1)
  assert.equal(f.server.slots[3].count, 1)
  assert.equal(f.server.slots[9].count, 1)
})

test('the cleanup refuses to run while the executor is crafting', async t => {
  const f = menuFixture({ warehouse: { gotoNear: () => new Promise(() => {}) } })
  t.after(() => f.executor.cancel())
  f.bot.inventory.updateSlot(9, copy(f.item('cobblestone', 4)))
  f.bot.inventory.updateSlot(10, copy(f.item('iron_ingot', 1)))
  f.bot.inventory.updateSlot(11, copy(f.item('redstone', 1)))
  f.bot.findBlocks = () => [new Vec3(10, 64, 10)]
  f.bot.blockAt = () => ({ name: 'crafting_table', position: new Vec3(10, 64, 10) })
  f.config.craft.timeoutMs = 1000
  f.executor.execute({ step: {
    requiresTable: true, result: { name: 'piston', count: 1 },
    inputs: [{ names: ['cobblestone'], count: 4 }, { names: ['iron_ingot'], count: 1 }, { names: ['redstone'], count: 1 }]
  }, triggers: 1 }).catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(f.executor.isBusy(), true)

  await assert.rejects(f.executor.collectNonBackpackResidue(), /busy/)
  assert.deepEqual(clickTrace(f.clicks), [])
})

test('the controller delegates the cleanup to its executor', async t => {
  const f = menuFixture(keepsResidue)
  t.after(() => f.executor.cancel())
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  f.bot.inventory.updateSlot(1, copy(f.item('diamond', 2)))
  const controller = new CraftController({
    bot: f.bot, db: {}, catalog: f.catalog, config: {}, warehouse: {}, executor: f.executor,
    botId: 'bot-a', ledger: { pending: () => [] }
  })
  assert.match(controller.residueDescription(), /合成格1/)

  const result = await controller.collectNonBackpackResidue()

  assert.equal(result.blocked, false)
  assert.deepEqual(sorted(result.collected), [['minecraft:diamond', 2]])
  // 物品进了背包：交给调用方按既有残留流程回仓，窗口/光标/合成格不再有残留。
  assert.doesNotMatch(controller.residueDescription(), /合成格|光标|窗口/)
  assert.match(controller.residueDescription(), /背包 钻石×2/)
})

// 原版在物品栏界面关闭时把 2×2 合成格里的物品退回背包，背包放不下就丢在地上。清理
// 自己从不丢弃，也就不能让服务器替它退回：背包放不下时物品必须留在合成格。
test('grid items a full backpack cannot take back: the cleanup must not make the server drop them', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  fill(f.server, range(9, 45), boxes)
  fill(f.bot.inventory, range(9, 45), copy(boxes))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  f.bot.inventory.updateSlot(1, copy(f.item('diamond', 2)))

  const result = await f.executor.collectNonBackpackResidue()

  assert.deepEqual(f.dropped, [], 'the diamonds must still exist')
  assert.deepEqual(result, { collected: [], blocked: true })
  assert.equal(f.server.slots[1].count, 2)
  assert.deepEqual(clickTrace(f.clicks), [PROBE], 'nothing is picked up that could not be put down')
})

test('recovery assertSettledResidue rereads and clears crafting slots before pending-return verification', async t => {
  const StoreDb = require('../../src/db')
  const CraftLedger = require('../../src/craft/ledger')
  const { DEFAULT_CONFIG } = require('../../src/config')
  const f = menuFixture()
  const db = new StoreDb(':memory:', DEFAULT_CONFIG)
  t.after(() => {
    f.executor.cancel()
    db.close()
  })
  // Reproduce 1.21+ set_player_inventory writing hotbar slot 0 into slots[0] (result slot)
  // and a real crafting input stuck in slots[1] before recovery rechecks pendingReturnChestId.
  staleResultSlot(f)
  f.server.updateSlot(1, copy(f.item('stick', 3)))
  f.bot.inventory.updateSlot(1, copy(f.item('stick', 3)))
  const expectedTotals = f.catalog.aggregatePrismarineItems([f.item('shulker_box', 1), f.item('stick', 3)])
  db.upsertPlayer('alice', 'Alice')
  db.addBalanceItems('alice', expectedTotals)
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const ledger = new CraftLedger(db)
  const id = 'craft:stuck-slots'
  ledger.begin({
    id,
    botId: 'bot-a',
    owner: { uuid: 'alice', username: 'Alice' },
    actor: 'Alice',
    allocations: expectedTotals,
    data: {
      pendingReturnChestId: chest.chestId,
      recoveryPhase: 'storing',
      recoveryBaseline: expectedTotals,
      physicalTotals: expectedTotals,
      accountTotalsAtStart: db.getLedgerTotals()
    }
  })
  let recheckSawCleanSlots = false
  const warehouse = {
    withWarehouseLock: fn => fn(),
    goHomeIfAway: async () => {},
    refreshUnconfirmedCraftReturn: async () => {
      recheckSawCleanSlots = f.bot.inventory.slots.slice(0, 5).every(value => !value) && !f.bot.inventory.selectedItem
      if (!recheckSawCleanSlots) throw new Error('crafting_slots_nonempty')
    },
    depositAllPossible: async () => {
      const items = f.bot.inventory.items()
      const deposited = f.catalog.aggregatePrismarineItems(items)
      for (let slot = 9; slot < 45; slot++) f.bot.inventory.updateSlot(slot, null)
      db.replaceChestSlots(chest.chestId, items.map((item, slot) => ({ ...f.catalog.fromPrismarineItem(item), slot })),
        { owner: 'alice', cause: 'return' })
      return { deposited, leftover: [], stopReason: '' }
    }
  }
  const controller = new CraftController({
    bot: f.bot, db, catalog: f.catalog, config: f.config, warehouse, executor: f.executor,
    botId: 'bot-a', ledger
  })

  const res = await controller.recover()

  assert.equal(recheckSawCleanSlots, true)
  assert.equal(res.status, 'recovered')
  assert.ok(f.bot.inventory.slots.slice(0, 5).every(value => !value))
  assert.equal(ledger.pending('bot-a').length, 0)
})

test('recovery assertSettledResidue rejects clearly when backpack is full and crafting slots stay blocked', async t => {
  const f = menuFixture()
  t.after(() => f.executor.cancel())
  const boxes = f.item('shulker_box', 1)
  fill(f.server, range(9, 45), boxes)
  fill(f.bot.inventory, range(9, 45), copy(boxes))
  f.server.updateSlot(1, copy(f.item('diamond', 2)))
  f.bot.inventory.updateSlot(1, copy(f.item('diamond', 2)))
  const controller = new CraftController({
    bot: f.bot, db: {}, catalog: f.catalog, config: f.config, warehouse: {}, executor: f.executor,
    botId: 'bot-a', ledger: { pending: () => [] }
  })

  await assert.rejects(controller.assertSettledResidue(() => {}), /自愈后仍存在光标\/窗口\/合成格残留：.*合成格1/)
})

function range (from, to) {
  return Array.from({ length: to - from }, (_, index) => from + index)
}

function fill (window, slots, value) {
  for (const slot of slots) window.updateSlot(slot, copy(value))
}
