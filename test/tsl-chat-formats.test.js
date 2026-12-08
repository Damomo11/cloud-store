const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

// 2026-12 服务器聊天改版回归测试：
// - tpa 收件人文案 "A 想传送到你身边（60 秒内有效）"，接受/拒绝按钮为
//   /tsl tpa accept|deny <令牌>；组件结构按线上实抓 JSON 复原（时间戳组件
//   text 为空，正文不带时间前缀）。
// - 私聊带 [私聊] 前缀："[私聊] [A ➦ B] 正文"，方括号格式不再从行首开始。

function createService ({ admin = true } = {}) {
  const sent = []
  const commandLogs = []
  const chatCalls = []
  const db = {
    isAdmin: () => admin,
    upsertPlayer: () => {},
    canonicalPlayerUuid: uuid => uuid,
    resolveOfflineUuidToMojang: uuid => uuid,
    getPlayerByUsername: () => null,
    currentCommandLogId: () => 0,
    createCommandLog: entry => {
      commandLogs.push(entry)
      return commandLogs.length
    },
    runWithCommandContext: async (id, fn) => fn(),
    runWithBotContext: async (context, fn) => fn(),
    addCommandReply: () => {}
  }
  const taskPool = {
    acceptIncoming: () => true,
    enqueue: () => Promise.resolve({ status: 'queued' })
  }
  const bot = {
    username: 'XMCBot01',
    players: { MoMortis1917: { uuid: 'uuid-1' } },
    chat: message => sent.push(message)
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'XMCBot01'
  config.commands.msg = '/msg {player} {message}'
  config.debugChat = false
  const service = new CloudStoreService(bot, db, null, null, config, taskPool)
  service.handleChat = async (...args) => { chatCalls.push(args) }
  return { service, sent, commandLogs, chatCalls }
}

function tpaRequestJson (name, token) {
  return {
    extra: [
      { color: '#DDDDDD', text: '≡ ' },
      { color: '#FFBB55', bold: true, text: 'TSL' },
      { color: '#DDDDDD', text: ' » ' },
      { color: '#FFBB55', text: name },
      { color: '#FFBB55', text: ' ' },
      { color: '#E2E8F0', text: '想传送到你身边' },
      { color: '#9AA3A8', text: '（' },
      { color: '#9AA3A8', text: '60' },
      { color: '#9AA3A8', text: ' 秒内有效）' },
      { text: ' ' },
      {
        click_event: { command: `/tsl tpa accept ${token}`, action: 'run_command' },
        extra: [{ color: '#6FDB8A', bold: true, text: '[接受]' }]
      },
      { text: ' ' },
      {
        click_event: { command: `/tsl tpa deny ${token}`, action: 'run_command' },
        extra: [{ color: '#FF6B6B', bold: true, text: '[拒绝]' }]
      }
    ]
  }
}

test('新版 tpa 收件人文案：管理员请求自动点击接受按钮', () => {
  const { service, sent } = createService()
  const token = '71ab16a3a0604557afd608def997b58d'
  const message = '≡ TSL » Mutsumi1976 想传送到你身边（60 秒内有效） [接受] [拒绝]'
  const handled = service.handleTeleportRequestMessage(message, { json: tpaRequestJson('Mutsumi1976', token) })
  assert.equal(handled, true)
  assert.deepEqual(sent, [`/tsl tpa accept ${token}`])
})

test('新版 tpa 收件人文案：非管理员保持忽略，不执行按钮', () => {
  const { service, sent } = createService({ admin: false })
  const message = '≡ TSL » Mutsumi1976 想传送到你身边（60 秒内有效） [接受] [拒绝]'
  const handled = service.handleTeleportRequestMessage(message, { json: tpaRequestJson('Mutsumi1976', 'token123') })
  assert.equal(handled, true)
  assert.deepEqual(sent, [])
})

test('新版 tpa 收件人文案：正文匹配但没有接受按钮的伪造文本一律不理', () => {
  const { service, sent } = createService()
  const message = '≡ TSL » Mutsumi1976 想传送到你身边（60 秒内有效） [接受] [拒绝]'
  const handled = service.handleTeleportRequestMessage(message, { json: { extra: [] } })
  assert.equal(handled, true)
  assert.deepEqual(sent, [])
})

test('旧文案"请求传送到你的位置"仍然受理', () => {
  const { service, sent } = createService()
  const json = {
    extra: [
      { click_event: { command: '/tsl tpa accept deadbeef', action: 'run_command' }, extra: [{ text: '[接受]' }] }
    ]
  }
  const handled = service.handleTeleportRequestMessage('MoMortis1917 请求传送到你的位置', { json })
  assert.equal(handled, true)
  assert.deepEqual(sent, ['/tsl tpa accept deadbeef'])
})

test('新版私聊前缀：[私聊] 之后的 [A ➦ B] 正文按私聊指令受理并补 ! 前缀', async () => {
  const { service, commandLogs, chatCalls } = createService()
  service.handleMessageString('[私聊] [MoMortis1917 ➦ XMCBot01] 存', 'system', null, { json: {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(commandLogs.length, 1)
  assert.equal(commandLogs[0].channel, 'private')
  assert.equal(commandLogs[0].commandText, '!存')
  assert.equal(chatCalls.length, 1)
  assert.equal(chatCalls[0][0], 'MoMortis1917')
  assert.equal(chatCalls[0][1], '!存')
})

test('新版私聊前缀：发给别人的私聊不会被本机误吞', async () => {
  const { service, commandLogs } = createService()
  service.handleMessageString('[私聊] [K1nse_ ➦ XMCBot02] 存', 'system', null, { json: {} })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(commandLogs.length, 0)
})
