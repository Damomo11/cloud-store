const crypto = require('node:crypto')

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function sha1 (value) {
  return crypto.createHash('sha1').update(value).digest('hex')
}

function stableStringify (value) {
  if (value === undefined) return 'null'
  if (typeof value === 'bigint') return JSON.stringify(value.toString())
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`
  const keys = Object.keys(value).sort()
  return `{${keys.map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
}

function clampInt (value, fallback, min, max) {
  const parsed = Number.parseInt(value, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.max(min, Math.min(max, parsed))
}

function formatItemList (items) {
  if (!items.length) return '无'
  return items.map(item => `${item.displayName || item.itemId} x${item.amount}`).join('，')
}

function sumBy (items, getKey) {
  const result = new Map()
  for (const item of items) {
    const key = getKey(item)
    result.set(key, (result.get(key) || 0) + item.amount)
  }
  return result
}

// 聊天消息出口清洗：只保留白名单字符（中文/假名/全角数字与常用标点/ASCII 常用字符），
// 其余字符（git 输出里的特殊符号、控制字符等）一律替换为空格，避免服务器聊天过滤器
// 判定"非法字符"把 bot 踢下线。在 service.msg 发送出口统一调用，任何模块的报错文本都安全。
function sanitizeChatText (value) {
  return String(value ?? '')
    .replace(/[^\u4e00-\u9fa5\u3040-\u30ff\uff10-\uff19a-zA-Z0-9 .,:;!?\[\]()\-_\/%+*=<>@#'"“”‘’–—，。：；！？（）【】、～×…]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// mineflayer 弧度朝向 → 游戏 F3 显示角度：yaw 归一化到 0~360，pitch 为 -90~90（抬头为负）。
function notchYawDeg (yaw) {
  return ((180 - yaw * 180 / Math.PI) % 360 + 360) % 360
}

function notchPitchDeg (pitch) {
  return -pitch * 180 / Math.PI
}

function physicalComponentState (item, itemsWithComponents = false) {
  const components = Array.isArray(item?.components) ? item.components : []
  const removedComponents = Array.isArray(item?.removedComponents) ? item.removedComponents : []
  if (itemsWithComponents || components.length || removedComponents.length) {
    const sortedComponents = [...components]
      .sort((a, b) => String(a?.type || '').localeCompare(String(b?.type || '')))
    const sortedRemoved = [...removedComponents].sort((a, b) => String(a).localeCompare(String(b)))
    return stableStringify({ components: sortedComponents, removedComponents: sortedRemoved })
  }
  return stableStringify({ metadata: item?.metadata ?? null, nbt: item?.nbt ?? null })
}

// 同一物品指纹在剥离 custom_data / block_state 等波动组件后仍可能是异构堆（例如带
// craftengine:network_data 的线与普通线），Minecraft 服务端不会把原生组件不同的堆
// 并到同一格；需要按真实组件一致才判定可物理叠堆。
function canStackPhysically (a, b, catalog = null) {
  if (!a || !b) return false
  if ((a.name ?? null) !== (b.name ?? null)) return false
  if (a.type != null && b.type != null && a.type !== b.type) return false
  const stackSize = Number(a.stackSize || b.stackSize || catalog?.getStackSize?.(`minecraft:${a.name}`) || 64)
  if (stackSize <= 1) return false
  const itemsWithComponents = Boolean(catalog?.mcData?.supportFeature?.('itemsWithComponents'))
  return physicalComponentState(a, itemsWithComponents) === physicalComponentState(b, itemsWithComponents)
}

function physicalStackKey (item, catalog) {
  if (!item) return ''
  const normalized = catalog.fromPrismarineItem(item)
  const itemsWithComponents = Boolean(catalog?.mcData?.supportFeature?.('itemsWithComponents'))
  return `${normalized.itemKey}#${physicalComponentState(item, itemsWithComponents)}`
}

function parseTslcCents (value) {
  const text = String(value ?? '').trim()
  if (!/^\d+(?:\.\d{1,2})?$/.test(text)) return null
  const [whole, fraction = ''] = text.split('.')
  const cents = Number(whole) * 100 + Number(fraction.padEnd(2, '0'))
  return Number.isSafeInteger(cents) ? cents : null
}

module.exports = {
  canStackPhysically,
  clampInt,
  formatItemList,
  notchPitchDeg,
  notchYawDeg,
  parseTslcCents,
  physicalStackKey,
  sanitizeChatText,
  sha1,
  sleep,
  stableStringify,
  sumBy
}
