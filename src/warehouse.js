const { createHash } = require('node:crypto')
const { resolvePlayerEntity: resolveCurrentPlayerEntity } = require('./playerEntityResolver')
const { GoalBlock, GoalNear } = require('mineflayer-pathfinder').goals
const warehouseMovements = require('./warehouseMovements')
const containerApproach = require('./containerApproach')
const { distanceBetween } = require('./path/cushion-candidate-planner')
const { CushionLeaseRegistry } = require('./path/cushion-lease-registry')
const { CushionTravelController } = require('./path/cushion-travel-controller')
const Vec3 = require('vec3')
const { sleep, sumBy, notchYawDeg, notchPitchDeg, stableStringify, canStackPhysically, physicalStackKey } = require('./utils')
const { logLocalError } = require('./localErrorLog')
const { isFatalProtocolReadError } = require('./botConnection')
const { traceEvent, measureTracePhase, shortKey } = require('./traceLog')
const { openServerContainer, readServerContainer, snapshotCraftWindow } = require('./craft/server-container-evidence')
const { WithdrawSourceReservations } = require('./withdrawSourceReservations')
const { createConfirmedDepositor } = require('./craft/confirmed-deposit')
const { createConfirmedWindowClicker } = require('./craft/confirmed-window')
const { planTransfer } = require('./craft/transfer-plan')
const { planCraftChestRoute } = require('./craft/withdraw-route')
const { orderWithdrawCandidates } = require('./withdrawRoute')
const { ServuxClient } = require('./servux')

function foreignPendingBarrels (db, botId) {
  return new Set((db.listSlotLedgerPending?.() || []).filter(row => row.botId !== botId).map(row => row.chestId))
}

function pickDepositStacks (items, keep, limits, catalog) {
  if (!keep) return items
  const rows = items.map(item => ({ item, key: catalog.fromPrismarineItem(item).itemKey }))
  const remaining = new Map()
  for (const { item, key } of rows) remaining.set(key, (remaining.get(key) || 0) + item.count)
  for (const [key, count] of remaining) {
    remaining.set(key, Math.min(count - (keep.get(key) || 0), limits.get(key) || 0))
  }
  return rows.filter(({ item, key }) => {
    const available = remaining.get(key) || 0
    if (available < item.count) return false
    remaining.set(key, available - item.count)
    return true
  }).map(row => row.item)
}

class Warehouse {
  constructor (bot, db, catalog, config, warehouseMutex = null, warehouseState = null, cushionLeaseRegistry = null, cushionLogWriter = null, cushionTravelDebugWriter = null) {
    this.bot = bot
    this.db = db
    this.catalog = catalog
    this.config = config
    this.warehouseMutex = warehouseMutex
    this.warehouseState = warehouseState || { revision: 0, chestRevisions: new Map() }
    this.cushionLeaseRegistry = cushionLeaseRegistry || new CushionLeaseRegistry({
      ttlMs: config.travel?.cushion?.leaseTtlMs
    })
    this.cushionMovementEnabled = config.travel?.cushion?.enabled === true
    this.cushionTravelDebugEnabled = false
    this.cushionTravel = null
    this.cushionLogWriter = typeof cushionLogWriter === 'function' ? cushionLogWriter : line => console.log(line)
    this.cushionTravelDebugWriter = typeof cushionTravelDebugWriter === 'function'
      ? cushionTravelDebugWriter
      : line => console.log(line)
    this.cushionTravelDebugSequence = 0
    // 桶级租约：存桶段允许多只 bot 并行（各存各的桶）。租约登记在共享
    // warehouseState 上，选桶（锁内）时跳过他 bot 正在存的桶，杜绝撞桶。
    if (!this.warehouseState.barrelLeases) this.warehouseState.barrelLeases = new Map()
    // 任务占用（chestId -> Map<任务, Set<槽位号>>）：散装取货登记、精确到桶内
    // 槽位，归登记的 bot 专用，任务结束即解除；与桶级租约并存兜底初始化。
    if (!this.warehouseState.barrelSlotLeases) this.warehouseState.barrelSlotLeases = new Map()
    this.withdrawSourceReservations = this.warehouseState.withdrawSourceReservations ||= new WithdrawSourceReservations()
    this.botId = String(config.server?.botName || config.server?.username || bot.username || 'bot').toLowerCase()
    this.chestNames = new Set(config.warehouse.chestBlockNames || ['barrel'])
    this.localDelivery = config.commands?.home === '' && config.commands?.tpa === ''
    this.localDeliveryRadius = 3
    this.homePosition = null
    this.openingChest = null
    this.connectionAbortController = new AbortController()
    this.mutationSeq = 0
    this.chestMutationSeqs = new Map()
    this.windowReadRevisions = new WeakMap()
    // 当前取货/同步任务的链路日志上下文（由 service 挂载）；仓库操作都经仓库锁串行执行。
    this.activeTrace = null
  }

  // 26.x 会话按协商版本切换物品字典时同步替换实例（index.js attachCatalog 调用）。
  // 不替换的话 servux 的数字 id 转换仍按启动时的目录计算（2026-11 部署实测：
  // 26.3 会话里 hay_block 被转成 1.21.11 的 504 → 指纹漂移 → 幽灵条目/取出失败）。
  setCatalog (nextCatalog) {
    this.catalog = nextCatalog
  }

  withWarehouseLock (fn, options = {}) {
    // 大锁现在只剩少数短临界区在用；排队等锁超过 1 秒说明还有 sweep 在持锁干
    // 重活，打一条 debug 把等待耗时暴露出来，便于发现“锁被长任务占住”的回归。
    if (!this.warehouseMutex) return fn()
    const startedAt = Date.now()
    return this.warehouseMutex.run(async () => {
      const waited = Date.now() - startedAt
      if (waited > 1000) this.debug(`warehouse lock waited ${waited}ms`)
      return fn()
    }, options)
  }

  debug (message) {
    if (this.config.debug) console.log(`[warehouse] ${message}`)
  }

  attachTrace (trace) {
    this.activeTrace = trace || null
    return this.activeTrace
  }

  detachTrace () {
    const trace = this.activeTrace
    this.activeTrace = null
    return trace
  }

  trace (phase, event, data = {}) {
    traceEvent(this.activeTrace, phase, event, data)
  }

  // 快照一个容器的实际内容（“打开后是什么样”），条目精简便于日志阅读与回传分析。
  snapshotContainerContents (container) {
    try {
      return this.containerContentItems(container).map(item => {
        const normalized = this.catalog.fromPrismarineItem(item)
        return {
          slot: item.slot,
          id: normalized.itemId,
          name: normalized.displayName || normalized.itemId,
          n: item.count,
          key: shortKey(normalized.itemKey)
        }
      })
    } catch (error) {
      return [{ error: String(error?.message || error) }]
    }
  }

  // 从物品档案（NBT）提取潜影盒内容摘要，用于“取完后盒子是什么样”。
  snapshotShulkerContents (normalized) {
    try {
      if (!this.catalog.isShulkerBox(normalized?.itemId)) return null
      return this.catalog.extractShulkerContents(normalized).map(entry => ({
        id: entry.item.itemId,
        name: entry.item.displayName || entry.item.itemId,
        n: entry.amount,
        slots: entry.slotCount,
        key: shortKey(entry.item.itemKey)
      }))
    } catch (error) {
      return [{ error: String(error?.message || error) }]
    }
  }

  async goHome (options = {}) {
    const command = this.config.commands.home
    const requireWarehouse = Boolean(options.requireWarehouse && this.db.listChests().length)
    if (this.localDelivery) {
      // Before the first sync the current position is the scan origin. Once
      // registered, only a loaded warehouse can be used as a handoff site.
      if (requireWarehouse && !this.isNearKnownWarehouse()) {
        throw new Error('现场存取模式下，机器人需要留在已同步的仓库附近。')
      }
      this.captureHomePosition()
      return
    }
    this.bot.chat(command)

    if (requireWarehouse) {
      await this.waitUntilNearKnownWarehouse(command)
    } else {
      await sleep(this.config.timing.homeWaitMs)
    }

    this.captureHomePosition()
  }

  async waitUntilNearKnownWarehouse (command) {
    const minWaitMs = Number(this.config.timing.homeWaitMs || 3500)
    const timeoutMs = Number(this.config.timing.homeTimeoutMs || Math.max(30000, minWaitMs))
    const startedAt = Date.now()
    let lastPosition = this.bot.entity?.position ? this.describePosition(this.bot.entity.position) : '?'

    while (Date.now() - startedAt < timeoutMs) {
      if (this.isClientClosed()) {
        throw new Error(`${command} 等待过程中连接已断开，将由重连流程继续处理。`)
      }
      const pos = this.bot.entity?.position
      if (pos) lastPosition = this.describePosition(pos)
      if (Date.now() - startedAt >= minWaitMs && this.isNearKnownWarehouse()) return
      await sleep(250)
    }

    if (this.isNearKnownWarehouse()) return
    throw new Error(`${command} 后 ${timeoutMs}ms 内没有回到仓库附近，当前坐标 ${lastPosition}。请检查 home 点或服务器传送是否失败。`)
  }

  isClientClosed () {
    const client = this.bot._client
    return Boolean(client?.ended || client?.socket?.destroyed || client?.socket?._writableState?.destroyed)
  }

  captureHomePosition () {
    const pos = this.bot.entity?.position
    if (!pos) return
    this.homePosition = pos.clone()
    this.debug(`home position ${this.describePosition(this.homePosition)}`)
  }

  async goHomeIfAway () {
    if (this.isNearKnownWarehouse()) {
      this.debug('already near known warehouse, skip home command')
      return false
    }
    await this.goHome({ requireWarehouse: true })
    return true
  }

  isNearKnownWarehouse () {
    const pos = this.bot.entity?.position
    if (!pos) return false
    const radius = Number(this.config.warehouse?.homeSkipRadius || 8)
    const radiusSq = radius * radius
    for (const chest of this.db.listChests()) {
      const dx = pos.x - chest.x
      const dy = pos.y - chest.y
      const dz = pos.z - chest.z
      if ((dx * dx) + (dy * dy) + (dz * dz) > radiusSq) continue
      if (!this.localDelivery) return true
      const block = this.bot.blockAt(new Vec3(chest.x, chest.y, chest.z))
      if (block && this.chestNames.has(block.name)) return true
    }
    return false
  }

  isLocalPlayerNearby (username) {
    const player = this.resolvePlayerEntity(username)
    const position = this.bot.entity?.position
    if (!player?.uuid || !position || !(player.position.distanceTo(position) <= this.localDeliveryRadius)) return false
    const name = Object.keys(this.bot.players).find(name => name.toLowerCase() === username.toLowerCase())
    return Boolean(name && this.bot.players[name].uuid === player.uuid && this.isNearKnownWarehouse())
  }

  async settleResidualToMomo () {
    const items = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    if (!items.length) return { deposited: [], leftover: [] }
    return this.depositInventoryForOwner(this.config.momoOwner, 'momo')
  }

  async depositInventoryForOwner (ownerUuid, username, options = {}) {
    // 租约模式：不再整段持仓库大锁（那是三只 bot 存桶串行的根源），
    // 改为桶级租约并行；DB 写（better-sqlite3 同步原子）无需大锁。
    return this.depositInventoryForOwnerLocked(ownerUuid, username, {
      barrelLease: true,
      alreadyCredited: options.alreadyCredited,
      ownersByKey: options.ownersByKey,
      depositLimits: options.depositLimits,
      referralActorUuid: options.referralActorUuid
    })
  }

  // options.alreadyCredited（itemKey → 数量）：背包里这部分实物此前已经记过账（记成了无着账），
  // 这次入库落地后把对应的无着账销掉，不会记两次。返回值里 deposited 是全部入库的实物，
  // storedWithoutCredit 是其中此前已记账的部分。
  async depositInventoryForOwnerLocked (ownerUuid, username, options = {}) {
    const before = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    if (!before.length) return { deposited: [], storedWithoutCredit: [], leftover: [] }

    this.trace('deposit', 'deposit_start', {
      ownerUuid,
      username,
      held: before.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
      decision: `开始入库：背包共 ${before.reduce((sum, item) => sum + item.amount, 0)} 个`
    })

    const depositResult = await this.depositAllPossible({ ...options, ownerUuid })

    const after = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    this.debug(`deposit inventory result owner=${username} before=${before.reduce((sum, item) => sum + item.amount, 0)} after=${after.reduce((sum, item) => sum + item.amount, 0)}`)
    const afterByKey = new Map(after.map(item => [item.itemKey, item.amount]))
    const deposited = []

    for (const item of before) {
      const left = afterByKey.get(item.itemKey) || 0
      const amount = item.amount - left
      if (amount > 0) deposited.push({ ...item, amount })
    }

    const alreadyCredited = new Map(options.alreadyCredited || [])
    const credited = []
    const storedWithoutCredit = []
    for (const item of deposited) {
      const marked = Number(alreadyCredited.get(item.itemKey)) || 0
      const excluded = Number.isSafeInteger(marked) && marked > 0 ? Math.min(item.amount, marked) : 0
      if (excluded > 0) storedWithoutCredit.push({ ...item, amount: excluded })
      if (item.amount > excluded) credited.push({ ...item, amount: item.amount - excluded })
    }
    const count = items => items.reduce((sum, item) => sum + item.amount, 0)

    this.trace('deposit', 'deposit_result', {
      ownerUuid,
      deposited: deposited.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
      storedWithoutCredit: storedWithoutCredit.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
      leftover: after.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
      stopReason: depositResult.stopReason || '',
      decision: !deposited.length
        ? '没有物品成功入库'
        : `入库完成：${[
            credited.length ? `${count(credited)} 个已记入账本` : '',
            storedWithoutCredit.length ? `${count(storedWithoutCredit)} 个此前已记账，只入库` : ''
          ].filter(Boolean).join('，')}`
    })

    // 已记账的残留在格子快照入账时一起销掉无着账，这里只记流水。
    if (credited.length) {
      const status = after.length ? 'partial' : 'ok'
      const message = after.length
        ? `leftover_items=${after.length}, leftover_amount=${after.reduce((sum, item) => sum + item.amount, 0)}`
        : ''
      this.db.transaction(() => {
        this.recordOwnerDeposit('deposit', status, ownerUuid, username, credited, message, options.ownersByKey)
        if (options.referralActorUuid && depositResult.deposited?.length) {
          const creditedKeys = new Set(credited.map(item => item.itemKey))
          const confirmed = depositResult.deposited.filter(item => creditedKeys.has(item.itemKey))
          this.db.referrals.recordActivity(options.referralActorUuid, 'deposit', confirmed)
        }
      })
    }

    return { deposited, storedWithoutCredit, leftover: after, stopReason: depositResult.stopReason || '' }
  }

  recordOwnerDeposit (type, status, fallbackOwner, fallbackUsername, items, message, ownersByKey) {
    const groups = new Map()
    for (const item of items) {
      const owner = String(ownersByKey?.get(item.itemKey) || fallbackOwner)
      if (!groups.has(owner)) groups.set(owner, [])
      groups.get(owner).push(item)
    }
    for (const [owner, values] of groups) {
      this.db.addTransaction(type, status, owner, owner === fallbackOwner ? fallbackUsername : this.db.ownerLabel(owner), values, message)
    }
  }

  // 只把背包里的东西放回仓库、不另外加账（取货失败回存等）。格子账下「东西在谁的格里就是谁的」：
  // 回存的物品落地时会自动记到主人名下，所以调用方要通过 ownersByKey（或 ownerUuid）说明这些东西是谁的；
  // 说不清归属的物品兜底记到 momo。取货时账目已经跟着实物扣掉了，回存落地再自动加回来，净效果不变。
  async depositInventoryWithoutBalance (type = 'recovery', message = '', options = {}) {
    // 与 depositInventoryForOwner 一致：桶级租约并行，不再整段持大锁。
    return this.depositInventoryWithoutBalanceLocked(type, message, { barrelLease: true, ...options })
  }

  async depositInventoryWithoutBalanceLocked (type = 'recovery', message = '', options = {}) {
    await this.ensureWithdrawPlayerMenuFresh()
    const before = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    if (!before.length) return { deposited: [], leftover: [] }

    const depositResult = await this.depositAllPossible({
      ...options,
      ownerUuid: String(options.ownerUuid || this.config.momoOwner || ''),
      ownersByKey: options.ownersByKey
    })

    const after = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    this.debug(`deposit inventory without balance result type=${type} before=${before.reduce((sum, item) => sum + item.amount, 0)} after=${after.reduce((sum, item) => sum + item.amount, 0)}`)
    const afterByKey = new Map(after.map(item => [item.itemKey, item.amount]))
    const deposited = []

    for (const item of before) {
      const left = afterByKey.get(item.itemKey) || 0
      const amount = item.amount - left
      if (amount > 0) deposited.push({ ...item, amount })
    }

    if (options.requireServerEvidence && !this.sameCraftItems(deposited, depositResult.deposited)) {
      throw new Error('回存明细与服务端确认的搬运数量不一致，保留原单。')
    }
    if (deposited.length) {
      const owner = String(options.ownerUuid || this.config.momoOwner)
      this.recordOwnerDeposit(type, 'ok', owner, this.db.ownerLabel(owner), deposited, message, options.ownersByKey)
    }

    return { deposited, leftover: after, stopReason: depositResult.stopReason || '' }
  }

  async returnUndeliveredPick (picked, ownerUuid, requestId) {
    const click = this.withdrawWindowClicker('barrel_withdraw')
    if (!click || this.hasPendingOwnSlotLedger() || this.db.getShulkerRepackRecovery(this.botId)) {
      throw new Error('取货还有未确认的搬运记录，保留原单。')
    }
    this.assertConnectionHealthy()
    await this.readWithdrawPlayerMenu(click)
    if (!this.sameCraftItems(picked, this.catalog.aggregatePrismarineItems(this.bot.inventory.items()))) {
      throw new Error('机器人背包与已拣货明细不一致，保留原单。')
    }
    if (!picked.length) return
    const returned = await this.depositInventoryWithoutBalance('withdraw_failed_return', `requestId=${requestId}`,
      { ownerUuid, requireServerEvidence: true })
    await this.readWithdrawPlayerMenu(click)
    if (returned.leftover.length || this.bot.inventory.items().length || this.hasPendingOwnSlotLedger() ||
        !this.sameCraftItems(picked, returned.deposited)) {
      throw new Error('本批物品未能全部核实回库，保留原单。')
    }
  }

  async depositAllPossible (options = {}) {
    options.check?.()
    await this.reconcilePendingSlotLedger()
    options = { ownerUuid: this.config.momoOwner, ...options }
    const creditedRemaining = new Map(options.alreadyCredited || [])
    const quotaReason = '仓库额度不足，超过本次分配的物品未入该仓。'
    // Keep a floor in the live inventory instead of trusting accumulated
    // click counts. Re-opening a window can reveal an earlier transfer.
    const keep = options.depositLimits && new Map(this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      .map(item => [item.itemKey, Math.max(0, item.amount - (options.depositLimits.get(item.itemKey) || 0))]))
    const limits = keep && new Map(options.depositLimits)
    if (keep && !pickDepositStacks(this.bot.inventory.items(), keep, limits, this.catalog).length) {
      return { stopReason: quotaReason, deposited: [] }
    }
    const chests = this.db.listChests()
    if (!chests.length) {
      this.trace('error', 'deposit_no_registered_chests', {
        decision: '没有任何已登记的木桶，无法入库'
      })
      throw new Error('没有已登记的箱子，请管理员先执行 !同步仓库 半径')
    }

    const skippedNoProgress = new Set()
    const maxEmptyAttempts = Number.isInteger(this.config.warehouse?.maxEmptyDepositAttempts)
      ? this.config.warehouse.maxEmptyDepositAttempts
      : 3
    const maxFullAttempts = Number.isInteger(this.config.warehouse?.maxFullDepositAttempts)
      ? this.config.warehouse.maxFullDepositAttempts
      : 8
    let emptyAttempts = 0
    let fullAttempts = 0
    let stopReason = ''
    const deposited = []
    // Each transfer is already click-confirmed. A filled barrel is a normal
    // checkpoint, not a terminal error: finish the remaining registered route
    // first, then independently verify every barrel that was actually touched.
    const craftVerificationQueue = new Map()
    const verifyQueuedCraftContainers = async () => {
      while (craftVerificationQueue.size) {
        const chest = craftVerificationQueue.values().next().value
        craftVerificationQueue.delete(chest.chestId)
        await this.verifyCraftContainer(chest, depositContext)
      }
    }
    const craftVisited = options.craftBatch ? new Set() : null
    let craftRoutePosition = options.craftBatch
      ? (this.bot.entity?.position || this.homePosition || null)
      : null
    // 格子账下存入要认主人：物品落地时自动记到这位主人名下。
    // ownerFor(itemKey) → 这种物品这次记到谁名下（一批物品可以分属不同主人：ownersByKey 按物品细分，
    // 否则整批都是 ownerUuid 的）。说不清主人的物品落地后由账本兜底（无着账认领 / momo）。
    const ownerFor = typeof options.ownerFor === 'function'
      ? options.ownerFor
      : (options.ownersByKey
          ? key => String(options.ownersByKey.get(key) || options.ownerUuid || '')
          : (options.ownerUuid ? () => String(options.ownerUuid) : null))
    const depositContext = {
      cause: options.craftBatch ? 'craft' : 'deposit',
      owner: String(options.ownerUuid || ''),
      ownerByKey: options.ownersByKey || null,
      creditClaims: [...creditedRemaining].map(([itemKey, limit]) => ({ ownerUuid: ownerFor(itemKey), itemKey, limit }))
    }
    const refreshDepositSnapshot = (chest, container) => {
      const changes = this.refreshChestSnapshot(chest, container, depositContext)
      for (const change of changes?.creditedClaims || []) {
        const left = creditedRemaining.get(change.itemKey) || 0
        creditedRemaining.set(change.itemKey, Math.max(0, left - change.amount))
      }
      depositContext.creditClaims = [...creditedRemaining].map(([itemKey, limit]) => ({ ownerUuid: ownerFor(itemKey), itemKey, limit }))
      return changes
    }

    while (this.bot.inventory.items().length) {
      if (keep && !pickDepositStacks(this.bot.inventory.items(), keep, limits, this.catalog).length) {
        stopReason = quotaReason
        break
      }
      const skipped = craftVisited
        ? new Set([...skippedNoProgress, ...craftVisited])
        : skippedNoProgress
      const nextChestArgs = {
        allowEmpty: emptyAttempts < maxEmptyAttempts,
        allowFull: fullAttempts < maxFullAttempts,
        craftBatch: Boolean(options.craftBatch),
        routePosition: craftRoutePosition,
        ownerFor,
        fixedDestinations: Boolean(options.barrelLease && !options.requireServerEvidence)
      }
      // 任务占用预占模式：选桶+预登记桶内槽位占用在锁内（毫秒级，快），走位/
      // 开桶/放物品在锁外（秒级，多只 bot 并行各存各的桶）。空槽与同 key 格都
      // 可能被 shift-click 落货，一并预占；开窗后再按窗口实际内容同步换登记。
      // 同 key 格只预占、也只并能并「这次存入主人自己的」格子（别人的半堆不动）。
      const selectAndLease = () => {
        const c = this.nextDepositChest(skipped, nextChestArgs)
        if (c) {
          const candidates = this.depositLedgerCandidates(c.chestId, ownerFor)
          if (options.craftBatch) this.leaseBarrel(c.chestId)
          this.leaseBarrelSlots(c.chestId, candidates.slots)
          this.trace('deposit', 'deposit_slots_preoccupied', {
            chest: this.describeChest(c),
            slotCount: candidates.slots.length,
            emptySlots: candidates.emptySlots,
            sameKeySlots: candidates.sameKeySlots,
            decision: `任务占用预占：登记空槽 ${candidates.emptySlots} 个 + 同 key 格 ${candidates.sameKeySlots} 个`
          })
        }
        return c
      }
      const chest = options.barrelLease
        ? (options.warehouseLockHeld ? selectAndLease() : await this.withWarehouseLock(selectAndLease))
        : this.nextDepositChest(skipped, nextChestArgs)
      if (!chest) {
        await verifyQueuedCraftContainers()
        stopReason = `没有本地记录可用的入库木桶；已尝试空槽木桶 ${emptyAttempts} 个、满记录木桶 ${fullAttempts} 个。请管理员执行 !同步 后再试。`
        this.debug('deposit no local candidate chest left')
        this.trace('decision', 'deposit_stop', {
          stopReason,
          emptyAttempts,
          fullAttempts,
          decision: '找不到可用的入库木桶，停止入库'
        })
        break
      }

      const emptyOnlyCandidate = chest.sameItemFree <= 0
      const fullRecordCandidate = chest.sameItemFree <= 0 && chest.emptySlots <= 0
      this.trace('deposit', 'deposit_candidate', {
        chest: this.describeChest(chest),
        sameItemFree: chest.sameItemFree,
        emptySlots: chest.emptySlots,
        decision: `选择木桶 ${this.describeChest(chest)} 入库（同类可叠加 ${chest.sameItemFree}，空槽 ${chest.emptySlots}）`
      })
      let container = null
      let movedInChest = 0
      let returnEvidencePending = false
      let reopenAfterConfirmedClose = false
      const noSpaceKeys = new Set()
      // 预占登记在选桶锁内，开窗在锁外（中间还有走位）：任何异常路径都必须放
      // 占用，选桶之后的开窗→放货→刷账本整段包进同一个 try/finally。
      try {
        container = await this.openContainerAt(chest)
        this.refreshChestSnapshot(chest, container, { cause: 'deposit_observe' })
        if (options.barrelLease) {
          // 开窗后按窗口实际内容重算候选占用格子，同步换登记（release +
          // re-lease 之间不许有 await，防止别的 bot 抢先登记同一批格子）。
          const candidates = this.depositWindowCandidates(container, ownerFor, chest.chestId)
          this.releaseBarrelSlots(chest.chestId)
          this.leaseBarrelSlots(chest.chestId, candidates.slots)
          this.trace('deposit', 'deposit_slots_preoccupied', {
            chest: this.describeChest(chest),
            slotCount: candidates.slots.length,
            emptySlots: candidates.emptySlots,
            sameKeySlots: candidates.sameKeySlots,
            decision: `开窗后按实际窗口重算任务占用：空槽 ${candidates.emptySlots} 个 + 同 key 格 ${candidates.sameKeySlots} 个`
          })

        }
        if (options.craftBatch) options.check?.()
        const emitDebug = options.onCraftDepositDebug && ((event, details) => options.onCraftDepositDebug(event, { ...details, chestId: chest.chestId }))
        const confirmedDeposit = options.requireServerEvidence
          ? createConfirmedDepositor(this, options.check, container, emitDebug, {
              resyncInvalidatedConfirmation: options.craftBatch === true,
              // 本桶 chestId：确认放行按任务占用判定他 bot 的容器格（每个桶
              // 新建 depositor 是现状，构造时该桶已确定）。
              chestId: chest.chestId,
              ownerFor
            })
          : null
        let progress = true
        let passCount = 0
        const maxPassesPerChest = 32
        while (progress && passCount < maxPassesPerChest && this.bot.inventory.items().length) {
          passCount++
          progress = false
          // The bot inventory snapshot can lag behind the open window after a
          // shift-click. Use the window's live player-inventory slots so a
          // moved item is not clicked again through its stale slot number.
          const items = pickDepositStacks(this.currentDepositItemsFromContainer(container), keep, limits, this.catalog)
          if (!items.length) break
          this.markSlotLedgerPending(chest.chestId, depositContext)
          // 普通存入走"定落点两次点击"：落点只挑本 bot 预占的格子（拿起→
          // 放到指定格）。shift-click 的落点由服务器自由选格，会踩进"他 bot
          // 任务正占着的空格"——那是对方的严格格，被塞东西会炸对方的整窗
          // 对账。全批没落账时非占用模式才回退老的并发 shift 批量。
          if (!confirmedDeposit && !options.requireServerEvidence) {
            const plannedMode = options.barrelLease && chest.chestId
            const batch = !plannedMode
              ? await this.tryDepositAllInto(container, items)
              : limits
                ? await this.depositQuotaBatch(container, items, chest.chestId, ownerFor)
                : await this.tryDepositPlannedInto(container, items, chest.chestId, ownerFor)
            if (batch.moved > 0) {
              if (limits) {
                for (const item of batch.deposited || []) {
                  limits.set(item.itemKey, Math.max(0, (limits.get(item.itemKey) || 0) - item.amount))
                }
              }
              progress = true
              movedInChest += batch.moved
              deposited.push(...(batch.deposited || []))
              this.debug(`deposited ${batch.moved} items in one parallel batch into ${this.describeChest(chest)}`)
            } else if (batch.attempted > 0 && !plannedMode) {
              for (const item of items) {
                const moved = await this.tryDepositInto(container, item)
                if (moved > 0) {
                  progress = true
                  movedInChest += moved
                  deposited.push({ ...this.catalog.fromPrismarineItem(item), amount: moved })
                  this.debug(`deposited ${moved} ${item.name} into ${this.describeChest(chest)}`)
                }
                await sleep(this.config.timing.containerSettleMs)
              }
            }
            if (!plannedMode || !limits) await sleep(this.config.timing.containerSettleMs)
            continue
          }
          for (const item of items) {
            if (options.requireServerEvidence) {
              const key = this.catalog.fromPrismarineItem(item).itemKey
              if (noSpaceKeys.has(key)) continue
              if (this.containerFreeSpaceFor(container, key, item) <= 0) {
                noSpaceKeys.add(key)
                continue
              }
            }
            if (options.craftBatch) options.check?.()
            if (options.requireServerEvidence && options.onPendingReturnChest && !returnEvidencePending) {
              options.onPendingReturnChest(chest.chestId)
              returnEvidencePending = true
            }
            const moved = confirmedDeposit ? await confirmedDeposit(container, item) : await this.tryDepositInto(container, item)
            // Reuse a negative capacity result only across synchronous checks.
            // Any awaited transfer may deliver a new window state, even if it
            // reports no movement. It must invalidate all skipped identities.
            noSpaceKeys.clear()
            if (moved > 0) {
              progress = true
              movedInChest += moved
              deposited.push({ ...this.catalog.fromPrismarineItem(item), amount: moved })
              this.debug(`deposited ${moved} ${item.name} into ${this.describeChest(chest)}`)
              this.trace('deposit', 'deposit_item', {
                chest: this.describeChest(chest),
                slot: item.slot,
                moved,
                decision: `存入 ${moved} 个 ${item.name}`
              })
              if (confirmedDeposit && this.bot.currentWindow !== container) {
                // The server may close the barrel immediately after a
                // confirmed shift-click. The transfer is authoritative, but
                // the old window must never be reused for another click.
                reopenAfterConfirmedClose = true
                break
              }
              if (!confirmedDeposit) await sleep(this.config.timing.containerSettleMs)
            }
          }
          if (reopenAfterConfirmedClose) break
        }
        refreshDepositSnapshot(chest, container)
      } finally {
        this.closeContainerQuietly(container)
        if (options.barrelLease) this.releaseBarrelSlots(chest.chestId)
        if (options.barrelLease && options.craftBatch) this.releaseBarrel(chest.chestId)
      }

      if (craftVisited && (!reopenAfterConfirmedClose || !this.bot.inventory.items().length)) {
        craftVisited.add(chest.chestId)
        craftRoutePosition = chest.approach?.status === 'ready'
          ? chest.approach.position
          : this.bot.entity?.position || craftRoutePosition
      }

      if (options.requireServerEvidence) {
        craftVerificationQueue.set(chest.chestId, chest)
        if (this.bot.inventory.items().length) {
          this.trace('deposit', 'deposit_verification_deferred', {
            chest: this.describeChest(chest),
            remainingChests: craftVerificationQueue.size,
            decision: '该木桶已处理完毕但背包仍有物品，先使用下一个已登记木桶，整批存入结束后再逐桶复核'
          })
        } else {
          await verifyQueuedCraftContainers()
        }
      }
      if (returnEvidencePending) options.onPendingReturnChest(null)
      options.check?.()

      if (movedInChest <= 0) {
        skippedNoProgress.add(chest.chestId)
        if (fullRecordCandidate) fullAttempts++
        else if (emptyOnlyCandidate) emptyAttempts++
        this.trace('decision', 'deposit_no_progress', {
          chest: this.describeChest(chest),
          decision: '该木桶没有存入任何物品，跳过并尝试下一个'
        })
      } else {
        this.trace('deposit', 'deposit_barrel_result', {
          chest: this.describeChest(chest),
          moved: movedInChest,
          decision: `该木桶共存入 ${movedInChest} 个`
        })
        skippedNoProgress.clear()
        emptyAttempts = 0
        fullAttempts = 0
      }
    }

    await verifyQueuedCraftContainers()
    return { stopReason, deposited: this.mergeItems(deposited) }
  }

  summarizeCraftSnapshotItems (items = []) {
    return items.map(item => ({
      itemId: item.itemId || item.name || 'unknown',
      amount: Number(item.amount || item.count || 0),
      fingerprint: item.itemKey ? shortKey(item.itemKey) : null
    }))
  }

  stabilizeCraftSnapshotMirror (snapshot) {
    const staleCursor = this.bot.inventory.selectedItem || null
    const sameWindow = !this.bot.currentWindow || this.bot.currentWindow === snapshot?.container
    // readServerContainer only succeeds after an independent full packet shows
    // the server cursor is empty. Mineflayer does not mirror carriedItem on
    // close, so clear only that now-proven-stale local cursor.
    if (staleCursor && sameWindow) this.bot.inventory.selectedItem = null
    if (snapshot?.container?.selectedItem) snapshot.container.selectedItem = null
    if (this.bot.currentWindow === snapshot?.container && snapshot.container) this.closeContainerQuietly(snapshot.container)
    return staleCursor && sameWindow ? staleCursor : null
  }

  craftSnapshotDiagnostics ({ chest, attempt, snapshot, expectedChest = null, expectedPlayer = null, staleCursor = null, ignoreSlots = null }) {
    const localPlayer = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    const specialSlots = []
    for (const slot of [0, 1, 2, 3, 4]) {
      const item = this.bot.inventory.slots?.[slot]
      if (item) specialSlots.push({ slot, ...this.summarizeCraftSnapshotItems([{
        itemId: item.name,
        amount: item.count,
        itemKey: this.catalog.fromPrismarineItem(item).itemKey
      }])[0] })
    }
    const checks = {
      // ignoreSlots：他 bot 任务占用的格子放行（占用 bot 对这些格子负责），
      // 默认 null = 全槽严格比对（合成回库复核等调用方行为不变）。
      recordedChestMatches: expectedChest === null ? null : this.sameCraftChestSlots(snapshot.chestSlots, expectedChest, ignoreSlots),
      expectedPlayerMatches: expectedPlayer === null ? null : this.sameCraftItems(snapshot.playerItems, expectedPlayer),
      localPlayerMatches: this.sameCraftItems(snapshot.playerItems, localPlayer),
      windowClosed: !this.bot.currentWindow,
      cursorEmpty: !this.bot.inventory.selectedItem,
      specialSlotsEmpty: specialSlots.length === 0
    }
    const reasons = []
    if (checks.recordedChestMatches === false) reasons.push('recorded_chest_mismatch')
    if (checks.expectedPlayerMatches === false) reasons.push('expected_player_mismatch')
    if (!checks.localPlayerMatches) reasons.push('local_player_mismatch')
    if (!checks.windowClosed) reasons.push('window_still_open')
    if (!checks.cursorEmpty) reasons.push('local_cursor_nonempty')
    if (!checks.specialSlotsEmpty) reasons.push('crafting_slots_nonempty')
    return {
      chest: this.describeChest(chest),
      attempt,
      reasons,
      checks,
      serverCursorEmpty: true,
      staleCursorCleared: Boolean(staleCursor),
      staleCursor: staleCursor
        ? this.summarizeCraftSnapshotItems([{
            itemId: staleCursor.name,
            amount: staleCursor.count,
            itemKey: this.catalog.fromPrismarineItem(staleCursor).itemKey
          }])[0]
        : null,
      recordedChest: expectedChest === null ? null : this.summarizeCraftSnapshotItems(expectedChest),
      serverChest: this.summarizeCraftSnapshotItems(snapshot.chestSlots),
      expectedPlayer: expectedPlayer === null ? null : this.summarizeCraftSnapshotItems(expectedPlayer),
      serverPlayer: this.summarizeCraftSnapshotItems(snapshot.playerItems),
      localPlayer: this.summarizeCraftSnapshotItems(localPlayer),
      specialSlots
    }
  }

  snapshotMismatchMessage (scope, reasons) {
    const labels = {
      recorded_chest_mismatch: '木桶服务器内容与本次已确认记录不一致',
      expected_player_mismatch: '服务端背包与点击前背包不一致',
      local_player_mismatch: '本地背包镜像与服务端背包不一致',
      window_still_open: '容器窗口未关闭',
      local_cursor_nonempty: '本地光标仍残留物品',
      crafting_slots_nonempty: '玩家合成格仍有物品'
    }
    return `${scope}（${reasons.map(reason => labels[reason] || reason).join('；')}）。`
  }

  async verifyCraftContainer (chest, context = {}) {
    try {
      if (this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner) {
        return await this.withBarrelLeases([chest.chestId], () => this.verifyCraftContainer(chest, context))
      }
      // 桶可能正被其它 bot 的并行存入租用（锁外放物品段）；等租约放掉
      // 再取权威快照对账，避免把"别人正在放"的中间状态当成不一致。
      await this.waitBarrelLeaseRelease(chest.chestId)
      // 等其他任务交还槽位。仍被占用的格子从本次快照对比中排除。
      await this.waitBarrelSlotsFree(chest.chestId, [], 8000)
      const expectedChest = this.db.listChestSlots(chest.chestId).filter(row => row.slot !== null)
        .map(row => ({ slot: row.slot, itemKey: row.itemKey, amount: row.amount }))
      const expectedPlayer = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      let snapshot
      let diagnostics
      let ignoreSlots = new Set()
      for (let attempt = 1; attempt <= 2; attempt++) {
        snapshot = await readServerContainer(this, chest, this.catalog, this.bot, { validateOffhand: true })
        const staleCursor = this.stabilizeCraftSnapshotMirror(snapshot)
        // 本时刻他 bot 登记任务占用的格子：证据比对放行（变化归占用的 bot 负责），
        // 账本替换时也保留这些格子的 DB 旧记录不被本快照覆盖。
        ignoreSlots = new Set()
        for (let slot = 0; slot < this.expectedContainerSlots(); slot++) {
          if (this.isSlotLeasedByOther(chest.chestId, slot)) ignoreSlots.add(slot)
        }
        if (ignoreSlots.size) this.trace('deposit', 'craft_verify_foreign_slots_ignored', {
          chest: this.describeChest(chest),
          slots: [...ignoreSlots],
          decision: `证据复核放行他 bot 任务占用的 ${ignoreSlots.size} 个格子，不参与本 bot 对账且账本保留其旧记录`
        })
        diagnostics = this.craftSnapshotDiagnostics({ chest, attempt, snapshot, expectedChest, expectedPlayer, staleCursor, ignoreSlots })
        if (!diagnostics.reasons.length) break
        this.trace('deposit', 'craft_container_snapshot_mismatch', {
          ...diagnostics,
          decision: attempt < 2 && diagnostics.reasons.length === 1 && diagnostics.reasons[0] === 'local_player_mismatch'
            ? '首次快照只发现本地背包镜像滞后，重读本次木桶一次'
            : '快照差异不能安全自动消除，停止并交给合成恢复'
        })
        const retryable = attempt < 2 && diagnostics.reasons.length === 1 && diagnostics.reasons[0] === 'local_player_mismatch'
        if (!retryable) {
          const error = new Error(this.snapshotMismatchMessage('取存后的服务端箱子或背包快照与预测结果不一致，等待合成恢复', diagnostics.reasons))
          error.craftSnapshotDiagnostics = diagnostics
          throw error
        }
        await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
      }
      // 整桶替换账本前，把他 bot 任务占用的格子用 DB 旧记录补回：这些格子正被
      // 占用的 bot 搬运，快照里只是它的在途中间状态，直接覆盖会把他 bot 的物品
      // 记丢/记多；保留旧记录，占用的 bot 任务结束会按自己的实测刷新该桶。
      // DB 行只有 slot/itemKey/amount，补全物品档案字段（与 replaceChestSlots
      // 的 upsertItem 入参形状一致）后再拼回。
      if (ignoreSlots.size) {
        const foreignRows = expectedChest.filter(row => ignoreSlots.has(row.slot))
          .map(row => ({ ...this.db.getItemByKey(row.itemKey), ...row }))
        this.db.replaceChestSlots(chest.chestId,
          snapshot.chestSlots.filter(row => !ignoreSlots.has(row.slot)).concat(foreignRows), context)
      } else {
        this.db.replaceChestSlots(chest.chestId, snapshot.chestSlots, context)
      }
    } catch (error) {
      error.uncertainTransfer = true
      throw error
    }
  }

  async refreshUnconfirmedCraftReturn (chest, context = {}) {
    try {
      if (this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner) {
        await this.waitBarrelSlotsFree(chest.chestId)
        return await this.withBarrelLeases([chest.chestId], () => this.refreshUnconfirmedCraftReturn(chest, context))
      }
      let snapshot
      let diagnostics
      for (let attempt = 1; attempt <= 2; attempt++) {
        snapshot = await readServerContainer(this, chest, this.catalog, this.bot, { validateOffhand: true })
        const staleCursor = this.stabilizeCraftSnapshotMirror(snapshot)
        diagnostics = this.craftSnapshotDiagnostics({ chest, attempt, snapshot, staleCursor })
        if (!diagnostics.reasons.length) break
        this.trace('deposit', 'pending_return_snapshot_mismatch', {
          ...diagnostics,
          decision: attempt < 2 && diagnostics.reasons.length === 1 && diagnostics.reasons[0] === 'local_player_mismatch'
            ? '首次快照只发现本地背包镜像滞后，重读待复核木桶一次'
            : '快照差异不能安全自动消除，保留待复核状态'
        })
        const retryable = attempt < 2 && diagnostics.reasons.length === 1 && diagnostics.reasons[0] === 'local_player_mismatch'
        if (!retryable) {
          const error = new Error(this.snapshotMismatchMessage('合成回库复核的服务端背包快照与当前背包不一致', diagnostics.reasons))
          error.craftSnapshotDiagnostics = diagnostics
          throw error
        }
        await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
      }
      this.noteChestMutation(chest.chestId)
      // 整桶已按服务端实物重读，和 refreshChestSnapshot 一样在同一次事务里了结本机器人
      // 在这个桶上的待确认记录；留着的话，同一次恢复里下一次回库会为它再开一次桶。
      this.db.transaction(() => {
        const changes = this.db.replaceChestSlots(chest.chestId, snapshot.chestSlots, context)
        this.db.clearSlotLedgerPending?.(chest.chestId, this.botId)
        return changes
      })
    } catch (error) {
      error.uncertainTransfer = true
      throw error
    }
  }

  // Reuse the already confirmed craft barrel window when every piece of
  // evidence still lines up. If anything changed, close it and take one fresh
  // authoritative snapshot before continuing; an uncertain transfer never
  // proceeds on a stale client window.
  async reuseOrReopenCraftContainer (chest, container, evidence) {
    if (evidence?.isReusable?.()) return { container, evidence }

    const local = snapshotCraftWindow(container, this.catalog, this.bot)
    evidence?.dispose?.()
    this.closeContainerQuietly(container)
    // Mineflayer copies the window's player slots into bot.inventory on close.
    const closedPlayer = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())

    let reopened
    try {
      reopened = await openServerContainer(this, chest, this.catalog, this.bot, { keepEvidence: true, validateOffhand: true })
    } catch (error) {
      error.uncertainTransfer = true
      throw error
    }
    const botMatches = this.sameCraftItems(reopened.playerItems, closedPlayer) &&
      this.sameCraftItems(reopened.playerItems, this.catalog.aggregatePrismarineItems(this.bot.inventory.items()))
    // 他 bot 任务占用的格子不参与重开比对：占用 bot 正在搬运自己的格子，中间
    // 状态不代表账实错位；本 bot 自己占用的格子照常严格（isSlotLeasedByOther 排除自己）。
    const foreignSlots = new Set()
    const chestSlotCount = Number.isInteger(reopened.container?.inventoryStart)
      ? reopened.container.inventoryStart
      : this.expectedContainerSlots()
    for (let slot = 0; slot < chestSlotCount; slot++) {
      if (this.isSlotLeasedByOther(chest.chestId, slot)) foreignSlots.add(slot)
    }
    if (foreignSlots.size) this.trace('open', 'craft_reopen_foreign_slots_ignored', {
      chest: this.describeChest(chest),
      slots: [...foreignSlots],
      decision: `重开窗口比对放行他 bot 任务占用的 ${foreignSlots.size} 个格子，不参与本 bot 比对`
    })
    const matches = local && this.sameCraftChestSlots(reopened.chestSlots, local.chestSlots, foreignSlots) &&
      this.sameCraftItems(reopened.playerItems, local.playerItems) && botMatches &&
      !reopened.container.selectedItem && !this.bot.inventory.selectedItem &&
      !this.bot.inventory.slots?.slice(0, 5).some(Boolean)
    if (!matches) {
      this.closeContainerQuietly(reopened.container)
      reopened.evidence?.dispose?.()
      const error = new Error('合成取料窗口失去服务端证据，重开后的木桶或背包快照仍不一致。')
      error.uncertainTransfer = true
      throw error
    }
    return reopened
  }

  // ignoreSlots（可选）：两侧同为"他 bot 登记任务占用"的桶内格子不参与比对。
  // 一个格子被某 bot 登记任务占用 = 该格子的变化归它负责、是有主的，不算本 bot
  // 的账实错位；两侧同过滤保证缺条目/多条目都不触发误报。默认 null = 全槽严格比对。
  sameCraftChestSlots (left, right, ignoreSlots = null) {
    const ignored = ignoreSlots && ignoreSlots.size ? ignoreSlots : null
    const entries = values => JSON.stringify((ignored
      ? values.filter(value => !ignored.has(value.slot))
      : values).map(value => [value.slot, value.itemKey, value.amount]).sort((a, b) => a[0] - b[0]))
    return entries(left) === entries(right)
  }

  sameCraftItems (left, right) {
    const totals = values => JSON.stringify(values.map(value => [value.itemKey, value.amount]).sort((a, b) => a[0].localeCompare(b[0])))
    return totals(left) === totals(right)
  }

  // 同一任务的嵌套仓库操作共享身份。重连或迟到的 finally 只能释放自己登记的占用。
  get leaseOwner () {
    return this.warehouseState.taskContext?.getStore() || this
  }

  hasForeignBarrelLease (chestId) {
    const lease = this.warehouseState.barrelLeases.get(chestId)
    return Boolean(lease && lease !== this.leaseOwner)
  }

  leaseBarrel (chestId, { reconcilePending = false } = {}) {
    this.assertConnectionHealthy()
    if (this.hasForeignBarrelLease(chestId) || this.hasForeignSlotLeases(chestId)) {
      throw new Error(`木桶 ${chestId} 仍被其他任务占用，请稍后重试。`)
    }
    if (!reconcilePending && foreignPendingBarrels(this.db, this.botId).has(chestId)) {
      throw new Error(`木桶 ${chestId} 还有其他机器人的搬运记录待复核，请等待原机器人恢复。`)
    }
    this.warehouseState.barrelLeases.set(chestId, this.leaseOwner)
  }

  releaseBarrel (chestId) {
    if (this.warehouseState.barrelLeases.get(chestId) === this.leaseOwner) this.warehouseState.barrelLeases.delete(chestId)
  }

  async withBarrelLeases (chestIds, fn, { timeoutMs = 8000 } = {}) {
    const ids = [...new Set(chestIds)]
    const deadline = Date.now() + Math.max(0, timeoutMs)
    // 等待期间不持有新租约。桶全部可用后，在同一轮事件循环中同步登记。
    while (true) {
      this.assertConnectionHealthy()
      const blocked = ids.find(id => this.hasForeignBarrelLease(id) || this.hasForeignSlotLeases(id))
      if (!blocked) break
      if (Date.now() >= deadline) throw new Error(`木桶 ${blocked} 仍被其他任务占用，请稍后重试。`)
      await sleep(Math.min(50, deadline - Date.now()))
    }
    const acquired = []
    try {
      for (const chestId of ids) {
        if (this.warehouseState.barrelLeases.get(chestId) === this.leaseOwner) continue
        this.leaseBarrel(chestId)
        acquired.push(chestId)
      }
      return await fn()
    } finally {
      for (const chestId of acquired) this.releaseBarrel(chestId)
    }
  }

  async waitBarrelLeaseRelease (chestId, timeoutMs = 8000) {
    const deadline = Date.now() + timeoutMs
    while (this.hasForeignBarrelLease(chestId)) {
      this.assertConnectionHealthy()
      if (Date.now() >= deadline) throw new Error(`木桶 ${chestId} 仍被其他任务占用，请稍后重试。`)
      await sleep(200)
    }
    this.assertConnectionHealthy()
  }

  leaseBarrelSlots (chestId, slots = []) {
    if (!chestId) return
    this.assertConnectionHealthy()
    if (this.hasForeignBarrelLease(chestId) || (slots.length && this.hasForeignSlotLeases(chestId, slots))) {
      throw new Error(`木桶 ${chestId} 的目标槽位仍被其他任务占用，请稍后重试。`)
    }
    if (!slots.length) return
    const owners = this.warehouseState.barrelSlotLeases.get(chestId) || new Map()
    const unverified = (this.db.listSlotLedgerPending?.() || []).some(row =>
      row.chestId === chestId && row.botId !== this.botId && ![...owners.keys()].some(owner => owner.botId === row.botId))
    if (unverified) throw new Error(`木桶 ${chestId} 还有其他机器人的搬运记录待复核，请等待原机器人恢复。`)
    const held = owners.get(this.leaseOwner) || new Set()
    for (const slot of slots) {
      if (Number.isInteger(slot) && slot >= 0) held.add(slot)
    }
    owners.set(this.leaseOwner, held)
    this.warehouseState.barrelSlotLeases.set(chestId, owners)
  }

  releaseBarrelSlots (chestId) {
    const owners = this.warehouseState.barrelSlotLeases.get(chestId)
    if (!owners) return
    owners.delete(this.leaseOwner)
    if (!owners.size) this.warehouseState.barrelSlotLeases.delete(chestId)
  }

  isSlotLeasedByOther (chestId, slot) {
    const perBot = this.warehouseState.barrelSlotLeases?.get(chestId)
    if (!perBot) return false
    for (const [owner, leased] of perBot) {
      if (owner === this.leaseOwner) continue
      if (leased?.has(slot)) return true
    }
    return false
  }

  // slots 为空时表示"存在他 bot 登记的任何任务占用"。
  hasForeignSlotLeases (chestId, slots = []) {
    const perBot = this.warehouseState.barrelSlotLeases?.get(chestId)
    if (!perBot) return false
    for (const [owner, leased] of perBot) {
      if (owner === this.leaseOwner || !leased?.size) continue
      if (!slots.length) return true
      for (const slot of slots) {
        if (leased.has(slot)) return true
      }
    }
    return false
  }

  // 等待条件 = 无他 bot 独占租约（barrelLeases）且目标格子无他 bot 登记的任务占用；
  // 等待只用于决定是否重读。真正登记前同步复查冲突，超时不授权点击。
  // 返回 true = 等待期间观察到过他 bot 的独占租约或目标格子的任务占用（窗口内容可能
  // 已被他 bot 改动，调用方需要关窗重读）。
  async waitBarrelSlotsFree (chestId, slots = [], timeoutMs = 8000) {
    const start = Date.now()
    let sawForeignBlock = false
    while (Date.now() - start < timeoutMs && !this.isClientClosed()) {
      this.assertConnectionHealthy()
      if (!this.hasForeignBarrelLease(chestId) && !this.hasForeignSlotLeases(chestId, slots)) return sawForeignBlock
      sawForeignBlock = true
      await sleep(200)
    }
    this.assertConnectionHealthy()
    return sawForeignBlock
  }

  // 存货预占（账本侧）：候选占用格子 = 该桶的空槽 ∪ 同 key 格。shift-click
  // 落货只会落进这两类格子，开窗前先按账本全部预登记给本 bot（选桶锁内调用）。
  // 格子账下同 key 格有主人：只预占、也只并「这次存入的主人自己的」格子
  //（ownerFor(itemKey) → 这种物品这次记到谁名下；不传则不认主人，兼容旧调用）。
  depositLedgerCandidates (chestId, ownerFor = null) {
    const containerSlots = this.config.warehouse?.containerSlots || 27
    const depositKeys = new Set(this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      .map(item => item.itemKey))
    const owners = ownerFor && typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chestId) : null
    const used = new Set()
    const sameKey = new Set()
    for (const row of this.db.listChestSlots(chestId)) {
      if (row.chestId !== chestId || !Number.isInteger(row.slot) || row.slot < 0 || row.slot >= containerSlots) continue
      used.add(row.slot)
      if (depositKeys.has(row.itemKey) && (!owners || owners.get(row.slot) === String(ownerFor(row.itemKey) || ''))) sameKey.add(row.slot)
    }
    const slots = []
    let emptySlots = 0
    for (let slot = 0; slot < containerSlots; slot++) {
      if (used.has(slot)) continue
      slots.push(slot)
      emptySlots++
    }
    for (const slot of sameKey) slots.push(slot)
    return { slots, emptySlots, sameKeySlots: sameKey.size }
  }

  // Shift-click 不可并入别人的同款格子；指定落点的存入则另行筛选目标格。
  canDepositForOwner (container, itemKey, chestId, ownerUuid, confirmedOwner) {
    if (typeof this.db.listSlotOwners !== 'function') return true
    const owners = this.db.listSlotOwners(chestId)
    return this.containerContentItems(container).every(item =>
      this.catalog.fromPrismarineItem(item).itemKey !== itemKey ||
      (owners.get(item.slot) ?? confirmedOwner?.(item)) === String(ownerUuid || ''))
  }

  // 存货预占（窗口侧）：开窗后按实际窗口内容重算候选占用格子 = 空槽 ∪ 同 key 格。
  // 同上：同 key 格只算这次存入主人自己的（窗口格号就是桶内格号）。
  depositWindowCandidates (container, ownerFor = null, chestId = '') {
    const depositKeys = new Set(this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      .map(item => item.itemKey))
    const owners = ownerFor && chestId && typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chestId) : null
    const start = Number(container?.inventoryStart)
    const slots = []
    let emptySlots = 0
    let sameKeySlots = 0
    if (Array.isArray(container?.slots) && Number.isInteger(start)) {
      for (let slot = 0; slot < start; slot++) {
        const item = container.slots[slot]
        if (!item) {
          slots.push(slot)
          emptySlots++
        } else {
          const key = this.catalog.fromPrismarineItem(item).itemKey
          if (depositKeys.has(key) && (!owners || owners.get(slot) === String(ownerFor(key) || ''))) {
            slots.push(slot)
            sameKeySlots++
          }
        }
      }
    }
    return { slots, emptySlots, sameKeySlots }
  }

  nextDepositChest (skipped = new Set(), options = {}) {
    const containerSlots = this.config.warehouse?.containerSlots || 27
    const inventorySpace = this.currentDepositSpaceByItemKey()
    if (!inventorySpace.size) return null

    const ownerUuid = String(options.ownerUuid || '')
    const ownerFor = typeof options.ownerFor === 'function'
      ? options.ownerFor
      : (ownerUuid ? () => ownerUuid : null)
    const ownerAware = Boolean(ownerFor) && typeof this.db.listDepositCandidatesFor === 'function'
    const chests = new Map()
    if (ownerAware) {
      // 同款只能并自己的半堆。Shift-click 不能选含别人同款的桶；定落点模式仍可使用其中的空格。
      for (const row of this.db.listDepositCandidatesFor([...inventorySpace.keys()], ownerFor)) {
        if (row.foreignSameKey && !options.fixedDestinations) continue
        let sameItemFree = 0
        for (const slot of row.mergeSlots) {
          const info = inventorySpace.get(slot.itemKey)
          if (info && !info.noMerge) sameItemFree += Math.max(0, info.stackSize - Number(slot.amount || 0))
        }
        chests.set(row.chestId, {
          chestId: row.chestId,
          x: row.x,
          y: row.y,
          z: row.z,
          blockName: row.blockName,
          usedSlots: new Set(Array.from({ length: Number(row.usedSlots) || 0 }, (_, index) => index)),
          sameItemFree
        })
      }
    } else {
      for (const row of this.db.listChestSlots()) {
        let chest = chests.get(row.chestId)
        if (!chest) {
          chest = {
            chestId: row.chestId,
            x: row.x,
            y: row.y,
            z: row.z,
            blockName: row.blockName,
            usedSlots: new Set(),
            sameItemFree: 0
          }
          chests.set(row.chestId, chest)
        }
        if (row.slot === null || row.slot === undefined || row.slot < 0 || row.slot >= containerSlots) continue
        chest.usedSlots.add(row.slot)
        const info = inventorySpace.get(row.itemKey)
        if (info && !info.noMerge) {
          chest.sameItemFree += Math.max(0, info.stackSize - Number(row.amount || 0))
        }
      }
    }

    const foreignPending = foreignPendingBarrels(this.db, this.botId)
    const candidates = [...chests.values()]
      .filter(chest => !skipped.has(chest.chestId) && !this.warehouseState.barrelLeases.has(chest.chestId) &&
        !this.hasForeignSlotLeases(chest.chestId) && !foreignPending.has(chest.chestId))
      .map(chest => {
        const emptySlots = Math.max(0, containerSlots - chest.usedSlots.size)
        return {
          ...chest,
          emptySlots,
          score: chest.sameItemFree > 0 ? 1000000 + chest.sameItemFree : emptySlots
        }
      })
      .filter(chest => chest.sameItemFree > 0 || chest.emptySlots > 0)
    const fullRecordCandidates = [...chests.values()]
      .filter(chest => !skipped.has(chest.chestId) && !this.warehouseState.barrelLeases.has(chest.chestId) &&
        !this.hasForeignSlotLeases(chest.chestId) && !foreignPending.has(chest.chestId))
      .map(chest => {
        const emptySlots = Math.max(0, containerSlots - chest.usedSlots.size)
        return { ...chest, emptySlots, score: 0 }
      })
      .filter(chest => chest.sameItemFree <= 0 && chest.emptySlots <= 0)

    const sameItemCandidates = candidates.filter(chest => chest.sameItemFree > 0)
    const candidatePool = sameItemCandidates.length
      ? sameItemCandidates
      : (options.allowEmpty !== false && candidates.some(chest => chest.emptySlots > 0)
          ? candidates.filter(chest => chest.emptySlots > 0)
          : (options.allowFull ? fullRecordCandidates : []))

    const origin = options.routePosition || this.bot.entity?.position || this.homePosition
    const resolve = this.containerRouteResolver()
    let best = null
    if (options.craftBatch) {
      if (candidatePool.length) {
        let topCapacity = -Infinity
        for (const chest of candidatePool) {
          if (chest.sameItemFree > topCapacity) topCapacity = chest.sameItemFree
        }
        const topTier = candidatePool.filter(chest => chest.sameItemFree === topCapacity)
        best = this.selectNearestChestsByApproach(topTier, origin, resolve, {
          limit: 1,
          compareTie: (a, b) => a.chestId.localeCompare(b.chestId)
        })[0] || null
      }
    } else {
      // 容量优先；差距小（≤8 格）的桶里选最近的，省跑路
      candidatePool.sort((a, b) => b.score - a.score || b.sameItemFree - a.sameItemFree || b.emptySlots - a.emptySlots || a.chestId.localeCompare(b.chestId))
      const top = candidatePool[0]
      if (top) {
        const nearGroup = candidatePool.filter(chest => top.score - chest.score <= 8)
        best = this.selectNearestChestsByApproach(nearGroup, origin, resolve, {
          limit: 1,
          compareTie: (a, b) => b.score - a.score || a.chestId.localeCompare(b.chestId)
        })[0] || null
      }
    }
    if (best) {
      best.approach ||= resolve(best, { fromPosition: origin })
      this.debug(`deposit candidate ${this.describeChest(best)} sameFree=${best.sameItemFree} emptySlots=${best.emptySlots}`)
    }
    return best
  }

  isNonMergeableInventoryItem (item) {
    if (!item) return false
    const itemId = `minecraft:${item.name}`
    if (this.catalog?.isBeeContainer?.(itemId)) {
      const components = Array.isArray(item.components) ? item.components : []
      if (components.some(component => ['bees', 'block_entity_data', 'custom_data'].includes(component?.type))) {
        return true
      }
      if (item.nbt) return true
    }
    return false
  }

  canStackPhysicallyInWindow (a, b) {
    return canStackPhysically(a, b, this.catalog)
  }

  currentDepositSpaceByItemKey () {
    const map = new Map()
    for (const item of this.bot.inventory.items()) {
      const normalized = this.catalog.fromPrismarineItem(item)
      const stackSize = item.stackSize || this.catalog.getStackSize(`minecraft:${item.name}`)
      const noMerge = this.isNonMergeableInventoryItem(item)
      const existing = map.get(normalized.itemKey)
      if (existing) {
        existing.amount += item.count
        existing.stackSize = Math.max(existing.stackSize, stackSize)
        if (!noMerge) existing.noMerge = false
      } else {
        map.set(normalized.itemKey, { itemKey: normalized.itemKey, stackSize, amount: item.count, noMerge })
      }
    }
    return map
  }

  currentDepositItemsFromContainer (container) {
    const items = []
    const start = Number(container?.inventoryStart)
    const end = Number(container?.inventoryEnd)
    if (!Array.isArray(container?.slots) || !Number.isInteger(start) || !Number.isInteger(end)) return items
    for (let slot = start; slot < end; slot++) {
      const item = container.slots[slot]
      if (item) items.push({ ...item, windowSlot: slot })
    }
    return items
  }

  async tryDepositInto (container, item) {
    const normalized = this.catalog.fromPrismarineItem(item)
    const free = this.containerFreeSpaceFor(container, normalized.itemKey, item)
    if (free <= 0) {
      this.debug(`deposit no actual space for ${item.name} key=${normalized.itemKey}`)
      return 0
    }

    const windowSlot = Number.isInteger(item.windowSlot)
      ? item.windowSlot
      : this.windowSlotFromBotInventorySlot(container, item.slot)
    if (windowSlot === null) return 0
    const sourceWindowItem = container.slots?.[windowSlot] || null
    if (!sourceWindowItem) {
      this.debug(`deposit skip stale inventory slot ${item.name}@${item.slot}: window slot ${windowSlot} is empty`)
      return 0
    }
    const sourceCount = Math.max(0, Number(sourceWindowItem.count || item.count || 0))
    const canObserveContainerContents = typeof container.containerItems === 'function' || typeof container.items === 'function'
    const beforeContainerCount = canObserveContainerContents ? this.countContainerItem(container, normalized.itemKey) : 0

    try {
      await this.bot.clickWindow(windowSlot, 0, 1)
      const timeoutMs = Math.max(
        Number(this.config.timing?.containerSettleMs || 0),
        Number(this.config.timing?.inventoryUpdateTimeoutMs || 2000),
        500
      )
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const currentSlotItem = container.slots?.[windowSlot] || null
        const currentContainerCount = canObserveContainerContents
          ? this.countContainerItem(container, normalized.itemKey)
          : beforeContainerCount
        const sourceDecrease = currentSlotItem
          ? Math.max(0, sourceCount - Number(currentSlotItem.count || 0))
          : sourceCount
        const containerIncrease = canObserveContainerContents
          ? Math.max(0, currentContainerCount - beforeContainerCount)
          : sourceDecrease
        const moved = Math.min(sourceDecrease, containerIncrease, free)
        if (moved > 0) {
          if (!container.selectedItem && (sourceDecrease >= moved || !currentSlotItem)) return moved
        }
        await sleep(50)
      }
      // A predicted inventory decrease without a matching container increase is
      // not a successful deposit. Do not credit the owner's balance for it.
      return 0
    } catch (error) {
      this.debug(`deposit exact slot ${item.name}@${item.slot} failed: ${error.message}`)
      return 0
    }
  }

  // 回盒与异常回存指定落点，不合并别人的格子，也不占用其他机器人的落点。
  async tryDepositOwnedInto (container, item, chestId = '', ownerUuid = '') {
    if (!chestId) return this.tryDepositInto(container, item)
    const key = this.catalog.fromPrismarineItem(item).itemKey
    const owner = String(ownerUuid || '')
    const owners = chestId && owner && typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chestId) : null
    const start = Number(container?.inventoryStart)
    if (!owners || !Number.isInteger(start) || !this.warehouseState?.barrelSlotLeases) return this.tryDepositInto(container, item)
    const slots = []
    for (let slot = 0; slot < start; slot++) {
      const stack = container.slots?.[slot]
      if (!stack || (this.catalog.fromPrismarineItem(stack).itemKey === key && owners.get(slot) === owner)) slots.push(slot)
    }
    const held = new Set(this.warehouseState.barrelSlotLeases.get(chestId)?.get(this.leaseOwner) || [])
    this.leaseBarrelSlots(chestId, slots.filter(slot => !this.isSlotLeasedByOther(chestId, slot)))
    try {
      return (await this.tryDepositPlannedInto(container, [item], chestId, () => owner)).moved
    } finally {
      this.releaseBarrelSlots(chestId)
      if (held.size) this.leaseBarrelSlots(chestId, [...held])
    }
  }

  // 一次性把整窗物品并发点完：所有 shift-click 同一拍发出（服务器按包序
  // 串行处理，shift-click 失败物品原地留在背包，天然无副作用），然后统一
  // 等每个格子变空确认。格子间判定正交，互不干扰。任何格子没等到确认就
  // 当作失败：物品留在背包，交给外层换桶/回退逐个重试。
  async tryDepositAllInto (container, items) {
    const clickables = []
    for (const item of items) {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (this.containerFreeSpaceFor(container, normalized.itemKey, item) <= 0) {
        this.debug(`deposit no actual space for ${item.name} key=${normalized.itemKey}`)
        continue
      }
      const windowSlot = Number.isInteger(item.windowSlot)
        ? item.windowSlot
        : this.windowSlotFromBotInventorySlot(container, item.slot)
      if (windowSlot === null) continue
      const sourceWindowItem = container.slots?.[windowSlot] || null
      if (!sourceWindowItem) {
        this.debug(`deposit skip stale inventory slot ${item.name}@${item.slot}: window slot ${windowSlot} is empty`)
        continue
      }
      clickables.push({ item, windowSlot, sourceCount: Math.max(0, Number(sourceWindowItem.count || item.count || 0)) })
    }
    if (!clickables.length) return { moved: 0, attempted: 0, deposited: [] }

    // 容量配额：shift-click 的落点由服务器按"先并同类型未满堆、再开空格"
    // 决定，且新开出来的格还会被后续同 key 的叠继续并满（64→开格→下一叠
    // 并进来）。所以配额按 key 总量算：总量 ≤ 并堆余量+空格×堆叠上限就
    // 全点；放不进的这轮不点。否则点了也落不了地（源格永不清空），确认
    // 循环只能干等满 2000ms 超时。配额后每个点出去的都落得了地，确认秒退。
    const mergeHeadroom = new Map()
    let emptySlots = 0
    const containerRegion = Number.isInteger(container.inventoryStart)
      ? container.inventoryStart
      : (this.config.warehouse?.containerSlots || 27)
    for (let slot = 0; slot < containerRegion; slot++) {
      const slotItem = container.slots?.[slot]
      if (!slotItem) { emptySlots++; continue }
      const normalizedSlot = this.catalog.fromPrismarineItem(slotItem)
      const slotStackSize = slotItem.stackSize || this.catalog.getStackSize(`minecraft:${slotItem.name}`)
      mergeHeadroom.set(normalizedSlot.itemKey, (mergeHeadroom.get(normalizedSlot.itemKey) || 0) +
        Math.max(0, slotStackSize - Number(slotItem.count || 0)))
    }
    const byKey = new Map()
    for (const clickable of clickables) {
      const normalized = this.catalog.fromPrismarineItem(clickable.item)
      const stackSize = clickable.item.stackSize || this.catalog.getStackSize(`minecraft:${clickable.item.name}`)
      let entry = byKey.get(normalized.itemKey)
      if (!entry) {
        entry = { stackSize, headroom: mergeHeadroom.get(normalized.itemKey) || 0, stacks: [] }
        byKey.set(normalized.itemKey, entry)
      }
      entry.stacks.push(clickable)
    }
    const plan = []
    for (const entry of byKey.values()) {
      entry.stacks.sort((a, b) => b.sourceCount - a.sourceCount)
      let total = 0
      for (const clickable of entry.stacks) {
        const capacity = entry.headroom + emptySlots * entry.stackSize
        if (total + clickable.sourceCount > capacity) {
          this.debug(`deposit quota skip ${clickable.item.name} x${clickable.sourceCount}: merge=${entry.headroom} empty=${emptySlots} planned=${total}`)
          continue
        }
        total += clickable.sourceCount
        plan.push(clickable)
      }
      // 结算这个 key 真正占掉的并堆量与空格（留给下一个 key 用）
      const merged = Math.min(entry.headroom, total)
      const newSlots = Math.ceil((total - merged) / entry.stackSize)
      entry.headroom -= merged
      emptySlots -= newSlots
    }
    if (!plan.length) return { moved: 0, attempted: 0, deposited: [] }

    const confirmTimeoutMs = Math.max(
      Number(this.config.timing?.containerSettleMs || 0),
      Number(this.config.timing?.inventoryUpdateTimeoutMs || 2000),
      500
    )
    // 并发发完全部点击；单个点击失败/超时不阻塞其他格子（服务器吞包时
    // promise 挂起，用超时兜底，槽位未变空一律不记成功）
    const results = await Promise.all(plan.map(clickable =>
      Promise.race([
        this.bot.clickWindow(clickable.windowSlot, 0, 1).then(() => ({ status: 'ok', clickable })).catch(() => ({ status: 'rejected', clickable })),
        sleep(confirmTimeoutMs).then(() => ({ status: 'timeout', clickable }))
      ])
    ))
    // 三态分治：服务器明确拒绝的格子（桶满被拒等）物品原地不动，直接剔出
    // 等待名单——它们永远等不到"变空"，留着只会空转满整个 deadline（第一
    // 桶满后 9 格被拒曾白等 2 秒）。点击确认成功的等格子清空；超时未知的
    // （吞包，服务器可能处理了但回执丢了）保守保留等待，靠 deadline 兜底，
    // 最终统计一律按格子实况记账，不漏不多。
    const pending = new Set(results.filter(result => result.status !== 'rejected').map(result => result.clickable))
    const deadline = Date.now() + confirmTimeoutMs
    while (pending.size && Date.now() < deadline) {
      for (const clickable of [...pending]) {
        if (!container.slots?.[clickable.windowSlot]) pending.delete(clickable)
      }
      if (!pending.size) break
      await sleep(50)
    }
    let moved = 0
    const deposited = []
    for (const clickable of plan) {
      if (!container.slots?.[clickable.windowSlot]) {
        moved += clickable.sourceCount
        deposited.push({ ...this.catalog.fromPrismarineItem(clickable.item), amount: clickable.sourceCount })
      }
      else this.debug(`deposit batch slot ${clickable.item.name}@${clickable.windowSlot} unconfirmed, left in inventory`)
    }
    return { moved, attempted: plan.length, deposited }
  }

  async depositQuotaBatch (container, items, chestId, ownerFor) {
    // A later server update can undo an earlier predicted click pair in the
    // same batch. Charge the net gain in our leased slots, never the click sum.
    const own = this.warehouseState.barrelSlotLeases.get(chestId)?.get(this.leaseOwner)
    const contents = () => this.catalog.aggregatePrismarineItems(
      this.containerContentItems(container).filter(item => own?.has(item.slot)))
    const before = sumBy(contents(), item => item.itemKey)
    const selected = sumBy(this.catalog.aggregatePrismarineItems(items), item => item.itemKey)
    const { attempted } = await this.tryDepositPlannedInto(container, items, chestId, ownerFor)
    if (!attempted) return { attempted, moved: 0, deposited: [] }
    await sleep(this.config.timing.containerSettleMs)
    const click = this.withdrawWindowClicker('barrel_deposit', slot =>
      slot < container.inventoryStart && this.isSlotLeasedByOther(chestId, slot))
    if (click) await click.inspect(container, () => this.assertConnectionHealthy(), { stable: true })
    if (container.selectedItem) {
      // 服务端确认读到的光标残余：定落点存入的规划内 leftover 在放回源格
      // 失败（本地预测与服务器分歧）时会留在光标上。先把残余经确认点击寄回
      // 背包空格再复查；寄放失败或仍非空才按原样保留原单待复核，避免把可
      // 自愈的暂态卡成死单（断线恢复重放曾因此把恢复单挂在 deposit_storing）。
      const parked = await this.parkDepositCursorResidue(container, click)
      if (parked) {
        this.debug(`deposit quota cursor residue parked back to inventory: ${parked.name} x${parked.count}`)
        if (click) await click.inspect(container, () => this.assertConnectionHealthy(), { stable: true })
      }
    }
    if (container.selectedItem) throw new Error('存入后光标非空，保留原单待复核。')

    const deposited = []
    let moved = 0
    for (const item of contents()) {
      const amount = item.amount - (before.get(item.itemKey) || 0)
      if (amount <= 0) continue
      if (amount > (selected.get(item.itemKey) || 0)) throw new Error('木桶增量超过本批选中数量，保留原单待复核。')
      deposited.push({ ...item, amount })
      moved += amount
    }
    return { attempted, moved, deposited }
  }

  // 光标残余寄回背包：把服务端确认留在光标上的物品经确认点击放进一个空
  // 背包格（或同 key 未满堆）。寄放本身不碰桶格、不影响记账；确认失败返回
  // null 交回上层按"光标非空"硬失败处理。裸 clickWindow 的本地预测与服务器
  // 可能分歧（acceptClick 只在本地改写），必须走确认点击拿到服务器回执。
  async parkDepositCursorResidue (container, click) {
    const residue = container.selectedItem
    if (!residue) return null
    if (!click) return null
    try {
      const normalized = this.catalog.fromPrismarineItem(residue)
      const mergeSlot = this.windowMergeSlotForItem(container, normalized.itemKey, residue.count, residue)
      const destSlot = mergeSlot ?? this.firstEmptyWindowInventorySlot(container)
      if (destSlot === null) return null
      const before = container.slots.map(value => value || null)
      await click(container, destSlot, 0, 0, () => this.assertConnectionHealthy(), (slots, cursor) => {
        if (cursor) return false
        const beforeItem = before[destSlot]
        const afterItem = slots[destSlot]
        if (!afterItem) return false
        const beforeCount = beforeItem ? Number(beforeItem.count || 0) : 0
        const afterKey = this.catalog.fromPrismarineItem(afterItem).itemKey
        if (afterKey !== normalized.itemKey) return false
        const expectedCount = beforeCount + Number(residue.count || 0)
        if (Number(afterItem.count || 0) !== expectedCount) return false
        // 背包其余格与桶格一律不许动（除合并格自身的增量）。
        for (let index = 0; index < slots.length; index++) {
          if (index === destSlot) continue
          const keyBefore = before[index] ? this.catalog.fromPrismarineItem(before[index]).itemKey : null
          const keyAfter = slots[index] ? this.catalog.fromPrismarineItem(slots[index]).itemKey : null
          const countBefore = before[index] ? Number(before[index].count || 0) : 0
          const countAfter = slots[index] ? Number(slots[index].count || 0) : 0
          if (keyBefore !== keyAfter || countBefore !== countAfter) return false
        }
        return true
      })
      return container.selectedItem ? null : (container.slots?.[destSlot] || residue)
    } catch (error) {
      this.debug(`park cursor residue failed: ${error?.message || error}`)
      return null
    }
  }

  // 定落点存入（两次左键：拿起→放到指定格）。与 shift-click 的根本区别：
  // 落点由本 bot 指定，只落进自己预占的格子（depositWindowCandidates 登记
  // 的空格＋同 key 格），杜绝服务器自由选格时把物品放进"他 bot 任务正占着
  // 的空格"——那是对方的严格格，被塞东西会污染对方的整窗对账。串行执行
  // （光标只有一份）：每叠拿起→按规划逐格放下→等光标清空→源格清空才记账；
  // 规划放不完的叠本轮跳过留给下一桶；执行失败把光标放回源格，不丢物品。
  async tryDepositPlannedInto (container, items, chestId, ownerFor = null) {
    const own = this.warehouseState.barrelSlotLeases?.get(chestId)?.get(this.leaseOwner)
    const ownSlots = [...(own || new Set())]
      .filter(slot => Number.isInteger(slot) && slot >= 0 && slot < Number(container.inventoryStart))
      .sort((a, b) => a - b)
    if (!ownSlots.length) return { moved: 0, attempted: 0, deposited: [] }

    const stackSizeOf = raw => raw.stackSize || this.catalog.getStackSize(`minecraft:${raw.name}`)
    // 落点状态模型：部分堆格（同 key 可并）＋空格队列。新开的格回填 free，
    // 后续同 key 的叠能继续并（与服务器行为一致），所以容量按 key 合算。
    // 格子账下一格一主：预占到的同 key 格如果不是「这种物品这次的主人」的，不作为落点（不并别人的半堆）。
    const slotOwners = ownerFor && typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chestId) : null
    const slotFree = new Map()
    const empties = []
    for (const slot of ownSlots) {
      const slotItem = container.slots?.[slot]
      if (!slotItem) { empties.push(slot); continue }
      const key = this.catalog.fromPrismarineItem(slotItem).itemKey
      if (slotOwners && slotOwners.get(slot) !== String(ownerFor(key) || '')) continue
      const free = Math.max(0, stackSizeOf(slotItem) - Number(slotItem.count || 0))
      if (free > 0) slotFree.set(slot, { key, free, item: slotItem })
    }

    const entries = []
    for (const item of [...items].sort((a, b) => (b.count || 0) - (a.count || 0))) {
      const windowSlot = Number.isInteger(item.windowSlot)
        ? item.windowSlot
        : this.windowSlotFromBotInventorySlot(container, item.slot)
      if (!Number.isInteger(windowSlot)) continue
      const sourceWindowItem = container.slots?.[windowSlot] || null
      if (!sourceWindowItem) {
        this.debug(`deposit planned skip stale inventory slot ${item.name}@${item.slot}`)
        continue
      }
      const key = this.catalog.fromPrismarineItem(item).itemKey
      const sourceCount = Math.max(0, Number(sourceWindowItem.count || 0))
      if (!sourceCount) continue
      const stackSize = stackSizeOf(item)
      // 规划落点序列：先并自己同 key 且物理组件一致的部分堆（free 大的先），余下开自己的空格。
      // 含蜂蜂箱与空蜂箱/不同蜜蜂的蜂箱虽共用账本 itemKey，但服务端不可合并，必须跳过合并直接进空槽。
      const dests = []
      let left = sourceCount
      for (const [slot, info] of [...slotFree.entries()]
        .filter(([, info]) => info.key === key && info.free > 0 && this.canStackPhysicallyInWindow(info.item, sourceWindowItem))
        .sort((a, b) => b[1].free - a[1].free)) {
        if (left <= 0) break
        const take = Math.min(info.free, left)
        dests.push({ slot, take })
        info.free -= take
        left -= take
      }
      while (left > 0 && empties.length) {
        const slot = empties.shift()
        const take = Math.min(stackSize, left)
        dests.push({ slot, take })
        left -= take
        if (stackSize - take > 0) slotFree.set(slot, { key, free: stackSize - take, item: sourceWindowItem })
      }
      if (!dests.length) {
        this.debug(`deposit planned skip ${item.name} x${sourceCount}: no own-slot capacity`)
        continue
      }
      entries.push({ item, windowSlot, sourceCount, key, dests, leftover: left })
    }
    if (!entries.length) return { moved: 0, attempted: 0, deposited: [] }

    const cursorEmpty = async timeoutMs => {
      const deadline = Date.now() + Math.max(200, Number(timeoutMs))
      while (Date.now() < deadline) {
        if (!container.selectedItem) return true
        await sleep(25)
      }
      return !container.selectedItem
    }

    let moved = 0
    const deposited = []
    for (const entry of entries) {
      const beforeDestCounts = new Map()
      for (const dest of entry.dests) {
        const currentDest = container.slots?.[dest.slot]
        const destKey = currentDest ? this.catalog.fromPrismarineItem(currentDest).itemKey : null
        beforeDestCounts.set(dest.slot, destKey === entry.key ? Number(currentDest.count || 0) : 0)
      }
      const hasMergedDest = entry.dests.some(dest => (beforeDestCounts.get(dest.slot) || 0) > 0)
      let returnedToSource = false
      try {
        if (container.selectedItem) {
          // 上一叠异常残留的光标：先放回上一叠源格尝试清空（拿不起时这叠跳过）
          this.debug(`deposit planned nonempty cursor before ${entry.item.name}`)
          continue
        }
        await this.bot.clickWindow(entry.windowSlot, 0, 0)
        let picked = false
        for (let i = 0; i < 24 && !picked; i++) {
          picked = Boolean(container.selectedItem)
          if (!picked) await sleep(25)
        }
        if (!picked) continue
        // 串行放完全部规划落点（mode 0 点击由服务器按自身状态按包序结算，
        // 客户端预测滞后不影响正确性）。装满整叠时最后一下光标清空；部分
        // 落账的剩余（规划时的 leftover）预期也停在光标上。
        for (const dest of entry.dests) {
          await this.bot.clickWindow(dest.slot, 0, 0)
        }
        if (container.selectedItem) {
          // 部分落账的剩余或规划外失败：放回源格，物品留给下一桶
          returnedToSource = true
          await this.bot.clickWindow(entry.windowSlot, 0, 0)
          await cursorEmpty(800)
        }
        if (container.selectedItem) {
          this.debug(`deposit planned cursor stuck for ${entry.item.name}: no credit`)
          continue
        }
        // 等待落位确认：放回源格时需等源格回包恢复非空（防止 cursorEmpty 早于 set_slot
        // 导致 remaining 误读为 0）；向非空合并槽点击且存在真实连接时等待 settle 确认未被退回。
        if (returnedToSource) {
          const settleDeadline = Date.now() + Math.max(200, Number(this.config?.timing?.containerSettleMs ?? 250))
          while (Date.now() < settleDeadline && !container.slots?.[entry.windowSlot]) {
            await sleep(25)
          }
        } else if (hasMergedDest && this.bot?._client) {
          const settleMs = Math.max(0, Number(this.config?.timing?.containerSettleMs ?? 250))
          if (settleMs > 0) await sleep(settleMs)
        }
        // 双向核对：必须同时满足“源格实际减少”与“预占目标格同 key 数量实际增加”，
        // 杜绝因本地预测/回包时序差造成的假记账与死循环。
        const sourceSlotItem = container.slots?.[entry.windowSlot]
        const remaining = sourceSlotItem && this.catalog.fromPrismarineItem(sourceSlotItem).itemKey === entry.key
          ? Number(sourceSlotItem.count || 0)
          : (sourceSlotItem ? entry.sourceCount : 0)
        const sourceDecrease = Math.max(0, entry.sourceCount - remaining)
        let destIncrease = 0
        for (const dest of entry.dests) {
          const currentDest = container.slots?.[dest.slot]
          if (!currentDest) continue
          if (this.catalog.fromPrismarineItem(currentDest).itemKey !== entry.key) continue
          const before = beforeDestCounts.get(dest.slot) || 0
          destIncrease += Math.max(0, Number(currentDest.count || 0) - before)
        }
        const movedCount = Math.min(sourceDecrease, destIncrease)
        if (movedCount > 0) {
          moved += movedCount
          deposited.push({ ...this.catalog.fromPrismarineItem(entry.item), amount: movedCount })
          if (remaining > 0) this.debug(`deposit planned partial ${entry.item.name}: placed ${movedCount}, back ${remaining}`)
        } else {
          this.debug(`deposit planned zero for ${entry.item.name}@${entry.windowSlot}`)
        }
      } catch (error) {
        this.debug(`deposit planned ${entry.item.name} failed: ${error?.message || error}`)
        try {
          if (container.selectedItem) {
            await this.bot.clickWindow(entry.windowSlot, 0, 0)
            await cursorEmpty(800)
          }
        } catch { /* 光标救援失败：物品仍在光标，关窗时由服务器放回背包 */ }
      }
    }
    return { moved, attempted: entries.length, deposited }
  }

  inventoryCountByItemKey (itemKey) {
    let total = 0
    for (const item of this.bot.inventory.items()) {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey === itemKey) total += item.count
    }
    return total
  }

  containerFreeSpaceFor (container, itemKey, inventoryItem) {
    const stackSize = inventoryItem.stackSize || this.catalog.getStackSize(`minecraft:${inventoryItem.name}`)
    let free = 0

    for (let slot = 0; slot < this.expectedContainerSlots(); slot++) {
      const item = container.slots[slot]
      if (!item) {
        free += stackSize
        continue
      }
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey === itemKey && this.canStackPhysicallyInWindow(item, inventoryItem)) {
        free += Math.max(0, (item.stackSize || stackSize) - item.count)
      }
    }

    return free
  }

  windowSlotFromBotInventorySlot (window, botInventorySlot) {
    if (!Number.isInteger(botInventorySlot)) return null
    const offset = window.inventoryStart - this.bot.inventory.inventoryStart
    const slot = botInventorySlot + offset
    if (slot < window.inventoryStart || slot >= window.inventoryEnd) return null
    return slot
  }

  firstEmptyWindowInventorySlot (window) {
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
      if (!window.slots[slot]) return slot
    }
    return null
  }

  // 窗口背包区里同类型的未满堆：找能整份收下 amount 个的堆（余量最大者优先）。
  // 左键把光标上的同类型物品点上去、右键逐个放上去，服务器都按合并处理。
  windowMergeSlotForItem (window, itemKey, amount, sourceItem = null) {
    if (!Number.isFinite(amount) || amount <= 0) return null
    let bestSlot = null
    let bestFree = 0
    for (let slot = window.inventoryStart; slot < window.inventoryEnd; slot++) {
      const item = window.slots[slot]
      if (!item) continue
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey !== itemKey) continue
      if (sourceItem && !this.canStackPhysicallyInWindow(item, sourceItem)) continue
      const stackSize = item.stackSize || this.catalog.getStackSize(`minecraft:${item.name}`)
      const free = Math.max(0, stackSize - Number(item.count || 0))
      if (free >= amount && free > bestFree) {
        bestSlot = slot
        bestFree = free
      }
    }
    return bestSlot
  }

  // 取物落点：优先并入背包里同类型未满堆，并不下整份再占空格。
  // 桶里的库存常是 39/38/29 这种碎片堆，不并堆的话每取一个碎片就多占一格，
  // 实际占格会远超分批预算的 ceil(数量/堆叠上限)，把背包提前撑满。
  withdrawDestinationSlot (window, sourceItem, amount) {
    const normalized = this.catalog.fromPrismarineItem(sourceItem)
    const mergeSlot = this.windowMergeSlotForItem(window, normalized.itemKey, amount, sourceItem)
    if (mergeSlot !== null) return mergeSlot
    return this.firstEmptyWindowInventorySlot(window)
  }

  emptyInventorySlotCount () {
    const slots = this.bot.inventory?.slots
    if (!Array.isArray(slots)) return 0
    let count = 0
    for (let slot = 9; slot < 45; slot++) {
      if (!slots[slot]) count++
    }
    return count
  }

  // 背包对某物品的剩余可收容量：空格 × 堆叠上限 + 同类型未满堆余量。
  // 取物并堆后这就是"还能再取多少个"的真实上限。无法观测背包槽位（测试桩等）
  // 时返回 Infinity，调用方按"还有容量"处理。
  inventoryFreeCapacityForItem (itemKey) {
    const slots = this.bot.inventory?.slots
    if (!Array.isArray(slots)) return Number.POSITIVE_INFINITY
    const itemId = String(itemKey || '').split('|')[0]
    const stackSize = Math.max(1, Number(this.catalog.getStackSize(itemId) || 64))
    let free = this.emptyInventorySlotCount() * stackSize
    for (const item of this.bot.inventory.items()) {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey !== itemKey) continue
      const size = Number(item.stackSize) > 0 ? Number(item.stackSize) : stackSize
      free += Math.max(0, size - Number(item.count || 0))
    }
    return free
  }

  // 取货 sweep 不再持全局仓库锁：改用桶级租约（与存货并行模式一致），
  // 任一 bot 的取货/合成取料不再阻塞其他 bot 的仓库操作。安全性：
  // 账本写入是 better-sqlite3 同步事务，天然原子；两 bot 并发扫同一桶时
  // 后到者等租约，等不到就按“该桶实际没有货”计缺失——物理点击拿不走不存在的物品。
  async withdrawAllocations (allocations, options = {}) {
    return this.withdrawAllocationsLocked(allocations, options)
  }

  // 取货入口（散装 + 盒装）。格子账下：
  //  - 散装只从「这位主人自己的格子」拿；账上有无着账的部分可以动 momo 的格子（momo 替仓库还账）。
  //  - 多种物品按「少开桶 + 走得近」排路线：一个桶只开一次，开的时候把这个桶里能拿的都拿走。
  // 账本不用这里改：东西取出后刷新桶记录，格子账自动跟着实物走（见 db.replaceChestSlots）。
  async withdrawAllocationsLocked (allocations, options = {}) {
    await this.ensureWithdrawPlayerMenuFresh()
    await this.reconcilePendingSlotLedger()
    if (options.craftBatch) return this.withdrawCraftBatchAllocationsLocked(allocations, options)
    let packingSources = null
    if (Object.hasOwn(options, 'packingSourceChestIds')) {
      const ids = options.packingSourceChestIds
      const registered = new Set(this.db.listChests().map(chest => chest.chestId))
      if (!options.requireServerEvidence || !Array.isArray(ids) || !ids.length ||
        new Set(ids).size !== ids.length || ids.some(id => typeof id !== 'string' || !registered.has(id))) {
        throw new Error('Invalid packing source whitelist; registered IDs and strict server evidence required')
      }
      packingSources = new Set(ids)
    }

    // 每条取货分配的进度
    for (const allocation of allocations || []) {
      if (typeof this.db.listSlotOwners === 'function' && !allocation.ownerUuid) throw new Error('取货缺少物品主人，已停止，未取出任何物品。')
    }
    const withdrawn = []
    const missing = []
    const unlocated = []
    let searchedUnlocatedBarrels = 0
    const jobs = []
    for (const allocation of allocations || []) {
      const remaining = Number(allocation.amount) || 0
      if (remaining <= 0) continue
      const itemInfo = this.db.getItemByKey(allocation.itemKey) || null
      if (!itemInfo) {
        this.trace('plan', 'allocate_item_unknown', {
          item: allocation.displayName || allocation.itemKey,
          key: allocation.itemKey,
          keyTail: shortKey(allocation.itemKey),
          need: remaining,
          decision: '账本里找不到该物品档案，直接计入缺失'
        })
        missing.push({ ...allocation })
        continue
      }
      if (allocation.withdrawMode === 'shulker_extract' && options.requireServerEvidence) {
        throw new Error('合成取料只支持已登记的散装库存。')
      }
      jobs.push({ allocation, itemInfo, remaining, inventoryFull: false, hops: 0, exhausted: false, claimAmount: 0 })
    }
    const loose = jobs.filter(job => job.allocation.withdrawMode !== 'shulker_extract')
    const boxes = jobs.filter(job => job.allocation.withdrawMode === 'shulker_extract')
    for (const job of loose) {
      const groups = this.groupSlotsForWithdrawal(this.allocationSourceSlots(job.allocation,
        this.db.listSlotsForItemKey(job.allocation.itemKey, job.allocation.ownerUuid)))
      this.trace('plan', 'allocate_start', {
        item: job.itemInfo.displayName || job.allocation.itemKey,
        key: job.allocation.itemKey,
        keyTail: shortKey(job.allocation.itemKey),
        need: job.remaining,
        ownerUuid: job.allocation.ownerUuid || '',
        barrelPlan: groups.map(group => ({
          chest: group.chestId,
          recorded: group.recordedAmount,
          slots: group.slots.map(row => row.slot)
        })),
        decision: groups.length
          ? `要取 ${job.remaining} 个，分布在 ${groups.length} 个木桶；按「少开桶 + 走得近」排路线，一个桶只开一次、同桶物品顺手一起拿`
          : '账本有库存但没有任何木桶位置记录'
      })
    }

    // 固定货源来自同一次联合规划；每步用当前位置重新确认开桶落脚点。
    const distanceTo = candidate => {
      const approach = this.resolveContainerApproach(candidate, { fromPosition: this.bot?.entity?.position || this.homePosition })
      return approach?.status === 'ready' ? approach.distance : Infinity
    }
    const visited = new Set()
    const replacementSources = []
    let checkedReplacements = false
    const maxMissingBarrels = Math.max(1, Number(this.config.timing?.withdrawMaxMissingBarrels ?? 5))
    while (true) {
      if (this.emptyInventorySlotCount() === 0) {
        for (const job of loose) {
          if (job.remaining > 0 && !job.inventoryFull && this.inventoryFreeCapacityForItem(job.allocation.itemKey) <= 0) job.inventoryFull = true
        }
      }
      const active = loose.filter(job => job.remaining > 0 && !job.inventoryFull && !job.exhausted)
      const route = this.planWithdrawRoute(active, { packingSources, visited })
      const stop = route[0] || null
      if (stop) stop.approach = this.resolveContainerApproach(stop, { fromPosition: this.bot?.entity?.position || this.homePosition })
      let box = null
      for (const job of boxes) {
        if (job.remaining <= 0 || job.done) continue
        const rows = this.allocationSourceSlots(job.allocation,
          this.db.listSlotsForItemKey(job.allocation.sourceShulkerItemKey, job.allocation.ownerUuid))
        const [source] = this.orderChestGroupsForWithdrawal(this.groupSlotsForWithdrawal(rows), job.allocation.sourceBoxCount)
        const distance = source?.approach?.status === 'ready' ? source.approach.distance : Infinity
        const routeIndex = Number(this.allocationSource(job.allocation, source?.chestId)?.routeIndex)
        const rank = Number.isInteger(routeIndex) ? routeIndex : Infinity
        if (!box || rank < box.rank || (rank === box.rank && distance < box.distance)) box = { job, source, distance, rank }
      }
      if (!stop && !box) {
        if (checkedReplacements || !options.canReplaceWithdrawSources?.()) break
        checkedReplacements = true
        replacementSources.push(...this.reserveReplacementWithdrawSources(loose, visited))
        if (!replacementSources.length) break
        continue
      }
      const looseRank = stop ? Math.min(...[...stop.serves.keys()].map(job => {
        const rank = Number(this.allocationSource(job.allocation, stop.chestId)?.routeIndex)
        return Number.isInteger(rank) ? rank : Infinity
      })) : Infinity
      const takeBox = box && (!stop || box.rank < looseRank || (box.rank === looseRank && box.distance <= distanceTo(stop)))
      if (takeBox) {
        box.job.done = true
        let result
        try {
          result = await this.withdrawFromShulkerBoxes(box.job.allocation, {
            lease: true, firstSource: box.source, multiItemWithdraw: options.multiItemWithdraw === true
          })
        } catch (error) {
          // Only loose items can have moved before the first and only box.
          if (error.code === 'SHULKER_OPEN_UNCONFIRMED' && boxes.length === 1 &&
              Number(box.job.allocation.sourceBoxCount) === 1 && !replacementSources.length) {
            error.pickedBeforeBox = this.mergeItems(withdrawn)
          }
          throw error
        }
        withdrawn.push(...result.withdrawn)
        missing.push(...result.missing)
        continue
      }
      let result
      try {
        result = await this.withdrawFromOneBarrel(stop, options)
      } catch (error) {
        if (error.code === 'ITEM_IDENTITY_UPDATED') error.identityTransferStarted = withdrawn.length > 0
        throw error
      }
      visited.add(stop.chestId)
      withdrawn.push(...result.withdrawn)
      for (const [job] of stop.serves) {
        if (job.hops < maxMissingBarrels || job.remaining <= 0 || job.exhausted) continue
        job.exhausted = true
        this.trace('decision', 'barrel_hops_exhausted', {
          item: job.itemInfo.displayName || job.allocation.itemKey,
          hops: job.hops,
          max: maxMissingBarrels,
          remaining: job.remaining,
          decision: `连续 ${job.hops} 个木桶实物少于账本，停止换桶，剩余 ${job.remaining} 计入缺失`
        })
      }
    }

    searchedUnlocatedBarrels = await this.reportLooseShortages(loose, options, { withdrawn, missing, unlocated })

    return {
      withdrawn: this.mergeItems(withdrawn),
      missing: this.mergeItems(missing),
      unlocated: this.mergeItems(unlocated),
      ...(replacementSources.length ? { replacementSources } : {}),
      searchedUnlocatedBarrels
    }
  }

  reserveReplacementWithdrawSources (jobs, visited) {
    const reservations = this.withdrawSourceReservations
    if (!reservations) return []
    const replacements = []
    const origin = this.bot?.entity?.position || this.homePosition
    for (const job of jobs) {
      if (!job.confirmedSourceShortfall || job.remaining <= 0 || job.inventoryFull) continue
      const { itemKey, ownerUuid } = job.allocation
      const rows = reservations.unclaimedRows(this.db.listSlotsForItemKey(itemKey, ownerUuid))
        .filter(row => !visited.has(row.chestId) && !this.isSlotLeasedByOther(row.chestId, row.slot))
      if (!rows.length) continue
      const groups = this.orderChestGroupsForWithdrawal(this.groupSlotsForWithdrawal(rows), job.remaining, origin)
      const sources = []
      let remaining = job.remaining
      for (const group of groups) {
        if (remaining <= 0) break
        if (group.approach?.status !== 'ready') continue
        const slots = []
        for (const row of group.slots) {
          const count = Math.min(Number(row.amount), remaining)
          if (count <= 0) break
          slots.push({ slot: row.slot, count })
          remaining -= count
        }
        if (slots.length) sources.push({ chestId: group.chestId, approach: group.approach, slots, routeIndex: sources.length })
      }
      if (!sources.length) continue
      job.allocation = { ...job.allocation, sourcePlan: { sources } }
      reservations.reserve(this.leaseOwner, [job.allocation])
      replacements.push(job.allocation)
      job.hops = 0
      job.exhausted = false
      this.trace('plan', 'withdraw_replacement_sources', { requested: job.remaining, reserved: job.remaining - remaining })
    }
    return replacements
  }

  createContainerGeometryCache () {
    return containerApproach.createGeometryCache(this)
  }

  containerRawDistance (chest, origin) {
    if (!origin || !chest) return Infinity
    const ox = Number(origin.x), oy = Number(origin.y), oz = Number(origin.z)
    const cx = Number(chest.x), cy = Number(chest.y), cz = Number(chest.z)
    if (!Number.isFinite(ox) || !Number.isFinite(oy) || !Number.isFinite(oz) ||
        !Number.isFinite(cx) || !Number.isFinite(cy) || !Number.isFinite(cz)) {
      return Infinity
    }
    return Math.hypot((cx + 0.5) - ox, (cy + 0.5) - oy, (cz + 0.5) - oz)
  }

  containerApproachReachMargin () {
    const rawReach = Number(this.bot?.entity?.attributes?.['minecraft:block_interaction_range']?.value)
    const reach = Number.isFinite(rawReach) && rawReach > 0 ? rawReach : 4.5
    return Math.max(8.5, reach + 4)
  }

  // 先按到 origin 的几何距离从近到远预排，再逐个校验真实可站位点；
  // 一旦后续桶即使按最大交互半径扣减也不可能比已集齐的候选更近，立即剪枝，
  // 避免在数千个桶里按 chestId 字典序耗尽共享预算而把近处桶误判为 Infinity。
  selectNearestChestsByApproach (chests, origin, resolve, options = {}) {
    const list = Array.isArray(chests) ? chests : []
    if (!list.length) return []
    const limit = Math.max(1, Number(options.limit) || 1)
    const compareId = (a, b) => String(a?.chestId || '').localeCompare(String(b?.chestId || ''))
    const compareTie = typeof options.compareTie === 'function' ? options.compareTie : compareId
    const margin = this.containerApproachReachMargin()
    const ordered = list
      .map(chest => ({ chest, rawDistance: this.containerRawDistance(chest, origin) }))
      .sort((a, b) => (a.rawDistance - b.rawDistance) || compareTie(a.chest, b.chest) || compareId(a.chest, b.chest))

    const minEvaluations = Math.min(ordered.length, Math.max(limit, 16))
    const ready = []
    const fallbacks = []
    const compareReady = (a, b) => (a.approach.distance - b.approach.distance) ||
      compareTie(a, b) || compareId(a, b)
    let evaluated = 0
    for (const entry of ordered) {
      if (evaluated >= minEvaluations && ready.length >= limit && Number.isFinite(entry.rawDistance)) {
        const cutoff = ready[limit - 1].approach.distance
        if (entry.rawDistance - margin > cutoff) break
      }
      evaluated++
      const chest = entry.chest
      chest.approach ||= resolve(chest, { fromPosition: origin })
      if (chest.approach?.status === 'ready' && Number.isFinite(chest.approach.distance)) {
        ready.push(chest)
        ready.sort(compareReady)
        if (ready.length > limit) ready.length = limit
      } else if (ready.length < limit) {
        fallbacks.push(chest)
      }
    }
    if (ready.length >= limit) return ready
    fallbacks.sort((a, b) => compareTie(a, b) || compareId(a, b))
    return [...ready, ...fallbacks.slice(0, limit - ready.length)]
  }

  containerRouteResolver (options = {}) {
    const budget = options && Object.prototype.hasOwnProperty.call(options, 'budget')
      ? options.budget
      : (options && Object.prototype.hasOwnProperty.call(options, 'remaining') ? options : { remaining: 20000 })
    const trace = options?.trace === true
    const cache = new Map()
    const geometryCache = this.createContainerGeometryCache()
    return (chest, { fromPosition } = {}) => {
      const key = `${chest.chestId || `${chest.x},${chest.y},${chest.z}`}|${fromPosition?.x},${fromPosition?.y},${fromPosition?.z}`
      if (!cache.has(key)) cache.set(key, this.resolveContainerApproach(chest, { fromPosition, budget, geometryCache, trace }))
      return cache.get(key)
    }
  }

  allocationSourceSlots (allocation, rows) {
    const sources = allocation.sourcePlan?.sources
    if (!Array.isArray(sources)) return this.withdrawSourceReservations?.unclaimedRows(rows, { wholeSlot: true }) || rows
    const allowed = new Map(sources.map(source => [source.chestId, new Map((source.slots || []).map(row => [Number(row.slot), Number(row.count)]))]))
    return rows.flatMap(row => {
      const count = allowed.get(row.chestId)?.get(Number(row.slot))
      return count > 0 ? [{ ...row, amount: Math.min(Number(row.amount), count) }] : []
    })
  }

  hasForeignWithdrawSourceReservation (chestId, slot) {
    return (this.withdrawSourceReservations?.reservedByOther(chestId, slot, this.leaseOwner) || 0) > 0
  }

  allocationSource (allocation, chestId) {
    return allocation.sourcePlan?.sources?.find(source => source.chestId === chestId) || null
  }

  // 散装取货按当前位置重排：小规模组合先少开桶，再比较开桶落脚点之间的距离。
  // 每条分配只动主人自己的格子；无着账部分可动 momo 的同物品格子。
  planWithdrawRoute (jobs, { packingSources = null, visited = new Set() } = {}) {
    const position = this.bot?.entity?.position || this.homePosition || null
    const momo = this.db.momoOwner
    const candidates = new Map()
    for (const job of jobs || []) {
      const allocation = job.allocation
      const key = allocation.itemKey
      const ownerUuid = String(allocation.ownerUuid || '')
      const inScope = row => Number.isInteger(row.slot) && Number(row.amount) > 0 &&
        (!packingSources || packingSources.has(row.chestId))
      const own = this.allocationSourceSlots(allocation, this.db.listSlotsForItemKey(key, ownerUuid)).filter(inScope)
      const ownAmount = own.reduce((sum, row) => sum + Number(row.amount), 0)
      job.claimAmount = !allocation.sourcePlan && ownerUuid && typeof this.db.getUnlocatedAmount === 'function'
        ? Math.min(this.db.getUnlocatedAmount(ownerUuid, key), Math.max(0, job.remaining - ownAmount))
        : 0
      job.noRecord = own.length === 0
      const sources = own.map(row => ({ row, claim: false }))
      if (job.claimAmount > 0) {
        const rows = this.allocationSourceSlots(allocation, this.db.listSlotsForItemKey(key, momo))
        sources.push(...rows.filter(inScope).map(row => ({ row, claim: true })))
      }
      for (const { row, claim } of sources) {
        let candidate = candidates.get(row.chestId)
        if (!candidate) {
          candidate = { chestId: row.chestId, x: row.x, y: row.y, z: row.z, blockName: row.blockName, serves: new Map() }
          candidates.set(row.chestId, candidate)
        }
        const serve = candidate.serves.get(job) || { own: 0, claim: 0 }
        serve[claim ? 'claim' : 'own'] += Number(row.amount)
        candidate.serves.set(job, serve)
      }
    }
    const list = [...candidates.values()].filter(candidate => !visited.has(candidate.chestId))
    for (const candidate of list) {
      let cover = 0
      let kinds = 0
      let finished = 0
      for (const [job, serve] of candidate.serves) {
        const got = Math.min(job.remaining, serve.own + Math.min(serve.claim, job.claimAmount))
        cover += got
        if (got > 0) kinds++
        if (got >= job.remaining) finished++
      }
      candidate.cover = cover
      candidate.kinds = kinds
      candidate.finished = finished
    }
    list.sort((a, b) =>
      b.finished - a.finished || b.kinds - a.kinds || b.cover - a.cover || a.chestId.localeCompare(b.chestId))
    const route = orderWithdrawCandidates(list, position, { resolveApproach: this.containerRouteResolver() })
    const rank = candidate => Math.min(...[...candidate.serves.keys()].map(job => {
      const value = Number(this.allocationSource(job.allocation, candidate.chestId)?.routeIndex)
      return Number.isInteger(value) ? value : Infinity
    }))
    if (jobs.some(job => job.allocation.sourcePlan)) route.sort((a, b) => rank(a) - rank(b))
    return route
  }

  // 开一个桶，把这次路线里「这个桶能满足的取货分配」都拿走（多种物品顺手一起拿，桶只开一次）。
  // 每条分配只动它主人自己的格子（无着账部分可动 momo 的格子）。取完刷新桶记录，格子账自动跟着实物走。
  async withdrawFromOneBarrel (stop, options = {}) {
    const withdrawn = []
    let movedTotal = 0
    const jobs = [...stop.serves.entries()]
      .filter(([job]) => job.itemInfo && job.remaining > 0 && !job.inventoryFull)
      .map(([job, serve]) => ({ job, serve }))
    if (!jobs.length) return { withdrawn, moved: 0 }
    const chest = { chestId: stop.chestId, x: stop.x, y: stop.y, z: stop.z, blockName: stop.blockName, approach: stop.approach }
    const takeKeys = [...new Set(jobs.map(({ job }) => job.allocation.itemKey))]
    const maxReadAttempts = Math.max(1, Number(this.config.timing?.barrelEmptyRereadAttempts ?? 3))
    const momo = this.db.momoOwner
    const takeContext = { cause: options.requireServerEvidence ? 'packing' : 'withdraw', takeKeys, claims: [] }
    let container = null
    let transferAttempted = false
    let leaveWindowForRecovery = false
    this.trace('locate', 'barrel_locate', {
      chest: this.describeChest(chest),
      chestId: chest.chestId,
      items: jobs.map(({ job, serve }) => ({
        item: job.itemInfo.displayName || job.allocation.itemKey,
        recorded: serve.own + serve.claim,
        need: job.remaining
      })),
      need: jobs.reduce((sum, { job }) => sum + job.remaining, 0),
      decision: `定位到木桶 ${this.describeChest(chest)}，这次一并取 ${jobs.length} 种物品，走去打开`
    })
    // 这次可拿的格子：窗口里装着目标物品、且是这位主人的；claimOnly 时只挑 momo 的格子
    //（这位主人账上有无着账时，momo 替仓库还账，可以动 momo 的同物品格子，最多动用无着账的数量）。
    let leasedTargets
    const allowedSlotsFor = (job, claimOnly = false) => {
      const allowed = new Set()
      const key = job.allocation.itemKey
      const ownerUuid = String(job.allocation.ownerUuid || '')
      const slotOwners = typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chest.chestId) : null
      for (let slot = 0; slot < (container.inventoryStart ?? this.expectedContainerSlots()); slot++) {
        if (leasedTargets && !leasedTargets.has(slot)) continue
        const item = container.slots[slot]
        if (!item || this.catalog.fromPrismarineItem(item).itemKey !== key) continue
        const owner = slotOwners ? slotOwners.get(slot) : undefined
        const pinned = this.allocationSource(job.allocation, chest.chestId)
        if (!pinned && this.hasForeignWithdrawSourceReservation(chest.chestId, slot)) continue
        if (pinned && !(pinned.slots || []).some(row => Number(row.slot) === slot && Number(row.count) > 0)) continue
        const own = !slotOwners || !ownerUuid || owner === ownerUuid
        const claim = job.claimAmount > 0 && owner === momo
        if (claimOnly ? claim : own) allowed.add(slot)
      }
      return allowed
    }
    const countAllowed = allowed => [...allowed].reduce((sum, slot) => sum + Number(container.slots[slot]?.count || 0), 0)
    const totalInChest = () => this.containerContentItems(container).reduce((sum, item) => sum + Number(item.count || 0), 0)

    // 开桶前等他 bot 的整桶独占租约放租；散装取货只对目标格子登记任务占用，多只 bot 可在同一桶并行取不同物品。
    await this.waitBarrelLeaseRelease(chest.chestId)
    try {
      if (options.requireServerEvidence) {
        let snapshot
        try {
          snapshot = await openServerContainer(this, chest, this.catalog, this.bot)
        } catch (error) {
          error.uncertainTransfer = true
          throw error
        }
        container = snapshot.container
        const recorded = this.db.listChestSlots(chest.chestId).filter(row => Number.isInteger(row.slot))
          .map(row => ({ slot: row.slot, itemKey: row.itemKey, amount: Number(row.amount) }))
        const localChest = this.containerContentItems(container).map(item => ({
          ...this.catalog.fromPrismarineItem(item), slot: item.slot, amount: item.count
        }))
        const windowPlayer = this.catalog.aggregatePrismarineItems(container.items())
        // 三方比对时本 bot 还没登记自己的任务占用，放行集合就是全部他 bot 占用的格子。
        const ignoreSlots = new Set()
        for (let slot = 0; slot < (container.inventoryStart ?? this.expectedContainerSlots()); slot++) {
          if (this.isSlotLeasedByOther(chest.chestId, slot)) ignoreSlots.add(slot)
        }
        if (!this.sameCraftChestSlots(snapshot.chestSlots, recorded, ignoreSlots) || !this.sameCraftChestSlots(snapshot.chestSlots, localChest, ignoreSlots) ||
          !this.sameCraftItems(snapshot.playerItems, windowPlayer) || !this.sameCraftItems(snapshot.playerItems, this.catalog.aggregatePrismarineItems(this.bot.inventory.items())) ||
          container.selectedItem || this.bot.currentWindow !== container) {
          this.closeContainerQuietly(container)
          const error = new Error('合成取料开箱时服务端实物与背包记录不一致，等待人工核对。')
          error.uncertainTransfer = true
          throw error
        }
      } else container = await this.openContainerAt(chest)

      // 木桶整个读出来一个物品都没有，多半是服务器卡顿返回了空窗口：关窗重开重读确认；
      // 重读仍为空就保留原记录并跳过该木桶，与真实缺货区分开。
      let trustedRead = false
      for (let readAttempt = 1; readAttempt <= maxReadAttempts; readAttempt++) {
        if (totalInChest() > 0) {
          trustedRead = true
          break
        }
        this.trace('open', 'barrel_read_empty_retry', {
          chest: this.describeChest(chest),
          attempt: readAttempt,
          max: maxReadAttempts,
          contents: this.snapshotContainerContents(container),
          decision: `第 ${readAttempt} 次读到的木桶是空的，疑似服务器卡顿，关窗重开确认`
        })
        if (readAttempt === maxReadAttempts) break
        this.closeContainerQuietly(container)
        await sleep(Math.max(0, Number(this.config.timing.containerSettleMs ?? 250)))
        container = await this.openContainerAt(chest)
      }
      if (!trustedRead) {
        console.warn(`[withdraw] ${this.describeChest(chest)} 连续 ${maxReadAttempts} 次读到空木桶，疑似服务器卡顿；跳过该木桶并保留原记录`)
        this.trace('decision', 'barrel_read_empty_skip', {
          chest: this.describeChest(chest),
          attempts: maxReadAttempts,
          decision: '连续多次读到空桶，按服务器卡顿处理：保留原记录，跳过该木桶'
        })
        for (const { job } of jobs) job.hops++
        return { withdrawn, moved: 0 }
      }

      // 正常开桶先校正实物，再搬运；旧记录里本来就少的部分不能被本次取货掩盖。
      const observed = this.refreshChestSnapshot(chest, container, { cause: 'withdraw_observe' })
      const keyUpdates = (observed?.reidentified || []).filter(change => jobs.some(({ job }) => {
        const allocation = job.allocation
        if (allocation.ownerUuid !== change.ownerUuid || allocation.itemKey !== change.oldItemKey) return false
        return !allocation.sourcePlan || this.allocationSource(allocation, chest.chestId)?.slots?.some(row => Number(row.slot) === change.slot)
      }))
      if (keyUpdates.length) {
        const error = new Error('物品在原格更新了指纹，归属和数量已保留；本次旧货源计划停止，请重新规划取货。')
        error.code = 'ITEM_IDENTITY_UPDATED'
        error.keyUpdates = keyUpdates
        throw error
      }
      // 任务占用：收集窗口里各条分配可能拿的格子，等他 bot 的占用解除后登记给本 bot。
      {
        const collectTargetSlots = () => {
          const slots = new Set()
          for (const { job } of jobs) {
            for (const slot of [...allowedSlotsFor(job), ...allowedSlotsFor(job, true)]) slots.add(slot)
          }
          return [...slots].sort((a, b) => a - b)
        }
        const slotsLeaseWaitStart = Date.now()
        let slotsToLease = collectTargetSlots()
        if (await this.waitBarrelSlotsFree(chest.chestId, slotsToLease)) {
          this.closeContainerQuietly(container)
          await sleep(Math.max(0, Number(this.config.timing.containerSettleMs ?? 250)))
          container = await this.openContainerAt(chest)
          if (totalInChest() === 0) {
            for (const { job } of jobs) job.hops++
            this.trace('decision', 'barrel_slots_lease_reread_empty', {
              chest: this.describeChest(chest),
              waitMs: Date.now() - slotsLeaseWaitStart,
              decision: '等租重开后仍读到空桶，按服务器卡顿处理：保留原记录，跳过该木桶'
            })
            return { withdrawn, moved: 0 }
          }
          slotsToLease = collectTargetSlots()
          await this.waitBarrelSlotsFree(chest.chestId, slotsToLease)
        }
        leasedTargets = new Set(slotsToLease)
        if (slotsToLease.length) {
          this.leaseBarrelSlots(chest.chestId, slotsToLease)
          this.trace('take', 'barrel_slots_leased', {
            chest: this.describeChest(chest),
            slots: slotsToLease,
            waitMs: Date.now() - slotsLeaseWaitStart,
            decision: `任务占用已登记：目标物品槽位 [${slotsToLease.join(', ')}]，等待他 bot 解除耗时 ${Date.now() - slotsLeaseWaitStart}ms`
          })
        }
      }

      // 逐条分配拿：这个桶里能满足的物品一次拿完
      for (const { job, serve } of jobs) {
        const allocation = job.allocation
        const itemInfo = job.itemInfo
        const key = allocation.itemKey
        if (job.remaining <= 0) continue
        // 背包对该物品装不下时（空格与同类型半堆余量都为 0），剩余数量按"背包已满"计入缺失——不修账。
        if (this.inventoryFreeCapacityForItem(key) <= 0) {
          job.inventoryFull = true
          this.debug(`withdraw ${itemInfo.displayName || key} 背包已满（无空格且无可并半堆），停止取该物品 remaining=${job.remaining}`)
          this.trace('decision', 'withdraw_inventory_full', {
            item: itemInfo.displayName || key,
            keyTail: shortKey(key),
            remaining: job.remaining,
            decision: `背包已满且无同类型可并堆位，停止取该物品，剩余 ${job.remaining} 个按背包已满计入缺失`
          })
          continue
        }
        const ownAllowed = allowedSlotsFor(job)
        const claimAllowed = allowedSlotsFor(job, true)
        const pinned = this.allocationSource(allocation, chest.chestId)
        const slotLimits = pinned ? new Map((pinned.slots || []).map(row => [Number(row.slot), Number(row.count)])) : null
        const ownAvailable = [...ownAllowed].reduce((sum, slot) => sum + Math.min(Number(container.slots[slot]?.count || 0), slotLimits?.get(slot) ?? Infinity), 0)
        const available = ownAvailable + Math.min(countAllowed(claimAllowed), job.claimAmount)
        const recorded = serve.own + Math.min(serve.claim, job.claimAmount)
        if (pinned && available < recorded && !options.requireServerEvidence) job.confirmedSourceShortfall = true
        const toTake = Math.min(job.remaining, available)
        if (options.requireServerEvidence && available !== recorded) {
          const error = new Error('合成取料时箱子实物与记录不一致，等待人工核对。')
          error.uncertainTransfer = true
          throw error
        }
        this.trace('open', 'barrel_open', {
          chest: this.describeChest(chest),
          recorded,
          actual: available,
          contents: this.activeTrace ? this.snapshotContainerContents(container) : undefined,
          need: job.remaining,
          toTake,
          decision: `打开木桶：${itemInfo.displayName || key} 实际可取 ${available} 个（账本 ${recorded} 个），本次计划取 ${toTake}`
        })
        if (toTake <= 0) continue
        transferAttempted = true
        // 确认点击放行他 bot 任务占用内的容器格：背包区格子永远严格比对。
        const takeOptions = allowed => ({
          ...options,
          confirmServerClicks: true,
          allowedSlots: allowed,
          slotLimits,
          foreignSlotCheck: slotIndex =>
            slotIndex < (container.inventoryStart ?? 27) && this.isSlotLeasedByOther(chest.chestId, slotIndex)
        })
        // 先拿这位主人自己格子里的；不够且它账上有无着账时，差额从 momo 的格子里拿（最多动用无着账的数量）。
        let moved = 0
        let fromClaim = 0
        let ownConfirmed = false
        let claimConfirmed = false
        const ownTake = Math.min(toTake, ownAvailable)
        if (ownTake > 0) moved = await this.withdrawTrackedSlots(chest.chestId, takeContext, allocation.ownerUuid, container, key, ownTake, [...ownAllowed], {
          ...takeOptions(ownAllowed),
          onServerConfirmed: () => { ownConfirmed = true }
        })
        const claimTake = Math.min(job.claimAmount, this.db.getUnlocatedAmount?.(allocation.ownerUuid, key) || 0, toTake - moved)
        if (claimTake > 0) {
          takeContext.claims.push({ ownerUuid: allocation.ownerUuid, itemKey: key, slots: [...claimAllowed], limit: claimTake })
          fromClaim = await this.withdrawTrackedSlots(chest.chestId, takeContext, momo, container, key, claimTake, [...claimAllowed], {
            ...takeOptions(claimAllowed),
            onServerConfirmed: () => { claimConfirmed = true }
          })
          job.claimAmount -= fromClaim
          moved += fromClaim
        }
        if (moved > 0) {
          job.remaining -= moved
          movedTotal += moved
          withdrawn.push({ ...itemInfo, amount: moved })
          const serverConfirmed = options.multiItemWithdraw &&
            (ownTake === 0 || ownConfirmed) && (claimTake === 0 || claimConfirmed)
          const settleStartedAt = performance.now()
          if (!serverConfirmed) await sleep(this.config.timing.containerSettleMs)
          this.trace('take', 'withdraw_settle', {
            scope: 'barrel_item', serverConfirmed: Boolean(serverConfirmed),
            requestedMs: serverConfirmed ? 0 : this.config.timing.containerSettleMs,
            waitedMs: Math.round(performance.now() - settleStartedAt),
            skippedMs: serverConfirmed ? Number(this.config.timing.containerSettleMs) || 0 : 0
          })
          this.debug(`withdraw moved ${moved} ${itemInfo.displayName || key} from ${this.describeChest(chest)} remaining=${job.remaining}`)
          this.trace('take', 'barrel_take_result', {
            chest: this.describeChest(chest),
            item: itemInfo.displayName || key,
            planned: toTake,
            moved,
            fromClaim,
            remaining: job.remaining,
            decision: `从该木桶取出 ${moved} 个，还差 ${job.remaining} 个${fromClaim ? `（其中 ${fromClaim} 个动的是 momo 的格子，已销无着账）` : ''}`
          })
        } else {
          this.trace('take', 'barrel_take_none', {
            chest: this.describeChest(chest),
            item: itemInfo.displayName || key,
            planned: toTake,
            actual: available,
            decision: '点击后没有确认到任何物品进入背包'
          })
        }
        // 实物比记录少：记一次缺货换桶（连续太多就不再找）
        if (available < recorded) {
          job.hops++
          this.debug(`withdraw ${this.describeChest(chest)} 实际少于记录 recorded=${recorded} actual=${available} 缺货换桶 ${job.hops}/${Math.max(1, Number(this.config.timing?.withdrawMaxMissingBarrels ?? 5))}`)
          this.trace('decision', 'barrel_shortage_skip', {
            chest: this.describeChest(chest),
            item: itemInfo.displayName || key,
            recorded,
            actual: available,
            hops: job.hops,
            decision: `实物(${available})比账本(${recorded})少，换下一个木桶`
          })
        }
      }

      this.refreshChestSnapshot(chest, container, takeContext)
    } catch (error) {
      if (options.requireServerEvidence && transferAttempted) {
        error.uncertainTransfer = true
        throw error
      }
      if (error?.uncertainTransfer) {
        leaveWindowForRecovery = Boolean(error.withdrawalUnresolved)
        // Some items may already have arrived. Do not repeat the unchanged
        // request at another barrel; the batch guard returns and retries it.
        this.trace('decision', 'barrel_uncertain_stop', {
          chest: this.describeChest(chest),
          message: error.message,
          decision: '取料状态不确定，停止换桶，交由整批回库核对后重试'
        })
        throw error
      }
      this.trace('error', 'barrel_error', {
        chest: this.describeChest(chest),
        message: error?.message || String(error),
        decision: '该木桶处理中断'
      })
      throw error
    } finally {
      if (!leaveWindowForRecovery && (this.bot.currentWindow === container || this.bot.currentWindow === undefined)) {
        this.closeContainerQuietly(container)
      }
      // 任务占用：按桶内槽位放租（未登记即空操作）。
      this.releaseBarrelSlots(chest.chestId)
    }
    if (options.requireServerEvidence && transferAttempted) await this.verifyCraftContainer(chest, { cause: takeContext.cause })
    return { withdrawn, moved: movedTotal }
  }

  // 散装取货收尾：没拿够的分配逐条结算。
  //  - 这位主人名下没有任何格子记录（账面只能是无着账）：登记异常，按距离由近到远开已登记木桶现场找货；
  //  - 背包已满：按「背包已满」计入缺失，不修账；
  //  - 其余：计入缺失，由上层当场留痕。
  // 返回现场搜过的木桶数。
  async reportLooseShortages (loose, options = {}, { withdrawn, missing, unlocated } = {}) {
    let searchedUnlocatedBarrels = 0
    for (const job of loose || []) {
      if (job.remaining <= 0 || !job.itemInfo) continue
      const allocation = job.allocation
      const itemInfo = job.itemInfo
      if (job.noRecord && !allocation.sourcePlan && !job.inventoryFull && !options.requireServerEvidence) {
        // 账本有量但这位主人名下没有任何格子记录：登记库存异常，按距离由近到远打开已登记木桶现场找货，
        // 读到什么就用实测内容刷新该桶记录，凑够或搜完为止。
        this.reportMissingLooseRecord(allocation, itemInfo)
        unlocated.push({ ...itemInfo, amount: allocation.amount })
        const groups = this.buildUnlocatedSearchGroups()
        this.trace('plan', 'unlocated_search_start', {
          item: itemInfo.displayName || allocation.itemKey,
          keyTail: shortKey(allocation.itemKey),
          need: job.remaining,
          candidates: groups.length,
          limit: this.unlocatedSearchLimit(),
          decision: groups.length
            ? `账本有库存但无位置记录，按距离由近到远最多打开 ${this.unlocatedSearchLimit()} 个木桶现场找货`
            : '账本有库存但无位置记录，且没有可搜索的木桶'
        })
        for (const group of groups) {
          if (job.remaining <= 0) break
          searchedUnlocatedBarrels++
          const result = await this.searchUnlocatedBarrel(group, allocation, itemInfo, job.remaining)
          if (result.refused || result.empty || result.timeout) continue
          if (result.moved > 0) {
            withdrawn.push({ ...itemInfo, amount: result.moved })
            job.remaining -= result.moved
          }
        }
        if (job.remaining > 0) {
          this.trace('decision', 'unlocated_search_exhausted', {
            item: itemInfo.displayName || allocation.itemKey,
            keyTail: shortKey(allocation.itemKey),
            searched: searchedUnlocatedBarrels,
            limit: this.unlocatedSearchLimit(),
            remaining: job.remaining,
            decision: `已搜索 ${searchedUnlocatedBarrels} 个木桶仍未凑够，剩余 ${job.remaining} 计入缺失`
          })
        }
      }
      if (job.remaining > 0 || (job.noRecord && options.requireServerEvidence)) {
        if (job.noRecord && options.requireServerEvidence) throw new Error('合成取料缺少已登记的箱子槽位，等待人工核对。')
        this.trace('result', 'allocate_missing', {
          item: itemInfo.displayName || allocation.itemKey,
          keyTail: shortKey(allocation.itemKey),
          missing: job.remaining,
          inventoryFull: job.inventoryFull,
          decision: job.inventoryFull
            ? `背包已满，该物品还有 ${job.remaining} 个装不下，按背包已满计入缺失（不修账）`
            : `该物品最终还有 ${job.remaining} 个没有取到，计入缺失`
        })
        missing.push({ ...itemInfo, amount: job.remaining, ...(job.inventoryFull ? { inventoryFull: true } : {}) })
      }
    }
    return searchedUnlocatedBarrels
  }
  async withdrawCraftBatchAllocationsLocked (allocations, options = {}) {
    if (!options.requireServerEvidence) throw new Error('合成批次取料必须使用服务端实物证据。')

    if (typeof this.db.listSlotOwners === 'function' && allocations.some(allocation => !allocation.ownerUuid)) {
      throw new Error('合成取料缺少物品主人，已停止。')
    }
    const entries = []
    const missing = []
    const withdrawn = []
    const operationId = String(options.operationId || '')
    for (const allocation of allocations || []) {
      if (allocation.withdrawMode === 'shulker_extract') {
        const ownerUuid = String(allocation.ownerUuid || '')
        if (this.db.isQuickShulkerExtractionEnabled && !this.db.isQuickShulkerExtractionEnabled(ownerUuid)) {
          throw new Error('当前仓库已关闭快捷潜影盒取料。')
        }
        const sourceKey = String(allocation.sourceShulkerItemKey || '')
        const reservedKey = String(allocation.reservationItemKey || sourceKey)
        const sourceCount = Number(allocation.sourceBoxCount)
        const reservedCount = Number(allocation.reservationAmount)
        if (!operationId || !ownerUuid || !sourceKey || reservedKey !== sourceKey ||
            !Number.isSafeInteger(sourceCount) || sourceCount <= 0 ||
            !Number.isSafeInteger(reservedCount) || reservedCount !== sourceCount) {
          throw new Error('合成盒装取料缺少操作、所有者或源盒预留信息。')
        }
        if (!this.db.assertInventoryReservation) throw new Error('数据库不支持合成盒装取料预留校验。')
        this.db.assertInventoryReservation(operationId, ownerUuid, sourceKey, sourceCount)
        const extract = () => this.withdrawFromShulkerBoxes({
          ...allocation,
          ownerUuid,
          allowSourceFallback: false,
          reservationContext: { reservationId: operationId, sourceBox: true }
        }, { lease: true })
        const contextStore = this.db.transactionContext
        const currentContext = contextStore?.getStore?.() || {}
        const result = contextStore?.run
          ? await contextStore.run({ ...currentContext, craftOperationId: operationId, botId: this.botId }, extract)
          : await extract()
        await options.prepareInputs?.()
        withdrawn.push(...(result.withdrawn || []))
        missing.push(...(result.missing || []))
        continue
      }
      const amount = Number(allocation.amount || 0)
      if (amount <= 0) continue
      const itemInfo = this.db.getItemByKey(allocation.itemKey)
      if (!itemInfo) {
        missing.push({ ...allocation })
        continue
      }
      // 格子账下只从这位主人自己的格子取料
      const groups = this.groupSlotsForWithdrawal(this.allocationSourceSlots(allocation,
        this.db.listSlotsForItemKey(allocation.itemKey, allocation.ownerUuid)))
      if (!groups.length) throw new Error('合成取料缺少已登记的箱子槽位，等待人工核对。')
      let remaining = amount
      for (const group of groups) {
        if (remaining <= 0) break
        const planned = Math.min(remaining, group.recordedAmount)
        if (planned <= 0) continue
        entries.push({ allocation: { ...allocation }, itemInfo, group, remaining: planned })
        remaining -= planned
      }
      if (remaining > 0) missing.push({ ...itemInfo, amount: remaining })
    }

    const route = planCraftChestRoute(entries, this.bot.entity?.position || this.homePosition, { resolveApproach: this.containerRouteResolver() })
    for (const routeGroup of route) {
      const slot = routeGroup.slots[0]
      const chest = { chestId: routeGroup.chestId, x: slot.x, y: slot.y, z: slot.z, blockName: slot.blockName, approach: routeGroup.approach }
      this.trace('locate', 'craft_route_chest', {
        chest: this.describeChest(chest),
        itemCount: routeGroup.entries.length,
        items: routeGroup.entries.map(entry => ({ item: entry.allocation.itemKey, amount: entry.remaining })),
        decision: '合成批次按当前位置路线合并同一木桶访问'
      })
      // Recovery compares whole-barrel snapshots and attributes their deltas to
      // this bot. Keep read/click/receipt together; other barrels and crafting
      // tables remain available to peers throughout this short transfer.
      await this.waitBarrelSlotsFree(chest.chestId)
      const acquiredBarrel = this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner
      if (acquiredBarrel) this.leaseBarrel(chest.chestId)
      let container
      let evidence
      let transferAttempted = false
      const takeContext = { cause: 'craft', takeKeys: routeGroup.entries.map(entry => entry.allocation.itemKey) }
      let reopenedForSlotLease = false
      try {
        const openAttempt = async () => {
          let snapshot
          try {
            snapshot = await openServerContainer(this, chest, this.catalog, this.bot, { keepEvidence: true, validateOffhand: true })
          } catch (error) {
            error.uncertainTransfer = true
            throw error
          }
          // 每次开窗都取当下的账本记录做比对：等租重开期间他 bot 可能已按自己的
          // 实测刷新过该桶账本，用开循环前的旧记录会把别人已入账的改动误判成账实错位。
          const recorded = this.db.listChestSlots(chest.chestId).filter(row => Number.isInteger(row.slot))
            .map(row => ({ slot: row.slot, itemKey: row.itemKey, amount: Number(row.amount) }))
          const localChest = this.containerContentItems(snapshot.container).map(item => ({
            ...this.catalog.fromPrismarineItem(item), slot: item.slot, amount: item.count
          }))
          const windowPlayer = this.catalog.aggregatePrismarineItems(snapshot.container.items())
          // 三方比对放行他 bot 登记任务占用的格子：那些格子正被占用的 bot 搬运，
          // 窗口里是它的在途中间状态，不算本 bot 的账实错位；本 bot 自己占用的格子
          // 照常严格（isSlotLeasedByOther 排除自己）。背包区比对不动（他 bot 不碰我们背包）。
          const ignoreSlots = new Set()
          for (let slot = 0; slot < (snapshot.container.inventoryStart ?? this.expectedContainerSlots()); slot++) {
            if (this.isSlotLeasedByOther(chest.chestId, slot)) ignoreSlots.add(slot)
          }
          if (ignoreSlots.size) this.trace('open', 'craft_route_foreign_slots_ignored', {
            chest: this.describeChest(chest),
            slots: [...ignoreSlots],
            decision: `三方证据比对放行他 bot 任务占用的 ${ignoreSlots.size} 个格子，不参与本 bot 比对`
          })
          return {
            snapshot,
            recorded,
            recordedMatches: this.sameCraftChestSlots(snapshot.chestSlots, recorded, ignoreSlots),
            chestMatches: this.sameCraftChestSlots(snapshot.chestSlots, localChest, ignoreSlots),
            playerMatches: this.sameCraftItems(snapshot.playerItems, windowPlayer),
            cleanWindow: !snapshot.container.selectedItem && this.bot.currentWindow === snapshot.container
          }
        }
        let attempt = await openAttempt()
        const matched = value => value.recordedMatches && value.chestMatches && value.playerMatches && value.cleanWindow
        if (!matched(attempt)) {
          this.trace('open', 'craft_container_reread', {
            chest: this.describeChest(chest),
            recordedMatches: attempt.recordedMatches,
            chestMatches: attempt.chestMatches,
            playerMatches: attempt.playerMatches,
            cleanWindow: attempt.cleanWindow,
            decision: '首次开桶快照未完全一致，关闭后重读同一个目标木桶一次'
          })
          attempt.snapshot.evidence?.dispose?.()
          this.closeContainerQuietly(attempt.snapshot.container)
          attempt = await openAttempt()
        }
        if (!matched(attempt)) {
          attempt.snapshot.evidence?.dispose?.()
          this.closeContainerQuietly(attempt.snapshot.container)
          if (attempt.chestMatches && attempt.playerMatches && attempt.cleanWindow && !attempt.recordedMatches) {
            const recordedItems = attempt.recorded.map(row => ({ ...this.db.getItemByKey(row.itemKey), ...row }))
            const itemDelta = (left, right) => {
              const rightTotals = new Map(this.mergeItems(right).map(item => [item.itemKey, item.amount]))
              return this.mergeItems(this.mergeItems(left).map(item => ({
                ...item,
                amount: Math.max(0, item.amount - Number(rightTotals.get(item.itemKey) || 0))
              }))).filter(item => item.amount > 0)
            }
            const chestDiff = {
              chestId: chest.chestId,
              chest: { chestId: chest.chestId, x: chest.x, y: chest.y, z: chest.z, blockName: chest.blockName },
              missing: itemDelta(recordedItems, attempt.snapshot.chestSlots),
              extra: itemDelta(attempt.snapshot.chestSlots, recordedItems)
            }
            let reconciliation
            try {
              reconciliation = this.db.reconcileCraftChestRead({
                chestId: chest.chestId,
                actualSlots: attempt.snapshot.chestSlots,
                recordedTotals: this.mergeItems(recordedItems),
                actualTotals: this.mergeItems(attempt.snapshot.chestSlots),
                allowedOperationId: options.operationId
              })
              this.noteChestMutation(chest.chestId)
            } catch (error) {
              error.uncertainTransfer = true
              throw error
            }
            this.trace('record', 'craft_chest_record_refresh', {
              chest: this.describeChest(chest),
              missing: chestDiff.missing,
              extra: chestDiff.extra,
              addedToMomo: reconciliation.addedToMomo,
              removedFromMomo: reconciliation.removedFromMomo,
              unresolved: reconciliation.unresolved,
              decision: '连续重读后服务端与当前窗口一致，仅对账并刷新该目标木桶记录'
            })
            const error = new Error('合成取料目标木桶记录已按稳定重读刷新，本轮停止并进入恢复对账。')
            error.uncertainTransfer = true
            error.targetChestReconciled = true
            error.recoveryChestDiff = {
              ...chestDiff,
              addedToMomo: reconciliation.addedToMomo,
              removedFromMomo: reconciliation.removedFromMomo,
              unresolved: reconciliation.unresolved
            }
            throw error
          }
          const error = new Error('合成取料开桶时服务端实物与背包记录不一致，等待人工核对。')
          error.uncertainTransfer = true
          throw error
        }
        container = attempt.snapshot.container
        evidence = attempt.snapshot.evidence

        // 任务占用（槽位级）：收集本批所有要取物品在窗口里的格子（多物品全收），
        // 等他 bot 的独占租约与这些格子的任务占用都解除后再登记给本 bot（与散装
        // 证据路径同一模式）。等待期间他 bot 可能已搬动窗口内容，观察到过阻塞就
        // 关窗重开一次（证据随窗口重取），用新窗口重算放行格子与占用格子；重开后
        // 某物品已不在桶里则跳过该物品，剩余量由批次收尾统一计入缺失，不静默少取。
        // 格子账下只登记、也只数本条分配对应的主人自己的格子：同一个桶里可能有别人的同款物品。
        let leasedTargets
        const entryOwnSlots = entry => {
          // Ownership can change while walking/waiting even when the server's
          // itemKey and count are unchanged. Never reuse a planned owner.
          const owners = this.db.listSlotOwners?.(chest.chestId)
          return entry.group.slots.filter(row => {
            if (leasedTargets && !leasedTargets.has(row.slot)) return false
            if (this.hasForeignWithdrawSourceReservation(chest.chestId, row.slot)) return false
            const stack = container.slots[row.slot]
            return (!owners || owners.get(row.slot) === entry.allocation.ownerUuid) &&
              stack && this.catalog.fromPrismarineItem(stack).itemKey === entry.allocation.itemKey
          })
          .map(row => row.slot)
        }
        {
          const collectTargetSlots = () => {
            const slots = new Set()
            for (const entry of routeGroup.entries) {
              for (const slot of entryOwnSlots(entry)) slots.add(slot)
            }
            return [...slots].sort((a, b) => a - b)
          }
          const slotsLeaseWaitStart = Date.now()
          let slotsToLease = collectTargetSlots()
          if (await this.waitBarrelSlotsFree(chest.chestId, slotsToLease)) {
            this.trace('open', 'craft_route_slots_lease_reread', {
              chest: this.describeChest(chest),
              slots: slotsToLease,
              waitMs: Date.now() - slotsLeaseWaitStart,
              decision: '等待目标格子放开期间观察到他 bot 的占用，关窗重开一次并重算比对与占用格子'
            })
            evidence?.dispose?.()
            this.closeContainerQuietly(container)
            attempt = await openAttempt()
            if (!matched(attempt)) {
              attempt.snapshot.evidence?.dispose?.()
              this.closeContainerQuietly(attempt.snapshot.container)
              const error = new Error('合成取料等租重开后服务端实物与背包记录仍不一致，等待人工核对。')
              error.uncertainTransfer = true
              throw error
            }
            container = attempt.snapshot.container
            evidence = attempt.snapshot.evidence
            slotsToLease = collectTargetSlots()
            await this.waitBarrelSlotsFree(chest.chestId, slotsToLease)
            reopenedForSlotLease = true
          }
          leasedTargets = new Set(slotsToLease)
          if (slotsToLease.length) {
            this.leaseBarrelSlots(chest.chestId, slotsToLease)
            this.trace('take', 'craft_route_slots_leased', {
              chest: this.describeChest(chest),
              slots: slotsToLease,
              waitMs: Date.now() - slotsLeaseWaitStart,
              decision: `任务占用已登记：本批物品槽位 [${slotsToLease.join(', ')}]，等待他 bot 解除耗时 ${Date.now() - slotsLeaseWaitStart}ms`
            })
          }
        }

        for (const entry of routeGroup.entries) {
          if (entry.remaining <= 0) continue
          const ready = await this.reuseOrReopenCraftContainer(chest, container, evidence)
          container = ready.container
          evidence = ready.evidence
          const itemKey = entry.allocation.itemKey
          // 只数这位主人自己的格子（同桶里别人的同款物品不归本单动）
          const ownSlots = entryOwnSlots(entry)
          const available = ownSlots.reduce((sum, slot) => sum + Number(container.slots[slot]?.count || 0), 0)
          if (available === 0 && reopenedForSlotLease) {
            // 等租重开后该物品已不在桶里：多半已被他 bot 取走并按实测刷新过账本，
            // 不按证据严格比对报错；跳过该物品，剩余量由批次收尾统一计入缺失。
            this.trace('decision', 'craft_route_item_taken_foreign', {
              chest: this.describeChest(chest),
              item: entry.itemInfo.displayName || itemKey,
              keyTail: shortKey(itemKey),
              recorded: entry.group.recordedAmount,
              decision: '等租重开后该物品已不在桶里（疑被他 bot 取走），跳过该物品，剩余计入缺失'
            })
            continue
          }
          // Routing precedes the lease. A peer may have completed a legitimate
          // withdrawal since then; compare against this open's verified ledger
          // rows, retaining the exact owner/slot and server-evidence checks.
          const own = new Set(ownSlots)
          const recordedAmount = attempt.recorded.filter(row => own.has(row.slot) && row.itemKey === itemKey)
            .reduce((sum, row) => sum + row.amount, 0)
          if (available !== recordedAmount) {
            const error = new Error('合成取料时箱子实物与记录不一致，等待人工核对。')
            error.uncertainTransfer = true
            throw error
          }
          const toTake = Math.min(entry.remaining, available)
          if (toTake <= 0) continue
          transferAttempted = true
          // 确认点击放行他 bot 任务占用内的容器格：那些格子正被登记占用的其他 bot
          // 搬运（窗口会收到他们的中间状态更新），不参与本 bot 的整窗比对；背包区
          // 格子永远严格比对。
          const withdrawOptions = {
            ...options,
            // 只动本条分配对应的格子（这位主人自己的）
            allowedSlots: new Set(ownSlots),
            foreignSlotCheck: slotIndex =>
              slotIndex < (container.inventoryStart ?? 27) && this.isSlotLeasedByOther(chest.chestId, slotIndex)
          }
          const moved = await this.withdrawTrackedSlots(chest.chestId, takeContext, entry.allocation.ownerUuid, container, itemKey, toTake, ownSlots, withdrawOptions)
          if (moved > 0) {
            entry.remaining -= moved
            withdrawn.push({ ...entry.itemInfo, amount: moved })
          }
        }
        if (transferAttempted) {
          const ready = await this.reuseOrReopenCraftContainer(chest, container, evidence)
          container = ready.container
          evidence = ready.evidence
          this.refreshChestSnapshot(chest, container, takeContext)
        }
      } catch (error) {
        if (transferAttempted) error.uncertainTransfer = true
        throw error
      } finally {
        evidence?.dispose?.()
        if (this.bot.currentWindow === container) this.closeContainerQuietly(container)
        // 任务占用：按桶解除本 bot 的槽位占用（本桶未登记过即空操作）。
        this.releaseBarrelSlots(chest.chestId)
        if (acquiredBarrel) this.releaseBarrel(chest.chestId)
      }
    }

    for (const entry of entries) {
      if (entry.remaining > 0) missing.push({ ...entry.itemInfo, amount: entry.remaining })
    }
    return {
      withdrawn: this.mergeItems(withdrawn),
      missing: this.mergeItems(missing),
      unlocated: [],
      searchedUnlocatedBarrels: 0
    }
  }

  // 无记录搜索的桶数上限。0 表示不搜，回到旧的"直接判定找不到位置"行为。
  unlocatedSearchLimit () {
    const raw = Number(this.config.timing?.withdrawMaxUnlocatedBarrels ?? 12)
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : 0
  }

  // 账本没有槽位记录时的候选桶：取已登记的完整木桶列表，按距离 bot /home 落点
  // 由近到远排序，近的先搜、凑够就停。
  buildUnlocatedSearchGroups () {
    const limit = this.unlocatedSearchLimit()
    if (!limit) return []
    let chests = []
    try {
      chests = this.db.listChests() || []
    } catch (error) {
      this.debug(`list chests for unlocated search failed: ${error?.message || error}`)
      return []
    }
    const origin = this.bot.entity?.position || this.homePosition
    const resolve = this.containerRouteResolver()
    return this.selectNearestChestsByApproach(chests, origin, resolve, {
      limit,
      compareTie: (a, b) => String(a.chestId).localeCompare(String(b.chestId))
    }).map(chest => ({
      chestId: chest.chestId,
      // 没有账本记录，不能假装是 0 个——用 null 表示"未知"，
      // 避免下游把它当成"账本说这个桶是空的"。
      recordedAmount: null,
      unknown: true,
      approach: chest.approach,
      slots: [{ x: chest.x, y: chest.y, z: chest.z, blockName: chest.blockName }]
    }))
  }

  // 搜一个没有槽位记录的木桶：单次尝试、最多等 unlocatedBarrelWaitMs，
  // 容器内容一到就结束等待并继续后续动作。
  // 返回 { refused } / { empty } / { timeout } / { moved, contents }。
  async searchUnlocatedBarrel (group, allocation, itemInfo, remaining) {
    const slot = group.slots[0]
    const chest = { chestId: group.chestId, x: slot.x, y: slot.y, z: slot.z, blockName: slot.blockName }
    const waitMs = Math.max(500, Number(this.config.timing?.unlocatedBarrelWaitMs ?? 5000))
    const startedAt = Date.now()

    this.trace('locate', 'unlocated_search_chest', {
      item: itemInfo.displayName || allocation.itemKey,
      chest: this.describeChest(chest),
      chestId: chest.chestId,
      need: remaining,
      waitMs
    })

    const known = this.bot.blockAt(new Vec3(chest.x, chest.y, chest.z))
    if (known && !this.chestNames.has(known.name)) {
      return { refused: false, empty: true, timeout: false, moved: 0, notBarrel: true }
    }
    let approach
    try {
      approach = await this.gotoForContainer({ ...chest, approach: group.approach })
    } catch (error) {
      if (!['CONTAINER_APPROACH_UNKNOWN', 'CONTAINER_APPROACH_UNREACHABLE'].includes(error.code)) throw error
      this.trace('locate', 'unlocated_search_unreachable', { chest: chest.chestId, reason: error.message })
      return { refused: true, moved: 0 }
    }
    const block = this.bot.blockAt(new Vec3(chest.x, chest.y, chest.z))
    if (!block || !this.chestNames.has(block.name)) return { refused: true, moved: 0 }
    await this.waitBarrelSlotsFree(chest.chestId)
    if (this.hasForeignBarrelLease(chest.chestId) || this.hasForeignSlotLeases(chest.chestId)) {
      this.trace('locate', 'unlocated_search_busy', { chestId: chest.chestId })
      return { refused: true, moved: 0 }
    }
    this.leaseBarrel(chest.chestId)
    try {
      let container = null
      try {
        container = await this.openContainerBlock(block, waitMs, approach)
      } catch (error) {
        if (error?.code === 'FATAL_PROTOCOL_READ' || this.connectionAbortController.signal.aborted) throw error
        if (error?.openResult === 'refused') {
          // 只收到 close_window：服务器拒绝了这次开箱，和桶里有多少东西无关，
          // 不能当成空桶去写记录。
          this.trace('open', 'unlocated_search_open_refused', {
            chest: this.describeChest(chest),
            message: error.message,
            decision: '只收到 close_window，服务器拒绝开箱，不计空桶、不写记录，继续下一个'
          })
          this.closeLingeringWindow()
          return { refused: true, empty: false, timeout: false, moved: 0 }
        }
        this.trace('open', 'unlocated_search_open_timeout', {
          chest: this.describeChest(chest),
          waitedMs: Date.now() - startedAt,
          message: error?.message || String(error),
          decision: '等待容器内容超时，保留记录，继续下一个'
        })
        this.closeLingeringWindow()
        return { refused: false, empty: false, timeout: true, moved: 0 }
      }

      if (!container) {
        this.trace('open', 'unlocated_search_open_timeout', {
          chest: this.describeChest(chest),
          waitedMs: Date.now() - startedAt,
          decision: '没有拿到容器窗口，保留记录，继续下一个'
        })
        this.closeLingeringWindow()
        return { refused: false, empty: false, timeout: true, moved: 0 }
      }

      try {
        const contents = this.containerContentItems(container)
        if (!contents.length) {
          // 拿到了窗口但内容为空：真空桶。保留原记录，不做空读重读（省时间）。
          this.trace('decision', 'unlocated_search_empty_barrel', {
            chest: this.describeChest(chest),
            decision: '木桶实测为空，保留原记录跳过'
          })
          return { refused: false, empty: true, timeout: false, moved: 0 }
        }

        // 先登记搜到的实物归属，再按主人取货；不拿别人的同款格子。
        const ownerUuid = String(allocation.ownerUuid || '')
        this.refreshChestSnapshot(chest, container, { cause: 'search' })
        const slotOwners = ownerUuid && typeof this.db.listSlotOwners === 'function' ? this.db.listSlotOwners(chest.chestId) : null
        const own = new Set()
        const claims = new Set()
        for (const entry of this.containerContentItems(container)) {
          if (this.catalog.fromPrismarineItem(entry).itemKey !== allocation.itemKey ||
            this.hasForeignWithdrawSourceReservation(chest.chestId, entry.slot)) continue
          const owner = slotOwners?.get(entry.slot)
          if (!slotOwners || owner === ownerUuid) own.add(entry.slot)
          else if (owner === this.db.momoOwner) claims.add(entry.slot)
        }
        const count = slots => [...slots].reduce((sum, slot) => sum + Number(container.slots[slot]?.count || 0), 0)
        const available = count(own) + count(claims)
        const context = { cause: 'search', takeKeys: [allocation.itemKey], claims: [] }
        let moved = 0
        const ownTake = Math.min(remaining, count(own))
        if (ownTake > 0) {
          moved = await this.withdrawTrackedSlots(chest.chestId, context, ownerUuid, container, allocation.itemKey, ownTake, [...own], { allowedSlots: own })
        }
        const claimTake = Math.min(remaining - moved, count(claims), this.db.getUnlocatedAmount?.(ownerUuid, allocation.itemKey) || 0)
        if (claimTake > 0) {
          context.claims.push({ ownerUuid, itemKey: allocation.itemKey, slots: [...claims], limit: claimTake })
          moved += await this.withdrawTrackedSlots(chest.chestId, context, this.db.momoOwner, container, allocation.itemKey, claimTake, [...claims], { allowedSlots: claims })
        }
        if (moved > 0) {
          await sleep(Math.max(0, Number(this.config.timing.containerSettleMs ?? 250)))
          this.trace('take', 'unlocated_search_take', {
            chest: this.describeChest(chest),
            planned: Math.min(remaining, available),
            moved,
            remaining: remaining - moved,
            contents: this.snapshotContainerContents(container),
            decision: `搜到目标物品 ${available} 个，本次取 ${moved} 个`
          })
        }

        this.refreshChestSnapshot(chest, container, context)
        this.trace('record', 'unlocated_search_refresh', {
          chest: this.describeChest(chest),
          contents: this.snapshotContainerContents(container),
          decision: '已用实测内容刷新该木桶的本地槽位记录'
        })
        return { refused: false, empty: false, timeout: false, moved }
      } finally {
        this.closeContainerQuietly(container)
      }
    } finally {
      this.releaseBarrel(chest.chestId)
    }
  }

  // 账本有余额、但没有任何木桶槽位记录的散装物品：登记库存异常供 Web 管理页展示与对账，
  // 同 owner+itemKey 只保留一条 open，避免重复刷屏。
  reportMissingLooseRecord (allocation, itemInfo) {
    try {
      const ownerUuid = allocation.ownerUuid
      if (!ownerUuid) return
      if (typeof this.db.addInventoryMismatch !== 'function' || typeof this.db.hasOpenInventoryMismatch !== 'function') return
      this.trace('decision', 'unlocated_recorded', {
        item: itemInfo.displayName || itemInfo.itemKey,
        keyTail: shortKey(itemInfo.itemKey),
        ownerUuid,
        amount: allocation.amount,
        decision: '账本有库存但无位置记录：登记库存异常，请管理员 !同步 对账'
      })
      if (this.db.hasOpenInventoryMismatch(ownerUuid, itemInfo.itemKey)) return
      this.db.addInventoryMismatch(
        'missing',
        ownerUuid,
        allocation.ownerUsername || '',
        itemInfo,
        allocation.amount,
        '取货时发现：账本有库存但木桶位置记录中没有任何实物（可能被人工移动或账实漂移）；请择机 !同步 对账。'
      )
    } catch (error) {
      this.debug(`report missing loose record failed: ${error?.message || error}`)
    }
  }

  resolveStuckShulkerRepackSelfHeal (pending, sourceKey) {
    if (pending?.state !== 'physical_changed' || typeof this.db.resolveStuckShulkerRepack !== 'function') return false
    try {
      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      const resolved = this.db.resolveStuckShulkerRepack(this.botId, held, `extraction self-heal, old_box=${sourceKey}`)
      if (!resolved) return false
      console.warn(`[shulker-repack-recovery] auto-resolved stuck physical_changed record before extraction: bot=${this.botId} old=${pending.oldBoxItemKey} committed=${resolved.committed}${resolved.committed ? '' : `, cleared with mismatch (${resolved.error})`}`)
      return true
    } catch (error) {
      logLocalError('shulker-repack-self-heal', error, {
        botId: this.botId,
        oldBoxItemKey: pending.oldBoxItemKey
      }, { directory: this.config.localLogDirectory })
      return false
    }
  }

  async withdrawFromShulkerBoxes (allocation, { lease = false, firstSource = null, multiItemWithdraw = false } = {}) {
    const targetItem = this.db.getItemByKey(allocation.itemKey)
    if (!targetItem) return { withdrawn: [], missing: [{ ...allocation }] }
    if (!allocation.ownerUuid) throw new Error('拆潜影盒取货缺少库存所有者。')

    const sourceKey = String(allocation.sourceShulkerItemKey || '')
    const sourceItem = this.db.getItemByKey(sourceKey)
    if (!sourceKey || !sourceItem) {
      return { withdrawn: [], missing: [{ ...targetItem, amount: Number(allocation.amount || 0) }] }
    }

    let remaining = Number(allocation.amount || 0)
    if (remaining > 0 && Array.isArray(this.bot.inventory?.slots) && this.emptyInventorySlotCount() === 0) {
      return { withdrawn: [], missing: [{ ...targetItem, amount: remaining, inventoryFull: true }] }
    }
    let boxesRemaining = Math.max(0, Number(allocation.sourceBoxCount || 0))
    const withdrawn = []
    // 背包装不下目标物品或放不下源盒时停止拆盒，剩余按"背包已满"计入缺失（不修账）
    let inventoryFull = false

    this.trace('plan', 'shulker_extract_start', {
      item: targetItem.displayName || allocation.itemKey,
      key: allocation.itemKey,
      keyTail: shortKey(allocation.itemKey),
      need: Number(allocation.amount || 0),
      boxes: boxesRemaining,
      sourceBox: {
        name: sourceItem.displayName || sourceKey,
        key: sourceKey,
        keyTail: shortKey(sourceKey)
      },
      ownerUuid: allocation.ownerUuid || '',
      perBox: Number(allocation.sourceContainedAmountPerBox || 0),
      decision: `盒装取货：拆${sourceItem.displayName || sourceKey}（短码 ${shortKey(sourceKey)}）×${boxesRemaining} 取 ${allocation.amount} 个${targetItem.displayName || allocation.itemKey}`
    })

    // 同一个取盒流程可能换源盒 key 执行多次：计划源盒在木桶记录里没有实物时，
    // 会回退到其他"账本有、木桶也有记录"的同内容盒子，避免账实漂移直接导致取货失败。
    const extractFromSource = async (sourceKey, sourceItem) => {
      // 格子账下只取这位主人自己的源盒
      const slots = this.allocationSourceSlots(allocation, this.db.listSlotsForItemKey(sourceKey, allocation.ownerUuid))
      const chestGroups = this.orderChestGroupsForWithdrawal(this.groupSlotsForWithdrawal(slots), boxesRemaining)
      if (allocation.sourcePlan) chestGroups.sort((a, b) =>
        Number(this.allocationSource(allocation, a.chestId)?.routeIndex ?? Infinity) - Number(this.allocationSource(allocation, b.chestId)?.routeIndex ?? Infinity))
      if (firstSource?.chestId) {
        const index = chestGroups.findIndex(group => group.chestId === firstSource.chestId)
        if (index >= 0) {
          const [group] = chestGroups.splice(index, 1)
          chestGroups.unshift({ ...group, approach: firstSource.approach })
        }
      }

      this.debug(`shulker extract ${targetItem.displayName || allocation.itemKey} need=${remaining} boxes=${boxesRemaining} source=${sourceItem.displayName || sourceKey}`)
      this.trace('locate', 'shulker_box_locate', {
        sourceBox: { name: sourceItem.displayName || sourceKey, key: sourceKey, keyTail: shortKey(sourceKey) },
        need: remaining,
        boxes: boxesRemaining,
        barrelPlan: chestGroups.map(group => ({
          chest: group.chestId,
          recordedBoxes: group.recordedAmount,
          slots: group.slots.map(row => row.slot)
        })),
        decision: chestGroups.length
          ? `账本显示源盒放在 ${chestGroups.length} 个木桶，按“整桶够量的最近桶优先，其余量÷距离择优”依次去取盒`
          : '账本显示有源盒，但没有任何木桶位置记录（盒子可能被人工移动）'
      })

      for (const group of chestGroups) {
        if (remaining <= 0 || boxesRemaining <= 0) break
        if (inventoryFull) break
        const slot = group.slots[0]
        const pin = this.allocationSource(allocation, group.chestId)
        let groupRemaining = Math.min(boxesRemaining, pin ? Number(pin.boxCount || 0) : group.recordedAmount)
        const chest = { chestId: group.chestId, x: slot.x, y: slot.y, z: slot.z, blockName: slot.blockName, approach: group.approach || pin?.approach }

        while (remaining > 0 && boxesRemaining > 0 && groupRemaining > 0) {
          // 执行前复核账面余额：同单其他批次（整盒交付/先前拆盒）可能已把该
          // 源盒账扣光，而木桶槽位记录仍在（实物没动）。不复核会在物理拆盒
          // 后的结账事务里把账扣成负数，整单回滚（2026-12-03 生产案例）。
          if (this.db.getBalance(allocation.ownerUuid, sourceKey) < 1) {
            this.trace('decision', 'shulker_source_balance_exhausted', {
              item: targetItem.displayName || allocation.itemKey,
              keyTail: shortKey(allocation.itemKey),
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              ownerUuid: allocation.ownerUuid,
              remaining,
              decision: '账面已无该源盒实例（可能已被同单整盒交付/先前拆盒扣掉），停止拆盒，剩余计入缺失'
            })
            break
          }
          // 容量兜底：目标物品装不下、或没有格子放源盒（潜影盒带指纹基本不可并堆）
          // 时停止拆盒——继续拿盒只会以"取潜影盒失败，实际取出 0 个"整单报错。
          if (this.inventoryFreeCapacityForItem(allocation.itemKey) <= 0 ||
              this.inventoryFreeCapacityForItem(sourceKey) < 1) {
            inventoryFull = true
            this.debug(`shulker extract ${targetItem.displayName || allocation.itemKey} 背包已满，停止拆盒 remaining=${remaining}`)
            this.trace('decision', 'shulker_extract_inventory_full', {
              item: targetItem.displayName || allocation.itemKey,
              keyTail: shortKey(allocation.itemKey),
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              remaining,
              decision: `背包已满（目标物品或源盒都放不下），停止拆盒，剩余 ${remaining} 个按背包已满计入缺失`
            })
            break
          }
          const sourceBox = await this.takeOneShulkerFromChest(chest, sourceKey, group.slots.map(row => row.slot), {
            lease, ownerUuid: allocation.ownerUuid,
            allowedSlots: pin ? new Set(pin.slots.filter(row => row.count > 0).map(row => Number(row.slot))) : null
          })
          if (!sourceBox) {
            this.trace('decision', 'shulker_take_box_none', {
              chest: this.describeChest(chest),
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey), name: sourceItem.displayName || sourceKey },
              boxesLeft: boxesRemaining,
              decision: '木桶里实际没有该源盒，已刷新桶记录，停止从该桶取盒'
            })
            break
          }
          boxesRemaining--
          groupRemaining--
          this.trace('locate', 'shulker_take_box', {
            chest: this.describeChest(chest),
            sourceBox: {
              name: sourceItem.displayName || sourceKey,
              key: sourceKey,
              keyTail: shortKey(sourceKey),
              slot: sourceBox.slot
            },
            boxesLeft: boxesRemaining,
            decision: `从 ${this.describeChest(chest)} 取出 1 个源盒（短码 ${shortKey(sourceKey)}）到手上`
          })

          let quickWindow = null
          let boxToReturn = sourceBox
          // The quick-open plugin keeps the source box in its inventory slot
          // while updating its contents and fingerprint.
          const sourceSlot = sourceBox.slot
          const liveSourceBox = () => this.findInventoryShulkerAt(sourceSlot, sourceItem.itemId)
          let returned = false
          let repackState = ''
          try {
            this.trace('open', 'shulker_click_open', {
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey), slot: sourceBox.slot },
              decision: '源盒留在背包格，光标为空右键点击盒子快捷开盒'
            })
            // 服务器偶尔会在快捷开盒后返回空窗口（数量 0），与盒内应有物品对不上；
            // 关窗重开最多 quickShulkerOpenAttempts 次，仍为 0 才跳过该盒。
            let available = 0
            const maxOpenAttempts = Math.max(1, Number(this.config.timing?.quickShulkerOpenAttempts ?? 3))
            for (let openAttempt = 1; openAttempt <= maxOpenAttempts; openAttempt++) {
              quickWindow = await this.openQuickShulkerWindow(sourceKey, sourceSlot)
              available = await this.waitForContainerItemCount(quickWindow, allocation.itemKey)
              if (available > 0) break
              this.debug(`quick shulker window empty (attempt ${openAttempt}/${maxOpenAttempts}) source=${sourceKey} target=${allocation.itemKey}`)
              this.trace('open', 'shulker_open_empty_retry', {
                attempt: openAttempt,
                max: maxOpenAttempts,
                sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
                contents: this.snapshotContainerContents(quickWindow),
                decision: `第 ${openAttempt} 次开盒没读到目标物品（疑似卡顿空窗口），关窗重开`
              })
              quickWindow.close()
              quickWindow = null
              if (openAttempt < maxOpenAttempts) await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
            }
            if (available <= 0) {
              console.warn(`[shulker-extract] 快捷开盒连续 ${maxOpenAttempts} 次读取数量为 0：source=${sourceKey}，本次跳过该盒。`)
              this.trace('decision', 'shulker_open_empty_skip', {
                attempts: maxOpenAttempts,
                sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
                decision: `连续 ${maxOpenAttempts} 次开盒都读不到目标物品，跳过该盒放回`
              })
            } else {
              this.trace('open', 'shulker_open', {
                sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey), name: sourceItem.displayName || sourceKey },
                targetAvailable: available,
                contents: this.snapshotContainerContents(quickWindow),
                decision: `打开盒子：目标物品 ${available} 个，本次计划取 ${Math.min(remaining, available)} 个`
              })
            }
            const toTake = Math.min(remaining, available)
            this.trace('decision', 'shulker_take_plan', {
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              available,
              need: remaining,
              toTake,
              decision: `盒内有 ${available} 个，计划取 ${toTake} 个`
            })
            if (toTake > 0) {
              const pending = this.db.getShulkerRepackRecovery?.(this.botId)
              if (pending) {
                if (pending.state === 'prepared' && pending.oldBoxItemKey === sourceKey) {
                  this.db.clearShulkerRepackRecovery(this.botId)
                  console.warn(`[shulker-repack-recovery] cleared unchanged stale prepared record before retry: bot=${this.botId} old=${sourceKey}`)
                  this.trace('decision', 'repack_stale_prepared_cleared', {
                    oldBox: sourceKey,
                    decision: '发现上次遗留的未变化 prepared 记录且源盒相同，清空后重试拆盒'
                  })
                } else if (this.resolveStuckShulkerRepackSelfHeal(pending, sourceKey)) {
                  // 上次换盒已实际完成，这里补账后继续本次拆盒
                  this.trace('decision', 'repack_self_heal', {
                    oldBox: pending.oldBoxItemKey,
                    decision: '上次换盒实际已完成，自动补账后继续本次拆盒'
                  })
                } else {
                  const conflict = new Error(`bot ${this.botId} has an unresolved shulker repack recovery`)
                  logLocalError('shulker-repack-conflict', conflict, {
                    botId: this.botId,
                    sourceChestId: chest.chestId,
                    sourceKey,
                    pendingState: pending.state,
                    pendingOldBoxItemKey: pending.oldBoxItemKey,
                    ownerUuid: allocation.ownerUuid
                  }, { directory: this.config.localLogDirectory })
                  console.error(`[shulker-repack-recovery] unresolved record blocks extraction; returning box and continuing: bot=${this.botId} state=${pending.state} old=${pending.oldBoxItemKey}`)
                  this.trace('decision', 'repack_conflict_return_box', {
                    pendingState: pending.state,
                    oldBox: pending.oldBoxItemKey,
                    decision: '存在未决的重打包恢复记录，为安全起见放回盒子跳过本次拆盒'
                  })
                  quickWindow.close()
                  quickWindow = null
                  boxToReturn = liveSourceBox()
                  await this.returnShulkerToChest(chest, boxToReturn, { lease, ownerUuid: allocation.ownerUuid })
                  returned = true
                  continue
                }
              }
              this.db.beginShulkerRepackRecovery(this.botId, {
                ownerUuid: allocation.ownerUuid,
                ownerUsername: allocation.ownerUsername || '',
                oldBoxItemKey: sourceKey,
                sourceChestId: chest.chestId,
                targetItem,
                beforeAmount: available,
                requestedAmount: toTake,
                reservationContext: allocation.reservationContext || {},
                message: `source_chest=${chest.chestId}, old_box=${sourceKey}`
              })
              repackState = 'prepared'
              this.trace('ledger', 'repack_prepared', {
                oldBox: sourceKey,
                chest: this.describeChest(chest),
                beforeAmount: available,
                requestedAmount: toTake,
                decision: '已写入重打包恢复记录（防断线丢账），开始从盒内取物'
              })
            }
            // 拆盒前的背包基线：恢复复核时用来判断目标物品是否真的进了背包
            const inventoryBaseline = this.inventoryCountByItemKey(allocation.itemKey)
            // Confirm the real slot/cursor delta, permitting only the known
            // source box's container component to change during extraction.
            // Repack/NBT reconciliation below still checks the final contents.
            let moved = quickWindow && toTake > 0 ? await this.tryWithdrawExactFrom(quickWindow, allocation.itemKey, toTake, [], {
              multiItemWithdraw,
              confirmServerClicks: true, requireServerEvidence: Boolean(allocation.reservationContext?.sourceBox),
              quickSourceSlot: quickWindow.inventoryStart + sourceSlot - 9,
              packStacks: Boolean(allocation.reservationContext?.sourceBox)
              // 注意：盒在手上打开，盒内容窗口只有本 bot 能碰，无他 bot 任务占用可放行，
              // 不传 foreignSlotCheck（桶位占用映射到盒内容格是错的，会误放行+误计数）。
            }) : 0
            this.debug(`shulker extract open source=${sourceKey} available=${available} moved=${moved} remaining=${remaining}`)
            this.trace('take', 'shulker_take_result', {
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              planned: toTake,
              moved,
              remainingBefore: remaining,
              decision: moved > 0
                ? `从盒内取出 ${moved}/${toTake} 个${targetItem.displayName || allocation.itemKey}`
                : '点击后没有确认到物品从盒内进入背包'
            })

            // 连续开盒读到 0 时 quickWindow 已在上面重开循环里关掉置空，这里不能再重复关
            if (quickWindow) {
              quickWindow.close()
              quickWindow = null
            }
            // A successful extraction below waits for the exact updated box
            // fingerprint and contents; sleeping first only delays that check.
            // Failed transfers still retain the settling delay before recovery.
            if (moved <= 0) {
              await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
              if (repackState) this.db.clearShulkerRepackRecovery(this.botId)
              repackState = ''
              boxToReturn = liveSourceBox()
              if (!boxToReturn) throw new Error('源潜影盒已不在原背包槽位。')
              // 盒里实际取不到目标物品：用手上盒子的真实 NBT 重建这个盒的内容记录，
              // 让记录与实物对齐，后续任务不再按旧记录扑空；
              // 若只是卡顿误读（盒里其实有），NBT 同样能还原正确记录，不会误清。
              this.trace('decision', 'shulker_take_none_return_box', {
                sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
                boxContents: this.snapshotShulkerContents(this.catalog.fromPrismarineItem(boxToReturn)),
                decision: '盒内取物失败：按盒子真实 NBT 重建内容记录后原样放回木桶'
              })
              this.syncShulkerBoxContents(boxToReturn)
              await this.returnShulkerToChest(chest, boxToReturn, { lease, ownerUuid: allocation.ownerUuid })
              returned = true
              continue
            }

            let newBox = null
            try {
              boxToReturn = await this.waitForChangedShulkerItem(
                sourceKey,
                sourceItem.itemId,
                sourceSlot,
                allocation.itemKey,
                Math.max(0, Number(available) - Number(moved)),
                sourceItem
              )
              newBox = this.catalog.fromPrismarineItem(boxToReturn)
              this.trace('result', 'shulker_box_after', {
                oldBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
                newBox: { key: newBox.itemKey, keyTail: shortKey(newBox.itemKey), name: newBox.displayName || newBox.itemId },
                contents: this.snapshotShulkerContents(newBox),
                decision: `取完后盒子内容已变化（新短码 ${shortKey(newBox.itemKey)}），按 NBT 校验剩余数量`
              })
              if (newBox.itemKey === sourceKey) throw new Error('潜影盒仍显示取物前的内容，需要复核。')
              this.verifyShulkerExtraction(newBox, allocation.itemKey, available, moved, sourceItem)
            } catch (verifyError) {
              // 更新包超时与 NBT 校验失败共用复核路径：关容器、重开盒子、按窗口实物
              // 对账（2026-12-03 生产两连炸：内容已取出但收不到盒子更新 → 整单回滚）。
              const recovery = await this.recoverShulkerExtractionMismatch({
                chest,
                allocation,
                targetItem,
                sourceKey,
                sourceItem,
                sourceSlot,
                available,
                planned: toTake,
                moved,
                inventoryBaseline
              })
              if (!recovery.resolved) {
                // 确定异常：把背包中的该批物品放进木桶空槽位并刷新桶记录（库存与 Web 同步）
                await this.dumpInventoryItemsToChest(chest, allocation, recovery.reason, { lease })
                throw verifyError
              }
              moved = recovery.moved
              boxToReturn = recovery.boxToReturn
              newBox = recovery.newBox
            }

            this.db.markShulkerRepackPhysicalChange(
              this.botId,
              { ...newBox, amount: 1 },
              [{ ...targetItem, amount: moved }],
              `source_chest=${chest.chestId}, old_box=${sourceKey}, new_box=${newBox.itemKey}`
            )
            repackState = 'physical_changed'

            try {
              await this.returnShulkerToChest(chest, boxToReturn, { lease, ownerUuid: allocation.ownerUuid })
            } catch (error) {
              // A failed return can resync the inventory and move the changed box.
              // Retry only that exact box; a confirmed return must still reach the normal commit below.
              const retryBox = this.findInventoryItemByKey(newBox.itemKey)
              if (!retryBox) throw error
              this.trace('return', 'shulker_return_retry', {
                chest: this.describeChest(chest),
                box: { keyTail: shortKey(newBox.itemKey) },
                message: error?.message || String(error),
                decision: '按实物重新定位拆后源盒，有限重试回存；确认成功后继续原取货流程'
              })
              await this.returnShulkerToChest(chest, retryBox, { lease, ownerUuid: allocation.ownerUuid })
            }
            returned = true
            this.db.commitShulkerRepackRecovery(this.botId)
            repackState = ''
            this.trace('ledger', 'repack_committed', {
              oldBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              newBox: { key: newBox.itemKey, keyTail: shortKey(newBox.itemKey) },
              moved,
              decision: `盒子已放回木桶，账本换盒并扣除 ${moved} 个目标物品`
            })

            withdrawn.push({ ...targetItem, amount: moved })
            remaining -= moved
          } catch (error) {
            this.trace('error', 'shulker_error', {
              sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
              chest: this.describeChest(chest),
              repackState,
              returned,
              message: error?.message || String(error),
              decision: '拆盒过程出错，按恢复流程兜底后终止/继续'
            })
            if (repackState || /shulker repack recovery/i.test(String(error?.message || ''))) {
              logLocalError('shulker-repack-error', error, {
                botId: this.botId,
                sourceChestId: chest.chestId,
                sourceKey,
                targetKey: allocation.itemKey,
                recoveryState: repackState
              }, { directory: this.config.localLogDirectory })
            }
            if (quickWindow) {
              try { quickWindow.close() } catch {}
              quickWindow = null
            }
            if (/already has a pending shulker repack recovery|unresolved shulker repack recovery/i.test(String(error?.message || ''))) {
              const recoverableBox = liveSourceBox()
              try {
                await this.returnShulkerToChest(chest, recoverableBox, { lease, ownerUuid: allocation.ownerUuid })
                returned = true
                continue
              } catch (returnError) {
                error.message += `；潜影盒冲突后放回失败：${returnError.message}`
              }
            }
            if (repackState === 'prepared') {
              const changedBox = liveSourceBox()
              try {
                const recovery = this.db.getShulkerRepackRecovery(this.botId)
                if (recovery && changedBox) {
                  this.resolvePreparedShulkerRepackFromItem(recovery, changedBox)
                  repackState = this.db.getShulkerRepackRecovery(this.botId)?.state || ''
                }
              } catch (recoveryError) {
                error.message += `；潜影盒重打包状态记录失败：${recoveryError.message}`
              }
            }
            if (!returned) {
              const recoverableBox = repackState ? liveSourceBox() : this.findInventoryItemByKey(sourceKey)
              try {
                await this.returnShulkerToChest(chest, recoverableBox, { lease, ownerUuid: allocation.ownerUuid })
              } catch (returnError) {
                error.message += `；潜影盒放回失败：${returnError.message}`
              }
            }
            throw error
          }
        }
      }

      return chestGroups.length
    }

    const plannedGroupCount = await extractFromSource(sourceKey, sourceItem)
    const needsFallback = remaining > 0

    if (needsFallback && !allocation.sourcePlan && allocation.allowSourceFallback !== false) {
      // 计划源盒没取够：按账本内容索引找同属该所有者、含目标物品的其他盒子，
      // 且必须真的有木桶位置记录，逐个回退直至取够或用尽。
      const fallbackRows = (typeof this.db.getOwnerShulkersContainingItemKey === 'function'
        ? this.db.getOwnerShulkersContainingItemKey(allocation.ownerUuid, allocation.itemKey)
        : []) || []
      this.trace('decision', 'shulker_fallback_search', {
        sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
        remaining,
        fallbackCandidates: fallbackRows.length,
        decision: `计划源盒没取够（还差 ${remaining}），在账本里找含该物品的其他盒子回退`
      })
      for (const row of fallbackRows) {
        if (remaining <= 0) break
        if (inventoryFull) break
        const fallbackKey = String(row.shulkerItemKey || '')
        if (!fallbackKey || fallbackKey === sourceKey) continue
        if (!this.db.listSlotsForItemKey(fallbackKey, allocation.ownerUuid).length) continue
        const fallbackItem = this.db.getItemByKey(fallbackKey)
        if (!fallbackItem) continue
        const perBox = Math.max(1, Number(row.containedAmount || 0))
        const extraBoxes = Math.min(Math.max(0, Number(row.shulkerAmount || 0)), Math.ceil(remaining / perBox))
        if (extraBoxes <= 0) continue
        boxesRemaining += extraBoxes
        console.warn(`[shulker-extract] 计划源盒 ${sourceKey}（${sourceItem.displayName || sourceKey}）在木桶记录中无实物，回退改用 ${fallbackKey}（${fallbackItem.displayName || fallbackKey}）`)
        this.trace('decision', 'shulker_source_fallback', {
          from: { key: sourceKey, keyTail: shortKey(sourceKey) },
          to: { key: fallbackKey, keyTail: shortKey(fallbackKey), name: fallbackItem.displayName || fallbackKey },
          extraBoxes,
          perBox,
          decision: `源盒记录无实物，改用同内容盒子（短码 ${shortKey(fallbackKey)}）×${extraBoxes} 继续取`
        })
        await extractFromSource(fallbackKey, fallbackItem)
      }
    }
    if (needsFallback && plannedGroupCount === 0) this.reportMissingSourceBoxRecord(allocation, sourceItem)

    this.trace('result', 'shulker_extract_result', {
      item: targetItem.displayName || allocation.itemKey,
      withdrawn: withdrawn.reduce((sum, item) => sum + Number(item.amount || 0), 0),
      missing: Math.max(0, remaining),
      inventoryFull,
      decision: remaining > 0
        ? (inventoryFull
            ? `背包已满，仍有 ${remaining} 个装不下，按背包已满计入缺失（不修账）`
            : `盒装取货结束，仍有 ${remaining} 个没取到`)
        : '盒装取货结束，数量已取够'
    })

    return {
      withdrawn: this.mergeItems(withdrawn),
      missing: remaining > 0
        ? [{ ...targetItem, amount: remaining, ...(inventoryFull ? { inventoryFull: true } : {}) }]
        : []
    }
  }

  syncShulkerBoxContents (item) {
    try {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (!this.catalog.isShulkerBox(normalized.itemId)) return
      this.db.upsertItem(normalized)
    } catch (error) {
      this.debug(`sync shulker contents failed: ${error?.message || error}`)
    }
  }

  // 账本显示所有者拥有某 key 的潜影盒，但木桶位置记录里一个都没有（典型：盒子被人工移动）。
  // 记一条库存异常（同一所有者+盒子 key 只记一条 open），供管理员在 Web 管理页看到并择机 !同步 对账。
  reportMissingSourceBoxRecord (allocation, sourceItem) {
    try {
      if (typeof this.db.addInventoryMismatch !== 'function' || typeof this.db.getBalance !== 'function') return
      const balance = Number(this.db.getBalance(allocation.ownerUuid, sourceItem.itemKey) || 0)
      if (balance <= 0) return
      if (typeof this.db.hasOpenInventoryMismatch === 'function' &&
          this.db.hasOpenInventoryMismatch(allocation.ownerUuid, sourceItem.itemKey)) return
      this.db.addInventoryMismatch(
        'missing',
        allocation.ownerUuid,
        allocation.ownerUsername || '',
        sourceItem,
        balance,
        '取货时发现：账本显示该潜影盒有库存，但木桶位置记录中没有任何实物（可能被人工移动或记录漂移）；系统已自动改用其他盒子取货。请择机执行 !同步 对账。'
      )
      console.warn(`[shulker-extract] 账本有 ${balance} 个 ${sourceItem.displayName || sourceItem.itemKey}（${sourceItem.itemKey}）但木桶记录中无实物，已记入库存异常。`)
    } catch (error) {
      this.debug(`report missing source box failed: ${error?.message || error}`)
    }
  }

  async takeOneShulkerFromChest (chest, itemKey, preferredSlots = [], { lease = false, ownerUuid = '', allowedSlots = null } = {}) {
    let container
    const foreignSlotCheck = slot => slot < container?.inventoryStart && this.isSlotLeasedByOther(chest.chestId, slot)
    const confirmed = this.withdrawWindowClicker('shulker_take', foreignSlotCheck)
    // Keep the source slot and its ownership stable through take, close and rollback.
    if ((lease || confirmed) && this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner) {
      return this.withBarrelLeases([chest.chestId], () => this.takeOneShulkerFromChest(chest, itemKey, preferredSlots,
        { lease: true, ownerUuid, allowedSlots }))
    }
    const takeContext = { cause: 'withdraw', takeKeys: [itemKey] }
    let sourceBoxTake
    let pendingMarked = false
    let sourceSlot
    let destinationSlot
    let chestRefreshed = false
    let legacyClosed = false
    let moved = 0
    let baseline
    let attempt
    let confirmation
    const beforePlayer = () => this.bot.inventory?.slots?.slice(9, 45) || []
    const matches = item => item?.count === 1 && this.catalog.fromPrismarineItem(item).itemKey === itemKey
    const startingAt = Date.now()
    // Only the pre-click path may reopen. Post-click recovery must resolve
    // its pending ledger entry without ever issuing another take.
    let reopened = false
    const openSource = async () => {
      try {
        return await this.openVerifiedShulkerBarrel(chest)
      } catch (error) {
        if (!confirmed || reopened || !error.containerSnapshot?.canReopen || this.bot.currentWindow ||
            this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner) throw error
        this.assertConnectionHealthy()
        const offhand = this.withdrawStackSignature(this.bot.inventory.slots[45])
        await this.readWithdrawPlayerMenu(confirmed)
        if (this.withdrawStackSignature(this.bot.inventory.slots[45]) !== offhand ||
            this.warehouseState.barrelLeases.get(chest.chestId) !== this.leaseOwner) throw error
        this.assertConnectionHealthy()
        reopened = true
        this.trace('open', 'shulker_source_snapshot_retry', {
          chest: this.describeChest(chest), containerSnapshot: error.containerSnapshot
        })
        return this.openVerifiedShulkerBarrel(chest, this.withdrawPlayerSignatures())
      }
    }
    try {
      if (confirmed) {
        const opened = await openSource()
        container = opened.container
        baseline = opened.playerSlots
      } else {
        container = await this.openContainerAt(chest)
      }
      if (!this.containerContentItems(container).length) {
        // An empty-looking window still gets the existing independent reread.
        this.closeContainerQuietly(container)
        container = null
        if (!confirmed) await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
        const opened = await openSource()
        container = opened.container
        if (confirmed) baseline = opened.playerSlots
      }

      const owners = this.db.listSlotOwners?.(chest.chestId)
      const allowed = new Set(this.containerContentItems(container)
        .filter(item => matches(item) &&
          (allowedSlots ? allowedSlots.has(item.slot) : !this.hasForeignWithdrawSourceReservation(chest.chestId, item.slot)) &&
          (!ownerUuid || !owners || owners.get(item.slot) === ownerUuid))
        .map(item => item.slot))
      this.trace('open', 'shulker_source_barrel_open', {
        chest: this.describeChest(chest),
        sourceBox: { key: itemKey, keyTail: shortKey(itemKey) },
        availableBoxes: this.countContainerItem(container, itemKey),
        contents: this.snapshotContainerContents(container),
        decision: allowed.size ? `木桶内有 ${allowed.size} 个本单可取的源盒` : '木桶内没有本单可取的源盒'
      })
      if (!allowed.size) {
        this.refreshChestSnapshot(chest, container, takeContext)
        return null
      }
      sourceSlot = preferredSlots.find(slot => allowed.has(slot)) ?? Math.min(...allowed)
      if (lease || confirmed) {
        this.leaseBarrelSlots(chest.chestId, [sourceSlot])
        this.trace('take', 'shulker_barrel_slots_leased', {
          chest: this.describeChest(chest), sourceBox: { keyTail: shortKey(itemKey) }, slots: [sourceSlot]
        })
      }
      const occupied = new Set()
      const staleBotOnlySlots = []
      const containerOnlySlots = []
      const botPlayer = beforePlayer()
      if (!baseline) baseline = Array.from({ length: 36 }, (_, index) =>
        container.slots?.[container.inventoryStart + index] || null)
      for (let index = 0; index < baseline.length; index++) {
        const item = baseline[index]
        const old = botPlayer[index]
        const slot = index + 9
        if (item) occupied.add(slot)
        if (old && !item) staleBotOnlySlots.push(this.shulkerSlotDiagnostic(old, slot, occupied))
        if (item && !old) containerOnlySlots.push(this.shulkerSlotDiagnostic(item, slot, occupied))
      }
      const clickMode = confirmed ? 'confirmed' : 'raw'
      attempt = {
        chest: this.describeChest(chest), sourceSlot, sourceKeyTail: shortKey(itemKey), clickMode,
        occupiedSlots: [...occupied], staleBotOnlySlots, containerOnlySlots
      }
      this.trace('take', 'shulker_take_box_baseline', attempt)

      if (confirmed) {
        if (occupied.size === 36) throw new Error(`机器人背包已满，没有空槽从 ${this.describeChest(chest)} 取潜影盒。`)
        this.assertConnectionHealthy()
        const sourceItem = container.slots[sourceSlot]
        if (!matches(sourceItem) || this.isSlotLeasedByOther(chest.chestId, sourceSlot)) {
          throw new Error('源潜影盒的原槽位已改变，请重新核对木桶。')
        }
        sourceBoxTake = {
          slot: sourceSlot, itemKey, ownerUuid: ownerUuid || owners?.get(sourceSlot) || this.db.momoOwner || this.config.momoOwner,
          boxSignature: this.withdrawStackSignature(sourceItem),
          playerSlots: baseline.map(item => this.withdrawStackSignature(item))
        }
        this.markSlotLedgerPending(chest.chestId, { ...takeContext, sourceBoxTake })
        pendingMarked = true
        confirmation = await this.moveWholeContainerSlotConfirmed(container, sourceSlot,
          (slot, button, mode, accept) => confirmed(container, slot, button, mode, () => this.assertConnectionHealthy(), accept),
          foreignSlotCheck)
        const windowSlot = confirmation.destinationSlot
        if (!Number.isInteger(windowSlot)) throw new Error('服务端未确认唯一的源盒背包落点。')
        destinationSlot = windowSlot - container.inventoryStart + 9
        moved = 1
        await this.readWithdrawPlayerMenu(confirmed, container)
        const item = this.bot.inventory.slots[destinationSlot]
        const after = this.withdrawPlayerSignatures()
        const expected = [...sourceBoxTake.playerSlots]
        expected[destinationSlot - 9] = sourceBoxTake.boxSignature
        if (!matches(item) || !after.every((signature, index) => signature === expected[index])) {
          throw new Error('关窗后服务端背包与取盒落点不一致。')
        }
        const takes = [{ slot: sourceSlot, ownerUuid: sourceBoxTake.ownerUuid, itemKey, amount: 1 }]
        this.refreshChestSnapshot(chest, container, { ...takeContext, takes }, confirmation.slots)
        chestRefreshed = true
        this.trace('take', 'shulker_take_box_confirmed', {
          ...attempt, destinationSlot, windowSlot, stateId: confirmation.stateId, elapsedMs: Date.now() - startingAt
        })
        return item
      }

      moved = await this.withdrawTrackedSlots(chest.chestId, takeContext, ownerUuid, container, itemKey, 1, [sourceSlot], {
        allowedSlots: new Set([sourceSlot]),
        ...(lease ? { foreignSlotCheck } : {})
      })
      await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
      const arrivals = this.windowItemsInRange(container, container.inventoryStart, container.inventoryStart + 36)
        .filter(item => matches(item) && !occupied.has(item.slot - container.inventoryStart + 9))
      if (arrivals.length === 1) destinationSlot = arrivals[0].slot - container.inventoryStart + 9
      this.closeContainerQuietly(container)
      legacyClosed = true
      const item = moved === 1 && Number.isInteger(destinationSlot)
        ? await this.waitForInventoryItemByKey(itemKey, destinationSlot) : null
      if (!item) {
        if (moved !== 1 && this.inventoryFreeCapacityForItem(itemKey) < 1) {
          throw new Error(`机器人背包已满，没有空槽从 ${this.describeChest(chest)} 取潜影盒。`)
        }
        throw Object.assign(new Error('取源潜影盒后未找到唯一的背包落点，已保留木桶待核对。'),
          { uncertainTransfer: true, withdrawalUnresolved: true })
      }
      this.refreshChestSnapshot(chest, container, takeContext)
      chestRefreshed = true
      return item
    } catch (error) {
      if (reopened && sourceSlot === undefined && !pendingMarked && error.containerSnapshot?.canReopen &&
          !this.bot.currentWindow) error.code = 'SHULKER_OPEN_UNCONFIRMED'
      const occupied = new Set(baseline?.flatMap((item, index) => item ? [index + 9] : []) || [])
      const diagnostic = {
        chest: this.describeChest(chest), sourceSlot, sourceKeyTail: shortKey(itemKey), destinationSlot,
        clickMode: confirmed ? 'confirmed' : 'raw', moved, chestRefreshed,
        ...(error.containerSnapshot && { containerSnapshot: error.containerSnapshot }),
        timeoutMs: confirmed ? Number(this.config.craft?.confirmTimeoutMs) || 5000 : Number(this.config.timing?.inventoryUpdateTimeoutMs) || 2000,
        confirmation: error.windowConfirmation || (confirmation && { stateId: confirmation.stateId, sourceEmpty: !confirmation.slots[sourceSlot] }),
        staleBotOnlySlots: attempt?.staleBotOnlySlots || [], containerOnlySlots: attempt?.containerOnlySlots || [],
        occupiedSlots: [...occupied], message: error.message, elapsedMs: Date.now() - startingAt
      }
      const recordInventory = serverInventoryConfirmed => {
        const boxes = (this.bot.inventory?.items?.() || []).filter(item => item.name?.endsWith('shulker_box') || matches(item))
        diagnostic.serverInventoryConfirmed = serverInventoryConfirmed
        diagnostic.exactKeyMatches = boxes.filter(matches).map(item => this.shulkerSlotDiagnostic(item, item.slot, occupied))
        diagnostic.allShulkersInInventory = boxes.map(item => this.shulkerSlotDiagnostic(item, item.slot, occupied))
      }
      recordInventory(false)
      if (pendingMarked && !chestRefreshed) {
        error.uncertainTransfer = true
        try {
          await this.recoverPendingShulkerTake(chest, sourceBoxTake, confirmed, container, recordInventory)
        } catch (cause) {
          error.withdrawalUnresolved = true
          error.message += ` 源盒待核对，已保留原桶和背包记录。${cause.message}`
          this.trace('error', 'shulker_take_box_recovery_failed', {
            chest: this.describeChest(chest), sourceSlot, sourceKeyTail: shortKey(itemKey), message: cause.message
          })
        }
      }
      this.trace('error', 'shulker_take_box_failed', diagnostic)
      throw error
    } finally {
      if (!legacyClosed && (this.bot.currentWindow === container || (!confirmed && this.bot.currentWindow === undefined))) {
        this.closeContainerQuietly(container)
      }
      if (lease || confirmed) this.releaseBarrelSlots(chest.chestId)
    }
  }

  withdrawWindowClicker (contextLabel, toleratedSlot) {
    return createConfirmedWindowClicker(this.bot, this.catalog, this.config,
      (event, details) => this.trace('take', event, details), {
        allowContainer: true, resyncInvalidatedConfirmation: true, contextLabel, markRecoveryRequired: false, toleratedSlot
      })
  }

  async readWithdrawPlayerMenu (click, container = null) {
    const open = this.bot.currentWindow
    if (open && open !== container) throw new Error('另一个容器仍打开，无法安全核对背包。')
    const clean = open ? await click.close(open) : (await click.reread(this.bot.inventory)).clean
    if (!clean || this.bot.currentWindow) {
      this.bot.playerMenuNeedsReread = true
      throw new Error('服务端未确认关窗后的背包和空光标。')
    }
  }

  async ensureWithdrawPlayerMenuFresh () {
    if (!this.bot.playerMenuNeedsReread) return
    const click = this.withdrawWindowClicker('barrel_withdraw')
    if (!click) throw new Error('协议无法复核被动关窗后的背包，请重新连接。')
    await this.readWithdrawPlayerMenu(click)
  }

  withdrawStackSignature (item) {
    return item ? createHash('sha256').update(`${item.count}:${physicalStackKey(item, this.catalog)}`).digest('hex') : null
  }

  withdrawPlayerSignatures (slots = this.bot.inventory.slots.slice(9, 45)) {
    return slots.map(item => this.withdrawStackSignature(item))
  }

  shulkerSlotDiagnostic (item, slot, occupied) {
    const normalized = this.catalog.fromPrismarineItem(item)
    return { slot, itemId: normalized.itemId, keyTail: shortKey(normalized.itemKey), count: item.count, inOccupied: occupied.has(slot) }
  }

  async openVerifiedShulkerBarrel (chest, rereadPlayer = null) {
    let opened
    try {
      opened = await openServerContainer(this, chest, this.catalog, this.bot, { validateOffhand: true, captureOpening: true })
    } catch (error) {
      // Closing a rejected window can copy stale slots into bot.inventory.
      // Never base residual ownership or the return receipt on that mirror.
      this.bot.playerMenuNeedsReread = true
      throw error
    }
    const { container, chestSlots, playerSlots } = opened
    if (!this.sameCraftChestSlots(chestSlots, this.containerContentItems(container).map(item => ({
      ...this.catalog.fromPrismarineItem(item), slot: item.slot, amount: item.count
    }))) || !this.withdrawPlayerSignatures(playerSlots).every((signature, index) =>
      signature === this.withdrawStackSignature(container.slots[container.inventoryStart + index]) &&
      (!rereadPlayer || signature === rereadPlayer[index]))) {
      this.bot.playerMenuNeedsReread = true
      this.closeContainerQuietly(container)
      throw new Error('取盒重读与服务端木桶或背包快照不一致，已保留原记录。')
    }
    // The opening packet proves an empty cursor even when Mineflayer retained a local one.
    container.selectedItem = null
    return opened
  }

  async recoverPendingShulkerTake (chest, take, click, previousWindow = null, onPlayerRead = null) {
    this.assertConnectionHealthy()
    await this.readWithdrawPlayerMenu(click, previousWindow)
    onPlayerRead?.(true)
    const player = this.withdrawPlayerSignatures()
    const changed = player.flatMap((signature, index) => signature === take.playerSlots[index] ? [] : [index])
    let window
    try {
      const opened = await this.openVerifiedShulkerBarrel(chest)
      window = opened.container
      if (take.slot >= window.inventoryStart) throw new Error('待核对的源盒槽位超出木桶范围。')
      if (!this.withdrawPlayerSignatures(opened.playerSlots).every((signature, index) => signature === player[index])) {
        throw new Error('重开木桶时服务端背包再次发生变化。')
      }
      const source = this.withdrawStackSignature(window.slots[take.slot])
      const context = { cause: 'withdraw', takeKeys: [take.itemKey] }
      let result
      if (source === take.boxSignature && changed.length === 0) {
        const barrelSlots = window.slots.slice()
        await this.readWithdrawPlayerMenu(click, window)
        if (!this.withdrawPlayerSignatures().every((signature, index) => signature === take.playerSlots[index])) {
          throw new Error('重读源桶后服务端背包发生变化。')
        }
        this.refreshChestSnapshot(chest, window, context, barrelSlots)
        result = 'source_unchanged'
      } else if (!source && changed.length === 1 && take.playerSlots[changed[0]] === null &&
          player[changed[0]] === take.boxSignature &&
          (!this.db.listSlotOwners || this.db.listSlotOwners(chest.chestId).get(take.slot) === take.ownerUuid)) {
        const dest = window.inventoryStart + changed[0]
        const check = () => this.assertConnectionHealthy()
        await click(window, dest, 0, 0, check)
        const returned = await click(window, take.slot, 0, 0, check)
        await this.readWithdrawPlayerMenu(click, window)
        if (!this.withdrawPlayerSignatures().every((signature, index) => signature === take.playerSlots[index])) {
          throw new Error('放回源桶后，服务端背包与取盒前不一致。')
        }
        this.refreshChestSnapshot(chest, window, context, returned.slots)
        result = 'source_returned'
      } else {
        throw new Error('源槽位与背包的变化无法唯一对应原源盒。')
      }
      this.trace('take', 'shulker_take_box_recovered', {
        chest: this.describeChest(chest), sourceSlot: take.slot, sourceKeyTail: shortKey(take.itemKey), result
      })
    } finally {
      if (window && this.bot.currentWindow === window) this.closeContainerQuietly(window)
    }
  }

  async returnShulkerToChest (chest, item, { lease = false, ownerUuid = '' } = {}) {
    if (!item) throw new Error('机器人背包中找不到待放回的潜影盒。')
    const normalized = this.catalog.fromPrismarineItem(item)
    if (!this.catalog.isShulkerBox(normalized.itemId)) throw new Error(`待放回物品不是潜影盒：${normalized.displayName}`)
    if (lease) {
      // The destination of a returned box is chosen only after opening. Keep
      // this short read/return section exclusive. A peer's unknown transfer
      // must be recovered by that peer, preserving movement attribution.
      await this.waitBarrelSlotsFree(chest.chestId)
      return this.withBarrelLeases([chest.chestId], async () => {
        return this.returnShulkerToChest(chest, item, { ownerUuid })
      })
    }
    // 盒子放回桶里落地即入账：格子账把这只（拆完后指纹变了的）盒子记回原主人名下
    const returnContext = { cause: 'return', owner: String(ownerUuid || this.config.momoOwner || '') }

    this.trace('return', 'shulker_return_start', {
      chest: this.describeChest(chest),
      box: { key: normalized.itemKey, keyTail: shortKey(normalized.itemKey), name: normalized.displayName || normalized.itemId },
      boxContents: this.snapshotShulkerContents(normalized),
      decision: `把盒子（短码 ${shortKey(normalized.itemKey)}）放回 ${this.describeChest(chest)}`
    })
    // Caller-held barrel leases cover the full return; non-leased callers keep
    // the existing per-slot ownership checks in tryDepositOwnedInto.
    const settleMs = Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250))
    let container
    try {
      container = await this.openContainerAt(chest)
      // 复核放回结果要和点击前的同指纹盒数量比较；读不到容器内容的窗口不记基线。
      const countable = Array.isArray(container?.slots) || typeof container?.containerItems === 'function' ||
        typeof container?.items === 'function'
      const before = countable ? this.countContainerItem(container, normalized.itemKey) : null
      // 桶里有别人的同款盒子时走定落点，免得 shift-click 把这只盒子并进别人的格子
      this.markSlotLedgerPending(chest.chestId, returnContext)
      let moved = await this.tryDepositOwnedInto(container, item, chest.chestId, ownerUuid)
      if (moved <= 0) {
        moved = await this.waitForInventorySlotDecrease(item.slot, normalized.itemId, item.count, {
          intervalMs: 50,
          timeoutMs: Math.max(500, Number(this.config.timing?.inventoryUpdateTimeoutMs || 2000))
        })
      }
      await sleep(settleMs)
      this.refreshChestSnapshot(chest, container, returnContext)
      if (moved !== 1) {
        // 木桶窗口开着时背包视图不会更新，关窗那一刻才与服务器同步，所以上面按背包
        // 判断的兜底看不到迟到的回包。关窗后盒子已经不在背包里，说明点击其实生效了，
        // 只是窗口内没等到确认：重开木桶按实物确认并刷新桶记录，不再当放回失败。
        this.closeContainerQuietly(container)
        container = null
        await sleep(settleMs)
        let landed = false
        if (!this.findInventoryItemByKey(normalized.itemKey)) {
          try {
            container = await this.openContainerAt(chest)
            landed = before !== null &&
              this.countContainerItem(container, normalized.itemKey) >= before + Number(item.count || 1)
            this.refreshChestSnapshot(chest, container, returnContext)
          } catch (error) {
            // 复核只是给放回结果多一次机会；复核自己出错时仍按放回失败处理，报错不变。
            this.trace('error', 'shulker_return_recheck_failed', {
              chest: this.describeChest(chest),
              box: { keyTail: shortKey(normalized.itemKey) },
              message: error?.message || String(error),
              decision: '关窗后重开木桶复核放回结果时出错，按放回失败处理'
            })
          }
        }
        if (landed) {
          this.trace('return', 'shulker_return_confirmed_after_close', {
            chest: this.describeChest(chest),
            box: { keyTail: shortKey(normalized.itemKey) },
            decision: '窗口内没等到放回确认，关窗同步背包后盒子已不在背包，重开木桶确认盒子已在桶内'
          })
          return normalized
        }
        this.trace('error', 'shulker_return_failed', {
          chest: this.describeChest(chest),
          box: { keyTail: shortKey(normalized.itemKey) },
          moved,
          decision: '放回点击未确认成功，盒子可能还在背包'
        })
        throw new Error(`放回 ${this.describeChest(chest)} 失败，实际放入 ${moved} 个潜影盒。`)
      }
      this.trace('return', 'shulker_return_done', {
        chest: this.describeChest(chest),
        box: { keyTail: shortKey(normalized.itemKey) },
        decision: '盒子已放回木桶（放回后的桶内内容见同 traceId 的 chest_record_refresh 事件）'
      })
      return normalized
    } finally {
      this.closeContainerQuietly(container)
      await sleep(settleMs)
    }
  }

  findInventoryItemByKey (itemKey) {
    return this.bot.inventory.items().find(item => this.catalog.fromPrismarineItem(item).itemKey === itemKey) || null
  }

  async waitForInventoryItemByKey (itemKey, slot) {
    const timeout = Math.max(500, Number(this.config.timing?.inventoryUpdateTimeoutMs ?? 2000))
    const deadline = Date.now() + timeout
    const findNew = () => this.bot.inventory.items().find(item => item.slot === slot &&
      item.count === 1 && this.catalog.fromPrismarineItem(item).itemKey === itemKey) || null
    while (Date.now() < deadline) {
      const item = findNew()
      if (item) return item
      await sleep(50)
    }
    return findNew()
  }

  async waitForInventorySlotDecrease (slot, itemId, before, options = {}) {
    if (!Number.isInteger(slot)) return 0
    const timeoutMs = Math.max(0, Number(options.timeoutMs ?? this.config.timing?.inventoryUpdateTimeoutMs ?? 2000))
    const intervalMs = Math.max(10, Number(options.intervalMs ?? 50))
    const startingCount = Math.max(0, Number(before || 0))
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      const current = this.bot.inventory.items().find(entry => entry.slot === slot) || null
      if (!current) return startingCount
      const normalized = this.catalog.fromPrismarineItem(current)
      if (normalized.itemId !== itemId) return startingCount
      const moved = Math.max(0, startingCount - Number(current.count || 0))
      if (moved > 0) return moved
      await sleep(intervalMs)
    }
    return 0
  }

  findAnyInventoryShulker () {
    return this.bot.inventory.items().find(item => {
      const normalized = this.catalog.fromPrismarineItem(item)
      return this.catalog.isShulkerBox(normalized.itemId)
    }) || null
  }

  findInventoryShulkerAt (slot, itemId) {
    if (!Number.isInteger(slot)) return null
    const item = this.bot.inventory.items().find(item => item.slot === slot)
    return item?.count === 1 && this.catalog.fromPrismarineItem(item).itemId === itemId ? item : null
  }

  async waitForChangedShulkerItem (oldItemKey, itemId, sourceSlot, targetItemKey = '', expectedTargetAmount = null, oldBox = null) {
    const timeoutMs = Math.max(500, Number(this.config.timing?.inventoryUpdateTimeoutMs || 2000))
    const deadline = Date.now() + timeoutMs
    let receivedChange = false
    let contentError = null
    while (Date.now() < deadline) {
      const item = this.findInventoryShulkerAt(sourceSlot, itemId)
      if (item && this.catalog.fromPrismarineItem(item).itemKey !== oldItemKey) {
        receivedChange = true
        if (!targetItemKey || expectedTargetAmount === null) return item
        const normalized = this.catalog.fromPrismarineItem(item)
        const amount = this.catalog.extractShulkerContents(normalized)
          .filter(entry => entry.item.itemKey === targetItemKey)
          .reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
        if (amount === expectedTargetAmount) {
          try {
            this.verifyShulkerExtraction(normalized, targetItemKey, expectedTargetAmount, 0, oldBox)
            return item
          } catch (error) {
            // A content-free intermediate update is not the changed mixed box.
            // Keep waiting; the final validation error remains visible on timeout.
            contentError = error
          }
        }
      }
      await sleep(50)
    }
    const item = this.findInventoryShulkerAt(sourceSlot, itemId)
    if (contentError) throw contentError
    if (item && (receivedChange || this.catalog.fromPrismarineItem(item).itemKey !== oldItemKey)) return item
    throw new Error('快捷潜影盒内容已取出，但客户端没有收到盒子内容更新。')
  }

  verifyShulkerExtraction (newBox, targetItemKey, before, moved, oldBox = null) {
    if (!newBox?.itemKey) throw new Error('无法读取变化后的潜影盒指纹。')
    const after = this.catalog.extractShulkerContents(newBox)
      .filter(entry => entry.item.itemKey === targetItemKey)
      .reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
    const expected = Math.max(0, Number(before || 0) - Number(moved || 0))
    if (after !== expected) {
      throw new Error(`潜影盒内容校验失败：目标物品应剩 ${expected} 个，实际索引为 ${after} 个。`)
    }
    if (oldBox) {
      const others = box => new Map(this.catalog.extractShulkerContents(box)
        .filter(entry => entry.item.itemKey !== targetItemKey).map(entry => [entry.item.itemKey, entry.amount]))
      const oldContents = others(oldBox)
      const newContents = others(newBox)
      if (oldContents.size !== newContents.size || [...oldContents].some(([key, amount]) => newContents.get(key) !== amount)) {
        throw new Error('潜影盒内容校验失败：目标物品之外的内容发生变化，等待完整盒子更新。')
      }
    }
  }

  // 快捷开盒手势：光标为空时右键点击背包内的潜影盒（与玩家在物品栏 GUI 里
  // 空手右键盒子相同），由服务器的快捷开盒插件打开盒子窗口；
  // 关闭用 window.close()（即按 E/ESC 的关闭容器包）。
  async openQuickShulkerWindow (expectedItemKey = '', sourceSlot = null) {
    if (this.bot.currentWindow) {
      this.bot.closeWindow(this.bot.currentWindow)
      await sleep(150)
    }
    const findBox = () => sourceSlot === null
      ? (expectedItemKey && this.findInventoryItemByKey(expectedItemKey)) || this.findAnyInventoryShulker()
      : this.bot.inventory.items().find(item => item.slot === sourceSlot && item.count === 1 &&
        this.catalog.fromPrismarineItem(item).itemKey === expectedItemKey)
    await this.clearCursorBeforeClick(sourceSlot, expectedItemKey)
    const box = findBox()
    if (!box) throw new Error('背包中找不到可快捷打开的潜影盒。')
    const normalized = this.catalog.fromPrismarineItem(box)
    this.debug(`quick shulker click ${normalized.displayName || normalized.itemId} key=${normalized.itemKey.slice(-6)} slot=${box.slot}`)

    const timeoutMs = Math.max(500, Number(this.config.timing?.openContainerTimeoutMs || 8000))
    for (let attempt = 1; attempt <= 2; attempt++) {
      if (sourceSlot !== null && !findBox()) throw new Error('源潜影盒已不在原背包槽位。')
      const windowPromise = this.waitForWindowOpen(timeoutMs)
      // 空光标右键背包格：普通点击 mode 0 + 右键 button 1
      await this.bot.clickWindow(box.slot, 1, 0)
      const window = await windowPromise
      if (window) {
        if (!this.isQuickShulkerWindow(window)) {
          try { window.close() } catch {}
          throw new Error(`快捷开盒返回了非潜影盒窗口：type=${window.type || 'unknown'} slots=${window.inventoryStart}`)
        }
        return window
      }
      // 手势没被服务器识别时，右键会把盒子拿到光标上；点回原格放回后重试
      if (attempt < 2) {
        this.trace('decision', 'shulker_click_no_window_return_box', {
          sourceBox: { key: normalized.itemKey, keyTail: shortKey(normalized.itemKey), slot: box.slot },
          attempt,
          decision: '未收到开盒窗口，先核对服务端光标与源盒，再有限重试'
        })
        await this.clearCursorBeforeClick(box.slot, normalized.itemKey)
      }
      if (attempt < 2) await sleep(250)
    }
    throw new Error('在背包内右键潜影盒后，没有收到潜影盒窗口。')
  }

  async clearCursorBeforeClick (sourceSlot = null, expectedItemKey = '') {
    const confirmed = this.withdrawWindowClicker('quick_shulker')
    if (confirmed) {
      const answer = await confirmed.reread(this.bot.inventory)
      if (!answer.responded) {
        const error = new Error('快捷开盒前未收到服务端背包与光标快照，已停止操作。')
        error.uncertainTransfer = true
        throw error
      }
    }
    const cursor = this.bot.inventory?.selectedItem
    if (!cursor) return
    const slots = this.bot.inventory.slots || []
    const restoreSource = Number.isInteger(sourceSlot) && sourceSlot >= 9 && sourceSlot < 45 &&
      !slots[sourceSlot] && cursor.count === 1 && this.catalog.fromPrismarineItem(cursor).itemKey === expectedItemKey
    const emptySlot = restoreSource ? sourceSlot : slots.findIndex((item, slot) => slot >= 9 && slot < 45 && !item)
    if (emptySlot < 0) throw new Error('光标上残留物品且背包没有空位，无法快捷打开潜影盒。')
    this.trace('decision', 'shulker_click_cursor_clear', {
      cursorItem: { name: cursor.name || cursor.itemId || 'unknown', slot: emptySlot },
      decision: '点击盒子前光标不为空，先把光标物品放回背包空格'
    })
    if (confirmed) {
      await confirmed(this.bot.inventory, emptySlot, 0, 0, () => this.assertConnectionHealthy())
    } else {
      await this.bot.clickWindow(emptySlot, 0, 0)
      await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
    }
  }

  // 快捷开盒取物后的 NBT 校验失败，先别急着报错：关闭所有容器，重新打开该盒，
  // 以服务器窗口实物复核盒内数量，并对照拆盒前的背包基线核对到手量；
  // 取多了放回盒内、取少了补取，复核闭合后按真实数量继续；仍对不上账才算确定异常。
  async recoverShulkerExtractionMismatch ({ chest, allocation, sourceKey, sourceItem, sourceSlot, available, planned, inventoryBaseline }) {
    const settleMs = Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250))
    this.trace('decision', 'shulker_verify_mismatch_recover', {
      sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
      available,
      planned,
      decision: '盒内容 NBT 校验失败：关闭所有容器后重新打开该盒，按窗口实物复核'
    })
    try {
      // 1. 关闭所有容器
      if (this.bot.currentWindow) {
        this.bot.closeWindow(this.bot.currentWindow)
        await sleep(settleMs)
      }
      // 2. 找到背包里的盒子（内容可能已变化）并重新打开
      let boxItem = this.findInventoryShulkerAt(sourceSlot, sourceItem.itemId)
      if (!boxItem) {
        // 更新包迟到时盒子可能换了槽位：全背包找同物品的盒子，唯一候选才采纳，
        // 多个候选无法确定哪个是本次的源盒，保持安全失败走 dump 路径。
        const candidates = this.bot.inventory.items().filter(item => item.count === 1 &&
          this.catalog.fromPrismarineItem(item).itemId === sourceItem.itemId)
        if (candidates.length === 1 && Number.isInteger(candidates[0].slot)) {
          boxItem = candidates[0]
          this.trace('decision', 'shulker_recheck_slot_moved', {
            sourceBox: { key: sourceKey, keyTail: shortKey(sourceKey) },
            originalSlot: sourceSlot,
            fallbackSlot: boxItem.slot,
            decision: `原槽位 ${sourceSlot} 没有盒子，但全背包只有一个同物品盒子，改用它复核`
          })
        }
      }
      if (!boxItem) return { resolved: false, reason: '背包中找不到该潜影盒，无法复核' }
      const verifiedSlot = boxItem.slot
      const boxKey = this.catalog.fromPrismarineItem(boxItem).itemKey
      const window = await this.openQuickShulkerWindow(boxKey, verifiedSlot)
      try {
        await sleep(settleMs)
        // 3. 读盒内目标物品：实际取出 = 原有 - 盒内剩余
        const windowAmount = this.countContainerItem(window, allocation.itemKey)
        const actualMoved = Number(available) - windowAmount
        this.trace('open', 'shulker_recheck_window', {
          sourceBox: { key: boxKey, keyTail: shortKey(boxKey) },
          windowAmount,
          available,
          actualMoved,
          planned,
          decision: `重开盒复核：盒内剩 ${windowAmount}，实际取出 ${actualMoved}，本轮计划 ${planned}`
        })
        if (!(actualMoved >= 0 && actualMoved <= available)) {
          return { resolved: false, reason: `重开盒后数量对不上：盒内剩 ${windowAmount}，原记录 ${available}` }
        }
        // 4. 取多了：把多出的放回盒内（整格放回，最终以重读为准）
        if (actualMoved > planned) {
          const returnedBack = await this.returnItemsIntoContainer(window, allocation.itemKey, actualMoved - planned)
          this.trace('return', 'shulker_recheck_return_extra', {
            giveBack: actualMoved - planned,
            returnedBack,
            decision: `实际取出 ${actualMoved} 超过计划 ${planned}，已把多出的 ${returnedBack} 个放回盒内`
          })
        }
        // 5. 背包没到手：从盒内补取差额
        const expectedHold = inventoryBaseline + Math.min(actualMoved, planned)
        const holdNow = this.inventoryCountByItemKey(allocation.itemKey)
        if (holdNow < expectedHold) {
          const shortfall = expectedHold - holdNow
          const windowLeft = this.countContainerItem(window, allocation.itemKey)
          const topUp = Math.min(shortfall, windowLeft)
          if (topUp > 0) {
            const topped = await this.tryWithdrawExactFrom(window, allocation.itemKey, topUp, [], {
              confirmServerClicks: true, requireServerEvidence: Boolean(allocation.reservationContext?.sourceBox),
              quickSourceSlot: window.inventoryStart + verifiedSlot - 9,
              packStacks: Boolean(allocation.reservationContext?.sourceBox)
              // 同上：复核用的盒子窗口只有本 bot 能碰，不传 foreignSlotCheck。
            })
            this.trace('take', 'shulker_recheck_topup', {
              shortfall,
              topUp,
              topped,
              decision: `背包到手量不足（差 ${shortfall}），已从盒内补取 ${topped} 个`
            })
          }
        }
        // 6. 最终对账：盒内剩余、实际取出、背包到手量必须闭合
        const finalWindowAmount = this.countContainerItem(window, allocation.itemKey)
        const finalMoved = Number(available) - finalWindowAmount
        const finalHold = this.inventoryCountByItemKey(allocation.itemKey)
        this.trace('result', 'shulker_recheck_final', {
          sourceBox: { key: boxKey, keyTail: shortKey(boxKey) },
          finalWindowAmount,
          finalMoved,
          finalHold,
          inventoryBaseline,
          planned,
          decision: `复核结束：盒内剩 ${finalWindowAmount}，实际取出 ${finalMoved}，背包 ${inventoryBaseline} → ${finalHold}`
        })
        if (!(finalMoved >= 0 && finalMoved <= available && finalMoved <= planned &&
              finalHold >= inventoryBaseline + finalMoved)) {
          return { resolved: false, reason: `复核后仍对不上账：盒内剩 ${finalWindowAmount}，背包 ${finalHold}（基线 ${inventoryBaseline}）` }
        }
        // 7. 关窗后重读盒子 NBT，与窗口读数一致才认可
        window.close()
        await sleep(settleMs)
        boxItem = this.findInventoryShulkerAt(verifiedSlot, sourceItem.itemId)
        if (!boxItem) return { resolved: false, reason: '复核后背包中找不到该潜影盒' }
        const newBox = this.catalog.fromPrismarineItem(boxItem)
        const nbtAmount = this.catalog.extractShulkerContents(newBox)
          .filter(entry => entry.item.itemKey === allocation.itemKey)
          .reduce((sum, entry) => sum + Number(entry.amount || 0), 0)
        if (nbtAmount !== finalWindowAmount) {
          return { resolved: false, reason: `复核后盒子 NBT 与窗口读数不一致：NBT ${nbtAmount}，窗口 ${finalWindowAmount}` }
        }
        this.verifyShulkerExtraction(newBox, allocation.itemKey, available, finalMoved, sourceItem)
        this.trace('result', 'shulker_recheck_resolved', {
          sourceBox: { key: boxKey, keyTail: shortKey(boxKey) },
          newBox: { key: newBox.itemKey, keyTail: shortKey(newBox.itemKey) },
          moved: finalMoved,
          decision: `复核闭合：本轮实际取出 ${finalMoved} 个，按复核结果继续放回与记账`
        })
        return { resolved: true, moved: finalMoved, boxToReturn: boxItem, newBox }
      } finally {
        try { window.close() } catch {}
        await sleep(settleMs)
      }
    } catch (error) {
      return { resolved: false, reason: `复核流程出错：${error?.message || error}` }
    }
  }

  // 把背包内指定物品放进容器，最多放 maxAmount 个，返回实际放入数
  //（给了 chestId + ownerUuid 时按格子账认主人：桶里有别人的同款物品就用定落点，不并进别人的格子）
  async returnItemsIntoContainer (container, itemKey, maxAmount, { chestId = '', ownerUuid = '' } = {}) {
    let remaining = Math.max(0, Number(maxAmount || 0))
    let returned = 0
    while (remaining > 0) {
      const item = this.bot.inventory.items()
        .find(entry => this.catalog.fromPrismarineItem(entry).itemKey === itemKey)
      if (!item) break
      const movedNow = await this.tryDepositOwnedInto(container, item, chestId, ownerUuid)
      if (movedNow <= 0) break
      returned += movedNow
      remaining -= movedNow
      await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
    }
    return returned
  }

  // 确定异常后的兜底：把背包中的该批目标物品放进木桶空槽位，并刷新桶记录，
  // 让库存记录（含 Web 展示）与实物同步，物品不再滞留在 bot 身上。
  async dumpInventoryItemsToChest (chest, allocation, reason = '', { lease = false } = {}) {
    try {
      const settleMs = Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250))
      // 桶级租约：异常回存也要先等他 bot 放租再登记，关窗后在 finally 放租。
      if (lease) {
        await this.waitBarrelSlotsFree(chest.chestId)
        this.leaseBarrel(chest.chestId)
      }
      let container
      try {
        container = await this.openContainerAt(chest)
      } catch (error) {
        if (lease) this.releaseBarrel(chest.chestId)
        throw error
      }
      try {
        const returnContext = { cause: 'return', owner: String(allocation.ownerUuid || this.config.momoOwner || '') }
        this.markSlotLedgerPending(chest.chestId, returnContext)
        const dumped = await this.returnItemsIntoContainer(container, allocation.itemKey, Infinity, {
          chestId: chest.chestId, ownerUuid: String(allocation.ownerUuid || this.config.momoOwner || '')
        })
        await sleep(settleMs)
        // 回存的物品落地即入账：记到这批物品的主人名下
        this.refreshChestSnapshot(chest, container, { cause: 'return', owner: String(allocation.ownerUuid || this.config.momoOwner || '') })
        this.trace('return', 'shulker_mismatch_dump_to_chest', {
          chest: this.describeChest(chest),
          item: { key: allocation.itemKey, keyTail: shortKey(allocation.itemKey), dumped },
          reason,
          decision: `确认异常：背包中该物品 ${dumped} 个已放进木桶空槽位并刷新库存记录（Web 同步）`
        })
        if (dumped > 0) this.debug(`shulker mismatch dumped ${dumped} ${allocation.itemKey} into chest ${chest.chestId}`)
      } finally {
        this.closeContainerQuietly(container)
        if (lease) this.releaseBarrel(chest.chestId)
        await sleep(settleMs)
      }
    } catch (error) {
      console.warn(`[shulker-recover] 异常物品回存木桶失败：${error?.message || error}`)
      this.trace('error', 'shulker_mismatch_dump_failed', {
        chest: chest?.chestId,
        reason: error?.message || String(error)
      })
    }
  }

  resolvePreparedShulkerRepackFromItem (recovery, item) {
    if (!recovery || recovery.state !== 'prepared') return recovery || null
    if (!item) throw new Error('找不到待恢复的潜影盒。')
    const normalized = this.catalog.fromPrismarineItem(item)
    if (!this.catalog.isShulkerBox(normalized.itemId)) throw new Error('待恢复物品不是潜影盒。')
    if (normalized.itemKey === recovery.oldBoxItemKey) {
      this.db.clearShulkerRepackRecovery(this.botId)
      return null
    }
    const targetItem = recovery.targetItem
    if (!targetItem?.itemKey) throw new Error('重打包恢复记录缺少目标物品。')
    const oldBox = this.db.getItemByKey(recovery.oldBoxItemKey)
    if (!oldBox) throw new Error(`找不到重打包恢复记录中的原潜影盒：${recovery.oldBoxItemKey}`)
    const moved = this.inferPreparedShulkerRepackAmount(recovery, oldBox, normalized)
    return this.db.markShulkerRepackPhysicalChange(
      this.botId,
      { ...normalized, amount: 1 },
      [{ ...targetItem, amount: moved }],
      `${recovery.message || ''}, recovery=inferred, new_box=${normalized.itemKey}`
    )
  }

  inferPreparedShulkerRepackAmount (recovery, oldBox, candidateBox) {
    const targetKey = recovery.targetItem?.itemKey
    const before = Number(recovery.beforeAmount || 0)
    const requested = Number(recovery.requestedAmount || 0)
    if (!targetKey || before <= 0 || requested <= 0) throw new Error('重打包恢复记录不完整。')

    const contentAmounts = box => new Map(this.catalog.extractShulkerContents(box)
      .map(entry => [entry.item.itemKey, Number(entry.amount || 0)]))
    const oldContents = contentAmounts(oldBox)
    const candidateContents = contentAmounts(candidateBox)
    const recordedBefore = Number(oldContents.get(targetKey) || 0)
    if (recordedBefore !== before) {
      throw new Error(`原潜影盒内容与恢复记录不一致：记录 ${before}，物品档案 ${recordedBefore}。`)
    }

    const after = Number(candidateContents.get(targetKey) || 0)
    const moved = before - after
    if (moved <= 0 || moved > requested) {
      throw new Error(`无法从盒内数量推断已取出物品：变化前 ${before}，当前 ${after}，计划最多 ${requested}。`)
    }

    const keys = new Set([...oldContents.keys(), ...candidateContents.keys()])
    keys.delete(targetKey)
    for (const key of keys) {
      if (Number(oldContents.get(key) || 0) !== Number(candidateContents.get(key) || 0)) {
        throw new Error('候选潜影盒除目标物品外还有其他内容变化。')
      }
    }
    return moved
  }

  resolvePreparedShulkerRepackFromInventory () {
    const recovery = this.db.getShulkerRepackRecovery(this.botId)
    if (!recovery || recovery.state !== 'prepared') return recovery || null
    const oldBox = this.db.getItemByKey(recovery.oldBoxItemKey)
    if (!oldBox) throw new Error(`找不到重打包恢复记录中的原潜影盒：${recovery.oldBoxItemKey}`)
    const candidates = this.bot.inventory.items().filter(item => {
      const normalized = this.catalog.fromPrismarineItem(item)
      return normalized.itemId === oldBox.itemId && this.catalog.isShulkerBox(normalized.itemId)
    })
    const unchanged = []
    const validChangedByKey = new Map()
    const rejected = []
    for (const candidate of candidates) {
      const normalized = this.catalog.fromPrismarineItem(candidate)
      if (normalized.itemKey === recovery.oldBoxItemKey) {
        unchanged.push(candidate)
        continue
      }
      try {
        this.inferPreparedShulkerRepackAmount(recovery, oldBox, normalized)
        if (!validChangedByKey.has(normalized.itemKey)) validChangedByKey.set(normalized.itemKey, candidate)
      } catch (error) {
        rejected.push(error.message)
      }
    }

    if (validChangedByKey.size === 1) {
      return this.resolvePreparedShulkerRepackFromItem(recovery, [...validChangedByKey.values()][0])
    }
    if (validChangedByKey.size > 1) {
      throw new Error('机器人背包中有多个可能的重打包潜影盒，无法安全判断；已保留恢复记录并停止后续任务。')
    }
    if (rejected.length) {
      throw new Error(`机器人背包中的同色潜影盒均不符合重打包记录；已保留恢复记录并停止后续任务。${rejected[0]}`)
    }
    if (unchanged.length) return this.resolvePreparedShulkerRepackFromItem(recovery, unchanged[0])
    console.warn(`[shulker-repack-recovery] prepared record is still pending; matching box is not currently in inventory, keeping the record and continuing bot tasks: bot=${this.botId} old=${recovery.oldBoxItemKey}`)
    return null
  }

  waitForWindowOpen (timeoutMs) {
    if (this.bot.currentWindow) return Promise.resolve(this.bot.currentWindow)
    return new Promise(resolve => {
      let timer
      const onOpen = window => {
        clearTimeout(timer)
        resolve(window)
      }
      this.bot.once('windowOpen', onOpen)
      timer = setTimeout(() => {
        this.bot.removeListener('windowOpen', onOpen)
        resolve(null)
      }, timeoutMs)
    })
  }

  isQuickShulkerWindow (window) {
    const type = String(window?.type || '')
    return Number(window?.inventoryStart) === 27 && /(?:^|:)shulker_box$/.test(type)
  }

  async waitForContainerItemCount (container, itemKey, timeoutMs = null) {
    const timeout = Math.max(500, Number(timeoutMs ?? this.config.timing?.inventoryUpdateTimeoutMs ?? 2000))
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const count = this.countContainerItem(container, itemKey)
      if (count > 0) return count
      await sleep(50)
    }
    const count = this.countContainerItem(container, itemKey)
    if (count <= 0) this.debug(`quick shulker target missing key=${itemKey.slice(-6)} contents=${this.containerContentsForDebug(container)}`)
    return count
  }

  containerContentsForDebug (container) {
    const contents = this.containerContentItems(container)
    if (!contents.length) return 'empty'
    return contents.map(item => {
      const normalized = this.catalog.fromPrismarineItem(item)
      return `${normalized.displayName || normalized.itemId} x${item.count} key=${normalized.itemKey.slice(-6)} slot=${item.slot}`
    }).join(', ')
  }

  groupSlotsForWithdrawal (slots) {
    const groups = new Map()
    for (const slot of slots) {
      let group = groups.get(slot.chestId)
      if (!group) {
        group = { chestId: slot.chestId, recordedAmount: 0, slots: [] }
        groups.set(slot.chestId, group)
      }
      group.recordedAmount += slot.amount
      group.slots.push(slot)
    }
    return [...groups.values()]
      .map(group => ({
        ...group,
        slots: group.slots.sort((a, b) => b.amount - a.amount || a.slot - b.slot)
      }))
      .sort((a, b) => b.recordedAmount - a.recordedAmount || a.chestId.localeCompare(b.chestId))
  }

  // 取货开桶顺序：兼顾距离与账面量。
  // 1) 有“整桶记录量 ≥ 剩余需求”的桶时，其中最近的排最前（一趟拿够，少开桶）；
  // 2) 其余桶按 记录量 ÷ (1 + 距离) 择优：近且货多的先去，远而货少的垫后；
  // 3) 拿不到位置或只有一个桶时维持原序。
  // 取货分配的最近邻路线排序：从机器人当前位置出发，每步挑"源桶最近"的分配。
  // 没有槽位记录的分配（搜货模式）排到最后，保持原相对顺序。
  orderAllocationsByRoute (allocations, { firstOnly = false, sourceChestIds = null } = {}) {
    if (!Array.isArray(allocations) || allocations.length < 2) return allocations
    const pos = this.bot?.entity?.position
    if (!pos) return allocations
    const cache = new Map()
    const keyOf = allocation => allocation.withdrawMode === 'shulker_extract' ? allocation.sourceShulkerItemKey : allocation.itemKey
    const chestFor = (allocation, position) => {
      const key = keyOf(allocation)
      if (!key) return null
      const cacheKey = `${allocation.ownerUuid || ''}|${key}|${allocation.sourcePlanId || ''}`
      if (!cache.has(cacheKey)) {
        let slots = this.allocationSourceSlots(allocation, this.db.listSlotsForItemKey(key, allocation.ownerUuid))
        if (sourceChestIds) slots = slots.filter(row => sourceChestIds.has(row.chestId))
        cache.set(cacheKey, this.groupSlotsForWithdrawal(slots))
      }
      const need = allocation.withdrawMode === 'shulker_extract' ? allocation.sourceBoxCount : allocation.amount
      return this.orderChestGroupsForWithdrawal(cache.get(cacheKey), need, position)[0] || null
    }
    const remaining = [...allocations]
    const ordered = []
    let current = pos
    while (remaining.length) {
      let bestIndex = -1
      let bestDist = Infinity
      let nextChest = null
      for (let i = 0; i < remaining.length; i++) {
        const chest = chestFor(remaining[i], current)
        const distance = chest?.approach?.status === 'ready' ? chest.approach.distance : Infinity
        if (distance < bestDist) {
          bestDist = distance
          bestIndex = i
          nextChest = chest
        }
      }
      if (bestIndex < 0) {
        ordered.push(...remaining)
        break
      }
      ordered.push(remaining.splice(bestIndex, 1)[0])
      if (firstOnly) break
      current = nextChest.approach.position
    }
    this.debug(`withdraw route order: ${ordered.map(a => shortKey(keyOf(a))).join(' → ')}`)
    return ordered
  }

  orderChestGroupsForWithdrawal (groups, remainingNeed, position = null) {
    if (!Array.isArray(groups) || !groups.length) return groups
    const fromPosition = position || this.bot?.entity?.position || this.homePosition
    const resolve = this.containerRouteResolver()
    const candidates = groups.map(group => {
      const slot = group.slots[0]
      const chest = { chestId: group.chestId, x: slot?.x, y: slot?.y, z: slot?.z, blockName: slot?.blockName }
      return { ...group, ...chest, approach: resolve(chest, { fromPosition }) }
    })
    const dist = group => group.approach?.status === 'ready' ? group.approach.distance : Infinity
    const need = Number(remainingNeed) > 0 ? Number(remainingNeed) : Infinity
    const byId = (a, b) => a.chestId.localeCompare(b.chestId)
    const enough = candidates.filter(group => Number(group.recordedAmount) >= need)
    const rest = candidates.filter(group => Number(group.recordedAmount) < need)
    enough.sort((a, b) => dist(a) - dist(b) || byId(a, b))
    rest.sort((a, b) =>
      (b.recordedAmount / (1 + dist(b))) - (a.recordedAmount / (1 + dist(a))) || byId(a, b))
    return [...enough, ...rest]
  }

  withdrawAmountExceededError ({ requested, observed, pass = null, context = 'ordinary withdrawal' }) {
    const error = new Error(
      `${context} observed ${observed} items leave the container for a request capped at ${requested}; refusing to credit an over-withdrawal.`
    )
    error.code = 'WITHDRAW_AMOUNT_EXCEEDED'
    error.uncertainTransfer = true
    error.withdrawAmountExceeded = true
    error.requestedMoved = requested
    error.observedMoved = observed
    error.excessMoved = observed - requested
    if (pass !== null) error.pass = pass
    return error
  }

  async withdrawTrackedSlots (chestId, context, ownerUuid, container, itemKey, amount, slots, options) {
    this.markSlotLedgerPending(chestId, context)
    const owners = ownerUuid ? null : this.db.listSlotOwners?.(chestId)
    const onSlotsTaken = receipts => {
      const takes = context.takes ||= []
      for (const { slot, count } of receipts) {
        const owner = ownerUuid || owners?.get(slot)
        if (!owner || !count) continue
        const entry = takes.find(row => row.slot === slot && row.itemKey === itemKey && row.ownerUuid === owner)
        if (entry) entry.amount += count
        else takes.push({ slot, ownerUuid: owner, itemKey, amount: count })
      }
      try {
        this.markSlotLedgerPending(chestId, context)
      } catch (error) {
        error.uncertainTransfer = true
        throw error
      }
    }
    return this.tryWithdrawExactFrom(container, itemKey, amount, slots, { ...options, onSlotsTaken })
  }

  async tryWithdrawExactFrom (container, itemKey, amount, preferredSlots = [], options = {}) {
    let movedTotal = 0
    let remaining = amount
    let uncertainStreak = 0
    const ordinary = !options.requireServerEvidence && !options.packStacks && options.quickSourceSlot === undefined
    const confirmedClick = options.requireServerEvidence || options.confirmServerClicks !== false
      ? createConfirmedWindowClicker(this.bot, this.catalog, this.config,
        (event, details) => this.trace('take', event, details), {
          allowContainer: true,
          resyncInvalidatedConfirmation: true,
          ...(ordinary ? { contextLabel: 'barrel_withdraw', markRecoveryRequired: false, resyncSilentSplit: true } : {}),
          ...(options.quickSourceSlot === undefined ? {} : { quickSourceSlot: options.quickSourceSlot, contextLabel: 'quick_shulker', resyncSilentSplit: true }),
          ...(typeof options.foreignSlotCheck === 'function' ? { toleratedSlot: options.foreignSlotCheck } : {})
        })
      : null
    if (options.requireServerEvidence && !confirmedClick) {
      throw new Error('当前协议无法逐次确认合成拆分点击，已停止取料。')
    }
    const confirmedClickWindow = confirmedClick
      ? (slot, mouseButton, mode, accept) => confirmedClick(container, slot, mouseButton, mode,
        () => this.assertConnectionHealthy(), accept)
      : null
    const fastConfirmed = options.multiItemWithdraw === true && Boolean(confirmedClick) &&
      (container.type?.match(/^minecraft:generic_9x[1-6]$/) ||
        (options.quickSourceSlot !== undefined && container.type === 'minecraft:shulker_box')) &&
      container.inventoryEnd - container.inventoryStart === 36 &&
      container.slots.length === container.inventoryEnd &&
      !options.requireServerEvidence && !options.packStacks
    let allPassesConfirmed = fastConfirmed
    const rawClickWindow = async (slot, mouseButton, mode) => {
      // The helpers skip their own delays when given a click function. Only
      // confirmed clicks can safely do that; quick-box predictions still need
      // the configured interval, including between adjacent source stacks.
      await sleep(Math.max(0, Number(this.config.timing?.containerClickIntervalMs ?? 50)))
      return this.bot.clickWindow(slot, mouseButton, mode)
    }
    const preferredOrder = new Map(preferredSlots.map((slot, index) => [slot, index]))
    const maxPasses = Math.max(1, Number(this.config.timing?.withdrawConfirmPasses ?? 2))
    const maxUncertainRetries = Math.max(0, Number(this.config.timing?.withdrawUncertainRetries ?? 2))
    const foreignCheck = typeof options.foreignSlotCheck === 'function' ? options.foreignSlotCheck : null
    // 格子账下只从指定的格子拿（options.allowedSlots：这位主人自己的格子，或按无着账动用的 momo 格子）。
    const allowedSlots = options.allowedSlots instanceof Set ? options.allowedSlots : null
    const slotLimits = options.slotLimits instanceof Map ? new Map(options.slotLimits) : null
    const limitFor = slot => slotLimits ? Math.max(0, slotLimits.get(slot) || 0) : Infinity
    // 轮末净减量只数"自己的格子"：他 bot 任务占用的格子（可能与本 bot 取同一种
    // 物品）变化归占用方对账，不能计入本轮减量（否则他 bot 的取出会被误记成
    // 本 bot 超领/多记）。排除集在轮首冻结、轮末原样使用，防占用中途解除造成
    // 两次计数口径漂移。无占用时退化为整桶计数。
    const snapshotOwnCount = frozenExcluded => {
      const excluded = new Set(frozenExcluded || [])
      let total = 0
      for (const entry of this.containerContentItems(container)) {
        const foreign = excluded.has(entry.slot) || (!frozenExcluded && foreignCheck && foreignCheck(entry.slot))
        if (foreign) {
          excluded.add(entry.slot)
          continue
        }
        if (this.catalog.fromPrismarineItem(entry).itemKey === itemKey && (!allowedSlots || allowedSlots.has(entry.slot))) {
          total += Number(entry.count || 0)
        }
      }
      return { total, excluded }
    }

    // 整批点击、末端一次确认：点击期间不等服务器逐条确认，
    // 少拿的数量在下一轮补取，避免逐次等待拖慢整批取货。
    for (let pass = 0; pass < maxPasses && remaining > 0; pass++) {
      const ownBefore = snapshotOwnCount(null)
      const containerBefore = ownBefore.total
      const expectedTake = Math.min(remaining, containerBefore)
      if (expectedTake <= 0) break

      let planned = 0
      // 整组并发段：计划量能整组收下的槽（整槽数量 <= 剩余计划量），
      // shift-click 一次性全点。整组 = 拿整槽恰好等于计划量，物理上不可
      // 能多领；被拒/吞包的组留在桶里，差额由下方逐槽循环补取（少取无
      // 损失）。shift-click 不碰光标可安全并发；确认点击只服务拆分与
      // 整组补取（整组补取同样走单次 shift-click），不再关掉并发段；
      // craft 证据/装盒路径保持逐次确认不走并发。权威计数以轮末本 bot
      // 自有格子的净减量为准（不双计，他 bot 占用格不计数）。
      if (!fastConfirmed && !options.requireServerEvidence && !options.packStacks && !slotLimits) {
        const sortedSlots = this.containerContentItems(container)
          .filter(entry => this.catalog.fromPrismarineItem(entry).itemKey === itemKey && (!allowedSlots || allowedSlots.has(entry.slot)))
          .filter(entry => !ownBefore.excluded.has(entry.slot))
          .sort((a, b) => {
            const ao = preferredOrder.has(a.slot) ? preferredOrder.get(a.slot) : Number.MAX_SAFE_INTEGER
            const bo = preferredOrder.has(b.slot) ? preferredOrder.get(b.slot) : Number.MAX_SAFE_INTEGER
            return ao - bo || b.count - a.count || a.slot - b.slot
          })
        const wholeGroups = []
        let scouted = 0
        for (const entry of sortedSlots) {
          if (entry.count > expectedTake - scouted) break
          wholeGroups.push({ slot: entry.slot, count: entry.count })
          scouted += entry.count
          if (scouted >= expectedTake) break
        }
        if (wholeGroups.length >= 2) {
          const total = wholeGroups.reduce((sum, group) => sum + group.count, 0)
          const clickTimeoutMs = Math.max(500, Number(this.config.timing?.withdrawParallelClickTimeoutMs ?? 2000))
          // 基线必须在点击前取：点击后物品已到账，基线含新物品会让末端
          // 核对永远等不到增量（误报 0），触发逐槽重复搬运导致超领。
          const inventoryBaseline = this.hasInventoryItems() ? this.inventoryCountByItemKey(itemKey) : 0
          const windowInventoryBaseline = this.hasWindowItems(container)
            ? this.windowInventoryCountByItemKey(container, itemKey)
            : 0
          await Promise.all(wholeGroups.map(group => Promise.race([
            this.bot.clickWindow(group.slot, 0, 1).catch(error => {
              this.debug(`parallel withdraw slot ${group.slot} rejected: ${error?.message || error}`)
              return null
            }),
            sleep(clickTimeoutMs).then(() => null)
          ])))
          const confirmed = await this.waitForInventoryTransfer(
            container,
            itemKey,
            inventoryBaseline,
            windowInventoryBaseline,
            total
          )
          if (options.onSlotsTaken && confirmed > 0) {
            const emptied = wholeGroups.filter(group => !container.slots[group.slot])
            if (emptied.reduce((sum, group) => sum + group.count, 0) === confirmed) {
              options.onSlotsTaken(emptied)
            }
          }
          this.trace('take', 'parallel_whole_groups', {
            pass: pass + 1,
            slots: wholeGroups.map(group => group.slot),
            planned: total,
            confirmed,
            decision: `整组并发取货：${wholeGroups.length} 槽计划 ${total} 个，到账 ${confirmed} 个${confirmed < total ? '，差额转入逐槽补取' : ''}`
          })
          this.debug(`withdrew ${confirmed}/${total} in one parallel whole-group batch (${wholeGroups.length} slots)`)
          // 已并发取走的组会从窗口消失，逐槽循环重挑时自然跳过；点击挂
          // 起但实际到账的组由重挑（组已消失）兜住，不会双拿。
          planned = Math.min(expectedTake, Math.max(planned, confirmed))
        }
      }
      while (planned < expectedTake) {
        const item = this.containerContentItems(container)
          .filter(entry => {
            const normalized = this.catalog.fromPrismarineItem(entry)
            return normalized.itemKey === itemKey && !ownBefore.excluded.has(entry.slot) && limitFor(entry.slot) > 0 &&
              (!allowedSlots || allowedSlots.has(entry.slot))
          })
          .sort((a, b) => {
            const ao = preferredOrder.has(a.slot) ? preferredOrder.get(a.slot) : Number.MAX_SAFE_INTEGER
            const bo = preferredOrder.has(b.slot) ? preferredOrder.get(b.slot) : Number.MAX_SAFE_INTEGER
            return ao - bo || b.count - a.count || a.slot - b.slot
          })[0]
        if (!item) break

        // mineflayer 会在点击后回写 item.slot（移动到窗口背包区），先快照真实来源槽位供日志使用。
        const sourceSlot = item.slot
        const sourceCount = item.count
        let take = Math.min(item.count, expectedTake - planned, limitFor(sourceSlot))
        // Craft batches budget fully packed inputs. Fill existing headroom
        // before opening another slot, even when the source does not fit whole.
        if (options.requireServerEvidence || options.packStacks) {
          const mergeSlot = this.windowMergeSlotForItem(container, itemKey, 1, item)
          if (mergeSlot !== null) {
            const target = container.slots[mergeSlot]
            const stackSize = target.stackSize || this.catalog.getStackSize(`minecraft:${target.name}`)
            take = Math.min(take, stackSize - target.count)
          }
        }
        this.trace('take', 'slot_take_plan', {
          pass: pass + 1,
          slot: sourceSlot,
          slotCount: item.count,
          take,
          mode: take >= item.count ? 'whole_stack' : 'split_stack',
          keyTail: shortKey(itemKey),
          preferred: preferredOrder.has(sourceSlot),
          decision: `从槽位 ${sourceSlot} 取 ${take} 个（${take >= item.count ? '整组' : '拆分组'}）`
        })
        const clickWindow = confirmedClickWindow || rawClickWindow
        const sourceSignature = ordinary && confirmedClick ? physicalStackKey(item, this.catalog) : null
        try {
          const inventoryBefore = this.hasInventoryItems() ? this.inventoryCountByItemKey(itemKey) : 0
          const windowInventoryBefore = this.hasWindowItems(container)
            ? this.windowInventoryCountByItemKey(container, itemKey)
            : 0
          if (take >= item.count) {
            if (options.requireServerEvidence || options.packStacks) {
              // 合成证据/装盒预算要指定落点（并堆填余量），保持拿起+放下两次确认点击。
              await this.moveContainerSlotToInventory(container, sourceSlot, clickWindow)
            } else {
              // 整组转移：整槽 shift+左键一次完成（服务器直送背包，不碰光标）。
              // 整组不可分割、物理上无超领；到账量由下方 waitForInventoryTransfer
              // 权威核对；先查背包有位，避免无效点击挂到核对超时。
              const sourceItem = container.slots[sourceSlot]
              if (!sourceItem) throw new Error(`容器槽位 ${sourceSlot} 上没有物品，无法取物`)
              if (this.withdrawDestinationSlot(container, sourceItem, Number(sourceItem.count || 0)) === null) {
                throw new Error('机器人背包没有空槽，无法取物')
              }
              if (fastConfirmed && options.quickSourceSlot === undefined) {
                await this.moveWholeContainerSlotConfirmed(container, sourceSlot, confirmedClickWindow, foreignCheck)
              } else if (fastConfirmed) {
                // 源盒内容组件会随提取改变，沿用已处理该组件的两次确认点击。
                await this.moveContainerSlotToInventory(container, sourceSlot, confirmedClickWindow)
              } else {
                await rawClickWindow(sourceSlot, 0, 1)
              }
            }
          } else {
            await this.movePartialContainerSlotToInventory(container, sourceSlot, take, clickWindow, { multiItemWithdraw: fastConfirmed, quickSourceSlot: options.quickSourceSlot })
          }
          const confirmed = await this.waitForInventoryTransfer(
            container,
            itemKey,
            inventoryBefore,
            windowInventoryBefore,
            take
          )
          if (options.onSlotsTaken && confirmed > 0) {
            const after = container.slots[sourceSlot]
            const left = after && this.catalog.fromPrismarineItem(after).itemKey === itemKey ? after.count : 0
            const count = Math.min(take, confirmed, sourceCount - left)
            if (count > 0) options.onSlotsTaken([{ slot: sourceSlot, count }])
          }
          if (slotLimits) slotLimits.set(sourceSlot, Math.max(0, limitFor(sourceSlot) - confirmed))
          if (confirmed < take) {
            uncertainStreak += 1
            const error = new Error(`取 ${itemKey} 后背包只确认增加 ${confirmed}/${take}，物理状态不确定。`)
            error.uncertainTransfer = true
            // 点击可能只是确认迟到（物品实际已移动）：清光标后重新按容器当前状态挑槽再点，
            // 已移动的物品重挑时自然消失，不会重复取；重试次数受 withdrawUncertainRetries 限制。
            if (uncertainStreak <= maxUncertainRetries) {
              this.debug(`withdraw exact slot ${sourceSlot} uncertain (${confirmed}/${take}, streak ${uncertainStreak}/${maxUncertainRetries + 1}), retrying`)
              this.trace('take', 'slot_take_uncertain_retry', {
                pass: pass + 1,
                slot: sourceSlot,
                take,
                confirmed,
                streak: uncertainStreak,
                maxRetries: maxUncertainRetries,
                decision: '点击未得到服务器确认，先清空光标再按当前实物状态重试（未确认不计成功）'
              })
              await this.ensureWindowCursorCleared(container, clickWindow)
              await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
              continue
            }
            throw error
          }
          uncertainStreak = 0
          this.trace('take', 'slot_take_confirmed', {
            pass: pass + 1,
            slot: sourceSlot,
            take,
            confirmed,
            decision: `槽位 ${sourceSlot} 取出 ${confirmed} 个已确认进入背包`
          })
        } catch (error) {
          this.debug(`withdraw exact slot ${sourceSlot} failed: ${error.message}`)
          this.trace('take', 'slot_take_failed', {
            pass: pass + 1,
            slot: sourceSlot,
            take,
            uncertain: Boolean(error?.uncertainTransfer),
            retriesExhausted: Boolean(error?.uncertainTransfer),
            message: error.message,
            decision: error?.uncertainTransfer
              ? `连续 ${uncertainStreak} 次点击都无法确认实物状态，交由上层跳过该木桶`
              : '该槽位取物失败，尝试下一槽位'
          })
          if (ordinary && error.windowConfirmation) {
            try {
              // A timed-out left/right split can leave part of the original
              // stack on the real cursor. Return it to that exact source before
              // closing so a full backpack cannot spill it onto the ground.
              await this.closeUnconfirmedBarrelWithdrawal(container, confirmedClick, sourceSlot, sourceSignature, sourceCount)
            } catch (cause) {
              error.withdrawalUnresolved = true
              this.bot.playerMenuNeedsReread = true
              error.message += ` 已保留原取货记录，等待核对背包。${cause.message}`
            }
            throw error
          }
          if (error?.recoveryRequired) {
            error.uncertainTransfer = true
            throw error
          }
          await this.ensureWindowCursorCleared(container, clickWindow)
          if (error?.uncertainTransfer) throw error
          break
        }
        if (!(await this.ensureWindowCursorCleared(container, clickWindow))) break
        planned += take
      }

      const serverConfirmed = fastConfirmed && planned === expectedTake &&
        !container.selectedItem && !this.bot.inventory?.selectedItem
      allPassesConfirmed &&= serverConfirmed
      const settleMs = Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250))
      const settleStartedAt = performance.now()
      if (!serverConfirmed) await sleep(settleMs)
      this.trace('take', 'withdraw_settle', {
        scope: 'take_pass', serverConfirmed, requestedMs: serverConfirmed ? 0 : settleMs,
        waitedMs: Math.round(performance.now() - settleStartedAt),
        skippedMs: serverConfirmed ? settleMs : 0
      })
      // 轮末按轮首冻结的排除集重数自有格子：他 bot 占用格的增减不计入本轮。
      const observedMoved = Math.max(0, containerBefore - snapshotOwnCount(ownBefore.excluded).total)
      if (observedMoved > expectedTake) {
        this.trace('error', 'take_pass_amount_exceeded', {
          pass: pass + 1,
          itemKey,
          keyTail: shortKey(itemKey),
          requested: expectedTake,
          observed: observedMoved,
          excess: observedMoved - expectedTake,
          planned,
          decision: '本轮容器净减少量超过允许数量，停止取货并保留现场等待对账'
        })
        throw this.withdrawAmountExceededError({
          requested: expectedTake,
          observed: observedMoved,
          pass: pass + 1,
          context: `withdrawing ${itemKey}`
        })
      }
      const moved = observedMoved
      if (moved <= 0) {
        this.debug(`withdraw batch pass ${pass + 1} moved nothing for ${itemKey}`)
        this.trace('take', 'take_pass_no_progress', {
          pass: pass + 1,
          expectedTake,
          decision: pass + 1 < maxPasses ? '本轮点击没有任何数量变化，等待后重试一轮' : '重试后仍无变化，放弃本轮取物'
        })
        if (pass + 1 < maxPasses) {
          await sleep(Math.max(0, Number(this.config.timing?.inventoryUpdateTimeoutMs ?? 2000)))
          continue
        }
        break
      }
      movedTotal += moved
      remaining = Math.max(0, remaining - moved)
      this.trace('take', 'take_pass_result', {
        pass: pass + 1,
        moved,
        remaining,
        decision: `第 ${pass + 1} 轮取走 ${moved} 个，还差 ${remaining} 个`
      })
    }

    if (allPassesConfirmed && movedTotal > 0) options.onServerConfirmed?.()
    return movedTotal
  }

  hasInventoryItems () {
    return Boolean(this.bot.inventory && typeof this.bot.inventory.items === 'function')
  }

  hasWindowItems (window) {
    return Boolean(window && typeof window.items === 'function')
  }

  async waitForInventoryTransfer (window, itemKey, inventoryBefore, windowInventoryBefore, expected, timeoutMs = null) {
    const timeout = Math.max(500, Number(timeoutMs ?? this.config.timing?.inventoryUpdateTimeoutMs ?? 2000))
    const deadline = Date.now() + timeout
    while (Date.now() < deadline) {
      const inventoryIncrease = this.hasInventoryItems()
        ? Math.max(0, this.inventoryCountByItemKey(itemKey) - Number(inventoryBefore || 0))
        : 0
      const windowIncrease = this.hasWindowItems(window)
        ? Math.max(0, this.windowInventoryCountByItemKey(window, itemKey) - Number(windowInventoryBefore || 0))
        : 0
      if (Math.max(inventoryIncrease, windowIncrease) >= expected) return Math.max(inventoryIncrease, windowIncrease)
      await sleep(50)
    }
    const inventoryIncrease = this.hasInventoryItems()
      ? Math.max(0, this.inventoryCountByItemKey(itemKey) - Number(inventoryBefore || 0))
      : 0
    const windowIncrease = this.hasWindowItems(window)
      ? Math.max(0, this.windowInventoryCountByItemKey(window, itemKey) - Number(windowInventoryBefore || 0))
      : 0
    return Math.max(inventoryIncrease, windowIncrease)
  }

  async closeUnconfirmedBarrelWithdrawal (container, click, sourceSlot, sourceSignature, sourceCount) {
    if (this.bot.currentWindow === container) {
      const check = () => this.assertConnectionHealthy()
      await click.inspect(container, check)
      const cursor = container.selectedItem
      const source = container.slots[sourceSlot]
      if (cursor) {
        if (physicalStackKey(cursor, this.catalog) !== sourceSignature ||
            (source && physicalStackKey(source, this.catalog) !== sourceSignature) ||
            (source?.count || 0) + cursor.count > sourceCount) {
          throw new Error('光标物品无法安全放回取货前的槽位。')
        }
        await click(container, sourceSlot, 0, 0, check)
        if (container.selectedItem) throw new Error('服务端尚未确认原取货光标已清空。')
      }
    }
    await this.readWithdrawPlayerMenu(click, container)
  }

  async ensureWindowCursorCleared (container, clickWindow = null) {
    if (!container.selectedItem) return true
    // 光标物品优先并回同类型未满堆（整份收得下才点），其次找空格
    const cursor = this.catalog.fromPrismarineItem(container.selectedItem)
    let destSlot = this.windowMergeSlotForItem(container, cursor.itemKey, Number(container.selectedItem.count || 0), container.selectedItem)
    if (destSlot === null) destSlot = this.firstEmptyWindowInventorySlot(container)
    if (destSlot === null) return false
    try {
      if (clickWindow) await clickWindow(destSlot, 0, 0)
      else await this.bot.clickWindow(destSlot, 0, 0)
    } catch {
      return false
    }
    await sleep(Math.max(0, Number(this.config.timing?.containerClickIntervalMs ?? 50)))
    return !container.selectedItem
  }

  windowInventoryCountByItemKey (window, itemKey) {
    let total = 0
    const inventoryStart = Number.isInteger(window.inventoryStart) ? window.inventoryStart : this.expectedContainerSlots()
    const inventoryEnd = Number.isInteger(window.inventoryEnd) ? window.inventoryEnd : Number.MAX_SAFE_INTEGER
    for (const item of this.windowItemsInRange(window, inventoryStart, inventoryEnd)) {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey === itemKey) total += item.count
    }
    return total
  }

  async waitForWindowInventoryIncrease (window, itemKey, before) {
    const timeoutMs = this.config.timing.inventoryUpdateTimeoutMs || 2000
    const intervalMs = 50
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      await sleep(intervalMs)
      if (this.windowInventoryCountByItemKey(window, itemKey) > before) return
    }
  }

  async moveContainerSlotToInventory (container, sourceSlot, clickWindow = null) {
    const sourceItem = container.slots[sourceSlot]
    if (!sourceItem) throw new Error(`容器槽位 ${sourceSlot} 上没有物品，无法取物`)
    // 整堆搬运优先并入背包里同类型未满堆（余量收得下整份时左键点上去即全部合并）
    const destSlot = this.withdrawDestinationSlot(container, sourceItem, Number(sourceItem.count || 0))
    if (destSlot === null) throw new Error('机器人背包没有空槽，无法取物')

    if (clickWindow) {
      await clickWindow(sourceSlot, 0, 0)
      await clickWindow(destSlot, 0, 0)
      return
    }
    await this.bot.clickWindow(sourceSlot, 0, 0)
    await sleep(Math.max(0, Number(this.config.timing?.containerClickIntervalMs ?? 50)))
    await this.bot.clickWindow(destSlot, 0, 0)
  }

  async moveWholeContainerSlotConfirmed (container, sourceSlot, clickWindow, foreignCheck) {
    const before = container.slots.map(item => item
      ? { key: physicalStackKey(item, this.catalog), count: item.count }
      : { key: '', count: 0 })
    const source = before[sourceSlot]
    const confirmation = await clickWindow(sourceSlot, 0, 1, (slots, cursor) => {
      if (cursor || slots[sourceSlot]) return false
      let increase = 0
      for (let slot = 0; slot < slots.length; slot++) {
        if (slot === sourceSlot || (slot < container.inventoryStart && foreignCheck?.(slot))) continue
        const item = slots[slot]
        const key = item ? physicalStackKey(item, this.catalog) : ''
        const count = Number(item?.count || 0)
        const previous = before[slot]
        if (key === previous.key && count === previous.count) continue
        if (slot < container.inventoryStart || key !== source.key ||
            (previous.count && previous.key !== key) || count < previous.count) return false
        increase += count - previous.count
      }
      return increase === source.count
    })
    if (!confirmation) return null
    const destinations = confirmation.slots.flatMap((item, slot) =>
      slot >= container.inventoryStart && item && item.count > before[slot].count ? [slot] : [])
    return { ...confirmation, destinationSlot: destinations.length === 1 ? destinations[0] : null }
  }

  async movePartialContainerSlotToInventory (container, sourceSlot, count, clickWindow = null, options = {}) {
    const sourceItem = container.slots[sourceSlot]
    if (!sourceItem) throw new Error(`容器槽位 ${sourceSlot} 上没有物品，无法拆分取物`)
    // 右键逐个放入同类型半堆同样是合并语义：优先并堆，没有能整份收下的半堆再开新格
    const destSlot = this.withdrawDestinationSlot(container, sourceItem, count)
    if (destSlot === null) throw new Error('机器人背包没有空槽，无法拆分取物')
    const intervalMs = Math.max(0, Number(this.config.timing?.containerClickIntervalMs ?? 50))
    const target = container.slots[destSlot]
    const fillStack = Boolean(clickWindow) && target &&
      (target.stackSize || this.catalog.getStackSize(`minecraft:${target.name}`)) - target.count === count

    if (options.multiItemWithdraw && clickWindow) {
      const sourceCount = Number(sourceItem.count)
      const sourceKey = physicalStackKey(sourceItem, this.catalog)
      const targetCount = Number(target?.count || 0)
      let actions = fillStack
        ? [[sourceSlot, 0], [destSlot, 0], [sourceSlot, 0]]
        : [[sourceSlot, 0], ...Array.from({ length: count }, () => [destSlot, 1]), [sourceSlot, 0]]
      // 取货期间背包也必须遵守额度，禁用先多放进目标格再裁减的合成动作。
      const split = planTransfer(sourceCount, count, targetCount, { allowTargetTrim: false })
        .map(action => [action.target ? destSlot : sourceSlot, action.button])
      if (split.length < actions.length) actions = split
      for (const [button, picked] of [[0, sourceCount], [1, Math.ceil(sourceCount / 2)]]) {
        if (picked < count || picked - count + 2 >= actions.length) continue
        actions = [[sourceSlot, button],
          ...Array.from({ length: picked - count }, () => [sourceSlot, 1]), [destSlot, 0]]
      }
      this.trace('take', 'withdraw_split_plan', {
        sourceCount, take: count, clicks: actions.length,
        originalClicks: fillStack ? 3 : count + 2
      })
      for (const [slot, button] of actions) await clickWindow(slot, button, 0)
      if (Number(container.slots[sourceSlot]?.count || 0) !== sourceCount - count ||
          Number(container.slots[destSlot]?.count || 0) !== targetCount + count || container.selectedItem ||
          physicalStackKey(container.slots[destSlot], this.catalog) !== sourceKey ||
          (container.slots[sourceSlot] && physicalStackKey(container.slots[sourceSlot], this.catalog) !== sourceKey)) {
        throw Object.assign(new Error('拆分取货后的来源、背包或光标数量不一致。'),
          options.quickSourceSlot === undefined
            ? { uncertainTransfer: true, windowConfirmation: { contextLabel: 'barrel_withdraw' } }
            : { uncertainTransfer: true, recoveryRequired: true })
      }
      return
    }

    const click = clickWindow || ((slot, mouseButton, mode) => this.bot.clickWindow(slot, mouseButton, mode))
    await click(sourceSlot, 0, 0)
    if (!clickWindow) await sleep(intervalMs)
    if (fillStack) {
      // A left click fills only the target's free space. Return the rest to
      // its source below, preserving exact quantities without per-item clicks.
      await click(destSlot, 0, 0)
      if (!clickWindow) await sleep(intervalMs)
    } else {
      for (let i = 0; i < count; i++) {
        await click(destSlot, 1, 0)
        if (!clickWindow && intervalMs > 0) await sleep(intervalMs)
      }
    }
    await click(sourceSlot, 0, 0)
    if (!clickWindow) await sleep(intervalMs)
    if (container.selectedItem) {
      throw new Error(`拆分取物后鼠标仍持有 ${container.selectedItem.name || '物品'} x${container.selectedItem.count || 0}`)
    }
  }

  countContainerItem (container, itemKey) {
    let total = 0
    for (const item of this.containerContentItems(container)) {
      const normalized = this.catalog.fromPrismarineItem(item)
      if (normalized.itemKey === itemKey) total += item.count
    }
    return total
  }

  noteChestMutation (chestId) {
    if (!chestId) return
    const revision = ++this.warehouseState.revision
    this.warehouseState.chestRevisions.set(String(chestId), revision)
    this.chestMutationSeqs.set(String(chestId), revision)
    this.mutationSeq = revision
  }

  replaceSyncedChestSlots (chestId, slots) {
    const pending = (this.db.listSlotLedgerPending?.() || []).filter(row => row.chestId === chestId)
    if (!pending.length) return this.db.replaceChestSlots(chestId, slots, { cause: 'sync' })
    if (pending.some(row => row.context.sourceBoxTake)) throw new Error('木桶仍有源潜影盒待核对，需要原机器人同时核对背包。')
    if (this.hasForeignSlotLeases(chestId)) throw new Error('木桶仍被其他机器人使用，暂不覆盖上次搬运记录。')
    const context = this.db.mergeSlotLedgerContexts([...pending.map(row => row.context), { cause: 'sync' }])
    return this.db.transaction(() => {
      const changes = this.db.replaceChestSlots(chestId, slots, context)
      for (const row of pending) this.db.clearSlotLedgerPending(chestId, row.botId)
      return changes
    })
  }

  markSlotLedgerPending (chestId, context) {
    this.db.markSlotLedgerPending?.(chestId, context, this.botId)
  }

  // 回存前先确认上次中断的桶，避免原桶尚未出账、回存桶却又入账。
  async reconcilePendingSlotLedger ({ excludeChestIds = [] } = {}) {
    const excluded = new Set(excludeChestIds)
    const pending = (this.db.listSlotLedgerPending?.() || [])
      .filter(row => (!row.botId || row.botId === this.botId) && !excluded.has(row.chestId))
    for (const chestId of new Set(pending.map(row => row.chestId))) {
      const chest = this.db.listChests().find(value => value.chestId === chestId)
      if (!chest) throw new Error(`上次搬运的木桶 ${chestId} 未登记，需先核对后再回存。`)
      await this.waitBarrelSlotsFree(chest.chestId)
      // This is the original bot's recovery, not a new transfer by a peer.
      const alreadyLeased = this.warehouseState.barrelLeases.get(chestId) === this.leaseOwner
      this.leaseBarrel(chestId, { reconcilePending: true })
      try {
        const source = pending.find(row => row.chestId === chestId)?.context?.sourceBoxTake
        if (source) {
          const click = this.withdrawWindowClicker('shulker_take')
          if (!click) throw new Error('当前协议无法确认上次取出的源潜影盒。')
          await this.recoverPendingShulkerTake(chest, source, click)
          continue
        }
        const snapshot = await readServerContainer(this, chest, this.catalog, this.bot, { validateOffhand: true })
        this.replaceSyncedChestSlots(chestId, snapshot.chestSlots)
        this.noteChestMutation(chestId)
      } finally {
        if (!alreadyLeased) this.releaseBarrel(chestId)
      }
    }
  }

  hasPendingOwnSlotLedger () {
    return (this.db.listSlotLedgerPending?.() || []).some(row => !row.botId || row.botId === this.botId)
  }

  async recoverWithdrawBeforeInventory () {
    if (this.hasPendingOwnSlotLedger()) {
      const click = this.withdrawWindowClicker('barrel_withdraw')
      if (!click) throw new Error('当前协议无法确认上次取货的实物。')
      await this.readWithdrawPlayerMenu(click)
      await this.reconcilePendingSlotLedger()
    } else {
      await this.ensureWithdrawPlayerMenuFresh()
    }
  }

  // 把一个木桶的实物记录整桶刷新成窗口里的内容。格子账下这也是账本更新的时刻：
  // context 保留入库主人和本次取货的逐格回执，供格子账核对实际差额。
  refreshChestSnapshot (chest, container, context = {}, confirmedSlots = null) {
    if (this.hasForeignBarrelLease(chest.chestId)) throw new Error(`木桶 ${chest.chestId} 正被其他任务占用，暂不刷新库存。`)
    const leases = this.warehouseState.barrelSlotLeases.get(chest.chestId)
    const pending = (this.db.listSlotLedgerPending?.() || []).filter(row => row.chestId === chest.chestId)
    if (!confirmedSlots && pending.some(row => row.botId === this.botId && row.context?.sourceBoxTake)) {
      throw new Error('源潜影盒仍待复核，需凭原桶和服务端背包的确认结果更新账本。')
    }
    const foreignPending = pending.filter(row => row.botId !== this.botId)
    if (foreignPending.some(row => !leases || ![...leases.keys()].some(owner => owner.botId === row.botId))) {
      throw Object.assign(new Error('这个木桶还有其他机器人的搬运记录待复核，暂不覆盖，请先恢复任务或同步木桶。'), { uncertainTransfer: true })
    }
    const revision = this.warehouseState.chestRevisions.get(chest.chestId) || 0
    const readRevision = this.windowReadRevisions.get(container)
    const foreignUpdate = readRevision !== undefined && readRevision < revision && revision !== this.chestMutationSeqs.get(chest.chestId)
    const held = leases?.get(this.leaseOwner)
    if (foreignUpdate && !held?.size) {
      throw Object.assign(new Error('开窗后其他机器人已刷新这个木桶，请重新开桶核对。'), { uncertainTransfer: true })
    }
    this.db.upsertChest(chest)
    const toSlot = (item, slot) => ({ ...this.catalog.fromPrismarineItem(item), slot, amount: item.count })
    const slots = confirmedSlots
      ? confirmedSlots.slice(0, container.inventoryStart).flatMap((item, slot) => item ? [toSlot(item, slot)] : [])
      : this.containerContentItems(container).map(item => toSlot(item, item.slot))
    // 其他任务即使刚刚释放了槽位，本窗口仍可能停在它取货前。此时只提交自己占用的格子。
    const foreignSlots = new Set()
    for (let slot = 0; slot < this.expectedContainerSlots(); slot++) {
      if ((foreignUpdate && !held.has(slot)) || this.isSlotLeasedByOther(chest.chestId, slot)) foreignSlots.add(slot)
    }
    const foreign = foreignSlots.size ? this.db.listChestSlots(chest.chestId).filter(row => foreignSlots.has(row.slot)) : []
    const merged = slots.filter(row => !foreignSlots.has(row.slot))
      .concat(foreign.map(row => ({ ...this.db.getItemByKey(row.itemKey), ...row })))
    const changes = this.db.transaction(() => {
      const changes = this.db.replaceChestSlots(chest.chestId, merged, context)
      this.db.clearSlotLedgerPending?.(chest.chestId, this.botId)
      return changes
    })
    this.noteChestMutation(chest.chestId)
    this.windowReadRevisions.set(container, this.mutationSeq)
    const ledgerSummary = changes && [
      changes.reidentified?.length ? `同格同名更新 ${changes.reidentified.length} 格（保留归属）` : '',
      changes.added.length ? `新入账 ${changes.added.length} 格` : '',
      changes.removed.length ? `出账 ${changes.removed.length} 格` : '',
      changes.increased.length ? `变多 ${changes.increased.length} 格` : '',
      changes.decreased.length ? `变少 ${changes.decreased.length} 格` : ''
    ].filter(Boolean).join('、')
    this.trace('record', 'chest_record_refresh', {
      chest: this.describeChest(chest),
      contents: this.snapshotContainerContents(container),
      decision: `已按当前窗口内容刷新该木桶的本地槽位记录${ledgerSummary ? `；格子账：${ledgerSummary}` : ''}`
    })
    return changes
  }

  async syncWarehouse (radius, options = {}) {
    // 阶段一：不持仓库锁扫描，业务存取照常进行；
    // 阶段二：短暂持锁，重读扫描期间被业务改动过的木桶后换入新库存并对账。
    const scan = await this.scanWarehouseContainers(radius, options)
    return this.withWarehouseLock(() => this.applyWarehouseScan(scan, radius, options))
  }

  async scanWarehouseContainers (radius, options = {}) {
    const blocks = await this.prepareSyncBlocks(radius, options)
    return this.scanBarrelBlocks(blocks, radius, options)
  }

  // 全仓同步准备阶段：回仓并枚举半径内全部容器。并行同步时只由协调 bot
  // 执行一次，参与并行的各 bot 共用同一份木桶清单做分区，保证并集=全集。
  async prepareSyncBlocks (radius, options = {}) {
    this.debug(`sync start radius=${radius}`)
    this.trace('sync', 'sync_start', {
      radius,
      decision: `开始全仓同步：扫描半径 ${radius} 内的全部木桶`
    })
    await this.goHome({ requireWarehouse: this.db.listChests().length > 0 })
    // Servux 隔空模式：有登记记录时先回 home，再从 home 广度优先搜索落脚点，
    // 用落脚点扫描球的并集枚举全仓容器——不受 bot 单个球形搜索半径限制，
    // 圆柱仓库两头的桶也能发现。没有登记（首次扫描）、并集体积超限、或
    // !同步-n（options.servuxDisabled）明确要老路时，回退球形搜索。
    let blocks = null
    if (options?.servuxDisabled !== true &&
        this.config.timing?.servux?.enabled === true &&
        this.db.listChests().length > 0) {
      blocks = this.findContainerBlocksByUnion(radius)
    }
    if (!blocks) blocks = this.findContainerBlocks(radius)
    // 只报数量和前几个例子：全仓几千个桶逐个列出来是一行巨长的刷屏日志
    this.debug(`found ${blocks.length} openable container blocks: ${blocks.slice(0, 3).map(block => this.describeBlock(block)).join(' | ')}${blocks.length > 3 ? ` …等共 ${blocks.length} 个` : ''}`)
    this.trace('sync', 'sync_blocks_found', {
      radius,
      count: blocks.length,
      blocks: blocks.slice(0, 10).map(block => this.describeBlock(block))
    })
    return blocks
  }

  // 逐桶打开读取给定清单（单 bot 同步时是全部，并行时是其中一个分区）。
  // 任一木桶读取失败都抛错：此时还没写入任何记录，旧库存原样保留。
  async scanBarrelBlocks (blocks, radius, options = {}) {
    const actualItems = []
    const snapshots = []
    const failures = []
    // 优先走 Servux 快路径（servux:litematics 隔空查方块实体 NBT）：不用跑路开箱。
    // !同步-n（options.servuxDisabled）强制走老路；通道不可用、单桶超时或解析
    // 失败的桶，回落到下面逐桶开箱的老路。
    let openBlocks = blocks
    // servuxScan 需提升到 if 外：函数末尾的 return 用它统计 servuxRead，
    // 块内 const 会在 servux 未启用/空列表时于 return 行抛 ReferenceError
    let servuxScan = null
    if (options?.servuxDisabled !== true && blocks.length && this.config.timing?.servux?.enabled === true) {
      servuxScan = await this.tryServuxScan(blocks)
      if (servuxScan) {
        snapshots.push(...servuxScan.snapshots)
        for (const snapshot of servuxScan.snapshots) actualItems.push(...snapshot.slots)
        openBlocks = servuxScan.fallbackBlocks
      }
    }
    if (!servuxScan && blocks.length) {
      // 整体回退开箱老路：并行参与者可能还没回仓，先回仓再跑路；
      // 协调 bot 已在 home（枚举清单时回过），此处 goHome 是 no-op。
      await this.goHome({ requireWarehouse: this.db.listChests().length > 0 })
    }
    for (let index = 0; index < openBlocks.length; index++) {
      this.assertConnectionHealthy()
      const block = openBlocks[index]
      const chest = this.blockToChest(block)
      this.debug(`sync open ${index + 1}/${openBlocks.length} ${this.describeChest(chest)}`)
      const preReadSeq = this.warehouseState.revision
      let container
      try {
        container = await this.openContainerAt(chest)
        const slots = this.containerContentItems(container).map(item => ({
          ...this.catalog.fromPrismarineItem(item),
          slot: item.slot,
          amount: item.count
        }))
        snapshots.push({ chest, slots, preReadSeq })
        actualItems.push(...slots)
        this.debug(`sync read ${this.describeChest(chest)} slots=${slots.length} items=${slots.reduce((sum, item) => sum + item.amount, 0)}`)
        this.trace('sync', 'sync_barrel', {
          index: index + 1,
          total: blocks.length,
          chest: this.describeChest(chest),
          slots: slots.length,
          items: slots.reduce((sum, item) => sum + item.amount, 0),
          contents: this.snapshotContainerContents(container)
        })
      } catch (error) {
        if (error?.code === 'FATAL_PROTOCOL_READ' || this.connectionAbortController.signal.aborted) throw error
        const failure = `${this.describeChest(chest)} ${error.message}`
        failures.push(failure)
        console.error(`[warehouse] sync failed: ${failure}`)
        this.trace('error', 'sync_barrel_failed', {
          chest: this.describeChest(chest),
          message: error.message
        })
      } finally {
        this.closeContainerQuietly(container)
      }
    }

    if (!blocks.length) {
      throw new Error('同步失败：没有找到可读取的仓库容器；已保留旧本地记录，不会生成库存异常。请检查同步半径、home 点和仓库布局。')
    }
    if (failures.length) {
      const examples = failures.slice(0, 3).join('；')
      throw new Error(`同步失败：${blocks.length} 个容器中有 ${failures.length} 个读取失败；已保留全部旧记录，不会生成库存异常。${examples ? `失败示例：${examples}` : ''}`)
    }

    return {
      radius,
      blocks,
      snapshots,
      actualItems,
      servuxRead: servuxScan?.viaServux || 0,
      servuxMissed: servuxScan?.missed || 0,
      servuxMode: Boolean(servuxScan)
    }
  }

  // Servux 快路径扫描：握手成功则批量隔空查每个木桶的方块实体 NBT（含 Items），
  // 不跑路不开箱；失败桶原地重试一次，仍失败记入 missedBlocks（保留旧记录参与
  // 对账，applyWarehouseScan 的 servux 分支处理）。返回 null 表示通道不可用
  // （调用方整体回退逐桶开箱老路）。
  async tryServuxScan (blocks) {
    const settings = this.config.timing?.servux || {}
    const client = new ServuxClient(this.bot._client, {
      handshakeTimeoutMs: Number(settings.handshakeTimeoutMs ?? 5000),
      perTick: Number(settings.perTickPackets ?? 4),
      maxInFlight: Number(settings.maxInFlight ?? 100),
      requestTimeoutMs: Number(settings.requestTimeoutMs ?? 5000)
    })
    const signal = this.connectionAbortController.signal
    const cancel = () => client.destroy()
    signal.addEventListener('abort', cancel, { once: true })
    try {
      this.assertConnectionHealthy()
      const result = await this.scanServuxBlocks(client, blocks)
      this.assertConnectionHealthy()
      return result
    } finally {
      signal.removeEventListener('abort', cancel)
      client.destroy()
    }
  }

  async scanServuxBlocks (client, blocks) {
    let usable = false
    try {
      usable = await client.handshake()
    } catch (error) {
      this.debug(`servux handshake error: ${error.message}`)
    }
    this.assertConnectionHealthy()
    if (!usable) {
      this.trace('sync', 'sync_servux_unavailable', {
        decision: '服务器未响应 servux:litematics 握手，本次同步回退逐桶开箱'
      })
      return null
    }

    const snapshots = []
    const missedBlocks = []
    this.servuxShulkerSampleSeen = false // 每次同步抓一条潜影盒样本
    const { map: results } = await client.queryBlocks(blocks.map(block => block.position))
    this.assertConnectionHealthy()
    // 首轮失败的桶原地重试一次（间隔 600ms），偶发丢包/区块未就绪大多能补回来
    const firstMissed = new Map() // key -> { block, reason }（首轮漏读）
    for (const block of blocks) {
      const { x, y, z } = block.position
      const outcome = results.get(`${x},${y},${z}`)
      const chest = this.blockToChest(block)
      if (!outcome?.ok) {
        firstMissed.set(`${x},${y},${z}`, { block, reason: outcome ? String(outcome.reason || 'no_response') : 'no_response' })
        continue
      }
      try {
        const slots = this.servuxItemsToSlots(outcome.compound)
        const preReadSeq = this.warehouseState.revision
        snapshots.push({ chest, slots, preReadSeq })
      } catch (error) {
        firstMissed.set(`${x},${y},${z}`, { block, reason: `解析失败: ${error.message}` })
      }
    }
    if (firstMissed.size) {
      await sleep(600)
      const { map: retryResults } = await client.queryBlocks([...firstMissed.keys()].map(key => {
        const [x, y, z] = key.split(',').map(Number)
        return new Vec3(x, y, z)
      }))
      for (const [key, first] of firstMissed) {
        const outcome = retryResults.get(key)
        if (outcome?.ok) {
          try {
            const slots = this.servuxItemsToSlots(outcome.compound)
            const preReadSeq = this.warehouseState.revision
            snapshots.push({ chest: this.blockToChest(first.block), slots, preReadSeq })
            continue
          } catch (error) {
            // 解析失败按漏读处理
            missedBlocks.push({ block: first.block, reason: `解析失败: ${error.message}` })
            this.trace('sync', 'sync_servux_miss', {
              chest: key,
              reason: `解析失败: ${error.message}`,
              firstReason: first.reason,
              decision: 'Servux 回包解析失败，该桶保留旧记录参与对账，不跑路开箱'
            })
            continue
          }
        }
        const reason = outcome ? String(outcome.reason || 'no_response') : 'no_response'
        missedBlocks.push({ block: first.block, reason })
        this.trace('sync', 'sync_servux_miss', {
          chest: key,
          reason,
          firstReason: first.reason,
          decision: `Servux 查询重试后仍失败（首轮: ${first.reason}），该桶保留旧记录参与对账，不跑路开箱`
        })
      }
    }
    for (const snapshot of snapshots) {
      this.trace('sync', 'sync_servux_barrel', {
        chest: this.describeChest(snapshot.chest),
        slots: snapshot.slots.length,
        items: snapshot.slots.reduce((sum, item) => sum + item.amount, 0)
      })
    }
    if (missedBlocks.length) {
      // 漏读桶坐标+原因直接打到控制台，排查服务器侧区块/布局问题不用再翻链路日志
      console.error(`[warehouse] servux 漏读 ${missedBlocks.length} 个桶（已保留旧记录）: ${missedBlocks.map(entry => `${this.describeChest(this.blockToChest(entry.block))}[${entry.reason}]`).join(' | ')}`)
    }
    this.trace('sync', 'sync_servux_summary', {
      total: blocks.length,
      viaServux: snapshots.length,
      missed: missedBlocks.length,
      decision: `Servux 快路径：${snapshots.length}/${blocks.length} 个木桶隔空读取，${missedBlocks.length} 个漏读（保留旧记录，不跑路）`
    })
    return { snapshots, fallbackBlocks: [], missedBlocks, viaServux: snapshots.length, missed: missedBlocks.length }
  }

  // 临时诊断（!物品诊断，2026-11 物品解析排查；排查完随命令一起移除）：
  // 对前 limit 个登记木桶做 Servux 隔空读取，返回“服务器原始 NBT 条目 vs 解析结果”对照。
  async debugServuxBarrelSample (limit = 2) {
    const chests = this.db.listChests().slice(0, limit)
    if (!chests.length) return { samples: [], note: '还没有已登记的木桶' }
    const settings = this.config.timing?.servux || {}
    const client = new ServuxClient(this.bot._client, {
      handshakeTimeoutMs: Number(settings.handshakeTimeoutMs ?? 5000),
      perTick: Number(settings.perTickPackets ?? 4),
      maxInFlight: Number(settings.maxInFlight ?? 100),
      requestTimeoutMs: Number(settings.requestTimeoutMs ?? 5000)
    })
    try {
      const usable = await client.handshake()
      if (!usable) return { samples: [], note: 'servux 握手不可用（bot 断线或服务器未响应 servux:litematics）' }
      const blocks = chests.map(c => ({ position: new Vec3(c.x, c.y, c.z), name: c.blockName }))
      const { map: results } = await client.queryBlocks(blocks.map(block => block.position))
    this.assertConnectionHealthy()
      const samples = []
      for (const chest of chests) {
        const outcome = results.get(`${chest.x},${chest.y},${chest.z}`)
        if (!outcome?.ok) {
          samples.push({ chest: `${chest.x},${chest.y},${chest.z}`, note: String(outcome?.reason || 'no_response') })
          continue
        }
        const entries = Array.isArray(outcome.compound?.Items) ? outcome.compound.Items : []
        samples.push({
          chest: `${chest.x},${chest.y},${chest.z}`,
          blockName: chest.blockName,
          rawCount: entries.length,
          rawEntries: entries.slice(0, 5),
          parsed: this.servuxItemsToSlots(outcome.compound).slice(0, 5)
        })
      }
      return { samples }
    } finally {
      client.destroy()
    }
  }

  // 按坐标对单个木桶做 Servux 隔空读取（!servux探测-- x y z）：服务器原始 NBT
  // 条目 vs 解析结果逐条对照。不需要 bot 走到该桶——查询直接按方块坐标发；
  // 未登记的坐标也照常探测（只跳过 db 登记信息）。
  async debugServuxChestAt (x, y, z) {
    const settings = this.config.timing?.servux || {}
    const client = new ServuxClient(this.bot._client, {
      handshakeTimeoutMs: Number(settings.handshakeTimeoutMs ?? 5000),
      perTick: Number(settings.perTickPackets ?? 4),
      maxInFlight: Number(settings.maxInFlight ?? 100),
      requestTimeoutMs: Number(settings.requestTimeoutMs ?? 5000)
    })
    try {
      const usable = await client.handshake()
      if (!usable) return { note: 'servux 握手不可用（bot 断线或服务器未响应 servux:litematics）' }
      const { map: results } = await client.queryBlocks([new Vec3(x, y, z)])
      const outcome = results.get(`${x},${y},${z}`)
      if (!outcome?.ok) {
        return { chest: `${x},${y},${z}`, note: String(outcome?.reason || 'no_response') }
      }
      const entries = Array.isArray(outcome.compound?.Items) ? outcome.compound.Items : []
      const chest = this.db.listChests().find(c => c.x === x && c.y === y && c.z === z) || null
      return {
        chest: `${x},${y},${z}`,
        registered: chest ? `${chest.blockName}（已登记）` : '未登记',
        rawCount: entries.length,
        rawEntries: entries,
        parsed: this.servuxItemsToSlots(outcome.compound)
      }
    } finally {
      client.destroy()
    }
  }

  // Servux 方块实体 NBT 的 Items → 与开箱路径同形状的槽位列表。
  servuxItemsToSlots (compound) {
    const entries = Array.isArray(compound?.Items) ? compound.Items : []
    const maxSlot = this.expectedContainerSlots()
    const slots = []
    for (const entry of entries) {
      const slot = Number(entry?.Slot)
      if (!Number.isInteger(slot) || slot < 0 || slot >= maxSlot) continue
      const normalized = this.catalog.fromServuxItem(entry)
      // 每次同步抓第一条潜影盒做样本：原始 NBT + 解析结果 + 盒内索引数，
      // 排查「盒内物品没统计到」时不用猜，直接看真实形状。
      if (/shulker/i.test(String(entry?.id || '')) && !this.servuxShulkerSampleSeen) {
        this.servuxShulkerSampleSeen = true
        const extracted = this.catalog.extractShulkerContents(normalized)
        console.log(`[warehouse] servux 潜影盒样本（盒内索引 ${extracted.length} 种）: raw=${JSON.stringify(entry).slice(0, 1500)}`)
      }
      slots.push({
        ...normalized,
        slot,
        amount: Number(entry.count ?? 1)
      })
    }
    return slots
  }

  // 并行参与者：扫描分配到的分区。与协调 bot 共用同一份
  // warehouseState（revision / chestRevisions），快照语义不变。
  // Servux 可用时参与 bot 原地隔空发查询，无需回仓；通道不可用时
  // scanBarrelBlocks 内部会先回仓再逐桶开箱。
  async scanSyncPartition (radius, blocks, options = {}) {
    return this.scanBarrelBlocks(blocks, radius, options)
  }

  async applyWarehouseScan (scan, radius, options = {}) {
    // 全局合成锁已拆为按机器人（db.assertNoPendingCraft(actingBotId)）：
    // 在途恢复机器人的预留键在对账里剔除（deferredForCraft），同步不再全库停摆。
    this.db.assertNoPendingCraft?.('', this.db.transactionContext?.getStore?.()?.botId || '')
    const { blocks, snapshots } = scan
    this.assertConnectionHealthy()

    // 缩量守卫：扫描结果比已登记木桶还少，基本是半径没罩住整个仓库。
    // 此时清库重写会把半径外的桶记录删掉，对账随即制造假缺失并抽干 momo，
    // 因此宁可中止保留旧记录；确属拆除木桶的场景用 !同步 <半径> 强制 通过。
    if (!options.allowShrink) {
      const registeredChestCount = this.db.listChests().length
      if (blocks.length < registeredChestCount) {
        throw new Error(`同步中止：本次扫描到 ${blocks.length} 个木桶，少于已登记的 ${registeredChestCount} 个（疑似半径过小）。已保留旧记录。请用覆盖整个仓库的半径重试；若确实拆除了木桶，请使用 !同步 <半径> 强制 重扫登记清单。`)
      }
    }

    // 重读同步扫描期间被业务存取改动过的木桶，避免用过期快照覆盖业务变更。
    // 任一重读失败都直接抛错：此时还没有写入任何新记录，旧库存原样保留。
    let rescanCount = 0
    for (const snapshot of snapshots) {
      if ((this.warehouseState.chestRevisions.get(snapshot.chest.chestId) || 0) <= snapshot.preReadSeq) continue
      this.debug(`sync rescan mutated chest ${this.describeChest(snapshot.chest)}`)
      this.trace('sync', 'sync_rescan_mutated', {
        chest: this.describeChest(snapshot.chest),
        decision: '扫描期间该木桶被业务存取改动过，重读后再采用'
      })
      const container = await this.openContainerAt(snapshot.chest)
      try {
        snapshot.slots = this.containerContentItems(container).map(item => ({
          ...this.catalog.fromPrismarineItem(item),
          slot: item.slot,
          amount: item.count
        }))
        rescanCount++
      } finally {
        this.closeContainerQuietly(container)
      }
    }

    this.assertConnectionHealthy()
    const actualItems = snapshots.flatMap(snapshot => snapshot.slots)
    this.assertConnectionHealthy()

    // Servux 部分更新模式：漏读的桶保留旧记录（不 clearChests 全量重写），
    // 只移除「登记中不在本次枚举」的桶（已拆除），对账时把未读桶的旧库存计入。
    if (scan.servuxMode) {
      const readIds = new Set(snapshots.map(snapshot => snapshot.chest.chestId))
      const scannedIds = new Set(blocks.map(block => `${block.position.x},${block.position.y},${block.position.z}`))
      const removedIds = this.db.listChests()
        .map(chest => chest.chestId)
        .filter(chestId => !scannedIds.has(chestId))
      this.db.removeChests(removedIds)
      let applied = 0
      for (const snapshot of snapshots) {
        this.db.upsertChest(snapshot.chest)
        this.replaceSyncedChestSlots(snapshot.chest.chestId, snapshot.slots)
        // 落库是同步 CPU 活（几千桶 × 槽位建档 + 指纹），连着跑会把事件循环
        // 卡死几十秒，keepalive 得不到处理、同进程 bot 全体超时掉线——
        // 每 50 个桶让出一次主线给 I/O 喘气。
        if (++applied % 50 === 0) await new Promise(resolve => setImmediate(resolve))
      }
      // 未读桶沿用旧槽位记录计入对账：账面把它们的库存视作「未变化」。
      // 行必须带完整物品档案（对账内部会按行 upsertItem）。
      const unreadItems = this.db.listChestSlots()
        .filter(row => !readIds.has(row.chestId) && row.itemKey && row.amount > 0)
        .map(row => {
          const item = this.db.getItemByKey(row.itemKey)
          return item
            ? { ...item, amount: row.amount }
            : { itemKey: row.itemKey, itemId: row.itemKey, displayName: row.itemKey, nbtJson: '', metaJson: '', amount: row.amount }
        })
      const totals = this.mergeItems([...actualItems, ...unreadItems])
      const reconcile = this.db.reconcileTotalsToMomo(totals)
      this.db.addTransaction('sync', 'ok', this.config.momoOwner, 'momo', totals, `radius=${radius}, chests=${blocks.length}, servux=${scan.servuxRead}, missed=${scan.servuxMissed}, removed=${removedIds.length}`)
      this.trace('sync', 'sync_servux_partial_apply', {
        applied: snapshots.length,
        missedKept: readIds.size ? this.db.listChests().length - snapshots.length : 0,
        removed: removedIds.length,
        decision: `Servux 模式落库：更新 ${snapshots.length} 桶，漏读 ${scan.servuxMissed} 桶保留旧记录，移除已拆除 ${removedIds.length} 桶`
      })
      return {
        chestCount: blocks.length,
        openedChestCount: snapshots.length,
        rescanCount,
        failures: [],
        servuxRead: scan.servuxRead,
        servuxMissed: scan.servuxMissed,
        totals,
        ...reconcile
      }
    }

    this.db.clearChests()
    let applied = 0
    for (const snapshot of snapshots) {
      this.db.upsertChest(snapshot.chest)
      this.replaceSyncedChestSlots(snapshot.chest.chestId, snapshot.slots)
      // 同 Servux 分支：每 50 个桶让出一次主线，防止同步落库卡死事件循环
      if (++applied % 50 === 0) await new Promise(resolve => setImmediate(resolve))
    }
    // 重写完后，格子账里还挂着、但已不在登记清单里的木桶（被拆掉）一并清掉
    this.db.pruneSlotLedgerForUnregisteredChests?.()

    const totals = this.mergeItems(actualItems)
    const reconcile = this.db.reconcileTotalsToMomo(totals)
    this.db.addTransaction('sync', 'ok', this.config.momoOwner, 'momo', totals, `radius=${radius}, chests=${blocks.length}`)

    return {
      chestCount: blocks.length,
      openedChestCount: snapshots.length,
      rescanCount,
      failures: [],
      servuxRead: scan.servuxRead || 0,
      servuxMissed: scan.servuxMissed || 0,
      totals,
      ...reconcile
    }
  }

  // 调试命令 !同步木桶：只打开并重读一个木桶，替换其槽位记录，
  // 并返回该桶的详细物品信息（含潜影盒内容展开）。不做全仓对账。
  // 格子账跟着实物走：这个桶的格子账会按实际内容更新（少了留缺失痕迹，无主的新物品兜底给 momo）。
  async syncSingleBarrel (chest) {
    return this.withWarehouseLock(() => this.syncSingleBarrelLocked(chest))
  }

  async syncSingleBarrelLocked (chest) {
    this.trace('debug', 'barrel_debug_start', {
      chest: `${chest.x},${chest.y},${chest.z}`,
      decision: '单桶调试同步：只重读这一个木桶'
    })
    await this.goHome({ requireWarehouse: this.db.listChests().length > 0 })
    const block = this.bot.blockAt(new Vec3(chest.x, chest.y, chest.z))
    if (!block || !this.chestNames.has(block.name)) {
      this.trace('error', 'barrel_debug_block_missing', {
        chest: `${chest.x},${chest.y},${chest.z}`,
        actualBlock: block?.name || 'none',
        decision: '目标坐标不是可同步的木桶'
      })
      throw new Error(`坐标 ${chest.x},${chest.y},${chest.z} 处不是可同步的木桶（实际方块：${block?.name || '无'}）。`)
    }
    // 与 blockToChest 相同的记录形态：chestId 用坐标，blockName 用实际读到的方块。
    const record = {
      chestId: `${chest.x},${chest.y},${chest.z}`,
      x: chest.x,
      y: chest.y,
      z: chest.z,
      blockName: block.name
    }
    const container = await this.openContainerAt(record)
    try {
      const slots = this.containerContentItems(container).map(item => ({
        ...this.catalog.fromPrismarineItem(item),
        slot: item.slot,
        amount: item.count
      }))
      const detail = this.buildBarrelDetail(slots)
      this.noteChestMutation(record.chestId)
      this.db.upsertChest(record)
      // 格子账跟着实物走：单桶重读同样会让这个桶的账本对齐实物（少了留缺失痕迹，无主的新物品兜底给 momo）
      this.replaceSyncedChestSlots(record.chestId, slots)
      this.trace('debug', 'barrel_debug_result', {
        chest: this.describeChest(record),
        ...detail,
        decision: '已按实际内容替换该木桶的槽位记录，格子账同步跟随实物'
      })
      return { chest: { ...record, describe: this.describeChest(record) }, ...detail }
    } finally {
      this.closeContainerQuietly(container)
    }
  }

  buildBarrelDetail (slots) {
    const items = slots
      .slice()
      .sort((a, b) => a.slot - b.slot)
      .map(slot => {
        const entry = {
          slot: slot.slot,
          id: slot.itemId,
          name: slot.displayName || slot.itemId,
          amount: slot.amount,
          keyTail: shortKey(slot.itemKey)
        }
        if (this.catalog.isShulkerBox(slot.itemId)) {
          entry.shulkerContents = this.snapshotShulkerContents(slot)
        }
        return entry
      })
    return {
      types: items.length,
      total: items.reduce((sum, item) => sum + item.amount, 0),
      items
    }
  }

  findContainerBlocks (radius) {
    // count 上限要远大于实际桶数：小上限会让 findBlocks 提前收手，
    // 大仓库只登记到一半（2026-11-29 案：4096 上限把 8000+ 桶掐成一半）。
    const count = 200000
    const positions = this.bot.findBlocks({
      matching: block => block && this.chestNames.has(block.name),
      maxDistance: radius,
      count
    })
    if (positions.length >= count) {
      console.warn(`[warehouse] sync enumeration hit count cap ${count}; result likely truncated`)
    }
    return positions
      .map(pos => this.bot.blockAt(pos))
      .filter(Boolean)
      .filter(block => this.shouldScanContainerBlock(block))
      .sort((a, b) => this.compareContainerScanOrder(a, b))
  }

  // Servux 隔空模式的全仓枚举：不再受“以 bot 为圆心的单个球形搜索”半径限制
  // （圆柱仓库两头够不着的老毛病），改成两步：
  // 1) 从 home 出发广度优先搜索——只搜平面四个方向、步长 1 格——把 bot 能直接
  //    走到的每个落脚点记成集合（原地不走也算一个位置）；
  // 2) 以每个落脚点为球心、同步半径为半径放一个“扫描球”，所有球拼起来的范围
  //    就是扫描范围：逐格检查并集，是木桶就收集。
  // 找不到落脚点或并集体积超保护上限时返回 null，由调用方回退球形搜索。
  findContainerBlocksByUnion (radius) {
    const centers = this.collectWalkablePositions(radius)
    if (!centers.length) {
      this.debug('union scan: no walkable positions around home, fallback to sphere search')
      return null
    }
    const radiusSq = radius * radius
    const planeY = centers[0].y
    let minX = Infinity
    let maxX = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    for (const center of centers) {
      minX = Math.min(minX, center.x)
      maxX = Math.max(maxX, center.x)
      minZ = Math.min(minZ, center.z)
      maxZ = Math.max(maxZ, center.z)
    }
    // 先逐列算“离最近球心的水平距离”，距离内的列记下半径内的竖直范围。
    // 顺带把并集要扫的格数估出来，超过保护上限视为异常布局，回退老路。
    const columns = new Map()
    let estimate = 0
    for (let x = minX - radius; x <= maxX + radius; x++) {
      for (let z = minZ - radius; z <= maxZ + radius; z++) {
        const distSq = this.minHorizontalDistSq(centers, x, z)
        if (distSq > radiusSq) continue
        const half = Math.floor(Math.sqrt(radiusSq - distSq))
        columns.set(`${x},${z}`, half)
        estimate += 2 * half + 1
      }
    }
    if (estimate > 600000) {
      console.warn(`[warehouse] union scan too large (${estimate} cells, ${centers.length} spots), fallback to sphere search`)
      return null
    }
    const found = new Map()
    for (const [columnKey, half] of columns) {
      const [x, z] = columnKey.split(',').map(Number)
      for (let y = planeY - half; y <= planeY + half; y++) {
        const block = this.bot.blockAt(new Vec3(x, y, z))
        if (!block || !this.chestNames.has(block.name) || !this.shouldScanContainerBlock(block)) continue
        found.set(`${x},${y},${z}`, block)
      }
    }
    const blocks = [...found.values()]
    this.debug(`union scan: ${centers.length} walkable spots, ${columns.size} columns, ~${estimate} cells, found ${blocks.length} containers`)
    return blocks.sort((a, b) => this.compareContainerScanOrder(a, b))
  }

  minHorizontalDistSq (centers, x, z) {
    let best = Infinity
    for (const center of centers) {
      const dx = center.x - x
      const dz = center.z - z
      const distSq = dx * dx + dz * dz
      if (distSq < best) best = distSq
    }
    return best
  }

  // 广度优先搜索：从 home 脚下出发，平面四个方向、步长 1 格。
  // 落脚点判定：脚下和头顶不是实心方块、地面上是实心方块。
  collectWalkablePositions (radius) {
    const pos = this.bot.entity?.position
    if (!pos) return []
    const startX = Math.floor(pos.x)
    const y = Math.floor(pos.y)
    const startZ = Math.floor(pos.z)
    const radiusSq = radius * radius
    const maxSpots = 60000
    const seen = new Set([`${startX},${startZ}`])
    const spots = []
    if (this.canStandAt(startX, y, startZ)) spots.push({ x: startX, y, z: startZ })
    const queue = [[startX, startZ]]
    while (queue.length) {
      const [x, z] = queue.shift()
      for (const [dx, dz] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = x + dx
        const nz = z + dz
        const key = `${nx},${nz}`
        if (seen.has(key)) continue
        seen.add(key)
        const dxs = nx - startX
        const dzs = nz - startZ
        if (dxs * dxs + dzs * dzs > radiusSq) continue
        if (spots.length >= maxSpots) {
          console.warn(`[warehouse] union scan: walkable spots capped at ${maxSpots}`)
          return spots
        }
        if (!this.canStandAt(nx, y, nz)) continue
        spots.push({ x: nx, y, z: nz })
        queue.push([nx, nz])
      }
    }
    return spots
  }

  canStandAt (x, y, z) {
    const feet = this.bot.blockAt(new Vec3(x, y, z))
    const head = this.bot.blockAt(new Vec3(x, y + 1, z))
    const ground = this.bot.blockAt(new Vec3(x, y - 1, z))
    if (!feet || !head || !ground) return false
    return feet.boundingBox !== 'block' && head.boundingBox !== 'block' && ground.boundingBox === 'block'
  }

  compareContainerScanOrder (a, b) {
    if (!this.isCylinderMode()) {
      return b.position.y - a.position.y || a.position.x - b.position.x || a.position.z - b.position.z
    }

    const axis = this.cylinderAxis()
    const home = this.homePosition || this.bot.entity?.position
    const homeAxis = home ? Math.floor(axis === 'x' ? home.x : home.z) : 0
    const aAxis = axis === 'x' ? a.position.x : a.position.z
    const bAxis = axis === 'x' ? b.position.x : b.position.z
    const axisDistance = Math.abs(aAxis - homeAxis) - Math.abs(bAxis - homeAxis)

    if (axisDistance !== 0) return axisDistance
    if (aAxis !== bAxis) return aAxis - bAxis

    const aCross = axis === 'x' ? a.position.z : a.position.x
    const bCross = axis === 'x' ? b.position.z : b.position.x
    return b.position.y - a.position.y || aCross - bCross || a.position.x - b.position.x || a.position.z - b.position.z
  }

  shouldScanContainerBlock (block) {
    if (block.name !== 'chest' && block.name !== 'trapped_chest') return true
    try {
      const type = block.getProperties?.().type
      return type !== 'right'
    } catch {
      return true
    }
  }

  blockToChest (block) {
    const { x, y, z } = block.position
    return {
      chestId: `${x},${y},${z}`,
      x,
      y,
      z,
      blockName: block.name
    }
  }

  async openContainerAt (chest) {
    this.assertConnectionHealthy()
    this.debug(`goto ${this.describeChest(chest)} from ${this.describePosition(this.bot.entity.position)}`)
    this.trace('move', 'goto_barrel', {
      chest: this.describeChest(chest),
      from: this.describePosition(this.bot.entity.position)
    })
    const trace = this.activeTrace?.kind === 'withdraw' ? this.activeTrace : null
    const approach = await measureTracePhase(trace, 'barrel_approach', { chestId: chest.chestId },
      () => this.gotoForContainer(chest))
    const block = this.bot.blockAt(new Vec3(chest.x, chest.y, chest.z))
    if (!block || !this.chestNames.has(block.name)) {
      this.trace('error', 'goto_barrel_block_missing', {
        chest: this.describeChest(chest),
        actualBlock: block?.name || 'none',
        decision: '走到目标坐标后发现不是可打开的木桶（可能被拆/换）'
      })
      throw new Error(`找不到箱子：${chest.x},${chest.y},${chest.z}`)
    }
    this.openingChest = chest
    try {
      // 服务器偶尔会弄丢开箱请求，等满超时也没有窗口；总共最多 openContainerAttempts 次，
      // 每次超时按 openContainerTimeoutsMs 递增（默认 2s/4s/8s）。
      const maxAttempts = Math.max(1, Number(this.config.timing?.openContainerAttempts ?? 3))
      for (let attempt = 0; ; attempt++) {
        try {
          const revision = this.warehouseState.chestRevisions.get(chest.chestId) || 0
          const timeoutMs = this.timeoutForOpenAttempt(attempt)
          const container = await measureTracePhase(trace, 'barrel_open', { chestId: chest.chestId, attempt: attempt + 1, timeoutMs },
            () => this.openContainerBlock(block, timeoutMs, approach))
          this.windowReadRevisions.set(container, revision)
          this.warnUnexpectedContainerWindow(container, chest)
          return container
        } catch (error) {
          if (!error?.allOpenTimeouts || attempt + 1 >= maxAttempts) {
            this.trace('error', 'open_barrel_failed', {
              chest: this.describeChest(chest),
              attempt: attempt + 1,
              maxAttempts,
              message: error?.message || String(error),
              decision: '打开木桶失败（超时/无窗口/协议错误）'
            })
            throw error
          }
          this.debug(`open ${this.describeChest(chest)} timed out (attempt ${attempt + 1}/${maxAttempts}), retrying with timeout ${this.timeoutForOpenAttempt(attempt + 1)}ms`)
          this.trace('open', 'open_barrel_retry', {
            chest: this.describeChest(chest),
            attempt: attempt + 1,
            maxAttempts,
            nextTimeoutMs: this.timeoutForOpenAttempt(attempt + 1),
            decision: `第 ${attempt + 1} 次开桶超时，加长超时重试`
          })
          await sleep(Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250)))
        }
      }
    } finally {
      this.openingChest = null
    }
  }

  invalidateConnection (reason = 'connection invalidated') {
    if (this.connectionAbortController.signal.aborted) return
    const error = new Error(`仓库连接已失效：${reason}`)
    error.code = 'CONNECTION_INVALIDATED'
    this.connectionAbortController.abort(error)
  }

  abortForProtocolReadError (error) {
    if (!isFatalProtocolReadError(error)) return error
    if (this.connectionAbortController.signal.aborted) return this.connectionAbortController.signal.reason

    const target = this.openingChest ? this.describeChest(this.openingChest) : '未知容器'
    const version = this.config.server?.version || '配置版本'
    const wrapped = new Error(
      `读取 ${target} 时发生 Slot/NBT 协议解析错误。` +
      `该木桶内可能有当前协议无法解析的嵌套物品；请先不要移动物品，程序会保存失败包并仅用 ${version} 重连。原始错误：${error.message}`,
      { cause: error }
    )
    wrapped.code = 'FATAL_PROTOCOL_READ'
    wrapped.chest = this.openingChest ? { ...this.openingChest } : null
    this.connectionAbortController.abort(wrapped)
    console.error(`[warehouse] fatal protocol read error: ${wrapped.message}`)
    return wrapped
  }

  assertConnectionHealthy () {
    if (this.connectionAbortController.signal.aborted) throw this.connectionAbortController.signal.reason
    if (this.isClientClosed()) {
      const error = new Error('Minecraft 连接已断开，当前仓库操作已终止。')
      error.code = 'CONNECTION_CLOSED'
      throw error
    }
  }

  resolveContainerApproach (chest, options = {}) {
    const approach = containerApproach.resolveContainerApproach(this, chest, options)
    if (options.trace !== false) {
      this.traceContainerApproach(chest, approach, options.fromPosition || this.bot.entity?.position)
    }
    return approach
  }

  async prepareContainerApproach (chest, options = {}) {
    const approach = await containerApproach.prepareContainerApproach(this, chest, options)
    this.traceContainerApproach(chest, approach, options.fromPosition || this.bot.entity?.position)
    return approach
  }

  traceContainerApproach (chest, approach, origin) {
    this.trace('move', 'container_approach', {
      chest: this.describeChest(chest),
      origin: origin ? { x: origin.x, y: origin.y, z: origin.z } : null,
      target: approach.position ? { x: approach.position.x, y: approach.position.y, z: approach.position.z } : null,
      distance: Number.isFinite(approach.distance) ? approach.distance : null,
      status: approach.status,
      reason: approach.reason
    })
  }

  containerApproachError (approach) {
    const error = new Error(`没有已验证的容器站位：${approach.reason || approach.status}`)
    error.code = approach.status === 'unknown' ? 'CONTAINER_APPROACH_UNKNOWN' : 'CONTAINER_APPROACH_UNREACHABLE'
    error.approach = approach
    return error
  }

  containerApproachCheckPosition (position, approach, ignoreFeetHeight) {
    return ignoreFeetHeight
      ? new Vec3(position.x, approach.position.y, position.z)
      : position
  }

  async gotoForContainer (chest) {
    const excluded = new Set()
    let movementError = null
    // 区块未加载重试额度：与站位排除（excluded）分开计数。传送回家后服务器
    // 区块数据常晚于坐标到达，等区块加载后原地重试，不消耗站位排除额度。
    const maxUnloadedRetries = 3
    let unloadedRetries = 0
    for (let attempt = 0; attempt < 3; ) {
      let selected = null
      try {
        return await this.gotoContainerApproach(chest, {
          excluded,
          usePlanned: attempt === 0,
          onSelected: approach => { selected = approach }
        })
      } catch (error) {
        attempt++
        if (error?.code === 'CONTAINER_APPROACH_UNKNOWN' && !this.connectionAbortController.signal.aborted) {
          // unknown 类（container_unloaded / support_unloaded / body_unloaded…）：
          // 多半是容器附近区块还没加载。等区块加载后重试；等不到才放弃。
          const loaded = await this.waitForContainerChunks(chest, error?.approach?.reason || error?.message)
          if (loaded && unloadedRetries < maxUnloadedRetries) {
            unloadedRetries++
            this.trace('move', 'container_approach_unloaded_retry', {
              chest: this.describeChest(chest),
              retry: unloadedRetries,
              maxRetries: maxUnloadedRetries,
              reason: error?.approach?.reason || error?.message || String(error),
              decision: '容器区块未加载，等区块加载后原地重试（不消耗站位排除额度）'
            })
            attempt--
            continue
          }
        }
        // A failed move can exclude the only valid tunnel station. Preserve its
        // cause when the next search has no alternative instead of blaming geometry.
        if (!selected && movementError && error?.approach?.reason === 'no_openable_stand' && !this.connectionAbortController.signal.aborted) throw movementError
        if (!selected || attempt >= 3 || error?.code?.startsWith('CUSHION_') || this.connectionAbortController.signal.aborted) throw error
        movementError = error
        // A stall en route says nothing about the tunnel's only opening
        // station. Re-resolve it once after unsticking, from the new feet.
        const retryStation = attempt === 1 && error.code === 'PATH_STALLED' && this.isCylinderMode() && !this.bot.vehicle
        if (!retryStation) excluded.add(selected.position.toString())
        this.trace('move', 'container_approach_retry', {
          chest: this.describeChest(chest),
          target: selected.position,
          retryStation,
          attempt,
          reason: error?.approach?.reason || error?.message || String(error)
        })
        await new Promise(resolve => setImmediate(resolve))
      }
    }
  }

  // 等容器附近区块加载：目标桶周围一圈（走位/站位的支撑格）任一未加载就等，
  // 最多 containerChunkWaitMs。返回 true = 区块已齐（本来已加载或等到了）；
  // false = 等满超时仍未齐（或等待中连接断开），交回调用方按原错误抛。
  async waitForContainerChunks (chest, reason = 'unloaded') {
    const center = new Vec3(chest.x, chest.y, chest.z)
    const positions = []
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        for (let dy = -2; dy <= 2; dy++) positions.push(center.offset(dx, dy, dz))
      }
    }
    const missing = () => positions.some(position => !this.bot.blockAt(position))
    if (!missing()) return true
    const waitMs = Math.max(0, Number(this.config?.timing?.containerChunkWaitMs ?? 5000))
    if (!waitMs) return false
    const deadline = Date.now() + waitMs
    this.trace('move', 'container_chunk_wait_start', {
      chest: this.describeChest(chest),
      reason,
      waitMs,
      decision: '容器所在区块未加载，等待服务器下发区块数据'
    })
    while (missing() && Date.now() < deadline) {
      if (this.isClientClosed() || this.connectionAbortController.signal.aborted) break
      await sleep(100)
    }
    const loaded = !missing()
    this.trace('move', 'container_chunk_wait_end', {
      chest: this.describeChest(chest),
      loaded,
      waitedMs: Math.max(0, waitMs - Math.max(0, deadline - Date.now()))
    })
    return loaded
  }

  async gotoContainerApproach (chest, { excluded, usePlanned, onSelected }) {
    const origin = this.bot.entity.position
    let cushionArrival = false
    const planned = usePlanned ? chest.approach : null
    const alreadyAtPlannedFeet = planned?.status === 'ready' && planned.position && !this.bot.vehicle &&
      !containerApproach.navigationActive(this) &&
      Math.hypot(origin.x - planned.position.x, origin.y - planned.position.y, origin.z - planned.position.z) <= 0.001
    if (alreadyAtPlannedFeet) {
      const arrived = containerApproach.resolveContainerApproach(this, chest, { fromPosition: origin, currentOnly: true })
      if (arrived.status === 'ready') {
        onSelected(arrived)
        this.traceContainerApproach(chest, arrived, origin)
        return arrived
      }
    }
    // A route's chosen feet/click descriptor wins while still valid. Never swap
    // it for a barrel center or a generic GoalNear during execution.
    let approach = containerApproach.validateContainerApproach(this, chest, planned, { fromPosition: origin })
    if (approach.status !== 'ready') approach = this.resolveContainerApproach(chest, { fromPosition: origin, excluded })
    else this.traceContainerApproach(chest, approach, origin)
    if (approach.status !== 'ready') throw this.containerApproachError(approach)
    onSelected(approach)
    if (approach.distance > 0.001 && this.cushionMovementEnabled) {
      const travel = await this.ensureCushionTravel().approach({
        target: approach.position,
        maxHops: this.config.travel?.cushion?.maxHops ?? 128,
        arrivalRadius: 2
      })
      if (this.bot.vehicle || travel?.mountUnsettled) {
        const error = new Error('cushion dismount remains unsettled; container residual path is blocked')
        error.code = this.bot.vehicle ? 'CUSHION_DISMOUNT_FAILED' : 'CUSHION_MOUNT_UNSETTLED'
        throw error
      }
      if (this.cushionMovementEnabled && (travel?.outcome === 'cancelled' || travel?.reason === 'CANCELLED' || travel?.reason === 'CUSHION_CONTROL_FAILED')) {
        const error = new Error('cushion container approach was cancelled or could not prepare safe controls')
        error.code = travel?.reason === 'CUSHION_CONTROL_FAILED' ? 'CUSHION_CONTROL_FAILED' : 'CUSHION_ROUTE_CANCELLED'
        error.cancelReason = travel?.cancelReason || null
        throw error
      }
      cushionArrival = travel?.outcome === 'arrived' && travel?.fallbackPath !== true
    }
    const current = this.bot.entity.position
    const validationPosition = this.containerApproachCheckPosition(current, approach, cushionArrival)
    // A cushion's two-block arrival radius is NOT success for a container.
    // Cushion dismounts can briefly retain their 0.25-block seat height. Ignore
    // only that Y offset here; horizontal residual movement remains required.
    approach = containerApproach.validateContainerApproach(this, chest, approach, { fromPosition: validationPosition })
    if (approach.status !== 'ready') throw this.containerApproachError(approach)
    if (approach.distance > 0.15) {
      if (!this.bot.pathfinder) throw this.containerApproachError({ status: 'unknown', reason: 'pathfinder_unavailable' })
      await this.gotoWithMovements(approach.goal, `container stand ${this.describePosition(approach.position)}`)
    }
    const landed = this.bot.entity.position
    const arrivalPosition = this.containerApproachCheckPosition(landed, approach, cushionArrival)
    if (arrivalPosition.distanceTo(approach.position) > 0.75) throw this.containerApproachError({ status: 'unreachable', reason: 'planned_stand_not_reached' })
    const arrived = containerApproach.resolveContainerApproach(this, chest, { fromPosition: arrivalPosition, currentOnly: true })
    this.traceContainerApproach(chest, arrived, landed)
    if (arrived.status !== 'ready') throw this.containerApproachError(arrived)
    if (cushionArrival) arrived.cushionArrival = true
    return arrived
  }

  ensureCushionTravel () {
    if (!this.cushionTravel) {
      this.cushionTravel = new CushionTravelController({
        bot: this.bot,
        botId: this.botId,
        config: this.config,
        leaseRegistry: this.cushionLeaseRegistry,
        isEnabled: () => this.cushionMovementEnabled,
        isDebugEnabled: () => this.cushionTravelDebugEnabled,
        logger: line => this.cushionLogWriter(line),
        debugLogger: line => this.cushionTravelDebugWriter(line)
      })
    }
    return this.cushionTravel
  }

  cushionTravelDebugActive () {
    return Boolean(this.cushionTravelDebugEnabled)
  }

  writeCushionTravelDebug (event, context = {}, fields = {}) {
    if (!this.cushionTravelDebugActive()) return
    try {
      const position = this.bot.entity?.position
      const vehicle = this.bot.vehicle
      let elapsedMs = null
      if (Number.isFinite(Number(context.startedAt))) elapsedMs = Math.max(0, Date.now() - Number(context.startedAt))
      const record = {
        timestamp: new Date().toISOString(),
        botId: this.botId,
        routeId: context.routeId || null,
        event,
        elapsedMs,
        dimension: String(this.bot.game?.dimension ?? this.bot.game?.dimensionName ?? 'unknown'),
        position: position ? { x: Number(position.x), y: Number(position.y), z: Number(position.z) } : null,
        vehicle: vehicle
          ? {
              id: Number.isFinite(Number(vehicle.id)) ? Number(vehicle.id) : null,
              name: String(vehicle.name || ''),
              position: vehicle.position
                ? { x: Number(vehicle.position.x), y: Number(vehicle.position.y), z: Number(vehicle.position.z) }
                : null
            }
          : null,
        cushionMovementEnabled: Boolean(this.cushionMovementEnabled),
        ...fields
      }
      this.cushionTravelDebugWriter(`[cushion-travel-debug] ${JSON.stringify(record)}`)
    } catch {}
  }

  setCushionTravelDebugEnabled (enabled) {
    this.cushionTravelDebugEnabled = Boolean(enabled)
    return this.cushionTravelDebugEnabled
  }

  setCushionMovementEnabled (enabled) {
    const next = Boolean(enabled)
    if (next) this.ensureCushionTravel()
    this.cushionMovementEnabled = next
    if (!next) this.abortCushionTravel('mode disabled')
    return next
  }

  abortCushionTravel (reason = 'cancelled') {
    this.cushionTravel?.abort?.(reason)
  }

  hasActiveCushionTravel () {
    return Boolean(this.cushionTravel?.active)
  }

  isCylinderMode () {
    const mode = String(this.config.warehouse?.layoutMode || this.config.warehouse?.mode || 'normal').toLowerCase()
    return mode === 'cylinder'
  }

  cylinderConfig () {
    return this.config.warehouse?.cylinder || {}
  }

  cylinderAxis () {
    const axis = String(this.cylinderConfig().axis || 'x').toLowerCase()
    return axis === 'z' ? 'z' : 'x'
  }

  cylinderTunnelCenter (fromPosition = this.bot.entity?.position) {
    const cylinder = this.cylinderConfig()
    const configured = cylinder.tunnelCenter || cylinder.center || {}
    const home = this.homePosition || fromPosition

    const fallback = {
      x: home ? Math.floor(home.x) : 0,
      y: home ? Math.floor(home.y) : 0,
      z: home ? Math.floor(home.z) : 0
    }

    return {
      x: this.optionalInteger(configured.x, fallback.x),
      y: this.optionalInteger(configured.y, fallback.y),
      z: this.optionalInteger(configured.z, fallback.z)
    }
  }

  optionalInteger (value, fallback) {
    if (value === undefined || value === null || value === '') return fallback
    const parsed = Number(value)
    return Number.isFinite(parsed) ? Math.floor(parsed) : fallback
  }

  async gotoCylinderContainerStand (chest) {
    await this.gotoForContainer(chest)
    return true
  }

  getCylinderStandCandidates (stand, fromPosition = this.bot.entity.position) {
    const yOffsets = this.cylinderConfig().yOffsets
    const configuredOffsets = Array.isArray(yOffsets) && yOffsets.length
      ? yOffsets.map(value => Number.parseInt(value, 10)).filter(Number.isFinite)
      : [0, -1, 1]
    const positions = []
    const seen = new Set()

    for (const dy of configuredOffsets) {
      const pos = stand.offset(0, dy, 0)
      const key = `${pos.x},${pos.y},${pos.z}`
      if (seen.has(key)) continue
      seen.add(key)
      if (this.isStandable(pos)) positions.push(pos)
    }

    const botPos = fromPosition
    return positions.sort((a, b) => {
      const da = a.offset(0.5, 0, 0.5).distanceTo(botPos)
      const db = b.offset(0.5, 0, 0.5).distanceTo(botPos)
      return da - db
    })
  }

  expectedContainerSlots () {
    return this.config.warehouse?.containerSlots || 27
  }

  containerContentItems (container) {
    return this.windowItemsInRange(container, 0, this.expectedContainerSlots())
  }

  windowItemsInRange (window, start, end) {
    if (Array.isArray(window.slots)) {
      const items = []
      for (let slot = start; slot < Math.min(end, window.slots.length); slot++) {
        const item = window.slots[slot]
        // Mineflayer remaps shared Item.slot values when copying inventory.
        // The window array owns the index; copy without changing the shared Item.
        if (item && item.count > 0) items.push(item.slot === slot ? item : Object.assign(Object.create(Object.getPrototypeOf(item)), item, { slot }))
      }
      return items
    }
    const items = start === 0 && typeof window.containerItems === 'function'
      ? window.containerItems()
      : window.items()
    return items.filter(item => item?.count > 0 && Number.isInteger(item.slot) && item.slot >= start && item.slot < end)
  }

  warnUnexpectedContainerWindow (container, chest) {
    if (Number.isInteger(container.inventoryStart) && container.inventoryStart !== this.expectedContainerSlots()) {
      this.debug(`container window size ${container.inventoryStart} for ${this.describeChest(chest)}; using first ${this.expectedContainerSlots()} slots as barrel contents`)
    }
  }

  ensureSafeHandForContainerOpen () {
    if (!this.isUnsafeContainerOpenHeldItem(this.bot.heldItem)) return

    const safeSlot = this.findSafeContainerOpenHotbarSlot()
    if (safeSlot === null) {
      this.debug(`held item ${this.bot.heldItem.name} may open a server GUI, but no safe hotbar slot is available`)
      return
    }

    this.debug(`switch hotbar ${this.bot.quickBarSlot} -> ${safeSlot} before opening container; held=${this.bot.heldItem.name}`)
    this.bot.setQuickBarSlot(safeSlot)
  }

  isUnsafeContainerOpenHeldItem (item) {
    if (!item) return false
    const itemName = String(item.name || '').replace(/^minecraft:/, '').toLowerCase()
    // 刷怪蛋右键会生成生物而不是开箱；服务器特殊物品也常用刷怪蛋 id 做皮肤，一律视为不安全。
    if (itemName.endsWith('_spawn_egg')) return true
    const unsafeNames = this.config.warehouse?.containerOpenUnsafeHeldItems || ['flint']
    return unsafeNames.some(name => String(name || '').replace(/^minecraft:/, '').toLowerCase() === itemName)
  }

  findSafeContainerOpenHotbarSlot () {
    const start = this.bot.QUICK_BAR_START || 36
    let firstNonFlint = null

    for (let slot = 0; slot < 9; slot++) {
      if (slot === this.bot.quickBarSlot) continue
      const item = this.bot.inventory.slots[start + slot]
      if (!item) return slot
      if (firstNonFlint === null && !this.isUnsafeContainerOpenHeldItem(item)) {
        firstNonFlint = slot
      }
    }

    return firstNonFlint
  }

  closeLingeringWindow () {
    const window = this.bot.currentWindow
    if (!window) return
    // 超时后服务器仍可能迟到下发窗口；不清掉会在下一次开箱时干扰交互。
    this.debug('closing lingering window before opening container')
    try { this.bot.closeWindow(window) } catch {}
  }

  closeContainerQuietly (container) {
    if (!container) return
    try {
      container.close()
    } catch (error) {
      // 关窗只是收尾动作；失败时静默记日志，避免 finally 里抛错掩盖真实业务异常。
      this.debug(`close container failed: ${error?.message || error}`)
    }
  }

  timeoutForOpenAttempt (attempt) {
    const raw = this.config.timing?.openContainerTimeoutsMs
    const schedule = Array.isArray(raw)
      ? raw.map(value => Number(value)).filter(value => Number.isFinite(value) && value > 0)
      : []
    if (!schedule.length) return Number(this.config.timing?.openContainerTimeoutMs) || 8000
    // 次数超出配置表时沿用最后一档超时。
    return schedule[Math.min(attempt, schedule.length - 1)]
  }

  async openContainerBlock (block, timeoutMs = this.timeoutForOpenAttempt(0), approach = null) {
    const chest = { x: block.position.x, y: block.position.y, z: block.position.z, blockName: block.name }
    const current = this.bot.entity.position
    const ignoreFeetHeight = approach?.cushionArrival === true
    const validationPosition = this.containerApproachCheckPosition(current, approach, ignoreFeetHeight)
    const checked = approach
      ? containerApproach.validateContainerApproach(this, chest, approach, { fromPosition: validationPosition })
      : containerApproach.resolveContainerApproach(this, chest, { fromPosition: validationPosition, currentOnly: true })
    if (checked.status !== 'ready') throw this.containerApproachError(checked)
    const clickPosition = checked.click.blockPosition
    const candidates = this.getContainerOpenCandidates(block).filter(candidate => candidate.position.equals(clickPosition))
    const errors = []

    for (const candidate of candidates) {
      const distance = this.bot.entity.position.distanceTo(candidate.position)
      const direction = checked.click.face
      this.debug(`opening ${this.describeBlock(candidate)} distance=${distance.toFixed(2)} face=${this.describeVector(direction)}`)
      try {
        this.closeLingeringWindow()
        await this.lookAtBlock(candidate)
        this.ensureSafeHandForContainerOpen()
        const ready = containerApproach.validateContainerApproach(this, chest, checked)
        const actualPosition = this.containerApproachCheckPosition(this.bot.entity.position, approach, ignoreFeetHeight)
        const actual = containerApproach.resolveContainerApproach(this, chest, { fromPosition: actualPosition, currentOnly: true })
        if (ready.status !== 'ready') throw this.containerApproachError(ready)
        if (actual.status !== 'ready' || !actual.click.blockPosition.equals(clickPosition) || !actual.click.face.equals(direction) || actual.click.point.distanceTo(checked.click.point) > 0.02) {
          throw this.containerApproachError({ status: 'unreachable', reason: 'click_position_changed' })
        }
        const container = await this.withTimeout(
          this.bot.openContainer(candidate, direction, checked.click.point),
          timeoutMs,
          `打开箱子超时 ${this.describeBlock(candidate)} face=${this.describeVector(direction)}`
        )
        // 服务器偶尔会在开箱瞬间又立即关窗（卡顿/反作弊），bot.openContainer 会 resolve 出空窗口；
        // 这里不能把空窗口当成功返回，否则下游 countContainerItem(null) 与 finally 里的
        // container.close() 会连环报 "Cannot read properties of null (reading 'close')" 并掩盖真实错误。
        if (!container) {
          throw new Error(`打开箱子后没有收到窗口 ${this.describeBlock(candidate)} face=${this.describeVector(direction)}`)
        }
        this.warnUnexpectedContainerWindow(container, {
          blockName: candidate.name,
          x: candidate.position.x,
          y: candidate.position.y,
          z: candidate.position.z
        })
        return container
      } catch (error) {
        if (error?.code === 'FATAL_PROTOCOL_READ' || this.connectionAbortController.signal.aborted) throw error
        errors.push(`${this.describeBlock(candidate)} face=${this.describeVector(direction)} ${error.message}`)
        this.debug(`open attempt failed: ${errors.at(-1)}`)
      }
    }

    const failure = new Error(errors.join(' ; '))
    // 全部候选方块都只是超时或空窗口（而非协议错误等）时，允许上层关窗后重试。
    failure.allOpenTimeouts = errors.every(message => message.includes('打开箱子超时') || message.includes('没有收到窗口'))
    // 失败原因打标，供搜桶分流：refused 表示服务器只发了 close_window、
    // 明确拒绝了这次开箱，与桶里实际有多少东西无关，不能当成空桶。
    failure.openResult = errors.every(message => message.includes('没有收到窗口')) ? 'refused' : 'timeout'
    throw failure
  }

  getContainerOpenCandidates (block) {
    const candidates = [block]
    const offsets = [
      new Vec3(1, 0, 0),
      new Vec3(-1, 0, 0),
      new Vec3(0, 0, 1),
      new Vec3(0, 0, -1)
    ]

    for (const offset of offsets) {
      const other = this.bot.blockAt(block.position.plus(offset))
      if (other && other.name === block.name && this.isSameDoubleContainer(block, other)) {
        candidates.push(other)
      }
    }

    return candidates
  }

  isSameDoubleContainer (a, b) {
    try {
      const ap = a.getProperties?.() || {}
      const bp = b.getProperties?.() || {}
      return ap.facing === bp.facing && ap.type !== bp.type && ap.type !== 'single' && bp.type !== 'single'
    } catch {
      return false
    }
  }

  getInteractionDirection (block) {
    const botPos = this.bot.entity.position
    const center = block.position.offset(0.5, 0.5, 0.5)
    const dx = botPos.x - center.x
    const dz = botPos.z - center.z

    if (Math.abs(dx) >= Math.abs(dz)) {
      return new Vec3(dx >= 0 ? 1 : -1, 0, 0)
    }
    return new Vec3(0, 0, dz >= 0 ? 1 : -1)
  }

  async gotoNear (x, y, z) {
    if (!this.bot.pathfinder) return
    let debugContext = { routeId: null, startedAt: null }
    if (this.cushionTravelDebugActive()) {
      const startedAt = Date.now()
      this.cushionTravelDebugSequence++
      debugContext = {
        routeId: `${this.botId}:warehouse:${startedAt.toString(36)}:${this.cushionTravelDebugSequence}`,
        startedAt
      }
    }
    const target = { x, y, z }
    this.writeCushionTravelDebug('goto_request', debugContext, {
      mode: this.cushionMovementEnabled ? 'cushion' : 'path',
      target,
      pathfinderAvailable: true
    })
    if (this.cushionMovementEnabled) {
      const options = {
        target,
        maxHops: this.config.travel?.cushion?.maxHops ?? 128,
        arrivalRadius: 2,
        ...(debugContext.routeId ? { routeId: debugContext.routeId } : {})
      }
      this.writeCushionTravelDebug('cushion_mode_request', debugContext, {
        mode: 'cushion',
        target,
        options
      })
      let result
      try {
        result = await this.ensureCushionTravel().approach(options)
      } catch (error) {
        this.writeCushionTravelDebug('cushion_route_error', debugContext, {
          mode: 'cushion',
          error: {
            code: error?.code || null,
            message: error?.message || String(error),
            stack: typeof error?.stack === 'string' ? error.stack : null
          }
        })
        throw error
      }
      this.writeCushionTravelDebug('cushion_route_result', debugContext, {
        mode: 'cushion',
        result,
        dismounted: !this.bot.vehicle
      })
      if (this.bot.vehicle) {
        const error = new Error('cushion vehicle remained attached; residual path is blocked')
        error.code = 'CUSHION_DISMOUNT_FAILED'
        this.writeCushionTravelDebug('cushion_fallback_blocked', debugContext, {
          mode: 'cushion',
          reason: error.code,
          message: error.message
        })
        throw error
      }
      if (result?.mountUnsettled) {
        const error = new Error('cushion mount remains unsettled; residual path is blocked')
        error.code = 'CUSHION_MOUNT_UNSETTLED'
        this.writeCushionTravelDebug('cushion_fallback_blocked', debugContext, {
          mode: 'cushion',
          reason: error.code,
          message: error.message
        })
        throw error
      }
      if (result?.outcome === 'arrived') {
        this.writeCushionTravelDebug('cushion_route_complete', debugContext, {
          mode: 'cushion',
          outcome: result.outcome
        })
        return result
      }
      const cancelled = result?.outcome === 'cancelled' || result?.reason === 'CANCELLED'
      const controlFailed = result?.reason === 'CUSHION_CONTROL_FAILED'
      if ((cancelled || controlFailed) && this.cushionMovementEnabled) {
        const error = new Error(cancelled
          ? `坐垫路线已取消${result?.cancelReason ? `：${result.cancelReason}` : ''}`
          : '坐垫路线无法准备安全的交互控制状态')
        error.code = cancelled ? 'CUSHION_ROUTE_CANCELLED' : 'CUSHION_CONTROL_FAILED'
        error.cancelReason = result?.cancelReason || null
        this.writeCushionTravelDebug('cushion_route_cancelled', debugContext, {
          mode: 'cushion',
          reason: error.code,
          cancelReason: error.cancelReason
        })
        throw error
      }
      this.writeCushionTravelDebug('path_mode_selected', debugContext, {
        mode: 'path',
        target,
        reason: cancelled
          ? 'CUSHION_MODE_DISABLED'
          : result ? 'CUSHION_ROUTE_INCOMPLETE' : 'CUSHION_ROUTE_NULL',
        cushionOutcome: result?.outcome || null
      })
    } else {
      this.writeCushionTravelDebug('path_mode_selected', debugContext, {
        mode: 'path',
        target,
        reason: 'CUSHION_MOVEMENT_DISABLED'
      })
    }
    return this.gotoNearWithPathfinder(x, y, z, { debugContext, target })
  }

  async gotoNearWithPathfinder (x, y, z, debug = {}) {
    const debugContext = debug.debugContext || { routeId: null, startedAt: null }
    let candidates
    try {
      this.setupMovements()
      candidates = this.getStandPositionsAround(x, y, z)
    } catch (error) {
      this.writeCushionTravelDebug('path_setup_error', debugContext, {
        mode: 'path',
        target: debug.target || { x, y, z },
        error: {
          code: error?.code || null,
          message: error?.message || String(error),
          stack: typeof error?.stack === 'string' ? error.stack : null
        }
      })
      throw error
    }
    this.writeCushionTravelDebug('path_start', debugContext, {
      mode: 'path',
      target: debug.target || { x, y, z },
      candidates: candidates.map(pos => ({ x: pos.x, y: pos.y, z: pos.z }))
    })
    this.debug(`stand candidates for ${x},${y},${z}: ${candidates.map(pos => this.describeGridPosition(pos)).join(' | ') || 'none'}`)

    for (const pos of candidates) {
      const standStartedAt = Date.now()
      try {
        this.debug(`path try stand ${this.describeGridPosition(pos)} for target ${x},${y},${z}`)
        this.writeCushionTravelDebug('path_candidate_attempt', debugContext, {
          mode: 'path',
          candidate: { x: pos.x, y: pos.y, z: pos.z }
        })
        await this.gotoGoalWithRecovery(new GoalBlock(pos.x, pos.y, pos.z), `stand ${this.describeGridPosition(pos)}`)
        const standTookMs = Date.now() - standStartedAt
        if (standTookMs > 3000) this.debug(`path try stand took ${standTookMs}ms`)
        this.writeCushionTravelDebug('path_finished', debugContext, {
          mode: 'path',
          outcome: 'success',
          candidate: { x: pos.x, y: pos.y, z: pos.z }
        })
        return
      } catch (error) {
        const standTookMs = Date.now() - standStartedAt
        if (standTookMs > 3000) this.debug(`path try stand took ${standTookMs}ms`)
        this.debug(`path candidate failed ${this.describeGridPosition(pos)}: ${error.message}`)
        this.writeCushionTravelDebug('path_candidate_failed', debugContext, {
          mode: 'path',
          candidate: { x: pos.x, y: pos.y, z: pos.z },
          error: {
            code: error?.code || null,
            message: error?.message || String(error)
          }
        })
      }
    }

    this.debug(`path fallback GoalNear for ${x},${y},${z}`)
    this.writeCushionTravelDebug('path_fallback', debugContext, {
      mode: 'path',
      target: { x, y, z },
      reason: 'NO_STAND_CANDIDATE_SUCCEEDED'
    })
    try {
      await this.gotoGoalWithRecovery(new GoalNear(x, y, z, 2), `near ${x},${y},${z}`)
    } catch (error) {
      this.writeCushionTravelDebug('path_error', debugContext, {
        mode: 'path',
        target: { x, y, z },
        error: {
          code: error?.code || null,
          message: error?.message || String(error),
          stack: typeof error?.stack === 'string' ? error.stack : null
        }
      })
      throw error
    }
    this.writeCushionTravelDebug('path_finished', debugContext, {
      mode: 'path',
      outcome: 'success',
      fallback: true
    })
  }

  setupMovements () {
    if (!this.bot.pathfinder) return
    this.bot.pathfinder.setMovements(warehouseMovements(this.bot))
  }

  async gotoWithMovements (goal, label) {
    this.setupMovements()
    await this.gotoGoalWithRecovery(goal, label)
  }

  getStandPositionsAround (x, y, z, fromPosition = this.bot.entity.position) {
    const offsets = [
      [1, 0], [-1, 0], [0, 1], [0, -1],
      [1, 1], [1, -1], [-1, 1], [-1, -1],
      [2, 0], [-2, 0], [0, 2], [0, -2],
      [2, 1], [2, -1], [-2, 1], [-2, -1],
      [1, 2], [-1, 2], [1, -2], [-1, -2]
    ]
    const yCandidates = [y, y - 1, y + 1]
    const positions = []
    const seen = new Set()

    for (const standY of yCandidates) {
      for (const [dx, dz] of offsets) {
        const pos = new Vec3(x + dx, standY, z + dz)
        const key = `${pos.x},${pos.y},${pos.z}`
        if (seen.has(key)) continue
        seen.add(key)
        if (this.isStandable(pos)) positions.push(pos)
      }
    }

    const botPos = fromPosition
    return positions.sort((a, b) => {
      const da = a.offset(0.5, 0, 0.5).distanceTo(botPos)
      const db = b.offset(0.5, 0, 0.5).distanceTo(botPos)
      return da - db
    })
  }

  isStandable (pos) {
    const ctx = containerApproach.context(this)
    const surfaces = containerApproach.surfacesAt(ctx, pos)
    return surfaces.positions.some(position => containerApproach.standingAt(ctx, position).status === 'ready')
  }

  isPassable (block) {
    return !block || block.boundingBox === 'empty'
  }

  isSupportBlock (block) {
    return Boolean(block && block.boundingBox !== 'empty')
  }

  async gotoGoalWithRecovery (goal, label) {
    const timeoutMs = this.config.timing.pathTimeoutMs || 15000
    const noProgressMs = this.config.timing.pathNoProgressMs || 4000
    let timeout
    let progressTimer
    let lastPos = this.bot.entity.position.clone()
    let lastProgressAt = Date.now()

    const progressPromise = new Promise((resolve, reject) => {
      timeout = setTimeout(() => reject(new Error(`寻路超时 ${label}`)), timeoutMs)
      progressTimer = setInterval(() => {
        const current = this.bot.entity.position
        const moved = current.distanceTo(lastPos)
        if (moved > 0.25) {
          lastPos = current.clone()
          lastProgressAt = Date.now()
          return
        }
        if (Date.now() - lastProgressAt > noProgressMs) {
          const error = new Error(`寻路卡住 ${label} at ${this.describePosition(current)}`)
          error.code = 'PATH_STALLED'
          reject(error)
        }
      }, 500)
    })

    try {
      await Promise.race([
        this.bot.pathfinder.goto(goal),
        progressPromise
      ])
    } catch (error) {
      this.bot.pathfinder.stop()
      this.bot.clearControlStates()
      await this.unstuckStep()
      throw error
    } finally {
      clearTimeout(timeout)
      clearInterval(progressTimer)
      this.bot.clearControlStates()
    }
  }

  async unstuckStep () {
    this.debug(`unstuck step from ${this.describePosition(this.bot.entity.position)}`)
    this.bot.setControlState('back', true)
    this.bot.setControlState('jump', true)
    await sleep(350)
    this.bot.clearControlStates()
    await sleep(150)
  }

  async lookAtBlock (block) {
    const center = block.position.offset(0.5, 0.5, 0.5)
    await this.bot.lookAt(center, true)
    await sleep(100)
  }

  async withTimeout (promise, ms, message) {
    this.assertConnectionHealthy()
    const signal = this.connectionAbortController.signal
    let timer
    let onAbort
    try {
      return await Promise.race([
        promise,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(new Error(message)), ms)
        }),
        new Promise((resolve, reject) => {
          onAbort = () => reject(signal.reason || new Error('Minecraft 连接已断开。'))
          signal.addEventListener('abort', onAbort, { once: true })
        })
      ])
    } finally {
      clearTimeout(timer)
      if (onAbort) signal.removeEventListener('abort', onAbort)
    }
  }

  describeChest (chest) {
    return `${chest.blockName}@${chest.x},${chest.y},${chest.z}`
  }

  describeBlock (block) {
    let props = ''
    try {
      props = JSON.stringify(block.getProperties?.() || {})
    } catch {
      props = '{}'
    }
    return `${block.name}@${block.position.x},${block.position.y},${block.position.z}${props}`
  }

  describePosition (pos) {
    return `${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)}`
  }

  describeGridPosition (pos) {
    return `${pos.x},${pos.y},${pos.z}`
  }

  describeVector (vec) {
    return `${vec.x},${vec.y},${vec.z}`
  }

  async collectNearbyDropsUntil (deadlineMs, shouldStop) {
    const radius = this.config.warehouse.pickupRadius || 2
    this.debug(`collect drops start radius=${radius} until=${new Date(deadlineMs).toISOString()}`)
    if (!this.localDelivery) this.setupMovements()
    while (Date.now() < deadlineMs && !shouldStop()) {
      // In local mode players drop directly at the bot. Do not chase stray
      // items down an aisle or follow someone out of the warehouse.
      if (this.localDelivery) {
        await sleep(250)
        continue
      }
      const entity = this.nearestDroppedItem()
      if (entity) {
        try {
          await this.gotoGoalWithRecovery(
            new GoalNear(entity.position.x, entity.position.y, entity.position.z, 1),
            `drop ${this.describePosition(entity.position)}`
          )
        } catch (error) {
          this.debug(`drop path failed: ${error.message}`)
          await sleep(250)
        }
      } else {
        await sleep(250)
      }
    }
    this.debug('collect drops end')
  }

  async waitForPickupSettle (options = {}) {
    const maxMs = Number(options.maxMs ?? this.config.timing.pickupSettleMs ?? 3500)
    const stableMs = Number(options.stableMs ?? this.config.timing.pickupStableMs ?? 700)
    const intervalMs = 100
    const startedAt = Date.now()
    let stableSince = Date.now()
    let lastSignature = this.inventorySignature()

    while (Date.now() - startedAt < maxMs) {
      await sleep(intervalMs)
      const signature = this.inventorySignature()
      const hasNearbyDrop = Boolean(this.nearestDroppedItem())
      // 背包已满时脚边掉落物永远吸不进（满出来的那件），等它被吸走只会
      // 白转满整个 maxMs 超时（曾 4 秒空等）；满包即视为已收干净。
      const inventoryFull = this.bot.inventory.emptySlotCount() === 0
      if (signature !== lastSignature || (hasNearbyDrop && !inventoryFull)) {
        lastSignature = signature
        stableSince = Date.now()
        continue
      }
      if (Date.now() - stableSince >= stableMs) break
    }

    this.debug(`pickup settled inventory=${this.inventorySummaryForDebug()} nearbyDrop=${Boolean(this.nearestDroppedItem())}`)
  }

  inventorySignature () {
    return this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      .map(item => `${item.itemKey}:${item.amount}`)
      .sort()
      .join('|')
  }

  inventorySummaryForDebug () {
    const items = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    const total = items.reduce((sum, item) => sum + item.amount, 0)
    const held = this.bot.heldItem ? `${this.bot.heldItem.name} x${this.bot.heldItem.count}` : 'empty'
    return `${items.length} types/${total} items held=${held}`
  }

  nearestDroppedItem () {
    const botPos = this.bot.entity.position
    let best = null
    let bestDistance = Infinity
    for (const entity of Object.values(this.bot.entities)) {
      if (entity.name !== 'item') continue
      const distance = entity.position.distanceTo(botPos)
      if (distance < bestDistance && distance <= (this.config.warehouse.pickupRadius || 2)) {
        best = entity
        bestDistance = distance
      }
    }
    return best
  }

  async dropInventoryToPlayer (username) {
    const dropped = []
    if (this.bot.currentWindow) {
      this.debug(`closing open window before dropping: ${this.bot.currentWindow.type || this.bot.currentWindow.id}`)
      this.bot.closeWindow(this.bot.currentWindow)
      await sleep(150)
    }

    while (this.bot.inventory.items().length) {
      const item = this.bot.inventory.items()[0]
      const normalized = this.catalog.fromPrismarineItem(item)
      const before = this.inventoryCountByItemKey(normalized.itemKey)
      const startedAt = Date.now()
      this.debug(`drop start ${normalized.displayName} x${item.count} slot=${item.slot} to ${username}`)
      await this.lookAtPlayer(username)
      if (this.localDelivery && !this.isLocalPlayerNearby(username)) break
      await this.dropStackFast(item)
      const moved = await this.waitForInventoryDecrease(normalized.itemKey, before)
      if (moved <= 0) {
        throw new Error(`丢出 ${normalized.displayName} 超时，背包数量没有减少。`)
      }
      dropped.push({ ...normalized, amount: moved })
      this.debug(`drop done ${normalized.displayName} x${moved} confirm=${Date.now() - startedAt}ms cooldown=${this.dropIntervalMs()}ms`)
      await this.waitDropCooldown(startedAt)
    }
    return this.mergeItems(dropped)
  }

  async dropItemsToPlayer (username, requestedItems) {
    const requested = this.mergeItems(requestedItems || [])
    if (this.bot.currentWindow) {
      this.debug(`closing open window before dropping selected items: ${this.bot.currentWindow.type || this.bot.currentWindow.id}`)
      this.bot.closeWindow(this.bot.currentWindow)
      await sleep(150)
    }

    const beforeByKey = new Map(requested.map(request => [request.itemKey, this.inventoryCountByItemKey(request.itemKey)]))
    const maxRounds = Math.max(1, Number(this.config.timing?.dropConfirmRounds ?? 3))
    let firstAction = true

    // 整批丢出、末端一次确认：全部丢完后统一对账背包减少量，
    // 没有离开背包的部分在下一轮补丢，而不是逐组等待确认。
    rounds: for (let round = 0; round < maxRounds; round++) {
      const pending = requested
        .map(request => ({
          request,
          amount: Number(request.amount || 0) - (beforeByKey.get(request.itemKey) - this.inventoryCountByItemKey(request.itemKey))
        }))
        .filter(entry => entry.amount > 0)
      if (!pending.length) break

      if (this.localDelivery && !this.isLocalPlayerNearby(username)) break
      await this.lookAtPlayer(username)
      let plannedThisRound = 0
      for (const entry of pending) {
        let remaining = entry.amount
        // 同一轮里丢过的槽位不再重复点：背包槽位要等服务器同步才刷新，
        // 重复点同一堆只有第一次生效，计划量会被虚耗，导致少丢。
        // 个别点击没生效的堆，靠下一轮 pending 对账补丢。
        const droppedSlots = new Set()
        while (remaining > 0) {
          const item = this.bot.inventory.items().find(slot => {
            const normalized = this.catalog.fromPrismarineItem(slot)
            return normalized.itemKey === entry.request.itemKey && !droppedSlots.has(slot.slot)
          })
          if (!item) break
          const normalized = this.catalog.fromPrismarineItem(item)
          const amount = Math.min(remaining, item.count)
          const startedAt = Date.now()
          this.debug(`drop batch ${normalized.displayName} x${amount} slot=${item.slot} round=${round + 1}/${maxRounds}`)
          if (firstAction) {
            this.trace('delivery', 'drop_first_action', { target: username, amount })
            firstAction = false
          }
          if (await this.dropSlotAmountFast(item, amount, username) === false) {
            await this.waitForInventoryIdle(beforeByKey.keys())
            break rounds
          }
          droppedSlots.add(item.slot)
          remaining -= amount
          plannedThisRound += amount
          await this.waitDropCooldown(startedAt)
        }
      }
      if (!plannedThisRound) break
      await this.waitForInventoryIdle(beforeByKey.keys())
    }

    const dropped = []
    for (const request of requested) {
      const before = beforeByKey.get(request.itemKey) || 0
      const moved = Math.min(Number(request.amount || 0), Math.max(0, before - this.inventoryCountByItemKey(request.itemKey)))
      if (moved > 0) dropped.push({ ...request, amount: moved })
    }
    return this.mergeItems(dropped)
  }

  async waitForInventoryIdle (itemKeys) {
    const keys = [...itemKeys]
    if (!keys.length) return
    const pollMs = this.inventoryConfirmPollMs()
    const timeoutMs = Number(this.config.timing.dropConfirmTimeoutMs || 5000)
    const idleMs = Math.max(2 * pollMs, 150)
    const startedAt = Date.now()
    let last = keys.map(key => this.inventoryCountByItemKey(key))
    let idleSince = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      await sleep(pollMs)
      const current = keys.map(key => this.inventoryCountByItemKey(key))
      if (current.some((count, index) => count !== last[index])) {
        last = current
        idleSince = Date.now()
        continue
      }
      if (Date.now() - idleSince >= idleMs) return
    }
  }

  async repairPlayerWithExperienceBottles (username, options = {}) {
    const itemId = String(options.itemId || 'minecraft:experience_bottle')
    const maxDistance = Number(options.maxDistance ?? 4)
    const used = []
    if (this.bot.currentWindow) {
      this.debug(`closing open window before repairing: ${this.bot.currentWindow.type || this.bot.currentWindow.id}`)
      this.bot.closeWindow(this.bot.currentWindow)
      await sleep(150)
    }

    while (true) {
      const target = this.resolvePlayerEntity(username)
      const botPos = this.bot.entity?.position
      if (!target?.position || !botPos) {
        this.debug(`repair stop ${username}: player entity unavailable`)
        break
      }
      const distance = target.position.distanceTo(botPos)
      if (distance > maxDistance) {
        this.debug(`repair stop ${username}: distance=${distance.toFixed(2)} > ${maxDistance}`)
        break
      }

      const item = this.bot.inventory.items().find(entry => this.catalog.fromPrismarineItem(entry).itemId === itemId)
      if (!item) break

      const normalized = this.catalog.fromPrismarineItem(item)
      const before = this.inventoryCountByItemKey(normalized.itemKey)
      const startedAt = Date.now()
      await this.equipItemInHand(item)
      await this.lookAtPlayer(username, 0.35)
      if (this.localDelivery && !this.isLocalPlayerNearby(username)) break
      await this.useHeldItemOnce()
      const moved = await this.waitForInventoryDecrease(normalized.itemKey, before, { intervalMs: this.inventoryConfirmPollMs() })
      if (moved <= 0) throw new Error(`repair item use timed out: ${normalized.displayName}`)
      used.push({ ...normalized, amount: moved })
      this.debug(`repair throw ${normalized.displayName} x${moved} at ${username} confirm=${Date.now() - startedAt}ms cooldown=${this.dropIntervalMs()}ms`)
      await this.waitDropCooldown(startedAt)
    }

    return this.mergeItems(used)
  }

  async dropSlotAmountFast (item, amount, username) {
    const count = Math.max(0, Math.min(Number(amount || 0), Number(item.count || 0)))
    if (count <= 0) return
    if (count >= item.count) {
      if (this.localDelivery && !this.isLocalPlayerNearby(username)) return false
      await this.dropStackFast(item)
      return
    }

    const timeoutMs = Number(this.config.timing.dropConfirmTimeoutMs || 5000)
    for (let index = 0; index < count; index++) {
      if (this.localDelivery && !this.isLocalPlayerNearby(username)) return false
      await this.withTimeout(
        this.bot.clickWindow(item.slot, 0, 4),
        timeoutMs,
        `逐个丢出物品超时 slot=${item.slot}`
      )
    }
  }

  async dropStackFast (item) {
    const timeoutMs = Number(this.config.timing.dropConfirmTimeoutMs || 5000)
    try {
      // Mode 4, button 1 is the vanilla "drop entire stack from slot" action.
      await this.withTimeout(
        this.bot.clickWindow(item.slot, 1, 4),
        timeoutMs,
        `丢出物品点击超时 slot=${item.slot}`
      )
    } catch (error) {
      if (this.localDelivery) throw error
      this.debug(`fast drop failed for ${item.name}@${item.slot}: ${error.message}; fallback tossStack`)
      await this.withTimeout(
        this.bot.tossStack(item),
        timeoutMs,
        `丢出物品超时 ${item.name} x${item.count}`
      )
    }
  }

  async waitForInventoryDecrease (itemKey, before, options = {}) {
    const timeoutMs = Number(options.timeoutMs ?? this.config.timing.dropConfirmTimeoutMs ?? 5000)
    const intervalMs = Math.max(10, Number(options.intervalMs ?? this.inventoryConfirmPollMs()))
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      const after = this.inventoryCountByItemKey(itemKey)
      if (after < before) return before - after
      await sleep(intervalMs)
    }
    return Math.max(0, before - this.inventoryCountByItemKey(itemKey))
  }

  // 等 bot 自身区块就绪。跨维度传送后区块数据未到时，mineflayer 的 physics
  // tick 会因 blockAt 为空而整体跳过：force look 只改本地朝向，转头包靠
  // physics tick 补发；区块未就绪时包根本发不出去，服务器仍按落地旧朝向
  // 处理丢物品（落地朝向恰好朝玩家只是传送插件的巧合）。判断条件与
  // physics tick 的拦截条件保持一致：blockAt(自身位置) 非空。
  async waitForOwnChunkReadyForAim (timeoutMs) {
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      const pos = this.bot.entity?.position
      if (pos && this.bot.blockAt(pos) != null) return true
      await sleep(100)
    }
    return false
  }

  // 丢前瞄准默认对准玩家身体底部中心（脚底坐标）。高瞄点会让丢出方向偏上，
  // 玩家站在台阶、半砖、船等矮位时物品落点会漂。
  async lookAtPlayer (username, yOffset = 0) {
    const entity = this.resolvePlayerEntity(username)
    if (!entity) {
      // 不能静默返回：调用方会按上一次视线丢出物品，等于丢歪。
      throw new Error(`丢前瞄准失败：找不到玩家 ${username} 的实体（区块可能尚未加载）`)
    }
    const chunkTimeoutMs = Number(this.config.timing?.dropAimChunkTimeoutMs ?? 5000)
    if (!await this.waitForOwnChunkReadyForAim(chunkTimeoutMs)) {
      throw new Error(`丢前瞄准失败：bot 所在区块 ${chunkTimeoutMs}ms 内未就绪，转向无法同步，为避免丢歪已中止`)
    }
    const target = entity.position.offset(0, yOffset, 0)
    const botBefore = this.bot.entity
    const beforeYaw = notchYawDeg(botBefore.yaw)
    const beforePitch = notchPitchDeg(botBefore.pitch)
    this.debug(`aim ${username}: bot=${this.describePosition(botBefore.position)} 视角 yaw=${beforeYaw.toFixed(1)}° pitch=${beforePitch.toFixed(1)}°` +
      ` 玩家=${this.describePosition(entity.position)} 碰撞箱=${entity.width ?? '?'}x${entity.height ?? '?'} 目标=${this.describePosition(target)}(yOffset=${yOffset})`)
    const startedAt = Date.now()
    // force：本地朝向一步设到位（不做逐 tick 逼近，瞬间转头）；
    // 转头包由物理心跳在下一个 50ms 补发。
    await this.bot.lookAt(target, true)
    const afterYaw = notchYawDeg(this.bot.entity.yaw)
    const afterPitch = notchPitchDeg(this.bot.entity.pitch)
    // 环形差值：0~180°，表示实际转过的角度
    const turnedDeg = Math.abs(((afterYaw - beforeYaw) % 360 + 540) % 360 - 180)
    this.debug(`aim done ${username}: yaw ${beforeYaw.toFixed(1)}°→${afterYaw.toFixed(1)}°(转${turnedDeg.toFixed(1)}°) pitch ${beforePitch.toFixed(1)}°→${afterPitch.toFixed(1)}° 用时${Date.now() - startedAt}ms`)
    await sleep(100)
  }

  // Use the same UUID identity checks for aiming as for arrival detection.
  resolvePlayerEntity (username) {
    return resolveCurrentPlayerEntity(this.bot, username, name => this.db?.getPlayerByUsername?.(name)?.uuid).entity
  }

  async equipItemInHand (item) {
    if (!item) return
    const expected = this.catalog.fromPrismarineItem(item)
    const heldMatches = () => {
      if (!this.bot.heldItem) return false
      return this.catalog.fromPrismarineItem(this.bot.heldItem).itemKey === expected.itemKey
    }
    if (heldMatches()) return
    if (typeof this.bot.equip === 'function') {
      await this.bot.equip(item, 'hand')
    } else {
      const quickBarStart = this.bot.QUICK_BAR_START || 36
      if (typeof this.bot.setQuickBarSlot !== 'function' || item.slot < quickBarStart || item.slot >= quickBarStart + 9) {
        throw new Error(`cannot equip item in hand: ${item.name || item.itemId || 'item'}`)
      }
      this.bot.setQuickBarSlot(item.slot - quickBarStart)
    }

    const deadline = Date.now() + Math.max(500, Number(this.config.timing?.inventoryUpdateTimeoutMs || 2000))
    while (Date.now() < deadline) {
      if (heldMatches()) {
        this.debug(`equipped ${expected.displayName || expected.itemId} key=${expected.itemKey.slice(-6)} in main hand`)
        return
      }
      await sleep(50)
    }
    throw new Error(`装备潜影盒到主手失败：${expected.displayName || expected.itemId}`)
  }

  async useHeldItemOnce () {
    await this.withTimeout(Promise.resolve().then(async () => {
      this.bot.activateItem(false)
      await sleep(75)
      this.bot.deactivateItem?.()
    }), Number(this.config.timing.useItemTimeoutMs || 3000), 'held item use timed out')
  }

  dropIntervalMs () {
    return Math.max(0, Number(this.config.timing?.dropIntervalMs ?? 250))
  }

  inventoryConfirmPollMs () {
    return Math.max(10, Math.min(25, this.dropIntervalMs() || 25))
  }

  async waitDropCooldown (startedAt) {
    const remaining = this.dropIntervalMs() - (Date.now() - startedAt)
    if (remaining > 0) await sleep(remaining)
  }

  mergeItems (items) {
    const amounts = sumBy(items, item => item.itemKey)
    const firstByKey = new Map(items.map(item => [item.itemKey, item]))
    return [...amounts.entries()].map(([itemKey, amount]) => ({ ...firstByKey.get(itemKey), amount }))
  }
}

module.exports = Warehouse
