'use strict'

// 云仓库的基础动作命令实现（移植自 momo-bot-platform smart-runtime/commands.js）。
// 平台侧的对应实现由本文件同源维护；改这里时同步检查平台仓库是否需要跟随。
// 与平台版差异：
// - 物品中文名别名表不带（cloud-store 有自己的 zh_cn 语言文件 + catalog），
//   normalizeItemId 只做“省略命名空间补全”；
// - 不含平台的定时任务/自动吃饭等持续控制器（云仓库 bot 有自己的任务池），
//   只移植玩家手动触发的基础动作。

const { Vec3 } = require('vec3')
const { goals } = require('mineflayer-pathfinder')
// equip/toss 前关挡路窗口用：waitForMenuUpdate 在 menuView（与平台 menuView
// 同源）。require 放函数体内避免模块加载环（menuView 不依赖 botActions，
// 这里只是保持依赖方向单一）。
let waitForMenuUpdateLazy = null
function waitForMenuUpdate (bot, action, options = {}) {
  if (!waitForMenuUpdateLazy) waitForMenuUpdateLazy = require('./menuView').waitForMenuUpdate
  return waitForMenuUpdateLazy(bot, action, options)
}

const OFF_HAND_SLOT = 45

function delay (milliseconds) {
  return new Promise(resolve => setTimeout(resolve, Math.max(0, Number(milliseconds) || 0)))
}

async function waitUntil (predicate, timeoutMilliseconds, intervalMilliseconds = 100) {
  const deadline = Date.now() + Math.max(0, Number(timeoutMilliseconds) || 0)
  while (!(await Promise.resolve(predicate()))) {
    if (Date.now() >= deadline) return false
    await delay(Math.min(100, Math.max(0, deadline - Date.now()), intervalMilliseconds))
  }
  return true
}

// ---------- 物品 ----------

function normalizeItemId (value) {
  const text = String(value || '').trim().toLowerCase()
  if (!text) return ''
  return text.includes(':') ? text : `minecraft:${text}`
}

function displayItemId (value) {
  return normalizeItemId(value) || '物品'
}

function findInventoryItem (bot, itemId) {
  const target = normalizeItemId(itemId)
  if (!target || !bot?.inventory?.items) return null
  return bot.inventory.items().find(item => normalizeItemId(item?.name) === target)
}

// equip/clickWindow 的硬限制（平台 2026-12-11 实锤）：mineflayer 的窗口点击
// 走的永远是 bot.currentWindow（没开窗才是背包）。有菜单/容器开着时把物品
// 拿主手，点击包带的是那个窗口的 windowId+槽位号——编号语义完全错位，
// 服务器直接拒绝交易，equip 失败（「拿出 脚手架」被 GUI 挡住全挂）。
// 执行背包操作前把挡路的窗口关掉——无论谁开的。
async function closeBlockingWindow (bot, options = {}) {
  if (!bot.currentWindow) return
  if (typeof bot.closeWindow !== 'function') return
  const window = bot.currentWindow
  try {
    await waitForMenuUpdate(bot, () => bot.closeWindow(window), options)
  } catch {}
}

async function collectItemToHand (bot, itemId) {
  if (!bot.entity || !bot.inventory || typeof bot.equip !== 'function') throw new Error('机器人尚未进入服务器。')
  const target = displayItemId(itemId)
  const item = findInventoryItem(bot, itemId)
  if (!item) throw new Error(target)
  // 有窗口开着时 equip 会点错窗口（见 closeBlockingWindow 注释）：先关。
  await closeBlockingWindow(bot)
  await bot.equip(item, 'hand')
  return { item: item.name || target }
}

async function moveHeldItemToOffhand (bot) {
  if (!bot.entity || !bot.inventory || typeof bot.equip !== 'function') throw new Error('机器人尚未进入服务器。')
  const heldItem = bot.heldItem
  const item = heldItem || bot.inventory.slots?.[OFF_HAND_SLOT]
  if (!item) {
    const error = new Error('主手和副手都没有物品。')
    error.code = 'HAND_EMPTY'
    throw error
  }
  const destination = heldItem ? 'off-hand' : 'hand'
  // 有窗口开着时 equip 会点错窗口（见 closeBlockingWindow 注释）：先关。
  await closeBlockingWindow(bot)
  await bot.equip(item, destination)
  return { destination, item: item.name || '物品' }
}

async function discardInventoryItems (bot, itemId) {
  if (!bot.entity || !bot.inventory || typeof bot.tossStack !== 'function') throw new Error('机器人尚未进入服务器。')
  const target = displayItemId(itemId)
  if (!findInventoryItem(bot, target)) {
    const error = new Error(target)
    error.code = 'ITEM_MISSING'
    throw error
  }
  // 有窗口开着时 tossStack 的点击会点错窗口（见 closeBlockingWindow 注释）：先关。
  await closeBlockingWindow(bot)
  let stacks = 0
  let items = 0
  while (true) {
    const item = findInventoryItem(bot, target)
    if (!item) return { item: target, stacks, items }
    if (stacks >= 64) {
      const error = new Error('库存状态长时间未更新，已停止继续丢弃。')
      error.droppedStacks = stacks
      error.droppedItems = items
      throw error
    }
    try {
      await bot.tossStack(item)
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause))
      error.droppedStacks = stacks
      error.droppedItems = items
      throw error
    }
    stacks += 1
    items += Number(item.count || 0)
  }
}

// ---------- 玩家/实体 ----------

function findPlayerEntity (bot, username) {
  const target = String(username || '').toLowerCase()
  if (!target) return null
  return Object.values(bot.entities || {}).find(row => row?.type === 'player' && String(row.username || '').toLowerCase() === target) || null
}

// 最近的“其他玩家”：排除 bot 自身（mineflayer 会把自身也放进 bot.entities，
// type 同样是 'player'、距离 0），否则“最近的玩家”永远是自己。
function nearestPlayerEntity (bot) {
  if (!bot?.entities) return null
  const origin = bot.entity?.position
  if (!origin) return null
  let nearest = null
  let nearestDistance = Infinity
  for (const entity of Object.values(bot.entities)) {
    if (isSelfEntity(bot, entity)) continue
    if (entity?.type !== 'player' || !entity.position || typeof entity.position.distanceTo !== 'function') continue
    const distance = origin.distanceTo(entity.position)
    if (distance < nearestDistance) {
      nearest = entity
      nearestDistance = distance
    }
  }
  return nearest
}

function isSelfEntity (bot, entity) {
  if (!entity) return false
  if (entity === bot?.entity) return true
  const selfId = bot?.entity?.id
  if (selfId != null && entity.id === selfId) return true
  const selfName = String(bot?.username || '').toLowerCase()
  return Boolean(selfName) && String(entity.username || '').toLowerCase() === selfName
}

async function lookAtPlayer (bot, username) {
  const entity = findPlayerEntity(bot, username)
  if (!entity) throw new Error('player missing')
  if (typeof bot.lookAt !== 'function') throw new Error('机器人无法调整视角。')
  await bot.lookAt(entity.position.offset(0, 1.2, 0), true)
  return { username: entity.username || username }
}

// ---------- 矿车/坐骑 ----------

function isMinecartEntity (entity) {
  return /minecart/i.test(`${entity?.name || ''} ${entity?.displayName || ''}`)
}

function hasValidVehicleAttachment (bot, vehicle = bot.vehicle) {
  if (!vehicle) return false
  if (vehicle.id != null && bot.entities && bot.entities[vehicle.id] !== vehicle) return false
  if (Array.isArray(vehicle.passengers) && bot.entity && !vehicle.passengers.includes(bot.entity)) return false
  if (bot.entity?.vehicle && bot.entity.vehicle !== vehicle) return false
  return true
}

function clearStaleVehicleReference (bot) {
  const vehicle = bot.vehicle
  if (!vehicle || hasValidVehicleAttachment(bot, vehicle)) return false
  if (bot.entity?.vehicle === vehicle) bot.entity.vehicle = null
  bot.vehicle = null
  return true
}

async function mountNearestMinecart (bot, maxDistance = 6) {
  const minecart = bot.nearestEntity(isMinecartEntity)
  const distance = minecart && bot.entity?.position?.distanceTo?.(minecart.position)
  if (!minecart || !Number.isFinite(distance) || distance > maxDistance) return { status: 'missing' }
  clearStaleVehicleReference(bot)
  bot.mount(minecart)
  return { status: await waitUntil(() => bot.vehicle === minecart && hasValidVehicleAttachment(bot, minecart), 3000) ? 'mounted' : 'failed' }
}

async function dismountVehicle (bot) {
  clearStaleVehicleReference(bot)
  if (!bot.vehicle) return { status: 'missing' }
  if (typeof bot.dismount === 'function') {
    bot.dismount()
    if (await waitUntil(() => !bot.vehicle, 1500, 50)) return { status: 'dismounted' }
  }
  if (typeof bot.setControlState === 'function') {
    bot.setControlState('sneak', true)
    try {
      return { status: await waitUntil(() => !bot.vehicle, 3000) ? 'dismounted' : 'failed' }
    } finally {
      bot.setControlState('sneak', false)
    }
  }
  if (typeof bot.dismount === 'function') {
    bot.dismount()
    return { status: await waitUntil(() => !bot.vehicle, 3000) ? 'dismounted' : 'failed' }
  }
  return { status: 'failed' }
}

// ---------- kiss（潜行右键玩家一次） ----------

async function kissPlayer (bot, username) {
  if (!/^[A-Za-z0-9_]{3,16}$/.test(String(username || '')) || !bot.entity?.position ||
      typeof bot.setControlState !== 'function' || typeof bot.lookAt !== 'function' || typeof bot._client?.write !== 'function') {
    throw new Error('机器人尚未进入服务器或玩家名无效。')
  }
  const findTarget = () => Object.values(bot.entities || {}).find(entity =>
    entity?.type === 'player' && entity !== bot.entity && entity.id !== bot.entity.id &&
    Number.isInteger(entity.id) && String(entity.username || '').toLowerCase() === username.toLowerCase())
  const target = findTarget()
  const inReach = entity => {
    const distance = bot.entity?.position?.distanceTo?.(entity?.position)
    return Number.isFinite(distance) && distance <= 5
  }
  if (!target?.position || !inReach(target)) throw new Error('5 格内未找到目标玩家。')
  const hitY = Math.max(0.8, Number(target.height || 1.8) * 0.65)
  try {
    bot.setControlState('sneak', true)
    await bot.lookAt(target.position.offset(0, hitY, 0), true)
    // lookAt 可能让位于移动/断线包：单次交互前立即复核，目标移动或消失则跳过。
    if (findTarget() !== target || !inReach(target)) throw new Error('目标玩家已离开交互范围。')
    bot._client.write('use_entity', { target: target.id, mouse: 2, x: 0, y: hitY, z: 0, sneaking: true, hand: 0 })
  } finally {
    bot.setControlState('sneak', false)
  }
  return target.username
}

// ---------- 右键/放置/挖掘/攻击（准星几何） ----------

async function rightClickTarget (bot, args) {
  if (args.length === 1 && args[0] === '准星') {
    const target = blockAtCursorTarget(bot)
    activateBlockAtCursorWithoutLook(bot, target)
    return
  }
  if (args.length === 1) {
    const entity = Object.values(bot.entities || {}).filter(row => row?.type === 'player' && String(row.username || '').toLowerCase() === String(args[0]).toLowerCase())[0]
    if (!entity || !Number.isInteger(entity.id) || typeof bot._client?.write !== 'function') throw new Error('player missing')
    const distance = bot.entity?.position?.distanceTo?.(entity.position)
    if (!Number.isFinite(distance) || distance > 4.5) throw new Error('player out of reach')
    const hitY = Math.max(0.8, Number(entity.height || 1.8) * 0.65)
    if (typeof bot.lookAt === 'function') await bot.lookAt(entity.position.offset(0, hitY, 0), true)
    bot._client.write('use_entity', {
      target: entity.id,
      mouse: 2,
      x: 0,
      y: hitY,
      z: 0,
      sneaking: false,
      hand: 0
    })
    return
  }
  const point = parseCoordinates(args)
  const block = point && bot.blockAt?.(new Vec3(point.x, point.y, point.z))
  if (!block || block.name === 'air' || typeof bot.activateBlock !== 'function') throw new Error('block missing')
  await bot.activateBlock(block)
}

const BLOCK_FACE_VECTORS = Object.freeze({
  0: new Vec3(0, -1, 0),
  1: new Vec3(0, 1, 0),
  2: new Vec3(0, 0, -1),
  3: new Vec3(0, 0, 1),
  4: new Vec3(-1, 0, 0),
  5: new Vec3(1, 0, 0)
})

function pointInsideBlockShapes (shapes, point) {
  return shapes.some(shape => point.x >= shape[0] && point.x <= shape[3] && point.y >= shape[1] && point.y <= shape[4] && point.z >= shape[2] && point.z <= shape[5])
}

function cursorFaceId (block, cursor) {
  if (!Array.isArray(block?.shapes) || !block.shapes.length) return block?.face
  const sampleDistance = 0.0001
  const exposedFaces = Object.entries(BLOCK_FACE_VECTORS).filter(([, normal]) => {
    const inside = cursor.minus(normal.scaled(sampleDistance))
    const outside = cursor.plus(normal.scaled(sampleDistance))
    return pointInsideBlockShapes(block.shapes, inside) && !pointInsideBlockShapes(block.shapes, outside)
  })
  return exposedFaces.length === 1 ? Number(exposedFaces[0][0]) : block.face
}

function blockAtCursorTarget (bot, maxDistance = 4.5) {
  if (!bot.entity || typeof bot.blockAtCursor !== 'function') throw new Error('机器人尚未进入服务器。')
  const block = bot.blockAtCursor(maxDistance)
  if (!block || block.name === 'air') throw new Error('准星没有指向可交互的方块。')
  const cursor = block.intersect?.minus ? block.intersect.minus(block.position) : new Vec3(0.5, 0.5, 0.5)
  const faceId = cursorFaceId(block, cursor)
  const face = BLOCK_FACE_VECTORS[faceId]
  if (!face) throw new Error('准星没有指向可交互的方块。')
  return { block, face, faceId, cursor }
}

function activateBlockWithoutLook (bot, block, faceId = 1, cursor = new Vec3(0.5, 1, 0.5)) {
  if (!block?.position || typeof bot.supportFeature !== 'function' || typeof bot._client?.write !== 'function' || typeof bot.swingArm !== 'function') throw new Error('机器人尚未进入服务器。')
  const base = { location: block.position, direction: faceId }
  if (bot.supportFeature('blockPlaceHasHeldItem')) {
    const Item = require('prismarine-item')(bot.registry)
    bot._client.write('block_place', {
      ...base,
      heldItem: Item.toNotch(bot.heldItem),
      cursorX: cursor.scaled(16).x,
      cursorY: cursor.scaled(16).y,
      cursorZ: cursor.scaled(16).z
    })
  } else if (bot.supportFeature('blockPlaceHasHandAndIntCursor')) {
    bot._client.write('block_place', {
      ...base,
      hand: 0,
      cursorX: cursor.scaled(16).x,
      cursorY: cursor.scaled(16).y,
      cursorZ: cursor.scaled(16).z
    })
  } else if (bot.supportFeature('blockPlaceHasHandAndFloatCursor')) {
    bot._client.write('block_place', { ...base, hand: 0, cursorX: cursor.x, cursorY: cursor.y, cursorZ: cursor.z })
  } else if (bot.supportFeature('blockPlaceHasInsideBlock')) {
    bot._client.write('block_place', {
      ...base,
      hand: 0,
      cursorX: cursor.x,
      cursorY: cursor.y,
      cursorZ: cursor.z,
      insideBlock: false,
      sequence: 0,
      worldBorderHit: false
    })
  } else {
    throw new Error('当前服务器版本不支持准星方块交互。')
  }
  bot.swingArm('right')
}

function activateBlockAtCursorWithoutLook (bot, target) {
  return activateBlockWithoutLook(bot, target.block, target.faceId, target.cursor)
}

async function placeAtCursor (bot, maxDistance = 4.5) {
  if (!bot.heldItem) throw new Error('机器人主手没有可放置物品。')
  if (typeof bot._placeBlockWithOptions !== 'function') throw new Error('机器人尚未进入服务器。')
  const target = blockAtCursorTarget(bot, maxDistance)
  await bot._placeBlockWithOptions(target.block, target.face, { swingArm: 'right', forceLook: 'ignore', delta: target.cursor })
  return { placed: true }
}

// ---------- 坐标放置 / 使用食物（平台 placePeriodicRightClick/useItemOnce 同源） ----------

const PLACEMENT_FACES = Object.freeze({
  'x+': new Vec3(1, 0, 0),
  'x-': new Vec3(-1, 0, 0),
  'y+': new Vec3(0, 1, 0),
  'y-': new Vec3(0, -1, 0),
  'z+': new Vec3(0, 0, 1),
  'z-': new Vec3(0, 0, -1)
})

function usablePlacementReference (block) {
  return Boolean(block && block.name !== 'air' && block.boundingBox !== 'empty')
}

// 坐标放置：在目标位置的六个邻面里找可参考的实心方块，朝它放（平台
// placePeriodicRightClick 同款几何）。主手要有可放置物品。
async function placeAtCoordinates (bot, x, y, z) {
  if (!bot.entity || typeof bot.blockAt !== 'function' || typeof bot.placeBlock !== 'function') throw new Error('机器人尚未进入服务器。')
  if (!bot.heldItem) throw new Error('机器人主手没有可放置物品。')
  const position = new Vec3(Number(x), Number(y), Number(z))
  const candidates = [
    { offset: new Vec3(0, -1, 0), face: PLACEMENT_FACES['y+'] },
    { offset: new Vec3(0, 1, 0), face: PLACEMENT_FACES['y-'] },
    { offset: new Vec3(-1, 0, 0), face: PLACEMENT_FACES['x+'] },
    { offset: new Vec3(1, 0, 0), face: PLACEMENT_FACES['x-'] },
    { offset: new Vec3(0, 0, -1), face: PLACEMENT_FACES['z+'] },
    { offset: new Vec3(0, 0, 1), face: PLACEMENT_FACES['z-'] }
  ]
  const selected = candidates.map(candidate => ({ ...candidate, block: bot.blockAt(position.plus(candidate.offset)) })).find(candidate => usablePlacementReference(candidate.block))
  if (!selected) throw new Error('目标位置周围没有可用于放置的方块。')
  await bot.placeBlock(selected.block, selected.face)
  return { placed: true }
}

// 放置的“实际结果”复核（平台 blockPlacedActually 同源）：blockUpdate 事件
// 偶发丢失时 placeBlock 报超时，但方块可能已经放下。按目标坐标查实况——
// 目标位已是非空气即视为放置成功，避免无谓重试与报错。
function blockPlacedActually (bot, args) {
  if (!Array.isArray(args) || args.length !== 3) return false
  const point = parseCoordinates(args)
  if (!point) return false
  try {
    const block = typeof bot.blockAt === 'function' ? bot.blockAt(new Vec3(point.x, point.y, point.z)) : null
    return Boolean(block && block.name !== 'air' && block.boundingBox !== 'empty')
  } catch { return false }
}

// 使用物品一次（平台 useItemOnce 同源）：食物/饮品（registry.foodsByName 命中）
// 拿主手吃/喝一口即返回；不命中的拒绝使用（避免掏出桶当食物啃）。
// 满食 mineflayer consume() 同步抛 Food is full——转 FOOD_FULL 可读错误。
async function useItemOnce (bot, itemId) {
  if (!bot.entity || !bot.inventory || typeof bot.equip !== 'function' || typeof bot.consume !== 'function') throw new Error('机器人尚未进入服务器。')
  const target = displayItemId(itemId)
  const item = findInventoryItem(bot, itemId)
  if (!item) {
    const error = new Error(target)
    error.code = 'ITEM_MISSING'
    throw error
  }
  const name = normalizeItemId(item.name).replace('minecraft:', '')
  const info = bot.registry?.foodsByName?.[name]
  if (!info || !Number(info.foodPoints)) {
    const error = new Error(`${target} 不是可以吃或喝的物品。`)
    error.code = 'NOT_CONSUMABLE'
    throw error
  }
  const before = Number(item.count) || 1
  // 有窗口开着时 equip 会点错窗口（见 closeBlockingWindow 注释）：先关。
  await closeBlockingWindow(bot)
  await bot.equip(item, 'hand')
  try {
    await bot.consume()
  } catch (error) {
    if (!/Food is full/i.test(String(error?.message || error))) throw error
    const full = new Error('饱食度已满，吃不下更多了。')
    full.code = 'FOOD_FULL'
    throw full
  }
  const consumed = await waitUntil(() => {
    const current = findInventoryItem(bot, itemId)
    return !current || Number(current.count) < before
  }, 5000, 250)
  if (!consumed) {
    const error = new Error('服务器未确认物品已被使用。')
    error.code = 'NOT_CONFIRMED'
    throw error
  }
  return { item: item.name || target }
}

// 原版服务端 1.20.5+ 对攻击做服务端校验：眼睛到目标碰撞箱最近点超出实体交互范围
// （默认 3 格），或攻击包引用的实体已不存在，都会直接踢出。按服务端同样的几何
// 复核后再发攻击包，超范围或已失效的目标按未命中处理只挥手。
const SERVER_ENTITY_INTERACTION_RANGE = 3.0

function eyeDistanceToEntityHitbox (bot, target) {
  const eyeHeight = Number(bot.entity.eyeHeight) || 1.62
  const eye = bot.entity.position
  const halfWidth = Math.max(0, Number(target.width) / 2 || 0.3)
  const height = Math.max(0, Number(target.height) || 1.8)
  const dx = Math.max(target.position.x - halfWidth, Math.min(eye.x, target.position.x + halfWidth)) - eye.x
  const dy = Math.max(target.position.y, Math.min(eye.y + eyeHeight, target.position.y + height)) - (eye.y + eyeHeight)
  const dz = Math.max(target.position.z - halfWidth, Math.min(eye.z, target.position.z + halfWidth)) - eye.z
  return Math.hypot(dx, dy, dz)
}

function isEntityWithinAttackReach (bot, target) {
  if (target.isValid === false) return false
  // 拿不到位置信息时无法判定，保持放行，由服务端兜底
  if (!bot.entity?.position || !target.position) return true
  return eyeDistanceToEntityHitbox(bot, target) <= SERVER_ENTITY_INTERACTION_RANGE
}

async function attackAtCursor (bot, maxDistance = 3.5) {
  if (!bot.entity || typeof bot.entityAtCursor !== 'function') throw new Error('机器人尚未进入服务器。')
  const target = bot.entityAtCursor(maxDistance)
  if (!target || !isEntityWithinAttackReach(bot, target)) {
    if (typeof bot.swingArm !== 'function') throw new Error('机器人无法挥动主手。')
    bot.swingArm('right')
    return { status: 'miss', target: null }
  }
  if (typeof bot.attack !== 'function') throw new Error('机器人无法攻击目标。')
  await bot.attack(target)
  return { status: 'attacked', target }
}

// prismarine-item 在 1.20.5+ 组件物品上，enchants 返回的是组件原始对象
// （{ enchantments: [{id, level}], showTooltip }）而不是 {name, lvl} 数组，
// mineflayer 的 digTime 拿到后直接遍历会抛 “enchantments is not iterable”。
// 先把附魔归一化成 prismarine-block 期望的数组，再替换 bot.digTime。
function normalizeItemEnchants (bot, item) {
  const enchants = item?.enchants
  if (Array.isArray(enchants)) return enchants
  const list = Array.isArray(enchants?.enchantments) ? enchants.enchantments : []
  return list.map(ench => ({
    name: ench.name ?? bot.registry?.enchantments?.[ench.id]?.name ?? null,
    lvl: ench.lvl ?? ench.level ?? 0
  }))
}

function hardenDigTime (bot) {
  if (typeof bot.digTime !== 'function' || bot.digTime.enchantsSafe) return
  const safeDigTime = block => {
    const heldItem = bot.heldItem
    let enchantments = normalizeItemEnchants(bot, heldItem)
    const helmet = bot.inventory?.slots?.[bot.getEquipmentDestSlot?.('head')]
    if (helmet) enchantments = enchantments.concat(normalizeItemEnchants(bot, helmet))
    return block.digTime(
      heldItem?.type ?? null,
      bot.game?.gameMode === 'creative',
      ['water', 'flowing_water'].includes(bot._getBlockAtEyeLevel?.()?.name),
      !bot.entity?.onGround,
      enchantments,
      bot.entity?.effects || {}
    )
  }
  safeDigTime.enchantsSafe = true
  bot.digTime = safeDigTime
}

async function digBlockTarget (bot, args) {
  let block = null
  if (args.length === 1 && args[0] === '准星') block = blockAtCursorTarget(bot).block
  else {
    const point = parseCoordinates(args)
    block = point && bot.blockAt?.(new Vec3(point.x, point.y, point.z))
  }
  if (!block || block.name === 'air') throw new Error('目标位置没有可破坏的方块。')
  if (block.diggable === false) throw new Error('该方块无法被破坏。')
  if (typeof bot.dig !== 'function') throw new Error('机器人尚未进入服务器。')
  await bot.dig(block)
}

function parseCoordinates (args) {
  if (!Array.isArray(args) || args.length !== 3 || !args.every(value => /^-?\d+$/.test(String(value)))) return null
  const [x, y, z] = args.map(Number)
  if (![x, y, z].every(Number.isInteger) || Math.abs(x) > 30000000 || Math.abs(z) > 30000000 || y < -2048 || y > 2048) return null
  return { x, y, z }
}

// ---------- 移动 ----------

function moveDirectionOffset (direction, blocks) {
  const distance = Number(blocks)
  if (!Number.isInteger(distance) || distance < 1) return null
  const step = distance
  const normalized = String(direction || '').trim()
  const offsets = {
    东: new Vec3(step, 0, 0),
    西: new Vec3(-step, 0, 0),
    南: new Vec3(0, 0, step),
    北: new Vec3(0, 0, -step)
  }
  return offsets[normalized] || null
}

function createMoveGoal (plan) {
  if (!plan) return null
  if (plan.kind === 'player') {
    if (!plan.entity || !plan.entity.position || !Number.isFinite(Number(plan.stopDistance))) return null
    return new goals.GoalFollow(plan.entity, plan.stopDistance)
  }
  if (plan.kind === 'position') {
    const target = plan.target instanceof Vec3 ? plan.target : new Vec3(Number(plan.target?.x), Number(plan.target?.y), Number(plan.target?.z))
    if (![target.x, target.y, target.z].every(Number.isFinite) || !Number.isFinite(Number(plan.stopDistance))) return null
    return new goals.GoalNear(target.x, target.y, target.z, plan.stopDistance)
  }
  return null
}

function parseStopDistance (value, fallback = 0.3) {
  if (value === undefined || value === null || value === '') return fallback
  const distance = Number(value)
  if (!Number.isFinite(distance) || distance < 0 || distance > 64) return null
  return distance
}

function isValidMoveSyntax (args) {
  if (!Array.isArray(args) || !args.length) return false
  if ((args.length === 3 || args.length === 4) && parseCoordinates(args.slice(0, 3))) return parseStopDistance(args[3], 0.3) !== null
  if ((args.length === 2 || args.length === 3) && moveDirectionOffset(args[0], args[1])) return parseStopDistance(args[2], 0.3) !== null
  if (args.length === 1) return String(args[0] || '').trim().length > 0
  if (args.length === 2 && String(args[0] || '').trim().length > 0) return parseStopDistance(args[1], 2) !== null
  return false
}

function resolveMovePlan (bot, args) {
  if (!Array.isArray(args) || !args.length) return null
  if (args.length === 3 || args.length === 4) {
    const coords = parseCoordinates(args.slice(0, 3))
    if (coords) {
      const stopDistance = parseStopDistance(args[3], 0.3)
      if (stopDistance === null) return null
      return { kind: 'position', target: new Vec3(coords.x, coords.y, coords.z), stopDistance }
    }
  }
  if (args.length === 2 || args.length === 3) {
    const offset = moveDirectionOffset(args[0], args[1])
    if (offset) {
      const base = bot.entity?.position
      if (!base) return null
      const stopDistance = parseStopDistance(args[2], 0.3)
      if (stopDistance === null) return null
      return { kind: 'position', target: base.plus(offset), stopDistance }
    }
  }
  if (args.length === 1 || args.length === 2) {
    const entity = findPlayerEntity(bot, args[0])
    if (!entity) return null
    const stopDistance = parseStopDistance(args[1], 2)
    if (stopDistance === null) return null
    return { kind: 'player', entity, stopDistance }
  }
  return null
}

async function moveTowardsTarget (bot, plan) {
  if (!bot.entity?.position || !bot.pathfinder?.goto || typeof bot.pathfinder.setGoal !== 'function') throw new Error('机器人尚未进入服务器。')
  const goal = createMoveGoal(plan)
  if (!goal) throw new Error('目标不存在。')
  const timeoutMs = Math.max(8000, Math.min(45000, Math.ceil((bot.entity.position.distanceTo(plan.kind === 'player' ? plan.entity.position : plan.target) + 8) * 1200)))
  let timeoutTimer
  try {
    await Promise.race([
      bot.pathfinder.goto(goal),
      new Promise((_, reject) => {
        timeoutTimer = setTimeout(() => {
          try { bot.pathfinder.setGoal(null) } catch {}
          reject(new Error('移动超时，请确认目标可达。'))
        }, timeoutMs)
        timeoutTimer.unref?.()
      })
    ])
  } finally {
    if (timeoutTimer) clearTimeout(timeoutTimer)
  }
  return { status: 'arrived' }
}

// ---------- 参数校验（平台 executeCustomTask 同款规则） ----------

function validateActionArgs (command, args) {
  if (['上车', '下车', '副手', '攻击'].includes(command) && args.length) throw new Error(`${command} 命令不需要参数。`)
  if (['拿出', '丢弃', '使用'].includes(command) && (args.length !== 1 || !normalizeItemId(args[0]) || /\s/.test(args[0]))) throw new Error(`${command}命令需要一个物品中文名或 id。`)
  if (command === '切换' && (args.length !== 1 || !/^[1-9]$/.test(args[0]))) throw new Error('切换命令参数必须为 1-9。')
  if (command === '放置' && !(args.length === 1 && args[0] === '准星') && !parseCoordinates(args)) throw new Error('放置命令需要“准星”或三个有效整数坐标。')
  if (command === '挖掘' && !(args.length === 1 && args[0] === '准星') && !parseCoordinates(args)) throw new Error('挖掘命令需要“准星”或三个有效整数坐标。')
  if (command === '右键' && !((args.length === 1 && args[0] === '准星') || (args.length === 1 && args[0].length <= 32 && !/\s/.test(args[0])) || parseCoordinates(args))) throw new Error('右键命令需要“准星”、玩家名或三个有效整数坐标。')
  if (command === '移动' && !isValidMoveSyntax(args)) throw new Error('移动命令需要坐标、玩家名或方向与距离。')
  if (command === '注视' && (args.length !== 1 || !args[0].length)) throw new Error('注视命令需要一个玩家名。')
  if (command === 'kiss' && (args.length !== 1 || !/^[A-Za-z0-9_]{3,16}$/.test(args[0]))) throw new Error('kiss 命令需要一个有效玩家名。')
}

module.exports = {
  OFF_HAND_SLOT,
  normalizeItemId,
  displayItemId,
  findInventoryItem,
  closeBlockingWindow,
  collectItemToHand,
  useItemOnce,
  placeAtCoordinates,
  blockPlacedActually,
  moveHeldItemToOffhand,
  discardInventoryItems,
  findPlayerEntity,
  nearestPlayerEntity,
  isSelfEntity,
  lookAtPlayer,
  isMinecartEntity,
  mountNearestMinecart,
  dismountVehicle,
  kissPlayer,
  rightClickTarget,
  blockAtCursorTarget,
  activateBlockWithoutLook,
  activateBlockAtCursorWithoutLook,
  placeAtCursor,
  attackAtCursor,
  hardenDigTime,
  digBlockTarget,
  parseCoordinates,
  moveDirectionOffset,
  resolveMovePlan,
  isValidMoveSyntax,
  moveTowardsTarget,
  validateActionArgs,
  waitUntil,
  delay
}
