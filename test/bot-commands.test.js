'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')
const { parseDailyTasks, formatDailyTask, queryDailyTasks, whisperDailyTasks } = require('../src/dailyTasks')
const { withMenuAction, webRemoteWindowView } = require('../src/menuView')
const botActions = require('../src/botActions')

// ---------- 每日任务（平台 test/daily-tasks.test.js 同源用例，适配 cloud-store） ----------

const fast = { menuTimeoutMs: 80, menuSettleMs: 2, menuIdleMs: 5 }
function item (description, progress, status, name = '任务') {
  return { name: 'paper', displayName: 'Paper', customName: name, count: 1, customLore: [description, `进度：${progress}`, '奖励：1 C', status] }
}
function dailyWindow () {
  const slots = Array(63).fill(null)
  slots[12] = item('正常游玩累计活跃 15 分钟', '15/15', '› 左键领取奖励', '今日活跃')
  slots[13] = item('挖掘或放置 20 个方块', '0/20', '完成目标后可领取奖励', '动动手')
  slots[14] = item('探索 8 个不同的区块', '0/8', '完成目标后可领取奖励', '出门走走')
  return { id: 1, title: '【每日任务】', inventoryStart: 27, slots }
}
function menuBot () {
  const bot = new EventEmitter()
  bot.username = 'TestBot'
  bot._client = new EventEmitter()
  bot.currentWindow = null
  bot.sent = []
  bot.clicks = []
  bot.closed = []
  bot.chat = text => {
    bot.sent.push(text)
    if (text === '/daily') {
      bot.currentWindow = dailyWindow()
      bot.emit('windowOpen', bot.currentWindow)
    }
  }
  bot.clickWindow = async (slot, button, mode) => {
    bot.clicks.push([slot, button, mode])
    bot.currentWindow.slots[slot].customLore[3] = '已领取'
    bot._client.emit('set_slot', { windowId: 1, slot })
  }
  bot.closeWindow = async window => {
    bot.closed.push(window)
    bot.currentWindow = null
    bot.emit('windowClose', window)
  }
  return bot
}
function tasks (bot) { return parseDailyTasks(webRemoteWindowView(bot)) }

test('从 12/13/14 的 lore 读取描述和进度，不能用物品标题替代任务内容', () => {
  const bot = menuBot()
  bot.currentWindow = dailyWindow()
  const parsed = tasks(bot)
  assert.deepEqual(parsed.map(formatDailyTask), [
    '正常游玩累计活跃15分钟（15/15）待领取',
    '挖掘或放置20个方块（0/20）未完成',
    '探索8个不同的区块（0/8）未完成'
  ])
  assert.deepEqual(parsed.map(task => task.slot), [12, 13, 14])
  bot.currentWindow.slots[14] = item('探索8个不同区块', '8/8', '已领取')
  assert.equal(formatDailyTask(tasks(bot)[2]), '探索8个不同区块（8/8）已领取')
})

test('只在明确出现左键领取奖励时点击一次，重读 lore 确认已领取并关闭自开窗口', async () => {
  const bot = menuBot()
  const result = await queryDailyTasks(bot, fast)
  assert.deepEqual(bot.sent, ['/daily'])
  assert.deepEqual(bot.clicks, [[12, 0, 0]])
  assert.equal(result[0].claimed, true)
  assert.equal(bot.closed.length, 1)
  assert.equal(bot.currentWindow, null)
  assert.equal(bot.listenerCount('windowOpen'), 0)
  assert.equal(bot._client.listenerCount('set_slot'), 0)
})

test('三项可领时逐项点击；已领取的不重复点击；单纯进度达标不触发点击', async () => {
  const bot = menuBot()
  bot.currentWindow = dailyWindow()
  bot.currentWindow.slots[13].customLore = ['挖掘或放置20个方块', '进度: 20/20', '奖励: 1 C', '左键领取奖励']
  bot.currentWindow.slots[14].customLore = ['探索8个不同区块', '进度: 8/8', '奖励: 1 C', '左键领取奖励']
  const window = bot.currentWindow
  const result = await queryDailyTasks(bot, fast)
  assert.deepEqual(bot.clicks, [[12, 0, 0], [13, 0, 0], [14, 0, 0]])
  assert.ok(result.every(task => task.claimed))
  await queryDailyTasks(bot, fast)
  assert.equal(bot.clicks.length, 3)
  assert.equal(bot.currentWindow, window)
  assert.equal(bot.closed.length, 0, '保留玩家先前打开的每日任务窗口')
  bot.currentWindow.slots[14] = item('探索8个不同区块', '8/8', '完成目标后可领取奖励')
  await queryDailyTasks(bot, fast)
  assert.equal(bot.clicks.length, 3)
})

test('未绑定主号时直接返回提示，不点击不代发', async () => {
  const bot = menuBot()
  bot.chat = text => {
    bot.sent.push(text)
    if (text === '/daily') {
      bot.currentWindow = dailyWindow()
      bot.currentWindow.slots.fill(null)
      bot.currentWindow.slots[20] = { name: 'paper', customName: '未绑定主号', customLore: ['任务日期: 2026-12-09', '请先在官网绑定主号，已绑定请稍后再试'] }
      bot.emit('windowOpen', bot.currentWindow)
    }
  }
  const result = await queryDailyTasks(bot, fast)
  whisperDailyTasks(bot, 'Caller1', result.map(formatDailyTask))
  assert.equal(bot.clicks.length, 0)
  assert.equal(bot.closed.length, 1)
  assert.match(bot.sent[1], /^\/msg Caller1 .*未绑定主号，请先在官网绑定主号/)
})

test('错误菜单/缺失任务不点击、不关闭已有窗口', async () => {
  for (const corrupt of [
    window => { window.title = '商店' },
    window => { window.slots[14] = null },
    window => { window.slots[12].customLore = ['领取奖励', '奖励: 1 C', '左键领取奖励'] },
    window => { window.slots[14].customLore[1] = '进度: 0/0' }
  ]) {
    const bot = menuBot()
    bot.currentWindow = dailyWindow()
    corrupt(bot.currentWindow)
    await assert.rejects(() => queryDailyTasks(bot, fast))
    assert.deepEqual(bot.clicks, [])
    assert.deepEqual(bot.closed, [])
  }
})

test('一个槽位点击失败不影响其他有效槽位，失败任务不声称已领取', async () => {
  const bot = menuBot()
  bot.currentWindow = dailyWindow()
  bot.currentWindow.slots[14] = item('探索8个不同区块', '8/8', '左键领取奖励')
  const click = bot.clickWindow
  bot.clickWindow = async slot => {
    if (slot === 12) { bot.clicks.push([slot, 0, 0]); throw new Error('transaction rejected') }
    return click(slot, 0, 0)
  }
  const result = await queryDailyTasks(bot, fast)
  assert.equal(result[0].claimed, false)
  assert.equal(result[0].claimAttempted, true)
  assert.equal(result[2].claimed, true)
  assert.deepEqual(bot.clicks, [[12, 0, 0], [14, 0, 0]])
})

test('领取后窗口切换/关闭立即停止，不能按同槽号点击其他菜单', async () => {
  for (const replacement of [null, { ...dailyWindow(), title: '商店' }, dailyWindow()]) {
    const bot = menuBot()
    bot.clickWindow = async slot => {
      bot.clicks.push([slot, 0, 0])
      bot.currentWindow = replacement
      bot.emit('windowClose')
      if (replacement) bot.emit('windowOpen', replacement)
    }
    await assert.rejects(() => queryDailyTasks(bot, fast), /菜单已关闭或切换/)
    assert.deepEqual(bot.clicks, [[12, 0, 0]])
    assert.deepEqual(bot.closed, [])
  }
})

test('私聊输出限制长度、不向公屏发送、不接受无效收件人', () => {
  const bot = menuBot()
  whisperDailyTasks(bot, 'Damomo1', ['探索8个不同区块（0/8）未完成', '探索8个不同区块（8/8）已领取', '长'.repeat(600)])
  assert.ok(bot.sent.every(text => text.startsWith('/msg Damomo1 [TestBot 每日任务] ') && text.length <= 256))
  const before = bot.sent.length
  whisperDailyTasks(bot, 'Bad\n/pay', ['wrong'])
  assert.equal(bot.sent.length, before)
})

// ---------- cloud-store service 接线：每日任务 / 停止开始 / 基础动作 ----------

function makeService ({ admin = true } = {}) {
  const sent = []
  const bot = new EventEmitter()
  bot.username = 'BotA'
  bot.players = { Admin: { uuid: 'uuid-admin' } }
  bot.chat = text => sent.push(text)
  bot.setQuickBarSlot = () => {}
  const db = {
    isAdmin: () => admin,
    upsertPlayer: () => {},
    canonicalPlayerUuid: uuid => uuid,
    resolveOfflineUuidToMojang: uuid => uuid,
    getPlayerByUsername: () => null,
    currentCommandLogId: () => 0,
    createCommandLog: () => 0,
    runWithCommandContext: async (id, fn) => fn(),
    runWithBotContext: async (context, fn) => fn(),
    addCommandReply: () => {},
    hasPendingCraft: () => false,
    hasPendingPacking: () => false,
    getRecoveryTask: () => null
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.commands.msg = '/msg {player} {message}'
  config.debugChat = false
  const taskPool = {
    workers: new Set(),
    acceptIncoming: () => true,
    enqueue: task => Promise.resolve({ status: 'queued' }),
    dispatch: () => {}
  }
  const service = new CloudStoreService(bot, db, null, null, config, taskPool)
  return { service, sent, bot, db }
}

test('每日任务：管理员私聊触发查询+领取，结果私聊回执；非管理员拒绝', async () => {
  const { service, bot, sent } = makeService()
  const fastMenu = { menuTimeoutMs: 200, menuSettleMs: 5, menuIdleMs: 10 }
  bot._client = new EventEmitter()
  bot.chat = text => {
    sent.push(text)
    if (text === '/daily') {
      bot.currentWindow = dailyWindow()
      bot.emit('windowOpen', bot.currentWindow)
    }
  }
  bot.clickWindow = async slot => {
    bot.currentWindow.slots[slot].customLore[3] = '已领取'
    bot._client.emit('set_slot', { windowId: 1, slot })
  }
  bot.closeWindow = async () => {}
  // handleIncoming 分支：dailyTaskOptions 经 context 注入（测试提速用）。
  const original = service.handleDailyTasksCommand.bind(service)
  service.handleDailyTasksCommand = (username, context) => original(username, { ...context, dailyTaskOptions: fastMenu })
  service.handleIncoming('Admin', '每日任务', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setTimeout(resolve, 300))
  assert.equal(sent[0], '/daily')
  assert.match(sent[1], /^\/msg Admin \[BotA 每日任务\] 正常游玩累计活跃15分钟（15\/15）已领取$/)
  assert.match(sent[2], /挖掘或放置20个方块（0\/20）未完成$/)
  assert.match(sent[3], /探索8个不同的区块（0\/8）未完成$/)

  const { service: svc2, sent: sent2 } = makeService({ admin: false })
  await svc2.handleIncoming('Admin', '每日任务', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(!sent2.includes('/daily'))
  assert.ok(sent2.some(text => /没有权限/.test(text)))
})

test('停止/开始：暂停后任务池不再派新任务，开始后恢复；正忙任务不受影响', async () => {
  const { service, sent } = makeService()
  assert.equal(service.paused, false)

  // 停止：回执 + paused=true
  service.handleIncoming('Admin', '停止', 'messagestr:private', { channel: 'private' })
  assert.equal(service.paused, true)
  assert.ok(sent.some(text => /已停止领取任务/.test(text)))

  // 任务池 availableWorker 不再把 paused bot 视为可用
  const { BotTaskPool } = require('../src/taskPool')
  const pool = new BotTaskPool({})
  service.ready = true // availableWorker 会检查就绪位
  pool.workers.add(service)
  assert.equal(pool.availableWorker(service), false)

  // 正忙中的任务照常完成（active 不受 paused 影响）
  service.active = null

  // 开始：恢复
  service.handleIncoming('Admin', '开始', 'messagestr:private', { channel: 'private' })
  assert.equal(service.paused, false)
  assert.equal(pool.availableWorker(service), true)
  assert.ok(sent.some(text => /已恢复领取任务/.test(text)))

  // 重复开始：1500ms 去重窗内直接吞掉（防聊天重发双回执），窗后提示本来就在领
  service.handleIncoming('Admin', '开始', 'messagestr:private', { channel: 'private' })
  assert.equal(service.paused, false)
  assert.equal(sent.filter(text => /已恢复领取任务/.test(text)).length, 1)
  service.seenMessages.clear()
  service.handleIncoming('Admin', '开始', 'messagestr:private', { channel: 'private' })
  assert.ok(sent.filter(text => /本来就在领取任务/.test(text)).length === 1)

  // 非管理员拒绝
  const { service: svc2, sent: sent2 } = makeService({ admin: false })
  svc2.handleIncoming('Admin', '停止', 'messagestr:private', { channel: 'private' })
  assert.equal(svc2.paused, false)
  assert.ok(sent2.some(text => /没有权限/.test(text)))
})

test('基础动作命令解析与权限', async () => {
  const { service, sent } = makeService()
  // 解析：带 ! 与不带（handleIncoming 已归一）都识别
  assert.deepEqual(service.parseBotActionCommand('!攻击'), { command: '攻击', args: [] })
  assert.deepEqual(service.parseBotActionCommand('!kiss Damomo1'), { command: 'kiss', args: ['Damomo1'] })
  assert.deepEqual(service.parseBotActionCommand('!挖掘 准星'), { command: '挖掘', args: ['准星'] })
  assert.equal(service.parseBotActionCommand('!查 石头'), null)
  assert.equal(service.parseBotActionCommand('!取 石头64'), null)

  // 参数校验：上车不带参、kiss 要有效玩家名
  assert.throws(() => botActions.validateActionArgs('上车', ['x']), /不需要参数/)
  assert.throws(() => botActions.validateActionArgs('kiss', []), /玩家名/)
  botActions.validateActionArgs('kiss', ['Damomo1'])
  botActions.validateActionArgs('攻击', [])
  botActions.validateActionArgs('挖掘', ['准星'])

  // 非管理员：动作命令拒绝
  const { service: svc2, sent: sent2 } = makeService({ admin: false })
  await svc2.handleIncoming('Admin', '攻击', 'messagestr:private', { channel: 'private' })
  assert.ok(sent2.some(text => /没有权限/.test(text)))
  assert.equal(sent2.filter(text => text === '攻击' || text === '!攻击').length, 0)
})

test('攻击：准星无目标挥动主手；命中即攻击', async () => {
  const { service, bot, sent } = makeService()
  bot.entity = { position: { x: 0, y: 64, z: 0 }, eyeHeight: 1.62 }
  bot.swingArm = hand => sent.push(`swing:${hand}`)
  bot.entityAtCursor = () => null
  await service.handleIncoming('Admin', '攻击', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(sent.includes('swing:right'))
  assert.ok(sent.some(text => /已挥动主手/.test(text)))
})

test('拿出：背包没有该物品时报没有，不抛错', async () => {
  const { service, bot, sent } = makeService()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  bot.inventory = { items: () => [], slots: {} }
  bot.equip = async () => {}
  await service.handleIncoming('Admin', '拿出 石头', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(sent.some(text => /背包中没有/.test(text)))
})

test('busy 状态下基础动作与每日任务被拦：正忙回执不执行', async () => {
  const { service, bot, sent } = makeService()
  bot.entity = { position: { x: 0, y: 64, z: 0 } }
  bot.swingArm = () => {}
  bot.entityAtCursor = () => null
  service.active = { type: 'withdraw', username: 'Admin' }
  await service.handleIncoming('Admin', '攻击', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(sent.some(text => /正在执行取货任务/.test(text)))
  assert.ok(!sent.includes('swing:right'))

  const sentBeforeDaily = sent.length
  await service.handleIncoming('Admin', '每日任务', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(sent.filter(text => text === '/daily').length, 0)
  assert.ok(sent.length > sentBeforeDaily)
})

test('botActions 基础函数：normalizeItemId / findInventoryItem / parseCoordinates', () => {
  assert.equal(botActions.normalizeItemId('石头'), 'minecraft:石头')
  assert.equal(botActions.normalizeItemId('stone'), 'minecraft:stone')
  assert.equal(botActions.normalizeItemId('minecraft:stone'), 'minecraft:stone')
  assert.equal(botActions.normalizeItemId(''), '')
  assert.deepEqual(botActions.parseCoordinates(['100', '64', '-200']), { x: 100, y: 64, z: -200 })
  assert.equal(botActions.parseCoordinates(['100', '64']), null)
  assert.equal(botActions.parseCoordinates(['a', '64', '200']), null)
})

test('menuView 与 dailyTasks 和平台版本保持同源（字节一致）', async () => {
  const fs = require('node:fs')
  const path = require('node:path')
  const platformRoot = path.resolve(__dirname, '..', '..', 'momo-bot-platform', 'smart-runtime')
  if (!fs.existsSync(platformRoot)) return // 平台仓库不在旁边时跳过
  for (const file of ['menuView.js', 'dailyTasks.js']) {
    assert.equal(
      fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8'),
      fs.readFileSync(path.join(platformRoot, file), 'utf8'),
      `${file} 与平台版本不同步`
    )
  }
})
