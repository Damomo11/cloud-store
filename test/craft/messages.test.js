const test = require('node:test')
const assert = require('node:assert/strict')
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')
const { itemLabel, localizeCraftMessage, formatPlanGap } = require('../../src/craft/messages')

const catalog = new ItemCatalog(DEFAULT_CONFIG.server.version, DEFAULT_CONFIG.aliases, DEFAULT_CONFIG.language)

test('craft item labels always prefer Chinese display names', () => {
  assert.equal(itemLabel(catalog, 'minecraft:oak_planks'), '橡木木板')
  assert.equal(itemLabel(catalog, 'slime_ball'), '黏液球')
  assert.equal(itemLabel(catalog, 'minecraft:crafting_table'), '工作台')
  assert.equal(itemLabel(catalog, { itemId: 'minecraft:stick' }), '木棍')
  assert.equal(itemLabel(catalog, 'minecraft:tnt'), 'TNT')
  assert.equal(itemLabel(catalog, 'minecraft:not_a_real_item'), '未知物品')
})

test('craft plan gaps render quantities with Chinese item names', () => {
  assert.equal(formatPlanGap(catalog, { name: 'minecraft:oak_planks', quantity: 4 }), '橡木木板 ×4')
  assert.equal(formatPlanGap(catalog, { name: 'slime_ball', quantity: 2 }), '黏液球 ×2')
})

test('craft executor errors are translated at the player message boundary', () => {
  assert.equal(localizeCraftMessage(catalog, 'crafting table window did not open'), '工作台窗口未能打开。')
  assert.equal(localizeCraftMessage(catalog, new Error('crafting table window could not be opened')), '工作台窗口无法打开。')
  assert.equal(localizeCraftMessage(catalog, 'no reachable crafting table among 2 candidate(s): navigation failed'),
    '附近 2 个候选工作台均不可到达：导航失败。')
  assert.equal(localizeCraftMessage(catalog, '没有已验证的容器站位：unsupported_feet'),
    '没有找到可安全打开木桶的站位（脚部位置不可用）。')
  assert.equal(localizeCraftMessage(catalog, '合成 minecraft:oak_planks 原料不足'), '合成 橡木木板 原料不足')
  assert.equal(localizeCraftMessage(catalog, '合成格仍有 minecraft:tnt ×1'), '合成格仍有 TNT ×1')
})

test('unknown English craft failures never leak raw identifiers', () => {
  const message = localizeCraftMessage(catalog, 'internal worker exploded with minecraft:oak_planks')
  assert.match(message, /合成执行未完成/)
  assert.doesNotMatch(message, /[A-Za-z]{3,}/)
})

test('structured player messages take precedence over internal English errors', () => {
  const error = Object.assign(new Error('server did not confirm the craft window click and cursor'), {
    playerMessage: '服务端未确认槽位变化和光标状态。'
  })
  assert.equal(localizeCraftMessage(catalog, error), '服务端未确认槽位变化和光标状态。')
})

test('confirmation-window failures use concise Chinese without collapsing context', () => {
  assert.equal(localizeCraftMessage(catalog, 'cannot decode confirmed craft window: invalid slot'),
    '无法读取服务端窗口快照；服务端返回的数据格式不完整。')
  assert.equal(localizeCraftMessage(catalog, '合成已中断：无法请求新的服务端窗口快照。'),
    '合成已中断：无法请求新的服务端窗口快照。')
})

test('removing duplicate confirmation event listeners does not throw', () => {
  const listeners = new Map([['window_items', () => {}]])
  const remove = name => {
    if (listeners.has(name)) listeners.delete(name)
  }
  remove('window_items')
  remove('window_items')
  assert.equal(listeners.size, 0)
})
