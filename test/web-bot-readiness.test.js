const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const StoreDb = require('../src/db')
const Web = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

test('普通登录用户只读检测机器人上线、恢复、忙碌和停止接单，不泄露账号或提交任务', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  const pool = { workers: new Set(), queue: [], isWorkerDraining: worker => worker.draining }
  const web = new Web(db, config, () => ({ taskPool: pool }))
  const server = http.createServer((req, res) => web.handle(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); db.close() })
  const get = async (path, cookie) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: cookie ? { cookie } : {} })
    return { status: response.status, body: await response.json() }
  }
  assert.equal((await get('/api/bots/ready')).status, 401)
  db.upsertPlayer('alice', 'Alice'); db.createPersonalWarehouse('alice', 'Alice')
  db.setWebLoginToken('alice', 'Alice', 'local-readiness-password')
  const login = await fetch(`http://127.0.0.1:${server.address().port}/api/login`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: 'local-readiness-password' })
  })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const count = () => db.db.prepare('SELECT total_changes() AS n').get().n
  const before = count()
  assert.equal((await get('/api/bots/ready', cookie)).body.ready, false)
  const worker = { ready: true, bot: { health: 20, username: 'PrivateBot', entity: { position: { x: 1, y: 2, z: 3 } } }, password: 'secret' }
  pool.workers.add(worker)
  assert.equal((await get('/api/bots/ready', cookie)).body.ready, true)
  worker.active = { type: 'withdraw', username: 'OtherPlayer' }
  let result = (await get('/api/bots/ready', cookie)).body
  assert.equal(result.ready, true); assert.equal(result.availableBots, 0)
  assert.doesNotMatch(JSON.stringify(result), /PrivateBot|OtherPlayer|secret|position/)
  worker.recoveringFromDeath = true
  assert.equal((await get('/api/bots/ready', cookie)).body.ready, false)
  worker.recoveringFromDeath = false; worker.draining = true
  assert.equal((await get('/api/bots/ready', cookie)).body.ready, false)
  worker.draining = false; pool.reloadStopping = true
  assert.equal((await get('/api/bots/ready', cookie)).body.ready, false)
  pool.reloadStopping = false; worker.connectionInvalidated = true
  result = (await get('/api/bots/ready', cookie)).body
  assert.equal(result.online, false); assert.equal(result.ready, false)
  assert.equal(pool.queue.length, 0); assert.equal(count(), before)
})
