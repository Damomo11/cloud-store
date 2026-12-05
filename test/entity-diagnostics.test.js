const test = require('node:test')
const assert = require('node:assert/strict')
const { nearestEntitySnapshot } = require('../src/entityDiagnostics')
const CloudStoreService = require('../src/service')
const { BotTaskPool } = require('../src/taskPool')
const { DEFAULT_CONFIG } = require('../src/config')

const UUID = '11111111-2222-3333-4444-555555555555'
function entity (id, x, extra = {}) {
  return { id, type: 'animal', name: 'pig', uuid: UUID, position: { x, y: 64, z: 0 }, ...extra }
}
function bot (entities = {}) {
  const self = entity(1, 0, { type: 'player', username: 'BotA' })
  return { username: 'BotA', entity: self, players: { Admin: { uuid: UUID } }, entities }
}

test('nearest diagnostic includes a disguised mob and compares the real Tab UUID', () => {
  const b = bot({ 2: entity(2, 2) })
  const before = structuredClone(b)
  const snapshot = nearestEntitySnapshot(b, 'admin')
  assert.equal(snapshot.nearest.name, 'pig')
  assert.equal(snapshot.nearest.type, 'animal')
  assert.equal(snapshot.nearest.matchesActorUuid, true)
  assert.equal(snapshot.nearest.matchesActorEntityId, null)
  assert.deepEqual(b, before)
  b.entities[2].position.x = 5
  assert.equal(snapshot.nearest.position.x, 2, 'copy coordinates instead of retaining an entity reference')
})

test('player disguise reports a different UUID while preserving entity-id evidence', () => {
  const other = entity(2, 1, { type: 'player', username: 'SomeoneElse', uuid: 'virtual-uuid' })
  const b = bot({ 2: other })
  b.players.Admin.entity = { id: 2 }
  const snapshot = nearestEntitySnapshot(b, 'Admin')
  assert.equal(snapshot.nearest.uuid, 'virtual-uuid')
  assert.equal(snapshot.nearest.matchesActorUuid, false)
  assert.equal(snapshot.nearest.matchesActorEntityId, true)
})

test('self, drops, projectiles, removed entities and invalid coordinates are excluded', () => {
  const b = bot()
  b.entities = {
    1: b.entity,
    item: entity(2, 0, { type: 'other', name: 'item' }),
    arrow: entity(3, 0, { type: 'projectile', name: 'arrow' }),
    gone: entity(4, 0, { isValid: false }),
    invalid: entity(5, NaN),
    duplicateSelf: entity(1, 0),
    wanted: entity(6, 3, { type: 'hostile', name: 'zombie' })
  }
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest.id, 6)
})

test('Map tables, vertical distance and the 16-block boundary are supported', () => {
  const b = bot(new Map([[2, entity(2, 0, { position: { x: 0, y: 81, z: 0 } })], [3, entity(3, 16)]]))
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest.id, 3)
  b.entities.delete(3)
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest, null)
})

test('missing UUID is unknown rather than a false identity match', () => {
  const b = bot({ 2: entity(2, 1, { uuid: undefined }) })
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest.matchesActorUuid, null)
  b.entities[2].uuid = UUID.replace(/-/g, '').toUpperCase()
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest.matchesActorUuid, true)
})

test('registry fallback preserves an otherwise missing living entity type', () => {
  const b = bot({ 2: entity(2, 1, { type: undefined, entityType: 42 }) })
  b.registry = { entities: { 42: { type: 'passive' } } }
  assert.equal(nearestEntitySnapshot(b, 'Admin').nearest.type, 'passive')
})

function serviceFixture ({ admin = true, pool = new BotTaskPool(), name = 'BotA' } = {}) {
  const b = bot({ 2: entity(2, 2) })
  b.username = name
  const config = structuredClone(DEFAULT_CONFIG)
  config.debugRawChat = false
  config.debugChat = false
  const service = new CloudStoreService(b, { isAdmin: () => admin }, null, null, config, pool)
  const replies = [], logs = []
  service.msg = (username, message) => replies.push(message)
  service.entityDebugWriter = line => logs.push(line)
  pool.enqueue = () => assert.fail('diagnostic must not enqueue a business task')
  b.chat = () => assert.fail('diagnostic must not issue game commands')
  service.ready = true
  pool.workers.add(service)
  return { service, pool, replies, logs }
}

test('private diagnostic works while busy, supports omitted prefix and deduplicates chat events', () => {
  const f = serviceFixture()
  const active = { type: 'withdraw' }
  f.service.active = active
  f.service.handleIncoming('Admin', '调试 最近实体', 'whisper', { channel: 'private' })
  f.service.handleIncoming('Admin', '!调试 最近实体', 'messagestr:private', { channel: 'private' })
  assert.equal(f.logs.length, 1)
  assert.match(f.replies.join(' '), /实体ID=2/)
  assert.match(f.replies.join(' '), new RegExp(UUID))
  assert.equal(f.service.active, active)
  const record = JSON.parse(f.logs[0].replace(/^\[entity-debug\] /, ''))
  assert.equal(record.actorTab.uuid, UUID)
  assert.equal(record.nearest.matchesActorUuid, true)
})

test('non-admin cannot trigger a diagnostic or inspect entities', () => {
  const f = serviceFixture({ admin: false })
  Object.defineProperty(f.service.bot, 'entities', { get: () => assert.fail('must check permissions first') })
  f.service.handleIncoming('Admin', '调试 最近实体', 'whisper', { channel: 'private' })
  assert.deepEqual(f.replies, [])
  assert.deepEqual(f.logs, [])
})

test('public command is handled by one bot and its reply identifies that bot', () => {
  const pool = new BotTaskPool()
  const a = serviceFixture({ pool, name: 'BotA' }), b = serviceFixture({ pool, name: 'BotB' })
  for (const f of [a, b]) f.service.handleIncoming('Admin', '!调试 最近实体', 'chat', { channel: 'public' })
  assert.equal(a.logs.length + b.logs.length, 1)
  assert.match(a.replies.join(' '), /BotA 最近实体/)
  assert.equal(b.replies.length, 0)
})

test('an empty entity table and an unavailable bot position produce explicit replies', () => {
  const f = serviceFixture()
  f.service.bot.entities = {}
  f.service.handleCraftDebugCommand('Admin', '!调试 最近实体')
  assert.match(f.replies.join(' '), /未找到/)
  f.service.bot.entity.position.x = Infinity
  assert.equal(f.service.handleCraftDebugCommand('Admin', '!调试 最近实体'), false)
  assert.match(f.replies.join(' '), /机器人坐标不可用/)
})

test('logging failure does not suppress the reply', () => {
  const f = serviceFixture()
  f.service.entityDebugWriter = () => { throw new Error('log unavailable') }
  assert.equal(f.service.handleCraftDebugCommand('Admin', '!调试 最近实体'), true)
  assert.match(f.replies.join(' '), /实体ID=2/)
})
