const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')

const CloudStoreWebServer = require('../src/webServer')

function createFixture ({ canAccess = true } = {}) {
  const calls = []
  const db = {
    db: {
      prepare: () => ({ run: () => {}, get: () => null, all: () => [] })
    },
    isAdmin: () => false,
    listCustomWarehousesForPlayer: () => [],
    canWebUserAccessOwner: () => canAccess,
    ownerLabel: owner => owner,
    getCustomWarehouse: () => null
  }
  const service = {
    taskPool: { snapshot: () => ({ active: [], queued: [] }) },
    previewWithdrawShortage: (...args) => {
      calls.push(args)
      return {
        requests: args[2],
        allocations: [{ itemId: 'minecraft:stone', amount: 2 }],
        shortages: [{ itemId: 'minecraft:stone', missing: 3 }],
        shortage: [{ itemId: 'minecraft:stone', missing: 3 }],
        craft: [{ itemId: 'minecraft:stone', amount: 3, status: 'unavailable', reason: 'needs_collection' }]
      }
    }
  }
  const server = new CloudStoreWebServer(db, { web: { enabled: true, host: '127.0.0.1', port: 0 } }, () => service)
  server.sessions.set('test-session', {
    sid: 'test-session', createdAt: Date.now(), lastSeenAt: Date.now(), expiresAt: Date.now() + 60000,
    user: { uuid: 'player-1', username: 'Alice' }
  })
  return { server, calls }
}

async function request (server, body, path = '/api/action/withdraw/plan', cookie = 'cs_sid=test-session') {
  server.start()
  await new Promise(resolve => server.server.once('listening', resolve))
  const address = server.server.address()
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: address.port, path, method: 'POST',
      headers: { cookie, 'content-type': 'application/json' }
    }, res => {
      let text = ''
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(text) }))
    })
    req.on('error', reject)
    req.end(JSON.stringify(body))
  })
}

test('withdraw planning endpoint returns a read-only shortage plan and active snapshot', async () => {
  const { server, calls } = createFixture()
  try {
    const response = await request(server, {
      ownerUuid: 'player-1',
      items: [{ itemKey: 'stone-key', amount: 5 }],
      targetUsername: 'Alice'
    })
    assert.equal(response.status, 200)
    assert.equal(response.body.ok, true)
    assert.equal(response.body.withdrawRequestVersion, 1)
    assert.equal(response.body.buildReturnVersion, 1)
    assert.equal(response.body.shortage[0].missing, 3)
    assert.equal(response.body.craft[0].status, 'unavailable')
    assert.equal(response.body.active, null)
    assert.equal(response.body.ownActive, null)
    assert.equal(calls.length, 1)
    assert.equal(calls[0][1], 'player-1')
  } finally {
    await new Promise(resolve => server.server?.close(resolve))
  }
})

test('withdraw planning endpoint enforces warehouse access', async () => {
  const { server, calls } = createFixture({ canAccess: false })
  try {
    const response = await request(server, { ownerUuid: 'other-owner', items: [{ itemKey: 'stone-key', amount: 1 }] })
    assert.equal(response.status, 403)
    assert.equal(response.body.ok, false)
    assert.equal(calls.length, 0)
  } finally {
    await new Promise(resolve => server.server?.close(resolve))
  }
})

test('build returns carry their request id and the combined route only delivers to the requester', async () => {
  const requestId = '841be24b-3bdd-4055-b80d-89a44626c2c8'
  for (const action of ['deposit', 'withdraw-deposit']) {
    const { server } = createFixture()
    const service = server.serviceProvider()
    const submitted = []
    service.startWebDeposit = (...args) => submitted.push(args)
    service.startWebWithdrawMany = (...args) => submitted.push(args)
    try {
      const response = await request(server, { requestId, ownerUuid: 'shared', targetUsername: 'Alice', items: [{ itemKey: 'stone', amount: 4 }] }, '/api/action/' + action)
      assert.equal(response.status, 200)
      assert.equal(submitted.length, 1)
      assert.equal(submitted[0][0].uuid, 'player-1')
      assert.equal(submitted[0][1], 'shared')
      if (action === 'deposit') assert.equal(submitted[0][2], requestId)
      else {
        assert.deepEqual(submitted[0][4], { requestId, continueWithDeposit: true })
        assert.throws(() => server.apiWithdrawDeposit(server.sessions.get('test-session'), { targetUsername: 'SomeoneElse', requestId }), /本人/)
        assert.equal(submitted.length, 1)
      }
    } finally {
      await new Promise(resolve => server.server.close(resolve))
    }
  }
})

test('original withdrawal status is scoped to the authenticated player and accessible warehouse', async () => {
  const id = '841be24b-3bdd-4055-b80d-89a44626c2c8'
  for (const [canAccess, cookie, expected] of [[true, 'cs_sid=test-session', 200], [false, 'cs_sid=test-session', 403], [true, '', 401]]) {
    const { server } = createFixture({ canAccess })
    const lookups = []
    server.db.withdrawRequest = (...keys) => {
      lookups.push(keys)
      return { requestId: id, status: 'running' }
    }
    try {
      const response = await request(server, { ownerUuid: 'shared', requestId: id, actor: 'another-player' }, '/api/action/withdraw/status', cookie)
      assert.equal(response.status, expected)
      assert.deepEqual(lookups, expected === 200 ? [['player-1', 'shared', id]] : [])
      if (expected === 200) {
        assert.equal(response.body.withdrawal.status, 'running')
        assert.equal(response.body.ownActive, null)
      }
    } finally {
      await new Promise(resolve => server.server.close(resolve))
    }
  }
})
