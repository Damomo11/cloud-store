const test = require('node:test')
const assert = require('node:assert/strict')
const http = require('node:http')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const StoreDb = require('../src/db')
const Web = require('../src/webServer')
const Service = require('../src/service')
const Warehouse = require('../src/warehouse')
const SubscriptionManager = require('../src/subscriptions')
const { BotTaskPool } = require('../src/taskPool')
const { DEFAULT_CONFIG } = require('../src/config')

const inviter = { uuid: 'alice', username: 'Alice' }
const invitee = { uuid: 'bob', username: 'Bob' }
const other = { uuid: 'chris', username: 'Chris' }
const box = { itemKey: 'minecraft:shulker_box|box', itemId: 'minecraft:shulker_box', amount: 1 }
const content = { itemKey: 'minecraft:stone|stone', itemId: 'minecraft:stone', amount: 1, withdrawMode: 'shulker_extract', sourceShulkerItemKey: box.itemKey }

test('invite page and binding use the logged-in player and allow accounts without a warehouse', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  const db = new StoreDb(':memory:', config)
  for (const player of [inviter, invitee, other]) {
    db.upsertPlayer(player.uuid, player.username)
    db.setWebLoginToken(player.uuid, player.username, 'test-referral-token-' + player.uuid)
  }
  db.createPersonalWarehouse(inviter.uuid, inviter.username)
  const web = new Web(db, config, () => null)
  const server = http.createServer((req, res) => web.handle(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    db.close()
  })

  const request = (route, cookie, body) => fetch('http://127.0.0.1:' + server.address().port + route, {
    method: body ? 'POST' : 'GET',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie } : {}) },
    body: body && JSON.stringify(body)
  })
  const login = async player => {
    const response = await request('/api/login', null, { token: 'test-referral-token-' + player.uuid })
    assert.equal(response.status, 200)
    return response.headers.get('set-cookie').split(';')[0]
  }
  const data = async cookie => (await request('/api/referrals', cookie)).json()
  const bind = (cookie, code) => request('/api/referrals/bind', cookie, { code, playerUuid: 'chris' })

  assert.match(await (await request('/')).text(), /data-view="referrals"[^]*id="referralBindForm"[^]*id="referralRecords"/)
  assert.equal((await request('/api/referrals')).status, 401)
  assert.equal((await bind(null, 'ABCDEF')).status, 401)
  const alice = await login(inviter)
  const bob = await login(invitee)
  const chris = await login(other)
  const initial = await data(alice)
  const own = await data(bob)
  assert.match(initial.code, /^[A-Z0-9]{6}$/)
  assert.equal((await data(alice)).code, initial.code)
  assert.notEqual(own.code, initial.code)
  assert.equal(db.hasPersonalWarehouse(invitee.uuid), false)
  assert.match((await (await bind(bob, own.code)).json()).error, /自己的邀请码/)
  assert.match((await (await bind(bob, 'AAA')).json()).error, /6 位邀请码/)
  assert.match((await (await bind(bob, '000000')).json()).error, /邀请码不存在/)

  const bound = await (await bind(bob, initial.code.toLowerCase())).json()
  assert.equal(bound.incoming.username, inviter.username)
  assert.equal(bound.incoming.status, 'pending')
  const retried = await (await bind(bob, initial.code)).json()
  assert.deepEqual(retried.incoming, bound.incoming)
  assert.equal((await data(alice)).outgoing[0].username, invitee.username)
  assert.equal((await data(chris)).incoming, null)
  assert.match((await (await bind(bob, (await data(chris)).code)).json()).error, /只能绑定一次/)

  const existingPlayer = await (await bind(alice, (await data(chris)).code)).json()
  assert.equal(existingPlayer.incoming.username, other.username)

  const setBoundTime = db.db.prepare('UPDATE referrals SET bound_at_ms = ? WHERE invitee_uuid = ?')
  for (let index = 1; index <= 22; index++) {
    const uuid = 'invitee-' + index
    db.upsertPlayer(uuid, 'Player' + index)
    db.referrals.bind(uuid, initial.code)
    setBoundTime.run(100 + index, uuid)
  }
  setBoundTime.run(1, invitee.uuid)
  const fetchPage = async page => (await request('/api/referrals?page=' + page, alice)).json()
  const [first, second, last, invalid] = await Promise.all([fetchPage(1), fetchPage(2), fetchPage(100), fetchPage('bad')])
  assert.deepEqual([first.page, second.page, last.page, invalid.page], [1, 2, 3, 1])
  assert.deepEqual([first.total, first.totalPages, first.pageSize], [23, 3, 10])
  assert.deepEqual([first.outgoing.length, second.outgoing.length, last.outgoing.length], [10, 10, 3])
  assert.deepEqual(first.outgoing, invalid.outgoing)
  assert.deepEqual([...first.outgoing, ...second.outgoing, ...last.outgoing].map(row => row.username), [
    ...Array.from({ length: 22 }, (_, index) => 'Player' + (22 - index)), invitee.username
  ])
})

test('admin ranking includes all players, keeps global ranks and separates bindings, completions and live rewards', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  const db = new StoreDb(':memory:', config)
  const web = new Web(db, config, () => null)
  const server = http.createServer((req, res) => web.handle(req, res))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
    db.close()
  })
  for (const p of [inviter, invitee, other]) {
    db.upsertPlayer(p.uuid, p.username)
    db.setWebLoginToken(p.uuid, p.username, 'admin-test-' + p.uuid)
  }
  db.addAdmin(inviter.username, inviter.uuid)
  const base = 'http://127.0.0.1:' + server.address().port
  const login = async p => {
    const response = await fetch(base + '/api/login', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: 'admin-test-' + p.uuid })
    })
    return response.headers.get('set-cookie').split(';')[0]
  }
  const alice = await login(inviter)
  const bob = await login(invitee)
  const get = (query = '', cookie = alice) => fetch(base + '/api/admin/referrals?' + query, { headers: { cookie } })
  assert.equal((await get('', '')).status, 401)
  assert.equal((await get('', bob)).status, 403)
  assert.equal((await get('uuid=alice', bob)).status, 403)
  assert.equal((await get('uuid=missing')).status, 404)
  const read = async query => (await get(query)).json()
  assert.equal((await read()).total, 3)
  const now = Date.now()
  const old = now - 31 * 86400000
  const insert = db.db.prepare('INSERT INTO referrals VALUES (?, ?, ?, ?, ?)')
  insert.run('alice', 'bob', old, old, old)
  insert.run('chris', 'bob', old, old, now - 100)
  for (let index = 0; index < 12; index++) {
    db.upsertPlayer('id-' + index, 'Player_' + index)
    insert.run('id-' + index, 'alice', old, now - 200, index ? null : now - 100)
  }
  const board = await read()
  assert.deepEqual(board.summary, { inviters: 2, bound: 14, completed: 3, active: 3 })
  assert.deepEqual([board.total, board.totalPages, board.rows.length], [15, 2, 10])
  assert.deepEqual(board.rows.slice(0, 2).map(r => [r.username, r.bound, r.completed, r.bonusSlots]),
    [['Alice', 12, 1, 27], ['Bob', 2, 2, 54]])
  assert.equal((await read('sort=completed')).rows[0].username, 'Bob')
  const search = await read('q=BOB')
  assert.deepEqual([search.total, search.rows[0].rank], [1, 2])
  assert.equal((await read('q=Player_')).total, 12)
  assert.equal((await read('q=%25')).total, 0)
  const detail = await read('uuid=alice')
  assert.equal(detail.incoming.username, 'Bob')
  assert.equal(detail.incoming.status, 'active')
  assert.equal(detail.outgoing[0].status, 'active')
  assert.equal(detail.outgoing[1].status, 'pending')
  const last = await read('uuid=alice&page=99')
  assert.deepEqual([last.page, last.totalPages, last.outgoing.length], [2, 2, 2])
  assert.equal(new Set([...detail.outgoing, ...last.outgoing].map(r => r.uuid)).size, 12)
  assert.equal((await read('uuid=chris')).total, 0)
  assert.equal(db.db.prepare('SELECT count(*) AS n FROM referral_codes').get().n, 0)
})

test('admin navigation maps each tab to a unique panel and ignores stale referral responses', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const web = new Web(db, config, () => null)
  web.sendHtml = (_res, html) => html
  const html = await web.handle({ method: 'GET', url: '/admin', headers: {} }, {})
  const entries = [...html.matchAll(/aria-controls="([^"]+)" data-admin-tab="([^"]+)"/g)]
  assert.equal(entries.length, 13)
  assert.equal(new Set(entries.map(match => match[1])).size, 13)
  for (const [, panel, tab] of entries) {
    assert.equal(html.split('id="' + panel + '"').length, 2)
    assert.ok(html.includes("state.adminTab === '" + tab + "'"))
  }
  const elements = new Map()
  const element = id => {
    if (!elements.has(id)) elements.set(id, { addEventListener () {}, classList: { toggle () {} } })
    return elements.get(id)
  }
  const requests = []
  const context = vm.createContext({
    $: element,
    api: (path, params) => new Promise(resolve => requests.push({ path, params, resolve })),
    num: String,
    esc: String,
    referralError () {},
    renderTable () {}
  })
  vm.runInContext(html.slice(html.indexOf('const adminRef ='), html.indexOf('async function loadAdminCurrent')), context)
  const earlier = context.loadAdminReferrals()
  const latest = vm.runInContext("adminRef.uuid = 'alice'; loadAdminReferrals()", context)
  assert.equal(requests[1].path, '/api/admin/referrals')
  assert.equal(requests[1].params.uuid, 'alice')
  requests[1].resolve({ player: inviter, outgoing: [], page: 1, totalPages: 1, total: 0, bonusSlots: 0 })
  await latest
  requests[0].resolve({ summary: {}, rows: [], page: 2, totalPages: 3, total: 29 })
  await earlier
  assert.match(element('adminReferralProfile').innerHTML, /Alice/)
  assert.equal(element('adminReferralPage').textContent, '共 0 人 · 1 / 1 页')
  assert.equal(element('adminReferralNext').disabled, true)
})

test('the page reports incomplete API responses and reloads a binding whose response was lost', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  const web = new Web(db, config, () => null)
  web.sendHtml = (_res, html) => html
  const html = await web.handle({ method: 'GET', url: '/', headers: {} }, {})
  const errors = []
  const rendered = []
  const button = {}
  const input = { value: 'ABC234' }
  let loginReloads = 0
  const page = vm.createContext({
    loadMe: async () => { loginReloads++ },
    referralState: { busy: false, page: 2 },
    referralError: (id, error) => { if (error) errors.push([id, error.message]) },
    $: id => id === 'referralInput' ? input : button,
    setReferralsBusy: () => {},
    toast: () => {},
    renderReferrals: data => rendered.push(data)
  })
  vm.runInContext(html.slice(html.indexOf('async function readApiResponse'), html.indexOf('function fileToDataUrl')), page)
  vm.runInContext(html.slice(html.indexOf('async function submitReferral'), html.indexOf('async function purchaseSubscription')), page)
  await assert.rejects(page.readApiResponse(new Response(null, { status: 401 }), '/api/referrals'), /重新登录/)
  assert.equal(loginReloads, 1)
  await assert.rejects(page.readApiResponse(new Response('<html>', { status: 502 }), '/api/referrals'), /HTTP 502/)
  await assert.rejects(page.readApiResponse(new Response('{"ok":false,"error":"邀请码不存在"}', { status: 400 }), '/api/referrals/bind'), /邀请码不存在/)
  page.post = () => page.readApiResponse(new Response(null, { status: 204 }), '/api/referrals/bind')
  page.api = async (route, params) => {
    assert.equal(route, '/api/referrals')
    assert.equal(params.page, 2)
    return { incoming: { username: inviter.username } }
  }
  await page.submitReferral()
  assert.equal(rendered[0].incoming.username, inviter.username)
  assert.equal(input.value, '')
  assert.deepEqual(errors, [])
  input.value = 'ABC234'
  page.api = async () => ({ incoming: null })
  await page.submitReferral()
  assert.match(errors[0][1], /服务器未返回完整数据/)
  assert.equal(input.value, 'ABC234')
})

test('confirmed deposits and self deliveries grant permanent bonuses on top of the plan', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  const db = new StoreDb(':memory:', config)
  config.features.subscriptions = true
  const subscriptions = new SubscriptionManager(db, config, { disableNetworkTime: true })
  t.after(() => { subscriptions.close(); db.close() })
  for (const player of [inviter, invitee, other]) {
    db.upsertPlayer(player.uuid, player.username)
    db.createPersonalWarehouse(player.uuid, player.username)
  }
  const code = db.referrals.dataFor(inviter).code
  const storageOwner = { ...invitee, scope: 'personal' }
  const groups = [{ ownerUuid: invitee.uuid, username: invitee.username, items: [content] }]
  db.applyWithdrawDeduction('before-bind', groups, '', invitee.uuid)
  db.referrals.bind(invitee.uuid, code)
  assert.equal(db.applyWithdrawDeduction('before-bind', groups, '', invitee.uuid).applied, false)

  let held = []
  const bot = { username: 'BotA', players: {}, inventory: { items: () => held } }
  const catalog = { aggregatePrismarineItems: items => items, fromPrismarineItem: item => item, getStackSize: () => 1 }
  let confirmedDeposit = []
  const warehouse = Object.assign(Object.create(Warehouse.prototype), {
    db, bot, catalog, config, trace: () => {}, debug: () => {},
    depositAllPossible: async ({ depositLimits }) => {
      assert.equal(depositLimits.get(box.itemKey), 1)
      held = []
      return { deposited: confirmedDeposit }
    },
    goHome: async () => {}
  })
  const service = new Service(bot, db, catalog, warehouse, config, new BotTaskPool(config), subscriptions)
  service.teleportToPlayer = async () => true
  service.withdrawBatchWithQuantityGuard = async () => ({ withdrawn: [content] })
  let delivered = []
  service.dropWithdrawItemsToPlayer = async () => delivered
  let taskId = 0
  const withdraw = (deliveryTarget = invitee.username) => {
    service.active = { type: 'withdraw', taskId: ++taskId }
    return service.runWithdrawBatches({
      username: invitee.username, playerUuid: invitee.uuid, storageOwner,
      deliveryTarget, deliveryToOther: deliveryTarget !== invitee.username, deliveryMode: 'drop',
      batches: [[content]], parallelDelivery: true, msgActor: () => {}, msgTarget: () => {}
    })
  }
  const deposit = () => service.storePlayerDeposit(storageOwner, invitee.uuid)
  const progress = () => db.referrals.dataFor(inviter).outgoing[0]
  const quota = now => subscriptions.getOwnerEntitlement(inviter.uuid, now).quotaSlots

  await deposit()
  held = [{ ...box, count: 1 }]
  await deposit()
  assert.equal(progress().depositedAtMs, null, 'inventory decrease alone is not a confirmed storage transfer')
  confirmedDeposit = [box]
  held = [{ ...box, count: 1 }]
  await deposit()
  assert.ok(progress().depositedAtMs)
  assert.equal(progress().withdrawnAtMs, null)
  assert.equal(quota(), 27)

  await withdraw()
  delivered = [content]
  await withdraw(other.username)
  assert.equal(progress().withdrawnAtMs, null)
  await withdraw()
  assert.equal(progress().status, 'active')
  assert.equal(quota(), 54)
  const { completedAtMs, expiresAtMs } = progress()
  assert.equal(expiresAtMs, null)
  await withdraw()
  assert.equal(progress().expiresAtMs, expiresAtMs)

  subscriptions.networkTime.trusted = true
  subscriptions.networkTime.now = () => completedAtMs + 1000
  subscriptions.adjustBalance(inviter.uuid, inviter.username, 500)
  subscriptions.updatePlan('personal_pro', { ...subscriptions.getPlan('personal_pro'), priceCents: 299 })
  subscriptions.purchase(inviter, inviter.uuid, 'personal_pro')
  assert.equal(quota(), 297)
  assert.equal(service.getStorageQuota(inviter.uuid).quotaSlots, 297)
  assert.equal(subscriptions.getOwnerEntitlement(inviter.uuid).referralBonusSlots, 27)

  db.referrals.bind(other.uuid, code)
  const second = Math.max(Date.now(), completedAtMs + 2000)
  db.referrals.recordActivity(other.uuid, 'withdraw', [content], second)
  db.referrals.recordActivity(other.uuid, 'deposit', [box], second)
  assert.equal(quota(second), 324)
  const nextYear = second + 365 * 86400000
  assert.equal(quota(nextYear), 81, 'the plan expired but both referrals remain')
  assert.equal(db.referrals.dataFor(inviter, nextYear).outgoing.every(row => row.status === 'active'), true)
})

test('invite codes, binding and progress survive a database restart and identity merge', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-referrals-'))
  const databasePath = path.join(directory, 'store.sqlite')
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.referrals = true
  let db = new StoreDb(databasePath, config)
  t.after(() => {
    db.close()
    fs.rmSync(directory, { recursive: true, force: true })
  })
  for (const player of [inviter, invitee, other]) db.upsertPlayer(player.uuid, player.username)
  const code = db.referrals.dataFor(inviter).code
  db.referrals.bind(invitee.uuid, code)
  db.referrals.recordActivity(invitee.uuid, 'deposit', [box])
  db.close()
  db = new StoreDb(databasePath, config)

  assert.equal(db.referrals.dataFor(inviter).code, code)
  assert.ok(db.referrals.dataFor(invitee).incoming.depositedAtMs)
  db.mergePlayerIdentities(other.uuid, inviter.uuid, 'Admin')
  assert.throws(() => db.referrals.bind(other.uuid, code), /自己的邀请码/)
  assert.equal(db.referrals.dataFor(invitee).incoming.username, other.username)
  db.referrals.recordActivity(invitee.uuid, 'withdraw', [content])
  assert.equal(db.referrals.dataFor(other).bonusSlots, 27)
})
