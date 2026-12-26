const fs = require('node:fs')
const path = require('node:path')
const { randomUUID } = require('node:crypto')

const ACCOUNT_FIELDS = `
  SELECT id, auth, username, bot_name AS botName, profiles_folder AS profilesFolder,
         enabled, created_at AS createdAt, updated_at AS updatedAt
  FROM bot_accounts`

function accountRow (row) {
  return row ? { ...row, enabled: Boolean(row.enabled) } : null
}

// The CLI must never run StoreDb's startup recovery against a live warehouse.
class BotAccountStore {
  constructor (db) {
    this.db = db
    db.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS bot_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        bot_name TEXT NOT NULL UNIQUE,
        profiles_folder TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      )`)
      // The previous client always used Microsoft authentication, even when
      // the config contained a different auth value. Keep its cache keys.
      if (!db.pragma('table_info(bot_accounts)').some(column => column.name === 'auth')) {
        db.exec("ALTER TABLE bot_accounts ADD COLUMN auth TEXT NOT NULL DEFAULT 'microsoft' CHECK(auth IN ('microsoft', 'offline'))")
      }
    }).immediate()
  }

  listBotAccounts () {
    return this.db.prepare(ACCOUNT_FIELDS + ' ORDER BY created_at, bot_name COLLATE NOCASE').all().map(accountRow)
  }

  getBotAccount (id) {
    return accountRow(this.db.prepare(ACCOUNT_FIELDS + ' WHERE id = ?').get(String(id || '')))
  }

  createBotAccount ({ id, auth = 'microsoft', username, botName, profilesFolder = '', enabled = true }) {
    return this.db.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM bot_accounts WHERE bot_name = ? COLLATE NOCASE').get(botName)) {
        throw new Error('Bot 标识已存在。')
      }
      if (this.db.prepare('SELECT 1 FROM bot_accounts WHERE username = ? COLLATE NOCASE').get(username)) {
        throw new Error('此账号已添加。')
      }
      this.db.prepare(`
        INSERT INTO bot_accounts (id, auth, username, bot_name, profiles_folder, enabled)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(id, auth, username, botName, profilesFolder, enabled ? 1 : 0)
      return this.getBotAccount(id)
    }).immediate()
  }

  setBotAccountEnabled (id, enabled) {
    const result = this.db.prepare(`
      UPDATE bot_accounts SET enabled = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?
    `).run(enabled ? 1 : 0, String(id || ''))
    if (!result.changes) throw new Error('找不到机器人账号。')
    return this.getBotAccount(id)
  }

  deleteBotAccount (id) {
    const account = this.getBotAccount(id)
    if (!account) throw new Error('找不到机器人账号。')
    this.db.prepare('DELETE FROM bot_accounts WHERE id = ?').run(account.id)
    return account
  }
}

function validateAuth (auth) {
  if (auth !== 'offline' && auth !== 'microsoft') throw new Error('登录方式应为 offline 或 microsoft。')
}

function offlineName (name) {
  if (typeof name !== 'string' || !/^[A-Za-z0-9_]{3,16}$/.test(name)) throw new Error('离线游戏名应为 3–16 位字母、数字或下划线。')
  return name
}

function createManagedAccount (store, input) {
  const auth = input.auth ?? 'microsoft'
  validateAuth(auth)
  const botName = String(input.botName || '').trim()
  if (!/^[A-Za-z0-9_-]{2,32}$/.test(botName)) throw new Error('Bot 标识应为 2–32 位字母、数字、下划线或连字符。')
  const id = randomUUID()
  // Prismarine uses the Microsoft username only as a local token cache key.
  // The actual player name is returned by Microsoft after device authorization.
  const username = auth === 'offline' ? offlineName(String(input.username || '').trim() || botName) : id
  const profilesFolder = auth === 'offline' ? '' : path.join('auth-cache', 'bots', id)
  return store.createBotAccount({ id, auth, username, botName, profilesFolder })
}

function botLoginOptions ({ auth, username, profilesFolder }, onMsaCode) {
  validateAuth(auth)
  if (auth === 'offline') return { auth, username: offlineName(username) }
  if (!profilesFolder || !username) throw new Error('Microsoft 账号缺少缓存路径或标识。')
  const folder = path.resolve(profilesFolder)
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
  return { auth, username, profilesFolder: folder, onMsaCode }
}

// Explicit migration only. Preserve the exact username and folder of each old
// Microsoft profile so its OAuth cache remains usable. Never import passwords.
function importLegacyAccounts (store, config) {
  const pool = Array.isArray(config.bots) && config.bots.length > 0
  const accounts = pool ? config.bots : [config.server]
  return store.db.transaction(() => {
    if (store.listBotAccounts().length) throw new Error('数据库已有 Bot，无需导入。')
    const imported = []
    for (const [index, account] of accounts.entries()) {
      const username = String(account?.username || '').trim()
      if (!username || username === 'your-microsoft-email@example.com') continue
      const auth = account.auth ?? config.server?.auth ?? 'microsoft'
      const botName = String(account.botName || (auth === 'offline' ? username : 'bot-' + (index + 1))).trim()
      if (auth === 'offline') {
        imported.push(createManagedAccount(store, { auth, botName, username }))
      } else {
        validateAuth(auth)
        const profilesFolder = String(account.profilesFolder || (pool ? 'auth-cache/bot-' + (index + 1) : 'auth-cache')).trim()
        if (!profilesFolder || !botName) throw new Error('旧账号缺少有效的 Bot 标识或缓存路径。')
        imported.push(store.createBotAccount({ id: randomUUID(), auth, botName, username, profilesFolder }))
      }
    }
    if (!imported.length) throw new Error('旧配置中没有可导入的 Bot。')
    return imported
  }).immediate()
}

module.exports = { BotAccountStore, createManagedAccount, botLoginOptions, importLegacyAccounts }
