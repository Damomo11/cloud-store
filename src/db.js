const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const { AsyncLocalStorage } = require('node:async_hooks')
const Database = require('better-sqlite3')
const { stableStringify } = require('./utils')
const { compactCraftSnapshots, craftReconciliationKeys } = require('./craft/snapshots')

// 26.3 via 首次部署时刻（2026-11-17 18:37:29 +08:00 = UTC 10:37:29，本地 commit
// 0727790）。items.created_at 早于它的行，metaJson 容器内容数字是 1.21.11
// 目录编码；晚于它的是 26.x 编码。迁移按行时代各用对应目录翻译成全名字符串。
const VIA263_DEPLOY_UTC = '2026-11-17 10:37:29'

// 木桶 id（"x,y,z"）→ 格子账用的整数坐标；不是这个格式就返回 null。
function parseChestId (chestId) {
  const parts = String(chestId || '').split(',')
  if (parts.length !== 3 || parts.some(part => !/^-?\d+$/.test(part))) return null
  const [x, y, z] = parts.map(Number)
  return [x, y, z].every(Number.isSafeInteger) ? { x, y, z } : null
}

const { sameSlotName } = require('./itemUpdateIdentity')
const Referrals = require('./referrals')

class StoreDb {
  constructor (dbPath, config) {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    this.db = new Database(dbPath)
    this.withdrawDispatcher = require('node:crypto').randomUUID()
    this.config = config
    this.momoOwner = config.momoOwner || '__momo__'
    this.catalog = null
    this.catalogMigrationDeferred = false
    this.offlineIdentityMergeDeferred = false
    this.transactionContext = new AsyncLocalStorage()
    try {
      this.init()
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  withdrawRequest (actor, owner, id) {
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id)) throw new Error('取货请求编号无效')
    const row = this.db.prepare('SELECT dispatcher, status, receipt, updated_at FROM withdrawal_requests WHERE actor=? AND owner=? AND request_id=?').get(actor, owner, id)
    if (!row) return { requestId: id, status: 'not_found' }
    const status = row.dispatcher !== this.withdrawDispatcher && row.status === 'queued' ? 'not_started' : row.status
    return { requestId: id, status, receipt: JSON.parse(row.receipt), updatedAt: row.updated_at }
  }

  reserveWithdrawRequest (actor, owner, id, contents) {
    this.withdrawRequest(actor, owner, id)
    return this.db.transaction(() => {
      const insert = this.db.prepare("INSERT INTO withdrawal_requests(actor,owner,request_id,contents,dispatcher,status) VALUES(?,?,?,?,?,'queued') ON CONFLICT DO NOTHING")
      if (insert.run(actor, owner, id, contents, this.withdrawDispatcher).changes) return true
      const row = this.db.prepare('SELECT contents FROM withdrawal_requests WHERE actor=? AND owner=? AND request_id=?').get(actor, owner, id)
      if (row.contents !== contents) throw new Error('同一取货请求编号对应的内容不一致')
      return this.db.prepare("UPDATE withdrawal_requests SET dispatcher=? WHERE actor=? AND owner=? AND request_id=? AND dispatcher<>? AND status='queued'")
        .run(this.withdrawDispatcher, actor, owner, id, this.withdrawDispatcher).changes === 1
    }).immediate()
  }

  beginWithdrawRequest (actor, owner, id) {
    return this.db.prepare("UPDATE withdrawal_requests SET status='running',updated_at=CURRENT_TIMESTAMP WHERE actor=? AND owner=? AND request_id=? AND dispatcher=? AND status='queued'")
      .run(actor, owner, id, this.withdrawDispatcher).changes === 1
  }

  updateWithdrawRequest (actor, owner, id, status, receipt = {}) {
    this.db.prepare('UPDATE withdrawal_requests SET status=?,receipt=?,updated_at=CURRENT_TIMESTAMP WHERE actor=? AND owner=? AND request_id=? AND dispatcher=?')
      .run(status, JSON.stringify(receipt), actor, owner, id, this.withdrawDispatcher)
  }

  init () {
    this.db.pragma('journal_mode = WAL')
    this.db.pragma('foreign_keys = ON')
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS withdrawal_requests (
        actor TEXT NOT NULL, owner TEXT NOT NULL, request_id TEXT NOT NULL, contents TEXT NOT NULL,
        dispatcher TEXT NOT NULL, status TEXT NOT NULL, receipt TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(actor, owner, request_id)
      );
      CREATE TABLE IF NOT EXISTS players (
        uuid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS items (
        item_key TEXT PRIMARY KEY,
        item_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        nbt_json TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '',
        display_name_manual INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS balances (
        owner_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (owner_uuid, item_key),
        FOREIGN KEY (item_key) REFERENCES items(item_key)
      );

      CREATE TABLE IF NOT EXISTS chests (
        chest_id TEXT PRIMARY KEY,
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        block_name TEXT NOT NULL,
        last_seen_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS chest_slots (
        chest_id TEXT NOT NULL,
        slot INTEGER NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL,
        PRIMARY KEY (chest_id, slot),
        FOREIGN KEY (chest_id) REFERENCES chests(chest_id) ON DELETE CASCADE,
        FOREIGN KEY (item_key) REFERENCES items(item_key)
      );

      CREATE TABLE IF NOT EXISTS transactions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        player_uuid TEXT NOT NULL,
        username TEXT NOT NULL,
        items_json TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        deduction_key TEXT NOT NULL DEFAULT '',
        bot_id TEXT NOT NULL DEFAULT '',
        bot_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS admin_users (
        username_lower TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        uuid TEXT,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS player_quotas (
        owner_uuid TEXT PRIMARY KEY,
        quota_slots INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS personal_warehouses (
        owner_uuid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        created_by_uuid TEXT NOT NULL DEFAULT '',
        created_by_username TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS custom_warehouses (
        name_lower TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        creator_uuid TEXT NOT NULL,
        creator_username TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS custom_warehouse_members (
        warehouse_name_lower TEXT NOT NULL,
        player_uuid TEXT NOT NULL,
        username TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        added_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (warehouse_name_lower, player_uuid),
        FOREIGN KEY (warehouse_name_lower) REFERENCES custom_warehouses(name_lower) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS warehouse_feature_settings (
        owner_uuid TEXT PRIMARY KEY,
        quick_shulker_extraction_enabled INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_transactions_owner_id ON transactions (player_uuid, id);

      CREATE TABLE IF NOT EXISTS item_name_overrides (
        short_code TEXT PRIMARY KEY,
        item_key TEXT,
        item_id TEXT,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_item_name_overrides_key ON item_name_overrides(item_key);

      CREATE TABLE IF NOT EXISTS global_item_aliases (
        alias_lower TEXT PRIMARY KEY,
        alias TEXT NOT NULL,
        item_key TEXT NOT NULL,
        category TEXT NOT NULL DEFAULT 'normal',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS player_item_name_overrides (
        player_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (player_uuid, item_key),
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS player_item_aliases (
        player_uuid TEXT NOT NULL,
        alias_lower TEXT NOT NULL,
        alias TEXT NOT NULL,
        item_key TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (player_uuid, alias_lower),
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS player_item_display_names (
        player_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        display_name TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (player_uuid, item_key),
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS player_disabled_global_aliases (
        player_uuid TEXT NOT NULL,
        alias_lower TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (player_uuid, alias_lower),
        FOREIGN KEY (alias_lower) REFERENCES global_item_aliases(alias_lower) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS item_key_aliases (
        short_code TEXT PRIMARY KEY,
        item_key TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS shulker_contents (
        shulker_item_key TEXT NOT NULL,
        contained_item_key TEXT NOT NULL,
        contained_item_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        slot_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (shulker_item_key, contained_item_key),
        FOREIGN KEY (shulker_item_key) REFERENCES items(item_key) ON DELETE CASCADE,
        FOREIGN KEY (contained_item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS web_login_tokens (
        owner_uuid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        token_hash TEXT NOT NULL UNIQUE,
        token_hint TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS web_sessions (
        session_hash TEXT PRIMARY KEY,
        owner_uuid TEXT NOT NULL,
        username TEXT NOT NULL,
        expires_at INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS inventory_mismatches (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        owner_uuid TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL DEFAULT '',
        item_key TEXT NOT NULL,
        item_id TEXT NOT NULL,
        display_name TEXT NOT NULL,
        nbt_json TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '',
        amount INTEGER NOT NULL,
        balance_adjusted INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS active_recovery_tasks (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        type TEXT NOT NULL,
        actor_username TEXT NOT NULL DEFAULT '',
        owner_uuid TEXT NOT NULL DEFAULT '',
        owner_username TEXT NOT NULL DEFAULT '',
        owner_scope TEXT NOT NULL DEFAULT 'personal',
        vault_name TEXT NOT NULL DEFAULT '',
        target_username TEXT NOT NULL DEFAULT '',
        phase TEXT NOT NULL DEFAULT '',
        deduction_key TEXT NOT NULL DEFAULT '',
        items_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS bot_recovery_tasks (
        bot_id TEXT PRIMARY KEY,
        type TEXT NOT NULL,
        actor_username TEXT NOT NULL DEFAULT '',
        owner_uuid TEXT NOT NULL DEFAULT '',
        owner_username TEXT NOT NULL DEFAULT '',
        owner_scope TEXT NOT NULL DEFAULT 'personal',
        vault_name TEXT NOT NULL DEFAULT '',
        target_username TEXT NOT NULL DEFAULT '',
        phase TEXT NOT NULL DEFAULT '',
        deduction_key TEXT NOT NULL DEFAULT '',
        items_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS packing_inventory_handoffs (
        bot_id TEXT PRIMARY KEY,
        operation_id TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS shulker_repack_recovery (
        bot_id TEXT PRIMARY KEY,
        state TEXT NOT NULL DEFAULT 'prepared',
        owner_uuid TEXT NOT NULL,
        owner_username TEXT NOT NULL DEFAULT '',
        old_box_item_key TEXT NOT NULL,
        source_chest_id TEXT NOT NULL DEFAULT '',
        target_item_json TEXT NOT NULL,
        before_amount INTEGER NOT NULL,
        requested_amount INTEGER NOT NULL,
        new_box_item_json TEXT NOT NULL DEFAULT '',
        extracted_items_json TEXT NOT NULL DEFAULT '[]',
        reservation_context_json TEXT NOT NULL DEFAULT '{}',
        message TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS inventory_reservations (
        reservation_id TEXT NOT NULL,
        owner_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (reservation_id, owner_uuid, item_key),
        FOREIGN KEY (item_key) REFERENCES items(item_key) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS accounted_residuals (
        bot_id TEXT NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (bot_id, item_key)
      );

      CREATE TABLE IF NOT EXISTS bot_accounts (
        id TEXT PRIMARY KEY,
        username TEXT NOT NULL UNIQUE,
        bot_name TEXT NOT NULL UNIQUE,
        profiles_folder TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS command_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        command_text TEXT NOT NULL,
        channel TEXT NOT NULL,
        receiver_bot_id TEXT NOT NULL DEFAULT '',
        receiver_bot_name TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS command_log_replies (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        command_log_id INTEGER NOT NULL,
        target_username TEXT NOT NULL DEFAULT '',
        channel TEXT NOT NULL DEFAULT 'private',
        bot_id TEXT NOT NULL DEFAULT '',
        bot_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (command_log_id) REFERENCES command_logs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS subscription_settings (
        key TEXT PRIMARY KEY,
        value_json TEXT NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS subscription_plans (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        quota_slots INTEGER NOT NULL,
        price_cents INTEGER NOT NULL,
        features_json TEXT NOT NULL DEFAULT '[]',
        visible INTEGER NOT NULL DEFAULT 1,
        sort_order INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS wallet_accounts (
        player_uuid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        balance_cents INTEGER NOT NULL DEFAULT 0 CHECK (balance_cents >= 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS wallet_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        player_uuid TEXT NOT NULL,
        username TEXT NOT NULL,
        type TEXT NOT NULL,
        amount_cents INTEGER NOT NULL,
        balance_before_cents INTEGER NOT NULL,
        balance_after_cents INTEGER NOT NULL,
        reference_type TEXT NOT NULL DEFAULT '',
        reference_id TEXT NOT NULL DEFAULT '',
        admin_uuid TEXT NOT NULL DEFAULT '',
        admin_username TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS warehouse_subscriptions (
        owner_uuid TEXT PRIMARY KEY,
        plan_id TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        cancelled_at_ms INTEGER NOT NULL DEFAULT 0,
        updated_at_ms INTEGER NOT NULL,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        FOREIGN KEY (plan_id) REFERENCES subscription_plans(id)
      );

      CREATE TABLE IF NOT EXISTS subscription_orders (
        id TEXT PRIMARY KEY,
        owner_uuid TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        payer_uuid TEXT NOT NULL,
        payer_username TEXT NOT NULL,
        price_cents INTEGER NOT NULL,
        duration_ms INTEGER NOT NULL,
        previous_expires_at_ms INTEGER NOT NULL,
        new_expires_at_ms INTEGER NOT NULL,
        plan_name_snapshot TEXT NOT NULL,
        quota_slots_snapshot INTEGER NOT NULL,
        status TEXT NOT NULL DEFAULT 'paid',
        created_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS subscription_upgrades (
        order_id TEXT PRIMARY KEY REFERENCES subscription_orders(id) ON DELETE CASCADE,
        previous_plan_id TEXT NOT NULL,
        credit_cents INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscription_cancellations (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner_uuid TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        previous_expires_at_ms INTEGER NOT NULL,
        admin_uuid TEXT NOT NULL DEFAULT '',
        admin_username TEXT NOT NULL DEFAULT '',
        created_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS auto_registration_daily (
        day_key TEXT PRIMARY KEY,
        registration_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS unrecognized_payment_logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        bot_name TEXT NOT NULL DEFAULT '',
        message TEXT NOT NULL,
        created_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE TABLE IF NOT EXISTS wallet_identity_conflicts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT NOT NULL,
        ghost_uuid TEXT NOT NULL,
        real_uuid TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'open',
        created_at_ms INTEGER NOT NULL,
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      -- 格子级账本（新格式）。一行 = 某个木桶格里归一个主人所有的物品，x/y/z 是木桶方块在世界里的坐标。
      -- 一格只有一个主人，空格不记行；chest_id 由坐标算出，和 chests / chest_slots 同格式。
      CREATE TABLE IF NOT EXISTS bot_storage_movements (
        bot_id TEXT NOT NULL, item_key TEXT NOT NULL, amount INTEGER NOT NULL, PRIMARY KEY(bot_id, item_key)
      );
      CREATE TABLE IF NOT EXISTS slot_ledger (
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        slot INTEGER NOT NULL,
        owner_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        chest_id TEXT GENERATED ALWAYS AS (x || ',' || y || ',' || z) VIRTUAL,
        PRIMARY KEY (x, y, z, slot),
        FOREIGN KEY (item_key) REFERENCES items(item_key)
      );

      -- 格子级账本的「临时账」：还定不了主人的格子先放这里，确认后再转入 slot_ledger。
      -- reason：empty = 空槽位；disputed = 这种物品账本上有多个主人，分不清是谁的；
      --        unowned = 实物有、账本上没人记。candidate_json = 候选主人及其账面数量。
      CREATE TABLE IF NOT EXISTS slot_ledger_temp (
        x INTEGER NOT NULL,
        y INTEGER NOT NULL,
        z INTEGER NOT NULL,
        slot INTEGER NOT NULL,
        item_key TEXT NOT NULL DEFAULT '',
        amount INTEGER NOT NULL DEFAULT 0 CHECK (amount >= 0),
        reason TEXT NOT NULL CHECK (reason IN ('empty', 'disputed', 'unowned')),
        candidate_json TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        chest_id TEXT GENERATED ALWAYS AS (x || ',' || y || ',' || z) VIRTUAL,
        PRIMARY KEY (x, y, z, slot)
      );

      -- 无着账：账上有、但不指着某个格子（管理员手工加减的数量、还没落到具体格子的账）。
      -- balances 从这里起不再是手写的账，而是「格子账 + 无着账」的自动汇总：
      -- 下面的触发器在格子账/无着账每次变动时同步加减 balances，读账本的旧代码不用改。
      CREATE TABLE IF NOT EXISTS slot_ledger_unlocated (
        owner_uuid TEXT NOT NULL,
        item_key TEXT NOT NULL,
        amount INTEGER NOT NULL CHECK (amount > 0),
        updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (owner_uuid, item_key),
        FOREIGN KEY (item_key) REFERENCES items(item_key)
      );

      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_ins AFTER INSERT ON slot_ledger BEGIN
        INSERT INTO balances (owner_uuid, item_key, amount)
        VALUES (NEW.owner_uuid, NEW.item_key, NEW.amount)
        ON CONFLICT(owner_uuid, item_key) DO UPDATE SET amount = amount + excluded.amount;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_del AFTER DELETE ON slot_ledger BEGIN
        UPDATE balances SET amount = amount - OLD.amount
        WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key;
        DELETE FROM balances WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key AND amount <= 0;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_upd AFTER UPDATE OF owner_uuid, item_key, amount ON slot_ledger BEGIN
        UPDATE balances SET amount = amount - OLD.amount
        WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key;
        DELETE FROM balances WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key AND amount <= 0;
        INSERT INTO balances (owner_uuid, item_key, amount)
        VALUES (NEW.owner_uuid, NEW.item_key, NEW.amount)
        ON CONFLICT(owner_uuid, item_key) DO UPDATE SET amount = amount + excluded.amount;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_unlocated_ins AFTER INSERT ON slot_ledger_unlocated BEGIN
        INSERT INTO balances (owner_uuid, item_key, amount)
        VALUES (NEW.owner_uuid, NEW.item_key, NEW.amount)
        ON CONFLICT(owner_uuid, item_key) DO UPDATE SET amount = amount + excluded.amount;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_unlocated_del AFTER DELETE ON slot_ledger_unlocated BEGIN
        UPDATE balances SET amount = amount - OLD.amount
        WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key;
        DELETE FROM balances WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key AND amount <= 0;
      END;
      CREATE TRIGGER IF NOT EXISTS trg_slot_ledger_unlocated_upd AFTER UPDATE ON slot_ledger_unlocated BEGIN
        UPDATE balances SET amount = amount - OLD.amount
        WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key;
        DELETE FROM balances WHERE owner_uuid = OLD.owner_uuid AND item_key = OLD.item_key AND amount <= 0;
        INSERT INTO balances (owner_uuid, item_key, amount)
        VALUES (NEW.owner_uuid, NEW.item_key, NEW.amount)
        ON CONFLICT(owner_uuid, item_key) DO UPDATE SET amount = amount + excluded.amount;
      END;

      -- 未确认的实物操作先落盘；只有可靠整桶回读后才显式清除，重启不能丢掉证据。
      CREATE TABLE IF NOT EXISTS slot_ledger_pending (
        chest_id TEXT NOT NULL,
        bot_id TEXT NOT NULL DEFAULT '',
        context_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (chest_id, bot_id)
      );
      CREATE TABLE IF NOT EXISTS slot_ledger_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        cutover_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
      );

      CREATE INDEX IF NOT EXISTS idx_items_item_id ON items(item_id);
      CREATE INDEX IF NOT EXISTS idx_balances_item_key ON balances(item_key);
      CREATE INDEX IF NOT EXISTS idx_chest_slots_item_key ON chest_slots(item_key);
      CREATE INDEX IF NOT EXISTS idx_custom_warehouse_members_player ON custom_warehouse_members(player_uuid);
      CREATE INDEX IF NOT EXISTS idx_item_key_aliases_item_key ON item_key_aliases(item_key);
      CREATE INDEX IF NOT EXISTS idx_global_item_aliases_item_key ON global_item_aliases(item_key);
      CREATE INDEX IF NOT EXISTS idx_player_item_name_overrides_item ON player_item_name_overrides(item_key);
      CREATE INDEX IF NOT EXISTS idx_player_item_aliases_item ON player_item_aliases(player_uuid, item_key);
      CREATE INDEX IF NOT EXISTS idx_player_item_display_names_item ON player_item_display_names(item_key);
      CREATE INDEX IF NOT EXISTS idx_shulker_contents_contained_key ON shulker_contents(contained_item_key);
      CREATE INDEX IF NOT EXISTS idx_shulker_contents_contained_id ON shulker_contents(contained_item_id);
      CREATE INDEX IF NOT EXISTS idx_web_login_tokens_hash ON web_login_tokens(token_hash);
      CREATE INDEX IF NOT EXISTS idx_inventory_mismatches_status ON inventory_mismatches(status, kind, created_at);
      CREATE INDEX IF NOT EXISTS idx_inventory_mismatches_item_key ON inventory_mismatches(item_key);
      CREATE INDEX IF NOT EXISTS idx_inventory_reservations_item ON inventory_reservations(owner_uuid, item_key);
      CREATE INDEX IF NOT EXISTS idx_command_logs_created ON command_logs(id DESC);
      CREATE INDEX IF NOT EXISTS idx_command_log_replies_command ON command_log_replies(command_log_id, id);
      CREATE INDEX IF NOT EXISTS idx_recent_storage ON transactions(player_uuid, created_at DESC, id DESC)
        WHERE type IN ('deposit','withdraw') AND status IN ('ok','partial');
      CREATE INDEX IF NOT EXISTS idx_payment_by_player ON wallet_ledger(player_uuid, created_at_ms DESC, id DESC) WHERE type = 'server_payment';
      CREATE INDEX IF NOT EXISTS idx_payment_time ON wallet_ledger(created_at_ms DESC, id DESC) WHERE type = 'server_payment';
      CREATE INDEX IF NOT EXISTS idx_order_time ON subscription_orders(created_at_ms DESC, id DESC);
      CREATE INDEX IF NOT EXISTS idx_wallet_ledger_player ON wallet_ledger(player_uuid, id DESC);
      CREATE INDEX IF NOT EXISTS idx_wallet_ledger_created ON wallet_ledger(created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_subscription_orders_payer ON subscription_orders(payer_uuid, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_subscription_orders_owner ON subscription_orders(owner_uuid, created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_unrecognized_payment_created ON unrecognized_payment_logs(created_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_slot_ledger_owner_item ON slot_ledger(owner_uuid, item_key);
      CREATE INDEX IF NOT EXISTS idx_slot_ledger_chest_slot ON slot_ledger(chest_id, slot);
      CREATE INDEX IF NOT EXISTS idx_slot_ledger_item ON slot_ledger(item_key);
    `)

    this.ensureColumn('items', 'display_name_manual', 'INTEGER NOT NULL DEFAULT 0')
    this.ensureColumn('transactions', 'bot_id', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('transactions', 'bot_name', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('transactions', 'deduction_key', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('global_item_aliases', 'category', "TEXT NOT NULL DEFAULT 'normal'")
    this.ensureColumn('active_recovery_tasks', 'items_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('active_recovery_tasks', 'deduction_key', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('bot_recovery_tasks', 'deduction_key', "TEXT NOT NULL DEFAULT ''")
    this.ensureColumn('bot_recovery_tasks', 'owners_by_key_json', "TEXT NOT NULL DEFAULT '[]'")
    this.ensureColumn('shulker_repack_recovery', 'reservation_context_json', "TEXT NOT NULL DEFAULT '{}'")
    this.transaction(() => {
      const mismatchAdjustmentAdded = !this.db.prepare('PRAGMA table_info(inventory_mismatches)').all().some(column => column.name === 'balance_adjusted')
      this.ensureColumn('inventory_mismatches', 'balance_adjusted', 'INTEGER NOT NULL DEFAULT 0')
      if (!mismatchAdjustmentAdded) return
      // Older sync/withdraw paths already deducted these shortages but left
      // only their generated note as evidence. Migrate once before Web review.
      const update = this.db.prepare('UPDATE inventory_mismatches SET balance_adjusted = ? WHERE id = ?')
      for (const row of this.db.prepare("SELECT id, amount, note FROM inventory_mismatches WHERE kind = 'missing'").all()) {
        const match = String(row.note || '').match(/同步发现仓库实物少于账本，已自动扣除账面 x(\d+)/) ||
          String(row.note || '').match(/账面需修正 \d+，已自动扣除 (\d+)/)
        if (match) update.run(Math.min(Number(row.amount), Number(match[1])), row.id)
      }
    })
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS uq_withdraw_deduction
      ON transactions (deduction_key, player_uuid)
      WHERE type = 'withdraw' AND deduction_key <> ''
    `)
    this.ensureColumn('players', 'default_owner_uuid', "TEXT NOT NULL DEFAULT ''")
    this.migrateManualItemNamesToOverrides()
    this.migratePlayerItemNameOverridesToAliases()
    this.migrateExistingPersonalWarehouses()
    const hasCraftOperations = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'craft_operations'").get()
    const hasPackingOperations = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'packing_operations'").get()
    const durableReservations = []
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_parts'").get()) {
      durableReservations.push('SELECT p.id FROM craft_parts p JOIN craft_groups g ON g.id=p.group_id WHERE g.announced=0')
    }
    if (hasCraftOperations) durableReservations.push("SELECT id FROM craft_operations WHERE state NOT IN ('completed', 'complete', 'failed')")
    if (hasPackingOperations) durableReservations.push("SELECT id FROM packing_operations WHERE state NOT IN ('completed', 'failed')")
    const staleReservations = this.db.prepare(durableReservations.length
      ? `DELETE FROM inventory_reservations WHERE reservation_id NOT IN (${durableReservations.join(' UNION ')})`
      : 'DELETE FROM inventory_reservations').run().changes
    if (staleReservations) console.log(`Released ${staleReservations} stale inventory reservation(s) from the previous process`)

    // 人工分配好的格子账是切换依据；旧 balances 和缓存 chest_slots 都不能反向改写归属。
    this.ensureSlotLedgerReady()

    for (const username of this.config.admins || []) {
      this.addAdmin(username)
    }

    this.referrals = new Referrals(this)
    const cleanup = this.cleanupGhostOwners()
    if (cleanup.invalidQuotas || cleanup.orphanPlayers) {
      console.log(`Cleaned ghost owners: invalid quotas ${cleanup.invalidQuotas}, orphan players ${cleanup.orphanPlayers}`)
    }

    // 正版 v4 为准：同名离线 v3 身份的账本并入 v4 主号并删除 v3 行（见 autoMergeOfflineIdentities）。
    // 启动时执行一次即可覆盖存量；upsertPlayer 里的 canonicalPlayerUuid 保证后续离线身份上线自动改挂主号。
    const merged = this.autoMergeOfflineIdentities()
    if (merged.length) {
      console.log(`[identity] 已按“正版 UUID 为准”合并 ${merged.length} 个离线身份。`)
    }
  }

  catalogKeysInUse () {
    return this.hasPendingPacking() || this.hasPendingSlotLedger() || Boolean(this.db.prepare(`
      SELECT EXISTS(SELECT 1 FROM inventory_reservations) OR EXISTS(SELECT 1 FROM shulker_repack_recovery)
        OR EXISTS(SELECT 1 FROM bot_recovery_tasks) AS busy
    `).get().busy)
  }

  setCatalog (catalog) {
    this.catalog = catalog
    // A durable craft journal refers to exact itemKeys. Do not migrate those
    // identities underneath an interrupted operation during process startup.
    if (this.hasPendingCraft() || this.catalogKeysInUse()) {
      this.catalogMigrationDeferred = true
      return { deferred: true }
    }
    return this.applyCatalogMigration()
  }

  applyCatalogMigration () {
    this.assertNoPendingCraftStrict()
    if (this.catalogKeysInUse()) {
      this.catalogMigrationDeferred = true
      return { deferred: true }
    }
    this.catalogMigrationDeferred = true
    // 先全名化存量容器内容（item_key 不动）：metaJson 里没有目录数字后，
    // 下方 canonicalizeItemKeys 的跨目录歧义检测（metaHasVersionAmbiguous
    // ContainerEntries）自然恒 false，历史行不再跳过迁移。
    this.translateStoredShulkerEntriesToFullNames()
    const migrated = this.canonicalizeItemKeys()
    if (migrated.moved > 0) {
      console.log(`Canonicalized ${migrated.moved} item keys, merged ${migrated.mergedBalances} balance rows`)
    }
    const indexed = this.rebuildShulkerContentIndex()
    this.catalogMigrationDeferred = false
    return { ...migrated, indexed }
  }

  // 存量 metaJson 的嵌套物品数字 itemId → 全名字符串（详见 itemCatalog.
  // translateStoredContainerEntriesToFullNames）。item_key 保持不变：这些
  // 条目不参与指纹归一，行内 key 无人重算。幂等：字符串条目跳过，跑过
  // 一遍后再跑为 no-op。扫描范围：潜影盒 + 任何带嵌套条目的行（收纳袋
  // bundle_contents / 弩 charged_projectiles——2026-11-18 实测 9 条残留）。
  translateStoredShulkerEntriesToFullNames () {
    if (!this.catalog) return { skipped: 'no-catalog' }
    const majorVersion = String(this.catalog.mcData?.version?.majorVersion || '')
    // 1.21.11 会话没有"新旧目录"概念（其字典就是入账字典），不迁移。
    if (!majorVersion.startsWith('26.')) return { skipped: 'not-26x' }
    const legacy = this.catalog.legacy12111Catalog?.() || null
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, meta_json AS metaJson, created_at as createdAt
      FROM items
      WHERE item_id LIKE '%shulker_box'
         OR meta_json LIKE '%"itemId":%'
    `).all()
    const updateMeta = this.db.prepare('UPDATE items SET meta_json = ? WHERE item_key = ?')
    let translated = 0
    let unresolved = 0
    let rewritten = 0
    this.transaction(() => {
      for (const row of rows) {
        const meta = this.catalog.parseStoredJson(row.metaJson, {})
        if (!meta || typeof meta !== 'object') continue
        // 部署前入账 → 1.21.11 目录编码（legacy 翻译）；部署后 → 当前目录。
        // 两个目录解不出的数字（异常值）原样保留，绝不错译。
        const reg = row.createdAt < VIA263_DEPLOY_UTC ? (legacy || this.catalog.mcData) : this.catalog.mcData
        const counts = this.catalog.translateStoredContainerEntriesToFullNames(row.itemId, meta, reg)
        translated += counts.translated
        unresolved += counts.unresolved
        const nextJson = stableStringify(this.catalog.sanitizeMetaForStorage(row.itemId, meta))
        if (nextJson !== row.metaJson) {
          updateMeta.run(nextJson, row.itemKey)
          rewritten++
        }
      }
    })
    if (translated || unresolved) {
      console.log(`[catalog] 潜影盒存量内容全名化：${translated} 条数字翻译（${unresolved} 条两目录均缺失，留数字待重扫重录），重写 ${rewritten} 行 meta_json，item_key 不变`)
    }
    return { translated, unresolved, rewritten, rows: rows.length }
  }

  runDeferredMigrations () {
    if (this.hasPendingCraft() || this.hasPendingPacking() || this.hasPendingSlotLedger()) {
      return { deferred: this.catalogMigrationDeferred || this.offlineIdentityMergeDeferred }
    }
    const result = {}
    if (this.offlineIdentityMergeDeferred) {
      try {
        result.offlineIdentities = this.autoMergeOfflineIdentities({ throwOnError: true })
        this.offlineIdentityMergeDeferred = false
      } catch (error) {
        // Retain the flag so a later safe terminal transition can retry.
        console.warn(`[identity] deferred offline identity merge failed; will retry: ${error.message}`)
        result.offlineIdentityError = error
      }
    }
    if (this.catalogMigrationDeferred) {
      try {
        result.catalog = this.applyCatalogMigration()
      } catch (error) {
        // Keep the flag set so a later safe terminal transition can retry. A
        // failed migration must not turn an already-finished craft into a new
        // inventory mutation or lose the catalog work item.
        console.warn(`[catalog] deferred item-key migration failed; will retry: ${error.message}`)
        result.catalogError = error
      }
    }
    result.deferred = this.catalogMigrationDeferred || this.offlineIdentityMergeDeferred
    return result
  }

  rebuildShulkerContentIndex () {
    if (!this.catalog) return 0
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE item_id LIKE '%shulker_box'
    `).all()
    let indexed = 0
    this.transaction(() => {
      for (const row of rows) {
        this.replaceShulkerContentsForItem(row)
        indexed++
      }
    })
    return indexed
  }

  canonicalizeItemKeys () {
    this.assertNoPendingCraftStrict()
    if (this.catalogKeysInUse()) {
      this.catalogMigrationDeferred = true
      return { deferred: true, moved: 0, mergedBalances: 0 }
    }
    if (!this.catalog) return { moved: 0, mergedBalances: 0 }

    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson, display_name_manual AS displayNameManual
      FROM items
      ORDER BY created_at ASC, item_key ASC
    `).all()

    const moves = []
    for (const row of rows) {
      const canonical = this.catalog.canonicalizeStoredItem(row)
      if (!canonical || canonical.itemKey === row.itemKey) continue
      moves.push({ old: row, canonical })
    }

    if (!moves.length) return { moved: 0, mergedBalances: 0 }

    let mergedBalances = 0
    this.transaction(() => {
      this.db.prepare('DELETE FROM shulker_contents').run()

      const oldBalances = this.db.prepare('SELECT owner_uuid AS ownerUuid, amount FROM balances WHERE item_key = ?')
      // 账面是格子账的汇总：格子账和无着账换了物品键，balances 由触发器自动跟着并账。
      const updateLedgerKeys = this.db.prepare('UPDATE slot_ledger SET item_key = ? WHERE item_key = ?')
      const updateSlots = this.db.prepare('UPDATE chest_slots SET item_key = ? WHERE item_key = ?')
      const updatePendingRepack = this.db.prepare('UPDATE shulker_repack_recovery SET old_box_item_key = ? WHERE old_box_item_key = ?')
      const oldAccountedResiduals = this.db.prepare('SELECT bot_id AS botId, amount FROM accounted_residuals WHERE item_key = ?')
      const insertAccountedResidual = this.db.prepare(`
        INSERT INTO accounted_residuals (bot_id, item_key, amount)
        VALUES (?, ?, ?)
        ON CONFLICT(bot_id, item_key) DO UPDATE SET
          amount = accounted_residuals.amount + excluded.amount,
          updated_at = CURRENT_TIMESTAMP
      `)
      const deleteOldAccountedResiduals = this.db.prepare('DELETE FROM accounted_residuals WHERE item_key = ?')
      const oldPlayerOverrides = this.db.prepare(`
        SELECT player_uuid AS playerUuid, display_name AS displayName
        FROM player_item_name_overrides
        WHERE item_key = ?
      `)
      const insertPlayerOverride = this.db.prepare(`
        INSERT INTO player_item_name_overrides (player_uuid, item_key, item_id, display_name, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(player_uuid, item_key) DO UPDATE SET
          item_id = excluded.item_id,
          display_name = player_item_name_overrides.display_name,
          updated_at = CURRENT_TIMESTAMP
      `)
      const deletePlayerOverrides = this.db.prepare('DELETE FROM player_item_name_overrides WHERE item_key = ?')
      const movePlayerAliases = this.db.prepare('UPDATE player_item_aliases SET item_key = ?, updated_at = CURRENT_TIMESTAMP WHERE item_key = ?')
      const movePlayerDisplayNames = this.db.prepare('UPDATE player_item_display_names SET item_key = ?, updated_at = CURRENT_TIMESTAMP WHERE item_key = ?')
      const oldItemKeyAliases = this.db.prepare(`
        SELECT short_code AS shortCode, reason
        FROM item_key_aliases
        WHERE item_key = ?
      `)
      const insertItemKeyAlias = this.db.prepare(`
        INSERT OR IGNORE INTO item_key_aliases (short_code, item_key, reason)
        VALUES (?, ?, ?)
      `)
      const deleteItemKeyAliases = this.db.prepare('DELETE FROM item_key_aliases WHERE item_key = ?')
      const moveGlobalAliases = this.db.prepare('UPDATE global_item_aliases SET item_key = ?, updated_at = CURRENT_TIMESTAMP WHERE item_key = ?')
      const deleteOldItem = this.db.prepare('DELETE FROM items WHERE item_key = ?')
      const manualOverrideStmt = this.db.prepare(`
        UPDATE item_name_overrides
        SET item_key = ?, item_id = ?, updated_at = CURRENT_TIMESTAMP
        WHERE short_code = ?
      `)

      for (const move of moves) {
        this.upsertItem(move.canonical, { indexShulker: false })

        for (const balance of oldBalances.all(move.old.itemKey)) mergedBalances++
        updateLedgerKeys.run(move.canonical.itemKey, move.old.itemKey)
        this.moveUnlocatedItemKey(move.old.itemKey, move.canonical.itemKey)
        updateSlots.run(move.canonical.itemKey, move.old.itemKey)
        updatePendingRepack.run(move.canonical.itemKey, move.old.itemKey)
        for (const residual of oldAccountedResiduals.all(move.old.itemKey)) {
          insertAccountedResidual.run(residual.botId, move.canonical.itemKey, residual.amount)
        }
        deleteOldAccountedResiduals.run(move.old.itemKey)
        for (const override of oldPlayerOverrides.all(move.old.itemKey)) {
          insertPlayerOverride.run(override.playerUuid, move.canonical.itemKey, move.canonical.itemId, override.displayName)
        }
        deletePlayerOverrides.run(move.old.itemKey)
        movePlayerAliases.run(move.canonical.itemKey, move.old.itemKey)
        movePlayerDisplayNames.run(move.canonical.itemKey, move.old.itemKey)
        const aliases = oldItemKeyAliases.all(move.old.itemKey)
        deleteItemKeyAliases.run(move.old.itemKey)
        for (const alias of aliases) {
          insertItemKeyAlias.run(alias.shortCode, move.canonical.itemKey, alias.reason || 'canonicalized_item_key')
        }
        moveGlobalAliases.run(move.canonical.itemKey, move.old.itemKey)

        const manual = this.getItemNameOverride(move.old.itemKey)
        if (manual) {
          manualOverrideStmt.run(move.canonical.itemKey, move.canonical.itemId, manual.shortCode)
          const preferred = this.getItemNameOverride(move.canonical.itemKey)
          this.db.prepare('UPDATE items SET display_name = ?, display_name_manual = 1 WHERE item_key = ?')
            .run(preferred.displayName, move.canonical.itemKey)
        }
        deleteOldItem.run(move.old.itemKey)
      }
    })

    return { moved: moves.length, mergedBalances }
  }

  ensureColumn (table, column, definition) {
    const columns = this.db.prepare(`PRAGMA table_info(${table})`).all().map(row => row.name)
    if (!columns.includes(column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    }
  }

  transaction (fn) {
    return this.db.transaction(fn)()
  }

  saveRecoveryTask (task, botId = 'legacy') {
    this.db.prepare(`
      INSERT INTO bot_recovery_tasks (
        bot_id, type, actor_username, owner_uuid, owner_username, owner_scope,
        vault_name, target_username, phase, deduction_key, items_json, owners_by_key_json, updated_at
      )
      VALUES (@botId, @type, @actorUsername, @ownerUuid, @ownerUsername, @ownerScope,
        @vaultName, @targetUsername, @phase, @deductionKey, @itemsJson, @ownersByKeyJson, CURRENT_TIMESTAMP)
      ON CONFLICT(bot_id) DO UPDATE SET
        type = excluded.type,
        actor_username = excluded.actor_username,
        owner_uuid = excluded.owner_uuid,
        owner_username = excluded.owner_username,
        owner_scope = excluded.owner_scope,
        vault_name = excluded.vault_name,
        target_username = excluded.target_username,
        phase = excluded.phase,
        deduction_key = excluded.deduction_key,
        items_json = excluded.items_json,
        owners_by_key_json = excluded.owners_by_key_json,
        updated_at = CURRENT_TIMESTAMP
    `).run({
      botId: String(botId || 'legacy'),
      type: String(task.type || ''),
      actorUsername: String(task.actorUsername || ''),
      ownerUuid: String(task.ownerUuid || ''),
      ownerUsername: String(task.ownerUsername || ''),
      ownerScope: String(task.ownerScope || 'personal'),
      vaultName: String(task.vaultName || ''),
      targetUsername: String(task.targetUsername || ''),
      phase: String(task.phase || ''),
      deductionKey: String(task.deductionKey || ''),
      itemsJson: JSON.stringify(Array.isArray(task.items) ? task.items : []),
      ownersByKeyJson: JSON.stringify(task.ownersByKey instanceof Map ? [...task.ownersByKey] : (Array.isArray(task.ownersByKey) ? task.ownersByKey : []))
    })
  }

  getRecoveryTask (botId = 'legacy') {
    const row = this.db.prepare(`
      SELECT type, actor_username AS actorUsername, owner_uuid AS ownerUuid,
             owner_username AS ownerUsername, owner_scope AS ownerScope,
             vault_name AS vaultName, target_username AS targetUsername,
             phase, deduction_key AS deductionKey, items_json AS itemsJson, owners_by_key_json AS ownersByKeyJson,
             created_at AS createdAt, updated_at AS updatedAt
      FROM bot_recovery_tasks
      WHERE bot_id = ?
    `).get(String(botId || 'legacy'))
    if (!row) return null
    try {
      row.items = JSON.parse(row.itemsJson || '[]')
    } catch {
      row.items = []
    }
    row.ownersByKey = JSON.parse(row.ownersByKeyJson || '[]')
    if (!Array.isArray(row.ownersByKey) || row.ownersByKey.some(entry => !Array.isArray(entry) || entry.length !== 2 || !entry[0] || !entry[1])) {
      throw new Error('恢复记录的物品归属损坏，请管理员核对。')
    }
    return row
  }

  clearRecoveryTask (botId = 'legacy') {
    this.db.prepare('DELETE FROM bot_recovery_tasks WHERE bot_id = ?').run(String(botId || 'legacy'))
    if (this.catalogMigrationDeferred && !this.db.inTransaction) this.runDeferredMigrations()
  }

  beginPackingInventoryHandoff (botId, operationId) {
    const id = String(botId || 'legacy')
    const operation = String(operationId || '')
    if (!operation) throw new Error('Packing inventory handoff requires an operation')
    this.db.prepare(`
      INSERT INTO packing_inventory_handoffs (bot_id, operation_id, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(bot_id) DO UPDATE SET operation_id=excluded.operation_id, updated_at=CURRENT_TIMESTAMP
    `).run(id, operation)
  }

  getPackingInventoryHandoff (botId = 'legacy') {
    return this.db.prepare(`
      SELECT bot_id AS botId, operation_id AS operationId, created_at AS createdAt, updated_at AS updatedAt
      FROM packing_inventory_handoffs WHERE bot_id=?
    `).get(String(botId || 'legacy')) || null
  }

  clearPackingInventoryHandoff (botId = 'legacy') {
    this.db.prepare('DELETE FROM packing_inventory_handoffs WHERE bot_id=?').run(String(botId || 'legacy'))
  }

  beginShulkerRepackRecovery (botId, details) {
    const id = String(botId || 'legacy')
    const targetItem = this.rowToItem(details.targetItem || {})
    const beforeAmount = Number(details.beforeAmount || 0)
    const requestedAmount = Number(details.requestedAmount || 0)
    const reservationContext = details.reservationContext || {}
    if (!details.ownerUuid || !details.oldBoxItemKey || !targetItem.itemKey || beforeAmount <= 0 || requestedAmount <= 0) {
      throw new Error('invalid prepared shulker repack recovery')
    }
    if (typeof reservationContext !== 'object' || Array.isArray(reservationContext)) {
      throw new Error('invalid shulker reservation context')
    }
    try {
      this.db.prepare(`
        INSERT INTO shulker_repack_recovery (
          bot_id, state, owner_uuid, owner_username, old_box_item_key,
          source_chest_id, target_item_json, before_amount, requested_amount,
          reservation_context_json, message, updated_at
        ) VALUES (?, 'prepared', ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
      `).run(
        id,
        String(details.ownerUuid),
        String(details.ownerUsername || ''),
        String(details.oldBoxItemKey),
        String(details.sourceChestId || ''),
        JSON.stringify(targetItem),
        beforeAmount,
        requestedAmount,
        JSON.stringify(reservationContext),
        String(details.message || '')
      )
    } catch (error) {
      if (String(error?.code || '').startsWith('SQLITE_CONSTRAINT')) {
        throw new Error(`bot ${id} already has a pending shulker repack recovery`)
      }
      throw error
    }
    return this.getShulkerRepackRecovery(id)
  }

  markShulkerRepackPhysicalChange (botId, newBoxItem, extractedItems, message = '') {
    const id = String(botId || 'legacy')
    const box = this.rowToItem(newBoxItem || {})
    const extracted = (extractedItems || [])
      .map(item => ({ ...this.rowToItem(item), amount: Number(item.amount || 0) }))
      .filter(item => item.itemKey && item.amount > 0)
    if (!box.itemKey || !extracted.length) throw new Error('invalid physical shulker repack recovery update')
    const changed = this.db.prepare(`
      UPDATE shulker_repack_recovery
      SET state = 'physical_changed',
          new_box_item_json = ?,
          extracted_items_json = ?,
          message = CASE WHEN ? = '' THEN message ELSE ? END,
          updated_at = CURRENT_TIMESTAMP
      WHERE bot_id = ? AND state = 'prepared'
    `).run(JSON.stringify(box), JSON.stringify(extracted), String(message || ''), String(message || ''), id).changes
    if (!changed) throw new Error(`no prepared shulker repack recovery for bot ${id}`)
    return this.getShulkerRepackRecovery(id)
  }

  getShulkerRepackRecovery (botId = 'legacy') {
    const row = this.db.prepare(`
      SELECT bot_id AS botId, state, owner_uuid AS ownerUuid, owner_username AS ownerUsername,
             old_box_item_key AS oldBoxItemKey, source_chest_id AS sourceChestId,
             target_item_json AS targetItemJson, before_amount AS beforeAmount,
             requested_amount AS requestedAmount, new_box_item_json AS newBoxItemJson,
             extracted_items_json AS extractedItemsJson, reservation_context_json AS reservationContextJson, message,
             created_at AS createdAt, updated_at AS updatedAt
      FROM shulker_repack_recovery WHERE bot_id = ? LIMIT 1
    `).get(String(botId || 'legacy'))
    if (!row) return null
    const parseItem = raw => {
      if (!raw) return null
      try {
        const item = JSON.parse(raw)
        return this.catalog?.canonicalizeStoredItem(item) || item
      } catch {
        return null
      }
    }
    row.targetItem = parseItem(row.targetItemJson)
    row.newBoxItem = parseItem(row.newBoxItemJson)
    try {
      row.reservationContext = JSON.parse(row.reservationContextJson || '{}')
    } catch {
      row.reservationContext = {}
    }
    delete row.reservationContextJson
    try {
      row.extractedItems = JSON.parse(row.extractedItemsJson || '[]')
        .map(item => ({ ...(this.catalog?.canonicalizeStoredItem(item) || item), amount: Number(item.amount || 0) }))
        .filter(item => item.itemKey && item.amount > 0)
    } catch {
      row.extractedItems = []
    }
    return row
  }

  clearShulkerRepackRecovery (botId = 'legacy') {
    return this.db.prepare('DELETE FROM shulker_repack_recovery WHERE bot_id = ?').run(String(botId || 'legacy')).changes
  }

  commitShulkerRepackRecovery (botId = 'legacy') {
    const id = String(botId || 'legacy')
    return this.transaction(() => {
      const recovery = this.getShulkerRepackRecovery(id)
      if (!recovery) return null
      if (recovery.state !== 'physical_changed' || !recovery.newBoxItem?.itemKey || !recovery.extractedItems.length) {
        throw new Error(`shulker repack recovery for bot ${id} is not ready to commit`)
      }
      this.applyShulkerExtractionBalance(
        recovery.ownerUuid,
        recovery.oldBoxItemKey,
        recovery.newBoxItem,
        recovery.extractedItems,
        recovery.ownerUsername,
        recovery.message,
        recovery.reservationContext
      )
      this.clearShulkerRepackRecovery(id)
      return recovery
    })
  }

  resolveStuckShulkerRepack (botId = 'legacy', held = [], reason = '') {
    const id = String(botId || 'legacy')
    const recovery = this.getShulkerRepackRecovery(id)
    if (!recovery || recovery.state !== 'physical_changed') return null

    const heldByKey = new Map((Array.isArray(held) ? held : []).map(item => [item.itemKey, Number(item.amount || 0)]))
    const newBoxHeld = Boolean(recovery.newBoxItem?.itemKey) && (heldByKey.get(recovery.newBoxItem.itemKey) || 0) >= 1
    const groundedExtracted = (recovery.extractedItems || []).map(item => {
      const amount = Math.min(Number(item.amount || 0), heldByKey.get(item.itemKey) || 0)
      return amount > 0 ? { ...item, amount } : null
    }).filter(Boolean)

    // 按机器人背包实际持有的物品补账；背包里没有对应实物时绝不按记录盲补
    if (!newBoxHeld || !groundedExtracted.length) {
      this.transaction(() => {
        const current = this.getShulkerRepackRecovery(id)
        if (!current || current.state !== 'physical_changed') return
        this.addInventoryMismatch(
          'missing',
          current.ownerUuid,
          current.ownerUsername || '',
          { itemKey: current.oldBoxItemKey, itemId: current.newBoxItem?.itemId || '', displayName: current.newBoxItem?.displayName || current.oldBoxItemKey },
          1,
          `潜影盒重打包后机器人背包中没有对应实物，未按记录补账，已清除阻塞记录${reason ? `；来源：${reason}` : ''}。`
        )
        this.clearShulkerRepackRecovery(id)
      })
      return { recovery, committed: false, error: 'no matching held items' }
    }

    try {
      const exact = groundedExtracted.length === recovery.extractedItems.length &&
        groundedExtracted.every((item, index) => Number(item.amount) === Number(recovery.extractedItems[index].amount))
      let committed
      if (exact) {
        committed = this.commitShulkerRepackRecovery(id)
      } else {
        committed = this.transaction(() => {
          this.applyShulkerExtractionBalance(
            recovery.ownerUuid,
            recovery.oldBoxItemKey,
            recovery.newBoxItem,
            groundedExtracted,
            recovery.ownerUsername,
            recovery.message,
            recovery.reservationContext
          )
          this.clearShulkerRepackRecovery(id)
          return recovery
        })
      }
      return committed ? { recovery: committed, committed: true } : null
    } catch (error) {
      this.transaction(() => {
        const current = this.getShulkerRepackRecovery(id)
        if (!current || current.state !== 'physical_changed') return
        this.addInventoryMismatch(
          'missing',
          current.ownerUuid,
          current.ownerUsername || '',
          { itemKey: current.oldBoxItemKey, itemId: recovery.newBoxItem?.itemId || '', displayName: recovery.newBoxItem?.displayName || current.oldBoxItemKey },
          1,
          `潜影盒重打包恢复记录无法补记账本（${error.message}），已清除阻塞记录${reason ? `；来源：${reason}` : ''}。`
        )
        this.clearShulkerRepackRecovery(id)
      })
      return { recovery, committed: false, error: error.message }
    }
  }

  listRecoveryTasks () {
    return this.db.prepare(`
      SELECT bot_id AS botId, type, actor_username AS actorUsername,
             owner_uuid AS ownerUuid, target_username AS targetUsername, phase
      FROM bot_recovery_tasks
    `).all()
  }

  listBotAccounts () {
    return this.db.prepare(`
      SELECT id, username, bot_name AS botName, profiles_folder AS profilesFolder,
             enabled, created_at AS createdAt, updated_at AS updatedAt
      FROM bot_accounts ORDER BY created_at, bot_name COLLATE NOCASE
    `).all().map(row => ({ ...row, enabled: Boolean(row.enabled) }))
  }

  getBotAccount (id) {
    const row = this.db.prepare(`
      SELECT id, username, bot_name AS botName, profiles_folder AS profilesFolder,
             enabled, created_at AS createdAt, updated_at AS updatedAt
      FROM bot_accounts WHERE id = ?
    `).get(String(id || ''))
    return row ? { ...row, enabled: Boolean(row.enabled) } : null
  }

  createBotAccount ({ id, username, botName, profilesFolder, enabled = true }) {
    this.db.prepare(`
      INSERT INTO bot_accounts (id, username, bot_name, profiles_folder, enabled)
      VALUES (?, ?, ?, ?, ?)
    `).run(String(id), String(username), String(botName), String(profilesFolder), enabled ? 1 : 0)
    return this.getBotAccount(id)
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

  claimLegacyRecoveryTask (botId) {
    return this.transaction(() => {
      const existing = this.getRecoveryTask(botId)
      if (existing) return existing
      const legacy = this.db.prepare(`
        SELECT type, actor_username AS actorUsername, owner_uuid AS ownerUuid,
               owner_username AS ownerUsername, owner_scope AS ownerScope,
               vault_name AS vaultName, target_username AS targetUsername,
               phase, deduction_key AS deductionKey, items_json AS itemsJson
        FROM active_recovery_tasks WHERE id = 1
      `).get()
      if (!legacy) return null
      try {
        legacy.items = JSON.parse(legacy.itemsJson || '[]')
      } catch {
        legacy.items = []
      }
      this.saveRecoveryTask({ ...legacy, deductionKey: legacy.deductionKey || '' }, botId)
      this.db.prepare('DELETE FROM active_recovery_tasks WHERE id = 1').run()
      return this.getRecoveryTask(botId)
    })
  }

  // 逻辑预留仍含机器人手上的物品；它们已从格子余额扣过，不能再扣一次可用库存。
  // 生成查询而非永久 view，兼容 craft/packing 延迟建表；只认已持久化的 held/转化证据。
  effectiveInventoryReservationsSql () {
    const terms = []
    const joins = []
    const hasTable = name => this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name)
    const heldSum = (data, source) => `COALESCE((SELECT SUM(CASE
      WHEN json_type(h.value, '$.amount') = 'integer' AND json_extract(h.value, '$.amount') > 0
      THEN json_extract(h.value, '$.amount') ELSE 0 END)
      FROM json_each(${data}, '${source}') h WHERE json_extract(h.value, '$.itemKey') = r0.item_key), 0)`
    if (hasTable('craft_operations')) {
      joins.push("LEFT JOIN craft_operations ec ON ec.id = r0.reservation_id AND ec.state NOT IN ('completed', 'complete', 'failed') AND json_valid(ec.data_json) AND json_valid(ec.owner_json) AND json_extract(ec.owner_json, '$.uuid') = r0.owner_uuid")
      // During a return, held may still be the pre-deposit backpack while the
      // physical slots have already been credited and await verification.
      // Keep the full reservation until the journal confirms the return.
      terms.push(`CASE WHEN ec.phase = 'storing' OR json_extract(ec.data_json, '$.returning') = 1
        OR json_extract(ec.data_json, '$.recoveryPhase') = 'storing'
        OR json_extract(ec.data_json, '$.recoveryIntent.phase') = 'storing' THEN 0
        ELSE ${heldSum("COALESCE(ec.data_json, '{}')", '$.held')} END`)
    }
    if (hasTable('packing_operations')) {
      joins.push("LEFT JOIN packing_operations ep ON ep.id = r0.reservation_id AND ep.state NOT IN ('completed', 'failed') AND json_valid(ep.data_json) AND json_valid(ep.owner_json) AND json_extract(ep.owner_json, '$.uuid') = r0.owner_uuid")
      const data = "COALESCE(ep.data_json, '{}')"
      terms.push(`CASE WHEN json_type(${data}, '$.storedProof') = 'object' THEN 0
        WHEN json_type(${data}, '$.product') = 'object' OR COALESCE(json_array_length(${data}, '$.packedInputs'), 0) > 0
        THEN ${heldSum(data, '$.withdrawalProof.withdrawn')}
        ELSE ${heldSum(data, '$.held')} END`)
    }
    return `(SELECT r0.reservation_id, r0.owner_uuid, r0.item_key,
      MAX(0, r0.amount - (${terms.length ? terms.join(' + ') : '0'})) AS amount
      FROM inventory_reservations r0 ${joins.join(' ')})`
  }

  reserveInventory (reservationId, items) {
    const grouped = new Map()
    for (const item of items || []) {
      const ownerUuid = String(item.ownerUuid || '')
      const itemKey = String(item.reservationItemKey || item.itemKey || '')
      const amount = Number(item.reservationAmount || item.amount || 0)
      if (!ownerUuid || !itemKey || amount <= 0) continue
      const key = `${ownerUuid}\u0000${itemKey}`
      const current = grouped.get(key) || { ownerUuid, itemKey, amount: 0 }
      current.amount += amount
      grouped.set(key, current)
    }

    this.transaction(() => {
      for (const item of grouped.values()) {
        const row = this.db.prepare(`
          SELECT b.amount - COALESCE(SUM(r.amount), 0) AS available
          FROM balances b
          LEFT JOIN ${this.effectiveInventoryReservationsSql()} r
            ON r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key
          WHERE b.owner_uuid = ? AND b.item_key = ?
          GROUP BY b.owner_uuid, b.item_key
        `).get(item.ownerUuid, item.itemKey)
        if (Number(row?.available || 0) < item.amount) {
          throw new Error(`库存已被其他任务占用：${this.ownerLabel(item.ownerUuid)} ${item.itemKey}`)
        }
      }
      const insert = this.db.prepare(`
        INSERT INTO inventory_reservations (reservation_id, owner_uuid, item_key, amount)
        VALUES (?, ?, ?, ?)
      `)
      for (const item of grouped.values()) insert.run(String(reservationId), item.ownerUuid, item.itemKey, item.amount)
    })
  }

  // 预留行已全部不存在，说明持有它的任务或合成单已经结束并释放：普通取货收尾、
  // !合成清空，或进程启动时清理上一个进程的预留。传入物品键时只查这一行。
  hasInventoryReservation (reservationId, itemKey = '') {
    const id = String(reservationId || '')
    return Boolean(itemKey
      ? this.db.prepare('SELECT 1 FROM inventory_reservations WHERE reservation_id = ? AND item_key = ? LIMIT 1').get(id, itemKey)
      : this.db.prepare('SELECT 1 FROM inventory_reservations WHERE reservation_id = ? LIMIT 1').get(id))
  }

  adjustInventoryReservation (reservationId, ownerUuid, itemKey, delta, { inInventory = false } = {}) {
    const id = String(reservationId || '')
    const owner = String(ownerUuid || '')
    const key = String(itemKey || '')
    const change = Number(delta)
    if (!id || !owner || !key || !Number.isSafeInteger(change) || change === 0) {
      throw new Error('invalid inventory reservation adjustment')
    }
    if (inInventory) {
      const operation = id.startsWith('craft:') && this.db.prepare(`
        SELECT owner_json AS ownerJson FROM craft_operations
        WHERE id = ? AND state NOT IN ('completed', 'complete', 'failed')
      `).get(id)
      if (!operation || JSON.parse(operation.ownerJson).uuid !== owner) {
        throw new Error('held craft reservation requires its active owner operation')
      }
    }
    const row = this.db.prepare(`
      SELECT amount FROM inventory_reservations
      WHERE reservation_id = ? AND owner_uuid = ? AND item_key = ?
    `).get(id, owner, key)
    const next = Number(row?.amount || 0) + change
    if (!Number.isSafeInteger(next)) throw new Error('inventory reservation amount exceeds safe integer range')
    if (next < 0) throw new Error(`inventory reservation would become negative: ${key}`)
    if (next === 0) {
      this.db.prepare(`
        DELETE FROM inventory_reservations
        WHERE reservation_id = ? AND owner_uuid = ? AND item_key = ?
      `).run(id, owner, key)
      return 0
    }
    if (change > 0 && !inInventory) {
      const available = this.db.prepare(`
        SELECT b.amount - COALESCE(SUM(r.amount), 0) AS available
        FROM balances b
        LEFT JOIN ${this.effectiveInventoryReservationsSql()} r
          ON r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key
        WHERE b.owner_uuid = ? AND b.item_key = ?
        GROUP BY b.owner_uuid, b.item_key
      `).get(owner, key)
      if (Number(available?.available || 0) < change) {
        throw new Error(`库存已被其他任务占用：${this.ownerLabel(owner)} ${key}`)
      }
    }
    if (!row) {
      this.db.prepare(`
        INSERT INTO inventory_reservations (reservation_id, owner_uuid, item_key, amount)
        VALUES (?, ?, ?, ?)
      `).run(id, owner, key, next)
    } else {
      this.db.prepare(`
        UPDATE inventory_reservations SET amount = ?
        WHERE reservation_id = ? AND owner_uuid = ? AND item_key = ?
      `).run(next, id, owner, key)
    }
    return next
  }

  recordCraftBoxSourceChange (reservationId, ownerUuid, oldBoxItemKey, newBoxItemKey) {
    const id = String(reservationId || '')
    const owner = String(ownerUuid || '')
    const oldKey = String(oldBoxItemKey || '')
    const newKey = String(newBoxItemKey || '')
    if (!id.startsWith('craft:') || !owner || !oldKey || !newKey || oldKey === newKey) {
      throw new Error('invalid craft source-box transition')
    }
    const row = this.db.prepare(`
      SELECT owner_json AS ownerJson, data_json AS dataJson,
             reservations_json AS reservationsJson
      FROM craft_operations
      WHERE id = ? AND state NOT IN ('completed','complete','failed')
    `).get(id)
    if (!row) throw new Error(`craft operation not found for source-box transition: ${id}`)
    let ownerJson
    let data
    try {
      ownerJson = JSON.parse(row.ownerJson || '{}')
      data = JSON.parse(row.dataJson || '{}')
    } catch (error) {
      throw new Error(`craft source-box transition has invalid operation JSON: ${error.message}`)
    }
    if (String(ownerJson.uuid || '') !== owner) throw new Error('craft source-box owner does not match operation')
    if (!Array.isArray(data.boxReservations)) {
      let allocations
      try {
        allocations = JSON.parse(row.reservationsJson || '[]')
      } catch (error) {
        throw new Error(`craft source-box allocation JSON is invalid: ${error.message}`)
      }
      const derived = new Map()
      for (const allocation of Array.isArray(allocations) ? allocations : []) {
        if (allocation?.withdrawMode !== 'shulker_extract') continue
        const itemKey = String(allocation.sourceShulkerItemKey || '')
        const amount = Number(allocation.reservationAmount || allocation.sourceBoxCount)
        if (!itemKey || !Number.isSafeInteger(amount) || amount <= 0) continue
        derived.set(itemKey, Math.max(Number(derived.get(itemKey) || 0), amount))
      }
      data.boxReservations = [...derived.entries()].map(([itemKey, amount]) => ({ itemKey, amount }))
    }
    if (!data.boxReservations.length) throw new Error('craft operation is missing source-box reservations')

    const next = new Map()
    for (const value of data.boxReservations) {
      const itemKey = String(value?.itemKey || '')
      const amount = Number(value?.amount || 0)
      if (!itemKey || !Number.isSafeInteger(amount) || amount <= 0) {
        throw new Error('craft source-box reservations are invalid')
      }
      next.set(itemKey, Number(next.get(itemKey) || 0) + amount)
    }
    const oldAmount = Number(next.get(oldKey) || 0)
    if (oldAmount < 1) throw new Error(`craft source-box reservation is missing: ${oldKey}`)
    if (oldAmount === 1) next.delete(oldKey)
    else next.set(oldKey, oldAmount - 1)
    next.set(newKey, Number(next.get(newKey) || 0) + 1)
    data.boxReservations = [...next.entries()]
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([itemKey, amount]) => ({ itemKey, amount }))

    const reservations = this.db.prepare(`
      SELECT reservation_id AS reservationId, owner_uuid AS ownerUuid,
             item_key AS itemKey, amount
      FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key
    `).all(id)
    this.db.prepare(`
      UPDATE craft_operations
      SET data_json = ?, reservations_json = ?, updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
    `).run(JSON.stringify(data), JSON.stringify(reservations), id)
  }

  assertInventoryReservation (reservationId, ownerUuid, itemKey, amount = 1) {
    const required = Number(amount)
    if (!Number.isSafeInteger(required) || required <= 0) throw new Error('invalid inventory reservation requirement')
    const row = this.db.prepare(`
      SELECT amount FROM inventory_reservations
      WHERE reservation_id = ? AND owner_uuid = ? AND item_key = ?
    `).get(String(reservationId || ''), String(ownerUuid || ''), String(itemKey || ''))
    if (Number(row?.amount || 0) < required) {
      throw new Error(`库存预留不足：${this.ownerLabel(ownerUuid)} ${itemKey}（需要 ${required}，实际 ${Number(row?.amount || 0)}）`)
    }
  }

  releaseInventoryReservation (reservationId) {
    this.db.prepare('DELETE FROM inventory_reservations WHERE reservation_id = ?').run(String(reservationId))
    if (this.catalogMigrationDeferred && !this.db.inTransaction) this.runDeferredMigrations()
  }

  consumeInventoryReservation (reservationId, ownerUuid, items) {
    // 格子账下预留只是「别被别的任务重复规划」的标记：东西取出那一刻账本已经跟着实物扣了，
    // 消耗预留只需要释放，不再动账面。
    this.transaction(() => {
      this.releaseInventoryReservation(reservationId)
    })
  }

  cleanupGhostOwners () {
    let invalidQuotas = 0
    let orphanPlayers = 0

    this.transaction(() => {
      invalidQuotas += this.db.prepare(`
        DELETE FROM player_quotas
        WHERE owner_uuid = 'name:momo'
           OR owner_uuid LIKE 'name:仓库:%'
           OR (
             owner_uuid LIKE 'name:%'
             AND lower(substr(owner_uuid, 6)) IN (
               SELECT name_lower FROM custom_warehouses
             )
           )
      `).run().changes

      orphanPlayers += this.db.prepare(`
        DELETE FROM players
        WHERE uuid LIKE 'name:%'
          AND uuid NOT IN (SELECT owner_uuid FROM balances)
          AND uuid NOT IN (SELECT owner_uuid FROM web_login_tokens)
          AND uuid NOT IN (SELECT owner_uuid FROM personal_warehouses)
          AND uuid NOT IN (SELECT player_uuid FROM player_item_name_overrides)
          AND uuid NOT IN (SELECT player_uuid FROM player_item_aliases)
          AND uuid NOT IN (SELECT player_uuid FROM player_item_display_names)
          AND uuid NOT IN (SELECT player_uuid FROM player_disabled_global_aliases)
          AND uuid NOT IN (SELECT player_uuid FROM custom_warehouse_members)
          AND uuid NOT IN (SELECT owner_uuid FROM player_quotas)
          AND uuid NOT IN (SELECT player_uuid FROM wallet_accounts)
          AND uuid NOT IN (SELECT payer_uuid FROM subscription_orders)
          AND uuid NOT IN (SELECT owner_uuid FROM referral_codes)
          AND uuid NOT IN (SELECT invitee_uuid FROM referrals)
          AND uuid NOT IN (SELECT COALESCE(uuid, '') FROM admin_users)
      `).run().changes
    })

    return { invalidQuotas, orphanPlayers }
  }

  shortCodeForItemKey (itemKey) {
    const match = String(itemKey || '').match(/\|([0-9a-f]{6})/i)
    return match ? match[1].toLowerCase() : ''
  }

  getItemNameOverride (itemKey) {
    const shortCode = this.shortCodeForItemKey(itemKey)
    if (!shortCode) return null
    return this.db.prepare(`
      SELECT short_code AS shortCode, item_key AS itemKey, item_id AS itemId, display_name AS displayName
      FROM item_name_overrides WHERE item_key = @itemKey OR
        (short_code = @shortCode AND NULLIF(item_key, '') IS NULL AND (NULLIF(item_id, '') IS NULL OR item_id = @itemId)
          AND NOT EXISTS (SELECT 1 FROM items WHERE item_key != @itemKey
            AND lower(substr(item_key, instr(item_key, '|') + 1, 6)) = @shortCode))
      ORDER BY (item_key = @itemKey) DESC, (short_code = @shortCode) DESC, updated_at DESC, short_code LIMIT 1
    `).get({ shortCode, itemKey, itemId: itemKey.split('|')[0] }) || null
  }

  listItemNameOverrides (query = '') {
    const rows = this.db.prepare(`
      SELECT o.short_code AS shortCode, o.item_key AS itemKey, o.item_id AS itemId,
             o.display_name AS displayName, o.created_at AS createdAt, o.updated_at AS updatedAt,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM item_name_overrides o
      LEFT JOIN items i ON i.item_key = o.item_key
      ORDER BY o.updated_at DESC, o.short_code ASC
    `).all()
    const text = String(query || '').trim().toLowerCase()
    return rows.filter(row => {
      if (!text) return true
      return [row.shortCode, row.itemKey, row.itemId, row.displayName, row.nbtJson, row.metaJson]
        .some(value => String(value || '').toLowerCase().includes(text))
    })
  }

  listGlobalItemAliases (query = '') {
    const rows = this.db.prepare(`
      SELECT a.alias, a.category, a.item_key AS itemKey, a.created_at AS createdAt, a.updated_at AS updatedAt,
             i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM global_item_aliases a
      JOIN items i ON i.item_key = a.item_key
      ORDER BY i.display_name COLLATE NOCASE ASC, a.alias COLLATE NOCASE ASC
    `).all()
    const text = String(query || '').trim().toLowerCase()
    return rows.filter(row => !text || [
      row.alias, row.itemKey, row.itemId, row.displayName,
      this.shortCodeForItemKey(row.itemKey), row.nbtJson, row.metaJson
    ].some(value => String(value || '').toLowerCase().includes(text)))
  }

  getGlobalAliasesForItems (itemKeys = [], playerUuid = '') {
    const keys = [...new Set((itemKeys || []).filter(Boolean))]
    const result = new Map()
    if (!keys.length) return result
    if (keys.length > 500) {
      const merged = new Map()
      for (let offset = 0; offset < keys.length; offset += 500) {
        const chunk = keys.slice(offset, offset + 500)
        for (const [key, value] of this.getGlobalAliasesForItems(chunk, playerUuid)) merged.set(key, value)
      }
      return merged
    }
    const placeholders = keys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT a.item_key AS itemKey, a.alias
      FROM global_item_aliases a
      WHERE a.item_key IN (${placeholders})
        AND (? = '' OR NOT EXISTS (
          SELECT 1 FROM player_disabled_global_aliases d
          WHERE d.player_uuid = ? AND d.alias_lower = a.alias_lower
        ))
      ORDER BY alias COLLATE NOCASE ASC
    `).all(...keys, playerUuid, playerUuid)
    for (const row of rows) {
      if (!result.has(row.itemKey)) result.set(row.itemKey, [])
      result.get(row.itemKey).push(row.alias)
    }
    return result
  }

  findItemByGlobalAlias (alias, playerUuid = '') {
    const text = String(alias || '').trim().toLowerCase()
    if (!text) return null
    return this.db.prepare(`
      SELECT i.item_key AS itemKey, i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM global_item_aliases a
      JOIN items i ON i.item_key = a.item_key
      WHERE a.alias_lower = ?
        AND (? = '' OR NOT EXISTS (
          SELECT 1 FROM player_disabled_global_aliases d
          WHERE d.player_uuid = ? AND d.alias_lower = a.alias_lower
        ))
      LIMIT 1
    `).get(text, playerUuid, playerUuid) || null
  }

  normalizeGlobalAliasCategory (category) {
    const value = String(category || 'normal').trim().toLowerCase()
    if (!['normal', 'variant'].includes(value)) throw new Error('全局别名分类无效。')
    return value
  }

  saveGlobalItemAlias (itemKey, alias, category = 'normal') {
    const item = this.getItemByKey(itemKey)
    if (!item) throw new Error(`找不到物品：${itemKey}`)
    const nextAlias = String(alias || '').trim()
    if (!nextAlias) throw new Error('全局别名不能为空。')
    if ([...nextAlias].length > 40) throw new Error('全局别名不能超过 40 个字。')
    const aliasLower = nextAlias.toLowerCase()
    const nextCategory = this.normalizeGlobalAliasCategory(category)
    const existing = this.db.prepare(`
      SELECT item_key AS itemKey FROM global_item_aliases WHERE alias_lower = ?
    `).get(aliasLower)
    if (existing && existing.itemKey !== itemKey) throw new Error('这个全局别名已经被其他物品使用。')
    this.db.prepare(`
      INSERT INTO global_item_aliases (alias_lower, alias, item_key, category, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(alias_lower) DO UPDATE SET
        alias = excluded.alias,
        item_key = excluded.item_key,
        category = excluded.category,
        updated_at = CURRENT_TIMESTAMP
    `).run(aliasLower, nextAlias, itemKey, nextCategory)
    return { ...item, alias: nextAlias, category: nextCategory, shortCode: this.shortCodeForItemKey(itemKey) }
  }

  deleteGlobalItemAlias (alias) {
    const text = String(alias || '').trim()
    if (!text) throw new Error('缺少要删除的全局别名。')
    const changed = this.db.prepare('DELETE FROM global_item_aliases WHERE alias_lower = ?').run(text.toLowerCase()).changes
    return { changed, alias: text }
  }

  listGlobalItemAliasesForPlayer (playerUuid, query = '') {
    const rows = this.listGlobalItemAliases(query)
    const disabled = new Set(this.db.prepare(`
      SELECT alias_lower AS aliasLower FROM player_disabled_global_aliases WHERE player_uuid = ?
    `).all(playerUuid).map(row => row.aliasLower))
    return rows.map(row => ({ ...row, enabled: !disabled.has(String(row.alias || '').toLowerCase()) }))
  }

  setGlobalItemAliasEnabled (playerUuid, alias, enabled) {
    const player = String(playerUuid || '').trim()
    const text = String(alias || '').trim()
    const aliasLower = text.toLowerCase()
    if (!player || !aliasLower) throw new Error('缺少玩家或全局别名。')
    if (!this.db.prepare('SELECT 1 FROM global_item_aliases WHERE alias_lower = ?').get(aliasLower)) throw new Error('找不到这个全局别名。')
    if (enabled) {
      this.db.prepare('DELETE FROM player_disabled_global_aliases WHERE player_uuid = ? AND alias_lower = ?').run(player, aliasLower)
    } else {
      this.db.prepare(`INSERT OR IGNORE INTO player_disabled_global_aliases (player_uuid, alias_lower) VALUES (?, ?)`).run(player, aliasLower)
    }
    return { alias: text, enabled: Boolean(enabled) }
  }

  isGlobalItemAliasDisabled (playerUuid, alias) {
    const text = String(alias || '').trim().toLowerCase()
    if (!playerUuid || !text) return false
    return Boolean(this.db.prepare(`
      SELECT 1 FROM player_disabled_global_aliases
      WHERE player_uuid = ? AND alias_lower = ? LIMIT 1
    `).get(playerUuid, text))
  }

  saveItemNameOverride (itemKey, displayName) {
    const item = this.getItemByKey(itemKey)
    if (!item) throw new Error(`找不到物品：${itemKey}`)
    const shortCode = this.getItemNameOverride(itemKey)?.shortCode || this.shortCodeForItemKey(itemKey)
    if (!shortCode) throw new Error('这个物品没有 6 位码，无法设置别名。')
    const nextName = String(displayName || '').trim()
    if (!nextName) throw new Error('别名不能为空。')
    if ([...nextName].length > 80) throw new Error('别名不能超过 80 个字。')

    this.transaction(() => {
      const existing = this.db.prepare('SELECT 1 FROM item_name_overrides WHERE short_code = ?').get(shortCode)
      if (existing && !this.getItemNameOverride(itemKey)) throw new Error(`短码 ${shortCode} 已被其他物品使用，无法覆盖其名称。`)
      this.db.prepare(`
        INSERT INTO item_name_overrides (short_code, item_key, item_id, display_name, updated_at)
        VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(short_code) DO UPDATE SET
          item_key = excluded.item_key,
          item_id = excluded.item_id,
          display_name = excluded.display_name,
          updated_at = CURRENT_TIMESTAMP
      `).run(shortCode, item.itemKey, item.itemId, nextName)
      this.db.prepare(`
        UPDATE items
        SET display_name = ?, display_name_manual = 1
        WHERE item_key = ?
      `).run(nextName, item.itemKey)
    })

    return { ...item, oldDisplayName: item.displayName, displayName: nextName, shortCode }
  }

  deleteItemNameOverride (shortCode) {
    const code = String(shortCode || '').trim().replace(/^#/, '').toLowerCase()
    if (!/^[0-9a-f]{6}$/.test(code)) throw new Error('短码必须是 6 位十六进制。')
    const row = this.db.prepare(`
      SELECT short_code AS shortCode, item_key AS itemKey
      FROM item_name_overrides
      WHERE short_code = ?
    `).get(code)
    if (!row) return { changed: 0, shortCode: code }
    if (!row.itemKey) {
      const candidate = this.findItemByShortCode(code)
      if (candidate && this.getItemNameOverride(candidate.itemKey)?.shortCode === code) row.itemKey = candidate.itemKey
    }

    this.transaction(() => {
      this.db.prepare('DELETE FROM item_name_overrides WHERE short_code = ?').run(code)
      if (row.itemKey) {
        const item = this.getItemByKey(row.itemKey)
        const restored = item && this.catalog
          ? this.catalog.describeStoredItem(item.itemId, item.metaJson, item.nbtJson)
          : null
        if (restored) {
          this.db.prepare(`
            UPDATE items
            SET display_name = ?, display_name_manual = 0
            WHERE item_key = ?
          `).run(restored, row.itemKey)
        } else {
          this.db.prepare(`
            UPDATE items
            SET display_name_manual = 0
            WHERE item_key = ?
          `).run(row.itemKey)
        }
      }
    })

    return { changed: 1, shortCode: code, itemKey: row.itemKey || '' }
  }

  getPlayerItemNameOverrides (playerUuid, itemKeys = []) {
    const aliases = this.getPlayerItemAliases(playerUuid, itemKeys)
    return new Map([...aliases].map(([itemKey, names]) => [itemKey, names[0] || '']))
  }

  getPlayerItemAliases (playerUuid, itemKeys = []) {
    const uniqueKeys = [...new Set((itemKeys || []).filter(Boolean))]
    if (!playerUuid || !uniqueKeys.length) return new Map()
    if (uniqueKeys.length > 500) {
      const merged = new Map()
      for (let offset = 0; offset < uniqueKeys.length; offset += 500) {
        const chunk = uniqueKeys.slice(offset, offset + 500)
        for (const [key, value] of this.getPlayerItemAliases(playerUuid, chunk)) merged.set(key, value)
      }
      return merged
    }
    const placeholders = uniqueKeys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, alias
      FROM player_item_aliases
      WHERE player_uuid = ? AND item_key IN (${placeholders})
      ORDER BY created_at ASC, alias COLLATE NOCASE ASC
    `).all(playerUuid, ...uniqueKeys)
    const result = new Map()
    for (const row of rows) {
      if (!result.has(row.itemKey)) result.set(row.itemKey, [])
      result.get(row.itemKey).push(row.alias)
    }
    return result
  }

  getPlayerItemDisplayNames (playerUuid, itemKeys = []) {
    const keys = [...new Set((itemKeys || []).filter(Boolean))]
    if (!playerUuid || !keys.length) return new Map()
    if (keys.length > 500) {
      const merged = new Map()
      for (let offset = 0; offset < keys.length; offset += 500) {
        const chunk = keys.slice(offset, offset + 500)
        for (const [key, value] of this.getPlayerItemDisplayNames(playerUuid, chunk)) merged.set(key, value)
      }
      return merged
    }
    const placeholders = keys.map(() => '?').join(',')
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, display_name AS displayName
      FROM player_item_display_names
      WHERE player_uuid = ? AND item_key IN (${placeholders})
    `).all(playerUuid, ...keys)
    return new Map(rows.map(row => [row.itemKey, row.displayName]))
  }

  setPlayerItemDisplayName (playerUuid, itemKey, displayName) {
    const player = String(playerUuid || '').trim()
    const item = this.getItemByKey(itemKey)
    if (!player || !item) throw new Error('找不到玩家或物品。')
    const name = String(displayName || '').trim()
    if (!name) {
      this.db.prepare('DELETE FROM player_item_display_names WHERE player_uuid = ? AND item_key = ?').run(player, itemKey)
      return ''
    }
    this.db.prepare(`
      INSERT INTO player_item_display_names (player_uuid, item_key, display_name, updated_at)
      VALUES (?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(player_uuid, item_key) DO UPDATE SET display_name = excluded.display_name, updated_at = CURRENT_TIMESTAMP
    `).run(player, itemKey, name)
    return name
  }

  savePlayerItemNameOverride (playerUuid, itemKey, displayName) {
    const item = this.getItemByKey(itemKey)
    if (!item) throw new Error(`找不到物品：${itemKey}`)
    const player = String(playerUuid || '').trim()
    if (!player) throw new Error('缺少玩家身份，无法设置个人别名。')
    const nextName = String(displayName || '').trim()
    const shortCode = this.shortCodeForItemKey(itemKey)

    if (!nextName) throw new Error('个人别名不能为空。')

    if ([...nextName].length > 40) throw new Error('个人别名不能超过 40 个字。')
    const aliasLower = nextName.toLowerCase()
    const existing = this.db.prepare(`
      SELECT item_key AS itemKey FROM player_item_aliases
      WHERE player_uuid = ? AND alias_lower = ?
    `).get(player, aliasLower)
    if (existing && existing.itemKey !== itemKey) throw new Error('你已经把这个别名用于其他物品。')
    this.db.prepare(`
      INSERT INTO player_item_aliases (player_uuid, alias_lower, alias, item_key, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(player_uuid, alias_lower) DO UPDATE SET
        alias = excluded.alias,
        item_key = excluded.item_key,
        updated_at = CURRENT_TIMESTAMP
    `).run(player, aliasLower, nextName, item.itemKey)

    return { ...item, displayName: nextName, personalAlias: nextName, personalAliases: this.getPlayerItemAliases(player, [itemKey]).get(itemKey) || [], shortCode, changed: 1 }
  }

  deletePlayerItemAlias (playerUuid, alias) {
    const player = String(playerUuid || '').trim()
    const text = String(alias || '').trim()
    if (!player || !text) throw new Error('缺少玩家或个人别名。')
    const row = this.db.prepare(`SELECT item_key AS itemKey FROM player_item_aliases WHERE player_uuid = ? AND alias_lower = ?`).get(player, text.toLowerCase())
    const changed = this.db.prepare(`
      DELETE FROM player_item_aliases WHERE player_uuid = ? AND alias_lower = ?
    `).run(player, text.toLowerCase()).changes
    return { changed, alias: text, itemKey: row?.itemKey || '' }
  }

  listPlayerItemAliases (playerUuid, query = '') {
    const rows = this.db.prepare(`
      SELECT a.alias, a.item_key AS itemKey, a.created_at AS createdAt, a.updated_at AS updatedAt,
             i.item_id AS itemId, i.display_name AS displayName, i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM player_item_aliases a JOIN items i ON i.item_key = a.item_key
      WHERE a.player_uuid = ?
      ORDER BY i.display_name COLLATE NOCASE ASC, a.created_at ASC
    `).all(playerUuid)
    const text = String(query || '').trim().toLowerCase()
    return rows.filter(row => !text || [row.alias, row.itemKey, row.itemId, row.displayName, this.shortCodeForItemKey(row.itemKey)]
      .some(value => String(value || '').toLowerCase().includes(text)))
  }

  findItemByPlayerAlias (playerUuid, alias) {
    const text = String(alias || '').trim().toLowerCase()
    if (!playerUuid || !text) return null
    return this.db.prepare(`
      SELECT i.item_key AS itemKey, i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM player_item_aliases a JOIN items i ON i.item_key = a.item_key
      WHERE a.player_uuid = ? AND a.alias_lower = ? LIMIT 1
    `).get(playerUuid, text) || null
  }

  migratePlayerItemNameOverridesToAliases () {
    this.transaction(() => {
      this.db.prepare(`
        INSERT OR IGNORE INTO player_item_aliases (player_uuid, alias_lower, alias, item_key, created_at, updated_at)
        SELECT player_uuid, lower(display_name), display_name, item_key, created_at, updated_at
        FROM player_item_name_overrides
        WHERE trim(display_name) <> ''
      `).run()
      this.db.prepare('DELETE FROM player_item_name_overrides').run()
    })
  }

  migrateManualItemNamesToOverrides () {
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName
      FROM items
      WHERE display_name_manual = 1
    `).all()
    const stmt = this.db.prepare(`
      INSERT INTO item_name_overrides (short_code, item_key, item_id, display_name, updated_at)
      VALUES (@shortCode, @itemKey, @itemId, @displayName, CURRENT_TIMESTAMP)
      ON CONFLICT(short_code) DO UPDATE SET
        item_key = COALESCE(item_name_overrides.item_key, excluded.item_key),
        item_id = COALESCE(item_name_overrides.item_id, excluded.item_id),
        display_name = item_name_overrides.display_name,
        updated_at = CURRENT_TIMESTAMP
    `)
    this.transaction(() => {
      for (const row of rows) {
        const shortCode = this.shortCodeForItemKey(row.itemKey)
        if (!shortCode) continue
        const assigned = this.getItemNameOverride(row.itemKey)
        if (assigned?.itemKey || (!assigned && this.db.prepare('SELECT 1 FROM item_name_overrides WHERE short_code=?').get(shortCode))) continue
        stmt.run({ ...row, shortCode })
      }
    })
  }

  upsertPlayer (uuid, username) {
    let cleanUuid = String(uuid || '').trim()
    const cleanUsername = String(username || '').trim()
    if (!cleanUuid || !cleanUsername) return

    // “正版 v4 为准”：已被合并的旧 UUID、以及 v3 离线派生 UUID（同名 v4 主号在库），
    // 一律改挂主号。否则 v3 会原样插回 players 表，管理-库存又出现两个同名仓库。
    cleanUuid = this.canonicalPlayerUuid(cleanUuid)
    cleanUuid = this.resolveOfflineUuidToMojang(cleanUuid, cleanUsername)

    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO players (uuid, username, last_seen_at)
        VALUES (?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(uuid) DO UPDATE SET
          username = excluded.username,
          last_seen_at = CURRENT_TIMESTAMP
      `).run(cleanUuid, cleanUsername)

      this.migrateGhostPlayerIdentity(cleanUuid, cleanUsername)
      this.flagConflictingRealIdentities(cleanUuid, cleanUsername)

      this.db.prepare(`
        UPDATE admin_users
        SET uuid = COALESCE(uuid, ?)
        WHERE username_lower = ?
      `).run(cleanUuid, cleanUsername.toLowerCase())
      this.db.prepare('UPDATE personal_warehouses SET username = ? WHERE owner_uuid = ?').run(cleanUsername, cleanUuid)
    })
  }

  // 玩家当前上报的 UUID 若已被管理员合并进另一主 UUID（双号冲突处理），
  // 后续存取一律改挂主号。合并后 secondary 的 players 行已删，按用户名找到主号。
  canonicalPlayerUuid (uuid) {
    const cleanUuid = String(uuid || '').trim()
    if (!cleanUuid || cleanUuid.startsWith('name:') || cleanUuid.startsWith('vault:')) return cleanUuid
    const exists = this.db.prepare('SELECT 1 FROM players WHERE uuid = ? LIMIT 1').get(cleanUuid)
    if (exists) return cleanUuid
    // 未见过的 UUID：可能是双号冲突场景下 secondary 已被合并删除，也可能只是新玩家。
    // 只有当该 UUID 的用户名已存在主号且没有任何待处理冲突时才复用，避免误绑。
    const username = this.db.prepare(`
      SELECT username FROM players WHERE uuid = ? LIMIT 1
    `).get(cleanUuid)?.username
    if (!username) {
      // players 行已被合并删除：直接查“merged”审计记录找主号。
      const merged = this.db.prepare(`
        SELECT real_uuid AS primaryUuid FROM wallet_identity_conflicts
        WHERE status = 'merged' AND ghost_uuid = ?
        ORDER BY id DESC LIMIT 1
      `).get(cleanUuid)
      return merged?.primaryUuid || cleanUuid
    }
    const conflict = this.db.prepare(`
      SELECT 1 FROM wallet_identity_conflicts
      WHERE status = 'open' AND real_uuid LIKE '%,%' AND lower(username) = lower(?)
      LIMIT 1
    `).get(username)
    if (conflict) return cleanUuid
    const known = this.db.prepare(`
      SELECT uuid FROM players
      WHERE uuid NOT LIKE 'name:%' AND lower(username) = lower(?)
      ORDER BY last_seen_at DESC LIMIT 1
    `).get(username)
    return known?.uuid && known.uuid !== cleanUuid ? known.uuid : cleanUuid
  }

  // v3 离线派生 UUID（不在 players 表）遇到同名 v4 正版主号已在库时，
  // 一律改挂主号：v3 是服务器离线验证从用户名算出来的确定性 UUID，
  // 与 v4 的同名等价是“正版为准”策略下成立的；阻止它再插回 players 表。
  resolveOfflineUuidToMojang (uuid, username) {
    const cleanUuid = String(uuid || '').trim()
    if (!cleanUuid || !this.isOfflineDerivedUuid(cleanUuid)) return cleanUuid
    const exists = this.db.prepare('SELECT 1 FROM players WHERE uuid = ? LIMIT 1').get(cleanUuid)
    if (exists) return cleanUuid
    const mojang = this.db.prepare(`
      SELECT uuid FROM players
      WHERE substr(uuid, 15, 1) = '4'
        AND uuid NOT LIKE 'name:%'
        AND lower(username) = lower(?)
      ORDER BY last_seen_at DESC LIMIT 1
    `).get(String(username || ''))
    return mojang?.uuid || cleanUuid
  }

  // 同一用户名出现多个真实 UUID（正版改离线/皮肤站换 UUID 等场景）时，
  // 系统没有能力自动判断哪个是本人主号，不能擅自合并账本；
  // 这里只登记冲突（复用 wallet_identity_conflicts 表，留管理员在 Web 页处理）。
  flagConflictingRealIdentities (uuid, username) {
    if (uuid.startsWith('name:')) return false
    const others = this.db.prepare(`
      SELECT uuid FROM players
      WHERE uuid NOT LIKE 'name:%'
        AND lower(username) = lower(?)
        AND uuid <> ?
      LIMIT 1
    `).get(username, uuid)
    if (!others) return false
    const ghostUuid = `name:${username}`
    const realUuids = [uuid, others.uuid].sort()
    const exists = this.db.prepare(`
      SELECT 1 FROM wallet_identity_conflicts
      WHERE lower(username) = lower(?)
        AND ghost_uuid = ?
        AND status = 'open'
        AND (real_uuid = ? OR real_uuid = ?)
      LIMIT 1
    `).get(username, ghostUuid, realUuids.join(','), [...realUuids].reverse().join(','))
    if (exists) return true
    this.db.prepare(`
      INSERT INTO wallet_identity_conflicts (username, ghost_uuid, real_uuid, created_at_ms)
      VALUES (?, ?, ?, ?)
    `).run(username, ghostUuid, realUuids.join(','), Date.now())
    console.warn(`[identity] 玩家 ${username} 存在多个真实 UUID（${realUuids.join(' / ')}），库存可能分裂，请在 Web 管理页处理。`)
    return true
  }

  listPlayerIdentityConflicts (limit = 200) {
    const rows = this.db.prepare(`
      SELECT id, username, ghost_uuid AS ghostUuid, real_uuid AS realUuid,
             status, created_at_ms AS createdAtMs
      FROM wallet_identity_conflicts
      WHERE status = 'open'
        AND real_uuid LIKE '%,%'
      ORDER BY id DESC LIMIT ?
    `).all(Math.max(1, Math.min(1000, Number(limit) || 200)))
    return rows.map(row => ({
      ...row,
      uuids: String(row.realUuid || '').split(',').map(uuid => uuid.trim()).filter(Boolean)
    }))
  }

  hasIdentityConflict (username) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM wallet_identity_conflicts
      WHERE status = 'open' AND real_uuid LIKE '%,%' AND lower(username) = lower(?)
      LIMIT 1
    `).get(String(username || '')))
  }

  // UUID 版本位：v3（名字派生，服务器离线验证生成）= 3；v4（Mojang 正版账号）= 4。
  // 服务器在正版/离线验证间切换时，同一个玩家会被两种模式分别记账，
  // 按“正版 v4 为准”的策略自动把离线 v3 身份并进 v4 主号。
  uuidVersion (uuid) {
    const match = String(uuid || '').match(/^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-/i)
    return match ? Number.parseInt(match[1], 16) : -1
  }

  isOfflineDerivedUuid (uuid) {
    return !String(uuid || '').startsWith('name:') && this.uuidVersion(uuid) === 3
  }

  // 找出所有“同名 v3 离线身份 + v4 正版身份”的配对。
  // 只处理两个都真实存在于 players 表的；v4 不在库里的（v3 玩家从没用过正版身份）
  // 不动——没有主号可并，擅自清掉会丢库存。
  listOfflineUuidPairsToMerge () {
    return this.db.prepare(`
      SELECT v3.uuid AS offlineUuid, v3.username AS offlineUsername,
             v4.uuid AS mojangUuid, v4.username AS mojangUsername
      FROM players v3
      JOIN players v4 ON lower(v4.username) = lower(v3.username)
      WHERE substr(v3.uuid, 15, 1) = '3'
        AND substr(v4.uuid, 15, 1) = '4'
        AND v3.uuid NOT LIKE 'name:%'
        AND v4.uuid NOT LIKE 'name:%'
        AND v3.uuid <> v4.uuid
      ORDER BY lower(v3.username)
    `).all()
  }

  // 启动时自动执行：所有 v3 离线身份并入同名 v4 正版主号，并删除 v3 行。
  // 返回本次合并明细（给启动日志用）。
  autoMergeOfflineIdentities ({ throwOnError = false } = {}) {
    // A durable craft operation owns exact owner/item-key rows until it
    // finishes. Startup identity migration must wait for that journal too.
    if (this.hasPendingCraft() || this.hasPendingPacking() || this.hasPendingSlotLedger()) {
      this.offlineIdentityMergeDeferred = true
      return []
    }
    const pairs = this.listOfflineUuidPairsToMerge()
    const merged = []
    for (const pair of pairs) {
      try {
        const result = this.mergePlayerIdentities(pair.mojangUuid, pair.offlineUuid, 'system')
        merged.push(result)
        console.log(`[identity] 自动合并：${result.username} 的离线身份 ${result.secondary} 已并入正版主号 ${result.primary}（${result.mergedTypes} 种、${result.mergedAmount} 个）。`)
      } catch (error) {
        console.warn(`[identity] 自动合并失败 ${pair.offlineUsername}（${pair.offlineUuid} -> ${pair.mojangUuid}）：${error.message}`)
        if (throwOnError) throw error
      }
    }
    return merged
  }

  // 把 secondaryUuid 的全部身份与账本合并进 primaryUuid（同一个人的两个真实 UUID）。
  // 管理员在 Web 页确认后调用；游戏内 upsertPlayer 只登记冲突，不自动合并。
  // 方向由调用方决定：一般把“库存多/更常用”的号留作 primary。
  mergePlayerIdentities (primaryUuid, secondaryUuid, adminUsername = '') {
    this.assertNoPendingCraftStrict()
    if (this.hasPendingPacking()) {
      const owners = this.db.prepare("SELECT owner_json AS ownerJson FROM packing_operations WHERE state NOT IN ('completed','failed')").all()
      if (owners.some(row => [String(primaryUuid || '').trim(), String(secondaryUuid || '').trim()].includes(JSON.parse(row.ownerJson).uuid))) {
        throw new Error('Packing operation pins this owner identity until safe completion')
      }
    }
    const primary = String(primaryUuid || '').trim()
    const secondary = String(secondaryUuid || '').trim()
    if (!primary || !secondary) throw new Error('缺少要合并的 UUID。')
    if (primary === secondary) throw new Error('两个 UUID 相同，无需合并。')
    for (const uuid of [primary, secondary]) {
      if (uuid.startsWith('name:') || uuid.startsWith('vault:')) {
        throw new Error(`UUID 不是真实玩家身份：${uuid}`)
      }
    }
    const primaryPlayer = this.db.prepare('SELECT username FROM players WHERE uuid = ?').get(primary)
    const secondaryPlayer = this.db.prepare('SELECT username FROM players WHERE uuid = ?').get(secondary)
    if (!primaryPlayer || !secondaryPlayer) throw new Error('至少有一个 UUID 不存在于玩家表。')
    const username = primaryPlayer.username || secondaryPlayer.username

    const mergedItems = []
    const countRows = (uuid) => this.db.prepare(`
      SELECT COUNT(*) AS types, COALESCE(SUM(amount), 0) AS amount
      FROM balances WHERE owner_uuid = ?
    `).get(uuid)

    return this.transaction(() => {
      const before = { primary: countRows(primary), secondary: countRows(secondary) }

      // 1. 账本：secondary 的格子账和无着账并入 primary（格子只换主人；无着账同种物品数量相加）。
      for (const row of this.db.prepare('SELECT item_key AS itemKey, amount FROM balances WHERE owner_uuid = ?').all(secondary)) {
        if (row.amount > 0) mergedItems.push({ itemKey: row.itemKey, amount: row.amount })
      }
      this.moveOwnerLedger(secondary, primary)

      // 2. 两个都创建了个人仓库时留 primary 的（旧数据历史更久）。
      if (this.hasPersonalWarehouse(primary) && this.hasPersonalWarehouse(secondary)) {
        this.db.prepare('DELETE FROM personal_warehouses WHERE owner_uuid = ?').run(secondary)
      } else if (this.hasPersonalWarehouse(secondary)) {
        this.db.prepare('UPDATE personal_warehouses SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(primary, username, secondary)
      }

      // 3. 组织仓库成员身份：保留 admin 角色。
      for (const row of this.db.prepare('SELECT warehouse_name_lower AS nameLower, role FROM custom_warehouse_members WHERE player_uuid = ?').all(secondary)) {
        const existing = this.db.prepare('SELECT role FROM custom_warehouse_members WHERE warehouse_name_lower = ? AND player_uuid = ?').get(row.nameLower, primary)
        if (existing) {
          if (row.role === 'admin' && existing.role !== 'admin') {
            this.db.prepare('UPDATE custom_warehouse_members SET role = ? WHERE warehouse_name_lower = ? AND player_uuid = ?').run('admin', row.nameLower, primary)
          }
          this.db.prepare('DELETE FROM custom_warehouse_members WHERE warehouse_name_lower = ? AND player_uuid = ?').run(row.nameLower, secondary)
        } else {
          this.db.prepare('UPDATE custom_warehouse_members SET player_uuid = ?, username = ? WHERE warehouse_name_lower = ? AND player_uuid = ?').run(primary, username, row.nameLower, secondary)
        }
      }

      // 4. 默认归属：primary 空时借用 secondary 的。
      const primaryDefault = this.db.prepare('SELECT default_owner_uuid AS d FROM players WHERE uuid = ?').get(primary)?.d
      if (!String(primaryDefault || '').trim() && this.db.prepare('SELECT default_owner_uuid AS d FROM players WHERE uuid = ?').get(secondary)?.d) {
        this.db.prepare('UPDATE players SET default_owner_uuid = ? WHERE uuid = ?').run(
          String(this.db.prepare('SELECT default_owner_uuid AS d FROM players WHERE uuid = ?').get(secondary).d), primary
        )
      }

      // 5. 其余按玩家 UUID 关联的表整体改挂（沿用幽灵号迁移的口径）。
      this.migrateGhostPlayerItemAliases(secondary, primary)
      this.migrateGhostPlayerAliases(secondary, primary)
      this.migrateGhostWebLoginToken(secondary, primary, username)
      this.migrateGhostPlayerQuota(secondary, primary)
      this.migrateGhostWalletIdentity(secondary, primary, username)
      this.referrals.mergePlayer(primary, secondary)
      this.db.prepare('UPDATE web_sessions SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE inventory_reservations SET owner_uuid = ? WHERE owner_uuid = ?').run(primary, secondary)
      this.db.prepare('UPDATE warehouse_subscriptions SET owner_uuid = ? WHERE owner_uuid = ?').run(primary, secondary)
      this.db.prepare('UPDATE warehouse_feature_settings SET owner_uuid = ? WHERE owner_uuid = ?').run(primary, secondary)
      this.db.prepare('UPDATE inventory_mismatches SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE active_recovery_tasks SET owner_uuid = ?, owner_username = ?, target_username = ? WHERE owner_uuid = ?').run(primary, username, username, secondary)
      this.db.prepare('UPDATE bot_recovery_tasks SET owner_uuid = ?, owner_username = ?, target_username = ? WHERE owner_uuid = ?').run(primary, username, username, secondary)
      this.db.prepare('UPDATE shulker_repack_recovery SET owner_uuid = ?, owner_username = ? WHERE owner_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE transactions SET player_uuid = ?, username = ? WHERE player_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE custom_warehouses SET creator_uuid = ?, creator_username = ? WHERE creator_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE subscription_orders SET owner_uuid = ? WHERE owner_uuid = ?').run(primary, secondary)
      this.db.prepare('UPDATE subscription_orders SET payer_uuid = ?, payer_username = ? WHERE payer_uuid = ?').run(primary, username, secondary)
      this.db.prepare('UPDATE wallet_ledger SET player_uuid = ?, username = ? WHERE player_uuid = ?').run(primary, username, secondary)
      this.db.prepare(`
        UPDATE admin_users
        SET uuid = CASE WHEN uuid IS NULL OR uuid = ? THEN ? ELSE uuid END
        WHERE lower(username) = lower(?)
      `).run(secondary, primary, username)
      // 登录密码（web_login_tokens）两个号各有一份时在 migrateGhostWebLoginToken 里已丢弃 secondary 的。

      this.db.prepare('DELETE FROM players WHERE uuid = ?').run(secondary)

      // 6. 关闭冲突登记，留合并审计。
      this.db.prepare(`
        UPDATE wallet_identity_conflicts
        SET status = 'resolved'
        WHERE status = 'open'
          AND lower(username) = lower(?)
          AND (real_uuid = ? OR real_uuid = ?)
      `).run(username, `${primary},${secondary}`, `${secondary},${primary}`)
      this.db.prepare(`
        INSERT INTO wallet_identity_conflicts (username, ghost_uuid, real_uuid, status, created_at_ms)
        VALUES (?, ?, ?, 'merged', ?)
      `).run(username, secondary, primary, Date.now())

      this.addTransaction(
        'web_admin_identity_merge',
        'ok',
        primary,
        username,
        mergedItems.map(item => ({
          ...this.db.prepare('SELECT item_id AS itemId, display_name AS displayName, nbt_json AS nbtJson, meta_json AS metaJson FROM items WHERE item_key = ?').get(item.itemKey),
          itemKey: item.itemKey,
          amount: item.amount
        })),
        `admin=${adminUsername}; from=${secondary}`
      )

      const after = countRows(primary)
      return {
        primary,
        secondary,
        username,
        mergedTypes: mergedItems.length,
        mergedAmount: mergedItems.reduce((sum, item) => sum + item.amount, 0),
        primaryBefore: before.primary,
        primaryAfter: after
      }
    })
  }

  migrateGhostPlayerIdentity (uuid, username) {
    if (uuid.startsWith('name:')) return

    const realIdentities = this.db.prepare(`
      SELECT uuid FROM players
      WHERE uuid NOT LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username)
    if (realIdentities.length > 1) {
      const ghostUuid = `name:${username}`
      const exists = this.db.prepare(`
        SELECT 1 FROM wallet_identity_conflicts
        WHERE lower(username) = lower(?) AND ghost_uuid = ? AND status = 'open'
        LIMIT 1
      `).get(username, ghostUuid)
      if (!exists) {
        this.db.prepare(`
          INSERT INTO wallet_identity_conflicts (username, ghost_uuid, real_uuid, created_at_ms)
          VALUES (?, ?, ?, ?)
        `).run(username, ghostUuid, realIdentities.map(row => row.uuid).join(','), Date.now())
      }
      return
    }

    const ghostUuids = new Set([`name:${username}`])
    const addRows = rows => {
      for (const row of rows) {
        if (row.uuid && row.uuid !== uuid) ghostUuids.add(row.uuid)
      }
    }

    addRows(this.db.prepare(`
      SELECT uuid
      FROM players
      WHERE uuid LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username))
    addRows(this.db.prepare(`
      SELECT player_uuid AS uuid
      FROM custom_warehouse_members
      WHERE player_uuid LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username))
    addRows(this.db.prepare(`
      SELECT owner_uuid AS uuid
      FROM web_login_tokens
      WHERE owner_uuid LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username))
    addRows(this.db.prepare(`
      SELECT owner_uuid AS uuid
      FROM web_sessions
      WHERE owner_uuid LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username))
    addRows(this.db.prepare(`
      SELECT player_uuid AS uuid
      FROM transactions
      WHERE player_uuid LIKE 'name:%' AND lower(username) = lower(?)
    `).all(username))

    for (const ghostUuid of ghostUuids) {
      if (!ghostUuid || ghostUuid === uuid || !ghostUuid.startsWith('name:')) continue
      this.migrateGhostPlayerDefaults(ghostUuid, uuid)
      this.migrateGhostPersonalWarehouse(ghostUuid, uuid, username)
      this.migrateGhostCustomWarehouseMembers(ghostUuid, uuid, username)
      this.db.prepare('UPDATE custom_warehouses SET creator_uuid = ?, creator_username = ? WHERE creator_uuid = ?').run(uuid, username, ghostUuid)
      this.migrateGhostPlayerItemAliases(ghostUuid, uuid)
      this.migrateGhostPlayerAliases(ghostUuid, uuid)
      this.migrateGhostWebLoginToken(ghostUuid, uuid, username)
      this.migrateGhostPlayerQuota(ghostUuid, uuid)
      this.migrateGhostWalletIdentity(ghostUuid, uuid, username)
      this.referrals.mergePlayer(uuid, ghostUuid)
      this.db.prepare('UPDATE web_sessions SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(uuid, username, ghostUuid)
      this.db.prepare('UPDATE transactions SET player_uuid = ?, username = ? WHERE player_uuid = ?').run(uuid, username, ghostUuid)
      this.deleteOrphanGhostPlayer(ghostUuid)
    }
  }

  migrateGhostPlayerDefaults (ghostUuid, uuid) {
    const ghostDefault = this.db.prepare(`
      SELECT default_owner_uuid AS defaultOwnerUuid
      FROM players
      WHERE uuid = ?
      LIMIT 1
    `).get(ghostUuid)?.defaultOwnerUuid
    if (!ghostDefault) return

    this.db.prepare(`
      UPDATE players
      SET default_owner_uuid = CASE
        WHEN default_owner_uuid = '' THEN ?
        ELSE default_owner_uuid
      END
      WHERE uuid = ?
    `).run(ghostDefault, uuid)
  }

  migrateGhostPersonalWarehouse (ghostUuid, uuid, username) {
    const ghost = this.db.prepare('SELECT 1 FROM personal_warehouses WHERE owner_uuid = ?').get(ghostUuid)
    if (!ghost) return
    if (this.hasPersonalWarehouse(uuid)) {
      this.db.prepare('DELETE FROM personal_warehouses WHERE owner_uuid = ?').run(ghostUuid)
    } else {
      this.db.prepare('UPDATE personal_warehouses SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(uuid, username, ghostUuid)
    }
  }

  migrateGhostCustomWarehouseMembers (ghostUuid, uuid, username) {
    const rows = this.db.prepare(`
      SELECT warehouse_name_lower AS warehouseNameLower, role
      FROM custom_warehouse_members
      WHERE player_uuid = ?
    `).all(ghostUuid)
    const existingStmt = this.db.prepare(`
      SELECT role
      FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ?
      LIMIT 1
    `)
    const updateExistingStmt = this.db.prepare(`
      UPDATE custom_warehouse_members
      SET username = ?, role = ?
      WHERE warehouse_name_lower = ? AND player_uuid = ?
    `)
    const moveStmt = this.db.prepare(`
      UPDATE custom_warehouse_members
      SET player_uuid = ?, username = ?
      WHERE warehouse_name_lower = ? AND player_uuid = ?
    `)
    const deleteGhostStmt = this.db.prepare(`
      DELETE FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ?
    `)

    for (const row of rows) {
      const existing = existingStmt.get(row.warehouseNameLower, uuid)
      if (existing) {
        const role = existing.role === 'admin' || row.role === 'admin' ? 'admin' : existing.role
        updateExistingStmt.run(username, role || 'member', row.warehouseNameLower, uuid)
        deleteGhostStmt.run(row.warehouseNameLower, ghostUuid)
      } else {
        moveStmt.run(uuid, username, row.warehouseNameLower, ghostUuid)
      }
    }
  }

  migrateGhostPlayerItemAliases (ghostUuid, uuid) {
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey
      FROM player_item_name_overrides
      WHERE player_uuid = ?
    `).all(ghostUuid)
    const existsStmt = this.db.prepare(`
      SELECT 1
      FROM player_item_name_overrides
      WHERE player_uuid = ? AND item_key = ?
      LIMIT 1
    `)
    const moveStmt = this.db.prepare(`
      UPDATE player_item_name_overrides
      SET player_uuid = ?
      WHERE player_uuid = ? AND item_key = ?
    `)
    const deleteStmt = this.db.prepare(`
      DELETE FROM player_item_name_overrides
      WHERE player_uuid = ? AND item_key = ?
    `)

    for (const row of rows) {
      if (existsStmt.get(uuid, row.itemKey)) {
        deleteStmt.run(ghostUuid, row.itemKey)
      } else {
        moveStmt.run(uuid, ghostUuid, row.itemKey)
      }
    }
  }

  migrateGhostPlayerAliases (ghostUuid, uuid) {
    this.db.prepare(`
      INSERT OR IGNORE INTO player_item_aliases (player_uuid, alias_lower, alias, item_key, created_at, updated_at)
      SELECT ?, alias_lower, alias, item_key, created_at, updated_at
      FROM player_item_aliases WHERE player_uuid = ?
    `).run(uuid, ghostUuid)
    this.db.prepare('DELETE FROM player_item_aliases WHERE player_uuid = ?').run(ghostUuid)
    this.db.prepare(`
      INSERT OR IGNORE INTO player_item_display_names (player_uuid, item_key, display_name, updated_at)
      SELECT ?, item_key, display_name, updated_at FROM player_item_display_names WHERE player_uuid = ?
    `).run(uuid, ghostUuid)
    this.db.prepare('DELETE FROM player_item_display_names WHERE player_uuid = ?').run(ghostUuid)
    this.db.prepare(`
      INSERT OR IGNORE INTO player_disabled_global_aliases (player_uuid, alias_lower, created_at)
      SELECT ?, alias_lower, created_at FROM player_disabled_global_aliases WHERE player_uuid = ?
    `).run(uuid, ghostUuid)
    this.db.prepare('DELETE FROM player_disabled_global_aliases WHERE player_uuid = ?').run(ghostUuid)
  }

  migrateGhostWebLoginToken (ghostUuid, uuid, username) {
    const ghost = this.db.prepare(`
      SELECT 1
      FROM web_login_tokens
      WHERE owner_uuid = ?
      LIMIT 1
    `).get(ghostUuid)
    if (!ghost) return

    const existing = this.db.prepare(`
      SELECT 1
      FROM web_login_tokens
      WHERE owner_uuid = ?
      LIMIT 1
    `).get(uuid)
    if (existing) {
      this.db.prepare('DELETE FROM web_login_tokens WHERE owner_uuid = ?').run(ghostUuid)
    } else {
      this.db.prepare('UPDATE web_login_tokens SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(uuid, username, ghostUuid)
    }
  }

  migrateGhostPlayerQuota (ghostUuid, uuid) {
    const ghost = this.db.prepare(`
      SELECT 1
      FROM player_quotas
      WHERE owner_uuid = ?
      LIMIT 1
    `).get(ghostUuid)
    if (!ghost) return

    const existing = this.db.prepare(`
      SELECT 1
      FROM player_quotas
      WHERE owner_uuid = ?
      LIMIT 1
    `).get(uuid)
    if (existing) {
      this.db.prepare('DELETE FROM player_quotas WHERE owner_uuid = ?').run(ghostUuid)
    } else {
      this.db.prepare('UPDATE player_quotas SET owner_uuid = ? WHERE owner_uuid = ?').run(uuid, ghostUuid)
    }
  }

  migrateGhostWalletIdentity (ghostUuid, uuid, username) {
    const ghost = this.db.prepare('SELECT balance_cents AS balanceCents FROM wallet_accounts WHERE player_uuid = ?').get(ghostUuid)
    if (ghost) {
      const real = this.db.prepare('SELECT balance_cents AS balanceCents FROM wallet_accounts WHERE player_uuid = ?').get(uuid)
      const mergedBalance = Number(real?.balanceCents || 0) + Number(ghost.balanceCents || 0)
      this.db.prepare(`
        INSERT INTO wallet_accounts (player_uuid, username, balance_cents, updated_at)
        VALUES (?, ?, ?, CURRENT_TIMESTAMP)
        ON CONFLICT(player_uuid) DO UPDATE SET
          username = excluded.username,
          balance_cents = excluded.balance_cents,
          updated_at = CURRENT_TIMESTAMP
      `).run(uuid, username, mergedBalance)
      this.db.prepare('DELETE FROM wallet_accounts WHERE player_uuid = ?').run(ghostUuid)
    }
    this.db.prepare('UPDATE wallet_ledger SET player_uuid = ?, username = ? WHERE player_uuid = ?').run(uuid, username, ghostUuid)
    this.db.prepare('UPDATE subscription_orders SET owner_uuid = ? WHERE owner_uuid = ?').run(uuid, ghostUuid)
    this.db.prepare('UPDATE subscription_orders SET payer_uuid = ?, payer_username = ? WHERE payer_uuid = ?').run(uuid, username, ghostUuid)
    const ghostSubscription = this.db.prepare(`
      SELECT plan_id AS planId, expires_at_ms AS expiresAtMs, cancelled_at_ms AS cancelledAtMs,
             updated_at_ms AS updatedAtMs
      FROM warehouse_subscriptions WHERE owner_uuid = ?
    `).get(ghostUuid)
    if (ghostSubscription) {
      const realSubscription = this.db.prepare('SELECT expires_at_ms AS expiresAtMs FROM warehouse_subscriptions WHERE owner_uuid = ?').get(uuid)
      if (!realSubscription) {
        this.db.prepare('UPDATE warehouse_subscriptions SET owner_uuid = ? WHERE owner_uuid = ?').run(uuid, ghostUuid)
      } else {
        if (Number(ghostSubscription.expiresAtMs) > Number(realSubscription.expiresAtMs)) {
          this.db.prepare(`
            UPDATE warehouse_subscriptions
            SET plan_id = ?, expires_at_ms = ?, cancelled_at_ms = ?, updated_at_ms = ?, updated_at = CURRENT_TIMESTAMP
            WHERE owner_uuid = ?
          `).run(ghostSubscription.planId, ghostSubscription.expiresAtMs, ghostSubscription.cancelledAtMs, ghostSubscription.updatedAtMs, uuid)
        }
        this.db.prepare('DELETE FROM warehouse_subscriptions WHERE owner_uuid = ?').run(ghostUuid)
      }
    }
  }

  deleteOrphanGhostPlayer (ghostUuid) {
    this.db.prepare(`
      DELETE FROM players
      WHERE uuid = ?
        AND uuid LIKE 'name:%'
        AND uuid NOT IN (SELECT owner_uuid FROM balances)
        AND uuid NOT IN (SELECT owner_uuid FROM web_login_tokens)
        AND uuid NOT IN (SELECT owner_uuid FROM personal_warehouses)
        AND uuid NOT IN (SELECT owner_uuid FROM web_sessions)
        AND uuid NOT IN (SELECT player_uuid FROM player_item_name_overrides)
        AND uuid NOT IN (SELECT player_uuid FROM player_item_aliases)
        AND uuid NOT IN (SELECT player_uuid FROM player_item_display_names)
        AND uuid NOT IN (SELECT player_uuid FROM player_disabled_global_aliases)
        AND uuid NOT IN (SELECT player_uuid FROM custom_warehouse_members)
        AND uuid NOT IN (SELECT owner_uuid FROM player_quotas)
        AND uuid NOT IN (SELECT player_uuid FROM transactions)
        AND uuid NOT IN (SELECT player_uuid FROM wallet_accounts)
        AND uuid NOT IN (SELECT payer_uuid FROM subscription_orders)
        AND uuid NOT IN (SELECT COALESCE(uuid, '') FROM admin_users)
    `).run(ghostUuid)
  }

  hashWebLoginToken (token) {
    return crypto.createHash('sha256').update(String(token || ''), 'utf8').digest('hex')
  }

  generateWebLoginToken (ownerUuid, username) {
    const random = crypto.randomBytes(18).toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/g, '')
    const token = `cs-${random}`
    return this.setWebLoginToken(ownerUuid, username, token)
  }

  setWebLoginToken (ownerUuid, username, token) {
    token = String(token || '').trim()
    if (!token) throw new Error('登录密码不能为空。')
    const tokenHash = this.hashWebLoginToken(token)
    const tokenHint = token.slice(-6)

    this.db.prepare(`
      INSERT INTO web_login_tokens (owner_uuid, username, token_hash, token_hint, updated_at)
      VALUES (?, ?, ?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(owner_uuid) DO UPDATE SET
        username = excluded.username,
        token_hash = excluded.token_hash,
        token_hint = excluded.token_hint,
        updated_at = CURRENT_TIMESTAMP
    `).run(ownerUuid, username, tokenHash, tokenHint)

    return { token, tokenHint }
  }

  getWebUserByToken (token) {
    const tokenHash = this.hashWebLoginToken(token)
    const row = this.db.prepare(`
      SELECT owner_uuid AS uuid, username, token_hint AS tokenHint, updated_at AS updatedAt
      FROM web_login_tokens
      WHERE token_hash = ?
      LIMIT 1
    `).get(tokenHash)
    return row || null
  }

  getPlayerByUsername (username) {
    return this.db.prepare(`
      SELECT uuid, username, default_owner_uuid AS defaultOwnerUuid
      FROM players
      WHERE lower(username) = lower(?)
        AND uuid NOT LIKE 'name:%'
      ORDER BY last_seen_at DESC
      LIMIT 1
    `).get(username) || null
  }

  // getPlayer 的 name: 兜底也走这里：按用户名找已知行（含幽灵行），供身份
  // 归属复核。与 getPlayerByUsername 的区别是不滤 name:%——需要看到幽灵行
  // 的调用方（如管理页诊断）用它，需要正版的调用方用 getPlayerByUsername。
  getAnyPlayerRowByUsername (username) {
    return this.db.prepare(`
      SELECT uuid, username, default_owner_uuid AS defaultOwnerUuid
      FROM players
      WHERE lower(username) = lower(?)
      ORDER BY last_seen_at DESC
      LIMIT 1
    `).get(username) || null
  }

  migrateExistingPersonalWarehouses () {
    this.db.prepare(`
      INSERT OR IGNORE INTO personal_warehouses (owner_uuid, username, created_by_username)
      SELECT DISTINCT b.owner_uuid, COALESCE(p.username, b.owner_uuid), '历史库存迁移'
      FROM balances b
      LEFT JOIN players p ON p.uuid = b.owner_uuid
      WHERE b.amount > 0
        AND b.owner_uuid <> ?
        AND b.owner_uuid NOT LIKE 'vault:%'
    `).run(this.momoOwner)
  }

  hasPersonalWarehouse (ownerUuid) {
    return Boolean(this.db.prepare('SELECT 1 FROM personal_warehouses WHERE owner_uuid = ? LIMIT 1').get(ownerUuid))
  }

  createPersonalWarehouse (ownerUuid, username, createdBy = {}) {
    const uuid = String(ownerUuid || '').trim()
    const name = String(username || '').trim()
    if (!uuid || !name) throw new Error('缺少个人仓库所属玩家。')
    const changed = this.db.prepare(`
      INSERT OR IGNORE INTO personal_warehouses (
        owner_uuid, username, created_by_uuid, created_by_username
      ) VALUES (?, ?, ?, ?)
    `).run(uuid, name, String(createdBy.uuid || ''), String(createdBy.username || '')).changes
    if (changed) this.db.prepare('DELETE FROM player_quotas WHERE owner_uuid = ?').run(uuid)
    return { changed, ownerUuid: uuid, username: name }
  }

  listPersonalWarehouses () {
    return this.db.prepare(`
      SELECT owner_uuid AS ownerUuid, username, created_by_uuid AS createdByUuid,
             created_by_username AS createdByUsername, created_at AS createdAt
      FROM personal_warehouses ORDER BY username COLLATE NOCASE ASC
    `).all()
  }

  deletePersonalWarehouseToMomo (ownerUuid, adminUsername = '') {
    const warehouse = this.db.prepare(`
      SELECT owner_uuid AS ownerUuid, username
      FROM personal_warehouses WHERE owner_uuid = ? LIMIT 1
    `).get(ownerUuid)
    if (!warehouse) throw new Error('找不到个人仓库。')
    return this.deleteOwnerWarehouseToMomo(warehouse.ownerUuid, warehouse.username, 'personal', adminUsername, () => {
      this.db.prepare('DELETE FROM personal_warehouses WHERE owner_uuid = ?').run(warehouse.ownerUuid)
    })
  }

  getPlayerDefaultOwnerUuid (playerUuid) {
    const row = this.db.prepare(`
      SELECT default_owner_uuid AS defaultOwnerUuid
      FROM players
      WHERE uuid = ?
      LIMIT 1
    `).get(playerUuid)
    return String(row?.defaultOwnerUuid || '').trim()
  }

  setPlayerDefaultOwnerUuid (playerUuid, ownerUuid) {
    this.db.prepare(`
      UPDATE players
      SET default_owner_uuid = ?, last_seen_at = CURRENT_TIMESTAMP
      WHERE uuid = ?
    `).run(String(ownerUuid || '').trim(), playerUuid)
  }

  addAdmin (username, uuid = null) {
    this.db.prepare(`
      INSERT INTO admin_users (username_lower, username, uuid)
      VALUES (?, ?, ?)
      ON CONFLICT(username_lower) DO UPDATE SET
        username = excluded.username,
        uuid = COALESCE(admin_users.uuid, excluded.uuid)
    `).run(username.toLowerCase(), username, uuid)
  }

  listAdmins () {
    return this.db.prepare(`
      SELECT username_lower AS usernameLower, username, uuid, created_at AS createdAt
      FROM admin_users
      ORDER BY username COLLATE NOCASE ASC
    `).all()
  }

  removeAdmin (username, uuid = null) {
    const usernameLower = String(username || '').trim().toLowerCase()
    const playerUuid = String(uuid || '').trim()
    if (!usernameLower && !playerUuid) return { changed: false }
    const row = this.db.prepare(`
      SELECT username_lower AS usernameLower, username, uuid
      FROM admin_users
      WHERE username_lower = ? OR (? != '' AND uuid = ?)
      LIMIT 1
    `).get(usernameLower, playerUuid, playerUuid)
    if (!row) return { changed: false }
    const changes = this.db.prepare('DELETE FROM admin_users WHERE username_lower = ?').run(row.usernameLower).changes
    return { changed: changes > 0, admin: row }
  }

  isAdmin (username, uuid = null) {
    const row = this.db.prepare(`
      SELECT 1
      FROM admin_users
      WHERE username_lower = ? OR (uuid IS NOT NULL AND uuid = ?)
      LIMIT 1
    `).get(username.toLowerCase(), uuid)
    return Boolean(row)
  }

  normalizeWarehouseName (name) {
    return String(name || '').trim().toLowerCase()
  }

  countWarehousesCreatedBy (creatorUuid) {
    const row = this.db.prepare(`
      SELECT COUNT(*) AS count
      FROM custom_warehouses
      WHERE creator_uuid = ?
    `).get(creatorUuid)
    return row.count
  }

  createCustomWarehouse (name, creatorUuid, creatorUsername) {
    const nameLower = this.normalizeWarehouseName(name)
    this.transaction(() => {
      this.db.prepare(`
        INSERT INTO custom_warehouses (name_lower, name, creator_uuid, creator_username)
        VALUES (?, ?, ?, ?)
      `).run(nameLower, name, creatorUuid, creatorUsername)

      this.db.prepare(`
        INSERT INTO custom_warehouse_members (warehouse_name_lower, player_uuid, username, role)
        VALUES (?, ?, ?, 'admin')
      `).run(nameLower, creatorUuid, creatorUsername)
    })
  }

  getCustomWarehouse (name) {
    return this.db.prepare(`
      SELECT name_lower AS nameLower, name, creator_uuid AS creatorUuid,
             creator_username AS creatorUsername, created_at AS createdAt
      FROM custom_warehouses
      WHERE name_lower = ?
      LIMIT 1
    `).get(this.normalizeWarehouseName(name)) || null
  }

  getWarehouseFeatureSettings (ownerUuid) {
    return this.db.prepare(`
      SELECT owner_uuid AS ownerUuid,
             quick_shulker_extraction_enabled AS quickShulkerExtractionEnabled,
             updated_at AS updatedAt
      FROM warehouse_feature_settings
      WHERE owner_uuid = ?
      LIMIT 1
    `).get(String(ownerUuid || '').trim()) || null
  }

  isQuickShulkerExtractionEnabled (ownerUuid) {
    const row = this.getWarehouseFeatureSettings(ownerUuid)
    if (row) return Boolean(row.quickShulkerExtractionEnabled)
    return this.config?.warehouse?.quickShulkerExtractionEnabled !== false
  }

  setQuickShulkerExtractionEnabled (ownerUuid, enabled) {
    const uuid = String(ownerUuid || '').trim()
    if (!uuid) throw new Error('缺少仓库归属。')
    this.db.prepare(`
      INSERT INTO warehouse_feature_settings (owner_uuid, quick_shulker_extraction_enabled, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(owner_uuid) DO UPDATE SET
        quick_shulker_extraction_enabled = excluded.quick_shulker_extraction_enabled,
        updated_at = CURRENT_TIMESTAMP
    `).run(uuid, enabled ? 1 : 0)
    return this.getWarehouseFeatureSettings(uuid)
  }

  listCustomWarehousesForPlayer (playerUuid) {
    return this.db.prepare(`
      SELECT w.name_lower AS nameLower, w.name, w.creator_uuid AS creatorUuid,
             w.creator_username AS creatorUsername, m.role, w.created_at AS createdAt
      FROM custom_warehouse_members m
      JOIN custom_warehouses w ON w.name_lower = m.warehouse_name_lower
      WHERE m.player_uuid = ?
      ORDER BY w.created_at ASC, w.name ASC
    `).all(playerUuid)
  }

  isCustomWarehouseMember (name, playerUuid) {
    const row = this.db.prepare(`
      SELECT 1
      FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ?
      LIMIT 1
    `).get(this.normalizeWarehouseName(name), playerUuid)
    return Boolean(row)
  }

  isCustomWarehouseAdmin (name, playerUuid) {
    const row = this.db.prepare(`
      SELECT 1
      FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ? AND role = 'admin'
      LIMIT 1
    `).get(this.normalizeWarehouseName(name), playerUuid)
    return Boolean(row)
  }

  addCustomWarehouseMember (name, playerUuid, username) {
    this.db.prepare(`
      INSERT INTO custom_warehouse_members (warehouse_name_lower, player_uuid, username, role)
      VALUES (?, ?, ?, 'member')
      ON CONFLICT(warehouse_name_lower, player_uuid) DO UPDATE SET
        username = excluded.username
    `).run(this.normalizeWarehouseName(name), playerUuid, username)
  }

  setCustomWarehouseMemberRole (name, playerUuid, username, role) {
    this.db.prepare(`
      INSERT INTO custom_warehouse_members (warehouse_name_lower, player_uuid, username, role)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(warehouse_name_lower, player_uuid) DO UPDATE SET
        username = excluded.username,
        role = excluded.role
    `).run(this.normalizeWarehouseName(name), playerUuid, username, role)
  }

  setCustomWarehouseMemberRoleIfExists (name, playerUuid, role) {
    return this.db.prepare(`
      UPDATE custom_warehouse_members
      SET role = ?
      WHERE warehouse_name_lower = ? AND player_uuid = ?
    `).run(role, this.normalizeWarehouseName(name), playerUuid).changes
  }

  removeCustomWarehouseMember (name, playerUuid) {
    return this.db.prepare(`
      DELETE FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ? AND role <> 'admin'
    `).run(this.normalizeWarehouseName(name), playerUuid).changes
  }

  removeCustomWarehouseMemberAny (name, playerUuid) {
    return this.db.prepare(`
      DELETE FROM custom_warehouse_members
      WHERE warehouse_name_lower = ? AND player_uuid = ?
    `).run(this.normalizeWarehouseName(name), playerUuid).changes
  }

  listCustomWarehouseMembers (name) {
    return this.db.prepare(`
      SELECT player_uuid AS playerUuid, username, role, added_at AS addedAt
      FROM custom_warehouse_members
      WHERE warehouse_name_lower = ?
      ORDER BY role = 'admin' DESC, username COLLATE NOCASE ASC
    `).all(this.normalizeWarehouseName(name))
  }

  deleteCustomWarehouseToMomo (name, adminUsername = '') {
    const warehouse = this.getCustomWarehouse(name)
    if (!warehouse) throw new Error(`找不到组织仓库：${name}`)
    const ownerUuid = `vault:${warehouse.nameLower}`
    return this.deleteOwnerWarehouseToMomo(ownerUuid, `仓库:${warehouse.name}`, 'custom', adminUsername, () => {
      this.db.prepare('DELETE FROM custom_warehouses WHERE name_lower = ?').run(warehouse.nameLower)
    })
  }

  assertOwnerHasNoReservations (ownerUuid) {
    if (this.db.prepare(`SELECT 1 FROM ${this.effectiveInventoryReservationsSql()} r
      WHERE r.owner_uuid = ? AND r.amount > 0 LIMIT 1`).get(ownerUuid)) {
      throw new Error('仓库仍有任务预留库存，请等待取货结束后重试。')
    }
  }

  deleteOwnerWarehouseToMomo (ownerUuid, ownerUsername, warehouseType, adminUsername, deleteWarehouse) {
    this.assertNoPendingCraftStrict()
    this.assertPackingOwnerMutable(ownerUuid)
    if (!ownerUuid || ownerUuid === this.momoOwner) throw new Error('不能删除该仓库。')
    const items = this.getOwnerBalances(ownerUuid)
    const totalAmount = items.reduce((sum, item) => sum + Number(item.amount || 0), 0)
    this.transaction(() => {
      this.assertOwnerHasNoReservations(ownerUuid)
      // 格子账下是整批换主：格子只改主人、无着账并入 momo，balances 由触发器自动跟着变。
      this.moveOwnerLedger(ownerUuid, this.momoOwner)
      const message = `admin=${adminUsername}; deletedOwner=${ownerUuid}; warehouseType=${warehouseType}`
      this.addTransaction('warehouse_delete_transfer_out', 'ok', ownerUuid, ownerUsername, items, `${message}; to=${this.momoOwner}`)
      this.addTransaction('warehouse_delete_transfer_in', 'ok', this.momoOwner, 'momo', items, `${message}; from=${ownerUuid}`)
      this.db.prepare('DELETE FROM player_quotas WHERE owner_uuid = ?').run(ownerUuid)
      this.db.prepare('DELETE FROM warehouse_feature_settings WHERE owner_uuid = ?').run(ownerUuid)
      this.db.prepare('DELETE FROM warehouse_subscriptions WHERE owner_uuid = ?').run(ownerUuid)
      this.db.prepare("UPDATE players SET default_owner_uuid = '' WHERE default_owner_uuid = ?").run(ownerUuid)
      this.db.prepare(`
        UPDATE inventory_mismatches
        SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP,
            note = CASE WHEN note = '' THEN ? ELSE note || '; ' || ? END
        WHERE owner_uuid = ? AND status = 'open'
      `).run(`仓库删除，库存已转入momo，操作人=${adminUsername}`, `仓库删除，库存已转入momo，操作人=${adminUsername}`, ownerUuid)
      deleteWarehouse()
    })
    return { ownerUuid, ownerUsername, itemTypes: items.length, totalAmount, items }
  }

  assertPackingOwnerMutable (ownerUuid) {
    if (!this.hasPendingPacking()) return
    const owners = this.db.prepare("SELECT owner_json AS ownerJson FROM packing_operations WHERE state NOT IN ('completed','failed')").all()
    if (owners.some(row => JSON.parse(row.ownerJson).uuid === ownerUuid)) {
      throw new Error('Packing operation pins this owner identity until safe completion')
    }
  }

  renameCustomWarehouse (name, newName) {
    this.assertNoPendingCraftStrict()
    const warehouse = this.getCustomWarehouse(name)
    if (!warehouse) throw new Error(`找不到仓库：${name}`)
    const nextName = String(newName || '').trim()
    const nextLower = this.normalizeWarehouseName(nextName)
    if (!nextLower) throw new Error('新仓库名不能为空。')
    if (nextLower === warehouse.nameLower) {
      const ownerUuid = `vault:${warehouse.nameLower}`
      this.transaction(() => {
        this.db.prepare('UPDATE custom_warehouses SET name = ? WHERE name_lower = ?').run(nextName, warehouse.nameLower)
        this.db.prepare('UPDATE transactions SET username = ? WHERE player_uuid = ?').run(`仓库:${nextName}`, ownerUuid)
        this.db.prepare('UPDATE inventory_mismatches SET username = ? WHERE owner_uuid = ?').run(`仓库:${nextName}`, ownerUuid)
        this.db.prepare('UPDATE active_recovery_tasks SET owner_username = ?, vault_name = ? WHERE owner_uuid = ?').run(`仓库:${nextName}`, nextName, ownerUuid)
        this.db.prepare('UPDATE bot_recovery_tasks SET owner_username = ?, vault_name = ? WHERE owner_uuid = ?').run(`仓库:${nextName}`, nextName, ownerUuid)
      })
      return { ...warehouse, name: nextName }
    }
    if (this.getCustomWarehouse(nextName)) throw new Error(`仓库名已存在：${nextName}`)
    const oldOwner = `vault:${warehouse.nameLower}`
    const newOwner = `vault:${nextLower}`
    this.assertPackingOwnerMutable(oldOwner)
    this.assertPackingOwnerMutable(newOwner)
    this.transaction(() => {
      this.assertOwnerHasNoReservations(oldOwner)
      this.assertOwnerHasNoReservations(newOwner)
      this.db.prepare(`
        INSERT INTO custom_warehouses (name_lower, name, creator_uuid, creator_username, created_at)
        SELECT ?, ?, creator_uuid, creator_username, created_at FROM custom_warehouses WHERE name_lower = ?
      `).run(nextLower, nextName, warehouse.nameLower)
      this.db.prepare('UPDATE custom_warehouse_members SET warehouse_name_lower = ? WHERE warehouse_name_lower = ?').run(nextLower, warehouse.nameLower)
      this.moveOwnerLedger(oldOwner, newOwner)
      this.db.prepare('UPDATE player_quotas SET owner_uuid = ? WHERE owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('UPDATE warehouse_feature_settings SET owner_uuid = ? WHERE owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('UPDATE warehouse_subscriptions SET owner_uuid = ? WHERE owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('UPDATE subscription_orders SET owner_uuid = ? WHERE owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('UPDATE subscription_cancellations SET owner_uuid = ? WHERE owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('UPDATE transactions SET player_uuid = ?, username = ? WHERE player_uuid = ?').run(newOwner, `仓库:${nextName}`, oldOwner)
      this.db.prepare('UPDATE inventory_mismatches SET owner_uuid = ?, username = ? WHERE owner_uuid = ?').run(newOwner, `仓库:${nextName}`, oldOwner)
      this.db.prepare('UPDATE active_recovery_tasks SET owner_uuid = ?, owner_username = ?, vault_name = ? WHERE owner_uuid = ?').run(newOwner, `仓库:${nextName}`, nextName, oldOwner)
      this.db.prepare('UPDATE bot_recovery_tasks SET owner_uuid = ?, owner_username = ?, vault_name = ? WHERE owner_uuid = ?').run(newOwner, `仓库:${nextName}`, nextName, oldOwner)
      this.db.prepare('UPDATE players SET default_owner_uuid = ? WHERE default_owner_uuid = ?').run(newOwner, oldOwner)
      this.db.prepare('DELETE FROM custom_warehouses WHERE name_lower = ?').run(warehouse.nameLower)
    })
    return this.getCustomWarehouse(nextName)
  }

  upsertItem (item, options = {}) {
    const override = this.getItemNameOverride(item.itemKey)
    const itemToSave = override ? { ...item, displayName: override.displayName } : item
    this.db.prepare(`
      INSERT INTO items (item_key, item_id, display_name, nbt_json, meta_json)
      VALUES (@itemKey, @itemId, @displayName, @nbtJson, @metaJson)
      ON CONFLICT(item_key) DO UPDATE SET
        display_name = CASE
          WHEN items.display_name_manual = 1 THEN items.display_name
          ELSE excluded.display_name
        END,
        nbt_json = excluded.nbt_json,
      meta_json = excluded.meta_json
    `).run(itemToSave)

    if (override && (!override.itemKey || !override.itemId)) {
      this.db.prepare(`
        UPDATE item_name_overrides
        SET item_key = COALESCE(item_key, ?),
            item_id = COALESCE(item_id, ?),
            updated_at = CURRENT_TIMESTAMP
        WHERE short_code = ?
      `).run(item.itemKey, item.itemId, override.shortCode)
    }

    if (options.indexShulker !== false) {
      this.replaceShulkerContentsForItem(itemToSave)
    }
  }

  replaceShulkerContentsForItem (item) {
    this.db.prepare('DELETE FROM shulker_contents WHERE shulker_item_key = ?').run(item.itemKey)
    if (!this.catalog) return

    const contents = this.catalog.extractShulkerContents(item)
    if (!contents.length) return

    const stmt = this.db.prepare(`
      INSERT INTO shulker_contents (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
      VALUES (?, @itemKey, @itemId, @amount, @slotCount)
      ON CONFLICT(shulker_item_key, contained_item_key) DO UPDATE SET
        contained_item_id = excluded.contained_item_id,
        amount = excluded.amount,
        slot_count = excluded.slot_count
    `)

    for (const content of contents) {
      this.upsertItem(content.item, { indexShulker: false })
      stmt.run(item.itemKey, {
        itemKey: content.item.itemKey,
        itemId: content.item.itemId,
        amount: content.amount,
        slotCount: content.slotCount
      })
    }
  }

  refreshItemDisplayNames (catalog) {
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE display_name_manual = 0
    `).all()
    const stmt = this.db.prepare('UPDATE items SET display_name = ? WHERE item_key = ?')
    let changed = 0
    this.transaction(() => {
      for (const row of rows) {
        const override = this.getItemNameOverride(row.itemKey)
        const next = override?.displayName || catalog.describeStoredItem(row.itemId, row.metaJson, row.nbtJson)
        if (next && next !== row.displayName) {
          stmt.run(next, row.itemKey)
          changed++
        }
      }
    })
    return changed
  }

  applyWithdrawDeduction (deductionKey, groups, message = '', referralActorUuid = '') {
    const key = String(deductionKey || '').trim()
    if (!key) throw new Error('取货扣账缺少幂等键。')
    return this.transaction(() => {
      let applied = false
      for (const group of groups || []) {
        const ownerUuid = String(group.ownerUuid || '')
        if (!ownerUuid) continue
        const items = (group.items || []).filter(item => Number(item.amount || 0) > 0)
        if (!items.length) continue
        const username = String(group.username || this.ownerLabel(ownerUuid))
        const existing = this.db.prepare(`
          SELECT 1 FROM transactions
          WHERE type = 'withdraw' AND deduction_key = ? AND player_uuid = ?
          LIMIT 1
        `).get(key, ownerUuid)
        if (existing) {
          // 撞键只应发生在同一任务的正常/恢复双路径上；跨任务撞键意味着有交付未被扣账，
          // 不能无声跳过——留下告警便于对账（applyWithdrawDeduction 返回 applied=false）。
          console.warn(`[withdraw-deduction] 幂等键重复，跳过扣账：key=${key} owner=${ownerUuid} username=${username}`)
          continue
        }
        const result = this.db.prepare(`
          INSERT INTO transactions (
            type, status, player_uuid, username, items_json, message, deduction_key, bot_id, bot_name
          ) VALUES ('withdraw', 'ok', ?, ?, ?, ?, ?, ?, ?)
        `).run(
          ownerUuid,
          username,
          JSON.stringify(items),
          String(message || ''),
          key,
          String(this.transactionContext.getStore()?.botId || ''),
          String(this.transactionContext.getStore()?.botName || '')
        )
        if (!result.changes) continue
        applied = true
        if (referralActorUuid) this.referrals.recordActivity(referralActorUuid, 'withdraw', items)
        // 格子账下账目在东西取出那一刻就已跟着实物扣掉了，这里只留取货流水（幂等键防重复记）。
      }
      return { applied }
    })
  }

  // 现场报告不等于账本已经扣掉：只有可靠整桶回读的格子差额能记录 balance_adjusted。
  deductConfirmedMissing (ownerUuid, username, items, notePrefix = '取货时确认缺失') {
    if (!ownerUuid || !Array.isArray(items) || !items.length) return []
    return this.transaction(() => {
      const results = []
      for (const item of items) {
        const amount = Number(item.amount || 0)
        if (!Number.isSafeInteger(amount) || amount <= 0) continue
        const complete = { ...this.getItemByKey(item.itemKey), ...item }
        if (!complete.itemId || !complete.displayName) continue
        const covered = Number(this.db.prepare(`SELECT COALESCE(SUM(amount), 0) AS amount FROM inventory_mismatches
          WHERE status = 'open' AND kind = 'missing' AND owner_uuid = ? AND item_key = ?`).get(ownerUuid, item.itemKey).amount)
        if (covered < amount) this.accumulateInventoryMismatch(
          'missing', ownerUuid, username, complete, amount - covered,
          `${notePrefix}：现场未找到 x${amount}，本次报告未额外扣账；已定位部分以可靠整桶回读为准，剩余待管理员复核。`, 0
        )
        results.push({ itemKey: item.itemKey, requested: amount, deducted: 0 })
      }
      return results
    })
  }

  // 取货时发现目标木桶实物多于记录：多出部分归属未知，与 !同步 的 extra 语义
  // 一致——划入 momo 并登记 extra 异常，供管理员在 Web 页转移给正确归属。
  creditExtraToMomo (item, amount, note = '') {
    // 格子账下不需要再划：实物比格子账多的那一刻，引擎刷新桶记录时已经把多出来的记到
    // 格子主人名下（格子原本空着就兜底给 momo 并登记异常）。保留空实现兼容旧调用。
    return null
  }

  addTransaction (type, status, playerUuid, username, items, message = '') {
    const context = this.transactionContext.getStore() || {}
    this.db.prepare(`
      INSERT INTO transactions (type, status, player_uuid, username, items_json, message, deduction_key, bot_id, bot_name)
      VALUES (?, ?, ?, ?, ?, ?, '', ?, ?)
    `).run(type, status, playerUuid, username, JSON.stringify(items), message, String(context.botId || ''), String(context.botName || ''))
  }

  runWithBotContext (bot, fn) {
    const current = this.transactionContext.getStore() || {}
    return this.transactionContext.run({
      ...current,
      botId: String(bot?.botId || ''),
      botName: String(bot?.botName || '')
    }, fn)
  }

  runWithCommandContext (commandLogId, fn) {
    const current = this.transactionContext.getStore() || {}
    return this.transactionContext.run({ ...current, commandLogId: Number(commandLogId || current.commandLogId || 0) }, fn)
  }

  currentCommandLogId () {
    return Number(this.transactionContext.getStore()?.commandLogId || 0)
  }

  createCommandLog ({ username, commandText, channel, receiverBotId, receiverBotName }) {
    const result = this.db.prepare(`
      INSERT INTO command_logs (username, command_text, channel, receiver_bot_id, receiver_bot_name)
      VALUES (?, ?, ?, ?, ?)
    `).run(String(username || ''), String(commandText || ''), String(channel || 'private'), String(receiverBotId || ''), String(receiverBotName || ''))
    return Number(result.lastInsertRowid)
  }

  addCommandReply ({ commandLogId, targetUsername, channel = 'private', botId = '', botName = '', message }) {
    const id = Number(commandLogId || this.currentCommandLogId())
    if (!id) return 0
    const context = this.transactionContext.getStore() || {}
    return this.db.prepare(`
      INSERT INTO command_log_replies (command_log_id, target_username, channel, bot_id, bot_name, message)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(id, String(targetUsername || ''), String(channel || 'private'), String(botId || context.botId || ''), String(botName || context.botName || ''), String(message || '')).changes
  }

  listCommandLogs ({ page = 1, pageSize = 30, query = '', channel = '' } = {}) {
    const currentPage = Math.max(1, Number.parseInt(page, 10) || 1)
    const limit = Math.max(1, Math.min(100, Number.parseInt(pageSize, 10) || 30))
    const text = String(query || '').trim().toLowerCase()
    const channelText = String(channel || '').trim().toLowerCase()
    const where = []
    const params = []
    if (channelText) {
      where.push('c.channel = ?')
      params.push(channelText)
    }
    if (text) {
      where.push(`(
        lower(c.username) LIKE ? OR lower(c.command_text) LIKE ? OR
        lower(c.receiver_bot_name) LIKE ? OR EXISTS (
          SELECT 1 FROM command_log_replies qr
          WHERE qr.command_log_id = c.id AND (lower(qr.bot_name) LIKE ? OR lower(qr.message) LIKE ?)
        )
      )`)
      const like = `%${text}%`
      params.push(like, like, like, like, like)
    }
    const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : ''
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS count FROM command_logs c ${whereSql}`).get(...params).count || 0)
    const totalPages = Math.max(1, Math.ceil(total / limit))
    const safePage = Math.min(currentPage, totalPages)
    const rows = this.db.prepare(`
      SELECT c.id, c.username, c.command_text AS commandText, c.channel,
             c.receiver_bot_id AS receiverBotId, c.receiver_bot_name AS receiverBotName,
             c.created_at AS createdAt
      FROM command_logs c ${whereSql}
      ORDER BY c.id DESC LIMIT ? OFFSET ?
    `).all(...params, limit, (safePage - 1) * limit)
    if (rows.length) {
      const placeholders = rows.map(() => '?').join(',')
      const replies = this.db.prepare(`
        SELECT command_log_id AS commandLogId, target_username AS targetUsername,
               channel, bot_id AS botId, bot_name AS botName, message, created_at AS createdAt
        FROM command_log_replies WHERE command_log_id IN (${placeholders}) ORDER BY id
      `).all(...rows.map(row => row.id))
      const repliesByCommand = new Map()
      for (const reply of replies) {
        if (!repliesByCommand.has(reply.commandLogId)) repliesByCommand.set(reply.commandLogId, [])
        repliesByCommand.get(reply.commandLogId).push(reply)
      }
      for (const row of rows) row.replies = repliesByCommand.get(row.id) || []
    }
    return { page: safePage, pageSize: limit, total, totalPages, rows }
  }

  getBalance (ownerUuid, itemKey) {
    const row = this.db.prepare(`
      SELECT amount FROM balances WHERE owner_uuid = ? AND item_key = ?
    `).get(ownerUuid, itemKey)
    return row ? row.amount : 0
  }

  hasPendingCraft (botId = '') {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_operations'").get()) return false
    return Boolean(botId
      ? this.db.prepare("SELECT 1 FROM craft_operations WHERE state NOT IN ('completed','complete','failed') AND bot_id = ? LIMIT 1").get(String(botId))
      : this.db.prepare("SELECT 1 FROM craft_operations WHERE state NOT IN ('completed','complete','failed') LIMIT 1").get())
  }

  hasPendingPacking (botId = '') {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='packing_operations'").get()) return false
    return Boolean(botId
      ? this.db.prepare("SELECT 1 FROM packing_operations WHERE state NOT IN ('completed','failed') AND bot_id=? LIMIT 1").get(String(botId))
      : this.db.prepare("SELECT 1 FROM packing_operations WHERE state NOT IN ('completed','failed') LIMIT 1").get())
  }

  pendingPackingReconciliationKeys () {
    const keys = new Set()
    if (!this.hasPendingPacking()) return keys
    const rows = this.db.prepare(`SELECT plan_json AS planJson, data_json AS dataJson FROM packing_operations
      WHERE state NOT IN ('completed','failed') AND phase <> 'ready'`).all()
    for (const row of rows) {
      const plan = JSON.parse(row.planJson)
      const data = JSON.parse(row.dataJson)
      const batch = plan.boxes[data.batchIndex]
      // These physical inputs may be outside barrels, or already converted to
      // an uncommitted box. Only their exact keys await the packing receipt.
      for (const item of [...batch.inputs, batch.box, ...(data.product ? [data.product] : [])]) keys.add(item.itemKey)
    }
    return keys
  }

  pendingCraftBotIds () {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_operations'").get()) return []
    return this.db.prepare("SELECT DISTINCT bot_id AS botId FROM craft_operations WHERE state NOT IN ('completed','complete','failed') ORDER BY bot_id")
      .all().map(row => String(row.botId || ''))
  }

  // 未终结的合成记录列表（!合成清空用）：跨机器人，按 bot+订单号排序
  activeCraftFleet () {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_operations'").get()) return []
    return this.db.prepare(`SELECT bot_id AS botId, actor, phase,
      json_extract(target_json, '$.name') AS target, json_extract(target_json, '$.quantity') AS quantity,
      json_extract(data_json, '$.progress.stepIndex') AS stepIndex,
      json_array_length(data_json, '$.plan.craftSteps') AS steps FROM craft_operations
      WHERE state NOT IN ('completed', 'failed')`).all()
  }

  // Only committed batches count. A group has one stable identity even when
  // the worker currently visible to /api/me finishes, recovers or reconnects.
  craftTaskProgress (id, actor) {
    const order = this.db.prepare(`
      SELECT COALESCE(g.id, o.id) AS operationId, g.id AS groupId,
             COALESCE(g.item, json_extract(o.target_json, '$.name'), json_extract(o.target_json, '$.itemId')) AS item,
             json_extract(o.owner_json, '$.uuid') AS ownerUuid
      FROM craft_operations o LEFT JOIN craft_parts p ON p.id = o.id
      LEFT JOIN craft_groups g ON g.id = p.group_id
      WHERE o.id = ? AND o.actor = ? COLLATE NOCASE AND o.state = 'running'
    `).get(id, actor)
    if (!order?.item) return null
    const { confirmedBatches, stored } = order.groupId
      ? this.db.prepare(`SELECT SUM((SELECT COUNT(*) FROM craft_batches b WHERE b.operation_id = p.id)) AS confirmedBatches,
          SUM(p.produced) AS stored FROM craft_parts p WHERE p.group_id = ?`).get(order.groupId)
      : this.db.prepare('SELECT COUNT(*) AS confirmedBatches, 0 AS stored FROM craft_batches WHERE operation_id = ?').get(id)
    return {
      operationId: order.operationId, ownerUuid: order.ownerUuid,
      itemId: 'minecraft:' + order.item.replace(/^minecraft:/, ''),
      confirmedBatches, batchIndex: confirmedBatches, stored
    }
  }

  pendingCraftOperations () {
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_operations'").get()) return []
    return this.db.prepare("SELECT id, bot_id AS botId, actor, state, phase FROM craft_operations WHERE state NOT IN ('completed','complete','failed') ORDER BY bot_id, id")
      .all().map(row => ({ ...row, botId: String(row.botId || ''), actor: String(row.actor || '') }))
  }

  // 全仓同步只保护其他在途合成单实际涉及的物品。损坏记录必须指出订单并停止本次核对。
  pendingCraftReconciliationKeys ({ excludeOperationId = '', candidates = [] } = {}) {
    const keys = new Set()
    if (!this.hasPendingCraft()) return keys
    const rows = this.db.prepare(`SELECT id, bot_id AS botId, phase, data_json AS dataJson,
      owner_json AS ownerJson, reservations_json AS allocations FROM craft_operations
      WHERE state NOT IN ('completed','complete','failed') AND id <> ?`).all(String(excludeOperationId || ''))
    const reserved = this.db.prepare('SELECT item_key AS itemKey FROM inventory_reservations WHERE reservation_id = ?')
    const sourceBox = this.db.prepare(`SELECT owner_uuid AS owner, old_box_item_key AS oldKey, target_item_json AS target,
      new_box_item_json AS newBox, extracted_items_json AS extracted, reservation_context_json AS context
      FROM shulker_repack_recovery WHERE bot_id = ?`)
    for (const row of rows) {
      try {
        const data = JSON.parse(row.dataJson)
        for (const pending of [data?.pending, data?.recoveryIntent?.pending]) {
          if (pending != null && (!Array.isArray(pending.before) ||
              (!Array.isArray(pending.expectedProduced) && !Array.isArray(data.recoveryIntent?.observed)))) {
            throw new Error('待确认转换缺少背包证据')
          }
        }
        const observed = []
        const box = sourceBox.get(row.botId)
        if (box) {
          const id = JSON.parse(box.context).reservationId
          if (id === row.id || (!id && box.owner === JSON.parse(row.ownerJson).uuid)) {
            observed.push({ itemKey: box.oldKey }, JSON.parse(box.target), ...JSON.parse(box.extracted))
            if (box.newBox) observed.push(JSON.parse(box.newBox))
          }
        }
        const scope = craftReconciliationKeys({
          data, reservations: JSON.parse(row.allocations), reserved: reserved.all(row.id), observed, candidates,
          itemsById: id => this.getItemsByItemId(id)
        })
        if (!scope.size && (row.phase !== 'ready' || !Array.isArray(data.held) || data.pendingReturnChestId != null || data.recoveryIntent)) {
          throw new Error('缺少本单预留、持有或转换的物品标识')
        }
        for (const key of scope) keys.add(key)
      } catch (error) {
        throw new Error(`合成单 ${row.id} 的对账范围无法确认（${error.message}），请复核该单后再同步。`, { cause: error })
      }
    }
    return keys
  }

  craftOperationBotId (operationId = '') {
    if (!operationId) return ''
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='craft_operations'").get()) return ''
    return String(this.db.prepare('SELECT bot_id AS botId FROM craft_operations WHERE id = ?').get(String(operationId))?.botId || '')
  }

  // 管理员/维护路径的全局合成锁：身份合并、仓库删除/改名、清空库存、目录迁移
  // 会改写恢复记录引用的 item_key/身份结构，属于低频高危操作，保持全库阻断
  //（旧行为不变）。玩家业务（存/取/同步）走 assertNoPendingCraft 的机器人锁。
  assertNoPendingCraftStrict (allowedOperationId = '') {
    if (this.hasPendingSlotLedger()) throw new Error('存在未确认的木桶操作，请先可靠回读恢复，暂不能迁移物品键或归属。')
    if (!this.hasPendingCraft()) return
    if (allowedOperationId && !this.db.prepare("SELECT 1 FROM craft_operations WHERE state NOT IN ('completed','complete','failed') AND id <> ? LIMIT 1").get(String(allowedOperationId))) return
    const owners = this.pendingCraftBotIds().filter(Boolean)
    const suffix = owners.length ? `（待恢复记录所属机器人：${owners.join('、')}）` : ''
    throw new Error('合成仍在进行或等待恢复；为保护物品归属，暂停库存变更和同步，请执行 !合成恢复。' + suffix)
  }

  // 业务路径的机器人级合成锁：只有"待恢复记录所属机器人自己"被拦
  //（它不能在恢复完成前改自己的账）；其他机器人照常存/取/同步。
  // 在途机器人的实物与账由两道软隔离保护：
  //  1. inventory_reservations 预留行让其他机器人的取货拿不到在途原料；
  //  2. 同步对账剔除 pendingCraftReconciliationKeys（同 packing 的
  //     deferredForPacking 语义），在途物品不参与对账，不产生假缺失/假多余。
  // 库存可能出现对账差异（登记异常留痕），但业务不因一条恢复记录停摆。
  // allowedOperationId/craftOperationId 非空 = 恢复对账事务自己：放行，
  // 它要结算的恰恰是自己的键（其他在途记录的键由 craftDeferredKeys 剔除）。
  assertNoPendingCraft (allowedOperationId = '', actingBotId = '') {
    const context = this.transactionContext.getStore() || {}
    const operationId = String(allowedOperationId || context.craftOperationId || '')
    if (operationId && this.craftOperationBotId(operationId)) return
    const botId = String(actingBotId || context.botId || '')
    if (botId && this.pendingCraftBotIds().includes(botId)) {
      throw new Error(`本机器人存在待恢复的合成记录（待恢复机器人：${botId}）；请先执行 !合成恢复。`)
    }
    // 其他机器人在途：放行。预留行挡住跨领，对账剔除在途键。
  }

  // 管理员加账是无着账；减账先注销无着账，剩余只能把正好对应的整格划给 momo。
  // momo 自己的实物格不能通过减账删除，否则会出现有实物却没有主人的格子。
  adjustBalance (ownerUuid, itemKey, delta) {
    this.assertNoPendingCraft(this.transactionContext.getStore()?.craftOperationId || '')
    const change = Number(delta)
    if (!Number.isSafeInteger(change)) throw new Error('账面调整数量必须是安全整数。')
    return this.transaction(() => {
      const current = this.getBalance(ownerUuid, itemKey)
      if (change === 0) return current
      if (change > 0) {
        this.adjustUnlocated(ownerUuid, itemKey, change)
        return this.getBalance(ownerUuid, itemKey)
      }
      const need = -change
      if (current < need) {
        const item = this.getItemByKey(itemKey)
        const name = item?.displayName || `…${String(itemKey).slice(-6)}`
        throw new Error(`账实不符：「${name}」在 ${ownerUuid} 账面只有 ${current} 个，不够扣 ${need} 个（差 ${need - current} 个）。已中止并保留原账，请联系管理员核对归属。`)
      }
      if (ownerUuid === this.momoOwner) {
        this.transferableLocatedAmount(ownerUuid, itemKey, need)
        if (this.getUnlocatedAmount(ownerUuid, itemKey) < need) throw new Error('momo 的已定位实物不能直接减账，请先核对木桶实物或转移整格归属；原账未改。')
        this.adjustUnlocated(ownerUuid, itemKey, -need)
      } else {
        const moved = this.transferBalance(ownerUuid, this.momoOwner, itemKey, need)
        // 划来的无着账属于注销，不是送给 momo 的另一笔索取权。
        if (moved.unlocated) this.adjustUnlocated(this.momoOwner, itemKey, -moved.unlocated)
      }
      return this.getBalance(ownerUuid, itemKey)
    })
  }

  addBalanceItems (ownerUuid, items) {
    this.transaction(() => {
      for (const item of items) {
        this.upsertItem(item)
        this.adjustBalance(ownerUuid, item.itemKey, item.amount)
      }
    })
  }

  applyShulkerExtraction (ownerUuid, oldBoxItemKey, newBoxItem, extractedItems, username = '', message = '', reservationContext = null) {
    return this.transaction(() => this.applyShulkerExtractionBalance(
      ownerUuid,
      oldBoxItemKey,
      newBoxItem,
      extractedItems,
      username,
      message,
      reservationContext
    ))
  }

  applyShulkerExtractionBalance (ownerUuid, oldBoxItemKey, newBoxItem, extractedItems, username = '', message = '', reservationContext = null) {
    const extracted = (extractedItems || []).filter(item => Number(item.amount || 0) > 0)
    if (!ownerUuid || !oldBoxItemKey || !newBoxItem?.itemKey || !extracted.length) {
      throw new Error('invalid shulker extraction balance update')
    }
    if (oldBoxItemKey === newBoxItem.itemKey) {
      throw new Error(`shulker contents changed without a new item fingerprint: ${oldBoxItemKey}`)
    }

    const reservationId = String(reservationContext?.reservationId || '')
    const context = this.transactionContext.getStore() || {}
    if (reservationId.startsWith('craft:') && context.craftOperationId !== reservationId) {
      return this.transactionContext.run(
        { ...context, craftOperationId: reservationId },
        () => this.applyShulkerExtractionBalance(
          ownerUuid,
          oldBoxItemKey,
          newBoxItem,
          extracted,
          username,
          message,
          reservationContext
        )
      )
    }

    this.upsertItem(newBoxItem)
    for (const item of extracted) {
      if (!Number.isSafeInteger(Number(item.amount)) || Number(item.amount) <= 0) throw new Error('invalid extracted craft item amount')
      this.upsertItem(item)
    }
    // 格子账下这里不动账面：旧盒子离开格子，在取盒那一刻账本就已跟着实物扣了；
    // 拆完的盒子放回桶里，落地时自动记回主人名下；拆出来的东西在机器人手上、不在任何格里，
    // 送到玩家手里或回库落地时才由实物决定账目。这里只整理预留和流水。
    if (reservationId && this.hasInventoryReservation(reservationId)) {
      // 普通取货回退到同所有者的其他同内容盒时，任务预留的是计划源盒，没有这一行可扣。
      const unreservedFallbackBox = reservationContext?.sourceBox !== true &&
        !this.hasInventoryReservation(reservationId, oldBoxItemKey)
      if (!unreservedFallbackBox) {
        this.adjustInventoryReservation(reservationId, ownerUuid, oldBoxItemKey, -1)
      }
      if (reservationContext?.sourceBox === true) {
        // 合成取料：拆后的盒子还是本单的源盒，预留从旧指纹换到新指纹。
        // 盒子可能还在机器人手上（中断恢复），所以直接改预留行，不做余额校验。
        this.adjustInventoryReservation(reservationId, ownerUuid, newBoxItem.itemKey, 1, { inInventory: true })
        for (const item of extracted) {
          // These inputs are physically held, not a new deposit. Their logical
          // reservation is required by conversion settlement and recovery.
          this.adjustInventoryReservation(reservationId, ownerUuid, item.itemKey, Number(item.amount), { inInventory: true })
        }
        this.recordCraftBoxSourceChange(reservationId, ownerUuid, oldBoxItemKey, newBoxItem.itemKey)
        this.rebaseCraftExtraction(reservationId, ownerUuid, oldBoxItemKey, newBoxItem, extracted)
      }
    }
    this.addTransaction('shulker_repack', 'ok', ownerUuid, username || this.ownerLabel(ownerUuid), extracted,
      message || `old_box=${oldBoxItemKey}, new_box=${newBoxItem.itemKey}`)
    return { ownerUuid, oldBoxItemKey, newBoxItem, extractedItems: extracted }
  }

  rebaseCraftExtraction (reservationId, ownerUuid, oldBoxItemKey, newBoxItem, extracted) {
    const operation = this.db.prepare('SELECT owner_json AS ownerJson, data_json AS dataJson FROM craft_operations WHERE id = ?')
      .get(reservationId)
    if (!operation || JSON.parse(operation.ownerJson).uuid !== ownerUuid) throw new Error('craft extraction owner does not match operation')
    const data = JSON.parse(operation.dataJson)
    // The repack journal has proved this representation change. Persist it in
    // the same transaction as balances so a crash before crafting cannot turn
    // the new shell and extracted inputs into unexplained recovery gains.
    const rebase = values => {
      if (!Array.isArray(values)) return values
      const rows = new Map(values.map(row => [row.itemKey, { ...row }]))
      const source = rows.get(oldBoxItemKey)
      if (!source || source.amount < 1) throw new Error('craft extraction baseline lacks the reserved source box')
      source.amount--
      for (const item of [{ ...newBoxItem, amount: 1 }, ...extracted]) {
        const amount = (rows.get(item.itemKey)?.amount || 0) + item.amount
        if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('invalid craft extraction baseline amount')
        rows.set(item.itemKey, { ...item, amount })
      }
      return [...rows.values()].filter(row => row.amount > 0)
    }
    for (const key of ['physicalTotals', 'physicalLedgerTotals', 'recoveryBaseline', 'recoveryLedgerBaseline']) {
      if (Array.isArray(data[key])) data[key] = rebase(data[key])
    }
    if (data.recoveryIntent) {
      for (const key of ['baseline', 'ledgerBaseline']) {
        if (Array.isArray(data.recoveryIntent[key])) data.recoveryIntent[key] = rebase(data.recoveryIntent[key])
      }
    }
    this.db.prepare('UPDATE craft_operations SET data_json = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?')
      .run(JSON.stringify(compactCraftSnapshots(data, this.db)), reservationId)
  }

  removeBalanceItems (ownerUuid, items) {
    this.transaction(() => {
      for (const item of items) {
        this.upsertItem(item)
        this.adjustBalance(ownerUuid, item.itemKey, -item.amount)
      }
    })
  }

  getItemsByItemId (itemId) {
    return this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE item_id = ?
      ORDER BY nbt_json = '' DESC, created_at ASC
    `).all(itemId)
  }

  getOwnerItemsByItemId (ownerUuid, itemId) {
    return this.db.prepare(`
      -- Materialize the target identities before evaluating reservation JSON.
      -- Otherwise SQLite may calculate availability for the whole owner first,
      -- repeatedly parsing an unrelated interrupted order's large journal.
      WITH candidates AS MATERIALIZED (
        SELECT b.owner_uuid AS ownerUuid, b.item_key AS itemKey, b.amount AS balance,
               i.item_id AS itemId, i.display_name AS displayName,
               i.nbt_json AS nbtJson, i.meta_json AS metaJson, i.created_at AS createdAt
        FROM balances b JOIN items i ON i.item_key = b.item_key
        WHERE b.owner_uuid = ? AND i.item_id = ? AND b.amount > 0
      ), available AS MATERIALIZED (
        SELECT c.*, c.balance - COALESCE((SELECT SUM(r.amount)
          FROM ${this.effectiveInventoryReservationsSql()} r
          WHERE r.owner_uuid = c.ownerUuid AND r.item_key = c.itemKey), 0) AS amount
        FROM candidates c
      )
      SELECT ownerUuid, itemKey, amount, itemId, displayName, nbtJson, metaJson
      FROM available WHERE amount > 0
      ORDER BY nbtJson = '' DESC, createdAt ASC
    `).all(ownerUuid, itemId)
  }

  getOwnerItemsByItemKey (ownerUuid, itemKey) {
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid, b.item_key AS itemKey,
             b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
               WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) AS amount,
             i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ? AND i.item_key = ?
        AND b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
          WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) > 0
      ORDER BY i.created_at ASC
    `).all(ownerUuid, itemKey)
  }

  // Read-only loose-stock snapshot for crafting previews. Keeping the query
  // here avoids initializing CraftLedger (and its schema) on a preview path.
  getCraftAvailableItems (ownerUuid) {
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid, b.item_key AS itemKey,
             b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
               WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) AS amount,
             i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM balances b JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ? AND b.amount - COALESCE((SELECT SUM(r.amount)
        FROM ${this.effectiveInventoryReservationsSql()} r WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) > 0
      ORDER BY i.item_id, i.created_at
    `).all(String(ownerUuid || ''))
  }

  getOwnerBalances (ownerUuid) {
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid, b.item_key AS itemKey, b.amount,
             i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ? AND b.amount > 0
      ORDER BY i.item_id, i.created_at
    `).all(ownerUuid)
  }

  ownerLabel (ownerUuid) {
    if (ownerUuid === this.momoOwner) return 'momo'
    if (ownerUuid.startsWith('vault:')) {
      const row = this.db.prepare('SELECT name FROM custom_warehouses WHERE name_lower = ? LIMIT 1').get(ownerUuid.slice(6))
      return row ? `仓库:${row.name}` : ownerUuid
    }
    if (ownerUuid.startsWith('name:')) return ownerUuid.slice(5)
    const row = this.db.prepare('SELECT username FROM players WHERE uuid = ? LIMIT 1').get(ownerUuid)
    return row?.username || ownerUuid
  }

  ownerTotalAmount (ownerUuid) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS amount
      FROM balances
      WHERE owner_uuid = ? AND amount > 0
    `).get(ownerUuid)
    return row.amount || 0
  }

  isPlayerOwnerAccessible (playerUuid, ownerUuid) {
    if (!ownerUuid) return false
    if (ownerUuid === playerUuid) return this.hasPersonalWarehouse(playerUuid)
    if (ownerUuid.startsWith('vault:')) {
      return this.isCustomWarehouseMember(ownerUuid.slice(6), playerUuid)
    }
    return false
  }

  getEffectiveDefaultOwnerUuid (playerUuid) {
    const configured = this.getPlayerDefaultOwnerUuid(playerUuid)
    if (this.isPlayerOwnerAccessible(playerUuid, configured)) return configured
    if (this.hasPersonalWarehouse(playerUuid)) return playerUuid
    const warehouse = this.db.prepare(`
      SELECT 'vault:' || warehouse_name_lower AS ownerUuid
      FROM custom_warehouse_members WHERE player_uuid = ?
      ORDER BY added_at ASC LIMIT 1
    `).get(playerUuid)
    return warehouse?.ownerUuid || ''
  }

  listWebOwnersForUser (user) {
    const defaultOwnerUuid = this.getEffectiveDefaultOwnerUuid(user.uuid)
    const markDefault = owner => ({ ...owner, isDefault: owner.ownerUuid === defaultOwnerUuid })
    const owners = []

    if (this.hasPersonalWarehouse(user.uuid)) {
      owners.push(markDefault({
        ownerUuid: user.uuid,
        label: user.username,
        type: 'personal',
        role: 'owner',
        totalAmount: this.ownerTotalAmount(user.uuid)
      }))
    }

    for (const row of this.db.prepare(`
      SELECT w.name_lower AS nameLower, w.name, m.role, COALESCE(SUM(b.amount), 0) AS totalAmount
      FROM custom_warehouse_members m
      JOIN custom_warehouses w ON w.name_lower = m.warehouse_name_lower
      LEFT JOIN balances b ON b.owner_uuid = 'vault:' || w.name_lower AND b.amount > 0
      WHERE m.player_uuid = ?
      GROUP BY w.name_lower
      ORDER BY w.name COLLATE NOCASE ASC
    `).all(user.uuid)) {
      owners.push(markDefault({ ownerUuid: `vault:${row.nameLower}`, label: `仓库:${row.name}`, type: 'custom', role: row.role, totalAmount: row.totalAmount }))
    }

    return owners
  }

  canWebUserAccessOwner (user, ownerUuid) {
    if (ownerUuid === user.uuid) return this.hasPersonalWarehouse(user.uuid)
    if (ownerUuid.startsWith('vault:')) {
      return this.isCustomWarehouseMember(ownerUuid.slice(6), user.uuid)
    }
    return false
  }

  getWebItemDetails (ownerUuid, itemKeys) {
    const keys = [...new Set(itemKeys)]
    if (!keys.length) return []
    const rows = this.db.prepare(`
      SELECT i.item_key AS itemKey, i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM items i WHERE i.item_key IN (${keys.map(() => '?').join(',')}) AND (
        EXISTS (SELECT 1 FROM balances b WHERE b.owner_uuid = ? AND b.item_key = i.item_key AND b.amount > 0)
        OR EXISTS (SELECT 1 FROM shulker_contents sc JOIN balances b ON b.item_key = sc.shulker_item_key
          WHERE sc.contained_item_key = i.item_key AND b.owner_uuid = ? AND b.amount > 0)
      )
    `).all(...keys, ownerUuid, ownerUuid)
    const contents = this.getShulkerContentsByBox(rows.filter(row => row.itemId.endsWith('shulker_box')).map(row => row.itemKey))
    return rows.map(row => ({ ...this.rowToItem(row), shulkerContents: contents.get(row.itemKey) || [] }))
  }

  getWebInventory (ownerUuid, viewerUuid = '') {
    const rows = this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid, i.item_key AS itemKey, i.item_id AS itemId,
             i.display_name AS displayName, i.nbt_json AS nbtJson,
             i.meta_json AS metaJson, b.amount,
             COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
                       WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) AS reserved
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ? AND b.amount > 0
      ORDER BY i.display_name COLLATE NOCASE ASC, i.item_key ASC
    `).all(ownerUuid)

    const shulkerKeys = rows.filter(row => row.itemId.endsWith('shulker_box')).map(row => row.itemKey)
    const shulkerContents = this.getShulkerContentsByBox(shulkerKeys)
    const contentKeys = [...shulkerContents.values()].flat().map(item => item.itemKey)
    const personalAliasLists = this.getPlayerItemAliases(viewerUuid, [...rows.map(row => row.itemKey), ...contentKeys])
    const personalDisplayNames = this.getPlayerItemDisplayNames(viewerUuid, [...rows.map(row => row.itemKey), ...contentKeys])
    const globalAliases = this.getGlobalAliasesForItems([...rows.map(row => row.itemKey), ...contentKeys], viewerUuid)
    const totalAmount = rows.reduce((sum, row) => sum + row.amount, 0)
    // 预留中：任务已挂起但账还没扣的数量。页面要展示"可取"口径，
    // 避免任务进行中数字虚高、玩家再下单被"库存已被其他任务占用"打回。
    const reservedAmount = rows.reduce((sum, row) => sum + Math.min(row.reserved, row.amount), 0)

    return {
      ownerUuid,
      ownerLabel: this.ownerLabel(ownerUuid),
      stats: {
        totalAmount,
        reservedAmount,
        itemTypes: rows.length
      },
      items: rows.map(row => {
        const personalAliases = personalAliasLists.get(row.itemKey) || []
        const personalAlias = personalAliases[0] || ''
        const personalDisplayName = personalDisplayNames.get(row.itemKey) || ''
        const contents = (shulkerContents.get(row.itemKey) || []).map(item => {
          const contentAliases = personalAliasLists.get(item.itemKey) || []
          const contentAlias = contentAliases[0] || ''
          const contentDisplayName = personalDisplayNames.get(item.itemKey) || ''
          return {
            ...item,
            adminDisplayName: item.displayName,
            globalAliases: globalAliases.get(item.itemKey) || [],
            personalAliases: contentAliases,
            personalAlias: contentAlias,
            personalDisplayName: contentDisplayName,
            displayName: contentDisplayName || item.displayName
          }
        })
        return {
          ...this.rowToItem(row),
          baseDisplayName: this.catalog?.getDisplayName(row.itemId) || '',
          adminDisplayName: row.displayName,
          globalAliases: globalAliases.get(row.itemKey) || [],
          personalAliases,
          personalAlias,
          personalDisplayName,
          displayName: personalDisplayName || row.displayName,
          amount: row.amount,
          reserved: Math.min(row.reserved, row.amount),
          available: Math.max(0, row.amount - row.reserved),
          shortCode: this.shortCodeForItemKey(row.itemKey),
          shulkerContents: contents
        }
      })
    }
  }

  getShulkerContentsByBox (shulkerKeys) {
    const result = new Map()
    const keys = [...new Set(shulkerKeys || [])].filter(Boolean)
    if (!keys.length) return result
    const chunkSize = 500
    for (let offset = 0; offset < keys.length; offset += chunkSize) {
      const chunk = keys.slice(offset, offset + chunkSize)
      const placeholders = chunk.map(() => '?').join(',')
      const rows = this.db.prepare(`
        SELECT sc.shulker_item_key AS shulkerItemKey,
               sc.amount, sc.slot_count AS slotCount,
               i.item_key AS itemKey, i.item_id AS itemId, i.display_name AS displayName,
               i.nbt_json AS nbtJson, i.meta_json AS metaJson
        FROM shulker_contents sc
        JOIN items i ON i.item_key = sc.contained_item_key
        WHERE sc.shulker_item_key IN (${placeholders})
        ORDER BY i.display_name COLLATE NOCASE ASC
      `).all(...chunk)
      for (const row of rows) {
        const item = {
          ...this.rowToItem(row),
          baseDisplayName: this.catalog?.getDisplayName(row.itemId) || '',
          amount: row.amount,
          slotCount: row.slotCount,
          shortCode: this.shortCodeForItemKey(row.itemKey)
        }
        if (!result.has(row.shulkerItemKey)) result.set(row.shulkerItemKey, [])
        result.get(row.shulkerItemKey).push(item)
      }
    }
    return result
  }

  listWebTransactions (ownerUuid, limit = 80) {
    return this.db.prepare(`
      SELECT id, type, status, player_uuid AS playerUuid, username,
             items_json AS itemsJson, message, bot_id AS botId, bot_name AS botName,
             created_at AS createdAt
      FROM transactions
      WHERE player_uuid = ?
      ORDER BY id DESC
      LIMIT ?
    `).all(ownerUuid, limit).map(row => {
      let items = []
      try {
        items = JSON.parse(row.itemsJson || '[]')
      } catch {
        items = []
      }
      return {
        ...row,
        ownerLabel: this.ownerLabel(row.playerUuid),
        items: items.map(item => ({
          ...item,
          displayName: item.displayName || item.itemId,
          shortCode: this.shortCodeForItemKey(item.itemKey),
          amount: Number(item.amount || 0)
        }))
      }
    })
  }

  getQuotaSlots (ownerUuid, defaultSlots) {
    const row = this.db.prepare(`
      SELECT quota_slots AS quotaSlots
      FROM player_quotas
      WHERE owner_uuid = ?
    `).get(ownerUuid)
    const referralBonus = this.hasPersonalWarehouse(ownerUuid) ? this.referrals.bonusSlots(ownerUuid) : 0
    return (row ? row.quotaSlots : defaultSlots) + referralBonus
  }

  getQuotaOverride (ownerUuid) {
    const row = this.db.prepare(`
      SELECT quota_slots AS quotaSlots, updated_at AS updatedAt
      FROM player_quotas WHERE owner_uuid = ?
    `).get(ownerUuid)
    return row || null
  }

  clearQuotaSlots (ownerUuid) {
    return this.db.prepare('DELETE FROM player_quotas WHERE owner_uuid = ?').run(ownerUuid).changes
  }

  setQuotaSlots (ownerUuid, slots) {
    this.db.prepare(`
      INSERT INTO player_quotas (owner_uuid, quota_slots, updated_at)
      VALUES (?, ?, CURRENT_TIMESTAMP)
      ON CONFLICT(owner_uuid) DO UPDATE SET
        quota_slots = excluded.quota_slots,
        updated_at = CURRENT_TIMESTAMP
    `).run(ownerUuid, slots)
  }

  getOwnerTotalByItemId (ownerUuid, itemId) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(b.amount), 0) AS amount
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ? AND i.item_id = ?
    `).get(ownerUuid, itemId)
    return row.amount
  }

  getOwnerTotalByItemKey (ownerUuid, itemKey) {
    const row = this.db.prepare(`
      SELECT COALESCE(SUM(amount), 0) AS amount
      FROM balances
      WHERE owner_uuid = ? AND item_key = ?
    `).get(ownerUuid, itemKey)
    return row.amount
  }

  availableShulkerCountSql (locatedOnly) {
    const stock = locatedOnly
      ? `MIN(b.amount, (SELECT COALESCE(SUM(s.amount), 0) FROM slot_ledger s
          WHERE s.owner_uuid = b.owner_uuid AND s.item_key = b.item_key))`
      : 'b.amount'
    return `(${stock} - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
      WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0))`
  }

  // 库存查询保留待定位资产；取货规划只使用有木桶位置记录的源盒。
  getOwnerShulkersContainingItemId (ownerUuid, itemId, { locatedOnly = false } = {}) {
    const available = this.availableShulkerCountSql(locatedOnly)
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid,
             sc.shulker_item_key AS shulkerItemKey,
             box.item_id AS shulkerItemId,
             box.display_name AS shulkerDisplayName,
             box.nbt_json AS shulkerNbtJson,
             box.meta_json AS shulkerMetaJson,
             ${available} AS shulkerAmount,
             sc.contained_item_id AS containedItemId,
             sc.contained_item_key AS containedItemKey,
             contained.display_name AS containedDisplayName,
             GROUP_CONCAT(DISTINCT contained.display_name) AS containedDisplayNames,
             SUM(sc.amount) AS containedAmount,
             SUM(sc.slot_count) AS slotCount,
             (SELECT COALESCE(SUM(all_sc.slot_count), 0)
              FROM shulker_contents all_sc
              WHERE all_sc.shulker_item_key = sc.shulker_item_key) AS totalSlotCount,
             (SELECT COALESCE(SUM(all_sc.amount), 0)
              FROM shulker_contents all_sc
              WHERE all_sc.shulker_item_key = sc.shulker_item_key) AS boxContainedAmount,
             SUM(sc.amount) * (${available}) AS totalContainedAmount
      FROM shulker_contents sc
      JOIN balances b ON b.item_key = sc.shulker_item_key
      JOIN items box ON box.item_key = sc.shulker_item_key
      JOIN items contained ON contained.item_key = sc.contained_item_key
      WHERE b.owner_uuid = ?
        AND ${available} > 0
        AND sc.contained_item_id = ?
        AND sc.amount > 0
      GROUP BY b.owner_uuid, sc.shulker_item_key, sc.contained_item_key
      ORDER BY totalContainedAmount DESC, box.display_name COLLATE NOCASE ASC
    `).all(ownerUuid, itemId)
  }

  getOwnerShulkersContainingItemKey (ownerUuid, itemKey, { locatedOnly = false } = {}) {
    const available = this.availableShulkerCountSql(locatedOnly)
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid,
             sc.shulker_item_key AS shulkerItemKey,
             box.item_id AS shulkerItemId,
             box.display_name AS shulkerDisplayName,
             box.nbt_json AS shulkerNbtJson,
             box.meta_json AS shulkerMetaJson,
             ${available} AS shulkerAmount,
             sc.contained_item_id AS containedItemId,
             sc.contained_item_key AS containedItemKey,
             contained.display_name AS containedDisplayName,
             contained.display_name AS containedDisplayNames,
             sc.amount AS containedAmount,
             sc.slot_count AS slotCount,
             (SELECT COALESCE(SUM(all_sc.slot_count), 0)
              FROM shulker_contents all_sc
              WHERE all_sc.shulker_item_key = sc.shulker_item_key) AS totalSlotCount,
             (SELECT COALESCE(SUM(all_sc.amount), 0)
              FROM shulker_contents all_sc
              WHERE all_sc.shulker_item_key = sc.shulker_item_key) AS boxContainedAmount,
             sc.amount * (${available}) AS totalContainedAmount
      FROM shulker_contents sc
      JOIN balances b ON b.item_key = sc.shulker_item_key
      JOIN items box ON box.item_key = sc.shulker_item_key
      JOIN items contained ON contained.item_key = sc.contained_item_key
      WHERE b.owner_uuid = ?
        AND ${available} > 0
        AND sc.contained_item_key = ?
        AND sc.amount > 0
      ORDER BY totalContainedAmount DESC, box.display_name COLLATE NOCASE ASC
    `).all(ownerUuid, itemKey)
  }

  getOwnerCraftShulkerContents (ownerUuid) {
    const available = this.availableShulkerCountSql(true)
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid,
             sc.shulker_item_key AS sourceShulkerItemKey,
             box.item_id AS sourceShulkerItemId,
             box.display_name AS sourceShulkerDisplayName,
             box.nbt_json AS sourceShulkerNbtJson,
             box.meta_json AS sourceShulkerMetaJson,
             sc.contained_item_key AS itemKey,
             sc.contained_item_id AS itemId,
             sc.amount AS sourceContainedAmountPerBox,
             sc.slot_count AS slotCount,
             ${available} AS sourceBoxCount,
             contained.display_name AS displayName,
             contained.nbt_json AS nbtJson,
             contained.meta_json AS metaJson
      FROM shulker_contents sc
      JOIN balances b ON b.item_key = sc.shulker_item_key
      JOIN items box ON box.item_key = sc.shulker_item_key
      JOIN items contained ON contained.item_key = sc.contained_item_key
      WHERE b.owner_uuid = ?
        AND box.item_id LIKE '%shulker_box'
        AND sc.amount > 0
        AND ${available} > 0
      ORDER BY contained.item_id, sc.amount DESC, sc.shulker_item_key
    `).all(String(ownerUuid || ''))
  }

  getCraftAvailableRows (ownerUuid) {
    const owner = String(ownerUuid || '')
    const loose = this.getCraftAvailableItems(owner)
    if (!this.isQuickShulkerExtractionEnabled(owner)) return loose
    const filled = this.getShulkerContentsByBox(loose.filter(row => row.itemId.endsWith('shulker_box')).map(row => row.itemKey))
    const boxed = this.getOwnerCraftShulkerContents(owner).map(row => {
      const perBox = Number(row.sourceContainedAmountPerBox)
      const boxes = Number(row.sourceBoxCount)
      const amount = perBox * boxes
      if (!Number.isSafeInteger(perBox) || perBox <= 0 ||
          !Number.isSafeInteger(boxes) || boxes <= 0 ||
          !Number.isSafeInteger(amount) || amount <= 0) {
        throw new Error(`invalid available shulker contents for craft: ${row.itemKey}`)
      }
      return {
        ownerUuid: row.ownerUuid,
        itemKey: row.itemKey,
        itemId: row.itemId,
        displayName: row.displayName,
        nbtJson: row.nbtJson || '',
        metaJson: row.metaJson || '',
        amount,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: row.sourceShulkerItemKey,
        sourceShulkerItemId: row.sourceShulkerItemId,
        sourceShulkerDisplayName: row.sourceShulkerDisplayName,
        sourceShulkerNbtJson: row.sourceShulkerNbtJson || '',
        sourceShulkerMetaJson: row.sourceShulkerMetaJson || '',
        sourceContainedAmountPerBox: perBox,
        sourceBoxesAvailable: boxes,
        reservationItemKey: row.sourceShulkerItemKey,
        reservationAmount: boxes
      }
    })
    return [...loose.filter(row => !filled.get(row.itemKey)?.length), ...boxed]
  }

  findOwnerShulkersByContainedDisplayQuery (ownerUuid, query) {
    const text = String(query || '').trim()
    if (!text) return []
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid,
             sc.shulker_item_key AS shulkerItemKey,
             box.item_id AS shulkerItemId,
             box.display_name AS shulkerDisplayName,
             box.nbt_json AS shulkerNbtJson,
             box.meta_json AS shulkerMetaJson,
             b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
               WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) AS shulkerAmount,
             sc.contained_item_id AS containedItemId,
             GROUP_CONCAT(DISTINCT contained.display_name) AS containedDisplayNames,
             SUM(sc.amount) AS containedAmount,
             SUM(sc.slot_count) AS slotCount,
             SUM(sc.amount) * (b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
               WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0)) AS totalContainedAmount
      FROM shulker_contents sc
      JOIN balances b ON b.item_key = sc.shulker_item_key
      JOIN items box ON box.item_key = sc.shulker_item_key
      JOIN items contained ON contained.item_key = sc.contained_item_key
      WHERE b.owner_uuid = ?
        AND b.amount - COALESCE((SELECT SUM(r.amount) FROM ${this.effectiveInventoryReservationsSql()} r
          WHERE r.owner_uuid = b.owner_uuid AND r.item_key = b.item_key), 0) > 0
        AND sc.amount > 0
        AND (
          lower(contained.display_name) = lower(?)
          OR replace(lower(contained.display_name), ' ', '') = replace(lower(?), ' ', '')
          OR lower(contained.display_name) LIKE '%' || lower(?) || '%'
          OR lower(contained.item_id) = lower(?)
        )
      GROUP BY b.owner_uuid, sc.shulker_item_key, sc.contained_item_id
      ORDER BY (lower(contained.display_name) = lower(?)
                OR replace(lower(contained.display_name), ' ', '') = replace(lower(?), ' ', '')) DESC,
               totalContainedAmount DESC,
               box.display_name COLLATE NOCASE ASC
      LIMIT 10
    `).all(ownerUuid, text, text, text, text, text, text)
  }

  findItemsByDisplayQuery (query, playerUuid = '') {
    const text = String(query || '').trim()
    if (!text) return []
    return this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE lower(display_name) = lower(?)
         OR replace(lower(display_name), ' ', '') = replace(lower(?), ' ', '')
         OR lower(display_name) LIKE '%' || lower(?) || '%'
         OR lower(item_id) = lower(?)
         OR EXISTS (
           SELECT 1 FROM global_item_aliases a
           WHERE a.item_key = items.item_key
             AND (a.alias_lower = lower(?) OR a.alias_lower LIKE '%' || lower(?) || '%')
             AND (? = '' OR NOT EXISTS (
               SELECT 1 FROM player_disabled_global_aliases d
               WHERE d.player_uuid = ? AND d.alias_lower = a.alias_lower
             ))
         )
         OR EXISTS (
           SELECT 1 FROM player_item_aliases pa
           WHERE pa.player_uuid = ? AND pa.item_key = items.item_key
             AND (pa.alias_lower = lower(?) OR pa.alias_lower LIKE '%' || lower(?) || '%')
         )
      ORDER BY (lower(display_name) = lower(?)
                OR replace(lower(display_name), ' ', '') = replace(lower(?), ' ', '')) DESC, created_at ASC
      LIMIT 10
    `).all(text, text, text, text, text, text, playerUuid, playerUuid, playerUuid, text, text, text, text)
  }

  findOwnerItemsByDisplayQuery (ownerUuid, query, playerUuid = '') {
    const text = String(query || '').trim()
    if (!text) return []
    return this.db.prepare(`
      SELECT b.owner_uuid AS ownerUuid, b.item_key AS itemKey, b.amount,
             i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.owner_uuid = ?
        AND b.amount > 0
        AND (
          lower(i.display_name) = lower(?)
          OR replace(lower(i.display_name), ' ', '') = replace(lower(?), ' ', '')
          OR lower(i.display_name) LIKE '%' || lower(?) || '%'
          OR lower(i.item_id) = lower(?)
          OR EXISTS (
            SELECT 1 FROM global_item_aliases a
            WHERE a.item_key = i.item_key
              AND (a.alias_lower = lower(?) OR a.alias_lower LIKE '%' || lower(?) || '%')
              AND (? = '' OR NOT EXISTS (
                SELECT 1 FROM player_disabled_global_aliases d
                WHERE d.player_uuid = ? AND d.alias_lower = a.alias_lower
              ))
          )
          OR EXISTS (
            SELECT 1 FROM player_item_aliases pa
            WHERE pa.player_uuid = ? AND pa.item_key = i.item_key
              AND (pa.alias_lower = lower(?) OR pa.alias_lower LIKE '%' || lower(?) || '%')
          )
        )
      ORDER BY (lower(i.display_name) = lower(?)
                OR replace(lower(i.display_name), ' ', '') = replace(lower(?), ' ', '')) DESC, i.created_at ASC
      LIMIT 10
    `).all(ownerUuid, text, text, text, text, text, text, playerUuid, playerUuid, playerUuid, text, text, text, text)
  }

  findItemByShortCode (code) {
    const text = String(code || '').trim().replace(/^#/, '').toLowerCase()
    if (!/^[0-9a-f]{6}$/.test(text)) return null
    const rows = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE lower(substr(item_key, instr(item_key, '|') + 1, 6)) = ?
      ORDER BY created_at ASC
      LIMIT 2
    `).all(text)
    if (rows.length === 1) return rows[0]
    if (rows.length > 1) {
      throw new Error(`短码 ${text} 匹配到多个物品，请使用完整 itemKey。`)
    }
    return null
  }

  upsertChest (chest) {
    this.db.prepare(`
      INSERT INTO chests (chest_id, x, y, z, block_name, last_seen_at)
      VALUES (@chestId, @x, @y, @z, @blockName, CURRENT_TIMESTAMP)
      ON CONFLICT(chest_id) DO UPDATE SET
        x = excluded.x,
        y = excluded.y,
        z = excluded.z,
        block_name = excluded.block_name,
        last_seen_at = CURRENT_TIMESTAMP
    `).run(chest)
  }

  listChests () {
    return this.db.prepare(`
      SELECT chest_id AS chestId, x, y, z, block_name AS blockName
      FROM chests
      ORDER BY y, x, z
    `).all()
  }

  // ---- 临时诊断查询（!物品诊断，2026-11 物品解析排查；排查完随命令一起移除）----
  debugRecentItems (limit = 25) {
    return this.db.prepare(`
      SELECT item_id, display_name, item_key, created_at
      FROM items
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(limit)
  }

  debugDuplicateItemKeys () {
    const dup = this.db.prepare(`
      SELECT item_id, COUNT(*) AS keyCount
      FROM items
      GROUP BY item_id
      HAVING keyCount > 1
      ORDER BY keyCount DESC
      LIMIT 30
    `).all()
    const detail = this.db.prepare(`
      SELECT item_key, display_name, created_at
      FROM items
      WHERE item_id = ?
      ORDER BY created_at DESC
      LIMIT 6
    `)
    return dup.map(row => ({ ...row, variants: detail.all(row.item_id) }))
  }

  debugChestSlotTotals (limit = 20) {
    return this.db.prepare(`
      SELECT i.item_id, i.display_name, SUM(s.amount) AS total
      FROM chest_slots s
      JOIN items i ON i.item_key = s.item_key
      GROUP BY s.item_key
      ORDER BY total DESC
      LIMIT ?
    `).all(limit)
  }

  listChestSlots (chestId = null) {
    return this.db.prepare(`
      SELECT c.chest_id AS chestId, c.x, c.y, c.z, c.block_name AS blockName,
             cs.slot, cs.item_key AS itemKey, cs.amount
      FROM chests c
      LEFT JOIN chest_slots cs ON cs.chest_id = c.chest_id
      ${chestId == null ? '' : 'WHERE c.chest_id = ?'}
      ORDER BY c.y, c.x, c.z, cs.slot
    `).all(...(chestId == null ? [] : [chestId]))
  }

  // 全仓同步前的清空：只清实物记录，格子账留着——随后逐桶重写时引擎要拿格子账当旧状态做对比。
  clearChests () {
    this.transaction(() => {
      this.db.prepare('DELETE FROM chest_slots').run()
      this.db.prepare('DELETE FROM chests').run()
    })
  }

  // 批量移除指定登记（拆除清理）。chest_slots 由外键级联或显式删除。
  // 桶没了，桶里的东西跟着没了：格子账对应行一并移除，并给主人留缺失异常。
  removeChests (chestIds) {
    if (!chestIds?.length) return
    this.transaction(() => {
      const deleteSlots = this.db.prepare('DELETE FROM chest_slots WHERE chest_id = ?')
      const deleteChest = this.db.prepare('DELETE FROM chests WHERE chest_id = ?')
      for (const chestId of chestIds) {
        deleteSlots.run(chestId)
        deleteChest.run(chestId)
      }
      this.dropSlotLedgerForChests(chestIds, '木桶已拆除移除登记')
    })
  }

  // 把某些木桶从格子账里拿掉：主人的东西随桶消失，登记缺失异常留痕。
  dropSlotLedgerForChests (chestIds, reason = '') {
    return this.transaction(() => this.dropSlotLedgerForChestsAllowed(chestIds, reason))
  }

  dropSlotLedgerForChestsAllowed (chestIds, reason = '') {
    for (const chestId of chestIds || []) {
      if (this.db.prepare('SELECT 1 FROM slot_ledger_pending WHERE chest_id = ? LIMIT 1').get(chestId)) throw new Error('木桶仍有待确认操作，请先回读恢复再移除登记。')
    }
    const itemCache = new Map()
    for (const chestId of chestIds || []) {
      const pos = parseChestId(chestId)
      if (!pos) continue
      for (const row of this.db.prepare('SELECT slot, owner_uuid AS ownerUuid, item_key AS itemKey, amount FROM slot_ledger WHERE x = ? AND y = ? AND z = ?')
        .all(pos.x, pos.y, pos.z)) {
        if (!itemCache.has(row.itemKey)) itemCache.set(row.itemKey, this.getItemByKey(row.itemKey))
        const item = itemCache.get(row.itemKey)
        if (item && row.ownerUuid) {
          this.accumulateInventoryMismatch(
            'missing',
            row.ownerUuid,
            this.getOwnerLabelForMismatch(row.ownerUuid),
            item,
            Number(row.amount),
            `${reason || '木桶移除'}：木桶 ${chestId} 第 ${row.slot} 格的${item.displayName} x${row.amount} 随木桶一起消失，账本已同步；留痕待管理员复核。`,
            Number(row.amount)
          )
        }
      }
      this.db.prepare('DELETE FROM slot_ledger WHERE x = ? AND y = ? AND z = ?').run(pos.x, pos.y, pos.z)
      this.db.prepare('DELETE FROM slot_ledger_temp WHERE x = ? AND y = ? AND z = ?').run(pos.x, pos.y, pos.z)
    }
  }

  // 全仓同步重写之后：格子账里还挂着、但已不在登记清单里的木桶（被拆掉）一并清掉；
  // 临时账里属于未登记木桶的空槽位行也顺手清掉。
  pruneSlotLedgerForUnregisteredChests () {
    const ids = this.db.prepare(`
      SELECT DISTINCT l.x, l.y, l.z FROM slot_ledger l
      LEFT JOIN chests c ON c.x = l.x AND c.y = l.y AND c.z = l.z
      WHERE c.chest_id IS NULL
    `).all().map(row => `${row.x},${row.y},${row.z}`)
    if (ids.length) this.dropSlotLedgerForChests(ids, '同步后不在登记清单的木桶')
    this.db.prepare(`
      DELETE FROM slot_ledger_temp WHERE reason = 'empty' AND NOT EXISTS (
        SELECT 1 FROM chests c WHERE c.x = slot_ledger_temp.x AND c.y = slot_ledger_temp.y AND c.z = slot_ledger_temp.z
      )
    `).run()
    return ids.length
  }

  clearInventoryData () {
    this.assertNoPendingCraftStrict()
    const counts = {
      balances: this.db.prepare('SELECT COUNT(*) AS count FROM balances').get().count,
      chestSlots: this.db.prepare('SELECT COUNT(*) AS count FROM chest_slots').get().count,
      chests: this.db.prepare('SELECT COUNT(*) AS count FROM chests').get().count,
      transactions: this.db.prepare('SELECT COUNT(*) AS count FROM transactions').get().count,
      shulkerContents: this.db.prepare('SELECT COUNT(*) AS count FROM shulker_contents').get().count,
      inventoryMismatches: this.db.prepare('SELECT COUNT(*) AS count FROM inventory_mismatches').get().count,
      items: this.db.prepare('SELECT COUNT(*) AS count FROM items').get().count,
      botRecoveryTasks: this.db.prepare('SELECT COUNT(*) AS count FROM bot_recovery_tasks').get().count,
      shulkerRepackRecoveries: this.db.prepare('SELECT COUNT(*) AS count FROM shulker_repack_recovery').get().count,
      accountedResiduals: this.db.prepare('SELECT COUNT(*) AS count FROM accounted_residuals').get().count
    }

    this.transaction(() => {
      this.db.prepare('DELETE FROM shulker_contents').run()
      this.db.prepare('DELETE FROM chest_slots').run()
      this.db.prepare('DELETE FROM chests').run()
      // 格子账先清（触发器会把 balances 归零），再清剩下的汇总和无着账
      this.db.prepare('DELETE FROM slot_ledger').run()
      this.db.prepare('DELETE FROM slot_ledger_temp').run()
      this.db.prepare('DELETE FROM slot_ledger_unlocated').run()
      this.db.prepare('DELETE FROM balances').run()
      this.db.prepare('DELETE FROM inventory_mismatches').run()
      this.db.prepare('DELETE FROM transactions').run()
      this.db.prepare('DELETE FROM player_item_name_overrides').run()
      this.db.prepare('DELETE FROM player_item_aliases').run()
      this.db.prepare('DELETE FROM player_item_display_names').run()
      this.db.prepare('DELETE FROM player_disabled_global_aliases').run()
      this.db.prepare('DELETE FROM bot_recovery_tasks').run()
      this.db.prepare('DELETE FROM shulker_repack_recovery').run()
      this.db.prepare('DELETE FROM accounted_residuals').run()
      this.db.prepare('DELETE FROM items').run()
    })

    return counts
  }

  // 已记入 momo 账、实物还在机器人背包里没入库的残留数量，按机器人和物品持久化：
  // 记账和入库之间进程重启后，同一批实物不能再记一次。
  getAccountedResidual (botId, itemKey) {
    const row = this.db.prepare('SELECT amount FROM accounted_residuals WHERE bot_id = ? AND item_key = ?')
      .get(String(botId || ''), String(itemKey || ''))
    return row ? row.amount : 0
  }

  addAccountedResidual (botId, itemKey, delta) {
    const change = Number(delta)
    if (!Number.isSafeInteger(change)) throw new Error('残留记账数量的变化必须是整数。')
    const id = String(botId || '')
    const key = String(itemKey || '')
    const current = this.getAccountedResidual(id, key)
    const next = Math.max(0, current + change)
    if (next === current) return current
    if (next === 0) {
      this.db.prepare('DELETE FROM accounted_residuals WHERE bot_id = ? AND item_key = ?').run(id, key)
    } else {
      this.db.prepare(`
        INSERT INTO accounted_residuals (bot_id, item_key, amount)
        VALUES (?, ?, ?)
        ON CONFLICT(bot_id, item_key) DO UPDATE SET
          amount = excluded.amount,
          updated_at = CURRENT_TIMESTAMP
      `).run(id, key, next)
    }
    return next
  }

  // 标记只对还在背包里的实物有意义。物品已被别的流程入库或者丢失时，多出来的
  // 部分作废，免得以后同种物品的残留被少记。
  trimAccountedResidual (botId, heldByKey) {
    const id = String(botId || '')
    const rows = this.db.prepare('SELECT item_key AS itemKey, amount FROM accounted_residuals WHERE bot_id = ?').all(id)
    for (const row of rows) {
      const held = Number(heldByKey.get(row.itemKey) || 0)
      if (held < row.amount) this.addAccountedResidual(id, row.itemKey, held - row.amount)
    }
  }

  getItemByKey (itemKey) {
    const row = this.db.prepare(`
      SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson
      FROM items
      WHERE item_key = ?
    `).get(itemKey)
    return row || null
  }

  // ---- 格子级账本核心 ----
  // 一个木桶的实物记录被整桶改写时，让格子账跟着实物走。所有「桶里的东西变了」都经过这里，
  // 所以存货、取货、回存、拆盒、合成、装盒、同步都不用各自去改账本。
  // 旧状态取自格子账自己（slot_ledger / slot_ledger_temp），不看 chest_slots：!同步 会先清空
  // 实物记录再逐桶重写，拿 chest_slots 当旧状态会把整桶都当成新出现的无主物品。
  // context：
  //   cause       'withdraw' | 'deposit' | 'return' | 'craft' | 'packing' | 'shulker' | 'sync' | 'startup' ...
  //   owner       这次往桶里放东西的主人（存入/回存），新出现或变多的物品记到它名下
  //   ownerByKey  { [itemKey]: ownerUuid }、ownerBySlot { [slot]: ownerUuid }：更细的主人指定
  //   takes       已确认取出的槽位、主人、精确键和累计数量。旧 takeKeys 仅作复核提示。
  // 返回本次账本变动明细（added / removed / increased / decreased / conflicts）。
  mergeSlotLedgerContexts (contexts) {
    const result = {}
    const takeKeys = new Set()
    const takes = new Map()
    const owners = { ownerByKey: Object.create(null), ownerBySlot: Object.create(null) }
    const creditClaims = Object.create(null)
    const claims = new Map()
    for (const context of contexts) {
      if (!context || typeof context !== 'object' || Array.isArray(context)) throw new Error('格子账操作上下文无效。')
      if (context.owner && result.owner && String(context.owner) !== result.owner) throw new Error('同一木桶的待确认主人冲突，请先回读核对。')
      if (context.owner) result.owner = String(context.owner)
      if (context.cause) result.cause = String(context.cause)
      if (context.sourceBoxTake) {
        const { slot, itemKey, ownerUuid, boxSignature, playerSlots } = context.sourceBoxTake
        const signature = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)
        if (!Number.isSafeInteger(slot) || slot < 0 || !itemKey || !ownerUuid || !signature(boxSignature) ||
            !Array.isArray(playerSlots) || playerSlots.length !== 36 ||
            playerSlots.some(value => value !== null && !signature(value))) {
          throw new Error('源潜影盒取货恢复记录无效。')
        }
        const take = { slot, itemKey, ownerUuid, boxSignature, playerSlots }
        if (result.sourceBoxTake && JSON.stringify(result.sourceBoxTake) !== JSON.stringify(take)) {
          throw new Error('同一木桶存在不同的源潜影盒待核对记录。')
        }
        result.sourceBoxTake = take
      }
      for (const key of context.takeKeys || []) takeKeys.add(String(key))
      for (const take of context.takes || []) {
        const { slot, ownerUuid, itemKey, amount } = take
        if (!Number.isSafeInteger(slot) || slot < 0 || !ownerUuid || !itemKey || !Number.isSafeInteger(amount) || amount <= 0) {
          throw new Error('已确认取货的槽位、归属或数量无效。')
        }
        const id = JSON.stringify([slot, ownerUuid, itemKey])
        if ((takes.get(id)?.amount || 0) < amount) takes.set(id, { slot, ownerUuid, itemKey, amount })
      }
      for (const name of ['ownerByKey', 'ownerBySlot']) {
        const entries = context[name] instanceof Map ? context[name] : Object.entries(context[name] || {})
        for (const [key, value] of entries) {
          const owner = String(value || '')
          if (!owner) continue
          if (owners[name][key] && owners[name][key] !== owner) throw new Error('待确认物品的主人冲突，请先回读核对。')
          owners[name][key] = owner
        }
      }
      const credits = Array.isArray(context.creditClaims)
        ? context.creditClaims
        : [...(context.creditClaims instanceof Map ? context.creditClaims : Object.entries(context.creditClaims || {}))].map(([itemKey, limit]) => ({ itemKey, limit, ownerUuid: this.slotContentHint(context, -1, itemKey) }))
      for (const claim of credits) {
        const limit = Number(claim.limit)
        if (!claim.ownerUuid || !claim.itemKey || !Number.isSafeInteger(limit) || limit < 0) throw new Error('回存核销数量或归属无效。')
        const id = JSON.stringify([String(claim.ownerUuid), String(claim.itemKey)])
        creditClaims[id] = { ownerUuid: String(claim.ownerUuid), itemKey: String(claim.itemKey), limit: Math.max(creditClaims[id]?.limit || 0, limit) }
      }
      for (const claim of context.claims || []) {
        const limit = Number(claim.limit)
        const slots = new Set((claim.slots || []).map(Number))
        if (!claim.ownerUuid || !claim.itemKey || !Number.isSafeInteger(limit) || limit < 0 || [...slots].some(slot => !Number.isSafeInteger(slot) || slot < 0)) throw new Error('无着账取货证据无效。')
        for (const previous of claims.values()) {
          if (previous.ownerUuid !== String(claim.ownerUuid) && previous.itemKey === String(claim.itemKey) && previous.slots.some(slot => slots.has(slot))) {
            throw new Error('同一 momo 格子的无着账取货主人冲突，请先回读核对。')
          }
        }
        const id = JSON.stringify([String(claim.ownerUuid), String(claim.itemKey)])
        const previous = claims.get(id)
        claims.set(id, { ownerUuid: String(claim.ownerUuid), itemKey: String(claim.itemKey), slots: [...new Set([...(previous?.slots || []), ...slots])], limit: Math.max(previous?.limit || 0, limit) })
      }
    }
    for (const claim of Object.values(creditClaims)) {
      const hinted = owners.ownerByKey[claim.itemKey] || result.owner
      if (hinted && hinted !== claim.ownerUuid) throw new Error('回存核销主人与待确认物品主人冲突。')
    }
    if (takes.size) result.takes = [...takes.values()]
    if (takeKeys.size) result.takeKeys = [...takeKeys]
    for (const name of ['ownerByKey', 'ownerBySlot']) if (Object.keys(owners[name]).length) result[name] = owners[name]
    if (Object.keys(creditClaims).length) result.creditClaims = Object.values(creditClaims)
    if (claims.size) result.claims = [...claims.values()]
    return result
  }

  markSlotLedgerPending (chestId, context = {}, botId = this.transactionContext.getStore()?.botId || '') {
    if (!parseChestId(chestId)) throw new Error('待确认木桶坐标无效。')
    const id = String(botId || '')
    return this.transaction(() => {
      const row = this.db.prepare('SELECT context_json AS contextJson FROM slot_ledger_pending WHERE chest_id = ? AND bot_id = ?').get(chestId, id)
      const merged = this.mergeSlotLedgerContexts([row ? JSON.parse(row.contextJson) : {}, context])
      this.db.prepare(`
        INSERT INTO slot_ledger_pending (chest_id, bot_id, context_json) VALUES (?, ?, ?)
        ON CONFLICT(chest_id, bot_id) DO UPDATE SET context_json = excluded.context_json
      `).run(chestId, id, JSON.stringify(merged))
      return merged
    })
  }

  hasPendingSlotLedger () {
    return Boolean(this.db.prepare('SELECT 1 FROM slot_ledger_pending LIMIT 1').get())
  }

  listSlotLedgerPending () {
    return this.db.prepare('SELECT chest_id AS chestId, bot_id AS botId, context_json AS contextJson, created_at AS createdAt FROM slot_ledger_pending ORDER BY created_at, chest_id, bot_id')
      .all().map(row => ({ chestId: row.chestId, botId: row.botId, context: this.mergeSlotLedgerContexts([JSON.parse(row.contextJson)]), createdAt: row.createdAt }))
  }

  clearSlotLedgerPending (chestId, botId = this.transactionContext.getStore()?.botId || '') {
    return this.db.prepare('DELETE FROM slot_ledger_pending WHERE chest_id = ? AND bot_id = ?').run(chestId, String(botId || '')).changes
  }

  settleSlotLedgerClaims (changes, context) {
    const remaining = new Map()
    for (const change of [...changes.removed, ...changes.decreased]) {
      if (change.ownerUuid !== this.momoOwner) continue
      const id = JSON.stringify([change.slot, change.itemKey])
      remaining.set(id, (remaining.get(id) || 0) + change.amount)
    }
    for (const claim of context.claims || []) {
      let left = claim.limit
      for (const slot of claim.slots) {
        const id = JSON.stringify([Number(slot), claim.itemKey])
        const used = Math.min(left, remaining.get(id) || 0)
        if (!used) continue
        const consumed = this.consumeUnlocatedClaim(claim.ownerUuid, claim.itemKey, used)
        left -= consumed
        remaining.set(id, (remaining.get(id) || 0) - consumed)
      }
    }
    for (const claim of context.creditClaims || []) {
      let left = claim.limit
      for (const change of [...changes.added, ...changes.increased]) {
        if (change.unowned || change.ownerUuid !== claim.ownerUuid || change.itemKey !== claim.itemKey) continue
        const used = this.consumeUnlocatedClaim(claim.ownerUuid, claim.itemKey, Math.min(left, change.amount))
        left -= used
      }
      changes.creditedClaims ||= []
      const used = claim.limit - left
      if (used) changes.creditedClaims.push({ ownerUuid: claim.ownerUuid, itemKey: claim.itemKey, amount: used })
    }
  }

  replaceChestSlots (chestId, slots, context = {}) {
    if (!Array.isArray(slots)) throw new Error('木桶回读必须提供完整槽位数组。')
    const seen = new Set()
    for (const slot of slots) {
      if (!slot?.itemKey || !Number.isSafeInteger(Number(slot.slot)) || Number(slot.slot) < 0 ||
          !Number.isSafeInteger(Number(slot.amount)) || Number(slot.amount) <= 0 || seen.has(Number(slot.slot))) throw new Error('木桶回读的格位或数量无效。')
      seen.add(Number(slot.slot))
    }
    context = this.mergeSlotLedgerContexts([context])
    return this.transaction(() => {
      const changes = { added: [], removed: [], increased: [], decreased: [], conflicts: [], reidentified: [] }
      const list = Array.isArray(slots) ? slots : []
      // 先登记物品档案：下面写格子账时物品键要能过外键（第一次出现的新物品）
      for (const slot of list) this.upsertItem(slot)
      const pos = parseChestId(chestId)
      if (pos) {
        const ledger = new Map(this.db.prepare(`
          SELECT slot, owner_uuid AS ownerUuid, item_key AS itemKey, amount
          FROM slot_ledger WHERE x = ? AND y = ? AND z = ?
        `).all(pos.x, pos.y, pos.z).map(row => [Number(row.slot), row]))
        const next = new Map()
        for (const slot of list) {
          const index = Number(slot?.slot)
          const amount = Number(slot?.amount)
          if (!Number.isInteger(index) || !slot?.itemKey || !(amount > 0)) continue
          next.set(index, { itemKey: String(slot.itemKey), amount })
        }
        const removeLedger = this.db.prepare('DELETE FROM slot_ledger WHERE x = ? AND y = ? AND z = ? AND slot = ?')
        const setLedgerAmount = this.db.prepare('UPDATE slot_ledger SET amount = ?, updated_at = CURRENT_TIMESTAMP WHERE x = ? AND y = ? AND z = ? AND slot = ?')
        const insertLedger = this.db.prepare('INSERT INTO slot_ledger (x, y, z, slot, owner_uuid, item_key, amount) VALUES (?, ?, ?, ?, ?, ?, ?)')
        const removeTemp = this.db.prepare('DELETE FROM slot_ledger_temp WHERE x = ? AND y = ? AND z = ? AND slot = ?')
        const insertTemp = this.db.prepare(`
          INSERT INTO slot_ledger_temp (x, y, z, slot, item_key, amount, reason, candidate_json)
          VALUES (?, ?, ?, ?, '', 0, 'empty', '[]')
          ON CONFLICT(x, y, z, slot) DO UPDATE SET item_key = '', amount = 0, reason = 'empty', candidate_json = '[]'
        `)
        const visited = new Set([...ledger.keys(), ...next.keys()])
        for (const index of visited) {
          const prev = ledger.get(index) || null
          const cur = next.get(index) || null
          if (!cur) {
            // 格子空了：东西离开了这一格，格子回到临时账的空槽位
            if (prev) {
              removeLedger.run(pos.x, pos.y, pos.z, index)
              changes.removed.push({ slot: index, ownerUuid: prev.ownerUuid, itemKey: prev.itemKey, amount: Number(prev.amount) })
            }
            insertTemp.run(pos.x, pos.y, pos.z, index)
            continue
          }
          if (prev && prev.itemKey === cur.itemKey) {
            if (Number(prev.amount) === cur.amount) continue
            setLedgerAmount.run(cur.amount, pos.x, pos.y, pos.z, index)
            const delta = cur.amount - Number(prev.amount)
            const change = { slot: index, ownerUuid: prev.ownerUuid, itemKey: cur.itemKey, amount: Math.abs(delta) }
            if (delta < 0) changes.decreased.push(change)
            else {
              // 格子里原有的东西变多了：这一格是谁的，多出来的就是谁的
              const hinted = this.slotContentHint(context, index, cur.itemKey)
              if (hinted && hinted !== prev.ownerUuid) changes.conflicts.push({ ...change, hintedOwnerUuid: hinted })
              changes.increased.push(change)
            }
            continue
          }
          // Same-name server updates retain ownership only at the same slot
          // with unchanged quantity. Exact keys remain distinct everywhere else.
          const hinted = this.slotContentHint(context, index, cur.itemKey)
          if (prev && Number(prev.amount) === cur.amount && (!hinted || hinted === prev.ownerUuid)) {
            const before = this.getItemByKey(prev.itemKey)
            const after = this.getItemByKey(cur.itemKey)
            const manual = this.db.prepare('SELECT 1 FROM items WHERE item_key IN (?, ?) AND display_name_manual = 1').get(prev.itemKey, cur.itemKey)
            if (!manual && sameSlotName(before, after)) {
              this.db.prepare('UPDATE slot_ledger SET item_key = ?, updated_at = CURRENT_TIMESTAMP WHERE x = ? AND y = ? AND z = ? AND slot = ?')
                .run(cur.itemKey, pos.x, pos.y, pos.z, index)
              changes.reidentified.push({ slot: index, ownerUuid: prev.ownerUuid, oldItemKey: prev.itemKey, itemKey: cur.itemKey, amount: cur.amount })
              this.addTransaction('item_identity_update', 'ok', prev.ownerUuid, this.getOwnerLabelForMismatch(prev.ownerUuid), [{ ...after, amount: cur.amount }],
                `同格同名物品更新；chest=${chestId}; slot=${index}; old=${prev.itemKey}; new=${cur.itemKey}; amount=${cur.amount}`)
              continue
            }
          }
          // 格子里出现了格子账不认识的物品（原来空着，或内容被整个换掉）
          if (prev) {
            removeLedger.run(pos.x, pos.y, pos.z, index)
            changes.removed.push({ slot: index, ownerUuid: prev.ownerUuid, itemKey: prev.itemKey, amount: Number(prev.amount) })
          }
          const resolved = this.resolveSlotContentOwner(context, index, cur, prev)
          insertLedger.run(pos.x, pos.y, pos.z, index, resolved.ownerUuid, cur.itemKey, cur.amount)
          removeTemp.run(pos.x, pos.y, pos.z, index)
          changes.added.push({ slot: index, ownerUuid: resolved.ownerUuid, itemKey: cur.itemKey, amount: cur.amount, unowned: resolved.unowned })
        }
        // 这个桶里剩下的临时账行只该是空槽位（迁移遗留的争议/无主行到这里就作废了）
        this.db.prepare("DELETE FROM slot_ledger_temp WHERE x = ? AND y = ? AND z = ? AND reason <> 'empty'").run(pos.x, pos.y, pos.z)
      }

      // Difference of confirmed physical snapshots, attributed to their reader
      // in the same transaction. A peer returning or taking the same item must
      // not change the conservation proof of another bot's interrupted craft.
      const botId = this.transactionContext.getStore()?.botId
      if (botId) {
        const deltas = new Map(this.db.prepare('SELECT item_key AS k, SUM(amount) AS n FROM chest_slots WHERE chest_id=? GROUP BY item_key')
          .all(chestId).map(row => [row.k, -row.n]))
        for (const slot of list) deltas.set(slot.itemKey, (deltas.get(slot.itemKey) || 0) + slot.amount)
        const add = this.db.prepare(`INSERT INTO bot_storage_movements VALUES(?,?,?)
          ON CONFLICT(bot_id,item_key) DO UPDATE SET amount=amount+excluded.amount`)
        for (const [key, delta] of deltas) if (delta) add.run(botId, key, delta)
      }
      this.db.prepare('DELETE FROM chest_slots WHERE chest_id = ?').run(chestId)
      const stmt = this.db.prepare(`
        INSERT INTO chest_slots (chest_id, slot, item_key, amount)
        VALUES (?, @slot, @itemKey, @amount)
      `)
      for (const slot of list) stmt.run(chestId, slot)
      this.settleSlotLedgerClaims(changes, context)
      this.recordSlotLedgerAnomalies(chestId, changes, context)
      return changes
    })
  }

  slotContentHint (context, slot, itemKey) {
    if (!context || typeof context !== 'object') return ''
    for (const [source, key] of [[context.ownerBySlot, slot], [context.ownerByKey, itemKey]]) {
      if (!source) continue
      const value = typeof source.get === 'function' ? source.get(key) : source[key]
      if (value) return String(value)
    }
    return context.owner ? String(context.owner) : ''
  }

  // 只有明确归属证据能给新增物品定主，不能按别人的无着账或同格盒子猜测归属。
  resolveSlotContentOwner (context, slot, content, prev) {
    const hinted = this.slotContentHint(context, slot, content.itemKey)
    if (hinted) return { ownerUuid: hinted, unowned: false }
    return { ownerUuid: this.momoOwner, unowned: true }
  }

  // 格子账跟着实物走之后，没人解释的变化要有迹可查：格子里的东西少了 → 登记缺失异常；
  // 无主物品兜底给了 momo → 登记多余异常。按槽位扣除已确认取货的数量。
  recordSlotLedgerAnomalies (chestId, changes, context = {}) {
    const takeKeys = new Set(context.takeKeys || [])
    const takes = new Map((context.takes || []).map(row => [JSON.stringify([row.slot, row.ownerUuid, row.itemKey]), row.amount]))
    const itemCache = new Map()
    const itemOf = itemKey => {
      if (!itemCache.has(itemKey)) itemCache.set(itemKey, this.getItemByKey(itemKey))
      return itemCache.get(itemKey)
    }
    const cause = String(context.cause || 'refresh')
    for (const change of [...changes.removed, ...changes.decreased]) {
      const confirmed = takes.get(JSON.stringify([change.slot, change.ownerUuid, change.itemKey])) || 0
      const missing = change.amount - confirmed
      if (!change.ownerUuid || missing <= 0) continue
      const reason = takeKeys.has(change.itemKey) ? '取货记录未能解释这部分槽位差额' : cause
      const item = itemOf(change.itemKey)
      if (!item) continue
      this.accumulateInventoryMismatch(
        'missing',
        change.ownerUuid,
        this.getOwnerLabelForMismatch(change.ownerUuid),
        item,
        missing,
        `格子账跟随实物：木桶 ${chestId} 第 ${change.slot} 格的${item.displayName}少了 ${missing} 个（${reason}），已按实物同步，待管理员复核。`,
        missing
      )
    }
    for (const change of changes.added) {
      if (!change.unowned || !(change.amount > 0)) continue
      const item = itemOf(change.itemKey)
      if (!item) continue
      this.accumulateInventoryMismatch(
        'extra',
        this.momoOwner,
        'momo',
        item,
        change.amount,
        `格子账跟随实物：木桶 ${chestId} 第 ${change.slot} 格出现了 ${change.amount} 个${item.displayName}，没有指定主人（${cause}），已划入 momo；请在 Web 管理页库存异常中转移给正确归属。`,
        change.amount
      )
    }
  }

  // ---- 无着账：账上有、但不指着某个格子 ----
  getUnlocatedAmount (ownerUuid, itemKey) {
    const row = this.db.prepare('SELECT amount FROM slot_ledger_unlocated WHERE owner_uuid = ? AND item_key = ?')
      .get(String(ownerUuid || ''), String(itemKey || ''))
    return Number(row?.amount || 0)
  }

  // 无着账加减与汇总触发器一起原子提交；不接受小数/溢出或静默失败。
  adjustUnlocated (ownerUuid, itemKey, delta) {
    const owner = String(ownerUuid || '')
    const key = String(itemKey || '')
    const change = Number(delta)
    if (!owner || !key) throw new Error('无着账缺少主人或物品。')
    if (!Number.isSafeInteger(change)) throw new Error('无着账调整数量必须是安全整数。')
    return this.transaction(() => {
      const current = this.getUnlocatedAmount(owner, key)
      const next = current + change
      const summary = this.getBalance(owner, key) + change
      if (!Number.isSafeInteger(next) || !Number.isSafeInteger(summary)) throw new Error('无着账数量超出安全整数范围。')
      if (next < 0) throw new Error(`无着账不够扣：${this.ownerLabel(owner)} ${key}`)
      if (change === 0) return current
      if (next === 0) {
        this.db.prepare('DELETE FROM slot_ledger_unlocated WHERE owner_uuid = ? AND item_key = ?').run(owner, key)
      } else {
        this.db.prepare(`
          INSERT INTO slot_ledger_unlocated (owner_uuid, item_key, amount)
          VALUES (?, ?, ?)
          ON CONFLICT(owner_uuid, item_key) DO UPDATE SET amount = excluded.amount, updated_at = CURRENT_TIMESTAMP
        `).run(owner, key, next)
      }
      return next
    })
  }

  consumeUnlocatedClaim (ownerUuid, itemKey, amount) {
    const requested = Number(amount)
    if (!Number.isSafeInteger(requested) || requested < 0) throw new Error('无着账核销数量必须是非负安全整数。')
    return this.transaction(() => {
      const used = Math.min(requested, this.getUnlocatedAmount(ownerUuid, itemKey))
      if (used > 0) this.adjustUnlocated(ownerUuid, itemKey, -used)
      return used
    })
  }

  moveUnlocatedItemKey (oldItemKey, newItemKey) {
    if (!oldItemKey || oldItemKey === newItemKey) return
    return this.transaction(() => {
      const rows = this.db.prepare('SELECT owner_uuid AS ownerUuid, amount FROM slot_ledger_unlocated WHERE item_key = ?').all(oldItemKey)
      for (const row of rows) {
        this.adjustUnlocated(row.ownerUuid, oldItemKey, -Number(row.amount))
        this.adjustUnlocated(row.ownerUuid, newItemKey, Number(row.amount))
      }
    })
  }

  moveOwnerLedger (fromOwnerUuid, toOwnerUuid) {
    const from = String(fromOwnerUuid || '')
    const to = String(toOwnerUuid || '')
    if (!from || !to) throw new Error('归属变更缺少主人。')
    if (from === to) return
    return this.transaction(() => {
      this.db.prepare('UPDATE slot_ledger SET owner_uuid = ?, updated_at = CURRENT_TIMESTAMP WHERE owner_uuid = ?').run(to, from)
      for (const row of this.db.prepare('SELECT item_key AS itemKey, amount FROM slot_ledger_unlocated WHERE owner_uuid = ?').all(from)) {
        this.adjustUnlocated(from, row.itemKey, -Number(row.amount))
        this.adjustUnlocated(to, row.itemKey, Number(row.amount))
      }
    })
  }

  // 选择合计在 [minimum, need] 的整格。贪心只是快路径，失败后做有界子集和，不能错过 6/5/5 中的 5+5。
  // 超大搜索明确拒绝，绝不退化为多划或拆分归属。
  pickWholeSlots (slots, need, { minimum = need } = {}) {
    if (!Number.isSafeInteger(need) || !Number.isSafeInteger(minimum) || minimum < 0 || need < minimum) throw new Error('整格划转数量无效。')
    if (minimum === 0) return []
    const sorted = [...slots].sort((a, b) => b.amount - a.amount)
    const greedy = []
    let total = 0
    for (const slot of sorted) {
      if (!Number.isSafeInteger(slot.amount) || slot.amount <= 0) throw new Error('格子账数量无效。')
      if (total + slot.amount <= need) {
        greedy.push(slot)
        total += slot.amount
        if (total >= minimum) return greedy
      }
    }
    const groups = new Map()
    for (const slot of sorted) {
      if (slot.amount > need) continue
      if (!groups.has(slot.amount)) groups.set(slot.amount, [])
      groups.get(slot.amount).push(slot)
    }
    const reachable = new Map([[0, null]])
    for (const [amount, rows] of groups) {
      let index = 0
      for (let size = 1; index < rows.length; size *= 2) {
        const chunk = rows.slice(index, index + size)
        index += chunk.length
        const value = amount * chunk.length
        for (const [sum, prev] of [...reachable]) {
          const next = sum + value
          if (next > need || reachable.has(next)) continue
          const node = { chunk, prev }
          if (next >= minimum) {
            const picks = []
            for (let entry = node; entry; entry = entry.prev) picks.push(...entry.chunk)
            return picks
          }
          reachable.set(next, node)
          if (reachable.size > 250000) throw new Error('整格组合过多，请选择明确的整格数量后重试；原账未改。')
        }
      }
    }
    return null
  }

  // 给已接任务留下可定位的货。只有无着账的预留继续按账面数量保护。
  transferableLocatedAmount (owner, key, amount) {
    const { reserved } = this.db.prepare(`SELECT COALESCE(SUM(r.amount), 0) AS reserved
      FROM ${this.effectiveInventoryReservationsSql()} r WHERE r.owner_uuid = ? AND r.item_key = ?`).get(owner, key)
    if (!reserved) return amount
    const balance = this.getBalance(owner, key)
    if (balance - amount < reserved) throw new Error('库存已被任务预留，请等待取货结束后重试。')
    return Math.min(amount, Math.max(0, balance - this.getUnlocatedAmount(owner, key) - reserved))
  }

  // 精确划转：整格之和可用无着账补齐，但绝不多划、少划或凭空造无着账找零。
  transferBalance (fromOwnerUuid, toOwnerUuid, itemKey, amount) {
    const from = String(fromOwnerUuid || '')
    const to = String(toOwnerUuid || '')
    const key = String(itemKey || '')
    const need = Number(amount)
    if (!from || !to || !key) throw new Error('划转缺少主人或物品。')
    if (!Number.isSafeInteger(need) || need < 0) throw new Error('划转数量必须是非负安全整数。')
    if (need === 0 || from === to) return { unlocated: 0, located: 0, total: 0 }
    return this.transaction(() => {
      const balance = this.getBalance(from, key)
      if (balance < need) {
        const item = this.getItemByKey(key)
        const name = item?.displayName || `…${key.slice(-6)}`
        throw new Error(`账实不符：「${name}」在 ${this.ownerLabel(from)} 账面只有 ${balance} 个，不够划 ${need} 个（差 ${need - balance} 个）。`)
      }
      if (!Number.isSafeInteger(this.getBalance(to, key) + need)) throw new Error('划转后数量超出安全整数范围。')
      const availableUnlocated = Math.min(need, this.getUnlocatedAmount(from, key))
      const slots = this.db.prepare(`
        SELECT x, y, z, slot, amount FROM slot_ledger
        WHERE owner_uuid = ? AND item_key = ? ORDER BY amount DESC, x, y, z, slot
      `).all(from, key)
      const maxLocated = this.transferableLocatedAmount(from, key, need)
      const picks = this.pickWholeSlots(slots, maxLocated, { minimum: need - availableUnlocated })
      if (!picks) throw new Error('一格只能属于一个主人，无法按此数量精确划转整格；请选择整格数量，原账未改。')
      const located = picks.reduce((sum, row) => sum + Number(row.amount), 0)
      const unlocated = need - located
      for (const slot of picks) {
        const chestId = `${slot.x},${slot.y},${slot.z}`
        if (this.db.prepare('SELECT 1 FROM slot_ledger_pending WHERE chest_id = ? LIMIT 1').get(chestId)) {
          throw new Error('木桶仍有机器人未确认的实物操作，请等待完成或同步后再转移；原账未改。')
        }
      }
      if (unlocated) {
        this.adjustUnlocated(from, key, -unlocated)
        this.adjustUnlocated(to, key, unlocated)
      }
      const move = this.db.prepare('UPDATE slot_ledger SET owner_uuid = ?, updated_at = CURRENT_TIMESTAMP WHERE x = ? AND y = ? AND z = ? AND slot = ? AND owner_uuid = ? AND item_key = ? AND amount = ?')
      for (const slot of picks) {
        if (move.run(to, slot.x, slot.y, slot.z, slot.slot, from, key, slot.amount).changes !== 1) throw new Error('格子账已变动，划转已回滚。')
      }
      return { unlocated, located, total: need }
    })
  }

  getInventorySlotSummaryMap (ownerUuids = []) {
    const owners = [...new Set((ownerUuids || []).map(value => String(value || '')).filter(Boolean))]
    const filtered = owners.length > 0 && owners.length <= 200
    const placeholders = filtered ? owners.map(() => '?').join(', ') : ''
    const ledgerWhere = filtered ? `WHERE owner_uuid IN (${placeholders})` : ''
    const unlocatedWhere = filtered ? `WHERE amount > 0 AND owner_uuid IN (${placeholders})` : 'WHERE amount > 0'
    const params = filtered ? owners : []
    const map = new Map()
    const ensure = (ownerUuid, itemKey) => {
      const id = `${ownerUuid}\0${itemKey}`
      let entry = map.get(id)
      if (!entry) {
        entry = { slotCount: 0, locatedAmount: 0, unlocatedAmount: 0 }
        map.set(id, entry)
      }
      return entry
    }
    for (const row of this.db.prepare(`
      SELECT owner_uuid AS ownerUuid, item_key AS itemKey, COUNT(*) AS slotCount, SUM(amount) AS locatedAmount
      FROM slot_ledger ${ledgerWhere}
      GROUP BY owner_uuid, item_key
    `).all(...params)) {
      const entry = ensure(row.ownerUuid, row.itemKey)
      entry.slotCount = Number(row.slotCount || 0)
      entry.locatedAmount = Number(row.locatedAmount || 0)
    }
    for (const row of this.db.prepare(`
      SELECT owner_uuid AS ownerUuid, item_key AS itemKey, amount AS unlocatedAmount
      FROM slot_ledger_unlocated ${unlocatedWhere}
    `).all(...params)) {
      const entry = ensure(row.ownerUuid, row.itemKey)
      entry.unlocatedAmount = Number(row.unlocatedAmount || 0)
    }
    return map
  }

  listInventorySlotDetails (ownerUuid, itemKey) {
    const owner = String(ownerUuid || '')
    const key = String(itemKey || '')
    const slots = (owner && key) ? this.db.prepare(`
      SELECT s.chest_id AS chestId, s.x, s.y, s.z, s.slot, s.amount,
             s.owner_uuid AS ownerUuid, s.item_key AS itemKey, s.updated_at AS updatedAt,
             COALESCE(c.block_name, 'minecraft:barrel') AS blockName,
             EXISTS(SELECT 1 FROM slot_ledger_pending p WHERE p.chest_id = s.chest_id) AS pending
      FROM slot_ledger s
      LEFT JOIN chests c ON c.chest_id = s.chest_id
      WHERE s.owner_uuid = ? AND s.item_key = ? AND s.amount > 0
      ORDER BY s.y, s.x, s.z, s.slot
    `).all(owner, key).map(row => ({
      chestId: row.chestId,
      x: Number(row.x),
      y: Number(row.y),
      z: Number(row.z),
      slot: Number(row.slot),
      amount: Number(row.amount || 0),
      blockName: row.blockName,
      pending: Boolean(row.pending),
      updatedAt: row.updatedAt || ''
    })) : []
    const locatedAmount = slots.reduce((sum, row) => sum + row.amount, 0)
    const unlocatedAmount = (owner && key) ? this.getUnlocatedAmount(owner, key) : 0
    const balance = (owner && key) ? this.getBalance(owner, key) : 0
    return { ownerUuid: owner, itemKey: key, balance, locatedAmount, unlocatedAmount, slots }
  }

  // 指定整格（+ 可选无着账）精确转移：只改这些格子的主人，并校验格子数量/归属与待确认操作。
  transferSlots (fromOwnerUuid, toOwnerUuid, itemKey, { slots = [], unlocatedAmount = 0 } = {}) {
    const from = String(fromOwnerUuid || '')
    const to = String(toOwnerUuid || '')
    const key = String(itemKey || '')
    const unlocated = Number(unlocatedAmount || 0)
    if (!from || !to || !key) throw new Error('划转缺少主人或物品。')
    if (!Number.isSafeInteger(unlocated) || unlocated < 0) throw new Error('无着账划转数量必须是非负安全整数。')
    if (!Array.isArray(slots)) throw new Error('待转移格子列表无效。')

    const seen = new Set()
    const parsedSlots = []
    for (const entry of slots) {
      let coords = null
      if (entry && entry.x !== undefined && entry.y !== undefined && entry.z !== undefined) {
        const x = Number(entry.x)
        const y = Number(entry.y)
        const z = Number(entry.z)
        if (![x, y, z].every(Number.isSafeInteger)) throw new Error('格子坐标无效。')
        if (entry.chestId && String(entry.chestId) !== `${x},${y},${z}`) throw new Error('格子坐标与木桶 ID 不一致。')
        coords = { x, y, z }
      } else {
        coords = parseChestId(entry?.chestId)
      }
      if (!coords) throw new Error('格子坐标无效。')
      const slot = Number(entry?.slot)
      if (!Number.isSafeInteger(slot) || slot < 0) throw new Error('格子槽位编号无效。')
      const hasExpected = entry?.amount !== undefined && entry?.amount !== null && entry?.amount !== ''
      const expectedAmount = hasExpected ? Number(entry.amount) : null
      if (hasExpected && (!Number.isSafeInteger(expectedAmount) || expectedAmount <= 0)) {
        throw new Error('格子预期数量必须是正整数。')
      }
      const chestId = `${coords.x},${coords.y},${coords.z}`
      const id = `${chestId}#${slot}`
      if (seen.has(id)) throw new Error('存在重复勾选的格子，原账未改。')
      seen.add(id)
      parsedSlots.push({ chestId, x: coords.x, y: coords.y, z: coords.z, slot, expectedAmount })
    }

    if (!parsedSlots.length && unlocated === 0) throw new Error('请至少选择一个格子或填写无着账转移数量。')
    if (from === to) return { unlocated: 0, located: 0, total: 0, slots: [] }

    return this.transaction(() => {
      const checkPending = this.db.prepare('SELECT 1 FROM slot_ledger_pending WHERE chest_id = ? LIMIT 1')
      for (const chestId of new Set(parsedSlots.map(row => row.chestId))) {
        if (checkPending.get(chestId)) {
          throw new Error(`木桶 ${chestId} 仍有机器人未确认的实物操作，请等待完成或同步后再转移；原账未改。`)
        }
      }
      const findSlot = this.db.prepare(`
        SELECT owner_uuid AS ownerUuid, item_key AS itemKey, amount
        FROM slot_ledger
        WHERE x = ? AND y = ? AND z = ? AND slot = ?
      `)
      const movedSlots = []
      let located = 0
      for (const pick of parsedSlots) {
        const row = findSlot.get(pick.x, pick.y, pick.z, pick.slot)
        if (!row || row.ownerUuid !== from || row.itemKey !== key ||
            (pick.expectedAmount !== null && Number(row.amount) !== pick.expectedAmount)) {
          throw new Error(`木桶 ${pick.chestId} 第 ${pick.slot} 格的归属或数量已变化，转移已回滚，请刷新后重试。`)
        }
        const amount = Number(row.amount)
        located += amount
        movedSlots.push({ chestId: pick.chestId, x: pick.x, y: pick.y, z: pick.z, slot: pick.slot, amount })
      }
      if (unlocated > 0 && this.getUnlocatedAmount(from, key) < unlocated) {
        throw new Error('无着账数量不足，转移已回滚，请刷新后重试。')
      }
      const total = located + unlocated
      if (located > this.transferableLocatedAmount(from, key, total)) throw new Error('所选格子有任务预留，请等待取货结束后重试。')
      if (!Number.isSafeInteger(total) || !Number.isSafeInteger(this.getBalance(to, key) + total)) {
        throw new Error('划转后数量超出安全整数范围。')
      }
      if (unlocated > 0) {
        this.adjustUnlocated(from, key, -unlocated)
        this.adjustUnlocated(to, key, unlocated)
      }
      const move = this.db.prepare('UPDATE slot_ledger SET owner_uuid = ?, updated_at = CURRENT_TIMESTAMP WHERE x = ? AND y = ? AND z = ? AND slot = ? AND owner_uuid = ? AND item_key = ? AND amount = ?')
      for (const slot of movedSlots) {
        if (move.run(to, slot.x, slot.y, slot.z, slot.slot, from, key, slot.amount).changes !== 1) {
          throw new Error('格子账已变动，划转已回滚。')
        }
      }
      return { unlocated, located, total, slots: movedSlots }
    })
  }

  // 只从人工分配好的格子账建立汇总；缓存实物和旧汇总绝不能反向覆盖主人。
  ensureSlotLedgerReady () {
    if (this.slotLedgerReady) return { reconciledChests: 0 }
    const result = this.transaction(() => {
      const cutover = this.db.prepare('SELECT 1 FROM slot_ledger_state WHERE id = 1').get()
      const hasLedger = this.db.prepare('SELECT 1 FROM slot_ledger LIMIT 1').get()
      const hasUnlocated = this.db.prepare('SELECT 1 FROM slot_ledger_unlocated LIMIT 1').get()
      if (!cutover && !hasLedger && !hasUnlocated && (
        this.db.prepare('SELECT 1 FROM balances WHERE amount > 0 LIMIT 1').get() ||
        this.db.prepare('SELECT 1 FROM chest_slots WHERE amount > 0 LIMIT 1').get()
      )) throw new Error('尚未预填人工分配的 slot_ledger，拒绝用旧 balances/chest_slots 猜测归属；旧账已保留。')
      if (this.db.prepare("SELECT 1 FROM slot_ledger_temp WHERE reason <> 'empty' AND amount > 0 LIMIT 1").get()) {
        throw new Error('slot_ledger_temp 仍有未分配实物，请先完成主人分配再启动；旧账已保留。')
      }
      this.rebuildBalancesFromSlotLedger()
      this.db.prepare('INSERT OR IGNORE INTO slot_ledger_state (id) VALUES (1)').run()
      return { reconciledChests: 0 }
    })
    this.slotLedgerReady = true
    return result
  }

  // 只能由持有可靠整桶快照的 replaceChestSlots 更新账本，不在启动时回放陈旧缓存。
  reconcileSlotLedgerWithPhysical () {
    throw new Error('不能用缓存 chest_slots 改写归属，请可靠回读木桶后调用 replaceChestSlots。')
  }

  rebuildBalancesFromSlotLedger () {
    return this.transaction(() => {
      this.db.prepare('DELETE FROM balances').run()
      this.db.prepare(`
        INSERT INTO balances (owner_uuid, item_key, amount)
        SELECT owner_uuid, item_key, SUM(amount) FROM (
          SELECT owner_uuid, item_key, amount FROM slot_ledger
          UNION ALL
          SELECT owner_uuid, item_key, amount FROM slot_ledger_unlocated
        ) GROUP BY owner_uuid, item_key
      `).run()
      if (this.db.prepare("SELECT 1 FROM balances WHERE trim(owner_uuid) = '' OR typeof(amount) <> 'integer' OR amount <= 0 OR amount > 9007199254740991 LIMIT 1").get()) {
        throw new Error('预填格子账的归属或数量无效；汇总已回滚，请管理员核对。')
      }
    })
  }

  // 某个格子里现在是谁的东西（存入挑落点用：只能并自己人的半堆）。
  listSlotOwners (chestId) {
    const pos = parseChestId(chestId)
    const owners = new Map()
    if (!pos) return owners
    for (const row of this.db.prepare('SELECT slot, owner_uuid AS ownerUuid FROM slot_ledger WHERE x = ? AND y = ? AND z = ?').all(pos.x, pos.y, pos.z)) {
      owners.set(Number(row.slot), row.ownerUuid)
    }
    return owners
  }

  // 存入选桶用：每个木桶用了几格，以及这位主人自己的格子（只并能并自己的半堆）。
  listDepositCandidates (ownerUuid = '') {
    const chests = new Map(this.listChests().map(chest => [chest.chestId, { ...chest, usedSlots: 0, ownSlots: [] }]))
    for (const row of this.db.prepare('SELECT chest_id AS chestId, COUNT(*) AS usedSlots FROM slot_ledger GROUP BY chest_id').all()) {
      const chest = chests.get(row.chestId)
      if (chest) chest.usedSlots = row.usedSlots
    }
    const owner = String(ownerUuid || '')
    if (owner) {
      for (const row of this.db.prepare('SELECT chest_id AS chestId, slot, item_key AS itemKey, amount FROM slot_ledger WHERE owner_uuid = ?').all(owner)) {
        chests.get(row.chestId)?.ownSlots.push({ slot: Number(row.slot), itemKey: row.itemKey, amount: Number(row.amount) })
      }
    }
    return [...chests.values()]
  }

  // 存入选桶用（一批物品可以分属不同主人，比如取货失败回存）。
  // ownerFor(itemKey) → 这次这种物品要记到谁名下。返回每个木桶：用了几格、可以并的同 key 格
  //（mergeSlots：这些格子的主人正是这种物品这次的主人）、以及是否有「别人的同 key 物品」
  //（foreignSameKey：有就不能选这个桶，shift-click 会把东西并进别人的格子）。
  listDepositCandidatesFor (keys = [], ownerFor = () => '') {
    const wanted = [...new Set((keys || []).filter(Boolean))]
    const chests = new Map(this.listChests().map(chest => [chest.chestId, { ...chest, usedSlots: 0, mergeSlots: [], foreignSameKey: false }]))
    for (const row of this.db.prepare('SELECT chest_id AS chestId, COUNT(*) AS usedSlots FROM slot_ledger GROUP BY chest_id').all()) {
      const chest = chests.get(row.chestId)
      if (chest) chest.usedSlots = row.usedSlots
    }
    if (!wanted.length) return [...chests.values()]
    const placeholders = wanted.map(() => '?').join(',')
    for (const row of this.db.prepare(`
      SELECT chest_id AS chestId, slot, item_key AS itemKey, amount, owner_uuid AS ownerUuid
      FROM slot_ledger WHERE item_key IN (${placeholders})
    `).all(...wanted)) {
      const chest = chests.get(row.chestId)
      if (!chest) continue
      if (String(ownerFor(row.itemKey) || '') === row.ownerUuid) {
        chest.mergeSlots.push({ slot: Number(row.slot), itemKey: row.itemKey, amount: Number(row.amount) })
      } else {
        chest.foreignSameKey = true
      }
    }
    return [...chests.values()]
  }

  reconcileCraftChestRead ({ chestId, actualSlots, recordedTotals, actualTotals, allowedOperationId = '' }) {
    const operationId = String(allowedOperationId || '')
    if (!operationId || !Array.isArray(actualSlots) || !Array.isArray(recordedTotals) || !Array.isArray(actualTotals)) {
      throw new Error('合成取料目标木桶定点对账缺少完整证据。')
    }
    const context = this.transactionContext.getStore() || {}
    // 格子账跟着实物走：整桶改写时账本已按格更新，不再按物品总量去猜该扣谁。
    return this.transactionContext.run({ ...context, craftOperationId: operationId }, () => this.transaction(() => {
      const changes = this.replaceChestSlots(chestId, actualSlots, { cause: 'craft' })
      const unowned = changes.added.filter(change => change.unowned)
      return {
        addedToMomo: unowned.map(change => ({ ...this.getItemByKey(change.itemKey), amount: change.amount })),
        removedFromMomo: [],
        unresolved: []
      }
    }))
  }

  // 取货找格子。新账本里格子有主人：带 ownerUuid 时只返回这位主人自己的格子
  //（不带走别人的东西）；不带就还是按实物记录找（兼容旧调用）。
  listSlotsForItemKey (itemKey, ownerUuid = '') {
    const owner = String(ownerUuid || '')
    if (owner) {
      return this.db.prepare(`
        SELECT s.chest_id AS chestId, s.slot, s.amount, s.item_key AS itemKey,
               s.owner_uuid AS ownerUuid, c.x, c.y, c.z,
               COALESCE(c.block_name, 'minecraft:barrel') AS blockName
        FROM slot_ledger s
        LEFT JOIN chests c ON c.chest_id = s.chest_id
        WHERE s.item_key = ? AND s.owner_uuid = ? AND s.amount > 0
        ORDER BY c.y, c.x, c.z, s.slot
      `).all(itemKey, owner)
    }
    return this.db.prepare(`
      SELECT cs.chest_id AS chestId, cs.slot, cs.amount,
             c.x, c.y, c.z, c.block_name AS blockName
      FROM chest_slots cs
      JOIN chests c ON c.chest_id = cs.chest_id
      WHERE cs.item_key = ? AND cs.amount > 0
      ORDER BY c.y, c.x, c.z, cs.slot
    `).all(itemKey)
  }

  clearAllWarehouseSlots () {
    this.db.prepare('DELETE FROM chest_slots').run()
  }

  peerStorageMovements (botId) {
    return Object.fromEntries(this.db.prepare(`SELECT item_key AS k, SUM(amount) AS n FROM bot_storage_movements
      WHERE bot_id != ? GROUP BY item_key HAVING SUM(amount) != 0`).all(botId).map(row => [row.k, row.n]))
  }

  getLedgerTotals () {
    return this.db.prepare(`
      SELECT b.item_key AS itemKey, i.item_id AS itemId, i.display_name AS displayName,
             i.nbt_json AS nbtJson, i.meta_json AS metaJson, SUM(b.amount) AS amount
      FROM balances b
      JOIN items i ON i.item_key = b.item_key
      WHERE b.amount > 0
      GROUP BY b.item_key
    `).all()
  }

  getOwnerLabelForMismatch (ownerUuid) {
    if (!ownerUuid) return ''
    if (ownerUuid === this.momoOwner) return 'momo'
    if (ownerUuid.startsWith('vault:')) {
      const row = this.db.prepare(`
        SELECT name FROM custom_warehouses WHERE name_lower = ? LIMIT 1
      `).get(ownerUuid.slice(6))
      return row ? `仓库:${row.name}` : ownerUuid
    }
    if (ownerUuid.startsWith('name:')) return ownerUuid.slice(5)
    const player = this.db.prepare(`
      SELECT username FROM players WHERE uuid = ? LIMIT 1
    `).get(ownerUuid)
    return player?.username || ownerUuid
  }

  allocateMissingOwners (itemKey, amount) {
    const rows = this.db.prepare(`
      SELECT owner_uuid AS ownerUuid, amount
      FROM balances
      WHERE item_key = ? AND amount > 0 AND owner_uuid <> ?
      ORDER BY owner_uuid LIKE 'vault:%' DESC, owner_uuid COLLATE NOCASE ASC
    `).all(itemKey, this.momoOwner)

    let remaining = amount
    const allocations = []
    for (const row of rows) {
      if (remaining <= 0) break
      const count = Math.min(remaining, row.amount)
      allocations.push({
        ownerUuid: row.ownerUuid,
        username: this.getOwnerLabelForMismatch(row.ownerUuid),
        amount: count
      })
      remaining -= count
    }
    if (remaining > 0) {
      allocations.push({ ownerUuid: '', username: '未知归属', amount: remaining })
    }
    return allocations
  }

  hasOpenInventoryMismatch (ownerUuid, itemKey) {
    return Boolean(this.db.prepare(`
      SELECT 1 FROM inventory_mismatches
      WHERE status = 'open' AND owner_uuid = ? AND item_key = ?
      LIMIT 1
    `).get(String(ownerUuid || ''), String(itemKey || '')))
  }

  accumulateInventoryMismatch (kind, ownerUuid, username, item, amount, note = '', balanceAdjusted = 0) {
    return this.transaction(() => {
      if (!Number.isSafeInteger(amount) || amount <= 0 || !Number.isSafeInteger(balanceAdjusted) ||
          balanceAdjusted < 0 || balanceAdjusted > amount) throw new Error('异常累计数量无效。')
      const row = this.db.prepare(`SELECT id, amount, balance_adjusted AS adjusted, note FROM inventory_mismatches
        WHERE status = 'open' AND kind = ? AND owner_uuid = ? AND item_key = ? ORDER BY id DESC LIMIT 1`).get(kind, ownerUuid || '', item.itemKey)
      if (!row) return this.addInventoryMismatch(kind, ownerUuid, username, item, amount, note, balanceAdjusted)
      const nextAmount = Number(row.amount) + amount
      const nextAdjusted = Number(row.adjusted) + balanceAdjusted
      if (!Number.isSafeInteger(nextAmount) || nextAmount <= 0 || !Number.isSafeInteger(nextAdjusted) || nextAdjusted < 0) throw new Error('异常累计数量无效。')
      if (nextAdjusted > nextAmount || Number(row.adjusted) > Number(row.amount)) {
        const paired = [...String(row.note || '').matchAll(/已回配 (\d+)，剩余留待人工复核/g)]
          .reduce((sum, match) => sum + Number(match[1]), 0)
        // Older partial repairs reduced amount without reducing its credited
        // counter. Keep that evidence open instead of rewriting old quantities.
        if (kind === 'extra' && ownerUuid === this.momoOwner && Number.isSafeInteger(row.amount) && row.amount > 0 &&
            Number.isSafeInteger(row.adjusted) && Number.isSafeInteger(paired) && paired > 0 && row.adjusted - row.amount === paired) {
          this.db.prepare("UPDATE inventory_mismatches SET note = note || '；历史回配计数不一致，原数量保留，新增变化另列复核' WHERE id = ?").run(row.id)
          return this.addInventoryMismatch(kind, ownerUuid, username, item, amount, note, balanceAdjusted)
        }
        throw new Error('异常累计数量无效。')
      }
      this.db.prepare(`UPDATE inventory_mismatches SET amount = ?, balance_adjusted = ?,
        note = CASE WHEN note = '' THEN ? ELSE note || '；' || ? END WHERE id = ?`).run(nextAmount, nextAdjusted, note, note, row.id)
    })
  }

  addInventoryMismatch (kind, ownerUuid, username, item, amount, note = '', balanceAdjusted = 0, status = 'open') {
    if (!amount || amount <= 0 || !item?.itemKey) return
    const adjusted = Number(balanceAdjusted)
    if (!Number.isSafeInteger(adjusted) || adjusted < 0 || adjusted > amount) throw new Error('inventory mismatch balance adjustment is invalid')
    this.upsertItem(this.rowToItem(item))
    this.db.prepare(`
      INSERT INTO inventory_mismatches (
        kind, status, owner_uuid, username, item_key, item_id, display_name,
        nbt_json, meta_json, amount, note, balance_adjusted
      )
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      kind,
      status,
      ownerUuid || '',
      username || '',
      item.itemKey,
      item.itemId,
      item.displayName,
      item.nbtJson || '',
      item.metaJson || '',
      amount,
      note,
      adjusted
    )
  }

  // 潜影盒拆装重打包会让同一只盒子的 NBT 指纹变化（内容相同、格位排列/打包
  // 时序不同）：账上旧指纹消失 → 走 missing 扣原主账；实物新指纹出现 → 走
  // extra 划入 momo。同一只盒子被拆成"一件消失 + 一件多出"，归属错位
  // （2026-11-04 椰汁橙 音符盒×1645 案例：旧 dfcbeb 缺失扣账、新 fff0c0
  // 划入 momo，实物完好躺在桶里）。对账主循环前先做同内容配对：盒内
  // 清单完全一致的 missing/extra 判定为同盒重打包，把新指纹的账直接
  // 记回原主，两侧各减配对量后主循环不再产生这对假异常。内容不一致或
  // 归属不唯一的（同一指纹被多个 owner 持有）不自动配对，仍走原流程留人工。
  pairShulkerFingerprintDrift (reference, actual) {
    const isShulker = row => String(row?.itemId || '').includes('shulker')
    const missingBoxes = []
    const extraBoxes = []
    for (const [key, row] of reference) {
      if (!actual.has(key) && isShulker(row) && Number(row.amount) > 0) missingBoxes.push([key, row])
    }
    for (const [key, row] of actual) {
      if (!reference.has(key) && isShulker(row) && Number(row.amount) > 0) extraBoxes.push([key, row])
    }
    if (!missingBoxes.length || !extraBoxes.length) return []
    // 内容签名改为跨目录双解释（2026-11-18 椰汁橙案例）：shulker_contents 表在目录迁移
    // 重建时会把旧数字 id 按 26.3 目录错解（1.21.11 的 1353=堆肥桶 → vex_spawn_egg），
    // 旧指纹的签名全成垃圾，与新指纹永远配不上——迁移前入账的盒子全部漏配，
    // 拆成大量 missing/extra。改用档案 metaJson 直接解析 + 双目录候选签名，
    // 任意组合相等即同内容（旧行×旧目录、新行×新目录时两侧都是真名）。
    // 同时把盒子类型（itemId）纳入签名：蓝盒和同内容的白盒是不同物品，不能互配。
    const sigCache = new Map()
    const signaturesOf = row => {
      if (!sigCache.has(row)) {
        sigCache.set(row, this.catalog
          ? this.catalog.shulkerLooseSignatures(row)
          : { current: '', legacy: '' })
      }
      return sigCache.get(row)
    }
    const sameContent = (a, b) => {
      if (String(a?.itemId || '') !== String(b?.itemId || '')) return false
      const sa = signaturesOf(a)
      const sb = signaturesOf(b)
      return sa.current === sb.current || sa.current === sb.legacy ||
        sa.legacy === sb.current || sa.legacy === sb.legacy
    }
    const pairs = []
    for (const [missingKey, missingRow] of missingBoxes) {
      const holders = this.db.prepare('SELECT owner_uuid AS ownerUuid, amount AS balance FROM balances WHERE item_key = ? AND amount > 0').all(missingKey)
        .filter(row => row.ownerUuid && row.ownerUuid !== this.momoOwner)
      if (holders.length !== 1) continue
      for (let index = 0; index < extraBoxes.length; index++) {
        const [extraKey, extraRow] = extraBoxes[index]
        if (!sameContent(missingRow, extraRow)) continue
        // missingRow.amount 是按 key 汇总的全账量（含 momo 兜底持有的部分），
        // 配对转移只能从唯一人类持有者自己的余额里扣：按持有者余额钳制。
        // 不钳制时 adjustBalance 直接抛负余额（2026-11-18 椰汁橙 shulker_box|69569d49
        // -1 案例），整个对账事务回滚、同步被这类漂移盒子永久卡死。
        // 超出持有者余额的残量留在 missing/extra 里，走主循环的标准钳制路径
        // （momo 扣/划），净转移量不变。
        const pairAmount = Math.min(Number(missingRow.amount), Number(extraRow.amount), Number(holders[0].balance ?? 0))
        if (pairAmount <= 0) continue
        pairs.push({ missingKey, missingRow, extraKey, extraRow, ownerUuid: holders[0].ownerUuid, pairAmount })
        extraBoxes.splice(index, 1)
        missingRow.amount = Number(missingRow.amount) - pairAmount
        extraRow.amount = Number(extraRow.amount) - pairAmount
        break
      }
    }
    return pairs
  }

  resolveOpenInventoryMismatches (note = '', excludedKeys = []) {
    return this.db.prepare(`
      UPDATE inventory_mismatches
      SET status = 'resolved',
          resolved_at = CURRENT_TIMESTAMP,
          note = CASE
            WHEN ? = '' THEN note
            WHEN note = '' THEN ?
            ELSE note || '；' || ?
          END
      WHERE status = 'open' ${excludedKeys.length ? `AND item_key NOT IN (${excludedKeys.map(() => '?').join(',')})` : ''}
    `).run(note, note, note, ...excludedKeys).changes
  }

  // 兜底回填（2026-11-18 椰汁橙 15329 缺失案例的修复通道）：上一次同步对"指纹漂移
  // 且配对失败"的盒子做了兜底——账面旧指纹按归属扣减（missing 异常留痕 + sync_deduct，
  // 实扣量记在 balance_adjusted），实物多出的新指纹划入 momo（extra 异常留痕）。
  // 两侧本是一致的内容（跨目录数字 id 无法直接比对导致漏配）。这里用异常记录里保留的
  // 双方档案做跨目录签名回配：momo 多持的新指纹 xN 划回 missing 记录的归属者，两侧
  // 异常按回填量闭环；回填上限为该记录当时实扣的账面量（balance_adjusted），不凭空造账。
  repairMomoExtrasViaMismatches (excludedKeys = []) {
    if (!this.catalog) return { repaired: 0, movedAmount: 0 }
    return this.transaction(() => this.repairMomoExtrasViaMismatchesAllowed(excludedKeys))
  }

  repairMomoExtrasViaMismatchesAllowed (excludedKeys = []) {
    const excluded = new Set(excludedKeys || [])
    const extras = this.db.prepare(`
      SELECT id, item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson, amount, note
      FROM inventory_mismatches
      WHERE status = 'open' AND kind = 'extra' AND owner_uuid = ? AND amount > 0
      ORDER BY id
    `).all(this.momoOwner).filter(row => !excluded.has(row.itemKey))
    if (!extras.length) return { repaired: 0, movedAmount: 0 }
    const missings = this.db.prepare(`
      SELECT id, owner_uuid AS ownerUuid, item_key AS itemKey, item_id AS itemId, display_name AS displayName,
             nbt_json AS nbtJson, meta_json AS metaJson, amount, balance_adjusted AS balanceAdjusted, note
      FROM inventory_mismatches
      WHERE status = 'open' AND kind = 'missing' AND owner_uuid <> '' AND owner_uuid <> ? AND amount > 0
      ORDER BY id
    `).all(this.momoOwner).filter(row => !excluded.has(row.itemKey))
    if (!missings.length) return { repaired: 0, movedAmount: 0 }

    const sigs = row => this.catalog.shulkerLooseSignatures(row)
    const matchesContent = (a, b) => {
      if (!String(a.itemId || '').includes('shulker') || String(a.itemId || '') !== String(b.itemId || '')) return false
      const sa = sigs(a)
      const sb = sigs(b)
      return Boolean(sa.current && (sa.current === sb.current || sa.current === sb.legacy)) ||
        Boolean(sa.legacy && (sa.legacy === sb.current || sa.legacy === sb.legacy))
    }

    const extraLeft = new Map(extras.map(row => [row.id, Number(row.amount)]))
    const missingLeft = new Map(missings.map(row => [row.id, Math.min(Number(row.amount), Number(row.balanceAdjusted || 0))]))
    const note = this.db.prepare('UPDATE inventory_mismatches SET note = ?, amount = ?, status = ?, resolved_at = ? WHERE id = ?')
    let repaired = 0
    let movedAmount = 0

    for (const extra of extras) {
      let need = extraLeft.get(extra.id) ?? 0
      if (need <= 0) continue
      const candidates = missings.filter(row => missingLeft.get(row.id) > 0 && matchesContent(extra, row))
      if (new Set(candidates.map(row => row.ownerUuid)).size !== 1) continue
      for (const missing of candidates) {
        if (need <= 0) break
        const left = missingLeft.get(missing.id) ?? 0
        if (left <= 0) continue
        // 钳制到 momo 当前实际持有量：余额可能已被查看器转移/后续同步消耗
        const move = Math.min(need, left, this.getBalance(this.momoOwner, extra.itemKey))
        if (move <= 0) continue
        const unlocated = Math.min(move, this.getUnlocatedAmount(this.momoOwner, extra.itemKey))
        const slots = this.db.prepare('SELECT amount FROM slot_ledger WHERE owner_uuid = ? AND item_key = ?').all(this.momoOwner, extra.itemKey)
        if (!this.pickWholeSlots(slots, move, { minimum: move - unlocated })) continue
        this.transferBalance(this.momoOwner, missing.ownerUuid, extra.itemKey, move)
        const username = this.getOwnerLabelForMismatch(missing.ownerUuid)
        this.addTransaction(
          'sync_drift_repair',
          'ok',
          missing.ownerUuid,
          username,
          [{ itemKey: extra.itemKey, itemId: extra.itemId, displayName: extra.displayName, nbtJson: extra.nbtJson, metaJson: extra.metaJson, amount: move }],
          `漂移兜底回填：上次同步漏配的盒子（旧指纹 ${missing.itemKey.slice(-16)} 已扣账、新指纹 ${extra.itemKey.slice(-16)} 划入了 momo），按跨目录内容签名回配同一只盒子，划回原主 x${move}。`
        )
        need -= move
        movedAmount += move
        repaired++
        extraLeft.set(extra.id, need)
        missingLeft.set(missing.id, left - move)
      }
    }

    for (const row of extras) {
      const left = extraLeft.get(row.id)
      if (left === undefined || left === Number(row.amount)) continue
      const suffix = left <= 0
        ? '；已按跨目录内容签名回配给对应 missing 记录的归属者，本条闭环'
        : `；已回配 ${Number(row.amount) - left}（剩余计数已同步），剩余留待人工复核`
      note.run(`${row.note || ''}${suffix}`, left, left <= 0 ? 'resolved' : 'open', left <= 0 ? new Date().toISOString() : null, row.id)
      this.db.prepare('UPDATE inventory_mismatches SET balance_adjusted = MAX(0, balance_adjusted - ?) WHERE id = ?')
        .run(Number(row.amount) - left, row.id)
    }
    for (const row of missings) {
      const left = missingLeft.get(row.id)
      if (left === undefined || left === Math.min(Number(row.amount), Number(row.balanceAdjusted || 0))) continue
      const used = Math.min(Number(row.amount), Number(row.balanceAdjusted || 0)) - left
      // 未补偿部分同时从 amount / balance_adjusted 减去，避免下轮再次赔付同一份。
      const remainingAmount = Number(row.amount) - used
      const remainingAdjusted = Number(row.balanceAdjusted || 0) - used
      const fullyCompensated = remainingAmount <= 0
      const suffix = fullyCompensated
        ? `；momo 兜底盒子已按跨目录内容签名划回新指纹 x${used}，本条闭环`
        : `；momo 兜底盒子已划回新指纹 x${used}，剩余留待人工复核`
      note.run(`${row.note || ''}${suffix}`, remainingAmount, fullyCompensated ? 'resolved' : 'open', fullyCompensated ? new Date().toISOString() : null, row.id)
      this.db.prepare('UPDATE inventory_mismatches SET balance_adjusted = ? WHERE id = ?').run(remainingAdjusted, row.id)
    }
    return { repaired, movedAmount }
  }

  reconcileTotalsToMomo (actualTotals, allowedOperationId = '') {
    // Recovery uses the same global reconciliation policy as normal sync. Its
    // own durable journal is exempt only inside this synchronous transaction.
    const operationId = String(allowedOperationId || '')
    this.assertNoPendingCraft(operationId)
    const context = this.transactionContext.getStore() || {}
    return this.transactionContext.run({ ...context, craftOperationId: operationId }, () => this.reconcileTotalsToMomoAllowed(actualTotals))
  }

  reconcileRecoveryDeltaToMomo (baselineTotals, actualTotals, allowedOperationId = '', { itemKeys, ownerUuid = '' } = {}) {
    if (!Array.isArray(baselineTotals) || !Array.isArray(actualTotals)) throw new Error('recovery reconciliation requires baseline and current totals')
    const operationId = String(allowedOperationId || '')
    if (itemKeys !== undefined) {
      if (!Array.isArray(itemKeys) || itemKeys.some(key => typeof key !== 'string' || !key) || !ownerUuid) {
        throw new Error('scoped craft reconciliation requires exact keys and owner')
      }
      const operation = this.db.prepare('SELECT owner_json AS ownerJson FROM craft_operations WHERE id = ?').get(operationId)
      if (!operation || JSON.parse(operation.ownerJson).uuid !== ownerUuid) throw new Error('craft reconciliation owner does not match operation')
    }
    this.assertNoPendingCraft(operationId)
    const context = this.transactionContext.getStore() || {}
    return this.transactionContext.run({ ...context, craftOperationId: operationId }, () =>
      this.reconcileTotalsToMomoAllowed(actualTotals, baselineTotals, { itemKeys, ownerUuid }))
  }

  // 对账（!同步 / 合成恢复收尾）。格子账下每个桶的账本在刷新时已跟着实物走，这里不再按物品总量
  // 去猜该扣谁、也不再往 momo 划账。账面（格子账 + 无着账的汇总）和实物剩下的差别只有两种：
  //  - 账面比实物多：多出来的只可能是无着账（账上有、实物没有）——消掉它并留缺失痕迹；
  //  - 账面比实物少：说明有桶的记录没被刷新过——只留诊断，不动账，重新同步即可。
  reconcileTotalsToMomoAllowed (actualTotals, baselineTotals = null, { itemKeys, ownerUuid = '' } = {}) {
    this.assertNoPendingCraft(this.transactionContext.getStore()?.craftOperationId || '')
    const deferredKeys = this.pendingPackingReconciliationKeys()
    const context = this.transactionContext.getStore() || {}
    // 恢复对账事务自己（craftOperationId 存在）结算自己的键，只剔除
    // "其他"在途记录的键；普通同步对账剔除全部在途键。
    const craftDeferredKeys = this.pendingCraftReconciliationKeys({
      excludeOperationId: String(context.craftOperationId || ''), candidates: actualTotals
    })
    const scopeKeys = itemKeys === undefined ? null : new Set(itemKeys)
    const deferKeys = row => (!scopeKeys || scopeKeys.has(row.itemKey)) && !deferredKeys.has(row.itemKey) && !craftDeferredKeys.has(row.itemKey)
    const ledgerRows = this.getLedgerTotals().filter(deferKeys)
    const ledger = new Map(ledgerRows.map(row => [row.itemKey, row]))
    const actual = new Map(actualTotals.filter(deferKeys).map(row => [row.itemKey, row]))
    const baseline = baselineTotals ? new Map(baselineTotals.filter(deferKeys).map(row => [row.itemKey, row])) : null
    const scope = baseline ? '合成恢复对账' : '同步'
    const removedFromMomo = []
    const deductedUnlocated = []
    const unresolved = []
    const unrefreshed = []
    const missingDetails = []
    const extraDetails = []
    let driftRepair = { repaired: 0, movedAmount: 0 }
    let diffSummary = {
      missingBoxKinds: 0, missingPlainKinds: 0, extraBoxKinds: 0, extraPlainKinds: 0,
      missingTop: [], extraTop: []
    }
    // 对账分歧明细（诊断用）：把"账面≠实物"的 key 逐个记下来（截断 top N）。
    const diffDetail = (key, ledgerAmount, actualAmount, row) => ({
      keyTail: String(key || '').slice(-6),
      itemId: String(row?.itemId || ''),
      isBox: /shulker/.test(String(row?.itemId || '')),
      ledger: Number(ledgerAmount || 0),
      actual: Number(actualAmount || 0),
      holders: String(key || '').length
        ? this.db.prepare('SELECT COUNT(*) AS n FROM balances WHERE item_key = ? AND amount > 0').get(key).n
        : 0
    })

    this.transaction(() => {
      if (!baseline) {
        // 不再全量关闭异常：整桶回读已写下本轮真实缺失/多余，余额与实物相等不代表归属问题已解决。
        driftRepair = this.repairMomoExtrasViaMismatches([...deferredKeys, ...craftDeferredKeys])
      }

      for (const key of new Set([...ledger.keys(), ...actual.keys()])) {
        const ledgerAmount = Number(ledger.get(key)?.amount || 0)
        const actualAmount = Number(actual.get(key)?.amount || 0)
        const diff = actualAmount - ledgerAmount
        if (diff === 0) continue
        const item = this.rowToItem(ledger.get(key) || actual.get(key))
        if (diff > 0) {
          // 实物比账面多：有桶的格子账还没对齐实物，刷新那个桶就会自动入账，这里不动账。
          if (extraDetails.length < 200) extraDetails.push(diffDetail(key, ledgerAmount, actualAmount, item))
          unrefreshed.push({ ...item, amount: diff })
          continue
        }
        if (missingDetails.length < 200) missingDetails.push(diffDetail(key, ledgerAmount, actualAmount, item))
        // 账面比实物多：先消无着账（谁的无着账没有实物支撑，就消谁的）
        let remaining = -diff
        for (const holder of this.db.prepare(`
          SELECT owner_uuid AS ownerUuid, amount FROM slot_ledger_unlocated
          WHERE item_key = ? AND amount > 0 ORDER BY amount DESC, owner_uuid
        `).all(key)) {
          if (scopeKeys && holder.ownerUuid !== ownerUuid) continue
          if (remaining <= 0) break
          const used = Math.min(remaining, Number(holder.amount))
          this.adjustUnlocated(holder.ownerUuid, key, -used)
          remaining -= used
          deductedUnlocated.push({ ...item, amount: used })
          const username = this.getOwnerLabelForMismatch(holder.ownerUuid)
          this.addTransaction('sync_deduct', 'ok', holder.ownerUuid, username, [{ ...item, amount: used }],
            `${baseline ? 'recovery' : 'sync'}=unlocated; deduct=${used}; requested=${used}`)
          this.addInventoryMismatch(
            'missing',
            holder.ownerUuid,
            username,
            item,
            used,
            `${scope}发现实物少于账面：无着账没有实物支撑，已自动扣除 x${used}；留痕待管理员复核。`,
            used
          )
          if (holder.ownerUuid === this.momoOwner) removedFromMomo.push({ ...item, amount: used })
        }
        if (remaining > 0) {
          // 不是无着账、账面却比实物多：有桶的格子账比实物多（记录没刷新到）。只留痕，不动账。
          unresolved.push({ ...item, amount: remaining })
          this.addInventoryMismatch(
            'missing',
            '',
            '未知归属',
            item,
            remaining,
            `${scope}发现实物少于账面 x${remaining}，但无法定位到具体格子（该木桶记录尚未刷新）；未自动扣除，请重新 !同步。`
          )
        }
      }

      const byMagnitude = (a, b) => (Math.abs(b.ledger - b.actual)) - (Math.abs(a.ledger - a.actual))
      diffSummary = {
        missingBoxKinds: missingDetails.filter(d => d.isBox).length,
        missingPlainKinds: missingDetails.filter(d => !d.isBox).length,
        extraBoxKinds: extraDetails.filter(d => d.isBox).length,
        extraPlainKinds: extraDetails.filter(d => !d.isBox).length,
        missingTop: [...missingDetails].sort(byMagnitude).slice(0, 30),
        extraTop: [...extraDetails].sort(byMagnitude).slice(0, 30)
      }
    })

    return {
      // 格子账下不再有"划入 momo"的多余物品：实物多出来的在刷新桶记录时已归格子主人（无主则兜底给 momo）。
      // deductedUnlocated：这次被消掉的无着账（没有实物支撑）；unrefreshed：实物比账面多（有桶记录没刷新到），没动账。
      addedToMomo: [], removedFromMomo, deductedUnlocated, unresolved, unrefreshed, driftRepair, diffSummary,
      ...(deferredKeys.size ? { deferredForPacking: [...deferredKeys] } : {}),
      ...(craftDeferredKeys.size ? { deferredForCraft: [...craftDeferredKeys] } : {})
    }
  }
  rowToItem (row) {
    return {
      itemKey: row.itemKey,
      itemId: row.itemId,
      displayName: row.displayName,
      nbtJson: row.nbtJson || '',
      metaJson: row.metaJson || ''
    }
  }

  close () {
    this.db.close()
  }
}

module.exports = StoreDb
