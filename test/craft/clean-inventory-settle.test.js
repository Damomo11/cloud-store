'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { CraftController } = require('../../src/craft/controller')

// 轻量 fixture：只覆盖清洁检查/自愈链路需要的 bot 表面，不跑完整合成流程。
// 真实 mineflayer 语义由 mock 显式表达：closeWindow 后服务器包会把窗口内容
// 退回背包（光标清空、合成格清空）；顽固的 stale 光标走 settle 的归位兜底。
function fixture (options = {}) {
  const items = options.items ? [...options.items] : []
  const bot = {
    inventory: {
      items: () => items.map(item => ({ ...item })),
      slots: options.slots || new Array(46).fill(null),
      selectedItem: options.selectedItem ? { ...options.selectedItem } : null
    },
    currentWindow: options.currentWindow ? { ...options.currentWindow } : null
  }
  bot.closeWindow = () => {
    bot.currentWindow = null
    if (!options.windowKeepsCursor) bot.inventory.selectedItem = null
    bot.inventory.slots = bot.inventory.slots.map((value, index) => (index < 5 ? null : value))
  }
  bot.clickWindow = async () => {
    bot.inventory.selectedItem = null
  }
  const catalog = {
    aggregatePrismarineItems: list => {
      const totals = new Map()
      for (const item of list) {
        const itemKey = `minecraft:${item.name}`
        const previous = totals.get(itemKey)
        totals.set(itemKey, { itemKey, displayName: item.displayName || item.name, amount: (previous?.amount || 0) + item.count })
      }
      return [...totals.values()]
    },
    fromPrismarineItem: item => ({ ...item, itemKey: `minecraft:${item.name}`, displayName: item.displayName || item.name })
  }
  const controller = new CraftController({
    bot,
    db: {},
    catalog,
    config: { timing: {} },
    warehouse: {},
    executor: options.executor ?? null,
    botId: 'testbot',
    ledger: { pending: () => [] }
  })
  return { controller, bot }
}

// 没有窗口可关、光标也空着，只有本地缓存里的合成格留着一个物品。
function staleCraftingSlotFixture (executor) {
  const slots = new Array(46).fill(null)
  slots[0] = { name: 'shulker_box', displayName: '潜影盒', count: 1 }
  return fixture({ slots, executor })
}

test('幻影窗口残留：settle 自愈后清洁检查通过，不再拒绝开工', async () => {
  const { controller } = fixture({
    currentWindow: { type: 'minecraft:chest', id: 1 },
    // 上次取货/拆盒遗留：窗口未关、光标持物、合成格有幻影物品。
    selectedItem: { name: 'stick', displayName: '木棍', count: 3 },
    slots: (() => {
      const slots = new Array(46).fill(null)
      slots[1] = { name: 'stick', displayName: '木棍', count: 1 }
      return slots
    })()
  })

  assert.ok(controller.hasInventoryResidue())
  await controller.settleResidue()
  assert.equal(controller.bot.currentWindow, null)
  assert.equal(controller.bot.inventory.selectedItem, null)

  // settle 后幻影清空：清洁检查应通过（2026-11-05 金苹果合成即挂在这里）。
  assert.doesNotThrow(() => controller.assertCleanInventory())
})

test('关窗清不掉的顽固光标：settle 归位到背包空槽后清洁检查通过', async () => {
  const { controller } = fixture({
    currentWindow: { type: 'minecraft:barrel', id: 2 },
    selectedItem: { name: 'firework_rocket', displayName: '烟花火箭', count: 64 },
    windowKeepsCursor: true
  })

  await controller.settleResidue()
  assert.equal(controller.bot.inventory.selectedItem, null)
  assert.doesNotThrow(() => controller.assertCleanInventory())
})

test('真背包物品残留：清洁检查报错，且错误信息带具体残留描述', async () => {
  const { controller } = fixture({
    items: [{ name: 'firework_rocket', displayName: '烟花火箭', count: 64 }]
  })

  assert.throws(
    () => controller.assertCleanInventory(),
    error => {
      assert.match(error.message, /需先处理机器人背包、窗口、光标或合成格残留物品/)
      assert.match(error.message, /当前残留/)
      assert.match(error.message, /烟花火箭×64/)
      return true
    }
  )
})

test('光标残留的描述包含物品名：报错可直接定位卡的是什么', () => {
  const { controller } = fixture({
    selectedItem: { name: 'shulker_box', displayName: '潜影盒', count: 1 }
  })

  assert.match(controller.residueDescription(), /光标 潜影盒/)
})

test('本地合成格幻影：开工前先向服务器重读菜单，服务器确认干净就放行', async () => {
  const { controller } = staleCraftingSlotFixture()
  const messages = []
  controller.executor = {
    async prepareInputs (check, unconfirmedMessage) {
      check()
      messages.push(unconfirmedMessage)
      // 服务器重发的完整菜单里合成格是空的，本地视图被它覆盖。
      controller.bot.inventory.slots[0] = null
    }
  }

  await controller.settleStaleMenu()

  assert.doesNotThrow(() => controller.assertCleanInventory())
  assert.match(messages[0], /开工前向服务器重读背包菜单/)
  assert.match(messages[0], /合成格0 潜影盒×1/)
})

test('服务器菜单里合成格确实有物品：开工前照样拦截，并说明是哪一格', async () => {
  const { controller } = staleCraftingSlotFixture()
  controller.executor = {
    async prepareInputs () {
      throw new Error('开工前向服务器重读背包菜单，仍未确认窗口、光标及合成格已清空。')
    }
  }

  await assert.rejects(controller.settleStaleMenu(), /开工前向服务器重读背包菜单/)
  assert.throws(() => controller.assertCleanInventory(), /需先处理/)
})

test('合成格和光标都干净：开工前不向服务器重读菜单', async () => {
  const { controller } = staleCraftingSlotFixture()
  controller.bot.inventory.slots[0] = null
  let rereads = 0
  controller.executor = { async prepareInputs () { rereads++ } }

  await controller.settleStaleMenu()

  assert.equal(rereads, 0)
})

test('新订单开工：本地合成格幻影经服务器确认后不再挡住合成', async () => {
  const { controller } = staleCraftingSlotFixture()
  controller.executor = {
    async prepareInputs () { controller.bot.inventory.slots[0] = null }
  }
  controller.availableItems = () => { throw new Error('preflight passed') }

  await assert.rejects(
    controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'ladder', quantity: 64 }),
    /preflight passed/
  )
  assert.equal(controller.isBusy(), false)
})

test('新订单开工：服务器确认合成格有物品时仍然拒绝', async () => {
  const { controller } = staleCraftingSlotFixture()
  controller.executor = {
    async prepareInputs () { throw new Error('开工前向服务器重读背包菜单，仍未确认窗口、光标及合成格已清空。') }
  }
  controller.availableItems = () => { throw new Error('preflight passed') }

  await assert.rejects(
    controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'ladder', quantity: 64 }),
    /开工前向服务器重读背包菜单/
  )
  assert.equal(controller.isBusy(), false)
})

// 执行器不支持服务端确认点击（旧协议、轻量适配器）：全清理退回本地自愈。
const localOnlyExecutor = {
  collectNonBackpackResidue () { throw new Error('the executor must not be asked without confirmed clicks') },
  supportsConfirmedClicks: () => false
}

test('不支持服务端确认时：光标物品按本地自愈归位到背包空槽', async () => {
  const { controller, bot } = fixture({ selectedItem: { name: 'stick', displayName: '木棍', count: 3 } })
  controller.executor = localOnlyExecutor

  assert.deepEqual(await controller.collectNonBackpackResidue(), { collected: [], blocked: false })
  assert.equal(bot.inventory.selectedItem, null)
  assert.doesNotThrow(() => controller.assertCleanInventory())
})

test('不支持服务端确认且背包放不下光标物品：返回 blocked，不抛错', async () => {
  const slots = new Array(46).fill(null)
  const box = { name: 'shulker_box', displayName: '潜影盒', count: 1, stackSize: 1 }
  for (let slot = 9; slot < 45; slot++) slots[slot] = { ...box }
  const { controller, bot } = fixture({ slots, selectedItem: { ...box } })
  controller.executor = localOnlyExecutor

  assert.deepEqual(await controller.collectNonBackpackResidue(), { collected: [], blocked: true })
  assert.equal(bot.inventory.selectedItem.name, 'shulker_box')
})

test('不支持服务端确认且合成格里留着物品：如实报告仍有物品没收回', async () => {
  const slots = new Array(46).fill(null)
  slots[1] = { name: 'stick', displayName: '木棍', count: 2 }
  const { controller } = fixture({ slots })
  controller.executor = localOnlyExecutor

  assert.deepEqual(await controller.collectNonBackpackResidue(), { collected: [], blocked: true })
  assert.equal(controller.bot.inventory.slots[1].count, 2)
})

test('settleResidue 在 clickWindow 挂起时可被取消并释放 controller.isBusy()', async () => {
  const { controller, bot } = fixture({
    selectedItem: { name: 'stick', displayName: '木棍', count: 2 }
  })
  bot.clickWindow = () => new Promise(() => {})

  const runPromise = controller.run({ actor: 'Alice', owner: { uuid: 'alice' }, item: 'stick', quantity: 1 })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(controller.isBusy(), true)

  controller.cancel('connection invalidated')
  await assert.rejects(runPromise, /connection invalidated/)
  assert.equal(controller.isBusy(), false)
})

test('settleResidue 在 clickWindow 挂起超过 confirmTimeoutMs 后超时退出', async () => {
  const { controller, bot } = fixture({
    selectedItem: { name: 'stick', displayName: '木棍', count: 2 }
  })
  controller.config = { timing: {}, craft: { confirmTimeoutMs: 1000 } }
  bot.clickWindow = () => new Promise(() => {})

  await assert.rejects(controller.settleResidue(), /光标残留归位超时/)
})
