const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { EventEmitter } = require('node:events')
const { installFatalProtocolPacketCapture, releaseBotConnection } = require('../src/botConnection')

function createBot () {
  const calls = []
  return {
    calls,
    end: reason => calls.push(['end', reason]),
    _client: {
      socket: {
        destroy: () => calls.push(['destroy'])
      }
    }
  }
}

test('failed connection is released so a replacement bot can launch', () => {
  const bot = createBot()
  const service = {}
  const unregistered = []
  const state = { bot, service, deviceCode: { userCode: 'ABCD' } }

  assert.equal(releaseBotConnection(state, bot, service, { unregister: value => unregistered.push(value) }, 'retry auth'), true)
  assert.equal(state.bot, null)
  assert.equal(state.service, null)
  assert.equal(state.deviceCode, null)
  assert.deepEqual(unregistered, [service])
  assert.deepEqual(bot.calls, [['end', 'retry auth'], ['destroy']])
})

test('connection services are invalidated before the worker is unregistered', () => {
  const bot = createBot()
  const calls = []
  const service = { invalidateConnection: reason => calls.push(['invalidate', reason]) }
  const state = { bot, service }

  assert.equal(releaseBotConnection(state, bot, service, {
    unregister: value => calls.push(['unregister', value])
  }, 'connection ended', { terminate: false }), true)

  assert.deepEqual(calls, [['invalidate', 'connection ended'], ['unregister', service]])
})

test('normal end cleanup does not try to terminate an already-ended transport', () => {
  const bot = createBot()
  const service = {}
  const state = { bot, service }

  assert.equal(releaseBotConnection(state, bot, service, null, 'ended', { terminate: false }), true)
  assert.deepEqual(bot.calls, [])
})

test('late events from an old bot cannot release its replacement', () => {
  const oldBot = createBot()
  const newBot = createBot()
  const oldService = {}
  const newService = {}
  const state = { bot: newBot, service: newService }

  assert.equal(releaseBotConnection(state, oldBot, oldService, { unregister: () => assert.fail('must not unregister stale service') }, 'late end'), false)
  assert.equal(state.bot, newBot)
  assert.equal(state.service, newService)
  assert.deepEqual(oldBot.calls, [])
})

test('fatal protocol capture saves the latest decompressed packet inside the configured directory', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-protocol-capture-'))
  try {
    const splitter = new EventEmitter()
    const client = new EventEmitter()
    client.splitter = splitter
    client.version = '1.21.11'
    const capture = installFatalProtocolPacketCapture({ username: 'BotA', _client: client }, { directory })
    const packet = Buffer.from('0a080011', 'hex')
    splitter.emit('data', packet)

    const packetPath = capture.dump(new Error('SlotComponent read error'), { botName: 'BotA' })

    assert.deepEqual(fs.readFileSync(packetPath), packet)
    const metadata = JSON.parse(fs.readFileSync(packetPath.replace(/\.bin$/, '.json'), 'utf8'))
    assert.equal(metadata.version, '1.21.11')
    assert.equal(metadata.bytes, packet.length)
    assert.match(metadata.error, /SlotComponent/)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('fatal protocol capture prefers the exact buffer that made the deserializer throw', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-protocol-capture-'))
  try {
    const splitter = new EventEmitter()
    const client = new EventEmitter()
    client.splitter = splitter
    client.version = '1.21.11'
    client.deserializer = {
      parsePacketBuffer: () => { throw new Error('SlotComponent read error') }
    }
    const capture = installFatalProtocolPacketCapture({ username: 'BotA', _client: client }, { directory })
    const failingPacket = Buffer.from('120102030405', 'hex')
    let parseError
    try {
      client.deserializer.parsePacketBuffer(failingPacket)
    } catch (error) {
      parseError = error
    }
    splitter.emit('data', Buffer.from('00', 'hex'))

    const packetPath = capture.dump(parseError, { botName: 'BotA' })

    assert.deepEqual(fs.readFileSync(packetPath), failingPacket)
    const metadata = JSON.parse(fs.readFileSync(packetPath.replace(/\.bin$/, '.json'), 'utf8'))
    assert.equal(metadata.source, 'deserializer')
    assert.equal(metadata.packetId, 0x12)
  } finally {
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('1.21.11 window items repairs the extra bee NBT int-array prefix before decoding', () => {
  const splitter = new EventEmitter()
  const client = new EventEmitter()
  client.splitter = splitter
  let decodedBuffer = null
  client.deserializer = {
    parsePacketBuffer: buffer => {
      decodedBuffer = Buffer.from(buffer)
      return { data: { name: 'window_items', params: {} }, metadata: {} }
    }
  }
  installFatalProtocolPacketCapture({ username: 'BotA', _client: client })

  const malformed = Buffer.from('12000b0a08001150617065722e537061776e526561736f6e00', 'hex')
  client.deserializer.parsePacketBuffer(malformed)

  assert.deepEqual(decodedBuffer, Buffer.from('12000a08001150617065722e537061776e526561736f6e00', 'hex'))
})

test('忙时反复停用和启用只保留当前意图，旧定时器不能关闭当前连接或替代连接', () => {
  const vm = require('node:vm')
  const source = fs.readFileSync(require.resolve('../src/index'), 'utf8')
  const functions = source.slice(source.indexOf('function setManagedAccountEnabled ('), source.indexOf('function launchBot ('))
  const service = { botId: 'bot-a', active: { type: 'withdraw' } }
  const state = { account: { id: 'a', botName: 'Bot-A' }, bot: createBot(), desiredEnabled: true, service }
  const workers = new Set([service])
  let draining = true
  const tasks = { register: s => workers.add(s), unregister: s => workers.delete(s), cancelQueuedCraftRecovery () {}, isWorkerDraining: () => draining }
  const context = { states: new Map([['a', state]]), db: { setBotAccountEnabled: (id, enabled) => ({ ...state.account, enabled }) },
    taskPool: tasks, clearTimeout () {}, setTimeout: fn => fn, releaseBotConnection, launchBot: () => assert.fail('重复连接') }
  vm.runInNewContext(functions, context)
  context.setManagedAccountEnabled('a', false)
  const stale = state.drainTimer
  assert.equal(state.status, 'draining')
  assert.equal(workers.size, 0)
  context.setManagedAccountEnabled('a', true)
  assert.equal(state.status, 'online')
  assert.equal(workers.size, 1)
  context.setManagedAccountEnabled('a', false)
  const current = state.drainTimer
  stale()
  assert.equal(state.drainTimer, current)
  service.active = null
  current()
  assert.equal(state.status, 'draining')
  draining = false
  const oldTimer = state.drainTimer
  state.bot = createBot()
  oldTimer()
  assert.ok(state.bot)
  context.setManagedAccountEnabled('a', false)
  assert.equal(state.bot, null)
})

test('首只 Bot、同版本后登录及重连均绑定协商字典，旧连接的回调不改变当前目录', () => {
  const vm = require('node:vm')
  const source = fs.readFileSync(require.resolve('../src/index'), 'utf8')
  const hook = source.match(/bot\.once\('login', \(\) => \{\n    if \(state\.bot !== bot\) return[\s\S]*?\n  \}\)/)[0]
  const shared = { currentCatalogVersion: '1.21.11', db: {}, console: { log () {} }, createCatalogForVersion: version => ({ version }) }
  shared.attachCatalog = catalog => { shared.db.catalog = catalog }
  const connect = (version, stale = false) => {
    const received = []
    const bind = { setCatalog: c => received.push(c) }
    const bot = new EventEmitter()
    Object.assign(bot, { registry: { version: { minecraftVersion: version } }, _craftingExecutor: bind })
    Object.assign(shared, { bot, state: { bot: stale ? {} : bot }, warehouse: bind, service: bind })
    vm.runInNewContext(hook, shared)
    bot.emit('login')
    return received
  }
  for (let i = 0; i < 3; i++) {
    const received = connect('26.3')
    assert.equal(received.length, 3)
    assert.ok(received.every(c => c === shared.db.catalog && c.version === '26.3'))
  }
  assert.deepEqual(connect('1.21.11', true), [])
  assert.equal(shared.db.catalog.version, '26.3')
})
