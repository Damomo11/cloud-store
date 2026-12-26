const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { DEFAULT_CONFIG, loadConfig } = require('../src/config')
const StoreDb = require('../src/db')
const Subscriptions = require('../src/subscriptions')
const Web = require('../src/webServer')

function tempConfig (t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'warehouse-config-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return path.join(root, 'config.json')
}

test('first run generates a short server-only template, never writes accounts or expands defaults', t => {
  const file = tempConfig(t)
  const config = loadConfig(file, { create: true })
  const original = fs.readFileSync(file, 'utf8')
  assert.doesNotMatch(original, /"bots"|"username"|"auth"|"profilesFolder"|"password"|"botName"|"timing"|\/tsl/i)
  assert.deepEqual(config, DEFAULT_CONFIG)
  assert.equal(config.commands.tpa, '/tpa {player}')
  assert.equal(config.timing.servux.enabled, false)
  assert.equal(config.travel.cushion.enabled, false)
  assert.equal(config.warehouse.quickShulkerExtractionEnabled, false)
  assert.equal(config.debugChat, false)
  config.warehouse.chestBlockNames.push('chest')
  assert.deepEqual(loadConfig(file, { create: true }).warehouse.chestBlockNames, ['barrel'])
  assert.equal(fs.readFileSync(file, 'utf8'), original)
})

test('legacy account fields are not a runtime login source, even in a populated pool', t => {
  const file = tempConfig(t)
  const original = JSON.stringify({
    bots: [{ username: 'old' }],
    server: { host: 'example.org', username: 'legacy', password: 'secret', auth: 'offline', botName: 'OldBot', profilesFolder: 'tokens' }
  })
  fs.writeFileSync(file, original)
  const warning = t.mock.method(console, 'warn', () => {})
  const config = loadConfig(file)
  assert.deepEqual(config.server, { ...DEFAULT_CONFIG.server, host: 'example.org' })
  assert.equal(config.bots, undefined)
  assert.equal(fs.readFileSync(file, 'utf8'), original)
  assert.match(warning.mock.calls[0].arguments[0], /npm run bots/)
  assert.doesNotMatch(warning.mock.calls[0].arguments[0], /secret|OldBot/)
})

test('on-site mode needs no teleport commands and invalid command templates fail early', t => {
  const file = tempConfig(t)
  const load = options => {
    fs.writeFileSync(file, JSON.stringify(options))
    return loadConfig(file)
  }
  assert.equal(load({ commands: { home: '', tpa: '', tpacancel: '', tpaccept: '' } }).commands.home, '')
  for (const [options, field] of [
    [{ commands: { home: '' } }, /commands.home/],
    [{ commands: { msg: '/msg {player}' } }, /message/],
    [{ commands: { tpaccept: '/tpaccept' } }, /tpaccept/],
    [{ features: { subscriptions: 'false' } }, /features.subscriptions/],
    [{ server: { port: 99999 } }, /server.port/],
    [{ web: { host: '' } }, /web.host/],
    [{ admins: 'Alice' }, /admins/],
    [{ warehouse: { chestBlockNames: [] } }, /chestBlockNames/]
  ]) assert.throws(() => load(options), field)
})

test('default personal and shared quotas, registration and manual overrides work without billing or clock sync', t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.storage.defaultQuotaSlots = 42
  config.storage.defaultCustomWarehouseQuotaSlots = 96
  const db = new StoreDb(':memory:', config)
  const subscriptions = new Subscriptions(db, config)
  t.after(() => { subscriptions.close(); db.close() })
  assert.equal(db.db.prepare('SELECT COUNT(*) AS n FROM subscription_plans').get().n, 0)
  const player = { uuid: 'alice', username: 'Alice' }
  db.upsertPlayer(player.uuid, player.username)
  const web = new Web(db, config, () => null, null, subscriptions)
  const me = web.apiMe({ user: player })
  assert.equal(me.subscriptions, null)
  assert.equal(me.wallet, null)
  assert.equal(db.hasPersonalWarehouse(player.uuid), true)
  assert.equal(web.quotaEntitlement('alice').quotaSlots, 42)
  db.createCustomWarehouse('Team', player.uuid, player.username)
  assert.equal(web.quotaEntitlement('vault:team').quotaSlots, 96)
  db.setQuotaSlots('alice', 0)
  assert.equal(web.quotaEntitlement('alice').quotaSlots, 0)
  assert.equal(subscriptions.restorePlanQuota('alice').quotaSlots, 42)
  config.storage.autoRegister = false
  assert.equal(subscriptions.maybeAutoRegister({ uuid: 'bob', username: 'Bob' }, 'deposit').reason, 'disabled')
})

test('disabled integrations stay closed on the server and private account fields stay off the panel', async t => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.web.title = '海岛仓库'
  config.commands.msg = '/tell {player} {message}'
  config.commands.home = config.commands.tpa = ''
  const db = new StoreDb(':memory:', config)
  t.after(() => db.close())
  db.addAdmin('Alice', 'alice')
  const bots = [{ username: 'old@example.org', profilesFolder: 'tokens', botName: 'Storage', auth: 'microsoft', deviceCode: { userCode: 'private' } }]
  const web = new Web(db, config, () => null, () => ({ list: () => bots }))
  const me = web.apiMe({})
  assert.equal(me.localDelivery, true)
  for (const phase of ['deposit_teleport_to_player', 'withdraw_teleport_to_player', 'withdraw_tpa_timeout_return_home', 'withdraw_dropping']) {
    assert.doesNotMatch(web.activePhaseMessage({ phase, username: 'Alice' }), /tpa|传送|接受/i)
    assert.doesNotMatch(web.transactionMessageLabel('phase=' + phase), /tpa|传送|接受/i)
  }
  assert.equal(me.siteTitle, '海岛仓库')
  assert.equal(me.whisperTemplate, '/tell Storage {message}')
  const session = { sid: 'abc' }
  const login = web.apiLoginChallengeCreate(session)
  assert.equal(login.command, '/tell Storage 登录 ' + login.code)
  assert.equal(web.apiLoginChallengeStatus(session).command, login.command)
  assert.ok(Object.values(me.features).every(value => value === false))
  assert.doesNotMatch(JSON.stringify(me), /private|example.org|tokens/)
  const admin = web.apiAdminBots({ user: { uuid: 'alice', username: 'Alice' } })
  assert.equal(admin.rows[0].auth, 'microsoft')
  assert.doesNotMatch(JSON.stringify(admin), /example.org|tokens/)
  assert.throws(() => web.apiAdminBots({ user: { uuid: 'bob', username: 'Bob' } }), { status: 403 })
  for (const url of ['/api/referrals', '/api/admin/referrals', '/api/mods', '/bot-platform', '/api/subscriptions', '/api/admin/subscription/config']) {
    let status
    await web.handle({ method: 'GET', url }, { writeHead (code) { status = code }, end () {} })
    assert.equal(status, 404, url)
  }
})
