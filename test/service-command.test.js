const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')
const { BotTaskPool } = require('../src/taskPool')

function createService ({ admin = true, cushionEnabled = true } = {}) {
  const sent = []
  const commandLogs = []
  const replies = []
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
    addCommandReply: reply => replies.push(reply)
  }
  const taskPool = {
    accepted: 0,
    enqueued: [],
    workers: new Set(),
    acceptIncoming: () => {
      taskPool.accepted++
      return true
    },
    enqueue: task => {
      taskPool.enqueued.push(task)
      return Promise.resolve({ status: 'queued' })
    }
  }
  const bot = {
    username: 'BotA',
    players: {
      Admin: { uuid: 'uuid-admin' }
    },
    chat: message => sent.push(message)
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.travel.cushion.enabled = cushionEnabled
  config.server.botName = 'BotA'
  config.commands.msg = '/msg {player} {message}'
  config.debugChat = false
  const service = new CloudStoreService(bot, db, null, null, config, taskPool)
  return { service, sent, commandLogs, replies, taskPool }
}

test('a public command delivered to two bots 3.2 seconds apart creates one request', async t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const pool = new BotTaskPool()
  const first = createService()
  const second = createService()
  first.service.taskPool = second.service.taskPool = pool
  second.service.botId = 'botb'
  let requests = 0
  first.service.handleChat = second.service.handleChat = async () => { requests++ }
  first.service.handleIncoming('Admin', '!合成 指南针1728', 'chat', { channel: 'public' })
  now += 3203
  second.service.handleIncoming('Admin', '!合成 指南针1728', 'messagestr', { channel: 'public' })
  assert.equal(requests, 1)
  assert.equal(first.commandLogs.length, 1)
  assert.equal(second.commandLogs.length, 0)
  second.service.handleIncoming('Admin', '!合成 指南针64', 'chat', { channel: 'public' })
  assert.equal(requests, 2)
  now += 10000
  second.service.handleIncoming('Admin', '!合成 指南针1728', 'chat', { channel: 'public' })
  assert.equal(requests, 3)
})

test('a private command repeated inside the old dedupe window creates two requests', async t => {
  let now = 100000
  t.mock.method(Date, 'now', () => now)
  const pool = new BotTaskPool()
  const fixture = createService()
  fixture.service.taskPool = pool
  let requests = 0
  fixture.service.handleChat = async () => { requests++ }
  fixture.service.handleIncoming('Admin', '!存 潜影盒', 'messagestr:private', { channel: 'private' })
  fixture.service.handleIncoming('Admin', '!存 潜影盒', 'messagestr:private', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(requests, 2, 'the genuine resend is accepted instead of being swallowed')
  assert.equal(fixture.commandLogs.length, 2)
})

test('isDuplicateCommand 过期后放行，seenMessages 清扫后保持有界', async () => {
  const fixture = createService()
  fixture.service.config.timing.commandDedupeMs = 40
  assert.equal(fixture.service.isDuplicateCommand('Admin', '!存', 'test'), false, '首次放行')
  assert.equal(fixture.service.isDuplicateCommand('Admin', '!存', 'test'), true, '窗口内判重')
  await new Promise(resolve => setTimeout(resolve, 60))
  assert.equal(fixture.service.isDuplicateCommand('Admin', '!存', 'test'), false, '过期后同指令放行')
  // 2026-12 之前这张表只进不出：塞 20 条早已过期的垃圾条目，写入新键时应被内联清扫
  for (let i = 0; i < 20; i++) fixture.service.seenMessages.set(`ghost|!x${i}`, 1)
  assert.equal(fixture.service.isDuplicateCommand('Admin', '!取', 'test'), false)
  const live = [...fixture.service.seenMessages.entries()].filter(([, expiresAt]) => expiresAt > Date.now())
  assert.equal(live.length, fixture.service.seenMessages.size, '过期条目全部被清扫')
  assert.ok(fixture.service.seenMessages.size <= 3, '表大小只跟窗口内活跃指令数走')
})

test('admin bot game command bypasses shared task dedupe', async () => {
  const fixture = createService()
  fixture.service.handleIncoming('Admin', '!指令 /say hello', 'chat', { channel: 'public' })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(fixture.taskPool.accepted, 0)
  assert.deepEqual(fixture.sent, ['/say hello'])
  assert.equal(fixture.commandLogs[0].commandText, '!指令 /say hello')
})

test('admin bot game command dedupes repeated events on the same bot', async () => {
  const fixture = createService()
  fixture.service.handleIncoming('Admin', '!指令 /say hello', 'chat', { channel: 'public' })
  fixture.service.handleIncoming('Admin', '!指令 /say hello', 'messagestr', { channel: 'public' })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(fixture.taskPool.accepted, 0)
  assert.deepEqual(fixture.sent, ['/say hello'])
  assert.equal(fixture.commandLogs.length, 1)
})

test('private bot game command confirms only to the receiving bot', async () => {
  const fixture = createService()
  fixture.service.handleIncoming('Admin', '!指令 hello world', 'whisper', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(fixture.sent, ['hello world', '/msg Admin 已执行：hello world'])
  assert.equal(fixture.replies[0].message, '已执行：hello world')
})

test('non-admin bot game command is rejected', async () => {
  const fixture = createService({ admin: false })
  fixture.service.handleIncoming('Admin', '!指令 /stop', 'whisper', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))

  assert.deepEqual(fixture.sent, ['/msg Admin 你没有权限让机器人发送游戏内指令。'])
  assert.equal(fixture.replies[0].message, '你没有权限让机器人发送游戏内指令。')
})

test('admin can toggle detailed craft logs for this bot at runtime', () => {
  const fixture = createService()
  const lines = []
  fixture.service.craftDebugWriter = line => lines.push(line)

  fixture.service.handleIncoming('Admin', '！调试 合成日志 开', 'whisper', { channel: 'private' })
  assert.equal(fixture.service.craftDebugEnabled, true)
  fixture.service.debugCraft('batch_start', { operationId: 'craft:test', triggers: 10 })

  fixture.service.handleIncoming('Admin', '!调试 合成日志 关', 'whisper', { channel: 'private' })
  fixture.service.debugCraft('batch_end', { operationId: 'craft:test' })

  assert.equal(fixture.service.craftDebugEnabled, false)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /craft-debug/)
  assert.match(lines[0], /"botId":"bota"/)
  assert.match(lines[0], /"event":"batch_start"/)
  assert.match(lines[0], /"triggers":10/)
  assert.equal(fixture.taskPool.accepted, 0)
  assert.ok(fixture.sent.some(message => message.includes('合成日志已开启')))
  assert.ok(fixture.sent.some(message => message.includes('合成日志已关闭')))
})

test('private admins can toggle craft logs without the command prefix', () => {
  const fixture = createService()

  fixture.service.handleIncoming('Admin', '调试 合成日志 开', 'whisper', { channel: 'private' })

  assert.equal(fixture.service.craftDebugEnabled, true)
  assert.ok(fixture.sent.some(message => message.includes('合成日志已开启')))
})

test('non-admin craft debug commands are silently ignored', () => {
  const fixture = createService({ admin: false })

  fixture.service.handleIncoming('Admin', '!调试 合成日志 开', 'whisper', { channel: 'private' })

  assert.notEqual(fixture.service.craftDebugEnabled, true)
  assert.equal(fixture.taskPool.accepted, 0)
  assert.deepEqual(fixture.sent, [])
})

test('cushion travel logs default off and private toggles affect only the receiving bot', () => {
  const fixture = createService()
  const warehouseCalls = []
  fixture.service.warehouse = {
    setCushionTravelDebugEnabled: enabled => warehouseCalls.push(enabled)
  }

  assert.equal(fixture.service.cushionTravelDebugEnabled, false)
  fixture.service.handleIncoming('Admin', '调试 坐垫日志 开', 'whisper', { channel: 'private' })
  assert.equal(fixture.service.cushionTravelDebugEnabled, true)
  assert.equal(fixture.service.cushionMovementEnabled, true)
  assert.deepEqual(warehouseCalls, [true])

  fixture.service.handleIncoming('Admin', '!调试 坐垫日志 关', 'messagestr:private', { channel: 'private' })
  assert.equal(fixture.service.cushionTravelDebugEnabled, false)
  assert.deepEqual(warehouseCalls, [true, false])
  assert.ok(fixture.sent.some(message => /BotA.*坐垫日志已开启.*重启后自动关闭/.test(message)))
  assert.ok(fixture.sent.some(message => /BotA.*坐垫日志已关闭.*重启后自动关闭/.test(message)))
})

test('non-admin cushion log commands are silently ignored', () => {
  const fixture = createService({ admin: false })
  let warehouseCalls = 0
  fixture.service.warehouse = {
    setCushionTravelDebugEnabled: () => { warehouseCalls++ }
  }

  fixture.service.handleIncoming('Admin', '!调试 坐垫日志 开', 'whisper', { channel: 'private' })

  assert.equal(fixture.service.cushionTravelDebugEnabled, false)
  assert.equal(warehouseCalls, 0)
  assert.deepEqual(fixture.sent, [])
})

test('invalid cushion log syntax is rejected without changing debug state', () => {
  const fixture = createService()

  fixture.service.handleIncoming('Admin', '!调试 坐垫日志', 'whisper', { channel: 'private' })

  assert.equal(fixture.service.cushionTravelDebugEnabled, false)
  assert.match(fixture.sent.join(' '), /坐垫日志 开\/关/)
})

test('cushion movement mode defaults on and a single-bot fixture toggles immediately', () => {
  const fixture = createService()
  const warehouseCalls = []
  fixture.service.warehouse = {
    setCushionMovementEnabled: enabled => warehouseCalls.push(enabled)
  }

  assert.equal(fixture.service.cushionMovementEnabled, true)
  fixture.service.handleIncoming('Admin', '!调试 坐垫移动 关', 'messagestr:private', { channel: 'private' })
  assert.equal(fixture.service.cushionMovementEnabled, false)
  assert.deepEqual(warehouseCalls, [false])

  fixture.service.handleIncoming('Admin', '调试 坐垫移动 开', 'whisper', { channel: 'private' })
  assert.equal(fixture.service.cushionMovementEnabled, true)
  assert.deepEqual(warehouseCalls, [false, true])
  assert.ok(fixture.sent.some(message => /BotA.*坐垫移动模式已关闭/.test(message)))
  assert.ok(fixture.sent.some(message => /BotA.*坐垫移动模式已开启/.test(message)))
})

test('cushion movement can be disabled by config at startup', () => {
  const fixture = createService({ cushionEnabled: false })

  assert.equal(fixture.service.cushionMovementEnabled, false)
})

test('non-admin cushion mode commands have no state or warehouse side effect', () => {
  const fixture = createService({ admin: false })
  let warehouseCalls = 0
  fixture.service.warehouse = {
    setCushionMovementEnabled: () => { warehouseCalls++ }
  }

  fixture.service.handleIncoming('Admin', '!调试 坐垫移动 开', 'whisper', { channel: 'private' })

  assert.equal(fixture.service.cushionMovementEnabled, true)
  assert.equal(warehouseCalls, 0)
  assert.deepEqual(fixture.sent, [])
})

test('invalid cushion mode syntax is rejected without changing mode', () => {
  const fixture = createService()

  fixture.service.handleIncoming('Admin', '!调试 坐垫移动', 'whisper', { channel: 'private' })

  assert.equal(fixture.service.cushionMovementEnabled, true)
  assert.match(fixture.sent.join(' '), /坐垫移动 开\/关/)
})

test('service reports the warehouse cushion cleanup state', () => {
  const fixture = createService()
  fixture.service.warehouse = { hasActiveCushionTravel: () => true }

  assert.equal(fixture.service.hasActiveCushionTravel(), true)
  fixture.service.warehouse.hasActiveCushionTravel = () => false
  assert.equal(fixture.service.hasActiveCushionTravel(), false)
})

test('private debug go navigates the receiving worker to a player position snapshot', async () => {
  const group = createBotGroup()
  const fixture = group.fixtures[0]
  const calls = []
  fixture.service.bot.players.Admin.entity = {
    position: { x: 12.5, y: 64, z: -7.25 }
  }
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = {
    gotoNear: async (x, y, z) => {
      calls.push({ bot: fixture.service.bot.username, x, y, z })
    }
  }

  fixture.service.handleIncoming('Admin', '调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()

  assert.deepEqual(calls, [{ bot: 'BotA', x: 12.5, y: 64, z: -7.25 }])
  assert.equal(fixture.service.active, null)
  assert.equal(fixture.taskPool.accepted, 0)
  assert.match(fixture.sent.join(' '), /BotA.*Admin.*12\.5.*64.*-7\.25.*已提交前往任务/)
  assert.match(fixture.sent.join(' '), /BotA.*Admin.*已到达/)
})

test('debug go accepts a case-insensitive player entry', () => {
  const fixture = createService()
  fixture.service.ready = true
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = { gotoNear: async () => {} }
  delete fixture.service.bot.players.Admin
  fixture.service.bot.players.admiN = {
    uuid: 'uuid-admin',
    entity: { position: { x: 1, y: 2, z: 3 } }
  }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })

  assert.match(fixture.sent.join(' '), /admiN.*1.*2.*3/)
})

test('debug go reports an unknown player without navigating', () => {
  const fixture = createService()
  delete fixture.service.bot.players.Admin

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })

  assert.match(fixture.sent.join(' '), /Admin.*尚未同步/)
  assert.equal(fixture.taskPool.accepted, 0)
})

test('debug go reports a missing player entity without navigating', () => {
  const fixture = createService()
  Object.defineProperty(fixture.service.bot, 'entities', {
    configurable: true,
    get: () => {
      throw new Error('debug go must not scan bot.entities')
    }
  })

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })

  assert.match(fixture.sent.join(' '), /Admin.*实体尚未加载/)
  assert.equal(fixture.taskPool.accepted, 0)
})

test('debug go rejects non-finite player coordinates without navigating', () => {
  const fixture = createService()
  fixture.service.bot.players.Admin.entity = {
    position: { x: Number.NaN, y: 64, z: 0 }
  }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })

  assert.match(fixture.sent.join(' '), /Admin.*坐标无效/)
  assert.equal(fixture.taskPool.accepted, 0)
})

test('debug go does not resolve the player after the position snapshot is taken', () => {
  const fixture = createService()
  const player = {
    uuid: 'uuid-admin',
    entity: { position: { x: 4, y: 5, z: 6 } }
  }
  fixture.service.bot.players.Admin = player

  const snapshot = fixture.service.resolvePlayerPositionSnapshot('Admin')
  player.entity.position.x = 99
  player.entity.position.y = 100
  player.entity.position.z = 101

  assert.deepEqual(snapshot, { username: 'Admin', x: 4, y: 5, z: 6 })
  assert.equal(Object.isFrozen(snapshot), true)
})

test('queued debug go waits for the receiving worker and keeps the original snapshot', async () => {
  const group = createBotGroup()
  const fixture = group.fixtures[0]
  const calls = []
  const player = {
    entity: { position: { x: 20, y: 65, z: 30 } }
  }
  fixture.service.bot.players.Admin = player
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = {
    gotoNear: async (x, y, z) => {
      calls.push({ bot: fixture.service.bot.username, x, y, z })
    }
  }
  fixture.service.active = { type: 'withdraw' }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()
  assert.deepEqual(calls, [])
  assert.equal(group.pool.queue.length, 1)
  assert.equal(group.pool.queue[0].exclusive, true)
  assert.equal(group.pool.queue[0].stickyWorker, fixture.service)

  player.entity.position.x = 999
  player.entity.position.y = 70
  player.entity.position.z = 999
  fixture.service.active = null
  group.pool.dispatch()
  await flushTasks()

  assert.deepEqual(calls, [{ bot: 'BotA', x: 20, y: 65, z: 30 }])
})

test('debug go reports when the exclusive task is cancelled before execution', async () => {
  const group = createBotGroup()
  const fixture = group.fixtures[0]
  let gotoCalls = 0
  fixture.service.bot.players.Admin.entity = {
    position: { x: 5, y: 66, z: 7 }
  }
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = {
    gotoNear: async () => {
      gotoCalls++
    }
  }
  group.pool.fused = true

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()

  assert.equal(gotoCalls, 0)
  assert.match(fixture.sent.join(' '), /调试 前往失败.*任务池.*未受理/)
})

test('debug go propagates navigation failures without reporting arrival', async () => {
  const group = createBotGroup()
  const fixture = group.fixtures[0]
  fixture.service.bot.players.Admin.entity = {
    position: { x: 8, y: 9, z: 10 }
  }
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = {
    gotoNear: async () => {
      const error = new Error('cushion Shift dismount was not confirmed')
      error.code = 'CUSHION_DISMOUNT_FAILED'
      throw error
    }
  }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()

  assert.match(fixture.sent.join(' '), /调试 前往失败.*CUSHION_DISMOUNT_FAILED.*dismount was not confirmed/)
  assert.equal(fixture.sent.filter(message => message.includes('调试 前往失败')).length, 1)
  assert.doesNotMatch(fixture.sent.join(' '), /已到达/)
})

test('debug go reports when its queued task is cancelled before execution', async () => {
  const group = createBotGroup()
  const fixture = group.fixtures[0]
  let gotoCalls = 0
  fixture.service.bot.players.Admin.entity = {
    position: { x: 11, y: 67, z: 13 }
  }
  fixture.service.bot.pathfinder = {}
  fixture.service.warehouse = {
    gotoNear: async () => {
      gotoCalls++
    }
  }
  fixture.service.active = { type: 'withdraw' }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()
  const cancelled = group.pool.cancelQueuedForWorker(fixture.service)
  await flushTasks()

  assert.equal(cancelled, 1)
  assert.equal(gotoCalls, 0)
  assert.match(fixture.sent.join(' '), /调试 前往失败.*排队任务已取消/)
})

test('debug go never substitutes another worker when the receiver is unavailable', async () => {
  const group = createBotGroup()
  const receiver = group.fixtures[0]
  const calls = []
  let enqueueCalls = 0
  const enqueue = group.pool.enqueue.bind(group.pool)
  group.pool.enqueue = task => {
    enqueueCalls++
    return enqueue(task)
  }
  receiver.service.bot.players.Admin.entity = {
    position: { x: 1, y: 2, z: 3 }
  }
  for (const fixture of group.fixtures) {
    fixture.service.bot.pathfinder = {}
    fixture.service.warehouse = {
      gotoNear: async () => calls.push(fixture.service.bot.username)
    }
  }
  receiver.service.ready = false

  receiver.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })
  await flushTasks()

  assert.deepEqual(calls, [])
  assert.equal(enqueueCalls, 0)
  assert.match(receiver.sent.join(' '), /接收机器人 BotA 当前不可用/)
  assert.doesNotMatch(group.replies().join(' '), /已到达/)
})

test('non-admin debug go is silently ignored', () => {
  const fixture = createService({ admin: false })
  fixture.service.bot.players.Admin.entity = {
    position: { x: 1, y: 2, z: 3 }
  }

  fixture.service.handleIncoming('Admin', '!调试 前往', 'whisper', { channel: 'private' })

  assert.deepEqual(fixture.sent, [])
  assert.equal(fixture.taskPool.accepted, 0)
})

test('death aborts cushion travel for only the receiving bot and preserves other bot state', () => {
  const group = createBotGroup()
  const reasons = group.fixtures.map(() => [])
  group.fixtures.forEach((fixture, index) => {
    fixture.service.warehouse = { abortCushionTravel: reason => reasons[index].push(reason) }
    fixture.service.bot.clearControlStates = () => {}
    fixture.service.active = { type: 'withdraw', username: 'Admin', cancelled: false }
  })

  group.fixtures[1].service.handleDeath()

  assert.deepEqual(reasons, [[], ['机器人死亡，坐垫移动已停止。'], []])
  assert.equal(group.fixtures[0].service.active.cancelled, false)
  assert.equal(group.fixtures[2].service.active.cancelled, false)
  assert.equal(group.fixtures[1].service.active.cancelled, true)
})

test('connection invalidation aborts cushion travel before warehouse invalidation', () => {
  const fixture = createService()
  const calls = []
  fixture.service.warehouse = {
    abortCushionTravel: reason => calls.push(['abort', reason]),
    invalidateConnection: reason => calls.push(['invalidate', reason])
  }

  fixture.service.invalidateConnection('hot reload restart')

  assert.deepEqual(calls, [
    ['abort', 'hot reload restart'],
    ['invalidate', 'hot reload restart']
  ])
})

test('active task cancellation aborts cushion travel and keeps existing cleanup', () => {
  const fixture = createService()
  const calls = []
  fixture.service.warehouse = { abortCushionTravel: reason => calls.push(['abort', reason]) }
  fixture.service.active = { type: 'withdraw', cancelled: false }
  fixture.service.craftController = { cancel: reason => calls.push(['craft', reason]) }
  fixture.service.packingController = { cancel: reason => calls.push(['packing', reason]) }
  fixture.service.bot.pathfinder = { stop: () => calls.push(['path', 'stop']) }
  fixture.service.bot.clearControlStates = () => calls.push(['controls', 'clear'])

  assert.equal(fixture.service.cancelActiveTask('fuse reason'), true)
  assert.equal(fixture.service.active.cancelled, true)
  assert.deepEqual(calls, [
    ['abort', 'fuse reason'],
    ['craft', 'fuse reason'],
    ['packing', 'fuse reason'],
    ['path', 'stop'],
    ['controls', 'clear']
  ])
})

test('cushion abort failure does not prevent remaining task cleanup', () => {
  const fixture = createService()
  const calls = []
  fixture.service.warehouse = { abortCushionTravel: () => { throw new Error('cushion unavailable') } }
  fixture.service.active = { type: 'withdraw', cancelled: false }
  fixture.service.craftController = { cancel: reason => calls.push(['craft', reason]) }
  fixture.service.packingController = { cancel: reason => calls.push(['packing', reason]) }
  fixture.service.bot.pathfinder = { stop: () => calls.push(['path', 'stop']) }
  fixture.service.bot.clearControlStates = () => calls.push(['controls', 'clear'])

  assert.equal(fixture.service.cancelActiveTask('fuse reason'), true)
  assert.deepEqual(calls, [
    ['craft', 'fuse reason'],
    ['packing', 'fuse reason'],
    ['path', 'stop'],
    ['controls', 'clear']
  ])
})

test('direct task cancellation aborts cushion travel even without an active task', () => {
  const fixture = createService()
  const reasons = []
  fixture.service.warehouse = { abortCushionTravel: reason => reasons.push(reason) }

  assert.equal(fixture.service.cancelActiveTask('idle fuse'), false)
  assert.deepEqual(reasons, ['idle fuse'])
})

function createBotGroup (options = {}) {
  const pool = new BotTaskPool(DEFAULT_CONFIG)
  const fixtures = ['BotA', 'BotB', 'BotC'].map(name => {
    const fixture = createService(options)
    fixture.service.bot.username = name
    fixture.service.botId = name.toLowerCase()
    fixture.service.ready = true
    fixture.service.taskPool = pool
    pool.register(fixture.service)
    return fixture
  })
  return { pool, fixtures, replies: () => fixtures.flatMap(fixture => fixture.sent) }
}

async function flushTasks () {
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
}

test('public craft debug toggles every online bot before sending one final reply', () => {
  const group = createBotGroup()
  const calls = []
  for (const fixture of group.fixtures) {
    const original = fixture.service.handleCraftDebugCommand.bind(fixture.service)
    fixture.service.handleCraftDebugCommand = (...args) => {
      assert.deepEqual(group.replies(), [], 'reply sent before all bots finished')
      calls.push(fixture.service.bot.username)
      return original(...args)
    }
    fixture.service.active = { type: 'craft' }
  }
  group.fixtures[0].service.handleIncoming('Admin', '!调试 合成日志 开', 'chat', { channel: 'public' })

  assert.deepEqual(calls, ['BotA', 'BotB', 'BotC'])
  assert.ok(group.fixtures.every(fixture => fixture.service.craftDebugEnabled))
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /3 个机器人.*合成日志已开启/)
  assert.ok(group.fixtures.every(fixture => fixture.service.active.type === 'craft'))
})

test('public debug chat events across bots share dedupe and a later off command still applies', () => {
  const group = createBotGroup()
  for (const command of ['!调试 合成日志 开', '!调试 合成日志 关']) {
    for (const fixture of group.fixtures) {
      for (const source of ['chat', 'messagestr', 'packet:player_chat']) {
        fixture.service.handleIncoming('Admin', command, source, { channel: 'public' })
      }
    }
  }
  assert.equal(group.replies().length, 2)
  assert.ok(group.fixtures.every(fixture => fixture.service.craftDebugEnabled === false))
  assert.match(group.replies()[1], /合成日志已关闭/)
})

test('invalid public debug syntax returns one usage reply without changing any bot', () => {
  const group = createBotGroup()
  for (const fixture of group.fixtures) {
    fixture.service.handleIncoming('Admin', '!调试 合成输出 开', 'chat', { channel: 'public' })
  }
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /格式：!调试 合成日志 开\/关/)
  assert.ok(group.fixtures.every(fixture => fixture.service.craftDebugEnabled === false))
})

test('private debug affects only the addressed bot and dedupes its repeated packet event', () => {
  const group = createBotGroup()
  for (const source of ['whisper', 'messagestr:private']) {
    group.fixtures[1].service.handleIncoming('Admin', '调试 合成日志 开', source, { channel: 'private' })
  }
  assert.deepEqual(group.fixtures.map(fixture => fixture.service.craftDebugEnabled), [false, true, false])
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /机器人 BotB 的合成日志已开启/)
})

test('public debug ignores bots whose connection is invalid or not ready', () => {
  const group = createBotGroup()
  group.fixtures[1].service.connectionInvalidated = true
  group.fixtures[2].service.ready = false
  group.fixtures[0].service.handleIncoming('Admin', '!调试 合成日志 开', 'chat', { channel: 'public' })
  assert.deepEqual(group.fixtures.map(fixture => fixture.service.craftDebugEnabled), [true, false, false])
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /1 个机器人.*合成日志已开启/)
})

test('a failed debug toggle does not stop the other bots and is reported in the single reply', () => {
  const group = createBotGroup()
  group.fixtures[1].service.handleCraftDebugCommand = () => { throw new Error('toggle failed') }
  group.fixtures[0].service.handleIncoming('Admin', '!调试 合成日志 开', 'chat', { channel: 'public' })
  assert.deepEqual(group.fixtures.map(fixture => fixture.service.craftDebugEnabled), [true, false, true])
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /2 个机器人.*合成日志已开启/)
  assert.match(group.replies()[0], /BotB.*toggle failed/)
})

test('non-admin public debug stays silent and leaves every bot unchanged', () => {
  const group = createBotGroup({ admin: false })
  for (const fixture of group.fixtures) {
    fixture.service.handleIncoming('Admin', '!调试 合成日志 开', 'chat', { channel: 'public' })
  }
  assert.deepEqual(group.replies(), [])
  assert.ok(group.fixtures.every(fixture => fixture.service.craftDebugEnabled === false))
})

test('formatted public system chat shares the same broadcast reply as messagestr events', () => {
  const group = createBotGroup()
  const message = '『椰汁橙』Admin > !调试 合成日志 开'
  for (const fixture of group.fixtures) {
    fixture.service.handleSystemChatPacket({ content: { text: message } })
    fixture.service.handleMessageString(message, 'system')
  }
  assert.ok(group.fixtures.every(fixture => fixture.service.craftDebugEnabled))
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /3 个机器人.*合成日志已开启/)
})

test('formatted private system chat affects only its recipient and dedupes whisper events', () => {
  const group = createBotGroup()
  const message = '[Admin -> BotB] 调试 合成日志 开'
  for (const fixture of group.fixtures) {
    fixture.service.handleSystemChatPacket({ content: { text: message } })
    fixture.service.handleMessageString(message, 'system')
  }
  group.fixtures[1].service.handleIncoming('Admin', '调试 合成日志 开', 'whisper', { channel: 'private' })
  assert.deepEqual(group.fixtures.map(fixture => fixture.service.craftDebugEnabled), [false, true, false])
  assert.equal(group.replies().length, 1)
})

test('public cushion mode toggles every ready bot once without clearing active tasks', () => {
  const group = createBotGroup()
  const active = { type: 'craft', username: 'Admin' }
  for (const fixture of group.fixtures) {
    fixture.service.cushionMovementEnabled = false
    fixture.service.active = active
    fixture.service.warehouse = {
      setCushionMovementEnabled: enabled => {
        assert.equal(enabled, true)
      }
    }
  }
  group.fixtures[2].service.ready = false

  for (const source of ['chat', 'messagestr', 'packet:player_chat']) {
    group.fixtures[0].service.handleIncoming('Admin', '!调试 坐垫移动 开', source, { channel: 'public' })
  }

  assert.deepEqual(
    group.fixtures.map(fixture => fixture.service.cushionMovementEnabled),
    [true, true, false]
  )
  assert.ok(group.fixtures.slice(0, 2).every(fixture => fixture.service.active === active))
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /2 个机器人.*坐垫移动模式已开启/)
})

test('private cushion mode command toggles every ready bot globally', () => {
  const group = createBotGroup()
  const calls = []
  for (const fixture of group.fixtures) {
    fixture.service.cushionMovementEnabled = false
    const name = fixture.service.bot.username
    fixture.service.warehouse = {
      setCushionMovementEnabled: enabled => calls.push([name, enabled])
    }
  }

  group.fixtures[1].service.handleIncoming('Admin', '!调试 坐垫移动 开', 'whisper', { channel: 'private' })

  assert.deepEqual(
    group.fixtures.map(fixture => fixture.service.cushionMovementEnabled),
    [true, true, true]
  )
  assert.deepEqual(calls.map(call => call[1]), [true, true, true])
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /3 个机器人.*坐垫移动模式已开启/)
})

test('public debug go navigates only the accepting bot', async () => {
  const group = createBotGroup()
  const calls = []
  group.fixtures.forEach((fixture, index) => {
    fixture.service.bot.players.Admin.entity = {
      position: { x: index + 1, y: 64 + index, z: 100 + index }
    }
    fixture.service.bot.pathfinder = {}
    fixture.service.warehouse = {
      gotoNear: async (x, y, z) => {
        calls.push({ bot: fixture.service.bot.username, x, y, z })
      }
    }
  })

  for (const fixture of group.fixtures) {
    fixture.service.handleIncoming('Admin', '!调试 前往', 'chat', { channel: 'public' })
  }
  await flushTasks()

  assert.deepEqual(calls, [{ bot: 'BotA', x: 1, y: 64, z: 100 }])
  assert.equal(group.replies().length, 2)
  assert.match(group.replies().join(' '), /BotA.*1.*64.*100/)
  assert.doesNotMatch(group.replies().join(' '), /BotB|BotC/)
})

test('one cushion mode failure does not stop the remaining bots', () => {
  const group = createBotGroup()
  for (const fixture of group.fixtures) fixture.service.cushionMovementEnabled = false
  group.fixtures[1].service.warehouse = {
    setCushionMovementEnabled: () => { throw new Error('mode unavailable') }
  }

  group.fixtures[0].service.handleIncoming('Admin', '!调试 坐垫移动 开', 'chat', { channel: 'public' })

  assert.deepEqual(
    group.fixtures.map(fixture => fixture.service.cushionMovementEnabled),
    [true, false, true]
  )
  assert.match(group.replies()[0], /2 个机器人.*坐垫移动模式已开启/)
  assert.match(group.replies()[0], /BotB.*mode unavailable/)
})

test('public cushion log toggles every ready bot before sending one reply', () => {
  const group = createBotGroup()
  const active = { type: 'craft', username: 'Admin' }
  for (const fixture of group.fixtures) {
    fixture.service.active = active
    fixture.service.warehouse = {
      setCushionTravelDebugEnabled: enabled => {
        assert.equal(enabled, true)
      }
    }
  }
  group.fixtures[2].service.ready = false

  for (const source of ['chat', 'messagestr', 'packet:player_chat']) {
    group.fixtures[0].service.handleIncoming('Admin', '!调试 坐垫日志 开', source, { channel: 'public' })
  }

  assert.deepEqual(
    group.fixtures.map(fixture => fixture.service.cushionTravelDebugEnabled),
    [true, true, false]
  )
  assert.ok(group.fixtures.slice(0, 2).every(fixture => fixture.service.active === active))
  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /2 个机器人.*坐垫日志已开启.*重启后自动关闭/)
})

test('one cushion log toggle failure does not stop the remaining bots', () => {
  const group = createBotGroup()
  group.fixtures[1].service.warehouse = {
    setCushionTravelDebugEnabled: () => { throw new Error('logger unavailable') }
  }

  group.fixtures[0].service.handleIncoming('Admin', '!调试 坐垫日志 开', 'chat', { channel: 'public' })

  assert.deepEqual(
    group.fixtures.map(fixture => fixture.service.cushionTravelDebugEnabled),
    [true, false, true]
  )
  assert.match(group.replies()[0], /2 个机器人.*坐垫日志已开启/)
  assert.match(group.replies()[0], /BotB.*logger unavailable/)
})

test('admin task fuse stops every worker, drains safely, and keeps recovery records', async () => {
  const group = createBotGroup()
  let release
  const running = group.pool.enqueue({ type: 'craft', run: () => new Promise(resolve => { release = resolve }) })
  await new Promise(resolve => setImmediate(resolve))
  let cancelRequests = 0
  group.fixtures[0].service.cancelActiveTask = () => { cancelRequests++; return true }

  group.fixtures[0].service.handleIncoming('Admin', '!调试 任务熔断', 'whisper', { channel: 'private' })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(group.pool.fused, true)
  assert.equal(cancelRequests, 1)
  assert.ok(group.replies().some(message => message.includes('任务熔断已触发')))
  release(null)
  await running
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(group.pool.fused, false)
  assert.ok(group.replies().some(message => message.includes('恢复记录未删除')))
})

test('public task fuse is applied once across bots and sends one reply', () => {
  const group = createBotGroup()
  for (const fixture of group.fixtures) {
    for (const source of ['chat', 'messagestr', 'packet:player_chat']) {
      fixture.service.handleIncoming('Admin', '!调试 任务熔断', source, { channel: 'public' })
    }
  }

  assert.equal(group.replies().length, 1)
  assert.match(group.replies()[0], /任务熔断已触发/)
  assert.match(group.replies()[0], /恢复记录未删除/)
})

test('private cushion debug reports only cushions within six blocks and writes a log', () => {
  const fixture = createService()
  const lines = []
  fixture.service.bot.entity = { position: { x: 0, y: 64, z: 0 } }
  fixture.service.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 6, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 6.01, y: 64, z: 0 } },
    3: { id: 3, name: 'item', position: { x: 1, y: 64, z: 0 } }
  }
  fixture.service.cushionDebugWriter = line => lines.push(line)

  fixture.service.handleIncoming('Admin', '调试 检测坐垫', 'whisper', { channel: 'private' })

  const reply = fixture.sent.join(' ')
  assert.match(reply, /1 个坐垫/)
  assert.match(reply, /6,64,0/)
  assert.doesNotMatch(reply, /7,64,0/)
  assert.equal(lines.length, 1)
  assert.match(lines[0], /^\[cushion-debug\] /)
  const record = JSON.parse(lines[0].replace(/^\[cushion-debug\] /, ''))
  assert.equal(record.scope, 'private')
  assert.equal(record.radius, 6)
  assert.equal(record.uniqueCount, 1)
  assert.deepEqual(record.uniqueCushions.map(row => row.coordinate), ['6,64,0'])
  assert.match(record.message, /1 个坐垫/)
  assert.equal(fixture.taskPool.accepted, 0)
})

test('public cushion debug scans every ready bot, deduplicates coordinates, and replies once', () => {
  const group = createBotGroup()
  group.fixtures[0].service.bot.entity = { position: { x: 0, y: 64, z: 0 } }
  group.fixtures[0].service.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 1, y: 64, z: 0 } },
    2: { id: 2, name: 'cushion', position: { x: 7, y: 64, z: 0 } }
  }
  group.fixtures[1].service.bot.entity = { position: { x: 0, y: 64, z: 0 } }
  group.fixtures[1].service.bot.entities = {
    3: { id: 3, name: 'cushion', position: { x: 1, y: 64, z: 0 } },
    4: { id: 4, name: 'cushion', position: { x: 2, y: 64, z: 1 } }
  }
  group.fixtures[2].service.bot.entity = { position: { x: 20, y: 64, z: 20 } }
  group.fixtures[2].service.bot.entities = {}

  const lines = []
  group.fixtures[0].service.cushionDebugWriter = line => lines.push(line)
  for (const fixture of group.fixtures) {
    fixture.service.handleIncoming('Admin', '!调试 检测坐垫', 'chat', { channel: 'public' })
  }

  const reply = group.replies().join(' ')
  assert.match(reply, /3 个机器人/)
  assert.match(reply, /2 个坐垫/)
  assert.equal((reply.match(/1,64,0/g) || []).length, 1)
  assert.match(reply, /2,64,1/)
  assert.equal(lines.length, 1)
  const record = JSON.parse(lines[0].replace(/^\[cushion-debug\] /, ''))
  assert.equal(record.scope, 'public')
  assert.equal(record.observedBots.length, 3)
  assert.equal(record.uniqueCount, 2)
  assert.match(record.message, /2 个坐垫/)
  assert.deepEqual(record.uniqueCushions[0], {
    coordinate: '1,64,0',
    x: 1,
    y: 64,
    z: 0,
    minDistance: 1,
    observers: ['BotA', 'BotB']
  })
})

test('a cushion debug log writer failure does not suppress the final reply', () => {
  const fixture = createService()
  fixture.service.bot.entity = { position: { x: 0, y: 64, z: 0 } }
  fixture.service.bot.entities = {
    1: { id: 1, name: 'cushion', position: { x: 1, y: 64, z: 0 } }
  }
  fixture.service.cushionDebugWriter = () => { throw new Error('log unavailable') }

  fixture.service.handleIncoming('Admin', '!调试 检测坐垫', 'whisper', { channel: 'private' })

  assert.match(fixture.sent.join(' '), /1 个坐垫/)
  assert.match(fixture.sent.join(' '), /1,64,0/)
})

test('non-admin cushion debug is ignored without scanning or replying', () => {
  const fixture = createService({ admin: false })
  let scans = 0
  fixture.service.bot.entity = { position: { x: 0, y: 64, z: 0 } }
  fixture.service.bot.entities = new Proxy({}, {
    ownKeys: () => {
      scans++
      return []
    }
  })

  fixture.service.handleIncoming('Admin', '!调试 检测坐垫', 'chat', { channel: 'public' })
  fixture.service.handleIncoming('Admin', '!调试 检测坐垫', 'whisper', { channel: 'private' })

  assert.equal(scans, 0)
  assert.deepEqual(fixture.sent, [])
})
