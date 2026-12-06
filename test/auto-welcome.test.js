'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { WELCOME_COMMAND_PATTERN, normalizeChatComponent, collectClickCommands, installAutoWelcome } = require('../src/autoWelcome')

function fakeBot () {
  const sent = []
  return {
    sent,
    _client: new EventEmitter(),
    chat: text => sent.push(text)
  }
}

// 1.21.11 实际线包形状：protodef 解出来的 NBT 类型化对象（anonymousNbt）。
// 已用 nmp createSerializer/createDeserializer 真实往返确认过：compound 字段是
// {type, value}；list<compound> 的数组元素是“裸字段表”（每键 {type, value}），
// 不带 {type:'compound'} 外壳；嵌套 compound（如 click_event）才有外壳。
function typedNbt (plain) {
  const toField = value => {
    if (typeof value === 'string') return { type: 'string', value }
    if (typeof value === 'object') return { type: 'compound', value: Object.fromEntries(Object.entries(value).map(([key, val]) => [key, toField(val)])) }
    return { type: 'int', value: Number(value) }
  }
  const toListItem = item => Object.fromEntries(Object.entries(item).map(([key, val]) => [key, toField(val)]))
  return {
    type: 'compound',
    value: Object.fromEntries(Object.entries(plain).map(([key, val]) => [key,
      Array.isArray(val)
        ? { type: 'list', value: { type: 'compound', value: val.map(toListItem) } }
        : toField(val)
    ]))
  }
}

test('收集按钮命令：NBT 类型化 + 老 clickEvent + 新 click_event + extra 嵌套', () => {
  // NBT 线包：click_event { action, command }（新键名，1.21.11 实测原始包形状）
  const nbtComponent = typedNbt({
    text: '欢迎新玩家 ',
    extra: [{
      text: '[点击发送欢迎消息]',
      click_event: { action: 'run_command', command: '/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85' }
    }]
  })
  assert.deepEqual(collectClickCommands(nbtComponent), [
    { action: 'run_command', command: '/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85' }
  ])

  // 老 JSON 键名 clickEvent { action, value }
  assert.deepEqual(
    collectClickCommands({ text: 'x', clickEvent: { action: 'suggest_command', value: '/tsl bindwelcome HayComrade' } }),
    [{ action: 'suggest_command', command: '/tsl bindwelcome HayComrade' }]
  )
  // 新 JSON 键名 click_event { action, command }
  assert.deepEqual(
    collectClickCommands({ text: 'x', click_event: { action: 'run_command', command: 'tsl bindwelcome etltf' } }),
    [{ action: 'run_command', command: 'tsl bindwelcome etltf' }]
  )
  // 嵌套 extra
  assert.deepEqual(
    collectClickCommands({ extra: [{ text: 'a', extra: [{ text: 'b', click_event: { action: 'run_command', command: '/x' } }] }] }),
    [{ action: 'run_command', command: '/x' }]
  )
  // with 容器键（translate 组件用 with 传参）
  assert.deepEqual(
    collectClickCommands({ translate: 'x', with: [{ text: 'b', clickEvent: { action: 'run_command', value: '/y' } }] }),
    [{ action: 'run_command', command: '/y' }]
  )
  // open_url 不是按钮命令，忽略
  assert.deepEqual(collectClickCommands({ text: 'x', clickEvent: { action: 'open_url', value: 'http://a' } }), [])
})

test('normalizeChatComponent：JSON 字符串两态 + NBT 化简 + 空标签', () => {
  assert.deepEqual(normalizeChatComponent('{"text":"x"}'), { text: 'x' })
  // 纯文本字符串原样返回（不是 null）
  assert.equal(normalizeChatComponent('plain text'), 'plain text')
  // NBT 类型化对象化简成普通 JSON
  assert.deepEqual(
    normalizeChatComponent(typedNbt({ text: 'a', extra: [{ text: 'b' }] })),
    { text: 'a', extra: [{ text: 'b' }] }
  )
  // 空标签与 null 判空
  assert.equal(normalizeChatComponent(null), null)
  assert.equal(normalizeChatComponent({ type: 'end', value: undefined }), null)
  // 非对象原样返回
  assert.equal(normalizeChatComponent(5), 5)
})

test('自动欢迎：1.21.11 线包（content 字段 + NBT + UUID 参数）命中即代发', () => {
  const bot = fakeBot()
  const unload = installAutoWelcome(bot)
  try {
    // 1.21.11 实测原始包形状：字段名 content、NBT 类型化、click_event.command、UUID 参数。
    bot._client.emit('system_chat', {
      content: typedNbt({
        text: '',
        extra: [{
          text: '[点击发送欢迎消息]',
          click_event: { action: 'run_command', command: '/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85' }
        }]
      }),
      isActionBar: false
    })
    assert.deepEqual(bot.sent, ['/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85'])
    // 无斜杠前缀（1.21.5+ 协议命令不带 /）也能补全代发（老 contents 字段名也接）。
    bot._client.emit('system_chat', {
      contents: { text: 'hi', click_event: { action: 'suggest_command', command: 'tsl bindwelcome HayComrade' } }
    })
    assert.deepEqual(bot.sent, ['/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85', '/tsl bindwelcome HayComrade'])
    // 非欢迎命令不代发；action bar 不代发。
    bot.sent.length = 0
    bot._client.emit('system_chat', {
      content: { text: 'go', clickEvent: { action: 'run_command', value: '/tsl somethingelse' } },
      isActionBar: false
    })
    bot._client.emit('system_chat', {
      content: typedNbt({ text: 'x', extra: [{ text: 'y', click_event: { action: 'run_command', command: '/tsl bindwelcome Hidden1' } }] }),
      isActionBar: true
    })
    assert.deepEqual(bot.sent, [])
  } finally {
    unload()
  }
})

test('触发即回调 onTrigger（供记日志），未触发不调', () => {
  const bot = fakeBot()
  const triggered = []
  const unload = installAutoWelcome(bot, { onTrigger: (full, raw) => triggered.push(raw) })
  try {
    // 未命中：不回调。
    bot._client.emit('system_chat', {
      content: { text: 'x', clickEvent: { action: 'run_command', value: '/tsl other' } },
      isActionBar: false
    })
    assert.deepEqual(triggered, [])
    // 命中：回调带原始命令（raw）与补全后的（full）。
    bot._client.emit('system_chat', {
      content: typedNbt({ text: 'y', extra: [{ text: 'b', click_event: { action: 'run_command', command: 'tsl bindwelcome Damomo1' } }] }),
      isActionBar: false
    })
    assert.deepEqual(triggered, ['tsl bindwelcome Damomo1'])
    assert.deepEqual(bot.sent, ['/tsl bindwelcome Damomo1'])
    // onTrigger 抛错不影响代发。
    const bot2 = fakeBot()
    const unload2 = installAutoWelcome(bot2, { onTrigger: () => { throw new Error('log channel down') } })
    bot2._client.emit('system_chat', {
      content: { text: '', clickEvent: { action: 'run_command', value: '/tsl bindwelcome Damomo1' } },
      isActionBar: false
    })
    assert.deepEqual(bot2.sent, ['/tsl bindwelcome Damomo1'])
    unload2()
  } finally {
    unload()
  }
})

test('重复推送去重：同一命令短窗内只代发一次', () => {
  const bot = fakeBot()
  const unload = installAutoWelcome(bot)
  try {
    const packet = {
      content: typedNbt({
        text: '欢迎',
        extra: [{ text: '绑定', clickEvent: { action: 'run_command', value: '/tsl bindwelcome Damomo1' } }]
      }),
      isActionBar: false
    }
    bot._client.emit('system_chat', packet)
    bot._client.emit('system_chat', packet)
    assert.deepEqual(bot.sent, ['/tsl bindwelcome Damomo1'])
  } finally {
    unload()
  }
})

test('卸载后不再响应 system_chat；bot 无 _client 时安全挂载', () => {
  const bot = fakeBot()
  const unload = installAutoWelcome(bot)
  unload()
  bot._client.emit('system_chat', {
    content: { clickEvent: { action: 'run_command', value: '/tsl bindwelcome Damomo1' } },
    isActionBar: false
  })
  assert.deepEqual(bot.sent, [])

  // 没有原始包层的 bot（极端 mock）：不抛错，卸载函数照常返回。
  const bare = { chat: () => {} }
  const unloadBare = installAutoWelcome(bare)
  assert.equal(typeof unloadBare, 'function')
  unloadBare()
})

test('按钮命令正则：匹配玩家名与 UUID 参数，拒绝近似前缀', () => {
  assert.equal(WELCOME_COMMAND_PATTERN.test('/tsl bindwelcome Damomo1'), true)
  assert.equal(WELCOME_COMMAND_PATTERN.test('/TSL BINDWELCOME x'), true)
  assert.equal(WELCOME_COMMAND_PATTERN.test('tsl  bindwelcome y'), true)
  assert.equal(WELCOME_COMMAND_PATTERN.test('/tsl bindwelcome 574f3932-a402-4949-8c32-26cabf355263 547c5474-9028-4ab1-a716-4467b7f17e85'), true)
  assert.equal(WELCOME_COMMAND_PATTERN.test('/tsl bindwelcome99 z'), false)
  assert.equal(WELCOME_COMMAND_PATTERN.test('/tsl unbindwelcome w'), false)
})

test('翻译参数与 extra 并存时仍能识别嵌套欢迎按钮', () => {
  const button = { click_event: { action: 'run_command', command: '/tsl bindwelcome PlayerA' } }
  assert.deepEqual(collectClickCommands({ extra: [{ text: '提示' }], with: [button] }),
    [{ action: 'run_command', command: '/tsl bindwelcome PlayerA' }])
})
