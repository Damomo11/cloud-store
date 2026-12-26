const crypto = require('node:crypto')
const NetworkTime = require('./networkTime')
const { parseTslcCents } = require('./utils')

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000

// 到账消息三层识别：管理页正则（可多行）→ 内置格式 → 关键词启发式。
// 服务器端经济插件改文案只影响前两层，第三层按关键词+玩家名+金额结构兜底。
const LEGACY_PAYMENT_REGEX = String.raw`\[TSLLLLL\]\s*你收到了来自\s+(?<player>\S+)\s+的\s+(?<amount>\d+\.\d{2})\s+C`
// (?<![\d.]) 防止把 5.555 截成 555 入账：三位小数的金额宁可进未识别日志也不误记。
const DEFAULT_PAYMENT_REGEX = [
  String.raw`收到\s*[「『"']?\s*(?<player>[A-Za-z0-9_\-]{1,16})\s*[」』"']?\s*(?:转来|转入|转账)\s*的?\s*(?<![\d.])(?<amount>\d+(?:\.\d{1,2})?)\s*(?:枚|个)?\s*(?:TSLC|C)\b`,
  LEGACY_PAYMENT_REGEX
].join('\n')

// 内置格式不依赖 DB 配置：存量库不改管理页设置也能识别新格式。
const BUILTIN_PAYMENT_PATTERNS = [
  String.raw`收到\s*[「『"']?\s*(?<player>[A-Za-z0-9_\-]{1,16})\s*[」』"']?\s*(?:转来|转入|转账)\s*的?\s*(?<![\d.])(?<amount>\d+(?:\.\d{1,2})?)\s*(?:枚|个)?\s*(?:TSLC|C)\b`,
  String.raw`\[TSLLLLL\]\s*你收到了来自\s+(?<player>\S+)\s+的\s+(?<![\d.])(?<amount>\d+(?:\.\d{1,2})?)\s*C`
].map(source => new RegExp(source, 'i'))

// 「当前余额/剩余」后的数字不是到账金额，启发式抽取金额时要排除。
const PAYMENT_HINT_KEYWORDS = ['收到', '到账', '入账', '转来', '转入', '转账']
const PAYMENT_HINT_PATTERN = new RegExp(PAYMENT_HINT_KEYWORDS.join('|'))
const PAYMENT_BALANCE_SUFFIX_PATTERN = /(?:当前\s*)?(?:余额|剩余)\s*[:：]?\s*\d+(?:\.\d+)?/
// bot 自己转账成功的回执（已向「X」转账 N，剩余 M）不是到账：玩家名、金额、货币单位全齐，
// 启发式会把它误认成 X 的充值，必须在所有识别层之前排除。
// 「向你」是收款方向的措辞不能拦；向 + 具体玩家名（带引号或空白分隔）才是转出方向。
const PAYMENT_OUTGOING_PATTERN = new RegExp(String.raw`已?向\s*(?!你)(?:[「『"']\s*)?[A-Za-z0-9_\-]{1,16}(?:\s*[」』"'])?\s*(?:转账|转入|转来|支付|付款)|转出`)

// 玩家名的启发式合法域：比 Minecraft 正式规则宽松（允许 -），够筛掉普通中文词。
const HEURISTIC_PLAYER_PATTERN = /^[A-Za-z0-9_\-]{1,16}$/

function amountToCents (text) {
  const cents = parseTslcCents(String(text ?? '').trim().replace(/^\+/, ''))
  return cents > 0 ? cents : null
}

// 启发式兜底：去掉「当前余额」尾巴后，在触发词附近找玩家名和带货币单位的金额。
function parsePaymentHeuristic (text) {
  const raw = String(text || '').trim()
  if (!PAYMENT_HINT_PATTERN.test(raw)) return null
  const balanceMatch = raw.match(PAYMENT_BALANCE_SUFFIX_PATTERN)
  const body = balanceMatch ? raw.slice(0, balanceMatch.index) : raw

  const player = extractHeuristicPlayer(body)
  if (!player) return null

  const amountMatch = body.match(/(?<![\d.])(\d+(?:\.\d{1,2})?)\s*(?:枚|个)?\s*(?:TSLC|C)\b/i)
  if (!amountMatch) return null
  const amountCents = amountToCents(amountMatch[1])
  if (!amountCents) return null
  return { player, amount: amountMatch[1], amountCents, via: 'heuristic' }
}

function extractHeuristicPlayer (text) {
  const patterns = [
    /[「『"']\s*([^」』"'\s]{1,16})\s*[」』"']/,
    /来自\s+([A-Za-z0-9_\-]{1,16})\s+的/,
    /(?:^|[\s>»】])\s*([A-Za-z0-9_\-]{1,16})\s*(?:转来|转入|转账)/
  ]
  for (const pattern of patterns) {
    const match = text.match(pattern)
    if (!match) continue
    const candidate = match[1]?.trim()
    if (candidate && HEURISTIC_PLAYER_PATTERN.test(candidate)) return candidate
  }
  return null
}

const DEFAULT_SETTINGS = {
  autoRegisterOnDeposit: false,
  autoRegisterOnWebLogin: false,
  dailyAutoRegistrationLimit: -1,
  maxCustomWarehousesPerPlayer: 1,
  paymentRegex: DEFAULT_PAYMENT_REGEX,
  paymentSummaryWindowMs: 5000,
  paymentMessageIntervalMs: 1200,
  paymentLogRetentionDays: 100,
  networkTimeSources: ['ntp.aliyun.com', 'ntp.tencent.com'],
  networkTimeSyncIntervalMs: 60 * 60 * 1000
}

const PAUSED_PRICE_CENTS = 99900
const DEFAULT_PLANS = [
  {
    id: 'personal_free',
    scope: 'personal',
    name: '免费版',
    description: '适合轻量存储和初次体验',
    quotaSlots: 27,
    priceCents: 0,
    features: ['27 格个人仓库', '长期有效', '基础存取功能'],
    visible: true,
    sortOrder: 10
  },
  {
    id: 'personal_plus', scope: 'personal', name: 'Plus',
    description: '适合日常收集与小型工程', quotaSlots: 135, priceCents: PAUSED_PRICE_CENTS,
    features: ['支持提前续费', '可补差价升级至 Pro'], visible: true, sortOrder: 15
  },
  {
    id: 'personal_pro', scope: 'personal', name: 'Pro',
    description: '为高频玩家提供更充裕的个人空间', quotaSlots: 270, priceCents: PAUSED_PRICE_CENTS,
    features: ['支持提前续费', '邀请奖励永久叠加'], visible: true, sortOrder: 20
  },
  {
    // 沿用旧组织版 ID，已有订阅和管理员配置继续生效。
    id: 'organization_pro', scope: 'custom', name: 'Plus',
    description: '适合团队共同管理和共享物资', quotaSlots: 540, priceCents: PAUSED_PRICE_CENTS,
    features: ['多管理员共同续费', '可补差价升级'], visible: true, sortOrder: 30
  },
  {
    id: 'organization_pro_x5', scope: 'custom', name: 'Pro ×5',
    description: '适合多人长期协作', quotaSlots: 1350, priceCents: PAUSED_PRICE_CENTS,
    features: ['多管理员共同续费', '可补差价升级至 Pro ×20'], visible: true, sortOrder: 40
  },
  {
    id: 'organization_pro_x20', scope: 'custom', name: 'Pro ×20',
    description: '适合大型工程与集中备料', quotaSlots: 5400, priceCents: PAUSED_PRICE_CENTS,
    features: ['多管理员共同续费', '支持提前续费'], visible: true, sortOrder: 50
  },
  {
    id: 'bespoke', scope: 'custom', name: '定制版',
    description: '我们提供服务器，并在你规划的地点建造仓库。', quotaSlots: 0, priceCents: 0,
    features: ['你需要提供至少一个 Bot 账号', '联系管理员沟通选址、容量和报价'], visible: true, sortOrder: 60
  }
]

const tier = id => DEFAULT_PLANS.find(plan => plan.id === id)?.sortOrder

class SubscriptionManager {
  constructor (db, config = {}, options = {}) {
    this.db = db
    this.config = config
    this.paymentSummaries = new Map()
    this.outgoingQueue = []
    this.outgoingTimer = null
    this.cleanupTimer = null
    this.enabled = config.features?.subscriptions === true
    if (this.enabled) this.initDefaults()
    const settings = this.enabled ? this.getSettings() : DEFAULT_SETTINGS
    this.networkTime = new NetworkTime({
      sources: settings.networkTimeSources,
      intervalMs: settings.networkTimeSyncIntervalMs,
      loadPersisted: () => this.getSetting('networkTimeState', null),
      savePersisted: value => this.setSetting('networkTimeState', value)
    })
    if (!this.enabled) return
    if (!options.disableNetworkTime) this.networkTime.start()
    this.cleanupUnrecognizedPaymentLogs()
    this.cleanupTimer = setInterval(() => this.cleanupUnrecognizedPaymentLogs(), 24 * 60 * 60 * 1000)
    this.cleanupTimer.unref?.()
  }

  close () {
    this.networkTime.stop()
    for (const summary of this.paymentSummaries.values()) clearTimeout(summary.timer)
    if (this.outgoingTimer) clearTimeout(this.outgoingTimer)
    if (this.cleanupTimer) clearInterval(this.cleanupTimer)
  }

  initDefaults () {
    for (const [key, value] of Object.entries(DEFAULT_SETTINGS)) {
      this.db.db.prepare(`
        INSERT OR IGNORE INTO subscription_settings (key, value_json)
        VALUES (?, ?)
      `).run(key, JSON.stringify(value))
    }
    // 迁移：存量库里的正则如果还是旧默认值，说明管理员没自定义过，直接升级到新默认；
    // 自定义过的值一律不动。
    let storedRegex = null
    try {
      const row = this.db.db.prepare(`SELECT value_json AS valueJson FROM subscription_settings WHERE key = 'paymentRegex'`).get()
      storedRegex = row ? JSON.parse(row.valueJson) : null
    } catch {}
    if (storedRegex === LEGACY_PAYMENT_REGEX) this.setSetting('paymentRegex', DEFAULT_PAYMENT_REGEX)
    for (const plan of DEFAULT_PLANS) {
      this.db.db.prepare(`
        INSERT OR IGNORE INTO subscription_plans (
          id, scope, name, description, quota_slots, price_cents,
          features_json, visible, sort_order
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(plan.id, plan.scope, plan.name, plan.description, plan.quotaSlots, plan.priceCents, JSON.stringify(plan.features), plan.visible ? 1 : 0, plan.sortOrder)
    }
    // 只在首次上线时暂停旧库付费档位。后续重启保留管理员设置的正式售价。
    if (!this.getSetting('tierLaunchPricesInitialized', false)) {
      this.db.transaction(() => {
        const pause = this.db.db.prepare('UPDATE subscription_plans SET price_cents = ? WHERE id = ?')
        for (const plan of DEFAULT_PLANS) {
          if (plan.priceCents === PAUSED_PRICE_CENTS) pause.run(PAUSED_PRICE_CENTS, plan.id)
        }
        this.setSetting('tierLaunchPricesInitialized', true)
      })
    }
    if (!this.getSetting('tierNamesMigrated', false)) {
      this.db.transaction(() => {
        for (const id of ['personal_pro', 'organization_pro']) {
          this.db.db.prepare("UPDATE subscription_plans SET name = ? WHERE id = ? AND name = '高级版'")
            .run(DEFAULT_PLANS.find(plan => plan.id === id).name, id)
        }
        this.setSetting('tierNamesMigrated', true)
      })
    }
    if (!this.getSetting('legacyQuotaMigrationComplete', false)) {
      const personalDefault = Number(this.config.storage?.defaultQuotaSlots ?? 270)
      const customDefault = Number(this.config.storage?.defaultCustomWarehouseQuotaSlots ?? personalDefault)
      this.db.transaction(() => {
        this.db.db.prepare(`
          INSERT OR IGNORE INTO player_quotas (owner_uuid, quota_slots)
          SELECT owner_uuid, ? FROM personal_warehouses
        `).run(personalDefault)
        this.db.db.prepare(`
          INSERT OR IGNORE INTO player_quotas (owner_uuid, quota_slots)
          SELECT 'vault:' || name_lower, ? FROM custom_warehouses
        `).run(customDefault)
        this.setSetting('legacyQuotaMigrationComplete', true)
      })
    }
  }

  getSetting (key, fallback = null) {
    const row = this.db.db.prepare('SELECT value_json AS valueJson FROM subscription_settings WHERE key = ?').get(key)
    if (!row) return fallback
    try { return JSON.parse(row.valueJson) } catch { return fallback }
  }

  setSetting (key, value) {
    this.db.db.prepare(`
      INSERT INTO subscription_settings (key, value_json, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = CURRENT_TIMESTAMP
    `).run(key, JSON.stringify(value))
  }

  getSettings () {
    const result = { ...DEFAULT_SETTINGS }
    for (const row of this.db.db.prepare('SELECT key, value_json AS valueJson FROM subscription_settings').all()) {
      if (!Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, row.key)) continue
      try { result[row.key] = JSON.parse(row.valueJson) } catch {}
    }
    return result
  }

  updateSettings (input = {}) {
    const current = this.getSettings()
    const next = {
      autoRegisterOnDeposit: Boolean(input.autoRegisterOnDeposit),
      autoRegisterOnWebLogin: Boolean(input.autoRegisterOnWebLogin),
      dailyAutoRegistrationLimit: this.integer(input.dailyAutoRegistrationLimit, -1, 100000, '每日自动注册上限'),
      maxCustomWarehousesPerPlayer: this.integer(input.maxCustomWarehousesPerPlayer, 0, 1000, '组织仓库创建上限'),
      paymentRegex: String(input.paymentRegex || '').trim(),
      paymentSummaryWindowMs: this.integer(input.paymentSummaryWindowMs, 500, 600000, '到账汇总时间'),
      paymentMessageIntervalMs: this.integer(input.paymentMessageIntervalMs, 250, 60000, '发信间隔'),
      paymentLogRetentionDays: this.integer(input.paymentLogRetentionDays, 1, 3650, '日志保留天数'),
      networkTimeSources: (Array.isArray(input.networkTimeSources) ? input.networkTimeSources : String(input.networkTimeSources || '').split(','))
        .map(value => String(value || '').trim()).filter(Boolean),
      networkTimeSyncIntervalMs: this.integer(input.networkTimeSyncIntervalMs, 60000, 7 * 24 * 60 * 60 * 1000, '时间同步间隔')
    }
    const regexLines = next.paymentRegex.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (!regexLines.length) throw new Error('充值正则不能为空。')
    // 保存时严格校验每一行，让管理页拿到明确的行号报错；运行时才按“跳过坏行”处理。
    regexLines.forEach((line, index) => {
      try { new RegExp(line, 'i') } catch (error) { throw new Error(`充值正则第 ${index + 1} 行无效：${error.message}`) }
      if (!line.includes('(?<player>') || !line.includes('(?<amount>')) {
        throw new Error(`充值正则第 ${index + 1} 行必须包含命名捕获组 player 和 amount。`)
      }
    })
    if (!next.networkTimeSources.length) throw new Error('至少需要一个网络时间源。')
    for (const key of Object.keys(DEFAULT_SETTINGS)) this.setSetting(key, next[key])
    this.networkTime.configure({ sources: next.networkTimeSources, intervalMs: next.networkTimeSyncIntervalMs })
    this.cleanupUnrecognizedPaymentLogs()
    return { ...current, ...next }
  }

  integer (value, min, max, label) {
    const parsed = Number.parseInt(value, 10)
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) throw new Error(`${label}必须是 ${min} 到 ${max} 的整数。`)
    return parsed
  }

  planRow (row) {
    if (!row) return null
    let features = []
    try { features = JSON.parse(row.featuresJson || '[]') } catch {}
    return {
      id: row.id,
      tier: tier(row.id),
      inquiryOnly: row.id === 'bespoke',
      paused: row.priceCents === PAUSED_PRICE_CENTS,
      scope: row.scope,
      name: row.name,
      description: row.description,
      quotaSlots: Number(row.quotaSlots),
      priceCents: Number(row.priceCents),
      price: this.formatCents(row.priceCents),
      features,
      visible: Boolean(row.visible),
      sortOrder: Number(row.sortOrder || 0)
    }
  }

  listPlans (options = {}) {
    const where = options.visibleOnly ? 'WHERE visible = 1' : ''
    return this.db.db.prepare(`
      SELECT id, scope, name, description, quota_slots AS quotaSlots,
             price_cents AS priceCents, features_json AS featuresJson,
             visible, sort_order AS sortOrder
      FROM subscription_plans ${where}
      ORDER BY sort_order ASC, id ASC
    `).all().map(row => this.planRow(row))
  }

  getPlan (id) {
    return this.planRow(this.db.db.prepare(`
      SELECT id, scope, name, description, quota_slots AS quotaSlots,
             price_cents AS priceCents, features_json AS featuresJson,
             visible, sort_order AS sortOrder
      FROM subscription_plans WHERE id = ?
    `).get(id))
  }

  updatePlan (id, input = {}) {
    const existing = this.getPlan(id)
    if (!existing) throw new Error('找不到套餐。')
    const name = String(input.name || '').trim()
    const description = String(input.description || '').trim()
    const quotaSlots = existing.inquiryOnly ? 0 : this.integer(input.quotaSlots, 0, 1000000, '套餐额度')
    const priceCents = existing.inquiryOnly ? 0 : this.integer(input.priceCents, 0, 100000000, '套餐价格')
    const features = (Array.isArray(input.features) ? input.features : String(input.features || '').split('\n'))
      .map(value => String(value || '').trim()).filter(Boolean).slice(0, 5)
    const visible = id === 'personal_free' ? true : Boolean(input.visible)
    if (!name) throw new Error('套餐名称不能为空。')
    if (!existing.inquiryOnly && id !== 'personal_free' && (!priceCents || !quotaSlots)) throw new Error('付费套餐价格和额度必须大于 0。')
    if (id === 'personal_free' && priceCents !== 0) throw new Error('个人免费版价格必须为 0。')
    this.db.db.prepare(`
      UPDATE subscription_plans
      SET name = ?, description = ?, quota_slots = ?, price_cents = ?,
          features_json = ?, visible = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(name, description, quotaSlots, priceCents, JSON.stringify(features), visible ? 1 : 0, id)
    return this.getPlan(id)
  }

  compilePaymentRegexList (source) {
    const lines = String(source || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    if (!lines.length) throw new Error('充值正则不能为空。')
    return lines.map((line, index) => {
      try {
        const regex = new RegExp(line, 'i')
        if (!line.includes('(?<player>') || !line.includes('(?<amount>')) {
          throw new Error('充值正则必须包含命名捕获组 player 和 amount。')
        }
        return regex
      } catch (error) {
        // 单行语法错误只跳过该行，不影响其余行；抛错会打断每条消息的识别。
        console.error(`[subscription] 充值正则第 ${index + 1} 行无效，已忽略：${error.message}`)
        return null
      }
    }).filter(Boolean)
  }

  compilePaymentRegex (source) {
    // 兼容旧调用方：只编译第一行并保留强校验。
    const firstLine = String(source || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)[0]
    if (!firstLine) throw new Error('充值正则不能为空。')
    let regex
    try { regex = new RegExp(firstLine, 'i') } catch (error) { throw new Error(`充值正则无效：${error.message}`) }
    if (!firstLine.includes('(?<player>') || !firstLine.includes('(?<amount>')) {
      throw new Error('充值正则必须包含命名捕获组 player 和 amount。')
    }
    return regex
  }

  testPaymentRegex (source, sample) {
    const lines = String(source || '').split(/\r?\n/).map(line => line.trim()).filter(Boolean)
    const text = String(sample || '')
    let result = { matched: false, lineIndex: 0, player: '', amount: '', amountCents: 0 }
    lines.forEach((line, index) => {
      if (result.matched) return
      try {
        const regex = new RegExp(line, 'i')
        const match = regex.exec(text)
        if (match) {
          result = {
            matched: true,
            lineIndex: index + 1,
            player: match.groups?.player || '',
            amount: match.groups?.amount || '',
            amountCents: amountToCents(match.groups?.amount) || 0
          }
        }
      } catch {}
    })
    if (!result.matched) {
      const builtin = this.matchPaymentPatterns(text, BUILTIN_PAYMENT_PATTERNS)
      if (builtin) result = { matched: true, lineIndex: 0, player: builtin.player, amount: builtin.amount, amountCents: builtin.amountCents }
    }
    if (!result.matched) {
      const heuristic = parsePaymentHeuristic(text)
      if (heuristic) result = { matched: true, lineIndex: -1, player: heuristic.player, amount: heuristic.amount, amountCents: heuristic.amountCents }
    }
    return result
  }

  matchPaymentPatterns (text, patterns) {
    for (const regex of patterns) {
      const match = regex.exec(text)
      if (!match) continue
      const player = String(match.groups?.player || '').trim()
      const amountCents = amountToCents(match.groups?.amount)
      if (!player || !amountCents) continue
      return { player, amount: String(match.groups.amount), amountCents, via: 'builtin' }
    }
    return null
  }

  handleSystemMessage (message, botName, sendNotice) {
    const text = String(message || '').trim()
    if (!text) return { matched: false }
    // bot 自己转出成功的回执不是到账：在所有识别层之前排除，启发式会误认成收款。
    if (PAYMENT_OUTGOING_PATTERN.test(text)) return { matched: false }
    const settings = this.getSettings()

    // 第一层：管理页正则（多行，按顺序）。
    const customPatterns = this.compilePaymentRegexList(settings.paymentRegex)
    let payment = this.matchPaymentPatterns(text, customPatterns)
    // 第二层：内置格式（存量库不改设置也能识别新格式）。
    if (!payment) payment = this.matchPaymentPatterns(text, BUILTIN_PAYMENT_PATTERNS)
    // 第三层：关键词启发式（服务器再改文案也能按结构识别）。
    if (!payment) payment = parsePaymentHeuristic(text)

    if (!payment) {
      if (PAYMENT_HINT_PATTERN.test(text)) this.saveUnrecognizedPaymentLog(botName, text)
      return { matched: false }
    }
    const player = this.resolveWalletIdentity(payment.player)
    const wallet = this.adjustBalance(player.uuid, player.username, payment.amountCents, {
      type: 'server_payment',
      referenceType: 'minecraft_bot',
      referenceId: String(botName || ''),
      message: text,
      now: this.networkTime.trusted ? this.networkTime.now() : Date.now()
    })
    this.queuePaymentSummary(player.username, payment.amountCents, wallet.balanceCents, sendNotice)
    return { matched: true, player, amountCents: payment.amountCents, balanceCents: wallet.balanceCents, via: payment.via }
  }

  resolveWalletIdentity (username) {
    const clean = String(username || '').trim()
    const realPlayers = this.db.db.prepare(`
      SELECT uuid, username FROM players
      WHERE uuid NOT LIKE 'name:%' AND lower(username) = lower(?)
      ORDER BY last_seen_at DESC
    `).all(clean)
    if (realPlayers.length === 1) return realPlayers[0]
    const player = { uuid: `name:${clean}`, username: clean }
    this.db.upsertPlayer(player.uuid, player.username)
    if (realPlayers.length > 1) {
      const exists = this.db.db.prepare(`
        SELECT 1 FROM wallet_identity_conflicts
        WHERE lower(username) = lower(?) AND ghost_uuid = ? AND status = 'open'
        LIMIT 1
      `).get(clean, player.uuid)
      if (!exists) {
        this.db.db.prepare(`
          INSERT INTO wallet_identity_conflicts (username, ghost_uuid, real_uuid, created_at_ms)
          VALUES (?, ?, ?, ?)
        `).run(clean, player.uuid, realPlayers.map(row => row.uuid).join(','), this.networkTime.trusted ? this.networkTime.now() : Date.now())
      }
    }
    return player
  }

  ensureWallet (playerUuid, username) {
    this.db.db.prepare(`
      INSERT INTO wallet_accounts (player_uuid, username, balance_cents)
      VALUES (?, ?, 0)
      ON CONFLICT(player_uuid) DO UPDATE SET username = excluded.username, updated_at = CURRENT_TIMESTAMP
      WHERE wallet_accounts.username IS NOT excluded.username
    `).run(playerUuid, username)
    return this.getWallet(playerUuid, username)
  }

  getWallet (playerUuid, username = '') {
    const row = this.db.db.prepare(`
      SELECT player_uuid AS playerUuid, username, balance_cents AS balanceCents,
             updated_at AS updatedAt
      FROM wallet_accounts WHERE player_uuid = ?
    `).get(playerUuid)
    if (!row) return { playerUuid, username, balanceCents: 0, balance: '0.00' }
    return { ...row, balanceCents: Number(row.balanceCents), balance: this.formatCents(row.balanceCents) }
  }

  adjustBalance (playerUuid, username, amountCents, meta = {}) {
    const amount = Number(amountCents)
    if (!Number.isSafeInteger(amount)) throw new Error('余额变动金额无效。')
    return this.db.transaction(() => this.adjustBalanceInTransaction(playerUuid, username, amount, meta))
  }

  adjustBalanceInTransaction (playerUuid, username, amountCents, meta = {}) {
    this.ensureWallet(playerUuid, username)
    const before = this.getWallet(playerUuid, username)
    const afterCents = before.balanceCents + amountCents
    if (!Number.isSafeInteger(afterCents)) throw new Error('游戏币余额超出安全整数范围。')
    if (afterCents < 0) throw new Error('游戏币余额不足。')
    this.db.db.prepare(`
      UPDATE wallet_accounts SET username = ?, balance_cents = ?, updated_at = CURRENT_TIMESTAMP
      WHERE player_uuid = ?
    `).run(username, afterCents, playerUuid)
    const now = Number(meta.now || (this.networkTime.trusted ? this.networkTime.now() : Date.now()))
    this.db.db.prepare(`
      INSERT INTO wallet_ledger (
        player_uuid, username, type, amount_cents, balance_before_cents,
        balance_after_cents, reference_type, reference_id, admin_uuid,
        admin_username, message, created_at_ms
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(playerUuid, username, meta.type || 'admin_adjust', amountCents, before.balanceCents, afterCents,
      meta.referenceType || '', meta.referenceId || '', meta.adminUuid || '', meta.adminUsername || '', meta.message || '', now)
    return { playerUuid, username, balanceCents: afterCents, balance: this.formatCents(afterCents) }
  }

  setBalance (playerUuid, username, balanceCents, meta = {}) {
    const next = Number(balanceCents)
    if (!Number.isSafeInteger(next) || next < 0) throw new Error('余额必须是大于等于 0 的整数分。')
    const current = this.getWallet(playerUuid, username)
    return this.adjustBalance(playerUuid, username, next - current.balanceCents, { ...meta, type: meta.type || 'admin_set_balance' })
  }

  queuePaymentSummary (username, amountCents, balanceCents, sendNotice) {
    if (typeof sendNotice !== 'function') return
    const key = String(username || '').toLowerCase()
    const settings = this.getSettings()
    const current = this.paymentSummaries.get(key) || { username, count: 0, amountCents: 0, balanceCents, sendNotice, timer: null }
    current.count++
    current.amountCents += amountCents
    current.balanceCents = balanceCents
    current.sendNotice = sendNotice
    if (current.timer) clearTimeout(current.timer)
    current.timer = setTimeout(() => {
      this.paymentSummaries.delete(key)
      this.enqueueOutgoing(() => current.sendNotice(current.username,
        `充值到账：${current.count} 笔，共 ${this.formatCents(current.amountCents)} 游戏币，当前余额 ${this.formatCents(current.balanceCents)} 游戏币。`))
    }, settings.paymentSummaryWindowMs)
    current.timer.unref?.()
    this.paymentSummaries.set(key, current)
  }

  enqueueOutgoing (fn) {
    this.outgoingQueue.push(fn)
    if (!this.outgoingTimer) this.drainOutgoing()
  }

  drainOutgoing () {
    const fn = this.outgoingQueue.shift()
    if (!fn) {
      this.outgoingTimer = null
      return
    }
    try { fn() } catch (error) { console.error('[subscription] payment notice failed:', error) }
    this.outgoingTimer = setTimeout(() => this.drainOutgoing(), this.getSettings().paymentMessageIntervalMs)
    this.outgoingTimer.unref?.()
  }

  saveUnrecognizedPaymentLog (botName, message) {
    const now = this.networkTime.trusted ? this.networkTime.now() : Date.now()
    this.db.db.prepare(`
      INSERT INTO unrecognized_payment_logs (bot_name, message, created_at_ms)
      VALUES (?, ?, ?)
    `).run(String(botName || ''), String(message || ''), now)
  }

  cleanupUnrecognizedPaymentLogs () {
    const days = Number(this.getSettings().paymentLogRetentionDays || 100)
    const cutoff = (this.networkTime?.trusted ? this.networkTime.now() : Date.now()) - (days * 24 * 60 * 60 * 1000)
    return this.db.db.prepare('DELETE FROM unrecognized_payment_logs WHERE created_at_ms < ?').run(cutoff).changes
  }

  listUnrecognizedPaymentLogs (limit = 200) {
    return this.db.db.prepare(`
      SELECT id, bot_name AS botName, message, created_at_ms AS createdAtMs, created_at AS createdAt
      FROM unrecognized_payment_logs ORDER BY id DESC LIMIT ?
    `).all(Math.max(1, Math.min(1000, Number(limit) || 200)))
  }

  listPaymentRecords (options = {}) {
    const pageSize = Math.max(1, Math.min(200, Number(options.pageSize) || 100))
    const total = Number(this.db.db.prepare(`
      SELECT COUNT(*) AS count FROM wallet_ledger WHERE type = 'server_payment'
    `).get()?.count || 0)
    const totalPages = Math.max(1, Math.ceil(total / pageSize))
    const page = Math.max(1, Math.min(totalPages, Number(options.page) || 1))
    const rows = this.db.db.prepare(`
      SELECT id, player_uuid AS playerUuid, username, amount_cents AS amountCents,
             balance_after_cents AS balanceAfterCents, reference_id AS botName,
             message, created_at_ms AS createdAtMs
      FROM wallet_ledger
      WHERE type = 'server_payment'
      ORDER BY id DESC LIMIT ? OFFSET ?
    `).all(pageSize, (page - 1) * pageSize).map(row => ({
      ...row,
      amountCents: Number(row.amountCents),
      balanceAfterCents: Number(row.balanceAfterCents)
    }))
    return { rows, page, pageSize, total, totalPages }
  }

  listIdentityConflicts (limit = 200) {
    return this.db.db.prepare(`
      SELECT id, username, ghost_uuid AS ghostUuid, real_uuid AS realUuid,
             status, created_at_ms AS createdAtMs
      FROM wallet_identity_conflicts
      WHERE status = 'open' ORDER BY id DESC LIMIT ?
    `).all(Math.max(1, Math.min(1000, Number(limit) || 200)))
  }

  maybeAutoRegister (player, trigger) {
    if (this.db.hasPersonalWarehouse(player.uuid)) return { changed: false, reason: 'exists' }
    if (!this.enabled) {
      if (this.config.storage?.autoRegister === false) return { changed: false, reason: 'disabled' }
      const result = this.db.createPersonalWarehouse(player.uuid, player.username, { username: '自动注册' })
      return { ...result, reason: result.changed ? 'created' : 'exists' }
    }
    const settings = this.getSettings()
    const enabled = trigger === 'deposit' ? settings.autoRegisterOnDeposit : settings.autoRegisterOnWebLogin
    if (!enabled) return { changed: false, reason: 'disabled' }
    const now = this.networkTime.assertTrusted()
    const dayKey = this.beijingDayKey(now)
    const limit = Number(settings.dailyAutoRegistrationLimit)
    return this.db.transaction(() => {
      const row = this.db.db.prepare('SELECT registration_count AS count FROM auto_registration_daily WHERE day_key = ?').get(dayKey)
      const count = Number(row?.count || 0)
      if (limit >= 0 && count >= limit) {
        const error = new Error('今日个人仓库自动注册名额已满，请联系管理员。')
        error.code = 'AUTO_REGISTRATION_LIMIT'
        throw error
      }
      const result = this.db.createPersonalWarehouse(player.uuid, player.username, { username: `自动注册:${trigger}` })
      if (result.changed) {
        this.db.db.prepare(`
          INSERT INTO auto_registration_daily (day_key, registration_count, updated_at)
          VALUES (?, 1, CURRENT_TIMESTAMP)
          ON CONFLICT(day_key) DO UPDATE SET
            registration_count = registration_count + 1,
            updated_at = CURRENT_TIMESTAMP
        `).run(dayKey)
      }
      return { ...result, reason: result.changed ? 'created' : 'exists' }
    })
  }

  beijingDayKey (timestamp) {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(timestamp))
  }

  ownerScope (ownerUuid) {
    return String(ownerUuid || '').startsWith('vault:') ? 'custom' : 'personal'
  }

  getOwnerEntitlement (ownerUuid, now = null) {
    const timestamp = now === null || now === undefined
      ? (this.networkTime.trusted ? this.networkTime.now() : 0)
      : Number(now)
    const scope = this.ownerScope(ownerUuid)
    const override = this.db.getQuotaOverride(ownerUuid)
    const warehouseExists = scope === 'custom'
      ? Boolean(this.db.getCustomWarehouse(String(ownerUuid).slice(6)))
      : this.db.hasPersonalWarehouse(ownerUuid)
    if (!warehouseExists) {
      const fallbackQuota = scope === 'custom'
        ? 0
        : Number(this.config.storage?.defaultQuotaSlots ?? 270)
      return {
        ownerUuid,
        scope,
        status: 'system',
        plan: null,
        activePlanId: '',
        expiresAtMs: 0,
        cancelledAtMs: 0,
        quotaMode: override ? 'custom' : 'system',
        quotaSlots: override ? Number(override.quotaSlots) : fallbackQuota,
        overrideQuotaSlots: override ? Number(override.quotaSlots) : null
      }
    }
    const referralBonusSlots = scope === 'personal' && this.config.features?.referrals === true
      ? this.db.referrals.bonusSlots(ownerUuid, now ?? Date.now()) : 0
    if (!this.enabled) {
      const defaultSlots = scope === 'custom'
        ? (this.config.storage?.defaultCustomWarehouseQuotaSlots ?? 270)
        : (this.config.storage?.defaultQuotaSlots ?? 270)
      return {
        ownerUuid, scope, status: 'free', plan: null, activePlanId: '', expiresAtMs: 0, cancelledAtMs: 0,
        quotaMode: override ? 'custom' : 'default',
        quotaSlots: (override?.quotaSlots ?? defaultSlots) + referralBonusSlots,
        referralBonusSlots, overrideQuotaSlots: override?.quotaSlots ?? null
      }
    }
    const subscription = this.db.db.prepare(`
      SELECT owner_uuid AS ownerUuid, plan_id AS planId, expires_at_ms AS expiresAtMs,
             cancelled_at_ms AS cancelledAtMs, updated_at_ms AS updatedAtMs
      FROM warehouse_subscriptions WHERE owner_uuid = ?
    `).get(ownerUuid)
    const active = Boolean(subscription && !Number(subscription.cancelledAtMs) && Number(subscription.expiresAtMs) > timestamp)
    let plan = active ? this.getPlan(subscription.planId) : null
    if (!plan || plan.scope !== scope) plan = scope === 'personal' ? this.getPlan('personal_free') : null
    const quotaSlots = (override ? Number(override.quotaSlots) : Number(plan?.quotaSlots || 0)) + referralBonusSlots
    const status = scope === 'custom' && !active ? 'unsubscribed' : (active ? 'active' : 'free')
    return {
      ownerUuid,
      scope,
      status,
      plan,
      activePlanId: active ? subscription.planId : (scope === 'personal' ? 'personal_free' : ''),
      expiresAtMs: active ? Number(subscription.expiresAtMs) : 0,
      cancelledAtMs: Number(subscription?.cancelledAtMs || 0),
      quotaMode: override ? 'custom' : 'plan',
      quotaSlots,
      referralBonusSlots,
      overrideQuotaSlots: override ? Number(override.quotaSlots) : null
    }
  }

  // 从当前到期日倒推连续的已付周期。升级单包含已抵扣的旧价值，
  // 因此再次升级时只折算新周期，不能把旧订单再抵扣一次。
  remainingCredit (ownerUuid, current, now) {
    const orders = this.db.db.prepare(`
      SELECT o.new_expires_at_ms AS end, o.duration_ms AS duration,
             o.price_cents + COALESCE(u.credit_cents, 0) AS value
      FROM subscription_orders o LEFT JOIN subscription_upgrades u ON u.order_id = o.id
      WHERE o.owner_uuid = ? AND o.plan_id = ? AND o.status = 'paid'
        AND o.new_expires_at_ms > ? AND o.new_expires_at_ms <= ?
      ORDER BY o.new_expires_at_ms DESC, o.rowid DESC
    `).all(ownerUuid, current.planId, now, current.expiresAtMs)
    let end = current.expiresAtMs
    let credit = 0
    for (const order of orders) {
      if (end <= now) break
      if (order.end !== end || order.duration <= 0) continue
      const unused = Math.min(order.duration, end - now)
      credit += Number(BigInt(order.value) * BigInt(unused) / BigInt(order.duration))
      end -= order.duration
    }
    if (end > now) throw new Error('无法核实原套餐剩余价值，请联系管理员核对订单。')
    return credit
  }

  quote (payer, ownerUuid, planId, now = this.networkTime.assertTrusted()) {
    const plan = this.getPlan(planId)
    if (plan?.paused) throw new Error('该套餐暂未开放购买、续费或升级。')
    if (!plan || plan.inquiryOnly || plan.id === 'personal_free' || !plan.visible || !plan.priceCents || !plan.quotaSlots) throw new Error('这个套餐当前不可购买。')
    const scope = this.ownerScope(ownerUuid)
    if (plan.scope !== scope) throw new Error('套餐与仓库类型不匹配。')
    if (scope === 'personal') {
      if (ownerUuid !== payer.uuid || !this.db.hasPersonalWarehouse(payer.uuid)) throw new Error('只能为自己的个人仓库购买套餐。')
    } else {
      const warehouse = this.db.getCustomWarehouse(ownerUuid.slice(6))
      if (!warehouse) throw new Error('找不到组织仓库。')
      if (!this.db.isCustomWarehouseAdmin(warehouse.name, payer.uuid)) throw new Error('只有仓库管理员可以购买或续费。')
    }
    const current = this.db.db.prepare(`
      SELECT plan_id AS planId, expires_at_ms AS expiresAtMs FROM warehouse_subscriptions
      WHERE owner_uuid = ? AND cancelled_at_ms = 0 AND expires_at_ms > ?
    `).get(ownerUuid, now)
    const previousExpiresAtMs = current?.expiresAtMs || now
    const kind = !current ? 'purchase' : current.planId === planId ? 'renew' : 'upgrade'
    let creditCents = 0
    let durationMs = THIRTY_DAYS_MS
    let newExpiresAtMs = previousExpiresAtMs + durationMs
    let grossCents = plan.priceCents
    const override = this.db.getQuotaOverride(ownerUuid)
    if (kind === 'upgrade') {
      const old = this.getPlan(current.planId)
      if (!old || !(plan.tier > old.tier)) throw new Error('当前套餐到期后才能改为低档套餐。')
      if (old.paused) throw new Error('原套餐尚未恢复正式价格，暂时无法升级。')
      if (override) throw new Error('当前使用自定义额度，请先联系管理员恢复套餐额度。')
      if (plan.priceCents <= old.priceCents || plan.quotaSlots <= old.quotaSlots) throw new Error('升级套餐的价格和容量必须高于原套餐，请联系管理员。')
      const remainingMs = previousExpiresAtMs - now
      durationMs = Math.max(remainingMs, THIRTY_DAYS_MS)
      newExpiresAtMs = now + durationMs
      const month = BigInt(THIRTY_DAYS_MS)
      grossCents = Number((BigInt(plan.priceCents) * BigInt(durationMs) + month - 1n) / month)
      const cap = Number(BigInt(old.priceCents) * BigInt(remainingMs) / month)
      creditCents = Math.min(this.remainingCredit(ownerUuid, current, now), cap)
    }
    const priceCents = grossCents - creditCents
    const version = JSON.stringify([ownerUuid, planId, plan.name, plan.quotaSlots, plan.priceCents,
      kind, current?.planId, current?.expiresAtMs, priceCents, creditCents, override?.quotaSlots])
    return {
      kind, plan, previousPlanId: current?.planId || '', previousExpiresAtMs, newExpiresAtMs, durationMs,
      grossCents, creditCents, priceCents, version, overrideQuotaSlots: override?.quotaSlots ?? null,
      balanceCents: this.getWallet(payer.uuid).balanceCents
    }
  }

  purchase (payer, ownerUuid, planId, expectedVersion) {
    return this.db.transaction(() => {
      const now = this.networkTime.assertTrusted()
      const quote = this.quote(payer, ownerUuid, planId, now)
      if (expectedVersion !== undefined && quote.version !== expectedVersion) throw new Error('套餐或应付金额已变化，请刷新后重新确认。')
      const { plan, previousExpiresAtMs, newExpiresAtMs, durationMs, priceCents, kind, creditCents } = quote
      const orderId = crypto.randomUUID()
      this.adjustBalanceInTransaction(payer.uuid, payer.username, -priceCents, {
        type: 'subscription_purchase',
        referenceType: 'subscription_order',
        referenceId: orderId,
        message: `${ownerUuid}:${plan.id}`,
        now
      })
      this.db.db.prepare(`
        INSERT INTO subscription_orders (
          id, owner_uuid, plan_id, payer_uuid, payer_username, price_cents,
          duration_ms, previous_expires_at_ms, new_expires_at_ms,
          plan_name_snapshot, quota_slots_snapshot, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(orderId, ownerUuid, plan.id, payer.uuid, payer.username, priceCents,
        durationMs, previousExpiresAtMs, newExpiresAtMs, plan.name, plan.quotaSlots, now)
      if (kind === 'upgrade') {
        this.db.db.prepare('INSERT INTO subscription_upgrades (order_id, previous_plan_id, credit_cents) VALUES (?, ?, ?)')
          .run(orderId, quote.previousPlanId, creditCents)
      }
      this.db.db.prepare(`
        INSERT INTO warehouse_subscriptions (owner_uuid, plan_id, expires_at_ms, cancelled_at_ms, updated_at_ms, updated_at)
        VALUES (?, ?, ?, 0, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(owner_uuid) DO UPDATE SET
          plan_id = excluded.plan_id,
          expires_at_ms = excluded.expires_at_ms,
          cancelled_at_ms = 0,
          updated_at_ms = excluded.updated_at_ms,
          updated_at = CURRENT_TIMESTAMP
      `).run(ownerUuid, plan.id, newExpiresAtMs, now)
      return {
        orderId,
        ownerUuid,
        plan,
        kind,
        creditCents,
        priceCents,
        newExpiresAtMs,
        wallet: this.getWallet(payer.uuid, payer.username),
        entitlement: this.getOwnerEntitlement(ownerUuid, now)
      }
    })
  }

  cancelSubscription (ownerUuid, admin) {
    const now = this.networkTime.trusted ? this.networkTime.now() : Date.now()
    return this.db.transaction(() => {
      const current = this.db.db.prepare(`
        SELECT plan_id AS planId, expires_at_ms AS expiresAtMs, cancelled_at_ms AS cancelledAtMs
        FROM warehouse_subscriptions WHERE owner_uuid = ?
      `).get(ownerUuid)
      if (!current || Number(current.cancelledAtMs) || Number(current.expiresAtMs) <= now) throw new Error('这个仓库当前没有生效中的付费订阅。')
      this.db.db.prepare(`
        UPDATE warehouse_subscriptions
        SET expires_at_ms = ?, cancelled_at_ms = ?, updated_at_ms = ?, updated_at = CURRENT_TIMESTAMP
        WHERE owner_uuid = ?
      `).run(now, now, now, ownerUuid)
      this.db.db.prepare(`
        INSERT INTO subscription_cancellations (
          owner_uuid, plan_id, previous_expires_at_ms, admin_uuid, admin_username, created_at_ms
        ) VALUES (?, ?, ?, ?, ?, ?)
      `).run(ownerUuid, current.planId, current.expiresAtMs, admin.uuid || '', admin.username || '', now)
      return this.getOwnerEntitlement(ownerUuid, now)
    })
  }

  restorePlanQuota (ownerUuid) {
    this.db.clearQuotaSlots(ownerUuid)
    return this.getOwnerEntitlement(ownerUuid)
  }

  createOrganization (user, name) {
    const clean = String(name || '').trim()
    if (!clean) throw new Error('组织仓库名不能为空。')
    if (/\s/.test(clean)) throw new Error('组织仓库名不能包含空格。')
    if ([...clean].length > 15) throw new Error('组织仓库名最多 15 个字。')
    if (this.db.getCustomWarehouse(clean)) throw new Error(`仓库名已存在：${clean}`)
    const max = Number(this.getSettings().maxCustomWarehousesPerPlayer)
    const count = this.db.countWarehousesCreatedBy(user.uuid)
    if (max >= 0 && count >= max) throw new Error(`网页自助创建上限为每人 ${max} 个组织仓库。`)
    this.db.createCustomWarehouse(clean, user.uuid, user.username)
    return this.db.getCustomWarehouse(clean)
  }

  mySubscriptionData (user) {
    this.ensureWallet(user.uuid, user.username)
    const personalOwnerUuid = this.db.hasPersonalWarehouse(user.uuid) ? user.uuid : ''
    const organizations = this.db.listCustomWarehousesForPlayer(user.uuid)
      .filter(row => row.role === 'admin')
      .map(row => ({ ...row, ownerUuid: `vault:${row.nameLower}`, entitlement: this.getOwnerEntitlement(`vault:${row.nameLower}`) }))
    const permittedOwners = new Set([user.uuid, ...organizations.map(row => row.ownerUuid)])
    const ownerEntitlements = {}
    for (const owner of this.db.listWebOwnersForUser(user)) ownerEntitlements[owner.ownerUuid] = this.getOwnerEntitlement(owner.ownerUuid)
    const orders = this.db.db.prepare(`
      SELECT id, owner_uuid AS ownerUuid, plan_id AS planId, payer_uuid AS payerUuid,
             payer_username AS payerUsername, price_cents AS priceCents,
             duration_ms AS durationMs, previous_expires_at_ms AS previousExpiresAtMs,
             new_expires_at_ms AS newExpiresAtMs, plan_name_snapshot AS planName,
             quota_slots_snapshot AS quotaSlots, status, created_at_ms AS createdAtMs, credit_cents AS creditCents
      FROM subscription_orders LEFT JOIN subscription_upgrades ON order_id = subscription_orders.id
      WHERE payer_uuid = ? OR owner_uuid IN (${[...permittedOwners].map(() => '?').join(',')})
      ORDER BY created_at_ms DESC LIMIT 200
    `).all(user.uuid, ...permittedOwners)
    return {
      wallet: this.getWallet(user.uuid, user.username),
      plans: this.listPlans({ visibleOnly: true }),
      personal: personalOwnerUuid ? this.getOwnerEntitlement(personalOwnerUuid) : null,
      organizations,
      ownerEntitlements,
      canCreateOrganization: this.db.countWarehousesCreatedBy(user.uuid) < Number(this.getSettings().maxCustomWarehousesPerPlayer),
      organizationLimit: Number(this.getSettings().maxCustomWarehousesPerPlayer),
      orders: orders.map(row => ({ ...row, price: this.formatCents(row.priceCents) })),
      time: this.networkTime.status()
    }
  }

  listAdminUsers (query = '') {
    const q = String(query || '').trim().toLowerCase()
    return this.db.db.prepare(`
      SELECT p.uuid, p.username, p.last_seen_at AS lastSeenAt,
             COALESCE(w.balance_cents, 0) AS balanceCents,
             CASE WHEN pw.owner_uuid IS NULL THEN 0 ELSE 1 END AS hasPersonalWarehouse
      FROM players p
      LEFT JOIN wallet_accounts w ON w.player_uuid = p.uuid
      LEFT JOIN personal_warehouses pw ON pw.owner_uuid = p.uuid
      WHERE pw.owner_uuid IS NOT NULL
      ORDER BY p.username COLLATE NOCASE ASC
    `).all().filter(row => !q || row.username.toLowerCase().includes(q) || row.uuid.toLowerCase().includes(q)).map(row => ({
      ...row,
      balanceCents: Number(row.balanceCents),
      balance: this.formatCents(row.balanceCents),
      hasPersonalWarehouse: Boolean(row.hasPersonalWarehouse),
      personal: row.hasPersonalWarehouse ? this.getOwnerEntitlement(row.uuid) : null
    }))
  }

  adminUserDetail (playerUuid) {
    const player = this.db.db.prepare('SELECT uuid, username, last_seen_at AS lastSeenAt FROM players WHERE uuid = ?').get(playerUuid)
    if (!player) throw new Error('找不到玩家。')
    this.ensureWallet(player.uuid, player.username)
    const organizations = this.db.listCustomWarehousesForPlayer(player.uuid)
      .filter(row => row.role === 'admin')
      .map(row => ({ ...row, ownerUuid: `vault:${row.nameLower}`, entitlement: this.getOwnerEntitlement(`vault:${row.nameLower}`) }))
    const ledger = this.db.db.prepare(`
      SELECT id, type, amount_cents AS amountCents, balance_before_cents AS balanceBeforeCents,
             balance_after_cents AS balanceAfterCents, reference_type AS referenceType,
             reference_id AS referenceId, admin_username AS adminUsername, message,
             created_at_ms AS createdAtMs
      FROM wallet_ledger WHERE player_uuid = ? ORDER BY id DESC LIMIT 200
    `).all(player.uuid)
    const orders = this.db.db.prepare(`
      SELECT id, owner_uuid AS ownerUuid, plan_id AS planId, payer_username AS payerUsername,
             price_cents AS priceCents, new_expires_at_ms AS newExpiresAtMs,
             plan_name_snapshot AS planName, quota_slots_snapshot AS quotaSlots,
             status, created_at_ms AS createdAtMs
      FROM subscription_orders WHERE payer_uuid = ? ORDER BY created_at_ms DESC LIMIT 200
    `).all(player.uuid)
    return {
      player,
      wallet: this.getWallet(player.uuid, player.username),
      personal: this.db.hasPersonalWarehouse(player.uuid) ? this.getOwnerEntitlement(player.uuid) : null,
      organizations,
      ledger,
      orders
    }
  }

  formatCents (value) {
    return (Number(value || 0) / 100).toFixed(2)
  }
}

module.exports = SubscriptionManager
