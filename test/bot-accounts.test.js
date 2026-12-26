const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const Database = require('better-sqlite3')
const StoreDb = require('../src/db')
const { BotAccountStore, createManagedAccount, botLoginOptions, importLegacyAccounts } = require('../src/botAccounts')

function temporaryDirectory (t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-accounts-'))
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }))
  return cwd
}

test('offline and Microsoft accounts can coexist without storing passwords or requiring an email', t => {
  const cwd = temporaryDirectory(t)
  const db = new StoreDb(path.join(cwd, 'store.sqlite'), {})
  try {
    const offline = createManagedAccount(db, { auth: 'offline', botName: 'Bot-1', username: 'Store1', password: 'ignored' })
    assert.deepEqual(botLoginOptions(offline, assert.fail), { auth: 'offline', username: 'Store1' })
    assert.equal(offline.profilesFolder, '')
    const first = createManagedAccount(db, { botName: 'Bot-2', username: 'ignored@example.org', profilesFolder: 'ignored' })
    const second = createManagedAccount(db, { auth: 'microsoft', botName: 'Bot-3' })
    assert.equal(first.auth, 'microsoft')
    assert.equal(first.profilesFolder, path.join('auth-cache', 'bots', first.id))
    assert.notEqual(first.profilesFolder, second.profilesFolder)
    assert.notEqual(first.username, second.username)
    const folder = path.join(cwd, first.profilesFolder)
    assert.deepEqual(botLoginOptions({ ...first, profilesFolder: folder }, assert.fail), {
      auth: 'microsoft', username: first.username, profilesFolder: folder, onMsaCode: assert.fail
    })
    assert.ok(fs.statSync(folder).isDirectory())
    assert.doesNotMatch(JSON.stringify(db.listBotAccounts()), /ignored|password/)
    assert.throws(() => createManagedAccount(db, { auth: 'wrong', botName: 'BadMode' }), /登录方式/)
    assert.throws(() => createManagedAccount(db, { auth: 'offline', botName: 'No-Hyphen' }), /离线游戏名/)
    assert.throws(() => createManagedAccount(db, { auth: 'offline', botName: 'Bot4', username: 'sTORE1' }), /账号已添加/)
    assert.throws(() => createManagedAccount(db, { botName: 'bot-2' }), /标识已存在/)
  } finally { db.close() }
})

test('pre-migration records keep their Microsoft cache key, enabled state and folder', () => {
  const db = new Database(':memory:')
  try {
    db.exec(`CREATE TABLE bot_accounts (
      id TEXT PRIMARY KEY, username TEXT UNIQUE, bot_name TEXT UNIQUE, profiles_folder TEXT,
      enabled INTEGER, created_at TEXT, updated_at TEXT
    );
    INSERT INTO bot_accounts VALUES ('prev', 'old@example.org', 'OldBot', 'auth-cache/old', 0, '', '')`)
    for (let i = 0; i < 2; i++) {
      const store = new BotAccountStore(db)
      const row = store.getBotAccount('prev')
      assert.equal(row.auth, 'microsoft')
      assert.equal(row.username, 'old@example.org')
      assert.equal(row.enabled, false)
      assert.equal(row.profilesFolder, 'auth-cache/old')
    }
  } finally { db.close() }
})

test('legacy import is atomic and never replaces accounts already in the database', () => {
  const db = new Database(':memory:')
  try {
    const store = new BotAccountStore(db)
    const legacy = { username: 'legacy@example.org', botName: 'First', password: 'ignored' }
    assert.throws(() => importLegacyAccounts(store, { bots: [legacy, legacy] }), /标识已存在/)
    assert.equal(store.listBotAccounts().length, 0)
    const rows = importLegacyAccounts(store, { bots: [legacy, { auth: 'offline', username: 'Second' }] })
    assert.equal(rows[0].username, legacy.username)
    assert.equal(rows[0].profilesFolder, 'auth-cache/bot-1')
    assert.equal(rows[1].auth, 'offline')
    assert.ok(!JSON.stringify(rows).includes('ignored'))
    assert.throws(() => importLegacyAccounts(store, { server: legacy }), /已有 Bot/)
    assert.equal(store.listBotAccounts().length, 2)
  } finally { db.close() }
})

test('CLI add, list, remove and import only access the account table', t => {
  const cwd = temporaryDirectory(t)
  const run = (...args) => {
    const result = spawnSync(process.execPath, [require.resolve('../scripts/bots'), ...args], { cwd, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
    return result.stdout
  }
  run('add', 'offline', 'OfflineBot')
  run('add', 'microsoft', 'OnlineBot')
  const list = run('list')
  assert.match(list, /OfflineBot/)
  assert.match(list, /OnlineBot/)
  run('remove', 'OfflineBot')
  run('remove', 'OnlineBot')
  const legacy = '{ // old config\n "server": { "username": "legacy@example.org", "botName": "LegacyBot" } }'
  fs.writeFileSync(path.join(cwd, 'config.json'), legacy)
  run('import')
  assert.equal(fs.readFileSync(path.join(cwd, 'config.json'), 'utf8'), legacy)
  const imported = run('list')
  assert.match(imported, /LegacyBot/)
  assert.doesNotMatch(imported, /@|OnlineBot|OfflineBot/)
  const db = new Database(path.join(cwd, 'data', 'cloud-store.sqlite'))
  try {
    assert.deepEqual(db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all(), [{ name: 'bot_accounts' }])
    assert.equal(db.prepare('SELECT profiles_folder FROM bot_accounts').get().profiles_folder, 'auth-cache')
  } finally { db.close() }
})
