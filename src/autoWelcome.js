'use strict'

// 自动欢迎（按钮事件模式）：只对系统消息按钮事件（RUN_COMMAND / SUGGEST_COMMAND）
// 携带的原始命令做正则匹配，命中即代 bot 发送（bot.chat）。
// 移植自 momo-bot-platform 的 smartBotAutoWelcome（实测线上形状），适配 cloud-store：
// mineflayer / minecraft-protocol 已把 system_chat.content 的 NBT 组件化简成 JSON
// （chatPacketsUseNbtComponents → processNbtMessage），但原始包本身仍是 NBT 类型化
// 对象（{type, value} 层层嵌套），直接监听 bot._client 原始事件时两种形状都要接。
//
// 1.21.11 实测教训（2026-11-20，原始包见 momo-bot-platform 按钮调试日志）：
//   1) system_chat 的组件字段名是 content（protocol.json packet_system_chat =
//      { content: anonymousNbt, isActionBar: bool }），老叫法 contents 也一并接，
//      防止版本/兼容层差异；
//   2) content 若是 NBT 类型化对象，键名 click_event.command 直读是 undefined，
//      必须先经 prismarine-nbt simplify 化简成普通 JSON；
//   3) 化简后的 JSON 也可能是 JSON 字符串两态，parse 失败按纯文本处理。
// 仅对命令做正则匹配（按钮事件模式）：任意玩家名/UUID 参数，
// 如 /tsl bindwelcome 574f... 547c...。

const nbt = require('prismarine-nbt')

// 命令头匹配（参数任意：玩家名或 UUID 都行——服务器两种都推）。
const WELCOME_COMMAND_PATTERN = /^\/?tsl\s+bindwelcome\b/i

// 聊天组件形状统一化：NBT 类型化对象 → 普通 JSON；字符串按组件语义就是
// “纯文本/JSON 文本”两态，JSON.parse 失败原样返回字符串；空标签/化简失败
// 返回 null，调用方判空跳过即可，任何形状问题都不能抛错影响业务。
function normalizeChatComponent (value) {
  if (!value) return null
  if (typeof value === 'string') {
    try { return JSON.parse(value) } catch { return value }
  }
  if (typeof value !== 'object' || Array.isArray(value)) return value
  if (value.type === 'end') return null
  if (typeof value.type === 'string' && value.value !== undefined) {
    try { return nbt.simplify(value) } catch { return null }
  }
  return value
}

// 深扫组件树收集按钮命令：兼容 NBT 化简后的普通 JSON、老键名 clickEvent { value }
// 与新键名 click_event { command }、extra / with 容器键。返回 [{ action, command }]。
function collectClickCommands (component, out = []) {
  const normalized = normalizeChatComponent(component)
  if (!normalized || typeof normalized !== 'object') return out
  if (Array.isArray(normalized)) {
    for (const item of normalized) collectClickCommands(item, out)
    return out
  }
  const click = normalized.clickEvent || normalized.click_event || normalized.click
  if (click && typeof click === 'object') {
    const action = String(click.action || '').toLowerCase()
    const command = click.value ?? click.command ?? click.contents
    if ((action === 'run_command' || action === 'suggest_command') && typeof command === 'string' && command.trim()) {
      out.push({ action, command })
    }
  }
  for (const children of [normalized.extra, normalized.with]) {
    if (Array.isArray(children)) for (const item of children) collectClickCommands(item, out)
  }
  return out
}

// 挂到 bot 上：监听系统消息原始包，检测到欢迎绑定按钮命令即代发。
// mineflayer 的 messagestr 事件只给纯文本、点击事件已被丢弃，按钮事件模式
// 必须读原始包。
// options.onTrigger(full, raw)：每次触发代发时回调（供调用方记日志/通知）。
// 返回卸载函数。
function installAutoWelcome (bot, options = {}) {
  if (!bot?._client) return () => {}
  const seen = new Set()
  const handler = packet => {
    try {
      if (packet?.isActionBar) return
      // 字段名兼容 content（1.21.x 线上）与 contents（老叫法/兼容层差异）。
      const buttons = collectClickCommands(packet?.content ?? packet?.contents)
      for (const button of buttons) {
        const text = String(button.command || '').trim()
        if (!WELCOME_COMMAND_PATTERN.test(text)) continue
        const full = text.startsWith('/') ? text : '/' + text
        // 同一按钮命令可能在 overlay 与主聊天栏重复推送，短窗内只代发一次。
        if (seen.has(full)) continue
        seen.add(full)
        const timer = setTimeout(() => seen.delete(full), 60000)
        timer.unref?.()
        if (typeof options.onTrigger === 'function') {
          try { options.onTrigger(full, text) } catch {}
        }
        bot.chat(full)
      }
    } catch {}
  }
  bot._client.on('system_chat', handler)
  return () => bot._client.removeListener('system_chat', handler)
}

module.exports = { WELCOME_COMMAND_PATTERN, normalizeChatComponent, collectClickCommands, installAutoWelcome }
