const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreWebServer = require('../src/webServer')

function fixture (active = [], queued = [], legacy = null) {
  return new CloudStoreWebServer({}, {}, () => ({ active: legacy, taskPool: { snapshot: () => ({ active, queued }) } }))
}
const user = { uuid: 'player-one', username: 'Alice' }
const other = { type: 'withdraw', username: 'Bob', targetUsername: 'Bob', botName: 'Bot1', phase: 'withdraw_from_chests' }
const own = { type: 'withdraw', username: 'Alice', targetUsername: 'Alice', botName: 'Bot2', phase: 'withdraw_dropping' }

test('own status retains a durable craft while its recovery is between scheduled retries', () => {
  const server = fixture()
  server.db.pendingCraftOperations = () => [
    { id: 'craft:other', actor: 'Bob', botId: 'bot-one' },
    { id: 'craft:own', actor: 'Alice', botId: 'bot-two' }
  ]
  assert.equal(server.activeSnapshot(user).operationId, 'craft:own')
  assert.equal(server.activeSnapshot(user).phase, 'waiting_recovery')
  assert.equal(server.activeSnapshot({ username: 'Unknown' }), null)
  assert.equal(server.activeSnapshot(), null)
  server.db.pendingCraftOperations = () => []
  assert.equal(server.activeSnapshot(user), null)
})

test('only the original player sees committed craft progress, including between recovery attempts', () => {
  const active = [{ ...own, type: 'craft' }]
  const server = fixture(active)
  server.db.pendingCraftOperations = () => [{ id: 'part1', actor: 'Alice', botId: 'bot-two' }]
  server.db.craftTaskProgress = (id, actor) => {
    assert.equal(id, 'part1')
    assert.equal(actor, 'Alice')
    return { operationId: 'group', confirmedBatches: 29, batchIndex: 29, stored: 1721 }
  }
  assert.equal(server.activeSnapshot(user).batchIndex, 29)
  assert.equal(server.activeSnapshot().confirmedBatches, undefined)
  assert.equal(server.activeSnapshot({ username: 'Bob' }), null)
  active.length = 0
  assert.equal(server.activeSnapshot(user).operationId, 'group')
  assert.equal(server.activeSnapshot(user).stored, 1721)
})

test('own snapshot selects this player while global snapshot keeps the first task', () => {
  const server = fixture([other, own])
  assert.equal(server.activeSnapshot().botName, 'Bot1')
  assert.equal(server.activeSnapshot(user).botName, 'Bot2')
  assert.equal(server.activeSnapshot({ username: 'alice' }).botName, 'Bot2')
})

test('other players active and queued work do not keep this player busy', () => {
  const server = fixture([other], [{ type: 'deposit', username: 'Carol' }], other)
  assert.equal(server.activeSnapshot(user), null)
  assert.equal(server.activeSnapshot().queuedCount, 1)
})

test('own queued task remains pending behind another player', () => {
  const server = fixture([other], [{ type: 'withdraw', username: 'Alice' }, { type: 'deposit', username: 'Carol' }])
  assert.equal(server.activeSnapshot(user).phase, 'queued')
  assert.equal(server.activeSnapshot(user).queuedCount, 1)
})

test('delivery recipients and legacy single-bot tasks are included', () => {
  const incoming = { ...own, username: 'Bob', targetUsername: 'Alice' }
  assert.equal(fixture([incoming]).activeSnapshot(user).botName, 'Bot2')
  assert.equal(fixture([], [], own).activeSnapshot(user).botName, 'Bot2')
  assert.equal(fixture([], [], other).activeSnapshot(user), null)
})

test('authenticated me includes own status and logged-out me does not', () => {
  const server = fixture([other, own])
  server.decorateUser = value => value
  server.tryAutoRegisterOnWebLogin = () => null
  server.db = { listWebOwnersForUser: () => [], getEffectiveDefaultOwnerUuid: () => 'player-one' }
  assert.equal(server.apiMe({ user }).active.botName, 'Bot1')
  assert.equal(server.apiMe({ user }).ownActive.botName, 'Bot2')
  assert.equal('ownActive' in server.apiMe({}), false)
})
