const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const Web = require('../src/webServer')
const Store = require('../src/db')
const Subscriptions = require('../src/subscriptions')
const { DEFAULT_CONFIG } = require('../src/config')

async function fixture (t) {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.subscriptions = true
  config.features.referrals = true
  const store = new Store(':memory:', config)
  const sub = new Subscriptions(store, config, { disableNetworkTime: true })
  const web = new Web(store, config, () => null, null, sub)
  const server = http.createServer((req, res) => web.handle(req, res))
  const now = Date.now()
  sub.networkTime.trusted = true
  sub.networkTime.now = () => now
  for (const name of ['Alice', 'Bob', 'Carol']) {
    store.upsertPlayer(name.toLowerCase(), name)
    store.setWebLoginToken(name.toLowerCase(), name, 'test-login-' + name)
  }
  store.addAdmin('Alice', 'alice')
  store.createPersonalWarehouse('alice', 'Alice')
  store.createPersonalWarehouse('carol', 'Carol')
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    sub.close()
    store.close()
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const login = async name => {
    const response = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'test-login-' + name })
    })
    return response.headers.get('set-cookie').split(';')[0]
  }
  const admin = await login('Alice')
  const bob = await login('Bob')
  const request = (query, cookie = admin) => fetch(base + '/api/admin/accounts?' + query, { headers: { cookie } })
  const read = async query => {
    const res = await request(query)
    const data = await res.json()
    assert.equal(res.status, 200, data.error)
    return data
  }
  return { store, sub, now, read, request, bob }
}

test('player roster separates warehouse use, entitlement, payment and plan state', async t => {
  const { store, sub, now, read, request, bob } = await fixture(t)
  assert.equal((await request('view=players', '')).status, 401)
  assert.equal((await request('view=orders', bob)).status, 403)
  assert.equal((await request('view=payments&uuid=alice', bob)).status, 403)
  assert.equal((await request('view=payments&uuid=missing')).status, 404)
  sub.adjustBalance('alice', 'Alice', 1000, { type: 'server_payment' })
  sub.adjustBalance('bob', 'Bob', 450, { type: 'server_payment' })
  sub.updatePlan('personal_pro', { ...sub.getPlan('personal_pro'), priceCents: 299 })
  sub.purchase({ uuid: 'alice', username: 'Alice' }, 'alice', 'personal_pro')
  store.setQuotaSlots('alice', 120)
  store.db.prepare('INSERT INTO referrals VALUES (?, ?, ?, ?, ?)').run('bob', 'alice', now, now, now)
  const items = [{ itemKey: 'stone', itemId: 'minecraft:stone', displayName: 'Stone', metaJson: '', nbtJson: '', amount: 65 }]
  store.addBalanceItems('alice', items)
  store.addTransaction('deposit', 'partial', 'alice', 'Alice', items)
  store.addTransaction('withdraw', 'failed', 'carol', 'Carol', items)
  store.addTransaction('admin_adjust_add', 'ok', 'carol', 'Carol', items)
  const list = await read('view=players')
  assert.deepEqual(list.summary, { paid: 1, recent: 1, recharged: 2 })
  assert.equal(list.total, 3)
  const storage = await read('view=storage&uuid=alice')
  assert.equal(storage.summary.deposits, 1)
  assert.deepEqual(storage.rows[0].items, [{ name: 'Stone', amount: 65 }])
  assert.equal((await read('view=storage&uuid=carol')).total, 0)
  assert.equal((await request('view=storage')).status, 400)
  const alice = (await read('view=players&plan=paid&usage=recent')).rows[0]
  assert.equal(alice.uuid, 'alice')
  assert.deepEqual([alice.warehouse.quotaSlots, alice.warehouse.bonus, alice.warehouse.used], [147, 27, 2])
  assert.equal((await read('view=players&usage=stored')).total, 1)
  assert.equal((await read('view=players&usage=idle&plan=free')).rows[0].uuid, 'carol')
  assert.equal((await read('view=players&plan=none&q=BOB')).rows[0].balanceCents, 450)
  assert.equal((await read('view=players&plan=soon')).total, 0)
  const orders = await read('view=orders&q=Alice')
  assert.equal(orders.summary.amountCents, 299)
  assert.equal(orders.rows[0].warehouse.used, 2)
  assert.equal(orders.rows[0].slots, 270)
  assert.equal((await read('view=orders&uuid=bob')).total, 0)
  const details = await read('view=payments&uuid=alice')
  assert.equal(details.profile.totalCents, 1000)
  assert.equal(details.profile.balanceCents, 701)
  assert.equal(details.profile.orderCount, 1)
  sub.networkTime.now = () => now + 25 * 86400000
  assert.equal((await read('view=players&plan=soon')).total, 1)
  sub.networkTime.now = () => now + 31 * 86400000
  assert.equal((await read('view=players&plan=expired')).rows[0].warehouse.status, 'free')
  sub.networkTime.now = () => now
  sub.cancelSubscription('alice', { username: 'Alice', uuid: 'alice' })
  assert.equal((await read('view=players&plan=cancelled')).total, 1)
  assert.equal((await read('view=orders')).rows[0].warehouse.status, 'free')
})

test('account history uses Beijing dates, stable paging beyond 200 and exact payer filters', async t => {
  const { read, request, sub } = await fixture(t)
  const start = Date.parse('2026-10-12T00:00:00+08:00')
  for (let i = 0; i < 205; i++) sub.adjustBalance('bob', 'Bob', 1, { type: 'server_payment', now: start })
  sub.adjustBalance('alice', 'Alice', 200, { type: 'server_payment', now: start + 86399999 })
  sub.adjustBalance('bob', 'Bob', 500, { type: 'server_payment', now: start + 86400000 })
  sub.adjustBalance('bob', 'Bob', 300, { type: 'server_payment', now: start - 1 })
  sub.adjustBalance('bob', 'Bob', 10, { type: 'admin_balance_add', now: start })
  const day = 'view=payments&from=2026-10-12&to=2026-10-12'
  const all = await read(day)
  assert.deepEqual(all.summary, { people: 2, amountCents: 405 })
  assert.equal(all.rows[0].uuid, 'alice')
  const last = await read(day + '&uuid=bob&pageSize=50&page=999')
  assert.deepEqual([last.page, last.totalPages, last.total, last.rows.length], [5, 5, 205, 5])
  assert.deepEqual(last.rows.map(row => row.id), [5, 4, 3, 2, 1])
  assert.equal(last.profile.totalCents, 1005)
  assert.equal((await read('view=ledger&uuid=bob')).total, 208)
  assert.equal((await read(day + '&q=%25')).total, 0)
  assert.equal((await request('view=orders&from=2026-02-30')).status, 400)
  assert.equal((await request('view=payments&from=2026-01-02&to=2026-01-01')).status, 400)
})
