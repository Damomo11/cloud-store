const DAY = 86400000

function dateBoundary (input) {
  if (!input) return null
  const time = Date.parse(input + 'T00:00:00+08:00')
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input) || !Number.isFinite(time) ||
      new Date(time + 8 * 3600000).toISOString().slice(0, 10) !== input) throw new Error('日期格式不正确。')
  return time
}

function paged (db, options, params, source, columns, order, aggregates = '') {
  const pageSize = [10, 20, 50].includes(Number(options.pageSize)) ? Number(options.pageSize) : 10
  const { total, ...summary } = db.prepare('SELECT COUNT(*) AS total ' + aggregates + ' ' + source).get(params)
  const totalPages = Math.max(1, Math.ceil(total / pageSize))
  const page = Math.min(totalPages, Math.max(1, Math.trunc(Number(options.page)) || 1))
  const rows = db.prepare(`SELECT ${columns} ${source} ORDER BY ${order} LIMIT @limit OFFSET @offset`)
    .all({ ...params, limit: pageSize, offset: (page - 1) * pageSize })
  return { rows, page, pageSize, total, totalPages, summary }
}

// Activity is a personal warehouse ledger event, independent of login and subscription.
const activity = `(SELECT unixepoch(t.created_at) * 1000 FROM transactions t
  WHERE t.player_uuid = p.uuid AND t.type IN ('deposit','withdraw') AND t.status IN ('ok','partial')
  ORDER BY t.created_at DESC, t.id DESC LIMIT 1)`
const lastPayment = `(SELECT created_at_ms FROM wallet_ledger l
  WHERE l.player_uuid = p.uuid AND l.type = 'server_payment' ORDER BY created_at_ms DESC, id DESC LIMIT 1)`

class AdminAccounts {
  constructor (subscriptions, usedSlots) {
    this.manager = subscriptions
    this.db = subscriptions.db.db
    this.usedSlots = usedSlots
    this.warehouses = new Map()
    this.trusted = subscriptions.networkTime.trusted
    this.now = this.trusted ? subscriptions.networkTime.now() : Date.now()
  }

  warehouse (uuid) {
    if (this.warehouses.has(uuid)) return this.warehouses.get(uuid)
    const entitlement = this.manager.getOwnerEntitlement(uuid)
    if (entitlement.status === 'system') return null
    const { status, plan, expiresAtMs, quotaMode, quotaSlots, referralBonusSlots } = entitlement
    const details = {
      status, name: plan?.name || '未订阅', expiresAtMs, quotaMode, quotaSlots,
      bonus: referralBonusSlots || 0, used: this.usedSlots(uuid)
    }
    this.warehouses.set(uuid, details)
    return details
  }

  players (options) {
    const params = {
      q: String(options.q || '').trim().toLowerCase(),
      // Match getOwnerEntitlement's grace period while network time is untrusted.
      clock: this.trusted ? this.now : 0, recent: this.now - 30 * DAY
    }
    const filters = {
      paid: "planState = 'paid'", free: "planState = 'free'", expired: "planState = 'expired'",
      cancelled: "planState = 'cancelled'", none: "planState = 'none'",
      soon: "planState = 'paid' AND expires_at_ms BETWEEN @now AND @soon"
    }
    if (options.plan === 'soon') Object.assign(params, { now: this.now, soon: this.now + 7 * DAY })
    const usage = {
      recent: 'lastUse >= @recent', idle: '(lastUse IS NULL OR lastUse < @recent)',
      stored: 'EXISTS (SELECT 1 FROM balances WHERE owner_uuid = accounts.uuid AND amount > 0)'
    }
    const sorts = {
      name: 'username COLLATE NOCASE', payment: 'lastPayment DESC', use: 'lastUse DESC',
      balance: 'balanceCents DESC', expiry: "CASE WHEN planState = 'paid' THEN expires_at_ms END ASC NULLS LAST"
    }
    const source = `
      FROM (
        SELECT p.uuid, p.username, COALESCE(w.balance_cents, 0) AS balanceCents,
          ${activity} AS lastUse, ${lastPayment} AS lastPayment, s.expires_at_ms,
          CASE WHEN pw.owner_uuid IS NULL THEN 'none' WHEN s.owner_uuid IS NULL THEN 'free'
            WHEN s.cancelled_at_ms > 0 THEN 'cancelled'
            WHEN s.expires_at_ms > @clock THEN 'paid' ELSE 'expired' END AS planState
        FROM players p LEFT JOIN wallet_accounts w ON w.player_uuid = p.uuid
        LEFT JOIN personal_warehouses pw ON pw.owner_uuid = p.uuid
        LEFT JOIN warehouse_subscriptions s ON s.owner_uuid = p.uuid
        WHERE (instr(lower(p.username), @q) OR instr(lower(p.uuid), @q))
      ) accounts
      WHERE ${Object.hasOwn(filters, options.plan) ? filters[options.plan] : '1'}
        AND ${Object.hasOwn(usage, options.usage) ? usage[options.usage] : '1'}`
    const order = Object.hasOwn(sorts, options.sort) ? sorts[options.sort] : sorts.use
    const result = paged(this.db, options, params, source, '*', order + ', uuid',
      ", COUNT(*) FILTER (WHERE planState = 'paid') AS paid, COUNT(*) FILTER (WHERE lastUse >= @recent) AS recent, COUNT(lastPayment) AS recharged")
    for (const row of result.rows) row.warehouse = this.warehouse(row.uuid)
    return result
  }

  profile (uuid) {
    const player = this.db.prepare(`
      SELECT p.uuid, p.username, ${activity} AS lastUse, ${lastPayment} AS lastPayment,
        (SELECT COALESCE(SUM(amount_cents), 0) FROM wallet_ledger WHERE player_uuid = p.uuid AND type = 'server_payment') AS totalCents,
        (SELECT COUNT(*) FROM subscription_orders WHERE payer_uuid = p.uuid) AS orderCount
      FROM players p WHERE p.uuid = ?
    `).get(uuid)
    if (!player) throw Object.assign(new Error('找不到玩家。'), { status: 404 })
    player.balanceCents = this.manager.getWallet(uuid).balanceCents
    player.warehouse = this.warehouse(uuid)
    if (player.warehouse?.status === 'free') {
      const prior = this.db.prepare('SELECT cancelled_at_ms FROM warehouse_subscriptions WHERE owner_uuid = ?').get(uuid)
      if (prior) player.planState = prior.cancelled_at_ms ? 'cancelled' : 'expired'
    }
    player.organizations = this.manager.db.listCustomWarehousesForPlayer(uuid)
      .filter(row => row.role === 'admin').map(row => {
        const owner = 'vault:' + row.nameLower
        return { name: row.name, owner, warehouse: this.warehouse(owner) }
      })
    return player
  }

  filterDates (options, conditions, params, field) {
    const start = dateBoundary(options.from)
    const end = dateBoundary(options.to)
    if (start !== null && end !== null && start > end) throw new Error('开始日期不能晚于结束日期。')
    if (start !== null) {
      params.start = start
      conditions.push(field + ' >= @start')
    }
    if (end !== null) {
      params.end = end + DAY
      conditions.push(field + ' < @end')
    }
  }

  storage (options) {
    if (!options.uuid) throw new Error('请先选择玩家。')
    const params = { uuid: options.uuid }
    const conditions = ["player_uuid = @uuid AND type IN ('deposit','withdraw') AND status IN ('ok','partial')"]
    this.filterDates(options, conditions, params, 'unixepoch(created_at) * 1000')
    const result = paged(this.db, options, params, 'FROM transactions WHERE ' + conditions.join(' AND '),
      'unixepoch(created_at) * 1000 AS createdAtMs, type, status, items_json AS items, bot_name AS bot',
      'created_at DESC, id DESC', ", COUNT(*) FILTER (WHERE type = 'deposit') AS deposits")
    for (const row of result.rows) {
      let items
      try { items = JSON.parse(row.items) } catch {}
      row.items = Array.isArray(items) ? items.map(item => ({
        name: item?.displayName || item?.itemId || item?.itemKey || '未知物品', amount: Number(item?.amount || 0)
      })) : []
    }
    return result
  }

  history (options) {
    const orders = options.view === 'orders'
    const ledger = options.view === 'ledger'
    if (ledger && !options.uuid) throw new Error('请先选择玩家。')
    const account = orders ? 'r.payer_uuid' : 'r.player_uuid'
    const name = orders ? 'r.payer_username' : 'r.username'
    const amount = orders ? 'r.price_cents' : 'r.amount_cents'
    const conditions = []
    const params = {}
    if (!orders && !ledger) conditions.push("r.type = 'server_payment'")
    if (options.uuid) {
      conditions.push(account + ' = @uuid')
      params.uuid = options.uuid
    } else if (options.q?.trim()) {
      params.q = options.q.trim().toLowerCase()
      conditions.push(`(instr(lower(${account}), @q) OR instr(lower(${name}), @q) OR instr(lower(p.username), @q)
        ${orders ? 'OR instr(lower(r.owner_uuid), @q) OR instr(lower(r.plan_name_snapshot), @q)' : ''})`)
    }
    this.filterDates(options, conditions, params, 'r.created_at_ms')
    const source = `FROM ${orders ? 'subscription_orders' : 'wallet_ledger'} r
      LEFT JOIN players p ON p.uuid = ${account}
      ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}`
    const columns = `r.id, p.uuid, ${name} AS username, ${amount} AS amountCents, r.created_at_ms AS createdAtMs, ` +
      (orders
        ? 'r.owner_uuid AS owner, r.plan_name_snapshot AS plan, r.new_expires_at_ms AS newExpiry, r.quota_slots_snapshot AS slots, (SELECT credit_cents FROM subscription_upgrades WHERE order_id = r.id) AS creditCents'
        : 'r.balance_after_cents AS balanceAfterCents, r.type, r.reference_id AS reference, r.message, r.admin_username AS admin')
    const result = paged(this.db, options, params, source, columns, 'r.created_at_ms DESC, r.id DESC',
      `, COALESCE(SUM(${amount}), 0) AS amountCents, COUNT(DISTINCT ${account}) AS people`)
    if (orders) {
      for (const row of result.rows) row.warehouse = this.warehouse(row.owner)
    }
    return result
  }

  query (options) {
    const view = options.view || 'players'
    if (!['players', 'payments', 'orders', 'ledger', 'storage'].includes(view)) throw new Error('未知的查询类型。')
    const result = view === 'players' ? this.players(options) : view === 'storage' ? this.storage(options) : this.history(options)
    if (options.uuid) result.profile = this.profile(options.uuid)
    return { ...result, trusted: this.trusted, now: this.now }
  }
}

module.exports = AdminAccounts
