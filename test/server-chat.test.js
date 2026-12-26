const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture () {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.username = 'StorageBot'
  bot.players = { Admin: { uuid: 'uuid-a' }, Alex: { uuid: 'uuid-b' }, Pi: { uuid: 'uuid-c' } }
  const sent = []
  const commands = []
  bot.chat = text => sent.push(text)
  const db = {
    claimLegacyRecoveryTask: () => {},
    isAdmin: (username, uuid) => username === 'Admin' && uuid === 'uuid-a',
    addCommandReply: () => {},
    runWithCommandContext: (_, fn) => fn(),
    runWithBotContext: (_, fn) => fn(),
    createCommandLog: row => commands.push(row)
  }
  const service = new CloudStoreService(bot, db, null, null, structuredClone(DEFAULT_CONFIG))
  service.scheduleCraftAutoRecovery = () => {}
  service.handleChat = async () => {}
  return { service, bot, commands, sent }
}

test('原版私聊、插件私聊和公屏命令按各自渠道受理', () => {
  const { service, commands } = fixture()
  service.handleMessageString('Alex whispers to you: 存', 'chat', 'uuid-b')
  service.handleMessageString('Pi 悄悄地对你说：查', 'system')
  service.handleMessageString('[Alex -> me] 取 石头', 'system')
  service.handleMessageString('[私聊] [Admin ➦ StorageBot] 存', 'system')
  service.handleMessageString('<Alex> !存', 'chat', 'uuid-b')
  service.handleMessageString('[VIP] Admin: ！查', 'system')
  assert.deepEqual(commands.map(({ username, commandText, channel }) => [username, commandText, channel]), [
    ['Alex', '!存', 'private'],
    ['Pi', '!查', 'private'],
    ['Alex', '!取 石头', 'private'],
    ['Admin', '!存', 'private'],
    ['Alex', '!存', 'public'],
    ['Admin', '!查', 'public']
  ])
})

test('同一条私聊从原始包和 Mineflayer 派生事件只受理一次，真实重发仍可用', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { service, bot, commands } = fixture()
  service.start()
  const input = '[Alex -> StorageBot] !存'
  bot._client.emit('system_chat', { content: { text: input } })
  bot.emit('whisper', 'Alex', '!存')
  bot.emit('messagestr', input, 'system')
  assert.equal(commands.length, 1)
  bot.emit('messagestr', input, 'system')
  assert.equal(commands.length, 2)
})

test('拒绝串台、引述私聊、冒名、玩家列表未确认身份以及动作栏消息', () => {
  const { service, commands } = fixture()
  service.handleMessageString('[Admin -> OtherBot] !存', 'system')
  service.handleMessageString('<Alex> [Admin -> StorageBot] !存', 'system')
  service.handleMessageString('<Alex> Admin: !存', 'chat', 'uuid-b')
  service.handleMessageString('Admin whispers to you: 存', 'chat', 'uuid-b')
  service.handleMessageString('<Admin> !存', 'chat', 'unknown-uuid')
  service.handleMessageString('OfflineName whispers to you: 存', 'system')
  service.handleMessageString('[Admin -> me] !存', 'game_info')
  assert.deepEqual(commands, [])
})

test('只接受在线管理员的完整系统传送请求，使用服务器配置的定向回复', () => {
  const { service, sent } = fixture()
  service.handleMessageString('Admin has requested to teleport to you.', 'system')
  service.config.commands.tpaccept = '/accept {player}'
  service.handleMessageString('Admin 请求传送到你的位置。', 'system')
  service.handleMessageString('Alex 请求传送到你的位置。', 'system')
  service.handleMessageString('<Alex> Admin 请求传送到你的位置', 'system')
  service.handleMessageString('Admin 请求传送到你的位置', 'chat', 'uuid-a')
  service.handleMessageString('Admin 请求传送到你的位置', 'system', 'uuid-b')
  service.config.commands.tpaccept = ''
  service.handleMessageString('Admin 请求传送到你的位置', 'system')
  assert.deepEqual(sent, ['/tpaccept Admin', '/accept Admin'])
})

test('默认不执行每日任务，也不解析插件转账通知', async () => {
  const { service, sent } = fixture()
  let calls = 0
  service.subscriptions = { handleSystemMessage: () => { calls++; return { matched: true } } }
  await service.handleDailyTasksCommand('Admin')
  await service.handleDailyQuestCommand('Admin')
  service.handleMessageString('received 10', 'system')
  assert.equal(calls, 0)
  assert.deepEqual(sent, [])
  service.config.features.subscriptions = true
  service.handleMessageString('received 10', 'system')
  assert.equal(calls, 1)
})

test('服务器可自定义私聊命令，密码不在回复和日志中回显', async () => {
  const { service, sent } = fixture()
  service.config.commands.msg = '/tell {player} {message}'
  service.getPlayer = username => ({ username, uuid: 'uuid-b' })
  service.db.setWebLoginToken = (_, username, password) => {
    assert.equal(username, 'Alex')
    assert.equal(password, 'hidden-value')
  }
  await service.handleWebLoginToken('Alex', '!设置密码 hidden-value', { source: 'messagestr:private' })
  assert.match(sent[0], /^\/tell Alex /)
  assert.ok(!sent.some(line => line.includes('hidden-value')))
  assert.doesNotMatch(service.redactSensitiveText('[Alex -> me] 设置密码 hidden-value'), /hidden-value/)
})

test('身份冲突时不使用离线同名记录回退', () => {
  const { service } = fixture()
  service.db.hasIdentityConflict = () => true
  assert.throws(() => service.getPlayer('Missing'), /无法确认/)
  assert.throws(() => service.resolvePlayer('Missing'), /无法确认/)
})
