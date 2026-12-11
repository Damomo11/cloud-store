const crypto = require('node:crypto')
const nbt = require('prismarine-nbt')

const windowTokens = new WeakMap()
let nextWindowToken = 0
const busyMenus = new WeakSet()

async function withMenuAction (bot, action) {
  if (busyMenus.has(bot)) throw new Error('菜单操作正在进行，请稍后重试。')
  busyMenus.add(bot)
  try { return await action() } finally { busyMenus.delete(bot) }
}

// 1.21+ text components can be NBT tags, older servers send JSON strings.
// Never stringify arbitrary objects into labels ("[object Object]").
function menuText (value, depth = 0) {
  if (value == null || depth > 20) return ''
  if (typeof value === 'string') {
    const text = value.trim()
    if (/^[{["]/.test(text)) {
      try { return menuText(JSON.parse(text), depth + 1) } catch {}
    }
    return value.replace(/§(?:#[0-9a-f]{6}|[0-9a-fk-orx])/gi, '').slice(0, 4096)
  }
  if (Array.isArray(value)) return value.map(entry => menuText(entry, depth + 1)).join('').slice(0, 4096)
  if (typeof value !== 'object') return String(value)
  if (value.type && Object.hasOwn(value, 'value')) {
    try { return menuText(nbt.simplify(value), depth + 1) } catch { return menuText(value.value, depth + 1) }
  }
  if (value.json) return menuText(value.json, depth + 1)
  let text = menuText(value.text ?? value[''], depth + 1)
  if (!text && value.translate) {
    const args = (value.with || []).map(entry => menuText(entry, depth + 1))
    text = menuText(value.fallback || value.translate, depth + 1)
      .replace(/%(?:(\d+)\$)?s/g, (_, index) => index ? (args[Number(index) - 1] || '') : (args.shift() || ''))
  }
  return (text + menuText(value.extra || value.raw, depth + 1)).slice(0, 4096)
}

function component (item, name) {
  return item.componentMap?.get?.(name)?.data ??
    item.componentMap?.get?.(`minecraft:${name}`)?.data ??
    item.components?.find(entry => entry.type === name || entry.type === `minecraft:${name}`)?.data
}

function webRemoteItemView (item) {
  if (!item || typeof item !== 'object') return null
  let custom
  let lore
  try { custom = item.customName } catch {}
  try { lore = item.customLore } catch {}
  const display = item.nbt?.value?.display?.value
  custom = custom ?? component(item, 'custom_name') ?? component(item, 'item_name') ?? display?.Name
  lore = lore ?? component(item, 'lore') ?? display?.Lore
  if (lore?.type) {
    try { lore = nbt.simplify(lore) } catch { lore = [] }
  }
  return {
    name: String(item.name || ''),
    displayName: menuText(item.displayName || item.name || ''),
    count: Number(item.count) > 0 ? Number(item.count) : 1,
    customName: menuText(custom),
    lore: (Array.isArray(lore) ? lore : lore ? [lore] : []).slice(0, 32).map(line => menuText(line)).filter(Boolean)
  }
}

function menuSlotCount (window) {
  const total = window.slots?.length || 0
  if (Number.isInteger(window.inventoryStart)) return Math.max(0, Math.min(total, window.inventoryStart))
  return Math.max(0, total - 36)
}

function webRemoteWindowView (bot) {
  const window = bot.currentWindow
  if (!window) return null
  if (!windowTokens.has(window)) windowTokens.set(window, String(++nextWindowToken))
  const slots = Array.from({ length: window.slots?.length || 0 }, (_, slot) => webRemoteItemView(window.slots[slot]))
  const view = {
    id: Number(window.id) || 0,
    token: windowTokens.get(window),
    type: String(window.type || ''),
    title: menuText(window.title),
    slotCount: slots.length,
    menuSlotCount: menuSlotCount(window),
    slots
  }
  view.revision = crypto.createHash('sha256').update(JSON.stringify(view)).digest('hex').slice(0, 16)
  return view
}

// Observe before sending the command/click so synchronous window replacements
// are captured too. A close/open transition may contain a gap of several ticks.
function waitForMenuUpdate (bot, action, options = {}) {
  const timeoutMs = options.menuTimeoutMs ?? 4000
  const settleMs = options.menuSettleMs ?? 400
  const idleMs = options.menuIdleMs ?? 1200
  const closeGraceMs = options.menuCloseGraceMs ?? 150
  return new Promise((resolve, reject) => {
    let actionDone = false
    let changed = false
    let opening = false
    let readyWindow = bot.currentWindow
    let settled = false
    let quietTimer
    let deadlineTimer
    const listeners = []
    const cleanup = () => {
      clearTimeout(quietTimer)
      clearTimeout(deadlineTimer)
      for (const [target, event, listener] of listeners) target.removeListener(event, listener)
    }
    const finish = error => {
      if (settled) return
      settled = true
      cleanup()
      if (error) reject(error)
      else resolve({ window: opening ? null : webRemoteWindowView(bot), updated: changed, pending: opening })
    }
    const arm = ms => {
      clearTimeout(quietTimer)
      if (actionDone && bot.currentWindow && !opening) quietTimer = setTimeout(() => finish(), ms)
    }
    const on = (target, event, listener) => {
      if (!target?.on) return
      target.on(event, listener)
      listeners.push([target, event, listener])
    }
    on(bot, 'windowOpen', window => { changed = true; readyWindow = window; opening = false; arm(settleMs) })
    on(bot, 'windowClose', () => {
      changed = true
      // 关窗即结论（点击领取后服务器关闭菜单）：不再等超时，宽限半拍收尾。
      if (actionDone) arm(closeGraceMs)
    })
    on(bot, 'end', () => finish(new Error('Bot 已断开连接。')))
    on(bot._client, 'open_window', () => { changed = true; opening = bot.currentWindow !== readyWindow; clearTimeout(quietTimer); if (!opening) arm(settleMs) })
    // Mineflayer handles these packets first, so snapshots here contain the
    // newly decoded items; windowOpen may fire inside that packet handler.
    on(bot._client, 'window_items', packet => {
      if (packet.windowId !== bot.currentWindow?.id) return
      changed = true
      opening = false
      arm(settleMs)
    })
    on(bot._client, 'set_slot', packet => {
      if (packet.windowId !== bot.currentWindow?.id) return
      changed = true
      arm(settleMs)
    })
    deadlineTimer = setTimeout(() => {
      if (!actionDone) finish(new Error('菜单操作仍未完成，请刷新查看后再操作。'))
      else finish()
    }, timeoutMs)
    Promise.resolve().then(action).then(() => {
      actionDone = true
      if (!options.waitForChange || changed) arm(changed ? settleMs : idleMs)
    }).catch(finish)
  })
}

module.exports = { menuText, menuSlotCount, webRemoteItemView, webRemoteWindowView, waitForMenuUpdate, withMenuAction }
