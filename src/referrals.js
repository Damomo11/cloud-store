const { randomInt } = require('node:crypto')

const CODE_LENGTH = 6
const CODE_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ'
const PAGE_SIZE = 10
const REWARD_SLOTS = 270
const REWARD_DAYS = 30
const REWARD_MS = REWARD_DAYS * 24 * 60 * 60 * 1000

function pagination (total, requestedPage) {
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE))
  const pageNumber = Number(requestedPage)
  const page = Number.isSafeInteger(pageNumber) && pageNumber > 0 ? Math.min(pageNumber, totalPages) : 1
  return { page, pageSize: PAGE_SIZE, total, totalPages }
}

class Referrals {
  constructor (store) {
    this.store = store
    this.db = store.db
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS referral_codes (
        code TEXT PRIMARY KEY,
        owner_uuid TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_referral_code_owner ON referral_codes(owner_uuid);

      CREATE TABLE IF NOT EXISTS referrals (
        invitee_uuid TEXT PRIMARY KEY,
        inviter_uuid TEXT NOT NULL,
        bound_at_ms INTEGER NOT NULL,
        deposited_at_ms INTEGER,
        withdrawn_at_ms INTEGER,
        CHECK (invitee_uuid <> inviter_uuid)
      );
      CREATE INDEX IF NOT EXISTS idx_referral_inviter ON referrals(inviter_uuid, bound_at_ms DESC);
    `)
  }

  codeFor (playerUuid) {
    const find = this.db.prepare('SELECT code FROM referral_codes WHERE owner_uuid = ? ORDER BY rowid LIMIT 1')
    const existing = find.get(playerUuid)
    if (existing) return existing.code
    return this.db.transaction(() => {
      const existing = find.get(playerUuid)
      if (existing) return existing.code
      const insert = this.db.prepare('INSERT INTO referral_codes (code, owner_uuid) VALUES (?, ?) ON CONFLICT(code) DO NOTHING')
      for (let attempt = 0; attempt < 30; attempt++) {
        let code = ''
        for (let index = 0; index < CODE_LENGTH; index++) code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]
        if (insert.run(code, playerUuid).changes) return code
      }
      throw new Error('暂时无法生成邀请码，请稍后重试。')
    }).immediate()
  }

  bind (playerUuid, input) {
    const code = typeof input === 'string' ? input.trim() : ''
    if (!/^[A-Za-z0-9]{6}$/.test(code)) throw new Error('请输入 6 位邀请码。')
    this.db.transaction(() => {
      const inviteeUuid = this.store.canonicalPlayerUuid(playerUuid)
      const owner = this.db.prepare('SELECT owner_uuid AS uuid FROM referral_codes WHERE code = ?').get(code.toUpperCase())
      if (!owner) throw new Error('邀请码不存在，请核对后重试。')
      if (owner.uuid === inviteeUuid) throw new Error('不能填写自己的邀请码。')
      const result = this.db.prepare(`
        INSERT INTO referrals (invitee_uuid, inviter_uuid, bound_at_ms)
        VALUES (?, ?, ?) ON CONFLICT(invitee_uuid) DO NOTHING
      `).run(inviteeUuid, owner.uuid, Date.now())
      if (!result.changes) {
        const bound = this.db.prepare('SELECT inviter_uuid AS uuid FROM referrals WHERE invitee_uuid = ?').get(inviteeUuid)
        if (bound?.uuid !== owner.uuid) throw new Error('已绑定邀请码，每位玩家只能绑定一次。')
      }
    }).immediate()
  }

  recordActivity (playerUuid, type, items, now = Date.now()) {
    if (!playerUuid || !items.some(item => Number(item.amount) > 0)) return
    const uuid = this.store.canonicalPlayerUuid(playerUuid)
    const column = type === 'deposit' ? 'deposited_at_ms' : 'withdrawn_at_ms'
    this.db.prepare(`
      UPDATE referrals SET ${column} = ?
      WHERE invitee_uuid = ? AND ${column} IS NULL AND bound_at_ms <= ?
    `).run(now, uuid, now)
  }

  bonusSlots (playerUuid, now = Date.now()) {
    const { count } = this.db.prepare(`
      SELECT COUNT(*) AS count FROM referrals
      WHERE inviter_uuid = ? AND MAX(deposited_at_ms, withdrawn_at_ms) > ?
        AND MAX(deposited_at_ms, withdrawn_at_ms) <= ?
    `).get(playerUuid, now - REWARD_MS, now)
    return count * REWARD_SLOTS
  }

  dataFor (player, now = Date.now(), requestedPage = 1) {
    const uuid = this.store.canonicalPlayerUuid(player.uuid)
    return { code: this.codeFor(uuid), ...this.recordsFor(uuid, now, requestedPage) }
  }

  adminData ({ uuid, q, sort, page }, now = Date.now()) {
    if (uuid) {
      const player = this.db.prepare('SELECT uuid, username FROM players WHERE uuid = ?').get(uuid)
      if (!player) throw Object.assign(new Error('找不到该玩家。'), { status: 404 })
      return { player, ...this.recordsFor(uuid, now, page, true) }
    }

    const summary = this.db.prepare(`
      SELECT COUNT(DISTINCT inviter_uuid) AS inviters, COUNT(*) AS bound,
        COUNT(completed) AS completed,
        COUNT(*) FILTER (WHERE completed > ? AND completed <= ?) AS active
      FROM (SELECT inviter_uuid, MAX(deposited_at_ms, withdrawn_at_ms) AS completed FROM referrals)
    `).get(now - REWARD_MS, now)
    const search = String(q || '').trim().toLowerCase()
    const filter = 'instr(lower(username), @search) OR instr(lower(uuid), @search)'
    const { total } = this.db.prepare(`SELECT COUNT(*) AS total FROM players WHERE ${filter}`).get({ search })
    const paging = pagination(total, page)
    const metric = sort === 'completed' ? 'completed' : 'bound'
    // 先算全服名次再筛选。相同人数并列，翻页顺序由另一项人数、名称和 UUID 确定。
    const rows = this.db.prepare(`
      WITH counts AS (
        SELECT inviter_uuid, COUNT(*) AS bound,
          COUNT(MAX(deposited_at_ms, withdrawn_at_ms)) AS completed,
          COUNT(*) FILTER (WHERE MAX(deposited_at_ms, withdrawn_at_ms) > @start
            AND MAX(deposited_at_ms, withdrawn_at_ms) <= @now) * @slots AS bonusSlots
        FROM referrals GROUP BY inviter_uuid
      ), totals AS (
        SELECT p.uuid, p.username, COALESCE(c.bound, 0) AS bound,
          COALESCE(c.completed, 0) AS completed, COALESCE(c.bonusSlots, 0) AS bonusSlots
        FROM players p LEFT JOIN counts c ON c.inviter_uuid = p.uuid
      ), ranked AS (
        SELECT *, RANK() OVER (ORDER BY ${metric} DESC) AS rank FROM totals
      )
      SELECT * FROM ranked WHERE ${filter}
      ORDER BY rank, completed DESC, bound DESC, username COLLATE NOCASE, uuid
      LIMIT @limit OFFSET @offset
    `).all({ search, start: now - REWARD_MS, now, slots: REWARD_SLOTS, limit: PAGE_SIZE, offset: (paging.page - 1) * PAGE_SIZE })
    return { summary, rows, ...paging }
  }

  recordsFor (uuid, now, requestedPage, includePlayerIds = false) {
    const incoming = this.db.prepare(`
      SELECT ${includePlayerIds ? 'r.inviter_uuid AS uuid,' : ''} p.username, r.bound_at_ms AS boundAtMs, r.deposited_at_ms AS depositedAtMs, r.withdrawn_at_ms AS withdrawnAtMs
      FROM referrals r LEFT JOIN players p ON p.uuid = r.inviter_uuid
      WHERE r.invitee_uuid = ?
    `).get(uuid)
    const { total } = this.db.prepare('SELECT COUNT(*) AS total FROM referrals WHERE inviter_uuid = ?').get(uuid)
    const paging = pagination(total, requestedPage)
    const outgoing = this.db.prepare(`
      SELECT ${includePlayerIds ? 'r.invitee_uuid AS uuid,' : ''} p.username, r.bound_at_ms AS boundAtMs, r.deposited_at_ms AS depositedAtMs, r.withdrawn_at_ms AS withdrawnAtMs
      FROM referrals r LEFT JOIN players p ON p.uuid = r.invitee_uuid
      WHERE r.inviter_uuid = ? ORDER BY r.bound_at_ms DESC, r.invitee_uuid
      LIMIT ? OFFSET ?
    `).all(uuid, PAGE_SIZE, (paging.page - 1) * PAGE_SIZE)
    const status = row => {
      const completedAtMs = row.depositedAtMs !== null && row.withdrawnAtMs !== null
        ? Math.max(row.depositedAtMs, row.withdrawnAtMs)
        : null
      const expiresAtMs = completedAtMs === null ? null : completedAtMs + REWARD_MS
      return {
        ...row,
        completedAtMs,
        expiresAtMs,
        status: completedAtMs === null ? 'pending' : (expiresAtMs > now ? 'active' : 'expired')
      }
    }
    return {
      incoming: incoming ? status(incoming) : null,
      outgoing: outgoing.map(status),
      ...paging,
      rewardSlots: REWARD_SLOTS,
      rewardDays: REWARD_DAYS,
      bonusSlots: this.bonusSlots(uuid, now)
    }
  }

  mergePlayer (primaryUuid, secondaryUuid) {
    // 保留已经发给别人的旧邀请码。合并后两个邀请码都解析到同一个玩家。
    this.db.prepare('UPDATE referral_codes SET owner_uuid = ? WHERE owner_uuid = ?').run(primaryUuid, secondaryUuid)
    this.db.prepare(`
      DELETE FROM referrals WHERE (invitee_uuid = ? AND inviter_uuid = ?) OR (invitee_uuid = ? AND inviter_uuid = ?)
    `).run(primaryUuid, secondaryUuid, secondaryUuid, primaryUuid)
    this.db.prepare(`
      DELETE FROM referrals WHERE invitee_uuid = ? AND EXISTS (SELECT 1 FROM referrals WHERE invitee_uuid = ?)
    `).run(secondaryUuid, primaryUuid)
    this.db.prepare('UPDATE referrals SET invitee_uuid = ? WHERE invitee_uuid = ?').run(primaryUuid, secondaryUuid)
    this.db.prepare('UPDATE referrals SET inviter_uuid = ? WHERE inviter_uuid = ?').run(primaryUuid, secondaryUuid)
  }
}

module.exports = Referrals
