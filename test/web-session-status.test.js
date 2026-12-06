const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const StoreDb = require('../src/db')
const Web = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

test('匿名访问、口令与验证码登录、退出和两人并发任务走真实 HTTP 路由', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  const active = ['Bob', 'Alice'].map(username => ({ username, type: 'withdraw', phase: 'walking' }))
  const web = new Web(db, config, () => ({ taskPool: { snapshot: () => ({ active, queued: [] }) },
    previewWithdrawShortage: (user, owner, items) => ({ owner, items }) }))
  const listener = http.createServer((req, res) => web.handle(req, res))
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => listener.close(resolve)); db.close() })
  const request = async (path, cookie, body) => {
    const res = await fetch('http://127.0.0.1:' + listener.address().port + path, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
      body: body && JSON.stringify(body)
    })
    return { status: res.status, cookie: res.headers.get('set-cookie')?.split(';')[0], body: await res.json() }
  }
  db.upsertPlayer('alice', 'Alice'); db.upsertPlayer('bob', 'Bob')
  db.createPersonalWarehouse('alice', 'Alice')
  db.setWebLoginToken('alice', 'Alice', 'local-test-password')
  assert.equal((await request('/api/tasks/status')).status, 401)
  assert.equal((await request('/api/me')).cookie, undefined)
  assert.equal(web.sessions.size, 0)
  const cancel = await request('/api/login/challenge', null, {})
  await request('/api/login/challenge/cancel', cancel.cookie, {})
  assert.equal(web.loginChallenges.size, 0)
  assert.equal(web.sessions.size, 0)
  const old = await request('/api/login/challenge', null, {})
  const alice = await request('/api/login', old.cookie, { token: 'local-test-password' })
  assert.equal(alice.status, 200); assert.notEqual(alice.cookie, old.cookie)
  assert.equal((await request('/api/tasks/status', old.cookie)).status, 401)
  const challenge = await request('/api/login/challenge', null, {})
  assert.equal(web.approveLoginChallenge('Bob', challenge.body.code).ok, true)
  const bob = await request('/api/login/challenge', challenge.cookie)
  assert.equal(bob.body.status, 'approved'); assert.notEqual(bob.cookie, challenge.cookie)
  assert.equal((await request('/api/tasks/status', challenge.cookie)).status, 401)
  const item = { item: 'minecraft:stone', amount: 2 }
  assert.deepEqual((await request('/api/inventory/query', alice.cookie, { items: [item] })).body.items, [item])
  assert.deepEqual((await request('/api/inventory/details', alice.cookie, { itemKeys: ['unknown'] })).body.items, [])
  assert.equal((await request('/api/inventory/query', bob.cookie, { ownerUuid: 'alice', items: [item] })).status, 403)
  const countChanges = () => db.db.prepare('SELECT total_changes() AS n').get().n
  const start = countChanges()
  for (const [session, name] of [[alice, 'Alice'], [bob, 'Bob'], [alice, 'Alice']]) {
    assert.equal((await request('/api/tasks/status', session.cookie)).body.ownActive.username, name)
  }
  assert.equal(countChanges(), start)
  await request('/api/logout', alice.cookie, {})
  assert.equal((await request('/api/tasks/status', alice.cookie)).status, 401)
  const expired = await request('/api/login/challenge', null, {})
  web.loginChallenges.get(expired.body.id).expiresAt = Date.now() - 1
  assert.equal(web.approveLoginChallenge('Alice', expired.body.code).ok, false)
  assert.equal((await request('/api/login/challenge', expired.cookie)).body.status, 'expired')
})

test('任务轮询在隐藏时暂停，同一请求合并，任务结束只刷新一次库存', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const web = new Web(db, config, () => null)
  web.sendHtml = (_res, html) => html
  const html = await web.handle({ method: 'GET', url: '/', headers: {} }, {})
  const start = html.indexOf('function updateActiveStatus(')
  const end = html.indexOf("document.addEventListener('visibilitychange'", start)
  assert.ok(start > 0 && end > start)
  let resolveStatus
  const requests = []
  const refreshes = []
  const page = {
    document: { hidden: true },
    state: { user: { username: 'Alice' }, owner: 'alice', activePoll: 1 },
    $: () => ({ classList: { add () {}, remove () {} } }),
    clearInterval () {},
    api: path => { requests.push(path); return new Promise(resolve => { resolveStatus = resolve }) },
    loadInventory: options => { refreshes.push(options.force) }
  }
  require('node:vm').runInNewContext(html.slice(start, end), page)
  await page.refreshOwnTask()
  assert.equal(requests.length, 0)
  page.document.hidden = false
  const active = page.refreshOwnTask()
  await page.refreshOwnTask()
  assert.deepEqual(requests, ['/api/tasks/status'])
  resolveStatus({ ownActive: null })
  await active
  const idle = page.refreshOwnTask()
  resolveStatus({ ownActive: null })
  await idle
  assert.deepEqual(refreshes, [true])
  assert.equal(page.state.activePoll, null)
})
