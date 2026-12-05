const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Vec3 } = require('vec3')
const { resolvePlayerEntity, installPlayerIdentityTracker, yuiMorphUuid } = require('../src/playerEntityResolver')
const CloudStoreService = require('../src/service')
const Warehouse = require('../src/warehouse')
const { DEFAULT_CONFIG } = require('../src/config')

const OWNER = 'd01a6dfd-34bb-4ef0-aff1-9df60bfd6622'
const OTHER = '22222222-3333-4444-8555-666666666666'
const OBSERVED = '205512f6-0790-3adf-a20f-b342b25cba64'
const entity = (uuid = OWNER, extra = {}) => ({ id: 20, uuid, type: 'player', username: 'K1nse_', position: new Vec3(1, 64, 0), ...extra })
function fixture () {
  const bot = {
    _client: new EventEmitter(), players: { K1nse_: { uuid: OWNER, entity: null } }, entities: {},
    entity: { id: 1, position: new Vec3(0, 64, 0) },
    world: { getColumnAt: () => ({}) }, username: 'BotA'
  }
  const dispose = installPlayerIdentityTracker(bot)
  profile(bot, OWNER, 'K1nse_', { listed: true })
  return { bot, dispose }
}
function profile (bot, uuid, name, { listed = false, skinName } = {}) {
  const properties = skinName ? [{ name: 'textures', value: Buffer.from(JSON.stringify({ profileName: skinName })).toString('base64') }] : []
  bot._client.emit('player_info', { action: { add_player: true, update_listed: true }, data: [{ uuid, listed, player: { name, properties } }] })
}

test('YuiMorph UUID generation exactly matches the production screenshot', () => {
  assert.equal(yuiMorphUuid(OWNER, 'Damomo1'), OBSERVED)
  assert.equal(yuiMorphUuid(OWNER.replace(/-/g, '').toUpperCase(), 'DAMOMO1', 'damomo1'), OBSERVED)
  assert.equal(yuiMorphUuid('not-a-uuid', 'Damomo1'), null)
})

test('mob disguise resolves by real UUID without player type or username', () => {
  const { bot } = fixture()
  const cat = entity(OWNER, { type: 'animal', name: 'cat', username: undefined, id: 383873682 })
  bot.entities = new Map([[cat.id, cat]])
  assert.deepEqual(resolvePlayerEntity(bot, 'k1NSE_'), { entity: cat, source: 'uuid' })
})

test('a target already disguised on first sight resolves without entity-id history', () => {
  const { bot } = fixture()
  const disguised = entity(OBSERVED, { username: 'Damomo1', id: 99 })
  bot.entities[99] = disguised
  assert.deepEqual(resolvePlayerEntity(bot, 'K1nse_'), { entity: disguised, source: 'yuimorph-uuid' })
})

test('custom skin source is verified using server profile texture data', () => {
  const { bot } = fixture()
  const uuid = yuiMorphUuid(OWNER, 'Damomo1', 'AnotherSkin')
  const disguised = entity(uuid, { username: 'Damomo1' })
  bot.entities[20] = disguised
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
  profile(bot, uuid, 'Damomo1', { skinName: 'AnotherSkin' })
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, disguised)
})

test('a fake profile shadowing a real player name cannot become that player', () => {
  const { bot } = fixture()
  profile(bot, OTHER, 'Victim', { listed: true })
  const fakeUuid = yuiMorphUuid(OWNER, 'Victim')
  profile(bot, fakeUuid, 'Victim')
  const fake = entity(fakeUuid, { username: 'Victim' })
  bot.entities[20] = fake
  bot.players.Victim = { uuid: fakeUuid, entity: fake }
  assert.equal(resolvePlayerEntity(bot, 'Victim').entity, null)
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, fake)
})

test('same disguise worn by someone else does not match the target UUID', () => {
  const { bot } = fixture()
  bot.entities[20] = entity(yuiMorphUuid(OTHER, 'Damomo1'), { username: 'Damomo1' })
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
})

test('a same-name entity with a conflicting UUID is rejected even through a direct Tab reference', () => {
  const { bot } = fixture()
  const fake = entity(OTHER)
  bot.entities[20] = fake
  bot.players.K1nse_.entity = fake
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
})

test('respawn and reused entity IDs are resolved afresh by UUID', () => {
  const { bot } = fixture()
  const old = entity()
  bot.players.K1nse_.entity = old
  const replacement = entity(OWNER, { id: 777, type: 'animal', username: undefined })
  bot.entities = { 20: entity(OTHER), 777: replacement }
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, replacement)
  bot.entities = { 20: entity(OTHER) }
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null, 'never use the stale direct reference')
})

test('removed, invalid-position and duplicate UUID entities cannot be selected', () => {
  const { bot } = fixture()
  bot.entities[20] = entity(OWNER, { isValid: false })
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
  bot.entities[20] = entity(OWNER, { position: new Vec3(NaN, 64, 0) })
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
  bot.entities = { 20: entity(), 21: entity(OWNER, { id: 21 }) }
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
})

test('malformed and oversized textures fail closed without breaking packet handling', () => {
  const { bot } = fixture()
  const uuid = yuiMorphUuid(OWNER, 'Damomo1', 'AnotherSkin')
  bot.entities[20] = entity(uuid, { username: 'Damomo1' })
  for (const value of ['not-json', 'x'.repeat(20000)]) {
    bot._client.emit('player_info', { action: { add_player: true }, data: [{ uuid, listed: false, player: { name: 'Damomo1', properties: [{ name: 'textures', value }] } }] })
    assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
  }
})

test('profile removal and new login discard virtual skin metadata', () => {
  const { bot } = fixture()
  const uuid = yuiMorphUuid(OWNER, 'Damomo1', 'AnotherSkin')
  bot.entities[20] = entity(uuid, { username: 'Damomo1' })
  profile(bot, uuid, 'Damomo1', { skinName: 'AnotherSkin' })
  assert.ok(resolvePlayerEntity(bot, 'K1nse_').entity)
  bot._client.emit('player_remove', { players: [uuid] })
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
  profile(bot, uuid, 'Damomo1', { skinName: 'AnotherSkin' })
  bot._client.emit('login', {})
  assert.equal(resolvePlayerEntity(bot, 'K1nse_').entity, null)
})

test('tracker is idempotent and cleans up its listeners on disconnect', () => {
  const { bot } = fixture()
  installPlayerIdentityTracker(bot)
  assert.equal(bot._client.listenerCount('player_info'), 1)
  bot._client.emit('end')
  for (const name of ['player_info', 'player_remove', 'login', 'end']) assert.equal(bot._client.listenerCount(name), 0)
})

test('service arrival detection and warehouse aiming resolve the same disguised entity', async () => {
  const { bot } = fixture()
  const disguised = entity(OBSERVED, { username: 'Damomo1', id: 99 })
  bot.entities[99] = disguised
  bot.lookAt = async target => assert.deepEqual(target, disguised.position)
  bot.blockAt = () => ({ name: 'air' })
  const service = Object.create(CloudStoreService.prototype)
  service.bot = bot
  service.config = structuredClone(DEFAULT_CONFIG)
  const warehouse = Object.create(Warehouse.prototype)
  warehouse.bot = bot
  warehouse.config = structuredClone(DEFAULT_CONFIG)
  warehouse.debug = () => {}
  assert.equal(service.resolvePlayerEntity('K1nse_').entity, disguised)
  assert.equal(await service.waitForPlayerNearby('K1nse_', 500, 8), true)
  assert.equal(warehouse.resolvePlayerEntity('K1nse_'), disguised)
  await warehouse.lookAtPlayer('K1nse_')
  bot.entities = {}
  await assert.rejects(warehouse.lookAtPlayer('K1nse_'), /找不到玩家/)
})
