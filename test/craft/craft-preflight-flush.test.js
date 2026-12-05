'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const Warehouse = require('../../src/warehouse')
const Service = require('../../src/service')
const { AsyncMutex } = require('../../src/taskPool')
const { DEFAULT_CONFIG } = require('../../src/config')

// 真实 SQLite + 服务层 + 入库记账封装 + 控制器全链；仅模拟容器/移动/物品转移。
// 覆盖 runCraftCommand 的合成前残留回库（复用每次存入前的 flushResidual 归属规则）。
function preflightFixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(config.server.version)
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const db = new StoreDb(':memory:', config)
  let inventory = []
  const stored = new Map()
  const slotOf = new Map()
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  // 实物变化带着上下文写进格子账：物品落进谁的格子就记到谁名下，取走的由流程自己解释。
  // 夹具不手工加减余额，记了多少全由 db 的格子账逻辑决定。
  function refresh (context = {}) {
    db.replaceChestSlots(chest.chestId, [...stored.values()].filter(item => item.count > 0)
      .map(item => ({ ...catalog.fromPrismarineItem(item), slot: slotOf.get(catalog.fromPrismarineItem(item).itemKey) })), context)
  }
  function addToStored (item, count) {
    const key = catalog.fromPrismarineItem(item).itemKey
    if (!stored.has(key)) {
      stored.set(key, make(item.name, 0))
      slotOf.set(key, slotOf.size)
    }
    stored.get(key).count += count
  }
  const bot = new (require('node:events').EventEmitter)()
  bot._client = new (require('node:events').EventEmitter)()
  bot.inventory = { items: () => inventory, selectedItem: null, slots: new Array(46).fill(null) }
  bot.username = 'CraftBot'
  bot.currentWindow = null
  bot.closeWindow = () => { bot.currentWindow = null }
  bot.clickWindow = async slot => {
    if (!bot.inventory.selectedItem || slot < 9 || slot >= 45 || bot.inventory.slots[slot]) return
    const moved = bot.inventory.selectedItem
    bot.inventory.selectedItem = null
    bot.inventory.slots[slot] = moved
    inventory.push(moved)
  }

  const executor = {
    execute: async ({ step, triggers = 1 }) => {
      const before = catalog.aggregatePrismarineItems(inventory)
      inventory = [make(step.result.name, step.result.count * triggers)]
      const after = catalog.aggregatePrismarineItems(inventory)
      return { before, after, consumed: before, produced: after }
    },
    preview: (step, triggers = 1) => ({
      expectedConsumed: catalog.aggregatePrismarineItems(inventory),
      expectedProduced: [{ ...catalog.fromPrismarineItem(make(step.result.name, step.result.count * triggers)) }]
    }),
    cancel: () => {},
    isBusy: () => false
  }

  function storeAll (context) {
    const deposited = catalog.aggregatePrismarineItems(inventory)
    for (const item of inventory) addToStored(item, item.count)
    inventory = []
    // 入库只搬背包格；窗口、光标和合成格不归它管。
    bot.inventory.slots.forEach((value, slot) => { if (slot >= 9) bot.inventory.slots[slot] = null })
    refresh(context)
    return { deposited, leftover: [] }
  }

  // 只替换实物搬运（移动、取料、把背包放进唯一那个桶）；入库记账封装是真实的，
  // 余额跟着格子账走，和线上一样。
  const warehouse = Object.assign(new Warehouse(bot, db, catalog, config, new AsyncMutex()), {
    withWarehouseLock: Warehouse.prototype.withWarehouseLock,
    goHomeIfAway: async () => {},
    withdrawAllocationsLocked: async allocations => {
      const withdrawn = []
      for (const a of allocations) {
        const count = Math.min(a.amount, stored.get(a.itemKey)?.count || 0)
        if (count) {
          const source = stored.get(a.itemKey)
          source.count -= count
          inventory.push(make(source.name, count))
          withdrawn.push({ ...db.getItemByKey(a.itemKey), amount: count })
        }
      }
      refresh({ cause: 'craft', takeKeys: allocations.map(a => a.itemKey) })
      return { withdrawn, missing: allocations.filter(a => !withdrawn.some(w => w.itemKey === a.itemKey && w.amount === a.amount)) }
    },
    depositAllPossible: async options => {
      const result = storeAll({
        cause: options.craftBatch ? 'craft' : 'deposit',
        owner: String(options.ownerUuid || config.momoOwner),
        creditClaims: options.alreadyCredited
      })
      return { deposited: result.deposited, stopReason: '' }
    }
  })

  const service = new Service(bot, db, catalog, warehouse, config)
  bot._craftingExecutor = executor
  service.craftLedger()
  const messages = []
  service.msg = (to, message) => { messages.push(String(message)) }
  service.getPlayer = username => ({ uuid: username.toLowerCase(), username })
  service.validateCraftOwner = () => {}

  // 预置某位主人名下的库存：东西落在他名下的格子里，余额由格子账给出。
  function seed (owner, name, count) {
    const row = catalog.fromPrismarineItem(make(name, count))
    addToStored(make(name, 1), count)
    refresh({ cause: 'deposit', owner })
    return row
  }

  const command = { player: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, target: { name: 'stick', quantity: 4 } }
  return {
    db, config, catalog, bot, warehouse, executor, seed, stored, make, refresh, service, messages, command,
    setInventory: items => { inventory = items },
    getInventory: () => inventory,
    balance: (owner, name) => (db.getOwnerItemsByItemId(owner, `minecraft:${name}`) || []).reduce((sum, item) => sum + item.amount, 0),
    transactionCount: type => db.db.prepare('SELECT COUNT(*) AS n FROM transactions WHERE type=?').get(type).n,
    close: () => db.close()
  }
}

test('合成前背包有实物残留：按归属回仓(momo)后照常开工合成', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    // 机器人捡拾的零散残留（无任何恢复任务可解释）。
    f.setInventory([f.make('cobblestone', 3)])

    const result = await f.service.runCraftCommand(f.command)
    assert.equal(result.status, 'complete')

    // 残留物归 momo：记账 + 实物回仓，背包清空。
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.transactionCount('residual_to_momo'), 1)
    assert.equal(f.stored.get(f.catalog.fromPrismarineItem(f.make('cobblestone', 1)).itemKey).count, 3)
    assert.deepEqual(f.getInventory(), [])
    // 合成本身完成：alice 得到木棍，事务齐全。
    assert.equal(f.balance('alice', 'stick'), 4)
    assert.equal(f.transactionCount('craft_consume'), 1)
    assert.equal(f.transactionCount('craft_produce'), 1)
    // 玩家收到清理提示。
    assert.equal(f.messages.some(message => /残留.*回仓/.test(message)), true)
    assert.equal(f.service.craftLedger().pending().length, 0)
  } finally { f.close() }
})

test('窗口/光标/合成格异常时直接关窗归位，随清理回仓后照常开工', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([f.make('cobblestone', 3)])
    // 上次操作遗留的未关窗口 + 持物光标。
    f.bot.currentWindow = { type: 'minecraft:chest', id: 7 }
    f.bot.inventory.selectedItem = f.make('dirt', 2)
    // 关窗把光标物退回背包（模拟服务器行为）。
    f.bot.closeWindow = () => {
      f.bot.currentWindow = null
      f.setInventory([...f.getInventory(), f.bot.inventory.selectedItem])
      f.bot.inventory.selectedItem = null
    }

    const result = await f.service.runCraftCommand(f.command)
    assert.equal(result.status, 'complete')

    // 窗已关；光标物与背包杂物全部随清理归 momo 回仓。
    assert.equal(f.bot.currentWindow, null)
    assert.equal(f.bot.inventory.selectedItem, null)
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.balance(f.config.momoOwner, 'dirt'), 2)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.balance('alice', 'stick'), 4)
    assert.equal(f.transactionCount('craft_consume'), 1)
  } finally { f.close() }
})

test('背包干净时直接开工，不触发清理提示（回归）', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([])

    const result = await f.service.runCraftCommand(f.command)
    assert.equal(result.status, 'complete')
    assert.equal(f.balance('alice', 'stick'), 4)
    assert.equal(f.messages.some(message => /残留.*回仓/.test(message)), false)
  } finally { f.close() }
})

test('背包全满且光标持物时先回存背包，再归位并回存光标物品', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const boxes = Array.from({ length: 36 }, () => f.make('shulker_box', 1))
    f.setInventory(boxes)
    boxes.forEach((item, index) => { f.bot.inventory.slots[9 + index] = item })
    f.bot.inventory.selectedItem = f.make('shulker_box', 1)

    const result = await f.service.runCraftCommand(f.command)

    assert.equal(result.status, 'complete')
    assert.equal(f.bot.inventory.selectedItem, null)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 37)
    assert.equal(f.stored.get(f.catalog.fromPrismarineItem(f.make('shulker_box', 1)).itemKey).count, 37)
    assert.equal(f.transactionCount('residual_to_momo'), 2)
  } finally { f.close() }
})

// 非背包区域全清理由执行器按服务器菜单完成；这里只替换它的结果，覆盖服务层怎么用它。
function confirmedCleanup (f, collect) {
  Object.assign(f.executor, { collectNonBackpackResidue: collect, supportsConfirmedClicks: () => true })
}

test('背包之外没有残留：开工前不做全清理，照旧只回存背包', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([f.make('cobblestone', 3)])
    let cleanups = 0
    confirmedCleanup(f, async () => { cleanups++; return { collected: [], blocked: false } })

    const result = await f.service.runCraftCommand(f.command)

    assert.equal(result.status, 'complete')
    assert.equal(cleanups, 0)
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.messages.filter(message => /残留.*回仓/.test(message)).length, 1)
  } finally { f.close() }
})

test('任务已取消：清理不发出任何点击就中止，不记账', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([f.make('cobblestone', 3)])
    f.bot.inventory.slots[1] = f.make('dirt', 5)
    let cleanups = 0
    confirmedCleanup(f, async () => { cleanups++; return { collected: [], blocked: false } })
    f.service.active = { cancelled: true }

    await assert.rejects(f.service.runCraftCommand(f.command), error => {
      assert.match(error.message, /任务已取消/)
      assert.equal(error.silent, true)
      return true
    })

    assert.equal(cleanups, 0)
    assert.equal(f.transactionCount('residual_to_momo'), 0)
    assert.equal(f.transactionCount('craft_consume'), 0)
    assert.deepEqual(f.getInventory().map(item => [item.name, item.count]), [['cobblestone', 3]])
    assert.equal(f.bot.inventory.slots[1].count, 5)
  } finally {
    f.service.active = null
    f.close()
  }
})

test('本地合成格幻影：开工前先向服务器确认，背包确实为空就直接开工，不发清理提示', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([])
    f.bot.inventory.slots[0] = f.make('shulker_box', 1)
    let rereads = 0
    confirmedCleanup(f, async () => {
      rereads++
      f.bot.inventory.slots[0] = null
      return { collected: [], blocked: false }
    })

    const result = await f.service.runCraftCommand(f.command)

    assert.equal(result.status, 'complete')
    assert.equal(rereads, 1)
    assert.equal(f.messages.some(message => /残留.*回仓/.test(message)), false)
    assert.equal(f.transactionCount('residual_to_momo'), 0)
    assert.equal(f.balance('alice', 'stick'), 4)
  } finally { f.close() }
})

test('服务器确认合成格和光标有物品：收回背包后随清理回仓，照常开工', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([f.make('cobblestone', 3)])
    // 本地视图：合成格里一个潜影盒，光标上 5 个泥土。
    f.bot.inventory.slots[1] = f.make('shulker_box', 1)
    f.bot.inventory.selectedItem = f.make('dirt', 5)
    confirmedCleanup(f, async () => {
      f.setInventory([...f.getInventory(), f.bot.inventory.selectedItem, f.bot.inventory.slots[1]])
      f.bot.inventory.slots[1] = null
      f.bot.inventory.selectedItem = null
      return { collected: [], blocked: false }
    })

    const result = await f.service.runCraftCommand(f.command)

    assert.equal(result.status, 'complete')
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.balance(f.config.momoOwner, 'dirt'), 5)
    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 1)
    assert.equal(f.transactionCount('residual_to_momo'), 1)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.balance('alice', 'stick'), 4)
    assert.equal(f.messages.filter(message => /残留.*回仓/.test(message)).length, 1)
  } finally { f.close() }
})

test('背包放不下的非背包残留：先回存背包，再收一次并回仓', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    const boxes = Array.from({ length: 36 }, () => f.make('shulker_box', 1))
    f.setInventory(boxes)
    boxes.forEach((item, index) => { f.bot.inventory.slots[9 + index] = item })
    f.bot.inventory.selectedItem = f.make('shulker_box', 1)
    const backpackWhenAsked = []
    confirmedCleanup(f, async () => {
      backpackWhenAsked.push(f.getInventory().length)
      if (backpackWhenAsked.length === 1) return { collected: [], blocked: true }
      f.setInventory([...f.getInventory(), f.bot.inventory.selectedItem])
      f.bot.inventory.selectedItem = null
      return { collected: [], blocked: false }
    })

    const result = await f.service.runCraftCommand(f.command)

    assert.equal(result.status, 'complete')
    assert.deepEqual(backpackWhenAsked, [36, 0])
    assert.equal(f.bot.inventory.selectedItem, null)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 37)
    assert.equal(f.transactionCount('residual_to_momo'), 2)
  } finally { f.close() }
})

test('服务器不确认菜单：不开工、不记账，背包与合成格保持原样', async () => {
  const f = preflightFixture()
  try {
    f.seed('alice', 'oak_planks', 2)
    f.setInventory([f.make('cobblestone', 3)])
    f.bot.inventory.slots[1] = f.make('dirt', 5)
    confirmedCleanup(f, async () => { throw new Error('向服务器重读背包菜单未获确认，窗口、光标及合成格保持原样；请稍后重试或人工核对。') })

    await assert.rejects(f.service.runCraftCommand(f.command), /未获确认/)

    assert.deepEqual(f.getInventory().map(item => [item.name, item.count]), [['cobblestone', 3]])
    assert.equal(f.bot.inventory.slots[1].count, 5)
    assert.equal(f.transactionCount('residual_to_momo'), 0)
    assert.equal(f.transactionCount('craft_consume'), 0)
  } finally { f.close() }
})

test('!清空背包：窗口、光标和合成格里的物品先收回背包再入库，并说明收回了什么', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([])
    // 背包是空的，只有 2×2 合成格里留着 5 个泥土。
    f.bot.inventory.slots[1] = f.make('dirt', 5)
    confirmedCleanup(f, async () => {
      const item = f.bot.inventory.slots[1]
      f.bot.inventory.slots[1] = null
      f.setInventory([item])
      return { collected: [{ ...f.catalog.fromPrismarineItem(item), amount: 5 }], blocked: false }
    })

    await f.service.handleClearBackpack('Alice')

    assert.equal(f.balance(f.config.momoOwner, 'dirt'), 5)
    assert.equal(f.transactionCount('residual_to_momo'), 0)
    assert.ok(f.messages.some(message => /已把窗口、光标和合成格里的物品收回背包/.test(message) && / x5/.test(message)))
    assert.ok(f.messages.some(message => /背包已清空/.test(message)))
  } finally { f.close() }
})

test('!清空背包：本地背包看起来是空的，也先向服务器确认再回答', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([])
    let attempts = 0
    confirmedCleanup(f, async () => { attempts++; return { collected: [], blocked: false } })

    await f.service.handleClearBackpack('Alice')

    assert.equal(attempts, 1)
    assert.deepEqual(f.messages, ['CraftBot 背包空空的，没有需要清理的物品。'])
  } finally { f.close() }
})

test('!清空背包：本地视图把背包里的物品记到了别的格子上时，按服务器菜单找回并入库', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([])
    // 服务器重发的菜单把物品放回背包格。
    confirmedCleanup(f, async () => {
      f.setInventory([f.make('shulker_box', 1)])
      return { collected: [], blocked: false }
    })

    await f.service.handleClearBackpack('Alice')

    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 1)
    assert.ok(f.messages.some(message => /背包已清空/.test(message)))
    assert.equal(f.messages.some(message => /背包空空的/.test(message)), false)
  } finally { f.close() }
})

test('!清空背包：背包有东西、背包之外没有残留时不问服务器，照旧直接入库', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([f.make('cobblestone', 3)])
    let attempts = 0
    confirmedCleanup(f, async () => { attempts++; return { collected: [], blocked: false } })

    await f.service.handleClearBackpack('Alice')

    assert.equal(attempts, 0)
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
  } finally { f.close() }
})

test('!清空背包：服务器不确认时不动非背包区域，背包照清，只尝试一次并提示人工核对', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([f.make('cobblestone', 3)])
    f.bot.inventory.slots[1] = f.make('dirt', 5)
    let attempts = 0
    confirmedCleanup(f, async () => { attempts++; throw new Error('向服务器重读背包菜单未获确认') })

    await f.service.handleClearBackpack('Alice')

    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(attempts, 1)
    assert.ok(f.messages.some(message => /清理窗口、光标或合成格残留未完成（向服务器重读背包菜单未获确认），这些物品保持原样/.test(message)))
    assert.ok(f.messages.some(message => /窗口、光标或合成格里还有物品没能收回背包，请人工核对/.test(message)))
    assert.equal(f.bot.inventory.slots[1].count, 5)
  } finally { f.close() }
})

test('!清空背包：背包为空而合成格里的物品收不回来时，不再回答"背包空空的"', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([])
    f.bot.inventory.slots[1] = f.make('dirt', 5)
    confirmedCleanup(f, async () => { throw new Error('向服务器重读背包菜单未获确认') })

    await f.service.handleClearBackpack('Alice')

    assert.deepEqual(f.messages, [
      'CraftBot 清理窗口、光标或合成格残留未完成（向服务器重读背包菜单未获确认），这些物品保持原样。',
      'CraftBot 背包空空的；窗口、光标或合成格里的物品没能收回背包，请稍后重试或人工核对。'
    ])
    assert.equal(f.transactionCount('deposit'), 0)
  } finally { f.close() }
})

test('!清空背包：背包放不下的窗口、光标、合成格物品，背包入库后自动再收一次并入库', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([f.make('cobblestone', 3)])
    f.bot.inventory.selectedItem = f.make('shulker_box', 1)
    const backpackWhenAsked = []
    confirmedCleanup(f, async () => {
      backpackWhenAsked.push(f.getInventory().length)
      if (f.getInventory().length) return { collected: [], blocked: true }
      const item = f.bot.inventory.selectedItem
      f.bot.inventory.selectedItem = null
      f.setInventory([item])
      return { collected: [{ ...f.catalog.fromPrismarineItem(item), amount: 1 }], blocked: false }
    })

    await f.service.handleClearBackpack('Alice')

    assert.deepEqual(backpackWhenAsked, [1, 0])
    assert.equal(f.bot.inventory.selectedItem, null)
    assert.deepEqual(f.getInventory(), [])
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 1)
    assert.equal(f.messages.filter(message => /背包已清空/.test(message)).length, 2)
    assert.ok(f.messages.some(message => /已把窗口、光标和合成格里的物品收回背包/.test(message)))
    assert.equal(f.messages.some(message => /请人工核对/.test(message)), false)
  } finally { f.close() }
})

test('!清空背包：两次都放不下时物品留在原地，如实提示人工核对', async () => {
  const f = preflightFixture()
  try {
    f.setInventory([f.make('cobblestone', 3)])
    f.bot.inventory.selectedItem = f.make('shulker_box', 1)
    let attempts = 0
    confirmedCleanup(f, async () => { attempts++; return { collected: [], blocked: true } })

    await f.service.handleClearBackpack('Alice')

    assert.equal(attempts, 2)
    assert.equal(f.balance(f.config.momoOwner, 'cobblestone'), 3)
    assert.equal(f.balance(f.config.momoOwner, 'shulker_box'), 0)
    assert.equal(f.bot.inventory.selectedItem.name, 'shulker_box')
    assert.ok(f.messages.some(message => /请人工核对/.test(message)))
  } finally { f.close() }
})
