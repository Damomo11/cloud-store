const { resolvePlayerEntity: resolveCurrentPlayerEntity } = require('./playerEntityResolver')
const path = require('node:path')
const { clampInt, sanitizeChatText, sleep, sumBy, notchYawDeg, notchPitchDeg } = require('./utils')
const { startTrace, traceEvent, traceSummary, traceStandalone, measureTracePhase, shortKey } = require('./traceLog')
const { runHotReload } = require('./hotReload')
const { planShortages, normalizeItemId } = require('./shortagePlanner')
const { isPlainCraftInput } = require('./craft/ingredients')
const { itemLabel, localizeCraftMessage, formatPlanGap } = require('./craft/messages')
const { findWithdrawPinyinItems } = require('./withdrawPinyin')
const { planWithdrawSources, takeSourcePlan } = require('./withdrawSourcePlan')
const { WITHDRAW_BACKPACK_SLOTS, distributeWithdrawBatches, parallelReceipt } = require('./parallelStorage')
const { ServuxClient, getEarlyPayloadLog, buildRegisterPacket } = require('./servux')
const { nearestEntitySnapshot } = require('./entityDiagnostics')
const { normalizeCushionName } = require('./path/cushion-candidate-planner')
// 每日任务（/daily 菜单查询+自动领取）与基础动作命令：与 bot 托管平台
// （momo-bot-platform smart-runtime）同源移植，平台侧更新时同步维护。
const { queryDailyTasks, formatDailyTask, whisperDailyTasks } = require('./dailyTasks')
// 「做任务」：读今天实际任务→跳过正常游玩→按配置步骤执行→重读领奖。
// dailyQuest 与平台 smart-runtime/dailyQuest.js 字节同源（有测试守护），
// 差异全部通过 options 注入：recipes（JSON 文件）、executeSteps（步骤
// 执行器，走 botActions）、hasItem（物品判定，走 botActions.normalizeItemId）。
const dailyQuest = require('./dailyQuest')
const botActions = require('./botActions')

const REPAIR_BOTTLE_ITEM_ID = 'minecraft:experience_bottle'
const REPAIR_BOTTLE_AMOUNT = 64
const REPAIR_MAX_DISTANCE = 4
const WHOLE_SHULKER_WITHDRAW_THRESHOLD = 1728
const CRAFT_DEBUG_COMMAND = /^!调试\s+合成日志\s+(开|关)$/
const CUSHION_TRAVEL_COMMAND = /^!调试\s+坐垫移动\s+(开|关)$/
const CUSHION_LOG_COMMAND = /^!调试\s+坐垫日志\s+(开|关)$/
const TASK_FUSE_COMMAND = /^!调试\s+任务熔断$/
const TASK_CLEAR_COMMAND = /^!任务清空$/
const CUSHION_DEBUG_COMMAND = /^!调试\s+检测坐垫$/
const DEBUG_GO_COMMAND = /^!调试\s+前往$/
const NEAREST_ENTITY_DEBUG_COMMAND = /^!调试\s+最近实体$/
const CUSHION_DEBUG_RADIUS = 6

// 基础动作命令（上车/下车/拿出/副手/丢弃/攻击/挖掘/右键/放置/移动/注视/kiss）：
// 平台 smart-runtime 同名命令的云仓库版。这些命令即时执行、不进任务池，
// 但与合成/存取货任务互斥（正忙时回“忙”），避免动到任务中的背包/快捷栏。
const BOT_ACTION_COMMANDS = new Set(['上车', '下车', '拿出', '副手', '丢弃', '攻击', '挖掘', '右键', '放置', '移动', '注视', 'kiss'])
// 每日任务 / 停止 / 开始 也不进任务池：菜单互斥锁（每日任务）与
// 开关位（停止/开始）都是即时操作，走任务池会排在忙碌任务后面失去意义。
const INSTANT_BOT_COMMANDS = new Set(['每日任务', '停止', '开始', '做任务'])
// 允许执行基础动作与每日任务的角色：管理员（云仓库侧的权限模型只有管理员
// 一档，没有平台的白名单/黑名单；这些命令会动 bot 本体，不能开放给普通玩家）。
const DAILY_TASK_COMMAND = /^!每日任务$/
const STOP_COMMAND = /^!停止$/
const START_COMMAND = /^!开始$/
// 「做任务」：读当天实际任务并按配置步骤执行（平台「做任务」同源）。
// 步骤配方不进 config.json——单独一个 JSON 文件（config/daily-quest-recipes.json），
// 每次执行时重读：改这一个文件即生效，不用热重载/重启。
const DAILY_QUEST_COMMAND = /^!做任务$/
const DAILY_QUEST_RECIPES_FILE = path.resolve(process.cwd(), 'config', 'daily-quest-recipes.json')
const KISS_COMMAND = /^!kiss(?:\s+([A-Za-z0-9_]{3,16}))?$/

// 交付流水幂等键的进程级盐：任务序号重启归零，不能与旧批次撞键漏记流水。
// 同批次恢复使用持久化键；不同进程的新任务使用新盐。
const DEDUCTION_KEY_SALT = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`

// 热重载的进程级运行标志：群聊命令会被同进程的每只 bot 同时听到，
// 若按 bot 实例各自判重，N 只 bot 会各跑一遍 pull+排队。这里进程级去重，
// 第一只受理，其余直接回复"已在进行中"。
const hotReloadProcessState = { running: false }

// !任务清空 的进程级受理时间戳：防止 N 只 bot 同时听到指令各清一遍、各回一句。
const taskClearProcessState = { lastAt: 0 }

function craftDeliveryNote (result) {
  return Number.isSafeInteger(result.producedAmount)
    ? `本单实际新增 ${result.producedAmount}，原仓当前可取 ${result.availableAmount}。`
    : ''
}

function craftSettlementNotice (result, catalog) {
  if (result.status === 'empty') return '没有待结算的合成任务。'
  if (result.status === 'aborted') return `中断的合成已判失败并释放预留，实物待核对：${localizeCraftMessage(catalog, result.message)}`
  return `中断的合成已判失败，物品已核对并回仓。${result.diffRegistered ? '差异已登记库存异常，请在 Web 管理页复核。' : ''}`
}

// 服务器在 tpa 提示里附带的「点击即执行」按钮指令，藏在消息 JSON 的 extra 树里
const RE_TSL_ACTION = /^\/tsl\s+(tpa|peek)\s+(accept|deny)\s+([A-Za-z0-9_-]+)$/

// 递归捞出消息 JSON 里所有可点击执行的指令（1.20.2 及更早用 clickEvent.value，
// 1.21.5+ 新组件格式用 click_event.command）
function collectClickCommands (json, out = []) {
  if (!json || typeof json !== 'object') return out
  const click = json.clickEvent || json.click_event
  if (click) {
    const command = typeof click.command === 'string' ? click.command : click.value
    const action = String(click.action || 'run_command')
    if (typeof command === 'string' && (action === 'run_command' || action === 'runCommand')) {
      out.push(command.trim())
    }
  }
  const extra = json.extra || json.with
  if (Array.isArray(extra)) extra.forEach(child => collectClickCommands(child, out))
  return out
}

// 只认 /tsl <tpa|peek> <accept|deny> <令牌>：按钮命令来自服务器真实下发的
// clickEvent，令牌对不上就执行不了，防止伪造聊天文本骗机器人跑别的指令
function pickTslAction (commands, kind) {
  const result = { accept: null, deny: null }
  for (const command of commands || []) {
    const match = RE_TSL_ACTION.exec(command)
    if (!match || match[1] !== kind) continue
    if (match[2] === 'accept') result.accept = command
    else result.deny = command
  }
  return result
}

function compactCoordinate (value) {
  const compact = Number(Number(value).toFixed(3))
  return Object.is(compact, -0) ? 0 : compact
}

function aggregateCushionScans (scans) {
  const unique = new Map()
  for (const scan of scans) {
    for (const cushion of scan.cushions) {
      const key = cushion.coordinate
      let row = unique.get(key)
      if (!row) {
        row = {
          coordinate: cushion.coordinate,
          x: cushion.x,
          y: cushion.y,
          z: cushion.z,
          minDistance: cushion.distance,
          observers: []
        }
        unique.set(key, row)
      }
      row.minDistance = Math.min(row.minDistance, cushion.distance)
      if (!row.observers.includes(scan.bot)) row.observers.push(scan.bot)
    }
  }
  return [...unique.values()].sort((a, b) => a.x - b.x || a.y - b.y || a.z - b.z)
}

class CloudStoreService {
  constructor (bot, db, catalog, warehouse, config, taskPool = null, subscriptions = null) {
    this.bot = bot
    this.db = db
    this.catalog = catalog
    this.warehouse = warehouse
    this.config = config
    this.taskPool = taskPool
    this.subscriptions = subscriptions
    this.botId = String(config.server?.botName || config.server?.username || bot.username || 'bot').toLowerCase()
    this.ready = false
    this.connectionInvalidated = false
    this.active = null
    this.deathContext = null
    this.recoveringFromDeath = false
    this.emergencyRescueActive = false
    this.seenMessages = new Map()
    this.craftDebugEnabled = false
    this.cushionMovementEnabled = config.travel?.cushion?.enabled !== false
    this.cushionTravelDebugEnabled = false
    this.craftDebugWriter = line => console.log(line)
    this.cushionDebugWriter = line => console.log(line)
    this.webAuth = null
    // 停止/开始：停止领任务（合成、存取货、修装备都由任务池派发），管理员带
    // bot 出去做任务时用；paused 期间任务池不会把新任务派给本 bot
    // （taskPool.availableWorker 检查）。已在执行中的任务照常完成。
    this.paused = false
    // 基础动作队列：与平台 createBotActionQueue 同款，把玩家连发的多个动作
    // 命令串行化，避免两个动作同时操作 bot（如同时丢弃+切换）。
    this.botActionTail = Promise.resolve()
    // index.js 注入：重启前的全局收尾（断开所有 bot、关订阅/DB）与进程退出。
    this.hotReloadShutdownHook = null
    this.hotReloadExitHook = null
    // 测试注入口：runHotReload 的内部步骤桩（gitPull/waitForIdle/scheduleSuccessorProcess）。
    this.hotReloadStubs = null
  }

  // 26.x 会话按协商版本切换物品字典时同步替换实例（index.js attachCatalog 调用），
  // 与 warehouse.setCatalog 配对；否则物品聚合/指纹仍按启动时的目录计算。
  setCatalog (nextCatalog) {
    if (this.catalog === nextCatalog) return
    this.catalog = nextCatalog
    // 登录后第一次派单再用协商目录构造执行上下文。
    if (this.craftController && !this.craftController.isBusy()) this.craftController = null
    if (this.packingController && !this.packingController.isBusy()) this.packingController = null
  }

  abortCushionTravel (reason = 'cancelled') {
    try {
      this.warehouse?.abortCushionTravel?.(reason)
    } catch (error) {
      console.warn(`[cushion-travel] failed to abort for ${this.botId}: ${error?.message || error}`)
    }
  }

  hasActiveCushionTravel () {
    return this.warehouse?.hasActiveCushionTravel?.() === true
  }

  invalidateConnection (reason = 'connection invalidated') {
    this.abortCushionTravel(reason)
    this.connectionInvalidated = true
    clearTimeout(this.craftAutoRecoveryTimer)
    this.craftAutoRecoveryTimer = null
    this.ready = false
    this.active && (this.active.cancelled = true)
    this.taskAbortController?.abort(new Error(reason))
    this.craftController?.cancel(reason)
    this.packingController?.cancel(reason)
    this.warehouse.invalidateConnection(reason)
  }

  // 链路日志挂载/摘除。warehouse 可能是测试桩或旧实现（没有这两个方法），此时静默跳过。
  attachWarehouseTrace (trace) {
    if (typeof this.warehouse?.attachTrace === 'function') this.warehouse.attachTrace(trace)
  }

  detachWarehouseTrace () {
    if (typeof this.warehouse?.detachTrace === 'function') this.warehouse.detachTrace()
  }

  setWebAuth (webAuth) {
    this.webAuth = webAuth
  }

  // index.js 注入热重载所需的全局收尾与退出实现：
  // shutdownHook 在退出前执行（断开所有 bot、关订阅和 DB）；exitHook 显式退出进程——
  // 不依赖“事件循环自然排空”（残留 handle 会让旧进程变成断了 bot、关了 DB 的僵尸）。
  setHotReloadHooks (shutdownHook, exitHook) {
    this.hotReloadShutdownHook = typeof shutdownHook === 'function' ? shutdownHook : null
    this.hotReloadExitHook = typeof exitHook === 'function' ? exitHook : null
  }

  start () {
    this.db.claimLegacyRecoveryTask(this.botId)
    this.scheduleCraftAutoRecovery()
    this.bot.on('chat', (username, message) => {
      if (username === this.bot.username) return
      this.handleIncoming(username, message, 'chat', { channel: 'public' })
    })

    this.bot.on('whisper', (username, message) => {
      if (username === this.bot.username) return
      this.handleIncoming(username, message, 'whisper', { channel: 'private' })
    })

    this.bot.on('messagestr', (message, position, originalMessage, sender) => {
      this.handleMessageString(message, position, sender, originalMessage)
    })

    this.bot._client.on('player_chat', packet => {
      this.handlePlayerChatPacket(packet)
    })

    this.bot._client.on('system_chat', packet => {
      this.handleSystemChatPacket(packet)
    })

    this.bot.on('death', () => {
      this.handleDeath()
    })

    this.bot.on('respawn', () => {
      if (!this.deathContext) return
      this.withLifecycleRecovery(() => this.handleRespawn()).catch(error => {
        console.error('[death-recovery] failed:', error)
      })
    })

    setTimeout(() => {
      this.withLifecycleRecovery(() => this.recoverPersistedTaskOnSpawn()).catch(error => {
        console.error('[disconnect-recovery] failed:', error)
      }).finally(() => {
        this.ready = !this.connectionInvalidated
        this.taskPool?.dispatch()
      })
    }, 1500)
  }

  handleDeath () {
    console.warn(`[death] bot died. active=${this.active ? `${this.active.type}:${this.active.username}:${this.active.phase || ''}` : 'none'}`)
    this.abortCushionTravel('机器人死亡，坐垫移动已停止。')
    if (this.active) {
      this.active.dead = true
      this.active.cancelled = true
      this.taskAbortController?.abort(new Error('机器人死亡，当前任务中止。'))
      this.deathContext = { ...this.active }
    } else {
      this.deathContext = { type: 'idle', username: '', player: null, phase: 'idle' }
    }
    this.bot.pathfinder?.stop()
    this.craftController?.cancel('机器人死亡，合成已停止并保留恢复记录。')
    this.packingController?.cancel('机器人死亡，装盒已停止并保留恢复记录。')
    this.bot.clearControlStates()
  }

  async handleRespawn () {
    if (!this.deathContext || this.recoveringFromDeath) return
    this.recoveringFromDeath = true
    const context = this.deathContext
    this.deathContext = null

    if (context.type === 'packing' || context.type === 'packing_recovery' || (!context.packingInventoryClean && this.db.hasPendingPacking?.(this.botId))) {
      try { await this.recoverOwnPacking() } finally {
        this.recoveringFromDeath = false
        this.taskPool?.dispatch()
      }
      return
    }

    // The craft controller keeps its lease until every outstanding craft call
    // drains. Do not run generic death cleanup or erase its durable journal.
    if (context.type === 'craft' || context.type === 'craft_recovery' || this.db.hasPendingCraft?.(this.botId)) {
      try {
        this.craftController?.cancel('机器人死亡后等待合成恢复。')
        if (this.taskPool?.hasInFlightCraft?.(this.botId)) {
          await this.taskPool.waitForCraftDrain?.(this.botId)
        }
        if (this.connectionInvalidated) throw new Error('连接已失效，合成恢复留待新连接。')
        if (this.craftController?.isBusy() || this.bot._craftingExecutor?.isBusy()) return
        await this.getCraftController().settleInterrupted()
      } finally {
        this.recoveringFromDeath = false
        this.taskPool?.dispatch()
      }
      return
    }

    const trace = startTrace({
      bot: this.botId,
      kind: 'recovery',
      reason: 'death',
      type: context.type,
      actor: context.username || '',
      phase: context.phase || ''
    })
    this.attachWarehouseTrace(trace)
    try {
      await sleep(1500)
      console.log(`[death-recovery] respawned, going home. context=${context.type}:${context.username || ''}:${context.phase || ''}`)
      await this.warehouse.goHome({ requireWarehouse: true })

      if (context.type === 'deposit' && (context.owner || context.player)) {
        const owner = context.owner || context.player
        const result = await this.storePlayerDeposit(owner, context.player?.uuid)
        if (result.deposited.length) {
          this.msg(context.username, `机器人死亡后已回仓库，已继续存入${this.ownerScopeName(owner)}：${this.formatDepositSummary(result.deposited)}。`)
        } else {
          this.msg(context.username, '机器人死亡后已回仓库，但背包里没有可继续入库的物品。')
        }
        if (result.leftover.length) {
          this.accountResidualAsMomo(result.leftover, `death deposit leftover, actor=${context.username}, owner=${owner.uuid}`)
          this.msg(context.username, `仓库空间不足，剩余${this.formatDepositSummary(result.leftover)}已转记为 momo，避免影响下一个玩家。`)
        }
      } else if (context.type === 'withdraw') {
        const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
        const recoveryTask = this.db.getRecoveryTask(this.botId)
        const recoveryOwner = recoveryTask ? this.recoveryOwnerFromTask(recoveryTask) : (context.owner || context.player)
        const pendingRepack = this.resolvePreparedShulkerRepackRecovery()
        const deliveredAfterDeath = recoveryTask?.type === 'withdraw' && this.isWithdrawDeliveryPhase(recoveryTask.phase) && recoveryTask.items?.length
          ? this.subtractLeftoverFromDelivered(recoveryTask.items, held)
          : []
        if (pendingRepack && !held.length) {
          if (pendingRepack.state === 'physical_changed') {
            const resolved = this.db.resolveStuckShulkerRepack?.(this.botId, [], 'death recovery with empty inventory')
            if (resolved) {
              console.warn(`[death-recovery] resolved stuck shulker repack record with empty inventory: bot=${this.botId} committed=${resolved.committed}${resolved.committed ? '' : `, cleared with mismatch (${resolved.error})`}`)
            }
          } else {
            console.warn(`[death-recovery] pending shulker repack has no held items; keeping the recovery record without committing: bot=${this.botId}`)
          }
        }
        const ownersByKey = this.withdrawOwnersByKey(recoveryTask?.items, recoveryOwner, recoveryTask?.ownersByKey || context.withdrawOwnersByKey, pendingRepack)
        if (deliveredAfterDeath.length && recoveryOwner) {
          this.recordWithdrawDeduction(recoveryOwner, deliveredAfterDeath, `player=${context.username}, recovery=death`, this.recoveryDeductionKey(recoveryTask))
        }
        this.saveRecoveryTask('withdraw', context.username, recoveryOwner, recoveryTask?.targetUsername || context.targetUsername, 'withdraw_return_home', [], recoveryTask?.deductionKey, ownersByKey)
        const result = await this.warehouse.depositInventoryWithoutBalance('withdraw_death_recovery', `player=${context.username}, phase=${context.phase || ''}`, { ownerUuid: recoveryOwner?.uuid, ownersByKey })
        if (pendingRepack && held.length) this.commitRecoveredShulkerRepack(result, 'death')
        if (result.leftover.length) {
          throw new Error(`机器人死亡后仍有取货物品未能回库，已保留归属等待恢复：${this.formatItemList(result.leftover)}`)
        }
        if (context.username) {
          this.msg(context.username, '机器人取物品过程中死亡，本次取物品已终止；身上剩余物品已按原归属回收入库。')
        }
      }

      this.db.clearRecoveryTask(this.botId)
      if (this.active?.dead) this.active = null
      traceSummary(trace, { status: 'done', reason: 'death' })
    } catch (error) {
      traceEvent(trace, 'error', 'recovery_error', { message: error?.message || String(error) })
      traceSummary(trace, { status: 'failed', reason: 'death', message: error?.message || String(error) })
      throw error
    } finally {
      this.detachWarehouseTrace()
      this.recoveringFromDeath = false
    }
  }

  withdrawOwnersByKey (items, fallbackOwner, ownersByKey = [], repack = null) {
    const owners = new Map()
    const add = (itemKey, ownerUuid) => {
      if (!itemKey || !ownerUuid) return
      if (owners.has(itemKey) && owners.get(itemKey) !== ownerUuid) {
        throw new Error(`同一物品存在多个取货归属，无法安全回存：${itemKey}。请按仓库分别取货。`)
      }
      owners.set(itemKey, ownerUuid)
    }
    for (const [itemKey, ownerUuid] of ownersByKey || []) add(itemKey, ownerUuid)
    for (const item of items || []) {
      const ownerUuid = item.ownerUuid || owners.get(item.itemKey) || fallbackOwner?.uuid
      add(item.itemKey, ownerUuid)
      if (item.withdrawMode === 'shulker_extract') add(item.sourceShulkerItemKey, ownerUuid)
    }
    if (repack) {
      add(repack.oldBoxItemKey, repack.ownerUuid)
      add(repack.newBoxItem?.itemKey, repack.ownerUuid)
      for (const item of repack.extractedItems || []) add(item.itemKey, repack.ownerUuid)
    }
    return owners
  }

  saveRecoveryTask (type, actorUsername, owner, targetUsername, phase = '', items = [], deductionKey = '', ownersByKey = []) {
    const owners = type === 'withdraw' ? this.withdrawOwnersByKey(items, owner, ownersByKey) : new Map()
    this.db.saveRecoveryTask({
      type,
      actorUsername,
      ownerUuid: owner?.uuid || '',
      ownerUsername: owner?.username || '',
      ownerScope: owner?.scope || 'personal',
      vaultName: owner?.vaultName || '',
      targetUsername,
      phase,
      deductionKey: String(deductionKey || ''),
      ownersByKey: [...owners],
      items: this.mergeItems(items || [])
    }, this.botId)
  }

  recoveryDeductionKey (task) {
    const existing = String(task?.deductionKey || '').trim()
    if (existing) return existing
    const legacy = `legacy:${this.botId}:${task?.updatedAt || task?.createdAt || 'unknown'}`
    console.warn(`[withdraw-recovery] recovery task has no deduction key; using stable legacy key ${legacy}`)
    return legacy
  }

  clearRecoveryTaskIfInventoryEmpty () {
    const task = this.db.getRecoveryTask(this.botId)
    if (task?.type === 'withdraw' && (this.isWithdrawDeliveryPhase(task.phase) ||
        this.bot.playerMenuNeedsReread || this.warehouse?.hasPendingOwnSlotLedger?.())) return
    const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    if (!held.length) this.db.clearRecoveryTask(this.botId)
  }

  isWithdrawDeliveryPhase (phase) {
    return phase === 'withdraw_dropping' || phase === 'withdraw_repairing' || phase === 'withdraw_return_home'
  }

  recoveryOwnerFromTask (task) {
    return {
      uuid: task.ownerUuid,
      username: task.ownerUsername || this.db.ownerLabel(task.ownerUuid),
      scope: task.ownerScope || (task.ownerUuid?.startsWith('vault:') ? 'custom' : 'personal'),
      vaultName: task.vaultName || (task.ownerUuid?.startsWith('vault:') ? this.db.ownerLabel(task.ownerUuid).replace(/^仓库:/, '') : '')
    }
  }

  resolvePreparedShulkerRepackRecovery () {
    const recovery = this.db.getShulkerRepackRecovery?.(this.botId) || null
    if (!recovery || recovery.state !== 'prepared') return recovery || null
    return this.warehouse.resolvePreparedShulkerRepackFromInventory()
  }

  clearOrphanedPreparedShulkerRepack (recovery, task, held) {
    if (recovery?.state !== 'prepared' || task || held?.length) return false
    this.db.clearShulkerRepackRecovery(this.botId)
    console.warn(`[shulker-repack-recovery] cleared orphaned prepared record with no held items or recovery task: bot=${this.botId} old=${recovery.oldBoxItemKey}`)
    return true
  }

  commitRecoveredShulkerRepack (depositResult, recoveryType) {
    const recovery = this.db.getShulkerRepackRecovery?.(this.botId) || null
    if (!recovery) return null
    if (depositResult?.leftover?.length) {
      throw new Error(`潜影盒重打包恢复仍有物品未能回库，暂不补记账本：${this.formatItemList(depositResult.leftover)}`)
    }
    const committed = this.db.commitShulkerRepackRecovery(this.botId)
    if (committed) {
      console.warn(`[shulker-repack-recovery] committed bot=${this.botId} type=${recoveryType} old=${committed.oldBoxItemKey} new=${committed.newBoxItem.itemKey}`)
    }
    return committed
  }

  async recoverPersistedTaskOnSpawn () {
    const pendingPacking = this.db.hasPendingPacking?.(this.botId) || this.taskPool?.hasInFlightPacking?.(this.botId)
    const handoff = this.db.getPackingInventoryHandoff?.(this.botId)
    let task = this.db.getRecoveryTask?.(this.botId) || null
    if (pendingPacking && !handoff) {
      await this.recoverOwnPacking()
      return
    }
    if (pendingPacking && handoff && !task) {
      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      if (held.length) throw new Error('普通任务交接后的背包归属无法确认，保留实物等待人工处理。')
      this.db.clearPackingInventoryHandoff?.(this.botId)
      await this.recoverOwnPacking()
      return
    }
    if (this.db.hasPendingCraft?.(this.botId)) {
      if (this.connectionInvalidated) throw new Error('连接已失效，合成恢复留待新连接。')
      // An old disconnected instance may still be draining a network Promise.
      if (this.taskPool?.hasInFlightCraft?.(this.botId)) {
        await this.taskPool.waitForCraftDrain?.(this.botId)
      }
      if (this.connectionInvalidated) throw new Error('连接已失效，合成恢复留待新连接。')
      await this.getCraftController().settleInterrupted()
      return
    }
    await this.warehouse?.recoverWithdrawBeforeInventory?.()
    const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    const pendingRecord = this.db.getShulkerRepackRecovery?.(this.botId) || null
    const pendingRepack = this.resolvePreparedShulkerRepackRecovery()
    if (!task && !pendingRepack) {
      if (this.clearOrphanedPreparedShulkerRepack(pendingRecord, task, held)) return
      return
    }
    if (pendingRepack && !held.length) {
      if (pendingRecord?.state === 'physical_changed') {
        const resolved = this.db.resolveStuckShulkerRepack?.(this.botId, [], 'disconnect recovery with empty inventory')
        if (resolved) {
          console.warn(`[disconnect-recovery] resolved stuck shulker repack record with empty inventory: bot=${this.botId} committed=${resolved.committed}${resolved.committed ? '' : `, cleared with mismatch (${resolved.error})`}`)
        }
      } else {
        console.warn(`[disconnect-recovery] pending shulker repack has no held items; keeping the recovery record and continuing service: bot=${this.botId}`)
      }
      if (!task) return
    }
    if (!task && pendingRepack) {
      await this.warehouse.goHome({ requireWarehouse: true })
      const result = await this.warehouse.depositInventoryWithoutBalance('disconnect_recovery_shulker_repack', `bot=${this.botId}`, { ownerUuid: pendingRepack?.ownerUuid })
      this.commitRecoveredShulkerRepack(result, 'disconnect_without_task')
      return
    }

    const owner = this.recoveryOwnerFromTask(task)
    if (!held.length && !pendingRepack && !(task.type === 'withdraw' && this.isWithdrawDeliveryPhase(task.phase) && task.items?.length)) {
      console.warn(`[disconnect-recovery] clearing stale recovery task without held items: ${task.type}:${task.actorUsername}:${task.phase}`)
      this.db.clearRecoveryTask(this.botId)
      if (handoff) {
        this.db.clearPackingInventoryHandoff?.(this.botId)
        if (pendingPacking) await this.recoverOwnPacking()
      }
      return
    }

    const trace = startTrace({
      bot: this.botId,
      kind: 'recovery',
      reason: 'disconnect',
      type: task.type,
      actor: task.actorUsername || '',
      target: task.targetUsername || '',
      phase: task.phase || '',
      held: held.map(item => ({ name: item.displayName || item.itemId, amount: item.amount }))
    })
    this.attachWarehouseTrace(trace)
    try {
      console.warn(`[disconnect-recovery] restoring persisted task: task=${task.type}:${task.actorUsername}:${task.phase} held=${held.length ? this.formatItemList(held) : 'empty'}`)
      if (held.length) await this.warehouse.goHome({ requireWarehouse: true })

      if (task.type === 'deposit') {
        const referralActorUuid = this.db.getPlayerByUsername?.(task.actorUsername)?.uuid
        const result = await this.storePlayerDeposit(owner, referralActorUuid)
        this.db.addTransaction('disconnect_recovery_deposit', result.deposited.length ? 'ok' : 'empty', owner.uuid, owner.username, result.deposited.length ? result.deposited : result.leftover, `actor=${task.actorUsername}, phase=${task.phase}`)
        if (result.leftover.length) {
          this.accountResidualAsMomo(result.leftover, `disconnect deposit leftover, actor=${task.actorUsername}, owner=${owner.uuid}, phase=${task.phase}`)
        }
        if (task.actorUsername && result.deposited.length) {
          this.msg(task.actorUsername, `机器人重连后已继续存入${this.ownerScopeName(owner)}：${this.formatDepositSummary(result.deposited)}。`)
        }
      } else if (task.type === 'withdraw') {
        const ownersByKey = this.withdrawOwnersByKey(task.items, owner, task.ownersByKey, pendingRepack)
        if (this.isWithdrawDeliveryPhase(task.phase) && task.items?.length) {
          const delivered = this.subtractLeftoverFromDelivered(task.items, held)
          if (delivered.length) {
            this.recordWithdrawDeduction(owner, delivered, `actor=${task.actorUsername}, target=${task.targetUsername}, phase=${task.phase}, recovery=disconnect`, this.recoveryDeductionKey(task))
            if (task.actorUsername) {
              this.msg(task.actorUsername, `机器人重连后已补记上次已交付的取货：${this.formatWithdrawSummary(delivered)}。`)
            }
          }
        }
        this.saveRecoveryTask('withdraw', task.actorUsername, owner, task.targetUsername, 'withdraw_return_home', [], task.deductionKey, ownersByKey)
        const result = held.length
          ? await this.warehouse.depositInventoryWithoutBalance('disconnect_recovery_withdraw', `actor=${task.actorUsername}, target=${task.targetUsername}, phase=${task.phase}`, { ownerUuid: owner.uuid, ownersByKey })
          : { deposited: [], leftover: [] }
        if (pendingRepack && held.length) this.commitRecoveredShulkerRepack(result, 'disconnect')
        if (task.actorUsername && result.deposited.length) {
          this.msg(task.actorUsername, '机器人重连后已把未交付的取货物品按原归属回收入库。')
        }
        if (result.leftover.length) {
          throw new Error(`机器人重连后仍有取货物品未能回库，已保留归属等待恢复：${this.formatItemList(result.leftover)}`)
        }
      } else {
        console.warn(`[disconnect-recovery] unknown task type ${task.type}, keeping held items in inventory`)
        return
      }

      this.db.clearRecoveryTask(this.botId)
      if (handoff) {
        const remaining = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
        if (remaining.length) {
          console.warn(`[disconnect-recovery] keeping packing handoff while ordinary recovery still holds inventory: ${this.formatItemList(remaining)}`)
          traceSummary(trace, { status: 'done', reason: 'disconnect', packingHandoff: 'held_inventory' })
          return
        }
        this.db.clearPackingInventoryHandoff?.(this.botId)
        if (pendingPacking) await this.recoverOwnPacking()
      }
      traceSummary(trace, { status: 'done', reason: 'disconnect' })
    } catch (error) {
      traceEvent(trace, 'error', 'recovery_error', { message: error?.message || String(error) })
      traceSummary(trace, { status: 'failed', reason: 'disconnect', message: error?.message || String(error) })
      throw error
    } finally {
      this.detachWarehouseTrace()
    }
  }

  handlePlayerChatPacket (packet) {
    const username = this.usernameFromUuid(packet.senderUuid)
    const message = packet.plainMessage || this.componentToText(packet.unsignedChatContent)
    if (this.config.debugRawChat) {
      console.log(`[packet:player_chat] uuid=${packet.senderUuid} username=${username || '?'} plain=${message}`)
    }
    if (!username || !message || this.isSelfUsername(username)) return
    this.handleIncoming(username, message, 'packet:player_chat', { channel: 'public' })
  }

  handleSystemChatPacket (packet) {
    const message = this.componentToText(packet.content)
    if (this.config.debugRawChat && message) {
      console.log(`[packet:system_chat] actionBar=${packet.isActionBar} text=${message}`)
    }
    if (!message) return
    const whisper = this.parsePrivateMessage(message)
    if (whisper) {
      this.handleIncoming(whisper.username, whisper.message, 'packet:system_chat:private', { channel: 'private' })
      return
    }
    const parsed = this.parseCustomCommandMessage(message, null)
    if (!parsed) return
    this.handleIncoming(parsed.username, parsed.command, 'packet:system_chat', { channel: 'public' })
  }

  handleIncoming (username, message, source, context = {}) {
    if (this.isSelfUsername(username)) {
      if (this.config.debugRawChat) console.log(`[chat:${source}] ignored self message: ${username}: ${message}`)
      return
    }
    if (this.config.debugRawChat) console.log(`[chat:${source}] ${username}: ${message}`)

    const commandMessage = this.normalizePrivateCommandText(message, source)
    const normalizedCommand = this.normalizeCommandText(commandMessage)
    if (!normalizedCommand.startsWith('!')) return

    if (/^!调试(?:\s|$)/.test(normalizedCommand)) {
      const privateCommand = context.channel === 'private' || this.isPrivateSource(context.source || source)
      if (!privateCommand && this.taskPool?.workers) {
        this.handlePublicCraftDebugCommand(username, normalizedCommand)
      } else if (!this.isDuplicateCommand(username, normalizedCommand, source)) {
        this.handleCraftDebugCommand(username, normalizedCommand)
      }
      return
    }

    // 急救必须绕过普通任务队列：它需要立即打断当前 bot 的任务。
    if (normalizedCommand === '!急救') {
      if (context.channel !== 'private' && !this.isPrivateSource(context.source || source)) {
        return
      }
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限使用急救命令。')
        return
      }
      this.handleEmergencyRescue(username).catch(error => {
        console.error(`[emergency-rescue:${this.botId}] failed:`, error)
        this.msg(username, `急救失败：${error.message}`)
      })
      return
    }
    // 热重载同样绕过任务队列：管理员命令不占用 bot，流程会在后台等所有 bot 空闲。
    // 且各个 bot 都能受理（多 bot 在线时每只都会收到，第一只标记后其余直接跳过）。
    if (normalizedCommand === '!热重载') {
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限使用热重载命令。')
        return
      }
      this.handleHotReload(username).catch(error => {
        console.error(`[hot-reload:${this.botId}] failed:`, error)
        this.msg(username, `热重载失败：${error.message}`)
      })
      return
    }
    // 清空背包同样绕过任务队列：每只机器人收到指令各自清理自己的背包，
    // 忙碌或有待恢复记录的会跳过，避免打断进行中的任务或误动任务物品。
    if (normalizedCommand === '!清空背包') {
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限清空机器人背包。')
        return
      }
      this.handleClearBackpack(username).catch(error => {
        console.error(`[clear-backpack:${this.botId}] failed:`, error)
        this.msg(username, `${this.bot.username || this.botId} 清空背包失败：${error.message}`)
      })
      return
    }
    // 任务清空同样绕过任务队列：它正是为"bot 全部忙死、普通指令进不去"的
    // 场景准备的（2026-12-04 合成回库挂死事故）。任务池是进程级共享的，多只
    // bot 会同时听到指令，用时间戳去重，只让第一只受理并回复。
    if (normalizedCommand === '!任务清空') {
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限使用任务清空命令。')
        return
      }
      const now = Date.now()
      if (now - taskClearProcessState.lastAt < 2000) return
      taskClearProcessState.lastAt = now
      const result = this.taskPool.hardClearAll('!任务清空')
      this.msg(username, `已清除排队任务 ${result.cancelledQueued} 个，请求停止 ${result.stopRequested} 个。仍在收尾 ${result.draining} 个，机器人将在原任务退出后接单。`)
      return
    }
    // 停止/开始：控制本 bot 是否领取新任务，即时开关不占任务池。多只 bot
    // 在线时公屏一句会让每只都听到——这是预期行为（管理员可能就是想让某只
    // 停）；私聊单只生效。公屏广播去重与 !指令 一致。
    if (STOP_COMMAND.test(normalizedCommand)) {
      if (this.isDuplicateCommand(username, normalizedCommand, source)) return
      this.handleStopTasksCommand(username)
      return
    }
    if (START_COMMAND.test(normalizedCommand)) {
      if (this.isDuplicateCommand(username, normalizedCommand, source)) return
      this.handleStartTasksCommand(username)
      return
    }
    // 每日任务：菜单操作走自己的互斥锁与动作队列（queryDailyTasks 内部），
    // 不进任务池——进池会被忙碌 bot 挡住，而查任务恰恰常发生在 bot 闲时。
    if (DAILY_TASK_COMMAND.test(normalizedCommand)) {
      if (this.isDuplicateCommand(username, normalizedCommand, source)) return
      this.handleDailyTasksCommand(username, { source }).catch(error => {
        console.error(`[daily-tasks:${this.botId}] failed:`, error)
        this.msg(username, `每日任务查询失败：${error?.message || error}`)
      })
      return
    }
    // 做任务：与每日任务同一口径——菜单互斥锁与动作队列在 handler 内部，
    // 不进任务池（进池会被忙碌 bot 挡住，失去意义）。
    if (DAILY_QUEST_COMMAND.test(normalizedCommand)) {
      if (this.isDuplicateCommand(username, normalizedCommand, source)) return
      this.handleDailyQuestCommand(username, { source }).catch(error => {
        console.error(`[daily-quest:${this.botId}] failed:`, error)
        this.msg(username, `做任务失败：${error?.message || error}`)
      })
      return
    }
    // 基础动作命令（上车/下车/拿出/副手/丢弃/攻击/挖掘/右键/放置/移动/注视/kiss）：
    // 即时执行不进任务池（动作都很快且要与任务互斥检查配合），串行走
    // runBotAction 队列。公屏广播每只 bot 都会执行一遍自己的动作——
    // 与平台行为一致（平台公屏无前缀命令也是每只各自动作）。
    if (this.isBotActionCommand(normalizedCommand)) {
      if (this.isDuplicateCommand(username, normalizedCommand, source)) return
      this.handleBotActionCommand(username, normalizedCommand, { source }).catch(error => {
        console.error(`[bot-action:${this.botId}] failed:`, error)
        this.msg(username, `操作失败：${error?.message || error}`)
      })
      return
    }
    // 玩家输入记录：原样保留玩家怎么输入的（公屏/私聊渠道、原始文本），
    // 后续是受理还是被去重/繁忙拦截，也挂在同一个 command trace 上。
    const inputTrace = startTrace({
      bot: this.botId,
      kind: 'command',
      actor: username,
      source,
      channel: context.channel || '',
      rawMessage: String(message || ''),
      command: normalizedCommand
    })
    const botGameCommand = this.isBotGameCommand(normalizedCommand)
    if (botGameCommand && this.isDuplicateCommand(username, normalizedCommand, source)) {
      traceEvent(inputTrace, 'input', 'command_rejected_duplicate', { decision: '重复命令，在去重窗口内忽略' })
      return
    }
    const dedupeScope = context.channel === 'private' || this.isPrivateSource(source)
      ? `private:${this.botId}` : 'public'
    if (this.taskPool && !botGameCommand && !this.taskPool.acceptIncoming(username, normalizedCommand, dedupeScope)) {
      traceEvent(inputTrace, 'input', 'command_rejected_busy', { decision: '机器人正忙或重复消息被拦截，命令未受理' })
      return
    }
    if (!this.taskPool && !botGameCommand && !dedupeScope.startsWith('private:') && this.isDuplicateCommand(username, normalizedCommand, source)) {
      traceEvent(inputTrace, 'input', 'command_rejected_duplicate', { decision: '重复命令，在去重窗口内忽略' })
      return
    }
    traceEvent(inputTrace, 'input', 'command_accepted', { decision: '命令受理，进入处理流程' })
    const commandLogId = this.db.createCommandLog({
      username,
      commandText: this.redactSensitiveText(normalizedCommand),
      channel: context.channel || 'private',
      receiverBotId: this.botId,
      receiverBotName: this.bot.username || this.config.server?.botName || this.botId
    })
    traceEvent(inputTrace, 'input', 'command_context', {
      commandLogId,
      decision: 'commandLogId 可与后续取货 trace（trace_start.commandLogId）互相索引'
    })
    this.db.runWithCommandContext(commandLogId, () => this.withBotContext(() => this.handleChat(username, normalizedCommand, { ...context, source })))
      .catch(error => this.db.runWithCommandContext(commandLogId, () => this.withBotContext(() => this.handleCommandError(username, error))))
  }

  handlePublicCraftDebugCommand (username, text) {
    if (!this.isAdmin(username) || !this.taskPool.acceptIncoming(username, text, 'craft-debug:public')) return
    if (NEAREST_ENTITY_DEBUG_COMMAND.test(text)) {
      this.handleCraftDebugCommand(username, text)
      return
    }
    if (DEBUG_GO_COMMAND.test(text)) {
      this.handleCraftDebugCommand(username, text)
      return
    }
    if (CUSHION_DEBUG_COMMAND.test(text)) {
      const workers = [...new Set([this, ...this.taskPool.workers])]
        .filter(worker => !worker.connectionInvalidated && (worker === this || worker.ready))
      const scans = []
      const failures = []
      for (const worker of workers) {
        try {
          scans.push(worker.scanNearbyCushions())
        } catch (error) {
          failures.push({
            bot: worker.bot.username || worker.botId,
            message: error?.message || String(error)
          })
        }
      }
      const responder = workers.find(worker => !worker.connectionInvalidated)
      if (!responder) return
      const uniqueCushions = aggregateCushionScans(scans)
      const message = responder.formatCushionDebugReply({ scans, uniqueCushions, failures })
      responder.writeCushionDebugLog({
        actor: username,
        scope: 'public',
        requestedBots: workers.map(worker => worker.bot.username || worker.botId),
        observedBots: scans.map(scan => scan.bot),
        failures,
        scans,
        uniqueCount: uniqueCushions.length,
        uniqueCushions,
        message
      })
      responder.msg(username, message)
      return
    }
    if (CUSHION_TRAVEL_COMMAND.test(text)) {
      const result = this.toggleFleetCushionMovement(text.endsWith('开'))
      if (!result.responder) return
      result.responder.msg(username, this.formatFleetCushionMovementReply(result))
      return
    }
    if (CUSHION_LOG_COMMAND.test(text)) {
      const enabled = text.endsWith('开')
      const state = enabled ? '开启' : '关闭'
      const workers = [...new Set([this, ...this.taskPool.workers])]
        .filter(worker => !worker.connectionInvalidated && (worker === this || worker.ready))
      const completed = []
      const failed = []
      for (const worker of workers) {
        const name = worker.bot.username || worker.botId
        try {
          worker.setCushionTravelDebugEnabled(enabled)
          completed.push(name)
        } catch (error) {
          failed.push(`${name}：${error.message || error}`)
        }
      }
      const responder = workers.find(worker => !worker.connectionInvalidated)
      if (!responder) return
      const summary = completed.length
        ? `${completed.length} 个机器人（${completed.join('、')}）的坐垫日志已${state}，重启后自动关闭。`
        : '坐垫日志开关未完成。'
      responder.msg(username, summary + (failed.length ? ` 未完成：${failed.join('；')}。` : ''))
      return
    }
    if (TASK_FUSE_COMMAND.test(text)) {
      const result = this.taskPool.beginFuse('admin task fuse')
      this.msg(username, `任务熔断已触发：已清空 ${result.cancelledQueued} 个排队任务，并请求停止 ${result.stopRequested} 个运行任务；恢复记录未删除，任务排空后自动恢复派发。`)
      return
    }
    if (TASK_CLEAR_COMMAND.test(text)) {
      const result = this.taskPool.hardClearAll('!任务清空')
      this.msg(username, `已清除排队任务 ${result.cancelledQueued} 个，请求停止 ${result.stopRequested} 个。仍在收尾 ${result.draining} 个，机器人将在原任务退出后接单。`)
      return
    }
    const match = text.match(CRAFT_DEBUG_COMMAND)
    if (!match) {
      this.handleCraftDebugCommand(username, text)
      return
    }
    const workers = [...new Set([this, ...this.taskPool.workers])]
      .filter(worker => !worker.connectionInvalidated && (worker === this || worker.ready))
    const completed = []
    const failed = []
    // These switches are synchronous local settings: finish every worker before
    // replying, without waiting for another copy of the same chat packet.
    for (const worker of workers) {
      const name = worker.bot.username || worker.botId
      try {
        if (!worker.handleCraftDebugCommand(username, text, { reply: false })) throw new Error('未获管理员授权')
        completed.push(name)
      } catch (error) {
        failed.push(`${name}：${error.message || error}`)
      }
    }
    const responder = workers.find(worker => !worker.connectionInvalidated)
    if (!responder) return
    const state = match[1] === '开' ? '开启' : '关闭'
    const summary = completed.length
      ? `${completed.length} 个机器人（${completed.join('、')}）的合成日志已${state}，重启后自动关闭。`
      : '合成日志开关未完成。'
    responder.msg(username, summary + (failed.length ? ` 未完成：${failed.join('；')}。` : ''))
  }

  handleCraftDebugCommand (username, text, { reply = true } = {}) {
    if (!this.isAdmin(username)) return false
    const command = String(text || '').trim()

    if (NEAREST_ENTITY_DEBUG_COMMAND.test(command)) {
      try {
        const snapshot = nearestEntitySnapshot(this.bot, username)
        // Logging must not prevent the private diagnostic reply.
        try {
          const line = `[entity-debug] ${JSON.stringify({ ts: new Date().toISOString(), actor: username, ...snapshot })}`
          if (this.entityDebugWriter) this.entityDebugWriter(line)
          else console.log(line)
        } catch {}
        if (reply) {
          const entity = snapshot.nearest
          if (!entity) {
            this.msg(username, `${snapshot.bot} 周围 ${snapshot.radius} 格内未找到已同步的生物或玩家。`)
          } else {
            const position = entity.position
            const match = value => value === null ? '未知' : (value ? '是' : '否')
            this.msg(username, `${snapshot.bot} 最近实体：${entity.name || '未知'}，距离 ${entity.distance} 格；类型=${entity.type || '未知'}，玩家名=${entity.username || '无'}。`)
            this.msg(username, `实体ID=${entity.id ?? '未知'}，UUID=${entity.uuid || '未知'}。`)
            this.msg(username, `坐标=(${position.x.toFixed(2)},${position.y.toFixed(2)},${position.z.toFixed(2)})，宽高=${entity.width ?? '?'}x${entity.height ?? '?'}。`)
            this.msg(username, `你的Tab UUID=${snapshot.actorTab.uuid || '未知'}，实体ID=${snapshot.actorTab.entityId ?? '未知'}。`)
            this.msg(username, `与最近实体匹配：UUID=${match(entity.matchesActorUuid)}，实体ID=${match(entity.matchesActorEntityId)}。此结果不作为身份认证。`)
          }
        }
        return true
      } catch (error) {
        if (reply) this.msg(username, `最近实体诊断失败：${error.message}`)
        return false
      }
    }

    if (DEBUG_GO_COMMAND.test(command)) {
      try {
        const target = this.resolvePlayerPositionSnapshot(username)
        if (this.ready === false || this.connectionInvalidated) {
          const error = new Error(`接收机器人 ${this.bot.username || this.botId} 当前不可用。`)
          error.code = 'DEBUG_GO_RECEIVER_UNAVAILABLE'
          throw error
        }
        if (!this.bot?.pathfinder || typeof this.warehouse?.gotoNear !== 'function') {
          const error = new Error(`接收机器人 ${this.bot.username || this.botId} 当前没有可用导航器。`)
          error.code = 'DEBUG_GO_NAVIGATOR_UNAVAILABLE'
          throw error
        }
        if (this.taskPool?.fused) {
          const error = new Error('任务池当前未受理任务，可能正在熔断或已停止派发。')
          error.code = 'DEBUG_GO_TASK_UNAVAILABLE'
          throw error
        }
        if (reply) this.msg(username, this.formatDebugGoStartReply(target))
        const task = this.enqueueTask(username, 'debug_go', async worker => {
          if (worker !== this || worker.connectionInvalidated || worker.ready === false) {
            this.msg(username, `接收机器人 ${this.bot.username || this.botId} 当前不可用，调试 前往任务未执行。`)
            return { status: 'rejected', target }
          }
          if (!worker.bot?.pathfinder || typeof worker.warehouse?.gotoNear !== 'function') {
            const error = new Error(`接收机器人 ${this.bot.username || this.botId} 当前没有可用导航器。`)
            error.code = 'DEBUG_GO_NAVIGATOR_UNAVAILABLE'
            throw error
          }
          await worker.warehouse.gotoNear(target.x, target.y, target.z)
          if (reply) worker.msg(username, this.formatDebugGoArrivalReply(target))
          return { status: 'arrived', target }
        }, {
          exclusive: true,
          stickyWorker: this,
          onCancelled: () => {
            if (reply) this.msg(username, '调试 前往失败：排队任务已取消。')
          }
        })
        Promise.resolve(task).catch(error => this.handleCommandError(username, error))
        return true
      } catch (error) {
        if (reply) this.msg(username, `调试 前往失败：${error?.message || error}`)
        return false
      }
    }
    if (CUSHION_DEBUG_COMMAND.test(command)) return this.handleCushionDebugCommand(username, { reply })
    const cushionTravelMatch = command.match(CUSHION_TRAVEL_COMMAND)
    if (cushionTravelMatch) {
      const result = this.toggleFleetCushionMovement(cushionTravelMatch[1] === '开')
      if (reply && result.responder) result.responder.msg(username, this.formatFleetCushionMovementReply(result))
      return true
    }
    const cushionLogMatch = command.match(CUSHION_LOG_COMMAND)
    if (cushionLogMatch) {
      const enabled = this.setCushionTravelDebugEnabled(cushionLogMatch[1] === '开')
      if (reply) this.msg(username, this.formatCushionTravelDebugReply(enabled))
      return true
    }

    if (TASK_FUSE_COMMAND.test(command)) {
      if (typeof this.taskPool?.beginFuse !== 'function') {
        if (reply) this.msg(username, '当前任务池不支持任务熔断。')
        return false
      }
      const result = this.taskPool.beginFuse('admin task fuse')
      if (reply) this.msg(username, `任务熔断已触发：已清空 ${result.cancelledQueued} 个排队任务，并请求停止 ${result.stopRequested} 个运行任务；恢复记录未删除，任务排空后自动恢复派发。`)
      return true
    }

    if (TASK_CLEAR_COMMAND.test(command)) {
      if (typeof this.taskPool?.hardClearAll !== 'function') {
        if (reply) this.msg(username, '当前任务池不支持强制清空。')
        return false
      }
      const result = this.taskPool.hardClearAll('!任务清空')
      if (reply) this.msg(username, `已清除排队任务 ${result.cancelledQueued} 个，请求停止 ${result.stopRequested} 个。仍在收尾 ${result.draining} 个，机器人将在原任务退出后接单。`)
      return true
    }

    const match = command.match(CRAFT_DEBUG_COMMAND)
    if (!match) {
      if (reply) this.msg(username, '格式：!调试 合成日志 开/关、坐垫移动 开/关、坐垫日志 开/关、任务熔断、检测坐垫、最近实体、前往，或 !任务清空')
      return false
    }

    this.craftDebugEnabled = match[1] === '开'
    const state = this.craftDebugEnabled ? '开启' : '关闭'
    if (reply) this.msg(username, `机器人 ${this.bot.username || this.botId} 的合成日志已${state}，重启后自动关闭。`)
    return true
  }

  resolvePlayerPositionSnapshot (username) {
    const requested = String(username || '').trim()
    if (!requested) throw new Error('缺少玩家名，无法解析目标坐标。')
    const players = this.bot.players || {}
    const lower = requested.toLowerCase()
    const playerName = Object.keys(players).find(name => name.toLowerCase() === lower)
    if (!playerName) {
      throw new Error(`玩家 ${requested} 尚未同步到机器人 ${this.bot.username || this.botId}。`)
    }
    const position = players[playerName]?.entity?.position
    if (!position) {
      throw new Error(`玩家 ${requested} 的实体尚未加载，暂不能解析目标坐标。`)
    }
    const x = Number(position.x)
    const y = Number(position.y)
    const z = Number(position.z)
    if (![x, y, z].every(Number.isFinite)) {
      throw new Error(`玩家 ${requested} 的坐标无效。`)
    }
    return Object.freeze({ username: playerName, x, y, z })
  }

  formatDebugGoStartReply (target) {
    return `机器人 ${this.bot.username || this.botId} 已锁定玩家 ${target.username} 的位置快照：x=${target.x}, y=${target.y}, z=${target.z}；已提交前往任务。`
  }

  formatDebugGoArrivalReply (target) {
    return `机器人 ${this.bot.username || this.botId} 已到达玩家 ${target.username} 的位置附近（快照：x=${target.x}, y=${target.y}, z=${target.z}）。`
  }

  setCushionMovementEnabled (enabled) {
    const next = Boolean(enabled)
    this.warehouse?.setCushionMovementEnabled?.(next)
    this.cushionMovementEnabled = next
    return next
  }

  toggleFleetCushionMovement (enabled) {
    const next = Boolean(enabled)
    const workers = [...new Set([this, ...(this.taskPool?.workers || [])])]
      .filter(worker => !worker.connectionInvalidated && (worker === this || worker.ready))
    const completed = []
    const failed = []
    for (const worker of workers) {
      const name = worker.bot.username || worker.botId
      try {
        worker.setCushionMovementEnabled(next)
        completed.push(name)
      } catch (error) {
        failed.push(`${name}：${error.message || error}`)
      }
    }
    return {
      enabled: next,
      completed,
      failed,
      responder: workers.find(worker => !worker.connectionInvalidated)
    }
  }

  formatFleetCushionMovementReply ({ enabled, completed, failed }) {
    const state = enabled ? '开启' : '关闭'
    const summary = completed.length
      ? `${completed.length} 个机器人（${completed.join('、')}）的坐垫移动模式已${state}，重启后恢复默认模式。`
      : '坐垫移动模式开关未完成。'
    return summary + (failed.length ? ` 未完成：${failed.join('；')}。` : '')
  }

  setCushionTravelDebugEnabled (enabled) {
    const next = Boolean(enabled)
    this.warehouse?.setCushionTravelDebugEnabled?.(next)
    this.cushionTravelDebugEnabled = next
    return next
  }

  formatCushionTravelDebugReply (enabled) {
    return `机器人 ${this.bot.username || this.botId} 的坐垫日志已${enabled ? '开启' : '关闭'}，重启后自动关闭。`
  }

  handleCushionDebugCommand (username, { reply = true } = {}) {
    let scan = null
    const failures = []
    try {
      scan = this.scanNearbyCushions()
    } catch (error) {
      failures.push({
        bot: this.bot.username || this.botId,
        message: error?.message || String(error)
      })
    }
    const scans = scan ? [scan] : []
    const uniqueCushions = aggregateCushionScans(scans)
    const message = this.formatCushionDebugReply({ scans, uniqueCushions, failures })
    this.writeCushionDebugLog({
      actor: username,
      scope: 'private',
      requestedBots: [this.bot.username || this.botId],
      observedBots: scans.map(item => item.bot),
      failures,
      scans,
      uniqueCount: uniqueCushions.length,
      uniqueCushions,
      message
    })
    if (reply) this.msg(username, message)
    return Boolean(scan)
  }

  scanNearbyCushions () {
    const origin = this.bot.entity?.position
    if (!origin || !['x', 'y', 'z'].every(axis => Number.isFinite(Number(origin[axis])))) {
      throw new Error('机器人坐标不可用')
    }
    const bot = this.bot.username || this.botId
    const cushionRows = []
    for (const entity of Object.values(this.bot.entities || {})) {
      if (normalizeCushionName(entity?.name) !== 'cushion') continue
      const position = entity.position
      if (!position || !['x', 'y', 'z'].every(axis => Number.isFinite(Number(position[axis])))) continue
      const rawDistance = Math.hypot(
        Number(position.x) - Number(origin.x),
        Number(position.y) - Number(origin.y),
        Number(position.z) - Number(origin.z)
      )
      if (rawDistance > CUSHION_DEBUG_RADIUS) continue
      const x = compactCoordinate(position.x)
      const y = compactCoordinate(position.y)
      const z = compactCoordinate(position.z)
      const distance = Number(rawDistance.toFixed(3))
      cushionRows.push({
        entityId: entity.id ?? null,
        coordinate: `${x},${y},${z}`,
        x,
        y,
        z,
        distance
      })
    }
    cushionRows.sort((a, b) => a.distance - b.distance || a.x - b.x || a.y - b.y || a.z - b.z)
    return {
      bot,
      position: {
        x: compactCoordinate(origin.x),
        y: compactCoordinate(origin.y),
        z: compactCoordinate(origin.z)
      },
      radius: CUSHION_DEBUG_RADIUS,
      cushions: cushionRows
    }
  }

  formatCushionDebugReply ({ scans, uniqueCushions, failures = [] }) {
    const bots = scans.map(scan => scan.bot)
    const scope = bots.length > 1 ? `${bots.length} 个机器人` : (bots[0] ? `机器人 ${bots[0]}` : '所有机器人')
    const result = uniqueCushions.length
      ? `${scope}在 ${CUSHION_DEBUG_RADIUS} 格内共检测到 ${uniqueCushions.length} 个坐垫（重复坐标已合并）：${uniqueCushions.map(row => `(${row.coordinate})`).join('；')}`
      : `${scope}在 ${CUSHION_DEBUG_RADIUS} 格内未检测到坐垫。`
    const failureText = failures.length
      ? ` 检测失败：${failures.map(item => `${item.bot}（${item.message}）`).join('；')}。`
      : ''
    return result + failureText
  }

  writeCushionDebugLog (record) {
    const line = `[cushion-debug] ${JSON.stringify({
      timestamp: new Date().toISOString(),
      radius: CUSHION_DEBUG_RADIUS,
      ...record
    })}`
    try {
      this.cushionDebugWriter(line)
    } catch (error) {
      console.warn(`[cushion-debug] failed to write diagnostic log: ${error?.message || error}`)
    }
  }

  cancelActiveTask (reason = 'admin task fuse') {
    this.abortCushionTravel(reason)
    const recovering = this.craftController?.isBusy?.() || this.packingController?.isBusy?.()
    if (!this.active && !recovering) return false
    if (this.active) this.active.cancelled = true
    this.taskAbortController?.abort(new Error(reason))
    this.craftController?.cancel(reason)
    this.packingController?.cancel(reason)
    try { this.bot.pathfinder?.stop() } catch {}
    try { this.bot.clearControlStates?.() } catch {}
    return true
  }

  debugCraft (event, details = {}) {
    if (!this.craftDebugEnabled && !this.craftRequestDebugEnabled?.()) return
    const record = {
      ...details,
      timestamp: new Date().toISOString(),
      botId: this.botId,
      event: String(event || 'unknown')
    }
    try {
      this.craftDebugWriter(`[craft-debug] ${JSON.stringify(record)}`)
    } catch (error) {
      console.warn(`[craft-debug:${this.botId}] failed to write event=${record.event}: ${error.message}`)
    }
  }

  // seenMessages 存「过期时间戳」而非「上次出现时间」，写入时顺带清扫过期项：
  // 表大小只跟窗口内活跃指令数走，不随连接时长无限累积（2026-12 之前只进不出，
  // 是指令链路里唯一的无界结构；模式对齐 taskPool.acceptIncoming 的内联清扫）。
  pruneSeenMessages (now) {
    for (const [entry, expiresAt] of this.seenMessages) {
      if (now >= expiresAt) this.seenMessages.delete(entry)
    }
  }

  isDuplicateCommand (username, message, source) {
    const text = this.normalizeCommandText(message)
    if (!text.startsWith('!')) return false

    const key = `${username.toLowerCase()}|${text}`
    const now = Date.now()
    const dedupeMs = this.config.timing.commandDedupeMs || 1500
    if (now < (this.seenMessages.get(key) || 0)) {
      if (this.config.debugChat) console.log(`[command:dedupe] ignored duplicate from ${source}: ${username} -> ${this.redactSensitiveText(text)}`)
      return true
    }

    this.seenMessages.set(key, now + dedupeMs)
    this.pruneSeenMessages(now)
    return false
  }

  handleMessageString (message, position, sender, originalMessage) {
    if (this.config.debugRawChat) {
      const senderInfo = sender ? ` sender=${sender}` : ''
      console.log(`[messagestr:${position}]${senderInfo} ${message}`)
    }

    if (String(position || '').toLowerCase() === 'system' && this.subscriptions) {
      const payment = this.subscriptions.handleSystemMessage(message, this.bot.username || this.config.server?.botName || this.botId,
        (username, notice) => this.msg(username, notice))
      if (payment.matched) return
    }
    if (this.handleTeleportRequestMessage(message, originalMessage)) return

    const whisper = this.parsePrivateMessage(message)
    if (whisper) {
      this.handleIncoming(whisper.username, whisper.message, 'messagestr:private', { channel: 'private' })
      return
    }

    const parsed = this.parseCustomCommandMessage(message, sender)
    if (!parsed) return
    this.handleIncoming(parsed.username, parsed.command, 'messagestr', { channel: 'public' })
  }

  parsePrivateMessage (message) {
    const text = String(message || '').trim()
    // 2026-12 起服务器私聊带 [私聊] 前缀（如 "[私聊] [A ➦ B] 正文"），
    // 方括号格式不再从行首开始：改为在全文中查找，靠"收件人必须是本机"过滤公屏引用。
    // "whispers/悄悄地对你说" 两种老格式只在行首匹配，避免误吞聊天里的引用文本。
    const patterns = [
      /\[([A-Za-z0-9_]{3,16})\s*[➥➦➤➜→>\-]+\s*([A-Za-z0-9_]{3,16})\]\s*(.+)$/,
      /\[([A-Za-z0-9_]{3,16})\s*->\s*([A-Za-z0-9_]{3,16})\]\s*(.+)$/,
      /^([A-Za-z0-9_]{3,16})\s+悄悄地对你说[:：]\s*(.+)$/,
      /^([A-Za-z0-9_]{3,16})\s+whispers(?: to you)?[:：]?\s*(.+)$/i
    ]

    for (const pattern of patterns) {
      const match = text.match(pattern)
      if (!match) continue
      if (match.length === 4) {
        const [, from, to, body] = match
        if (this.isSelfUsername(from)) return null
        if (to !== this.bot.username) return null
        return { username: from, message: this.normalizeCommandText(body) }
      }
      const [, from, body] = match
      if (this.isSelfUsername(from)) return null
      return { username: from, message: this.normalizeCommandText(body) }
    }

    return null
  }

  parseCustomCommandMessage (message, sender) {
    if (this.isOutgoingPrivateMessage(message)) return null

    const commandMatch = this.findCommandAtChatBodyStart(message)
    if (!commandMatch) return null

    const command = this.normalizeCommandText(commandMatch.command)
    const beforeCommand = message.slice(0, commandMatch.index)
    const username = this.extractUsername(beforeCommand, sender)
    if (!username || this.isSelfUsername(username)) return null

    const key = `${username}|${command}|${message}`
    const now = Date.now()
    if (now < (this.seenMessages.get(key) || 0)) return null
    this.seenMessages.set(key, now + 1000)
    this.pruneSeenMessages(now)

    return { username, command }
  }

  handleTeleportRequestMessage (message, originalMessage) {
    const text = String(message || '').trim()
    // 服务器统一聊天前缀（「≡ TSL »」等）：取最后一个箭头之后的正文再匹配
    const arrowIndex = Math.max(text.lastIndexOf('>'), text.lastIndexOf('»'))
    const body = arrowIndex >= 0 ? text.slice(arrowIndex + 1).trim() : text
    // 2026-12 改版后收件人文案为 "A 想传送到你身边（60 秒内有效）"，同时保留
    // 旧文案 "请求传送到你的位置"，两种都只认管理员，按钮令牌逻辑不变。
    const match = body.match(/^([A-Za-z0-9_]{3,16})\s+(?:想传送到你身边|请求传送到你的位置)/)
    if (!match) return false

    const username = match[1]
    if (!this.isAdmin(username)) {
      if (this.config.debugChat) console.log(`[tpa] ignored non-admin teleport request from ${username}`)
      return true
    }

    // 新版插件用令牌应答：accept 指令（/tsl tpa accept <令牌>）只从服务器消息
    // 自带的点击按钮（clickEvent）里抠；正文匹配但消息里没有按钮 = 旧格式或
    // 伪造文本，一律不理。
    const { accept } = pickTslAction(collectClickCommands(originalMessage?.json || originalMessage), 'tpa')
    if (!accept) {
      if (this.config.debugChat) console.log(`[tpa] no /tsl tpa accept button on teleport request from ${username}`)
      return true
    }
    if (this.config.debugChat) console.log(`[tpa] accepting admin teleport request via ${accept}`)
    this.bot.chat(accept)
    return true
  }

  findCommandAtChatBodyStart (message) {
    const text = String(message || '')
    const commandPattern = /^\s*([!！][^\r\n]*)/

    const direct = text.match(commandPattern)
    if (direct) {
      return {
        command: direct[1],
        index: direct.index + direct[0].indexOf(direct[1])
      }
    }

    const arrowIndex = Math.max(text.lastIndexOf('>'), text.lastIndexOf('»'))
    if (arrowIndex >= 0) {
      const afterArrow = text.slice(arrowIndex + 1)
      const match = afterArrow.match(commandPattern)
      if (!match) return null
      return {
        command: match[1],
        index: arrowIndex + 1 + match.index + match[0].indexOf(match[1])
      }
    }

    const colonIndexes = [text.indexOf(':'), text.indexOf('：')].filter(index => index >= 0)
    if (!colonIndexes.length) return null
    const colonIndex = Math.min(...colonIndexes)
    const afterColon = text.slice(colonIndex + 1)
    const match = afterColon.match(commandPattern)
    if (!match) return null
    return {
      command: match[1],
      index: colonIndex + 1 + match.index + match[0].indexOf(match[1])
    }
  }

  isOutgoingPrivateMessage (message) {
    const text = String(message || '').trim()
    const match = text.match(/^\[([A-Za-z0-9_]{3,16})\s*[➥➦➤➜→>\-]+\s*([A-Za-z0-9_]{3,16})\]/)
    if (!match) return false
    const [, from, to] = match
    return this.isSelfUsername(from) || !this.isSelfUsername(to)
  }

  extractUsername (text, sender) {
    if (sender) {
      const player = Object.values(this.bot.players).find(entry => entry.uuid === sender)
      if (player?.username) return player.username
    }

    const names = Object.keys(this.bot.players)
      .filter(name => name !== this.bot.username)
      .sort((a, b) => b.length - a.length)

    for (const name of names) {
      const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      if (new RegExp(`(^|[^A-Za-z0-9_])${escaped}([^A-Za-z0-9_]|$)`).test(text)) {
        return name
      }
    }

    const fallback = text.match(/([A-Za-z0-9_]{3,16})\s*[:：>»]?\s*$/)
    return fallback?.[1] || null
  }

  usernameFromUuid (uuid) {
    if (!uuid) return null
    const normalized = String(uuid).toLowerCase()
    for (const [username, player] of Object.entries(this.bot.players)) {
      if (String(player.uuid || '').toLowerCase() === normalized) return username
    }
    return null
  }

  componentToText (component) {
    if (!component) return ''
    if (typeof component === 'string') {
      try {
        return this.componentToText(JSON.parse(component))
      } catch {
        return component
      }
    }
    if (Array.isArray(component)) return component.map(part => this.componentToText(part)).join('')
    if (component.type && Object.prototype.hasOwnProperty.call(component, 'value')) {
      return this.componentToText(component.value)
    }
    if (typeof component !== 'object') return String(component)

    let text = ''
    if (typeof component.text === 'string') text += component.text
    if (component.text?.value) text += component.text.value
    if (typeof component.translate === 'string') text += component.translate
    if (component.translate?.value) text += component.translate.value

    const extra = component.extra || component.with
    if (Array.isArray(extra)) text += extra.map(part => this.componentToText(part)).join('')
    if (extra?.value && Array.isArray(extra.value)) text += extra.value.map(part => this.componentToText(part)).join('')

    return text
  }

  handleCommandError (username, error) {
    const context = this.active || error?.commandContext
    this.reportCommandError(username, error, context)
    if (error?.silent || context?.type !== 'debug_go') this.clearRecoveryTaskIfInventoryEmpty()
    this.active = null
  }

  reportCommandError (username, error, context = error?.commandContext, detached = false) {
    if (error?.silent) {
      if (this.config.debug) console.warn(`[command:silent-cancel] ${username}: ${error.message}`)
      return
    }
    if (context?.type === 'debug_go') {
      const code = error?.code ? `[${error.code}] ` : ''
      this.msg(username, `调试 前往失败：${code}${error?.message || error}`, { detached })
      return
    }
    console.error(error)
    if (context?.type === 'withdraw' && context.targetUsername && context.targetUsername !== username) {
      const repair = context.deliveryMode === 'repair'
      this.msg(context.targetUsername, repair
        ? `${username} 给你修装备失败：${error.message}`
        : `${username} 给你的取货失败：${error.message}`, { detached })
      this.msg(username, repair
        ? `给 ${context.targetUsername} 修装备失败：${error.message}`
        : `给 ${context.targetUsername} 的取货失败：${error.message}`, { detached })
    } else if (typeof error?.craftNotify === 'function') {
      error.craftNotify(`操作失败：${localizeCraftMessage(this.catalog, error)}`)
    } else {
      this.msg(username, `操作失败：${error?.message || error}`, { detached })
    }
  }

  async handleChat (username, message, context = {}) {
    const text = this.normalizeCommandText(message)
    if (!text.startsWith('!')) return
    if (this.config.debugChat) console.log(`[command] ${username} -> ${this.redactSensitiveText(text)}`)
    this.touchPlayer(username)
    // 私聊进来的业务任务由收到私信的机器人执行；公屏保持原逻辑（任意空闲机器人接单）。
    const taskOptions = { stickyWorker: this.isPrivateSource(context.source) ? this : null }

    if (this.isBotGameCommand(text)) {
      await this.handleBotGameCommand(username, text, context)
      return
    }

    if (this.isWebLoginTokenCommand(text)) {
      await this.handleWebLoginToken(username, text, context)
      return
    }

    if (this.isWebLoginCodeCommand(text)) {
      await this.handleWebLoginCode(username, text, context)
      return
    }

    // 每日任务 / 停止 / 开始 / 基础动作：handleIncoming 已在任务池拦截之前
    // 分流过这些命令，这里是兜底（如测试直接调 handleChat），权限校验
    // 在各 handler 内部，不重复。
    if (DAILY_TASK_COMMAND.test(text)) {
      await this.handleDailyTasksCommand(username, context)
      return
    }
    if (DAILY_QUEST_COMMAND.test(text)) {
      await this.handleDailyQuestCommand(username, context)
      return
    }
    if (STOP_COMMAND.test(text)) {
      this.handleStopTasksCommand(username)
      return
    }
    if (START_COMMAND.test(text)) {
      this.handleStartTasksCommand(username)
      return
    }
    if (this.isBotActionCommand(text)) {
      await this.handleBotActionCommand(username, text, context)
      return
    }

    if (text.startsWith('!创建仓库')) {
      await this.handleCreateCustomWarehouse(username, text)
      return
    }

    if (text === '!我的仓库') {
      await this.handleMyCustomWarehouses(username)
      return
    }

    if (text === '!默认仓库' || text.startsWith('!设置默认仓库')) {
      await this.handleDefaultWarehouse(username, text)
      return
    }

    const personalCommand = this.parsePersonalWarehouseCommand(text)
    if (personalCommand) {
      await this.handlePersonalWarehouseCommand(username, personalCommand, taskOptions)
      return
    }

    const customCommand = this.parseCustomWarehouseCommand(text)
    if (customCommand) {
      await this.handleCustomWarehouseCommand(username, customCommand, taskOptions)
      return
    }

    if (text.startsWith('!查询') || text.startsWith('!查')) {
      await this.handleQuery(username, text, this.defaultStorageOwnerForPlayer(this.getPlayer(username)))
      return
    }

    if (text.startsWith('!额度')) {
      await this.handleQuota(username, text)
      return
    }

    if (text.startsWith('!加管理员') || text.startsWith('!加管理')) {
      await this.handleAddAdmin(username, text)
      return
    }

    if (text.startsWith('!设置额度')) {
      await this.handleSetQuota(username, text)
      return
    }

    if (text.startsWith('!增加') || text.startsWith('!减少')) {
      await this.handleAdjustBalance(username, text)
      return
    }

    if (text.startsWith('!清空库存') || text.startsWith('!清理库存')) {
      await this.handleClearInventory(username, text)
      return
    }

    if (text.startsWith('!同步木桶')) {
      await this.handleSyncBarrel(username, text)
      return
    }

    if (text.startsWith('!同步仓库') || text.startsWith('!同步')) {
      await this.handleSync(username, text)
      return
    }

    if (text.startsWith('!servux测速')) {
      await this.handleServuxBenchmark(username, text)
      return
    }

    if (text.startsWith('!servux探测--')) {
      // 注意放在 '!servux探测' 之前：带 -- 后缀的也以它为前缀
      await this.handleServuxChestProbe(username, text)
      return
    }

    if (text.startsWith('!servux探测')) {
      await this.handleServuxProbe(username)
      return
    }

    if (text === '!热重载') {
      // handleIncoming 已在更早处拦下 !热重载 并做了权限校验；
      // 这里只是兜底（如测试直接调 handleChat），不再重复校验权限。
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限使用热重载命令。')
        return
      }
      await this.handleHotReload(username)
      return
    }

    // 临时诊断命令（2026-11 物品解析排查；结果只进终端实时日志。排查完移除）
    if (text === '!物品诊断') {
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限使用诊断命令。')
        return
      }
      await this.handleItemDiagnostics(username)
      return
    }

    if (/^!修装备(?:\s|$)?/.test(text)) {
      await this.handleRepairCommand(username, text, taskOptions)
      return
    }

    // Crafting is available to the owner of the selected personal or
    // organization warehouse; validateCraftOwner checks membership.
    if (text === '!合成恢复') {
      await this.handleCraftRecovery(username)
      return
    }
    if (text === '!合成清空') {
      await this.handleCraftAbort(username)
      return
    }
    if (text.startsWith('!合成')) {
      await this.handleCraft(username, text, this.defaultStorageOwnerForPlayer(this.getPlayer(username)))
      return
    }

    if (text === '!存物品' || text === '!存') {
      const player = this.getPlayer(username)
      if (!this.db.hasPersonalWarehouse(player.uuid) && this.subscriptions) this.subscriptions.maybeAutoRegister(player, 'deposit')
      const owner = this.defaultStorageOwnerForPlayer(player)
      await this.enqueueTask(username, 'deposit', worker => worker.handleDeposit(username, owner), taskOptions)
      return
    }

    if (/^!(存取|取存)(?:\s|$)/.test(text)) {
      const player = this.getPlayer(username)
      if (!this.db.hasPersonalWarehouse(player.uuid) && this.subscriptions) this.subscriptions.maybeAutoRegister(player, 'deposit')
      const owner = this.defaultStorageOwnerForPlayer(player)
      const withdrawText = text.replace(/^!(存取|取存)/, '!取')
      await this.enqueueTask(username, 'withdraw', worker => worker.handleWithdraw(username, withdrawText, owner, null, username, { continueWithDeposit: true }), taskOptions)
      return
    }

    if (text.startsWith('!取物品') || text.startsWith('!取')) {
      const owner = this.defaultStorageOwnerForPlayer(this.getPlayer(username))
      await this.enqueueTask(username, 'withdraw', worker => worker.handleWithdraw(username, text, owner), taskOptions)
    }
  }

  // 背包之外的残留：打开的窗口、光标上的物品、2×2 合成格（物品栏第 0–4 格）。这里只看
  // 本地视图，是真是假交给随后的服务器菜单判定。
  hasResidueOutsideBackpack () {
    return Boolean(this.bot.currentWindow || this.bot.inventory.selectedItem || this.bot.inventory.slots?.slice(0, 5).some(Boolean))
  }

  // !清空背包：把机器人身上的物品全部以 momo 兜底账存入云仓库，
  // 物理入库同时刷新对应木桶的库存记录。用于清理机器人意外捡拾的杂物。
  async handleClearBackpack (username) {
    const botName = this.bot.username || this.botId
    if (this.active || this.deathContext || this.recoveringFromDeath || this.taskPool?.isWorkerDraining?.(this)) {
      this.msg(username, `${botName} 正在执行任务，先让它干完活再清背包。`)
      return
    }
    const pendingRecovery = this.db.getRecoveryTask?.(this.botId) || this.db.hasPendingPacking?.(this.botId) || this.db.hasPendingCraft?.(this.botId)
    if (pendingRecovery) {
      this.msg(username, `${botName} 有未完成的任务恢复记录，背包物品要先走自动恢复流程，暂不手动清理。`)
      return
    }
    // 窗口、光标和 2×2 合成格里的物品也算机器人身上的：先按服务器确认收进背包，再随
    // 背包一并入库。服务器不确认时不动它们，只清背包并如实提示。背包放不下的物品留
    // 在原地，背包入库腾出空位后再收一次。
    const heldItems = () => this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    const collectOutside = async () => {
      // 本地背包有东西、背包之外没有残留时不必问服务器；本地背包看起来是空的则一定
      // 先让服务器重发菜单——本地视图可能把服务器写进快捷栏的物品记到了别的格子上。
      if (heldItems().length && !this.hasResidueOutsideBackpack()) return { blocked: false, failed: false }
      try {
        const collected = await this.getCraftController().collectNonBackpackResidue(() => this.warehouse.assertConnectionHealthy?.())
        if (collected.collected.length) {
          this.msg(username, `${botName} 已把窗口、光标和合成格里的物品收回背包：${this.formatItemList(collected.collected)}。`)
        }
        return { blocked: collected.blocked, failed: false }
      } catch (error) {
        const left = this.hasResidueOutsideBackpack()
        this.msg(username, `${botName} 清理窗口、光标或合成格残留未完成（${error.message}）${left ? '，这些物品保持原样' : ''}。`)
        return { blocked: left, failed: true }
      }
    }
    let state = await collectOutside()
    if (!heldItems().length) {
      this.msg(username, state.blocked
        ? `${botName} 背包空空的；窗口、光标或合成格里的物品没能收回背包，请稍后重试或人工核对。`
        : `${botName} 背包空空的，没有需要清理的物品。`)
      return
    }
    // 清背包前先打开离 bot 最近的已登记容器一次：开箱会迫使服务器下发完整
    // 容器+背包槽位状态，把幽灵物品（背包与服务器不同步的幻影）顶掉，
    // 避免把幻影物品记进 momo 兜底账。
    try {
      const pos = this.bot.entity.position
      const nearest = this.db.listChests()
        .map(chest => ({ chest, dist: Math.hypot(chest.x + 0.5 - pos.x, (chest.y || pos.y) - pos.y, chest.z + 0.5 - pos.z) }))
        .sort((a, b) => a.dist - b.dist)[0]
      if (nearest) {
        const container = await this.warehouse.openContainerAt(nearest.chest)
        this.warehouse.closeContainerQuietly(container)
        await sleep(500)
        this.msg(username, `${botName} 已在最近容器同步背包（${Math.round(nearest.dist)} 格），幽灵物品已排掉。`)
      }
    } catch (error) {
      this.msg(username, `${botName} 开最近容器同步失败（${error.message}），继续清背包；如有幻影物品以服务器实际为准。`)
    }
    const depositBackpack = async () => {
      // 背包里可能带着已记过 momo 账、还没入库的残留：这部分只入库，不再记一遍。
      const creditedResidual = new Map(
        this.creditedResidualItems(this.catalog.aggregatePrismarineItems(this.bot.inventory.items()))
          .map(item => [item.itemKey, item.amount])
      )
      const result = await this.warehouse.depositInventoryForOwner(this.config.momoOwner, 'momo', { alreadyCredited: creditedResidual })
      // 这次入库的残留销账，没能入库的部分继续保留标记。
      this.markAccountedResidualStored(result.deposited)
      if (result.storedWithoutCredit?.length) {
        this.db.addTransaction('momo_residual_physical_store', 'ok', this.config.momoOwner, 'momo', result.storedWithoutCredit, 'clear backpack, already_accounted_as_momo')
        console.warn(`[clear-backpack:${this.botId}] ${botName} stored without crediting again: ${this.formatItemList(result.storedWithoutCredit)}`)
      }
      if (result.deposited.length) {
        console.warn(`[clear-backpack:${this.botId}] ${botName} cleared: ${this.formatItemList(result.deposited)}`)
        this.msg(username, `${botName} 背包已清空：${this.formatItemList(result.deposited)} 已存入仓库并记入 momo 兜底账。`)
      }
      if (result.leftover?.length) {
        this.msg(username, `${botName} 还有 ${this.formatItemList(result.leftover)} 未能入库，请检查仓库空间。`)
      }
    }
    await depositBackpack()
    // 因背包放不下而留在原地的物品：背包入库腾出空位后再收一次。服务器没确认的那次
    // 不自动重试，避免对着不回包的服务器反复点击。
    if (state.blocked && !state.failed) {
      state = await collectOutside()
      if (heldItems().length) await depositBackpack()
    }
    if (state.blocked) {
      this.msg(username, `${botName} 窗口、光标或合成格里还有物品没能收回背包，请人工核对。`)
    }
  }

  async handleEmergencyRescue (username) {
    if (this.emergencyRescueActive) return false
    this.emergencyRescueActive = true
    try {
      if (this.craftController?.isBusy() || this.db.hasPendingCraft?.(this.botId)) {
        this.craftController?.cancel('管理员急救请求：合成停止，物品保留归属等待恢复。')
        this.msg(username, '合成仍在结束或等待恢复，已请求停止；请在操作结束后执行 !合成恢复，核对物品归属。')
        return false
      }
      if (this.packingController?.isBusy() || this.db.hasPendingPacking?.(this.botId) || this.taskPool?.hasInFlightPacking?.(this.botId)) {
        this.packingController?.cancel('管理员急救请求：装盒停止，物品保留原归属等待恢复。')
        this.msg(username, '装盒仍在结束或等待恢复，已请求停止；物品保留原归属，不执行传送丢物。')
        return false
      }
      const cancelledQueued = this.taskPool?.cancelQueuedForWorker(this, 'emergency rescue') || 0
      if (cancelledQueued && this.config.debug) {
        console.log(`[emergency-rescue:${this.botId}] cancelled queued tasks=${cancelledQueued}`)
      }

      if (this.active) {
        this.active.cancelled = true
        this.active.emergency = true
      }
      this.bot.pathfinder?.stop()
      this.bot.clearControlStates?.()
      if (this.bot.currentWindow) this.bot.closeWindow(this.bot.currentWindow)

      const arrived = await this.teleportToPlayer(username, { ignoreCancellation: true })
      if (!arrived) return false

      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      if (!held.length) {
        this.msg(username, '急救完成：机器人背包为空。')
        return true
      }
      const dropped = await this.dropWithdrawItemsToPlayer(username, held)
      this.msg(username, `急救完成：已丢出${this.formatDepositSummary(dropped.length ? dropped : held)}。`)
      return true
    } finally {
      this.emergencyRescueActive = false
      this.taskPool?.dispatch()
    }
  }

  // 管理员命令 !热重载：git pull 更新代码 → 等所有 bot 空闲 → 拉起新代码进程并退出旧进程。
  // 不占任务队列：流程在后台等待，管理员下达后可以继续干别的；重启前会把进度私聊给管理员。
  // 重启通过“新进程先启动、旧进程再退出”实现，不依赖 pm2/systemd 等外部守护；
  // 群聊命令会被同进程每只 bot 听到，靠进程级 hotReloadProcessState 去重，只有一个流程在跑。
  handleHotReload (username) {
    if (hotReloadProcessState.running) {
      this.msg(username, '热重载已在进行中，请等待完成。')
      return Promise.resolve({ status: 'already_running' })
    }
    hotReloadProcessState.running = true
    const finish = () => { hotReloadProcessState.running = false }
    const stubs = this.hotReloadStubs || {}
    return runHotReload({
      notify: message => this.msg(username, message),
      notifyTarget: username,
      taskPool: this.taskPool,
      idleTimeoutMs: this.config.timing?.hotReloadIdleTimeoutMs,
      spawnSuccessor: this.config.timing?.hotReloadSpawnSuccessor === true,
      gitExec: stubs.gitExec,
      gitPull: stubs.gitPull,
      waitForIdle: stubs.waitForIdle,
      scheduleSuccessorProcess: stubs.scheduleSuccessorProcess,
      shutdown: () => {
        // 让本 bot 手头任务尽快收尾：标记取消并断开连接（其他 bot 由 index.js 的收尾钩子处理）。
        this.invalidateConnection('hot reload restart')
        return this.hotReloadShutdownHook?.()
      },
      exitProcess: async () => {
        finish()
        // hotReloadExitHook 未注入（测试桩）时不退出，返回 false 让流程走完但进程保留。
        const exited = await this.hotReloadExitHook?.()
        return exited !== false
      }
    })
      .then(result => {
        if (result?.status !== 'restarting') finish()
        return result
      })
      .catch(error => {
        finish()
        throw error
      })
  }

  get taskAbortSignal () {
    return this.taskAbortController?.signal
  }

  async runExclusive (username, type, fn, extra = {}) {
    const active = { type, username, cancelled: false, dead: false, phase: 'start', player: null, ...extra,
      packingInventoryClean: false }
    this.active = active
    const abortController = new AbortController()
    this.taskAbortController = abortController
    try {
      // Recovery can move the bot before the actual task starts.
      if (normalizeCushionName(this.bot?.vehicle?.name) === 'cushion') {
        try {
          await this.warehouse.ensureCushionTravel().standBeforeTask()
        } catch (cause) {
          const error = new Error('机器人未能从坐垫起身，任务未开始，请稍后重试。', { cause })
          error.code = cause?.code || 'CUSHION_DISMOUNT_FAILED'
          throw error
        }
        if (active.cancelled || active.dead || this.connectionInvalidated) throw new Error('机器人生命周期已变化，任务已取消。')
      }
      const handoff = this.db.getPackingInventoryHandoff?.(this.botId)
      const pendingPacking = this.db.hasPendingPacking?.(this.botId) || this.taskPool?.hasInFlightPacking?.(this.botId)
      if (type !== 'packing' && type !== 'packing_recovery' && pendingPacking && handoff && this.db.getRecoveryTask?.(this.botId)) {
        throw new Error('机器人存在待恢复的普通库存交接，暂不接收新任务。')
      }
      const packingRecovery = type !== 'packing' && type !== 'packing_recovery' && pendingPacking
        ? await this.recoverOwnPacking() : null
      if (active.cancelled || active.dead || this.connectionInvalidated) throw new Error('机器人生命周期已变化，任务已取消。')
      // The task pool already owns this craft's execution lease. Recover directly
      // before invoking the task; the preflight active context keeps death and
      // disconnect cancellation visible while that recovery is awaiting I/O.
      if (type === 'craft' && this.db.hasPendingCraft?.(this.botId)) {
        if (this.connectionInvalidated) throw new Error('连接已失效，合成恢复留待原机器人重连。')
        await this.withBotContext(() => this.getCraftController().settleInterrupted())
      }
      if (active.cancelled || active.dead || this.connectionInvalidated) throw new Error('机器人生命周期已变化，任务已取消。')
      if (type !== 'craft_recovery') this.db.assertNoPendingCraft?.('', this.botId)
      const migration = this.db.runDeferredMigrations?.()
      if (migration?.catalogError || migration?.offlineIdentityError) {
        throw new Error('恢复后的库存身份迁移尚未完成，请检查日志并重试。')
      }
      Object.assign(active, packingRecovery?.inventoryClean ? { packingInventoryClean: true } : {})
      return await this.db.runWithCommandContext(active.commandLogId, () => this.withBotContext(fn))
    } catch (error) {
      if (error && typeof error === 'object' && !error.commandContext) {
        error.commandContext = { ...active }
      }
      throw error
    } finally {
      if (this.taskAbortController === abortController) this.taskAbortController = null
      this.warehouse?.withdrawSourceReservations?.release(this.warehouse.leaseOwner)
      if (active.reservationId) this.db.releaseInventoryReservation(active.reservationId)
      if (active.packingInventoryClean && !this.db.getRecoveryTask?.(this.botId)) {
        try {
          if (!this.catalog.aggregatePrismarineItems(this.bot.inventory.items()).length) this.db.clearPackingInventoryHandoff?.(this.botId)
        } catch {}
      }
      if (this.active === active) this.active = null
      if (this.db.hasPendingCraft?.(this.botId)) this.scheduleCraftAutoRecovery?.()
    }
  }

  withLifecycleRecovery (fn) {
    const recover = () => this.withBotContext(fn)
    return this.taskPool?.withLifecycleRecovery ? this.taskPool.withLifecycleRecovery(this, recover) : recover()
  }

  withBotContext (fn) {
    return this.db.runWithBotContext({
      botId: this.botId,
      botName: this.bot.username || this.config.server?.botName || this.botId
    }, fn)
  }

  enqueueTask (username, type, run, options = {}) {
    if (!this.taskPool) return this.runExclusive(username, type, () => run(this), {
      exclusive: Boolean(options.exclusive)
    })
    const stickyWorker = options.stickyWorker &&
      (type === 'craft_recovery' || this.taskPool.workers.has(options.stickyWorker))
      ? options.stickyWorker
      : null
    return this.taskPool.enqueue({
      username,
      type,
      run,
      commandLogId: this.db.currentCommandLogId(),
      exclusive: Boolean(options.exclusive),
      stickyWorker,
      rejectOnError: Boolean(options.rejectOnError),
      serializeStorage: options.serializeStorage,
      maxBots: options.maxBots,
      prepareParallelBatch: options.prepareParallelBatch,
      createParallelBatch: options.createParallelBatch,
      onQueued: position => {
        if (options.silent) return
        if ((type === 'deposit' || type === 'withdraw') &&
          this.taskPool.activeStoragePlayers?.has(username.trim().toLowerCase())) {
          this.msg(username, '任务已排队，等你的上一单全部结束后开始处理。')
          return
        }
        const stickyBusy = stickyWorker && (stickyWorker.active || stickyWorker.recoveringFromDeath)
        const hasIdleWorker = typeof this.taskPool.availableWorker === 'function'
          ? [...this.taskPool.workers].some(worker => this.taskPool.availableWorker(worker))
          : [...this.taskPool.workers].some(worker => worker.ready && !worker.active)
        if (position > 1 || stickyBusy || !hasIdleWorker) {
          this.msg(username, stickyWorker
            ? `任务已加入队列，将等待 ${stickyWorker.bot?.username || stickyWorker.botId || this.bot.username} 处理，前面还有 ${Math.max(0, position - 1)} 个任务。`
            : `任务已加入队列，前面还有 ${Math.max(0, position - 1)} 个任务。`)
        }
      },
      onCancelled: options.onCancelled
    })
  }

  webStorageTaskOptions (user, ownerUuid, requestId, maxBots, createBatch) {
    if (!(maxBots > 1)) return { serializeStorage: true }
    return {
      serializeStorage: true,
      maxBots,
      createParallelBatch: (count, prepared) => {
        const batch = createBatch(count, prepared)
        return {
          ...batch,
          begin: () => requestId === undefined || this.db.beginWithdrawRequest(user.uuid, ownerUuid, requestId),
          runs: batch.runs.map((run, index) => worker => {
            if (index === 0 && batch.runs.length > 1) {
              this.notifyStorageUser(() => this.msg(user.username, `本单由 ${batch.runs.length} 台机器人分工，全部结束后再处理你的下一单。`, { detached: true }))
            }
            return run(worker)
          })
        }
      }
    }
  }

  completeParallelStorage (username, type, result, record) {
    if (!result?.parts) return
    const { status, errors, receipt } = parallelReceipt(type, result.parts)
    record(status, receipt)
    for (const error of errors) this.notifyStorageUser(() => this.reportCommandError(username, error, error?.commandContext, true))
    const summary = status === 'delivered' ? '' : '，部分任务未完成，请查看各机器人回执'
    this.notifyStorageUser(() => this.msg(username, `本单 ${receipt.bots} 台机器人均已结束${summary}。`, { detached: true }))
  }

  notifyStorageUser (notify) {
    try {
      notify()
    } catch (error) {
      console.warn('[web-storage] 发送订单通知失败:', error?.message || error)
    }
  }

  async prepareParallelWithdraw (username, owner, requests) {
    const player = this.getPlayer(username)
    if (this.active) Object.assign(this.active, { player, owner, phase: 'prepare_withdraw' })
    if (!await this.prepareWithdrawInventory()) return null
    const plan = await this.refineWithdrawPlanForRequest(player, owner, requests)
    if (this.isActiveCancelled()) return null
    return { worker: this, player, plan, batches: this.splitAllocationsIntoInventoryBatches(plan.allocations) }
  }

  createParallelWithdrawBatch (prepared, owner, requests, limit, deliver) {
    const { worker, player, plan, batches } = prepared
    // The unlocated-owner fallback has no concrete slots to assign to different Bots.
    const groups = distributeWithdrawBatches(batches, plan.sourceSelection?.reason === 'legacy_unlocated_owner_claim' ? 1 : limit)
    const parts = groups.map((group, index) => {
      if (groups.length === 1) return { worker, plan, batches, requests }
      const coverage = this.sumWithdrawCoverageByKey(group.flat())
      const indices = new Map()
      const childRequests = []
      for (const request of requests) {
        const amount = coverage.get(this.withdrawCoverageKey(request))
        if (!amount) continue
        const requestIndex = childRequests.length
        indices.set(request.requestIndex, requestIndex)
        childRequests.push({ ...request, amount, requestIndex })
      }
      const childBatches = group.map(batch => batch.map(item => ({ ...item, requestIndex: indices.get(item.requestIndex) })))
      return {
        worker,
        plan: { ...plan, notices: index === 0 ? plan.notices : [], allocations: childBatches.flat() },
        batches: childBatches,
        requests: childRequests
      }
    })
    const reservations = worker.warehouse.withdrawSourceReservations
    return {
      runs: parts.map(part => bot => deliver(bot, part)),
      validate: () => worker.assertWithdrawSourceAvailability(plan, player, owner, requests),
      reserve: jobs => {
        if (!plan.allocations.length) return
        this.db.transaction(() => {
          for (const [index, job] of jobs.entries()) {
            const part = parts[index]
            part.reservationId = `${job.worker.botId}:${job.part.id}`
            this.db.reserveInventory(part.reservationId, part.plan.allocations)
          }
        })
        for (const [index, job] of jobs.entries()) {
          const part = parts[index]
          reservations?.reserve(job.part, part.plan.allocations)
          part.releaseReservation = job.part.releaseReservation = () => {
            if (!part.reservationId) return
            reservations?.release(job.part)
            this.db.releaseInventoryReservation(part.reservationId)
            part.reservationId = undefined
          }
        }
      }
    }
  }

  startWebDeposit (user, ownerUuid, requestId, maxBots = 1) {
    const owner = this.resolveWebStorageOwner(user, ownerUuid)
    const contents = maxBots > 1 ? JSON.stringify(['deposit', maxBots]) : 'deposit'
    if (requestId !== undefined && !this.db.reserveWithdrawRequest(user.uuid, ownerUuid, requestId, contents)) return '已找到原存货单，继续核对原单。'
    const record = (status, receipt) => {
      if (requestId !== undefined) this.db.updateWithdrawRequest(user.uuid, ownerUuid, requestId, status, receipt)
    }
    const run = async worker => {
      if (requestId !== undefined && !this.db.beginWithdrawRequest(user.uuid, ownerUuid, requestId)) return
      const result = await worker.handleDeposit(user.username, owner, { requestId })
      record('delivered', { outcome: 'deposit', delivered: [], deposited: result?.deposited || [], reason: result?.reason || '' })
      return result
    }
    const fail = error => {
      record('needs_review', { message: String(error.message || error).slice(0, 1024) })
      this.notifyStorageUser(() => this.reportCommandError(user.username, error, error?.commandContext, true))
    }
    try {
      this.enqueueTask(user.username, 'deposit', run, {
        ...this.webStorageTaskOptions(user, ownerUuid, requestId, maxBots, count => ({
          runs: Array.from({ length: count }, () => worker => worker.handleDeposit(user.username, owner, { requestId, depositWorkers: count }))
        })),
        rejectOnError: requestId !== undefined,
        onCancelled: () => record('no_delivery', { outcome: 'cancelled', delivered: [], deposited: [] })
      }).then(result => this.completeParallelStorage(user.username, 'deposit', result, record)).catch(fail)
    } catch (error) {
      record('needs_review', { message: String(error.message || error).slice(0, 1024) })
      throw error
    }
    return `存货任务已提交到${this.ownerScopeName(owner)}，空闲机器人会自动处理。`
  }

  startWebWithdraw (user, ownerUuid, itemText, amount, targetUsername = '', options = {}) {
    return this.startWebWithdrawMany(user, ownerUuid, [{ item: itemText, amount }], targetUsername, options)
  }

  startWebWithdrawMany (user, ownerUuid, webRequests, targetUsername = '', options = {}) {
    const owner = this.resolveWebStorageOwner(user, ownerUuid)
    if (!Array.isArray(webRequests) || !webRequests.length) throw new Error('请先选择要取出的物品。')
    const target = String(targetUsername || user.username || '').trim()
    if (!/^[A-Za-z0-9_]{3,16}$/.test(target)) throw new Error('目标玩家 ID 格式不正确。')

    const requests = this.normalizeWebWithdrawRequests(user, webRequests)

    const { requestId: id, maxBots = 1, continueWithDeposit: thenDeposit } = options
    if (id !== undefined) {
      const items = requests.map(row => [row.itemKey, row.amount, Boolean(row.looseOnly)])
      const contents = [target.toLowerCase(), items]
      if (thenDeposit) contents.push('deposit')
      if (maxBots > 1) contents.push(['maxBots', maxBots])
      if (!this.db.reserveWithdrawRequest(user.uuid, ownerUuid, id, JSON.stringify(contents))) return '已找到原取货单，继续核对原单。'
    }

    // Web 端取货输入记录：谁在网页上取了什么、交给谁、从哪个仓库取。
    traceStandalone('command', 'input', 'web_withdraw_request', {
      bot: this.botId,
      requestId: id,
      actor: user.username,
      source: 'web',
      owner,
      ownerLabel: this.ownerScopeName(owner),
      target,
      requests: requests.map(request => ({
        name: request.displayName || request.itemId,
        amount: request.amount,
        keyTail: shortKey(request.itemKey)
      })),
      decision: '玩家通过 Web 面板提交取货任务'
    })
    const record = (status, receipt) => {
      if (id !== undefined) this.db.updateWithdrawRequest(user.uuid, ownerUuid, id, status, receipt)
    }
    const run = async worker => {
      if (id !== undefined && !this.db.beginWithdrawRequest(user.uuid, ownerUuid, id)) return
      const result = await worker.handleWithdraw(user.username, '', owner, requests, target, options)
      if (id !== undefined) {
        const delivered = (result?.delivered || []).map(row => ({ itemId: row.itemId, itemKey: row.itemKey, amount: row.amount }))
        const outcome = result?.status || 'unknown'
        // Interrupted delivery may already have moved physical items. Preserve it for reconciliation.
        const status = outcome === 'delivered' || outcome === 'delivered_then_deposit' ? 'delivered'
          : ['empty_plan', 'failed_no_location', 'failed_no_withdraw'].includes(outcome) ? 'no_delivery' : 'needs_review'
        record(status, { outcome, delivered, ...(options.continueWithDeposit ? { deposited: result?.deposit?.deposited || [], reason: result?.deposit?.reason || '' } : {}) })
      }
      return result
    }
    const failed = error => {
      record('needs_review', { message: String(error.message || error).slice(0, 1024) })
      this.notifyStorageUser(() => this.reportCommandError(user.username, error, error?.commandContext, true))
    }
    try {
      // A combined order keeps the same Bot for delivery and collection.
      const withdrawBotLimit = thenDeposit ? 1 : maxBots
      this.enqueueTask(user.username, 'withdraw', run, {
        prepareParallelBatch: worker => worker.prepareParallelWithdraw(user.username, owner, requests),
        ...this.webStorageTaskOptions(user, ownerUuid, id, withdrawBotLimit, (count, prepared) =>
          this.createParallelWithdrawBatch(prepared, owner, requests, count,
            (worker, part) => worker.handleWithdraw(user.username, '', owner, part.requests, target,
              { ...options, requestId: undefined, traceRequestId: id, parallelDelivery: true, prepared: part }))),
        rejectOnError: id !== undefined,
        onCancelled: () => record('no_delivery', { outcome: 'cancelled', delivered: [], deposited: [] })
      }).then(result => this.completeParallelStorage(user.username, 'withdraw', result, record)).catch(failed)
    } catch (error) {
      record('needs_review', { message: String(error.message || error).slice(0, 1024) })
      throw error
    }
    const depositMessage = thenDeposit ? '，交付后机器人会留在原地继续帮你收存' : ''
    return target === user.username
      ? `取货任务已提交，将从${this.ownerScopeName(owner)}取出 ${requests.length} 种物品${depositMessage}。`
      : `取货任务已提交，将从${this.ownerScopeName(owner)}取出 ${requests.length} 种物品并交给 ${target}。`
  }

  normalizeWebWithdrawRequests (user, webRequests) {
    if (!Array.isArray(webRequests) || !webRequests.length) throw new Error('请先选择要取出的物品。')
    return webRequests.map((entry, requestIndex) => {
      const count = this.parsePositiveAmount(entry?.amount, '取出数量')
      if (Object.prototype.hasOwnProperty.call(entry || {}, 'looseOnly') && typeof entry.looseOnly !== 'boolean') {
        throw new Error('散装交付选项必须为布尔值。')
      }
      let resolved = null
      if (entry?.itemKey) {
        const item = this.db.getItemByKey(entry.itemKey)
        if (!item) throw new Error(`找不到物品：${entry.itemKey}`)
        resolved = { ...item, displayName: String(entry.displayName || '').trim() || item.displayName }
      } else {
        const item = String(entry?.item || '').trim()
        if (!item) throw new Error('请填写要取出的物品。')
        resolved = this.resolveStoredItem(item, user.uuid)
      }
      return { ...resolved, amount: count, requestIndex, ...(entry.looseOnly === true ? { looseOnly: true } : {}) }
    })
  }

  craftAvailableRows (ownerUuid) {
    const source = this.db.getCraftAvailableRows || this.db.getCraftAvailableItems ? this.db : this.craftLedger()
    const rows = source.getCraftAvailableRows ? source.getCraftAvailableRows(ownerUuid) : source.getCraftAvailableItems(ownerUuid)
    return (rows || []).filter(isPlainCraftInput)
  }

  // Read-only withdrawal planning shared by Web previews and the execution path.
  // It deliberately stops before reservation, deduction, or any other mutation.
  previewWithdrawShortage (user, ownerUuid, webRequests, { stockOnly = false } = {}) {
    const owner = this.resolveWebStorageOwner(user, ownerUuid)
    const requests = this.normalizeWebWithdrawRequests(user, webRequests)
    const player = { uuid: user.uuid, username: user.username }
    const plan = this.buildWithdrawPlanForRequest(player, owner, requests)
    const eligibleOwnerUuids = this.withdrawSourceOwners(player, owner).map(source => source.uuid)
    const coverage = planShortages({ requests, allocations: plan.allocations, stockOnly: true })
    const shortage = stockOnly || !coverage.shortages.length
      ? coverage
      : this.buildShortageCraftPlan(owner, requests, plan.allocations, { eligibleOwnerUuids })
    if (stockOnly) return {
      ownerUuid: owner.uuid,
      requests: requests.map(({ itemId, amount }) => ({ itemId, amount })),
      notices: plan.notices || [], ...shortage, shortage: shortage.shortages, stockOnly: true
    }
    return {
      owner,
      requests,
      notices: plan.notices || [],
      allocations: plan.allocations || [],
      ...shortage,
      // Keep the singular alias used by Web/projection clients while retaining
      // the planner's explicit plural field for callers that need the raw list.
      shortage: shortage.shortages
    }
  }

  buildShortageCraftPlan (owner, requests, allocations = [], options = {}) {
    return planShortages({
      requests,
      allocations,
      loadAvailableCraftStockByOwner: () => this.buildShortageCraftStock(owner, allocations, options),
      bot: this.bot,
      config: this.config,
      catalog: this.catalog
    })
  }

  buildShortageCraftStock (owner, allocations = [], options = {}) {
    const reservationsAlreadyApplied = Boolean(options?.reservationsAlreadyApplied)
    const primaryOwnerUuid = typeof owner === 'string' ? owner : owner?.uuid
    const ownerUuids = new Set()
    if (primaryOwnerUuid) ownerUuids.add(String(primaryOwnerUuid))
    for (const ownerUuid of options?.eligibleOwnerUuids || []) {
      if (ownerUuid) ownerUuids.add(String(ownerUuid))
    }
    for (const allocation of allocations || []) {
      if (allocation?.ownerUuid) ownerUuids.add(String(allocation.ownerUuid))
    }

    // CraftLedger exposes loose balances and located shulker contents with
    // their exact item keys. Remove only the keys/amounts assigned to this
    // withdrawal before aggregating by item id, so a planned pickup cannot also
    // become a craft input, whether it is loose or boxed.
    const consumedByKey = new Map()
    const consumedBoxes = new Map()
    if (!reservationsAlreadyApplied) {
      for (const allocation of allocations || []) {
        const boxed = allocation?.withdrawMode === 'shulker_extract'
        const itemKey = String(boxed ? allocation.sourceShulkerItemKey || '' : allocation?.itemKey || '')
        if (!itemKey) continue
        const ownerUuid = String(allocation?.ownerUuid || primaryOwnerUuid || '')
        const amount = Number(boxed ? allocation.reservationAmount || allocation.sourceBoxCount || 0 : allocation?.amount || 0)
        if (!ownerUuid || !Number.isFinite(amount) || amount <= 0) continue
        const key = `${ownerUuid}\u0000${itemKey}`
        if (boxed) consumedBoxes.set(key, Math.max(Number(consumedBoxes.get(key) || 0), amount))
        else consumedByKey.set(key, Number(consumedByKey.get(key) || 0) + amount)
      }
    }

    for (const [key, amount] of consumedBoxes) consumedByKey.set(key, Number(consumedByKey.get(key) || 0) + amount)
    const stockByOwner = new Map()
    for (const ownerUuid of ownerUuids) {
      const availableCraftStock = {}
      const ownerConsumedByKey = new Map()
      for (const [key, amount] of consumedByKey) {
        if (key.startsWith(`${ownerUuid}\u0000`)) ownerConsumedByKey.set(key, amount)
      }
      let rows = []
      try {
        rows = this.craftAvailableRows(ownerUuid)
      } catch {
        // Lightweight service fixtures may not provide a CraftLedger DB. An
        // empty snapshot keeps preview/read-only semantics intact.
        rows = []
      }
      for (const row of rows) {
        const itemId = normalizeItemId(row?.itemId)
        const itemKey = String(row?.itemKey || '')
        const amount = Number(row?.amount || 0)
        if (!itemId || !Number.isFinite(amount) || amount <= 0) continue
        const rowOwner = String(row?.ownerUuid || ownerUuid)
        const boxed = row.withdrawMode === 'shulker_extract'
        const consumedKey = `${rowOwner}\u0000${boxed ? row.sourceShulkerItemKey : itemKey}`
        const consumed = boxed
          ? Number(consumedByKey.get(consumedKey) || 0) * row.sourceContainedAmountPerBox
          : Number(ownerConsumedByKey.get(consumedKey) || 0)
        const remaining = Math.max(0, amount - consumed)
        if (!boxed && ownerConsumedByKey.has(consumedKey)) ownerConsumedByKey.set(consumedKey, Math.max(0, consumed - amount))
        if (!remaining) continue
        const name = itemId.replace(/^minecraft:/, '')
        availableCraftStock[name] = Number(availableCraftStock[name] || 0) + remaining
      }
      stockByOwner.set(ownerUuid, availableCraftStock)
    }

    return stockByOwner
  }

  resolveWebStorageOwner (user, ownerUuid) {
    const owner = String(ownerUuid || user.uuid || '').trim()
    if (!owner) throw new Error('缺少仓库归属。')
    if (!this.db.canWebUserAccessOwner(user, owner)) {
      throw new Error('你没有权限操作这个仓库。')
    }
    if (owner.startsWith('vault:')) {
      const warehouse = this.db.getCustomWarehouse(owner.slice(6))
      if (!warehouse) throw new Error(`找不到自定义仓库：${owner}`)
      return this.resolveCustomWarehouseOwner(warehouse)
    }
    if (owner === user.uuid) {
      return { uuid: user.uuid, username: user.username, scope: 'personal' }
    }
    const player = [...Object.keys(this.bot.players)]
      .find(name => this.bot.players[name]?.uuid === owner)
    const known = player ? this.resolvePlayer(player) : null
    const username = known?.username || this.db.ownerLabel(owner)
    return { uuid: owner, username, scope: 'personal' }
  }

  async storePlayerDeposit (owner, referralActorUuid) {
    const pool = this.taskPool
    if (!pool || owner.uuid === this.config.momoOwner) {
      return this.warehouse.depositInventoryForOwner(owner.uuid, owner.username, { referralActorUuid })
    }
    return pool.ownerDeposits.run(owner.uuid, async () => {
      const quota = this.getStorageQuota(owner.uuid, owner.scope)
      // Collection shares determine when to stop fetching and what to offer
      // in status. Passive pickups can arrive in a different distribution.
      // Allocate actual items here, while serializing writes for this owner.
      let slots = Math.max(0, quota.quotaSlots - quota.usedSlots)
      const balances = new Map(this.db.getOwnerBalances(owner.uuid).map(row => [row.itemKey, row.amount]))
      const limits = new Map()
      for (const raw of this.bot.inventory.items()) {
        const item = this.catalog.fromPrismarineItem(raw)
        const amount = Number(raw.count)
        if (!Number.isSafeInteger(amount) || amount <= 0) continue
        const stackSize = Math.max(1, this.catalog.getStackSize(item.itemId))
        const previous = balances.get(item.itemKey) || 0
        const additional = Math.ceil((previous + amount) / stackSize) - Math.ceil(previous / stackSize)
        if (additional > slots) continue
        slots -= additional
        balances.set(item.itemKey, previous + amount)
        limits.set(item.itemKey, (limits.get(item.itemKey) || 0) + amount)
      }
      return this.warehouse.depositInventoryForOwner(owner.uuid, owner.username, { depositLimits: limits, referralActorUuid })
    })
  }

  async handleDeposit (username, owner = null, options = {}) {
    const player = this.getPlayer(username)
    const storageOwner = owner || { ...player, scope: 'personal' }
    const alreadyAtPlayer = Boolean(options.alreadyAtPlayer)
    let quotaReservation
    let releaseCollection
    let sessionLogged = false
    // 存货链路日志：与取货同格式，写入 logs/withdraw-trace-日期.jsonl（kind=deposit）。
    const trace = startTrace({
      bot: this.botId,
      kind: 'deposit',
      actor: username,
      owner: storageOwner.uuid,
      ownerLabel: this.ownerScopeName(storageOwner),
      source: alreadyAtPlayer ? 'withdraw_continue' : 'deposit'
    })
    this.attachWarehouseTrace(trace)
    const logSession = (status, items = [], extra = {}) => {
      if (sessionLogged) return
      sessionLogged = true
      this.logDepositSession(username, storageOwner, status, items, extra)
      traceSummary(trace, {
        status,
        itemCount: this.totalAmount(items || []),
        phase: extra.phase || '',
        reason: extra.reason || ''
      })
    }
    const logCancelledSession = () => {
      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      logSession('cancelled', held, {
        phase: this.active?.phase || 'unknown',
        reason: this.active?.dead ? 'death' : 'cancelled'
      })
    }

    if (this.active) {
      this.active.player = player
      this.active.owner = storageOwner
      this.active.phase = 'prepare_deposit'
    }
    try {
      if (!alreadyAtPlayer) {
        this.msg(username, `准备存入${this.ownerScopeName(storageOwner)}，请稍等。`)
        if (this.bot.inventory.items().length) {
          traceEvent(trace, 'deposit', 'residual_flush_start', {
            decision: '背包有上次残留物品，先回仓清点入库再开始本次存货'
          })
          await this.warehouse.goHomeIfAway()
          if (this.isActiveCancelled()) {
            logCancelledSession()
            return
          }
          await this.flushResidual()
          if (this.isActiveCancelled()) {
            logCancelledSession()
            return
          }
        }

      }

      const quota = this.getStorageQuota(storageOwner.uuid, storageOwner.scope)
      const available = Math.max(0, quota.quotaSlots - quota.usedSlots)
      const reserve = this.taskPool && storageOwner.uuid !== this.config.momoOwner
      if (reserve) {
        const empty = Number(this.bot.inventory.emptySlotCount?.() ?? 36)
        const share = Math.ceil(available / (options.depositWorkers || 1))
        quotaReservation = this.taskPool.reserveDepositSlots(storageOwner.uuid, available, Math.min(empty, share))
      }
      if (available === 0 || (reserve && !quotaReservation)) {
        logSession('quota_full', [], { phase: this.active?.phase || 'quota_check', ...quota })
        this.msg(username, `${this.ownerSubjectName(storageOwner)}当前没有可分配的存入额度（${quota.usedSlots}/${quota.quotaSlots} 格）。`)
        return { reason: '仓库额度已满或已被其他 Bot 预留' }
      }
      const reservedSlots = quotaReservation?.slots || 0
      if (this.taskPool?.playerDeliveries) {
        releaseCollection = await this.taskPool.playerDeliveries.acquireShared(username.toLowerCase(), { signal: this.taskAbortSignal })
      }
      if (!alreadyAtPlayer) {
        if (this.active) this.active.phase = 'deposit_teleport_to_player'
        const teleported = await this.teleportToPlayer(username)
        traceEvent(trace, 'delivery', 'teleport_to_player', {
          target: username,
          ok: Boolean(teleported)
        })
        if (!teleported) {
          await this.warehouse.waitForPickupSettle()
          const receivedAfterTimeout = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
          if (receivedAfterTimeout.length) {
            traceEvent(trace, 'decision', 'teleport_timeout_but_received', {
              held: receivedAfterTimeout.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
              decision: '传送超时但已收到物品，直接回仓入库'
            })
            this.msg(username, `没有检测到你在附近，但已收到物品，正在存入${this.ownerScopeName(storageOwner)}。`)
            if (this.active) this.active.phase = 'deposit_return_home'
            this.saveRecoveryTask('deposit', username, storageOwner, username, 'deposit_return_home')
            await this.warehouse.goHome({ requireWarehouse: true })
            releaseCollection?.()
            releaseCollection = null
            if (this.active) this.active.phase = 'deposit_storing'
            this.saveRecoveryTask('deposit', username, storageOwner, username, 'deposit_storing')
            const result = await this.storePlayerDeposit(storageOwner, player.uuid)
            const status = result.deposited.length
              ? (result.leftover.length ? 'partial_after_teleport_timeout' : 'ok_after_teleport_timeout')
              : (result.leftover.length ? 'no_space_after_teleport_timeout' : 'empty_after_teleport_timeout')
            logSession(status, result.deposited.length ? result.deposited : result.leftover, {
              phase: this.active?.phase || 'deposit_storing',
              depositedAmount: this.totalAmount(result.deposited),
              leftoverAmount: this.totalAmount(result.leftover),
              reason: 'teleport_timeout_with_inventory'
            })
            if (result.deposited.length) {
              const prefix = result.leftover.length ? '部分存入' : '存入完成'
              this.msg(username, `${this.ownerActionPrefix(storageOwner)}${prefix}：${this.formatDepositSummary(result.deposited)}。`)
            } else {
              this.msg(username, result.leftover.length ? `收到物品但暂时无法入库：${this.formatDepositSummary(result.leftover)}。` : '没有收到可入库的物品。')
            }
            if (result.leftover.length) {
              this.accountResidualAsMomo(result.leftover, `deposit leftover after teleport timeout, actor=${username}, owner=${storageOwner.uuid}`)
              const reason = result.stopReason ? `${result.stopReason} ` : '仓库空间不足，'
              this.msg(username, `${reason}剩余${this.formatDepositSummary(result.leftover)}已转记为 momo，避免影响下一个玩家。`)
            }
            this.db.clearRecoveryTask(this.botId)
            return {
              deposited: result.deposited.map(({ itemId, itemKey, amount }) => ({ itemId, itemKey, amount })),
              reason: result.leftover.length ? (result.stopReason || '仓库空间不足') : ''
            }
          }
          logSession('teleport_timeout', [], {
            phase: this.active?.phase || 'deposit_teleport_to_player',
            timeoutMs: this.config.timing.teleportRequestTimeoutMs || 15000
          })
          return
        }
        if (this.isActiveCancelled()) {
          logCancelledSession()
          return
        }
      }
      if (this.active) {
        this.active.type = 'deposit'
        this.active.phase = 'deposit_collecting'
        this.active.targetUsername = username
      }
      this.saveRecoveryTask('deposit', username, storageOwner, username, 'deposit_collecting')
      const leaveDistance = Number(this.config.timing.depositLeaveDistance || 4)
      this.msg(username, `开始收集物品，请在10秒内丢给我；你离开机器人超过${leaveDistance}格后会提前结束。`)

      const deadline = Date.now() + this.config.timing.pickupWindowMs
      if (this.active && options.requestId) {
        this.active.returnSlots = Math.min(this.bot.inventory.emptySlotCount(), reservedSlots || available)
        this.active.returnRequestId = options.requestId
        this.active.returnUntil = deadline
      }
      const shouldStopCollecting = () => {
        if (this.active?.cancelled) return true
        if (reservedSlots) {
          const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
          const remaining = Math.max(0, reservedSlots - this.inventorySlotsForItems(held))
          if (this.active?.returnRequestId) this.active.returnSlots = Math.min(remaining, this.bot.inventory.emptySlotCount())
          if (!remaining) {
            if (this.active) this.active.depositStopReason = 'quota_reserved'
            return true
          }
        }
        // 背包捡满就提前结束收集（与"玩家远离"同级的提前结束条件）：满背包
        // 捡不起玩家丢的物品，干等窗口结束只会让地上的物品堆积甚至消失，
        // 不如立即回去入库，玩家想继续存可以再叫一次。
        if (this.bot.inventory.emptySlotCount?.() === 0) {
          if (this.active) this.active.depositStopReason = 'inventory_full'
          return true
        }
        const playerEntity = this.resolvePlayerEntity(username).entity
        const botPosition = this.bot.entity?.position
        if (!playerEntity?.position || !botPosition) return false
        const distance = playerEntity.position.distanceTo(botPosition)
        if (distance <= leaveDistance) return false
        if (this.active) {
          this.active.depositStopReason = 'player_left'
          this.active.depositPlayerDistance = distance
        }
        return true
      }
      if (this.config.debug) console.log(`[deposit] collecting for ${username}, window=${this.config.timing.pickupWindowMs}ms`)
      try {
        await this.warehouse.collectNearbyDropsUntil(deadline, shouldStopCollecting)
      } finally {
        if (this.active && options.requestId) this.active.returnUntil = 0
      }
      if (this.config.debug) console.log(`[deposit] collect window ended for ${username}, cancelled=${this.active?.cancelled}, reason=${this.active?.depositStopReason || 'timeout'}`)
      if (this.isActiveCancelled()) {
        logCancelledSession()
        return
      }
      await this.warehouse.waitForPickupSettle()
      const collected = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      traceEvent(trace, 'deposit', 'collect_done', {
        stopReason: this.active?.depositStopReason || 'timeout',
        held: collected.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
        decision: collected.length
          ? `收集结束：收到 ${collected.reduce((sum, item) => sum + item.amount, 0)} 个物品`
          : '收集结束：没有收到物品'
      })

      if (this.active) this.active.phase = 'deposit_return_home'
      await this.warehouse.goHome({ requireWarehouse: true })
      releaseCollection?.()
      releaseCollection = null
      if (this.isActiveCancelled()) {
        logCancelledSession()
        return
      }
      if (this.active) this.active.phase = 'deposit_storing'
      this.saveRecoveryTask('deposit', username, storageOwner, username, 'deposit_storing')
      const result = await this.storePlayerDeposit(storageOwner, player.uuid)
      traceEvent(trace, 'deposit', 'deposit_flow_result', {
        deposited: (result.deposited || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
        leftover: (result.leftover || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
        stopReason: result.stopReason || '',
        decision: result.deposited.length
          ? `入库 ${this.totalAmount(result.deposited)} 个${result.leftover.length ? `，剩余 ${this.totalAmount(result.leftover)} 个无法入库` : ''}`
          : (result.leftover.length ? '没有任何物品入库' : '背包是空的，没有可入库物品')
      })
      const status = result.deposited.length
        ? (result.leftover.length ? 'partial' : 'ok')
        : (result.leftover.length ? 'no_space' : 'empty')
      logSession(status, result.deposited.length ? result.deposited : result.leftover, {
        phase: this.active?.phase || 'deposit_storing',
        depositedAmount: this.totalAmount(result.deposited),
        leftoverAmount: this.totalAmount(result.leftover),
        stopReason: this.active?.depositStopReason || 'timeout',
        playerDistance: this.active?.depositPlayerDistance || 0
      })
      if (result.deposited.length) {
        const prefix = result.leftover.length ? '部分存入' : '存入完成'
        this.msg(username, `${this.ownerActionPrefix(storageOwner)}${prefix}：${this.formatDepositSummary(result.deposited)}。`)
      } else {
        this.msg(username, result.leftover.length ? `收到物品但暂时无法入库：${this.formatDepositSummary(result.leftover)}。` : '没有收到可入库的物品。')
      }

      if (result.leftover.length) {
        traceEvent(trace, 'decision', 'leftover_to_momo', {
          leftover: (result.leftover || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
          reason: result.stopReason || '仓库空间不足',
          decision: '未能入库的剩余物品转记为 momo'
        })
        this.accountResidualAsMomo(result.leftover, `deposit leftover, actor=${username}, owner=${storageOwner.uuid}`)
        const reason = result.stopReason ? `${result.stopReason} ` : '仓库空间不足，'
        this.msg(username, `${reason}剩余${this.formatDepositSummary(result.leftover)}已转记为 momo，避免影响下一个玩家。`)
      }
      this.db.clearRecoveryTask(this.botId)
      return {
        deposited: result.deposited.map(({ itemId, itemKey, amount }) => ({ itemId, itemKey, amount })),
        reason: result.leftover.length ? (result.stopReason || '仓库空间不足') : ''
      }
    } catch (error) {
      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      logSession('error', held, {
        phase: this.active?.phase || 'unknown',
        error: error.message
      })
      traceEvent(trace, 'error', 'deposit_error', {
        message: error?.message || String(error),
        phase: this.active?.phase || ''
      })
      throw error
    } finally {
      releaseCollection?.()
      quotaReservation?.release()
      this.detachWarehouseTrace()
    }
  }

  logDepositSession (actorUsername, owner, status, items = [], extra = {}) {
    const details = {
      actor: actorUsername,
      owner: owner.uuid,
      scope: owner.scope || 'personal',
      ...extra
    }
    if (owner.vaultName) details.vault = owner.vaultName
    const message = Object.entries(details)
      .filter(([, value]) => value !== undefined && value !== null && value !== '')
      .map(([key, value]) => `${key}=${String(value).replace(/\s+/g, ' ')}`)
      .join(', ')
    this.db.addTransaction('deposit_session', status, owner.uuid, owner.username, items, message)
  }

  async handleRepairCommand (username, text, taskOptions = {}) {
    const actor = this.getPlayer(username)
    const storageOwner = this.defaultStorageOwnerForPlayer(actor)
    const targetUsername = this.parseRepairTarget(text, username)
    const request = this.buildRepairBottleRequest()
    await this.enqueueTask(username, 'withdraw', worker => worker.handleWithdraw(
      username,
      '',
      storageOwner,
      [request],
      targetUsername,
      { deliveryMode: 'repair' }
    ), taskOptions)
  }

  parseRepairTarget (text, fallbackUsername) {
    const raw = String(text || '').replace(/^!修装备(?:\s+)?/, '').trim()
    if (!raw) return fallbackUsername
    if (!/^[A-Za-z0-9_]{3,16}$/.test(raw)) throw new Error('目标玩家 ID 格式不正确。')
    return raw
  }

  buildRepairBottleRequest () {
    return {
      itemId: REPAIR_BOTTLE_ITEM_ID,
      displayName: this.catalog.getDisplayName(REPAIR_BOTTLE_ITEM_ID) || '经验瓶',
      amount: REPAIR_BOTTLE_AMOUNT
    }
  }

  async handleWithdraw (username, text, owner = null, prebuiltRequests = null, targetUsername = username, options = {}) {
    const player = this.getPlayer(username)
    const storageOwner = owner || { ...player, scope: 'personal' }
    const continueWithDeposit = Boolean(options.continueWithDeposit)
    const deliveryMode = options.deliveryMode === 'repair' ? 'repair' : 'drop'
    const parsedWithdraw = prebuiltRequests
      ? { requests: prebuiltRequests, targetUsername: String(targetUsername || username).trim() }
      : this.parseWithdrawCommand(text, storageOwner, targetUsername || username, player.uuid)
    const deliveryTarget = String(parsedWithdraw.targetUsername || username).trim()
    const deliveryToOther = deliveryTarget !== username
    if (continueWithDeposit && deliveryToOther) {
      throw new Error('存取/取存只能由本人接收物品，不能指定其他目标玩家。')
    }
    if (this.active) {
      this.active.player = player
      this.active.owner = storageOwner
      this.active.targetUsername = deliveryTarget
      this.active.deliveryMode = deliveryMode
      this.active.phase = 'prepare_withdraw'
    }
    const requests = parsedWithdraw.requests
    if (!requests.length) {
      this.msg(username, `格式示例：${storageOwner.scope === 'custom' ? `!${storageOwner.vaultName} 取 石英块64` : '!取 石英块64 石头128 红石块3'}`)
      return
    }

    // 链路日志：从这一刻起，本次取货的每个动作/决策都写入 logs/withdraw-trace-日期.jsonl，
    // 出问题时把对应日期的文件和里面的 traceId 发回来即可逐环节排查。
    const trace = startTrace({
      bot: this.botId,
      kind: 'withdraw',
      actor: username,
      target: deliveryTarget,
      owner: storageOwner.uuid,
      ownerLabel: this.ownerScopeName(storageOwner),
      mode: deliveryMode,
      source: prebuiltRequests ? 'web' : 'chat',
      requestId: options.traceRequestId ?? options.requestId,
      commandText: prebuiltRequests ? '' : String(text || ''),
      commandLogId: this.db.currentCommandLogId?.() || 0,
      enqueuedAt: this.active?.enqueuedAt || null,
      executionStartedAt: this.active?.startedAt || null,
      queueWaitMs: this.active?.enqueuedAt && this.active?.startedAt
        ? Math.max(0, this.active.startedAt - this.active.enqueuedAt) : null,
      requests: requests.map(request => ({
        name: request.displayName || request.itemId,
        amount: request.amount,
        keyTail: shortKey(request.itemKey)
      }))
    })
    this.attachWarehouseTrace(trace)
    let summary = { status: 'interrupted', delivered: [], missing: [] }
    try {
      summary = await this.runWithdrawFlow({
        username,
        player,
        storageOwner,
        requests,
        deliveryTarget,
        deliveryToOther,
        deliveryMode,
        continueWithDeposit,
        returnRequestId: options.requestId,
        parallelDelivery: options.parallelDelivery,
        prepared: options.prepared,
        trace
      }) || summary
      return summary
    } catch (error) {
      traceEvent(trace, 'error', 'task_error', {
        message: error?.message || String(error),
        phase: this.active?.phase || ''
      })
      throw error
    } finally {
      traceSummary(trace, {
        status: summary.status,
        deliveredTypes: this.itemTypeCount(summary.delivered || []),
        deliveredTotal: this.totalAmount(summary.delivered || []),
        missingTypes: this.itemTypeCount(summary.missing || []),
        missingTotal: this.totalAmount(summary.missing || [])
      })
      this.detachWarehouseTrace()
    }
  }

  async prepareWithdrawInventory () {
    await this.warehouse.goHomeIfAway()
    if (this.isActiveCancelled()) return false
    await this.flushResidual()
    return !this.isActiveCancelled()
  }

  async runWithdrawFlow (flow) {
    const { username, player, storageOwner, requests, deliveryTarget, deliveryToOther, deliveryMode, continueWithDeposit, trace, prepared, identityRetries = 0 } = flow
    const msgActor = message => {
      this.msg(username, message)
    }
    const msgTarget = message => this.msg(deliveryTarget, message)
    const eligibleOwnerUuids = this.withdrawSourceOwners(player, storageOwner).map(owner => owner.uuid)
    let shortagePlan = null
    const withShortagePlan = result => shortagePlan
      ? {
          ...result,
          shortagePlan,
          shortages: shortagePlan.shortages,
          shortage: shortagePlan.shortages,
          craft: shortagePlan.craft
        }
      : result
    const recordShortagePlan = (allocations, options, decision) => {
      shortagePlan = this.buildShortageCraftPlan(storageOwner, requests, allocations, {
        ...options,
        eligibleOwnerUuids
      })
      traceEvent(trace, 'plan', 'shortage_plan', {
        requested: shortagePlan.requested,
        allocated: shortagePlan.allocated,
        shortages: shortagePlan.shortages,
        craft: shortagePlan.craft,
        decision
      })
      return shortagePlan
    }
    if (prepared?.worker !== this && !await this.prepareWithdrawInventory()) return { status: 'cancelled', delivered: [], missing: [] }
    if (this.isActiveCancelled()) return { status: 'cancelled', delivered: [], missing: [] }

    const reservationId = prepared?.reservationId || `${this.botId}:${this.active?.taskId || Date.now()}`
    const plan = prepared ? prepared.plan : await this.planAndReserveWithdraw(player, storageOwner, requests, reservationId, trace)
    if (!plan || this.isActiveCancelled()) return { status: 'cancelled', delivered: [], missing: [] }
    traceEvent(trace, 'plan', 'plan_result', {
      notices: plan.notices,
      allocations: plan.allocations.map(item => ({
        name: item.displayName || item.itemId,
        amount: item.amount,
        mode: item.withdrawMode === 'shulker_extract' ? 'shulker_extract' : 'loose',
        sourceBox: item.withdrawMode === 'shulker_extract'
          ? { name: item.sourceShulkerDisplayName || item.sourceShulkerItemKey || '', keyTail: shortKey(item.sourceShulkerItemKey || ''), boxes: item.sourceBoxCount || 0 }
          : undefined,
        keyTail: shortKey(item.itemKey),
        ownerScope: item.ownerScope || storageOwner.scope || '',
        sources: item.sourcePlan?.sources.map(source => ({ chestId: source.chestId, slots: source.slots,
          amount: source.amount, boxCount: source.boxCount, approach: source.approach }))
      })),
      sourceSelection: plan.sourceSelection,
      decision: `按账本拆解为 ${plan.allocations.length} 条取货计划（散装/拆盒），预留库存后逐批执行`
    })
    if (!deliveryToOther) {
      for (const notice of plan.notices) this.msg(username, notice)
    }

    if (!plan.allocations.length) {
      recordShortagePlan(
        plan.allocations,
        { reservationsAlreadyApplied: false },
        '没有可直接取出的库存，按当前散装库存计算缺口合成候选（仅记录，不执行合成）'
      )
      if (deliveryToOther) {
        msgTarget(deliveryMode === 'repair'
          ? `${username} 想给你修装备，但仓库没有可用的经验瓶。`
          : `${username} 想给你取物品，但仓库没有可取出的物品。`)
        msgActor(deliveryMode === 'repair'
          ? `给 ${deliveryTarget} 修装备失败：仓库没有可用的经验瓶。`
          : `给 ${deliveryTarget} 的取货失败：仓库没有可取出的物品。`)
      }
      else this.msg(username, '没有可取出的物品。')
      return withShortagePlan({ status: 'empty_plan', delivered: [], missing: [] })
    }

    traceEvent(trace, 'plan', 'reserve_inventory', { reservationId })

    // Reservations are already reflected by CraftLedger's available-item
    // query, so avoid subtracting these allocations a second time here.
    recordShortagePlan(
      plan.allocations,
      { reservationsAlreadyApplied: true },
      '取货预留已建立，按当前散装库存重新计算缺口合成候选（仅记录，不执行合成）'
    )

    const batches = prepared ? prepared.batches : this.splitAllocationsIntoInventoryBatches(plan.allocations)
    const multiItemWithdraw = deliveryMode === 'drop' && !continueWithDeposit &&
      new Set(plan.allocations.map(item => item.itemKey)).size >= 2
    traceEvent(trace, 'plan', 'batches_split', {
      batches: batches.length,
      multiItemWithdraw,
      batchItems: batches.map(batch => batch.map(item => `${item.displayName || item.itemId}x${item.amount}${item.withdrawMode === 'shulker_extract' ? '(拆盒)' : ''}`))
    })

    const teleportNotice = deliveryMode === 'repair'
      ? `正在从${this.ownerScopeName(storageOwner)}取经验瓶给你修装备，离开4格后自动结束。`
      : (deliveryToOther
          ? `${username} 正在从${this.ownerScopeName(storageOwner)}给你取物品${this.withdrawBatchNoticeSuffix(batches.length)}，请${batches.length > 1 ? '每次' : '稍后'}接受机器人的传送请求。`
          : `正在从${this.ownerScopeName(storageOwner)}给你取物品${this.withdrawBatchNoticeSuffix(batches.length)}，请${batches.length > 1 ? '每次' : '稍后'}接受机器人的传送请求。`)
    if (deliveryToOther) msgTarget(teleportNotice)
    else msgActor(teleportNotice)

    const runBatches = () => this.runWithdrawBatches({
      username,
      playerUuid: player.uuid,
      storageOwner,
      deliveryTarget,
      deliveryToOther,
      deliveryMode,
      batches,
      multiItemWithdraw,
      continueWithDeposit,
      parallelDelivery: flow.parallelDelivery,
      msgActor,
      msgTarget,
      trace
    })

    let attempt
    try {
      attempt = await runBatches()
    } catch (error) {
      // Only the first, single-bot web pick can prove that delivery never
      // began. Do not enter the ordinary shortage/replan path for this order.
      if (error.pickBatchId && flow.returnRequestId && !flow.parallelDelivery && !deliveryToOther &&
          deliveryMode === 'drop' && !continueWithDeposit && batches.length === 1 &&
          !this.isActiveCancelled() && !this.connectionInvalidated &&
          batches[0].every(item => item.ownerUuid === storageOwner.uuid) &&
          !this.itemsExceedingPlan(error.pickedBeforeBox, batches[0]).length) {
        const task = this.db.getRecoveryTask(this.botId)
        if (task?.type !== 'withdraw' || task.phase !== 'withdraw_from_chests' || task.deductionKey !== error.pickBatchId ||
            task.ownerUuid !== storageOwner.uuid || task.actorUsername !== username || task.targetUsername !== deliveryTarget) throw error
        await this.warehouse.returnUndeliveredPick(error.pickedBeforeBox, storageOwner.uuid, flow.returnRequestId)
        this.db.clearRecoveryTask(this.botId)
        traceEvent(trace, 'result', 'task_undelivered_pick_returned', {
          batchId: error.pickBatchId, returned: this.totalAmount(error.pickedBeforeBox)
        })
        return withShortagePlan({ status: 'failed_no_withdraw', delivered: [], missing: this.mergeItems(plan.allocations) })
      }
      if (error.code !== 'ITEM_IDENTITY_UPDATED' || !error.identityReplanSafe || identityRetries >= 2 ||
          this.isActiveCancelled() || this.connectionInvalidated) {
        if (flow.parallelDelivery && error.confirmedDelivery?.length) {
          return withShortagePlan({ status: 'interrupted', delivered: error.confirmedDelivery, missing: [], error })
        }
        throw error
      }
      const replacements = new Map()
      for (const change of error.keyUpdates || []) {
        if (!eligibleOwnerUuids.includes(change.ownerUuid)) throw error
        if (replacements.has(change.oldItemKey) && replacements.get(change.oldItemKey) !== change.itemKey) throw error
        replacements.set(change.oldItemKey, change.itemKey)
      }
      if (!replacements.size) throw error
      const updatedRequests = requests.map(request => replacements.has(request.itemKey)
        ? { ...request, itemKey: replacements.get(request.itemKey) } : request)
      if (prepared) {
        prepared.releaseReservation?.()
      } else {
        this.warehouse.withdrawSourceReservations?.release(this.warehouse.leaseOwner)
        this.db.releaseInventoryReservation(reservationId)
        if (this.active) this.active.reservationId = ''
      }
      this.db.clearRecoveryTask(this.botId)
      traceEvent(trace, 'plan', 'item_identity_replan', {
        changes: error.keyUpdates,
        attempt: identityRetries + 1,
        decision: '同格同名物品更新，数量和归属已保留；未搬运或交付，释放旧预留并重新规划'
      })
      return this.runWithdrawFlow({ ...flow, requests: updatedRequests, prepared: undefined, identityRetries: identityRetries + 1 })
    }
    if (attempt.cancelled || attempt.aborted) {
      return withShortagePlan({ status: attempt.aborted ? 'aborted' : 'cancelled', delivered: this.mergeItems(attempt.allDeducted), missing: [] })
    }

    let deliveredTotal = this.mergeItems(attempt.allDeducted)
    if (!deliveredTotal.length) {
      // 缺失物品全部没有木桶位置记录（有账无物）：warehouse 已按距离逐个打开
      // 已登记木桶现场找过并刷新了记录，这里不再做无效的就地核对重试。
      // 残余物品不入库，留给后续任务的 flushResidual / 任务收尾统一处理。
      const unlocatedKeys = new Set((attempt.allUnlocated || []).map(item => item.itemKey))
      const missingItems = attempt.allMissing || []
      if (missingItems.length && missingItems.every(item => unlocatedKeys.has(item.itemKey))) {
        const searchedBarrels = Number(attempt.searchedUnlocatedBarrels) || 0
        traceEvent(trace, 'decision', 'skip_retry_unlocated', {
          missing: missingItems.map(item => ({ name: item.displayName || item.itemId, amount: item.amount, keyTail: shortKey(item.itemKey) })),
          searchedBarrels,
          decision: '缺失物品全部没有位置记录：已现场搜桶并刷新记录，跳过就地核对重试，残余不入库'
        })
        await this.warehouse.goHome({ requireWarehouse: true })
        const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
        if (held.length) {
          msgActor(`机器人身上保留着 ${held.length} 种物品，将在后续任务开始前统一回仓。`)
        }
        // 未定位数只登记异常，可靠读到的归属格已随桶快照更新。
        this.autoReconcileConfirmedMissing(storageOwner, missingItems, username)
        msgActor(`账本有库存，搜索 ${searchedBarrels} 个木桶后仍未找到 ${this.formatItemList(missingItems)}。已登记库存异常，未定位的数量保留待复核。`)
        if (!held.length) this.db.clearRecoveryTask(this.botId)
        return withShortagePlan({ status: 'failed_no_location', delivered: [], missing: this.mergeItems(missingItems) })
      }

      // 取货时已就地核对每个木桶：实物少了当场刷新该木桶记录，读到整桶为空按服务器卡顿处理并保留原记录。
      // 这里先把残余放回清点，再按最新木桶记录立即重试一次，不做耗时的全仓同步。
      traceEvent(trace, 'decision', 'retry_after_recheck', {
        decision: '一批都没取到：先回仓把残余放回清点，按刚刷新的木桶记录立即重试一轮'
      })
      await this.warehouse.goHome({ requireWarehouse: true })
      const returned = await this.warehouse.depositInventoryWithoutBalance('withdraw_failed_return', `owner=${storageOwner.uuid}, actor=${username}`, { ownerUuid: storageOwner.uuid, ownersByKey: attempt.ownersByKey || null })
      if (!returned.leftover.length && batches.some(batch => batch.some(item => item.sourcePlan))) {
        throw new Error('固定货源取货未确认，已将残余物品回库；原货源位置或指纹可能已变化，请重新发起取货。')
      }
      if (!returned.leftover.length) {
        msgActor('账本有库存但没有取出任何物品，已逐个木桶核对实际库存，正在按最新记录重试……')
        attempt = await runBatches()
        if (attempt.cancelled || attempt.aborted) {
          return withShortagePlan({
            status: attempt.aborted ? 'aborted' : 'cancelled',
            delivered: this.mergeItems(attempt.allDeducted),
            missing: []
          })
        }
        deliveredTotal = this.mergeItems(attempt.allDeducted)
      }
    }

    if (!deliveredTotal.length) {
      traceEvent(trace, 'result', 'task_failed_no_withdraw', {
        decision: '就地核对并重试后仍未交付，本次取货失败；取出和回存已按实物更新账本'
      })
      await this.warehouse.goHome({ requireWarehouse: true })
      const returned = await this.warehouse.depositInventoryWithoutBalance('withdraw_failed_return', `owner=${storageOwner.uuid}, actor=${username}`, { ownerUuid: storageOwner.uuid, ownersByKey: attempt.ownersByKey || null })
      if (returned.leftover.length) {
        throw new Error(`取货失败后仍有物品未能回库，已保留原归属等待恢复：${this.formatItemList(returned.leftover)}`)
      }
      if (deliveryMode === 'repair') {
        if (deliveryToOther) msgTarget(`${username} 想给你修装备，但你离开太远或未能成功使用经验瓶，本次已取消。`)
        this.msg(username, `${this.ownerActionPrefix(storageOwner)}修装备未开始或未成功使用经验瓶，已把经验瓶回收入库，本次不会扣除库存。`)
      } else if (deliveryToOther) {
        msgTarget(`${username} 给你的取货失败：仓库实物取出失败，请稍后再试。`)
        msgActor(`给 ${deliveryTarget} 的取货失败：仓库实物取出失败，请稍后再试。`)
      } else {
        // 重试后仍一无所获：缺口就地确认完毕（取到又放回的不计缺失），当场修账。
        // 背包已满导致的少取不是仓库缺货，不修账。
        this.autoReconcileConfirmedMissing(storageOwner, (attempt.allMissing || []).filter(item => !item.inventoryFull), username)
        this.msg(username, `账本有库存，但按本地木桶记录没有取出：${this.formatItemList(plan.allocations)}。已重试并登记缺口；已可靠读到的木桶按实物更新，未确认的记录保留，请管理员在Web管理页核对库存异常。`)
      }
      this.db.clearRecoveryTask(this.botId)
      return withShortagePlan({ status: 'failed_no_withdraw', delivered: [], missing: this.mergeItems(plan.allocations) })
    }

    const missingByItem = this.groupMissingByDisplay(plan.allocations, attempt.allWithdrawn, attempt.allMissing)
    // 实物取出已更新格子账；未确认的缺口只留痕，不再猜测扣账。
    // 背包已满导致的少取仍在仓库，不属于缺失。
    const reconcilableMissing = (attempt.allMissing || []).filter(item => !item.inventoryFull)
    const reconciledMissing = this.autoReconcileConfirmedMissing(storageOwner, reconcilableMissing, username)
    traceEvent(trace, 'result', 'task_delivered', {
      delivered: deliveredTotal.map(item => ({ name: item.displayName || item.itemId, amount: item.amount, keyTail: shortKey(item.itemKey) })),
      missingNotices: missingByItem,
      reconciledMissing,
      decision: '实物已交付并记录流水；库存余额已在取出和回存时更新'
    })
    if (!deliveryToOther) {
      for (const notice of missingByItem) this.msg(username, notice)
      if (reconciledMissing.length) this.msg(username, '缺口已登记库存异常，未重复扣账；管理员可在Web管理页复核。')
    }

    if (deliveryToOther) {
      const suffix = missingByItem.length ? '，部分物品仓库实物不足，未取到。' : '。'
      msgTarget(deliveryMode === 'repair'
        ? `${username} 给你修装备已完成：共用了 ${this.totalAmount(deliveredTotal)} 个${this.buildRepairBottleRequest().displayName}${suffix}`
        : `${username} 给你的取货已送达：${this.formatWithdrawSummary(deliveredTotal)}${suffix}`)
      msgActor(deliveryMode === 'repair'
        ? `给 ${deliveryTarget} 修装备已完成：共用了 ${this.totalAmount(deliveredTotal)} 个${this.buildRepairBottleRequest().displayName}${suffix}`
        : `给 ${deliveryTarget} 的取货已送达：${this.formatWithdrawSummary(deliveredTotal)}${suffix}`)
    } else {
      this.msg(username, deliveryMode === 'repair'
        ? `${this.ownerActionPrefix(storageOwner)}修装备完成：共用了 ${this.totalAmount(deliveredTotal)} 个${this.buildRepairBottleRequest().displayName}。`
        : `${this.ownerActionPrefix(storageOwner)}取货完成：${this.formatWithdrawSummary(deliveredTotal)}。`)
    }

    if (continueWithDeposit) {
      const deposit = await this.handleDeposit(username, storageOwner, { requestId: flow.returnRequestId })
      return withShortagePlan({ status: 'delivered_then_deposit', delivered: deliveredTotal, missing: attempt.allMissing || [], deposit })
    }
    this.db.clearRecoveryTask(this.botId)
    return withShortagePlan({ status: 'delivered', delivered: deliveredTotal, missing: attempt.allMissing || [] })
  }

  // 已回读的格子在取货时更新；未确认的缺口只登记异常，不凭取货失败再次扣余额。
  autoReconcileConfirmedMissing (storageOwner, missingItems, username) {
    if (!missingItems?.length) return []
    try {
      if (typeof this.db.deductConfirmedMissing !== 'function') return []
      return this.db.deductConfirmedMissing(
        storageOwner.uuid,
        storageOwner.username || username || '',
        missingItems,
        '取货时确认缺失'
      )
    } catch (error) {
      console.warn(`[withdraw-auto-reconcile] 登记取货缺口失败：${error?.message || error}`)
      return []
    }
  }

  async runWithdrawBatches ({ username, playerUuid, storageOwner, deliveryTarget, deliveryToOther, deliveryMode, batches, multiItemWithdraw = false, continueWithDeposit, parallelDelivery, msgActor, msgTarget, trace }) {
    const referralActorUuid = deliveryMode === 'drop' && !deliveryToOther ? playerUuid : ''
    const allWithdrawn = []
    const allDeducted = []
    const allMissing = []
    const allUnlocated = []
    let searchedUnlocatedBarrels = 0
    let cancelled = false
    let aborted = false
    let ownersByKey = new Map()
    for (let index = 0; index < batches.length; index++) {
      const batch = batches[index]
      ownersByKey = this.withdrawOwnersByKey(batch, storageOwner)
      if (this.active) this.active.withdrawOwnersByKey = [...ownersByKey]
      // 幂等键必须带进程盐：任务序号重启归零，裸拼会与旧任务撞键导致漏记流水。
      const batchId = `withdraw:${this.botId}:${this.active?.taskId || 'legacy'}:${index + 1}:${DEDUCTION_KEY_SALT}`
      this.setWithdrawBatchProgress(index + 1, batches.length, 'withdraw_from_chests')
      this.saveRecoveryTask('withdraw', username, storageOwner, deliveryTarget, 'withdraw_from_chests', [], batchId, ownersByKey)
      traceEvent(trace, 'batch', 'batch_start', {
        batchId,
        index: index + 1,
        total: batches.length,
        items: batch.map(item => ({
          name: item.displayName || item.itemId,
          amount: item.amount,
          mode: item.withdrawMode === 'shulker_extract' ? 'shulker_extract' : 'loose',
          keyTail: shortKey(item.itemKey)
        }))
      })
      let physical
      const pickingStarted = Date.now()
      try {
        physical = await this.withdrawBatchWithQuantityGuard(batch, {
          username,
          storageOwner,
          deliveryTarget,
          batchIndex: index + 1,
          totalBatches: batches.length,
          multiItemWithdraw,
          trace
        })
      } catch (error) {
        if (Array.isArray(error.pickedBeforeBox) && !error.uncertainTransfer && !error.withdrawalUnresolved &&
            !error.recoveryRequired) error.pickBatchId = batchId
        if (error.code === 'ITEM_IDENTITY_UPDATED') {
          error.identityReplanSafe = index === 0 && !error.identityTransferStarted &&
            !allWithdrawn.length && !allDeducted.length && !allMissing.length && !this.bot.inventory.items().length
        }
        throw error
      }
      const sourceReservations = this.warehouse.withdrawSourceReservations
      sourceReservations?.release(this.warehouse.leaseOwner, batch)
      if (physical.replacementSources?.length) sourceReservations?.release(this.warehouse.leaseOwner, physical.replacementSources)
      traceEvent(trace, 'batch', 'batch_physical_result', {
        batchId,
        pickingMs: Date.now() - pickingStarted,
        withdrawn: (physical.withdrawn || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
        missing: (physical.missing || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount }))
      })
      if (physical.missing?.length) allMissing.push(...physical.missing)
      if (physical.unlocated?.length) allUnlocated.push(...physical.unlocated)
      searchedUnlocatedBarrels += Number(physical.searchedUnlocatedBarrels) || 0
      if (this.isActiveCancelled()) {
        cancelled = true
        break
      }

      const delivered = this.allocateWithdrawnToPlanned(batch, physical.withdrawn)

      if (!delivered.length) {
        traceEvent(trace, 'batch', 'batch_no_delivery', {
          batchId,
          decision: '该批计划物品一个都没取到，直接进入下一批'
        })
        continue
      }
      allWithdrawn.push(...delivered)

      let releaseHandoff
      const handoffStarted = Date.now()
      if (parallelDelivery) {
        this.setWithdrawBatchProgress(index + 1, batches.length, 'withdraw_wait_handoff')
        try {
          releaseHandoff = await this.taskPool.playerDeliveries.acquire(deliveryTarget.toLowerCase(), { signal: this.taskAbortSignal })
        } catch (error) {
          if (!this.taskAbortSignal?.aborted) throw error
          cancelled = true
          break
        }
      }
      try {
        if (this.isActiveCancelled()) {
          cancelled = true
          break
        }
        this.setWithdrawBatchProgress(index + 1, batches.length, 'withdraw_teleport_to_player')
        const teleportStarted = Date.now()
        const teleported = await this.teleportToPlayer(deliveryTarget, { notify: false, trace, batchId })
        traceEvent(trace, 'delivery', 'teleport_to_player', {
          batchId,
          handoffWaitMs: parallelDelivery ? teleportStarted - handoffStarted : 0,
          teleportMs: Date.now() - teleportStarted,
          target: deliveryTarget,
          ok: Boolean(teleported)
        })
        if (!teleported) {
          this.setWithdrawBatchProgress(index + 1, batches.length, 'withdraw_tpa_timeout_return_home')
          this.saveRecoveryTask('withdraw', username, storageOwner, deliveryTarget, 'withdraw_tpa_timeout_return_home', [], batchId, ownersByKey)
          await measureTracePhase(trace, 'return_home', { batchId, reason: 'tpa_timeout' },
            () => this.warehouse.goHome({ requireWarehouse: true }))
          // 格子账下取出的东西已出账，回存落地会自动记回原主名下：按这批物品各自的主人回存
          const result = await measureTracePhase(trace, 'restock', { batchId, reason: 'tpa_timeout' },
            () => this.warehouse.depositInventoryWithoutBalance('withdraw_tpa_timeout', `actor=${username}, target=${deliveryTarget}`, { ownerUuid: storageOwner.uuid, ownersByKey }))
          if (result.leftover.length) {
            throw new Error(`传送取消后仍有物品未能回库，已保留原归属等待恢复：${this.formatItemList(result.leftover)}`)
          }
          const partial = this.mergeItems(allDeducted)
          if (partial.length) {
            if (deliveryToOther) {
              msgTarget(`${username} 给你的部分物品已送达：${this.formatWithdrawSummary(partial)}。剩余取货因未接受传送请求已取消。`)
              msgActor(`给 ${deliveryTarget} 的部分物品已送达：${this.formatWithdrawSummary(partial)}。剩余取货因对方未接受传送请求已取消。`)
            } else {
              this.msg(username, `${this.ownerActionPrefix(storageOwner)}已分批取出部分物品：${this.formatWithdrawSummary(partial)}。剩余取货因未接受传送请求已取消。`)
            }
          } else if (deliveryToOther) {
            msgActor(deliveryMode === 'repair'
              ? `给 ${deliveryTarget} 修装备已取消：对方未接受传送请求。`
              : `给 ${deliveryTarget} 的取货已取消：对方未接受传送请求。`)
          }
          this.db.clearRecoveryTask(this.botId)
          aborted = true
          break
        }

        if (this.isActiveCancelled()) {
          cancelled = true
          break
        }
        // !存取专属：tpa 落地后先等 1s 再开始丢物品，给维度切换后的状态留缓冲；
        // 普通 !取（continueWithDeposit=false）不等待，行为不变。
        if (continueWithDeposit) {
          traceEvent(trace, 'delivery', 'withdraw_pause_before_drop', {
            batchId,
            ms: 1000,
            decision: '存取指令：tpa 到玩家身边后等 1s 再开始丢物品'
          })
          await sleep(1000)
        }
        const deliveryPhase = deliveryMode === 'repair' ? 'withdraw_repairing' : 'withdraw_dropping'
        this.setWithdrawBatchProgress(index + 1, batches.length, deliveryPhase)
        this.saveRecoveryTask('withdraw', username, storageOwner, deliveryTarget, deliveryPhase, delivered, batchId, ownersByKey)
        const deliveryStarted = Date.now()
        const dropped = deliveryMode === 'repair'
          ? await this.warehouse.repairPlayerWithExperienceBottles(deliveryTarget, {
              itemId: REPAIR_BOTTLE_ITEM_ID,
              maxDistance: REPAIR_MAX_DISTANCE
            })
          : await this.dropWithdrawItemsToPlayer(deliveryTarget, delivered)
        traceEvent(trace, 'delivery', 'deliver_to_player', {
          batchId,
          deliveryMs: Date.now() - deliveryStarted,
          target: deliveryTarget,
          mode: deliveryMode,
          dropped: (dropped || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount }))
        })
        if (!parallelDelivery && this.isActiveCancelled()) {
          cancelled = true
          break
        }

        const deduct = this.allocateWithdrawnToPlanned(delivered, dropped)
        traceEvent(trace, 'ledger', 'deduct_plan', {
          batchId,
          deduct: (deduct || []).map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
          undeliveredReturned: (dropped || []).length ? undefined : '本轮未交付；剩余物品须回存后恢复对应库存余额'
        })

        if (deduct.length) {
          this.recordWithdrawDeduction(storageOwner, deduct, `actor=${username}, target=${deliveryTarget}, batch=${index + 1}/${batches.length}`, batchId, referralActorUuid)
          this.saveRecoveryTask('withdraw', username, storageOwner, deliveryTarget, 'withdraw_return_home', [], batchId, ownersByKey)
          allDeducted.push(...deduct)
        } else {
          this.saveRecoveryTask('withdraw', username, storageOwner, deliveryTarget, 'withdraw_return_home', [], batchId, ownersByKey)
        }

        if (this.isActiveCancelled()) {
          cancelled = true
          break
        }
        // 存取也先离开交货现场，再单独传送收货，避免收集器追捡刚送出的材料。
        this.setWithdrawBatchProgress(index + 1, batches.length, 'withdraw_return_home')
        await measureTracePhase(trace, 'return_home', { batchId },
          () => this.warehouse.goHome({ requireWarehouse: true }))
        if (this.isActiveCancelled()) {
          cancelled = true
          break
        }
        // 未交付的计划物品回原主，玩家额外塞入的其他物品归本次取货仓库。
        const residual = await measureTracePhase(trace, 'restock', { batchId },
          () => this.warehouse.depositInventoryForOwner(storageOwner.uuid, storageOwner.username, { ownersByKey }))
        if (residual.leftover?.length) {
          throw new Error(`取货剩余物品未能回库，已保留原归属等待恢复：${this.formatItemList(residual.leftover)}`)
        }
        if (residual.deposited.length) {
          msgActor(`背包剩余物品已按取货归属回收入库，其他物品存入${this.ownerScopeName(storageOwner)}：${this.formatDepositSummary(residual.deposited)}。`)
        }
      } catch (error) {
        if (parallelDelivery && allDeducted.length && error && typeof error === 'object') {
          error.confirmedDelivery = this.mergeItems(allDeducted)
        }
        throw error
      } finally {
        releaseHandoff?.()
      }
    }

    return { allWithdrawn, allDeducted, allMissing, allUnlocated, searchedUnlocatedBarrels, cancelled, aborted, ownersByKey }
  }

  async dropWithdrawItemsToPlayer (username, requestedItems) {
    if (typeof this.warehouse.dropItemsToPlayer === 'function') {
      return this.warehouse.dropItemsToPlayer(username, requestedItems)
    }

    const requested = this.mergeItems(requestedItems || [])
    const dropped = []
    if (this.bot.currentWindow) {
      this.bot.closeWindow(this.bot.currentWindow)
      await sleep(150)
    }

    for (const request of requested) {
      let remaining = Number(request.amount || 0)
      while (remaining > 0) {
        const item = this.bot.inventory.items().find(entry => {
          const normalized = this.catalog.fromPrismarineItem(entry)
          return normalized.itemKey === request.itemKey
        })
        if (!item) break

        const normalized = this.catalog.fromPrismarineItem(item)
        const amount = Math.min(remaining, Number(item.count || 0))
        const before = this.warehouse.inventoryCountByItemKey(normalized.itemKey)
        await this.warehouse.lookAtPlayer(username)
        if (amount >= item.count) {
          await this.warehouse.dropStackFast(item)
        } else {
          const timeoutMs = Number(this.config.timing.dropConfirmTimeoutMs || 5000)
          for (let index = 0; index < amount; index++) {
            await this.warehouse.withTimeout(
              this.bot.clickWindow(item.slot, 0, 4),
              timeoutMs,
              `逐个丢出物品超时 slot=${item.slot}`
            )
          }
        }

        const moved = await this.warehouse.waitForInventoryDecrease(normalized.itemKey, before)
        if (moved <= 0) throw new Error(`丢出 ${normalized.displayName} 超时，背包数量没有减少。`)
        const deliveredAmount = Math.min(remaining, moved)
        dropped.push({ ...normalized, amount: deliveredAmount })
        remaining -= deliveredAmount
        await sleep(this.config.timing.dropIntervalMs)
      }
    }

    return this.mergeItems(dropped)
  }

  async withdrawBatchWithQuantityGuard (batch, context = {}) {
    const ownersByKey = this.withdrawOwnersByKey(batch, context.storageOwner)
    const maxAttempts = 2
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let physical
      let transferError = null
      try {
        physical = await this.warehouse.withdrawAllocations(batch, {
          multiItemWithdraw: context.multiItemWithdraw === true,
          canReplaceWithdrawSources: () => !this.isActiveCancelled()
        })
      } catch (error) {
        if (!error?.uncertainTransfer || error?.recoveryRequired || error?.withdrawalUnresolved) throw error
        if (error.windowConfirmation) await this.warehouse.reconcilePendingSlotLedger()
        transferError = error
      }
      const settleMs = Math.max(0, Number(this.config.timing?.containerSettleMs ?? 250))
      const settleStartedAt = performance.now()
      if (settleMs > 0) await sleep(settleMs)
      traceEvent(context.trace, 'take', 'withdraw_settle', {
        scope: 'batch_guard', requestedMs: settleMs, waitedMs: Math.round(performance.now() - settleStartedAt), skippedMs: 0
      })

      const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
      const excess = this.itemsExceedingPlan(held, batch)
      if (!transferError && !excess.length) {
        traceEvent(context.trace, 'ledger', 'quantity_guard_ok', {
          attempt,
          held: held.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
          decision: '背包实际物品与取货计划核对一致'
        })
        return {
          ...physical,
          withdrawn: held
        }
      }

      const details = [
        `actor=${context.username || ''}`,
        `owner=${context.storageOwner?.uuid || ''}`,
        `target=${context.deliveryTarget || ''}`,
        `batch=${context.batchIndex || 1}/${context.totalBatches || 1}`,
        `attempt=${attempt}/${maxAttempts}`,
        `excess=${this.formatItemList(excess)}`,
        ...(transferError ? [`uncertain=${transferError.message}`] : [])
      ].join(', ')
      console.warn(`[withdraw-quantity-guard] ${details}`)
      traceEvent(context.trace, 'decision', transferError ? 'quantity_guard_uncertain' : 'quantity_guard_overage', {
        attempt,
        maxAttempts,
        excess: excess.map(item => ({ name: item.displayName || item.itemId, amount: item.amount })),
        ...(transferError ? { reason: transferError.message } : {}),
        decision: transferError ? '取料状态不确定，先全部回库核对再重试，不重复换桶取料' : '背包里多出了计划之外的物品（数量异常），先全部回库再重试'
      })

      // 取货时账目已跟着实物扣掉；回库落地会自动记回主人名下，所以要说明这些东西是谁的。
      const returned = await this.warehouse.depositInventoryWithoutBalance('withdraw_overage_return', details, { ownerUuid: context.storageOwner?.uuid || '', ownersByKey })
      if (returned.leftover?.length) {
        throw new Error(`取货数量异常，且多取物品未能全部回库：${this.formatItemList(returned.leftover)}`)
      }
      if (batch.some(item => item.sourcePlan)) {
        traceEvent(context.trace, 'decision', 'quantity_guard_pinned_stop', {
          decision: '本批已全部回库，原固定格子和源盒指纹不能复用；停止任务，请按最新库存重新取货'
        })
        throw new Error('取货确认异常，已将本批物品全部回库；固定货源已变化，请重新发起取货。')
      }
      if (attempt === maxAttempts) {
        throw new Error(transferError
          ? `散装取货确认连续异常，已将本批物品回库并终止任务：${transferError.message}`
          : `散装取货数量连续异常，已将本批物品回库并终止任务：${this.formatItemList(excess)}`)
      }
    }

    return { withdrawn: [], missing: batch, unlocated: [] }
  }

  async handleQuery (username, text, storageOwner = null) {
    const parts = text.split(/\s+/).filter(Boolean)
    let owner = storageOwner || { ...this.getPlayer(username), scope: 'personal' }
    let itemName = parts.slice(1).join(' ')

    if (parts.length >= 3 && parts[1].toLowerCase() === 'momo') {
      if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限查询 momo。')
        return
      }
      owner = { uuid: this.config.momoOwner, username: 'momo' }
      itemName = parts.slice(2).join(' ')
    }

    if (!itemName) {
      this.msg(username, '查询只支持单一物品，格式：!查 石头')
      return
    }

    const actor = this.getPlayer(username)
    const items = this.resolveStoredItemsForOwnerQuery(owner.uuid, itemName, actor.uuid)
    const shulkers = this.resolveShulkerContentsForOwnerQuery(owner.uuid, itemName, actor.uuid)
    if (!items.length && !shulkers.length) {
      this.msg(username, `${this.queryOwnerLabel(owner)}没有匹配当前库存的物品：${itemName}`)
      return
    }
    this.sendQueryResult(username, this.queryOwnerLabel(owner), items, shulkers)
  }

  // Synthesis (ported from olela bot, 2026-11-02): craft an item using only what the
  // warehouse already holds. No collection chain — the planner rejects orders whose
  // inputs are missing from storage. The pool serializes crafts while allowing
  // other bots to keep handling ordinary storage tasks.
  // This is the internal entry point; the web panel and the mods are untouched.
  craftLedger () {
    if (!this._craftLedger) {
      const CraftLedger = require('./craft/ledger')
      this._craftLedger = new CraftLedger(this.db)
    }
    return this._craftLedger
  }

  getCraftController () {
    if (!this.craftController) {
      const { CraftController } = require('./craft/controller')
      this.craftController = new CraftController({
        bot: this.bot, db: this.db, catalog: this.catalog, config: this.config,
        warehouse: this.warehouse, executor: this.bot._craftingExecutor,
        botId: this.botId, ledger: this.craftLedger(),
        debugCraft: (event, details) => this.debugCraft(event, details),
        validateOwner: (owner, actor) => this.validateCraftOwner(owner, actor),
        quota: owner => this.getStorageQuota(owner.uuid, owner.scope)
      })
    }
    return this.craftController
  }

  validateCraftOwner (owner, username) {
    const player = this.getPlayer(username)
    if (owner.scope === 'custom' || owner.uuid.startsWith('vault:')) {
      const name = owner.vaultName || owner.uuid.slice(6)
      if (!this.db.getCustomWarehouse(name) || !this.db.isCustomWarehouseMember(name, player.uuid)) {
        throw new Error('组织仓库已不存在或你不是该仓库成员，无法使用合成。')
      }
    } else if (owner.uuid !== player.uuid) throw new Error('合成仓库归属与请求玩家不一致。')
  }

  // Internal backend only. No dispatcher, command, HTTP or UI registration.
  getPackingController () {
    if (!this.packingController) {
      const { PackingController } = require('./packing')
      this.packingController = new PackingController({ bot: this.bot, db: this.db, catalog: this.catalog,
        warehouse: this.warehouse, config: this.config, botId: this.botId,
        validateOwner: (owner, actor) => this.validatePackingOwner(owner, actor) })
    }
    return this.packingController
  }

  enqueuePacking (request) {
    if (!this.taskPool) return this.runExclusive(request.actor, 'packing', () => this.getPackingController().run(request))
    return this.taskPool.enqueue({ username: request.actor, type: 'packing',
      run: worker => worker.getPackingController().run(request) })
  }

  validatePackingOwner (owner, actor) {
    const player = this.getPlayer(actor)
    if (!owner || typeof owner.uuid !== 'string' || !player?.uuid) throw new Error('Invalid packing owner or actor')
    if (owner.scope === 'custom' || owner.uuid.startsWith('vault:')) {
      const name = owner.vaultName || owner.uuid.slice(6)
      const warehouse = this.db.getCustomWarehouse(name)
      if (!warehouse || owner.uuid !== `vault:${warehouse.nameLower}` || !this.db.isCustomWarehouseMember(name, player.uuid)) {
        throw new Error('Packing owner identity or warehouse membership is invalid')
      }
    } else if (owner.scope !== 'personal' || owner.uuid !== player.uuid) throw new Error('Packing owner does not belong to actor')
  }

  async recoverOwnPacking () {
    if (this.taskPool?.hasInFlightPacking?.(this.botId)) await this.taskPool.waitForPackingDrain(this.botId)
    if (!this.db.hasPendingPacking?.(this.botId)) return null
    if (this.connectionInvalidated) throw new Error('连接已失效，装盒恢复留待原机器人重连。')
    const controller = this.getPackingController()
    const recover = async () => {
      try { return await controller.recover() } catch (error) {
        // An unresolved journal with proven empty inventory is not a global or
        // per-bot quarantine. Physical residue, however, cannot enter momo or a
        // subsequent player's ordinary task.
        if (this.connectionInvalidated || controller.isBusy()) throw error
        const clean = await this.warehouse.withWarehouseLock(async () => {
          const check = () => {
            if (this.connectionInvalidated) throw error
            this.warehouse.assertConnectionHealthy?.()
          }
          return !(await controller.storage.player(check)).length
        })
        if (!clean) throw error
        const operationId = error.operationId || controller.ledger.pending(this.botId)[0]?.id
        if (operationId) this.db.beginPackingInventoryHandoff?.(this.botId, operationId)
        return { status: 'recovery_required', operationId: error.operationId, inventoryClean: true }
      }
    }
    const result = await (this.taskPool?.withPackingRecoveryLease
      ? this.taskPool.withPackingRecoveryLease(this, recover)
      : recover())
    if (!this.db.hasPendingPacking?.(this.botId) && !this.taskPool?.hasInFlightPacking?.(this.botId)) {
      try {
        if (!this.catalog.aggregatePrismarineItems(this.bot.inventory.items()).length) this.db.clearPackingInventoryHandoff?.(this.botId)
      } catch {}
    }
    return result
  }

  async handleCraft (username, text, storageOwner = null) {
    if (this.config.craft?.enabled === false || !this.bot._craftingExecutor) {
      this.msg(username, '合成功能未启用（缺少合成执行器）。')
      return
    }
    const parsed = this.parseCraftRequest(String(text).replace(/^!合成\s*/, ''))
    if (!parsed.ok) { this.msg(username, parsed.error); return }
    this.debugCraft('service.request_received', {
      actor: username,
      target: { name: parsed.itemName, quantity: parsed.quantity }
    })
    const player = this.getPlayer(username)
    const owner = storageOwner || { ...player, scope: 'personal' }
    this.validateCraftOwner(owner, username)
    // Same resolution chain as deposit/withdraw: personal alias -> global alias
    // -> catalog display names. Falls back to the raw string for catalog ids.
    const alias = this.resolveByAliasChain(parsed.itemName, player.uuid)
    if (alias.layer === 'disabled') throw new Error('该物品别名已停用。')
    const resolved = this.catalog.resolveName(alias.item?.itemId || parsed.itemName)
    const targetLabel = itemLabel(this.catalog, resolved.itemId || resolved.name || parsed.itemName)
    const planned = require('./craft').planToCraftCommand({
      item: resolved.name, quantity: parsed.quantity,
      available: this.availableCraftStock(owner.uuid), config: this.config, forceCraft: true, allowMixedPlanks: true, bot: this.bot
    })
    if (!planned.ok) {
      this.debugCraft('service.plan_rejected', {
        target: { name: resolved.name, quantity: parsed.quantity },
        reason: planned.reason || 'unknown',
        ...this.summarizeCraftPlanRejection(planned.plan)
      })
      this.msg(username, this.describeCraftRejection(planned, targetLabel))
      return
    }
    this.debugCraft('service.plan_ready', {
      target: planned.command.target,
      steps: planned.command.craftSteps.map((step, index) => ({
        index,
        result: `minecraft:${step.result.name}`,
        resultPerTrigger: step.result.count,
        triggers: step.times,
        requiresTable: step.requiresTable,
        inputs: step.inputs.map(input => ({ itemId: `minecraft:${input.names[0]}`, amountPerTrigger: input.count }))
      }))
    })
    // Capture request intent and explicit owner. The selected worker replans and
    // reserves current stock under the warehouse lock when execution begins.
    const request = {
      player: username, owner: { ...owner }, target: { name: resolved.name, quantity: parsed.quantity },
      craftDebugEnabled: () => this.craftDebugEnabled,
      notify: message => this.msg(username, message)
    }
    const group = require('./craft/groups').createGroup(this, request, planned)
    if (group) {
      this.msg(username, '合成请求已提交：' + targetLabel + ' ×' + parsed.quantity + '，已拆为 ' + group.count + ' 个分单并预留原料，全部回仓后统一通知。')
      require('./craft/groups').dispatchGroups(this)
      return
    }
    this.msg(username, '合成请求已提交：' + targetLabel + ' ×' + parsed.quantity + '；开工时重新核对库存。')
    if (this.taskPool?.craftCapacity?.() === 0) this.msg(username, '合成正在排队，等待可用的合成机器人。')
    await this.enqueueTask(username, 'craft', worker => worker.runCraftCommand(request))
  }

  // Mirrors parseWithdraw's name/quantity grammar so !合成 accepts the same
  // forms as !取: bare alias ("!合成 木棍"), trailing count ("!合成 木棍 64"),
  // and glued count ("!合成 木棍64"). Missing quantity crafts one.
  parseCraftRequest (request) {
    const raw = String(request || '').trim()
    if (!raw) return { ok: false, error: '格式：!合成 物品名 [数量]，例如 !合成 木棍 64、!合成 木棍64、!合成 木棍' }
    let itemName = raw
    let quantity = 1
    const trailing = raw.match(/^(.*?)(?:\s+)(\d+)$/)
    if (trailing) {
      itemName = trailing[1].trim()
      quantity = Number(trailing[2])
    } else {
      const glued = raw.match(/^(.*?)(\d+)$/)
      if (glued && glued[1].trim()) {
        itemName = glued[1].trim()
        quantity = Number(glued[2])
      }
    }
    if (!itemName) return { ok: false, error: '缺少物品名，例如 !合成 木棍 64。' }
    if (!Number.isSafeInteger(quantity) || quantity <= 0 || quantity > 1000000) {
      return { ok: false, error: '数量必须是 1 到 1000000 之间的整数。' }
    }
    return { ok: true, itemName, quantity }
  }

  availableCraftStock (ownerUuid) {
    const available = {}
    for (const row of this.craftAvailableRows(ownerUuid)) {
      const baseName = row.itemId.replace(/^minecraft:/, '')
      available[baseName] = (available[baseName] || 0) + row.amount
    }
    return available
  }

  describeCraftRejection (planned, targetLabel) {
    const details = this.formatCraftPlanRejection(planned.plan)
    if (planned.reason === 'needs_collection') {
      return '仓库内原料不足，无法合成 ' + targetLabel + details + '（只使用已登记的散装库存和可定位潜影盒内容，不会自动采集）。'
    }
    if (planned.reason === 'already_in_warehouse') return '仓库里已有足够 ' + targetLabel + '，无需合成。'
    return '无法合成 ' + targetLabel + '：配方不可达、原料不足或合成配置无效' + details + '（只使用已登记的散装库存和可定位潜影盒内容，不会自动采集）。'
  }

  summarizeCraftPlanRejection (plan) {
    const unreachable = Array.isArray(plan?.unreachable)
      ? plan.unreachable.slice(0, 20).map(row => ({
        name: row.name,
        quantity: Number(row.quantity) || 0,
        category: row.category || null,
        reason: row.reason || null
      }))
      : []
    const collectGaps = Array.isArray(plan?.collectGaps)
      ? plan.collectGaps.slice(0, 20).map(row => ({
        name: row.name,
        quantity: Number(row.qty) || 0,
        method: row.method || null
      }))
      : []
    return { unreachable, collectGaps }
  }

  formatCraftPlanRejection (plan) {
    const { unreachable, collectGaps } = this.summarizeCraftPlanRejection(plan)
    const parts = []
    if (unreachable.length) {
      parts.push('；云仓不可达材料：' + unreachable.map(row => formatPlanGap(this.catalog, row)).join('、'))
    }
    if (collectGaps.length) {
      parts.push('；云仓缺少：' + collectGaps.map(row => formatPlanGap(this.catalog, row)).join('、'))
    }
    return parts.join('')
  }

  async runCraftCommand (command) {
    const previousDebug = this.craftRequestDebugEnabled
    this.craftRequestDebugEnabled = command.craftDebugEnabled
    const notify = command.notify || (message => this.msg(command.player, message))
    this.debugCraft('service.command_start', {
      target: command.target,
      ownerScope: command.owner?.scope || null
    })
    // 开工前先清背包实物残留（复用每次存入前的同一套 flushResidual 归属回库）：
    // 机器人平时开着自动捡拾，玩家掉的零散物会进背包，实物残留会让合成独占
    // 背包的清洁检查直接失败（2026-11-05 22:38 矿车合成被"背包 潜影盒×1"打挂）。
    // 必须在控制器取仓库锁之前执行：flushResidual 的入库封装自己会拿同一把
    // 不可重入锁，锁内再调会死锁。窗口/光标/合成格异常不再拦截（所有者拍板）：
    // 背包之外的残留先收进背包（以服务器菜单为准），随本次清理一并回仓。
    try {
      const assertRunning = () => {
        if (this.isActiveCancelled?.()) throw new Error('合成任务已中断。')
      }
      assertRunning()
      const residue = this.bot.inventory.items()
      if (residue.length || this.hasResidueOutsideBackpack()) {
        this.debugCraft('service.residual_cleanup_start', { items: residue.map(item => {
          const normalized = this.catalog.fromPrismarineItem(item)
          return { itemId: normalized.itemId, amount: normalized.amount, fingerprint: shortKey(normalized.itemKey) }
        }), outside: this.hasResidueOutsideBackpack() })
        const controller = this.getCraftController()
        // 只有本地视图显示背包之外有残留时才清理；背包放不下的物品先留在原地，背包
        // 回存腾出空位后再收一次。任务取消后立即停止清理。
        const check = () => {
          assertRunning()
          this.warehouse.assertConnectionHealthy?.()
        }
        const collect = () => this.hasResidueOutsideBackpack()
          ? controller.collectNonBackpackResidue(check).then(result => result.blocked)
          : false
        let blocked = await collect()
        assertRunning()
        if (this.catalog.aggregatePrismarineItems(this.bot.inventory.items()).length) {
          notify('检测到机器人背包残留物品，正在按归属回仓清理，随后自动开工合成。')
        }

        const returnInventory = async () => {
          const beforeReturn = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
          if (!beforeReturn.length) return beforeReturn
          await this.warehouse.goHomeIfAway()
          assertRunning()
          await this.flushResidual()
          return beforeReturn
        }

        const beforeReturn = await returnInventory()
        assertRunning()
        if (blocked || this.hasResidueOutsideBackpack()) {
          blocked = await collect()
          assertRunning()
          await returnInventory()
          assertRunning()
        }
        this.debugCraft('service.residual_cleanup_complete', {
          beforeReturn: beforeReturn.map(item => ({ itemId: item.itemId, amount: item.amount, fingerprint: shortKey(item.itemKey) })),
          remaining: this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
            .map(item => ({ itemId: item.itemId, amount: item.amount, fingerprint: shortKey(item.itemKey) }))
        })
        assertRunning()
      }
      this.debugCraft('service.controller_start', { target: command.target })
      const controller = this.getCraftController()
      const result = await controller.run({
        actor: command.player, owner: command.owner, item: command.target.name, quantity: command.target.quantity,
        ...(command.part ? { part: command.part } : {})
      }, { settleOnInterruption: true })
      this.debugCraft('service.command_complete', {
        status: result.status,
        operationId: result.operationId || null,
        target: result.target || command.target
      })
      if (result.status === 'complete') notify('合成完成：' + itemLabel(this.catalog, command.target.name) + ' ×' + command.target.quantity + '，产物与余料已回云仓并记账。' + craftDeliveryNote(result))
      else if (result.status === 'already_sufficient') notify('仓库里已有足够目标物品，无需继续合成。')
      return result
    } catch (error) {
      this.debugCraft('service.command_failure', { message: error.message, target: command.target })
      // Success already uses the receiving bot's notifier. Failures must use
      // the same sender even when the pool selected a different worker.
      error.craftNotify = notify
      throw error
    } finally {
      this.craftRequestDebugEnabled = previousDebug
    }
  }

  async handleCraftRecovery (username) {
    if (!this.isAdmin(username)) throw new Error('合成恢复只允许系统管理员使用。')
    const botIds = [...new Set((this.db.pendingCraftBotIds?.() || []).filter(Boolean))]
    if (!botIds.length) {
      this.msg(username, '本机器人没有待恢复的合成任务。')
      return { status: 'empty' }
    }
    const outcomes = []
    for (const botId of botIds) {
      const owner = this.taskPool
        ? [...this.taskPool.workers].find(worker => worker.botId === botId)
        : (this.botId === botId ? this : null)
      if (!this.taskPool && !owner) {
        this.msg(username, `待恢复机器人 ${botId} 当前离线，等待原机器人重新上线后核对。`)
        outcomes.push({ status: 'waiting', botId })
        continue
      }
      const stickyWorker = owner || { botId }
      const canStart = !this.taskPool || Boolean(this.taskPool.eligibleWorkerForTask({ type: 'craft_recovery', stickyWorker }))
      const task = Promise.resolve(this.enqueueTask(username, 'craft_recovery', async worker => {
        const result = await worker.getCraftController().settleInterrupted()
        this.msg(username, `机器人 ${botId}：${craftSettlementNotice(result, this.catalog)}`)
        return result
      }, { stickyWorker }))
      if (canStart) outcomes.push(await task)
      else {
        this.msg(username, `已为 ${botId} 排队恢复，等待原机器人上线并结束旧操作；恢复完成前仍按原有规则保护库存。`)
        task.catch(error => this.handleCommandError(username, error))
        outcomes.push({ status: 'waiting', botId })
      }
    }
    return outcomes.length === 1 ? outcomes[0] : outcomes
  }

  // !合成清空：管理员强制终止卡住的合成记录。跟 !合成恢复 不同，不做
  // 窗口对账（那正是恢复反复失败的死锁点）：直接释放库存预留（余额原样
  // 退回仓库可用额度）并把记录标失败。之后机器人恢复接活；它身上的残留
  // 实物不再受保护，需要人工核对后 !清空背包。真在执行的合成不硬拆，
  // 先请求停止，等它落地后再清。
  async handleCraftAbort (username) {
    if (!this.isAdmin(username)) throw new Error('合成清空只允许系统管理员使用。')
    const pending = this.db.pendingCraftOperations?.() || []
    if (!pending.length) {
      this.msg(username, '没有待清空的合成记录。')
      return { status: 'empty' }
    }
    const ledger = this.getCraftController().ledger
    const stopped = []
    for (const operation of pending) {
      if (this.taskPool?.hasInFlightCraft?.(operation.botId)) {
        const worker = [...this.taskPool.workers].find(current => current.botId === operation.botId)
        worker?.getCraftController?.()?.cancel?.('管理员强制终止合成')
        this.msg(username, `${operation.botId} 的合成正在执行（${String(operation.id).slice(0, 13)}…），已请求停止；等它结束后再执行 !合成清空。`)
        continue
      }
      ledger.abortCraftOperation(operation.id, '管理员强制终止合成任务')
      stopped.push(operation)
    }
    if (stopped.length) {
      const names = stopped.map(operation => `${operation.botId} ${String(operation.id).slice(0, 13)}…`).join('；')
      this.msg(username, `已强制终止 ${stopped.length} 条合成记录（${names}）：材料余额已退回仓库可用额度；机器人身上的残留实物不再受保护，请核对后执行 !清空背包。`)
    }
    return { status: stopped.length ? 'aborted' : 'stopping', stopped: stopped.length }
  }

  // Settle outstanding journals and dispatch persisted group parts once the bot is ready.
  scheduleCraftAutoRecovery (delayMs = 5000) {
    if (this.connectionInvalidated || this.config?.craft?.enabled === false || !this.bot._craftingExecutor) return
    if (this.craftAutoRecoveryRunning) return
    const dueAt = Date.now() + delayMs
    if (this.craftAutoRecoveryTimer && this.craftAutoRecoveryDueAt <= dueAt) return
    clearTimeout(this.craftAutoRecoveryTimer)
    this.craftAutoRecoveryDueAt = dueAt
    this.craftAutoRecoveryTimer = setTimeout(() => {
      this.craftAutoRecoveryTimer = null
      return this.runCraftAutoRecovery()
    }, delayMs)
    this.craftAutoRecoveryTimer.unref?.()
  }

  async runCraftAutoRecovery () {
    if (this.craftAutoRecoveryRunning || this.connectionInvalidated) return
    this.craftAutoRecoveryRunning = true
    let retry = false
    let recipient = ''
    let admin = ''
    try {
      if (this.config?.craft?.enabled === false || !this.bot._craftingExecutor) return
      require('./craft/groups').dispatchGroups(this)
      if (!this.db.hasPendingCraft?.(this.botId)) {
        this.craftAutoRecoveryAttempts = 0
        this.craftAutoRecoveryLastError = ''
        return
      }
      retry = true
      // Old network promises and lifecycle cleanup must drain before opening
      // the same bot's inventory. A later tick retries without holding a lease.
      if (!this.ready || this.active || this.recoveringFromDeath || this.taskPool?.fused || this.bot._craftingExecutor.isBusy?.() ||
        this.taskPool?.hasInFlightCraft?.(this.botId) || this.getCraftController().isBusy?.() ||
        this.taskPool?.queue?.some(task => task.stickyWorker?.botId === this.botId && task.type === 'craft_recovery')) return
      const controller = this.getCraftController()
      const opActor = op => String(op?.actor || op?.actorUsername || op?.owner?.username || '').trim()
      const pendingOp = controller.ledger?.pending?.(this.botId)?.[0] ||
        (this.db.pendingCraftOperations?.() || []).find(row => row.botId === this.botId)
      admin = this.db.listAdmins().find(row => row.username)?.username || ''
      recipient = opActor(pendingOp)
      const taskUsername = recipient || admin
      const result = await this.enqueueTask(taskUsername, 'craft_recovery', worker => worker.getCraftController().settleInterrupted(),
        { stickyWorker: this, silent: true, rejectOnError: true })
      retry = Boolean(this.db.hasPendingCraft?.(this.botId))
      if (!retry) {
        this.craftAutoRecoveryAttempts = 0
        this.craftAutoRecoveryLastError = ''
        this.taskPool?.dispatch()
        const target = recipient || admin
        if (result && result.status !== 'empty' && target && !pendingOp?.data?.groupPart) {
          this.msg(target, `机器人 ${this.bot.username}：${craftSettlementNotice(result, this.catalog)}`)
        }
      }
      return result
    } catch (error) {
      retry = true
      const message = String(error?.message || error)
      console.error(`[craft:auto-recover] ${this.bot.username} will retry:`, message)
      const target = recipient || admin
      if (!error?.silent && target && this.craftAutoRecoveryLastError !== message && !this.getCraftController().ledger?.pending?.(this.botId)?.[0]?.data?.groupPart) {
        this.craftAutoRecoveryLastError = message
        this.msg(target, `机器人 ${this.bot.username} 自动合成恢复暂未完成，将退避重试：${localizeCraftMessage(this.catalog, message)}`)
      }
      return { status: 'retrying' }
    } finally {
      this.craftAutoRecoveryRunning = false
      const attempts = retry ? (this.craftAutoRecoveryAttempts || 0) + 1 : 0
      this.craftAutoRecoveryAttempts = attempts
      const delayMs = retry ? Math.min(60000, 5000 * 2 ** Math.min(attempts - 1, 4)) : 30000
      this.scheduleCraftAutoRecovery(delayMs)
    }
  }

  async handleCreateCustomWarehouse (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '只有云仓库系统管理员可以创建组织仓库。')
      return
    }
    const player = this.getPlayer(username)
    const parts = text.split(/\s+/).filter(Boolean)
    if (parts.length !== 2) {
      this.msg(username, '格式：!创建仓库 仓库名')
      return
    }

    const name = parts[1]
    const error = this.validateCustomWarehouseName(name)
    if (error) {
      this.msg(username, error)
      return
    }

    if (this.db.getCustomWarehouse(name)) {
      this.msg(username, `仓库名 ${name} 已存在，请换一个名字。`)
      return
    }

    const limit = this.config.storage?.maxCustomWarehousesPerPlayer || 3
    const current = this.db.countWarehousesCreatedBy(player.uuid)
    if (current >= limit) {
      this.msg(username, `游戏内管理创建上限为每人 ${limit} 个自定义仓库。`)
      return
    }

    this.db.createCustomWarehouse(name, player.uuid, username)
    this.msg(username, `已创建自定义仓库：${name}。你是这个仓库的管理员。`)
  }

  async handleMyCustomWarehouses (username) {
    const player = this.getPlayer(username)
    const rows = this.db.listCustomWarehousesForPlayer(player.uuid)
    if (!rows.length) {
      this.msg(username, '你还没有关联任何自定义仓库。')
      return
    }
    const text = rows.map(row => `${row.name}${row.role === 'admin' ? '(管理员)' : '(成员)'}`).join('，')
    this.msg(username, `你的仓库：${text}`)
  }

  async handleDefaultWarehouse (username, text) {
    const player = this.getPlayer(username)
    if (text === '!默认仓库') {
      const owner = this.defaultStorageOwnerForPlayer(player)
      this.msg(username, `当前默认仓库：${this.defaultOwnerLabel(owner)}。`)
      return
    }

    const match = text.match(/^!设置默认仓库(?:\s+(.+))?$/)
    const targetText = String(match?.[1] || '').trim()
    if (!targetText || /\s/.test(targetText)) {
      this.msg(username, '格式：设置默认仓库 个人 或 设置默认仓库 仓库名')
      return
    }

    const owner = this.resolveStorageOwnerByKeyword(username, targetText)
    this.db.setPlayerDefaultOwnerUuid(player.uuid, owner.uuid)
    this.msg(username, `已设置默认仓库：${this.defaultOwnerLabel(owner)}。以后直接“存/取/查”会使用这个仓库。`)
  }

  parsePersonalWarehouseCommand (text) {
    const match = text.match(/^!个人\s+(查|存|取)(?:\s+(.+))?$/)
    if (!match) return null
    return { action: match[1], rest: String(match[2] || '').trim() }
  }

  async handlePersonalWarehouseCommand (username, command, taskOptions = {}) {
    const player = this.getPlayer(username)
    if (!this.db.hasPersonalWarehouse(player.uuid) && command.action === '存' && this.subscriptions) {
      this.subscriptions.maybeAutoRegister(player, 'deposit')
    }
    if (!this.db.hasPersonalWarehouse(player.uuid)) {
      this.msg(username, '你没有个人仓库。请联系云仓库管理员创建，或使用你已加入的组织仓库。')
      return
    }
    const owner = { ...player, scope: 'personal', strictPersonal: true }

    if (command.action === '查') {
      if (!command.rest) {
        this.msg(username, '查询只支持单一物品，格式：个人 查 石头')
        return
      }
      await this.handleQuery(username, `!查 ${command.rest}`, owner)
      return
    }

    if (command.action === '存') {
      if (command.rest) {
        this.msg(username, '格式：个人 存')
        return
      }
      await this.enqueueTask(username, 'deposit', worker => worker.handleDeposit(username, owner), taskOptions)
      return
    }

    if (command.action === '取') {
      if (!command.rest) {
        this.msg(username, '格式：个人 取 石头64')
        return
      }
      await this.enqueueTask(username, 'withdraw', worker => worker.handleWithdraw(username, `!个人 取 ${command.rest}`, owner), taskOptions)
    }
  }

  parseCustomWarehouseCommand (text) {
    const match = text.match(/^!(\S{1,15})\s+(添加成员|加成员|删除成员|删成员|添加管理|添加管理员|加管理|加管理员|删除管理|删除管理员|删管理|删管理员|查|存|取|仓库成员|成员|查看成员|成员列表)(?:\s+(.+))?$/)
    if (!match) return null
    const [, warehouseName, action, rest = ''] = match
    return { warehouseName, action, rest: rest.trim() }
  }

  isCustomAction (action, type) {
    const aliases = {
      addMember: ['添加成员', '加成员'],
      removeMember: ['删除成员', '删成员'],
      addAdmin: ['添加管理', '添加管理员', '加管理', '加管理员'],
      removeAdmin: ['删除管理', '删除管理员', '删管理', '删管理员'],
      listMembers: ['仓库成员', '成员', '查看成员', '成员列表']
    }
    return aliases[type]?.includes(action) || false
  }

  async handleCustomWarehouseCommand (username, command, taskOptions = {}) {
    const actor = this.getPlayer(username)
    const warehouse = this.db.getCustomWarehouse(command.warehouseName)
    if (!warehouse) {
      this.msg(username, `找不到自定义仓库：${command.warehouseName}`)
      return
    }

    const owner = this.resolveCustomWarehouseOwner(warehouse)
    const isMember = this.db.isCustomWarehouseMember(warehouse.name, actor.uuid)
    const isAdmin = this.db.isCustomWarehouseAdmin(warehouse.name, actor.uuid)

    if (this.isCustomAction(command.action, 'addMember')) {
      if (!isAdmin) {
        this.msg(username, '只有仓库管理员可以添加成员。')
        return
      }
      const target = this.resolveMemberArgument(command.rest)
      this.db.addCustomWarehouseMember(warehouse.name, target.uuid, target.username)
      this.msg(username, `已把 ${target.username} 添加到仓库 ${warehouse.name}。`)
      return
    }

    if (this.isCustomAction(command.action, 'removeMember')) {
      if (!isAdmin) {
        this.msg(username, '只有仓库管理员可以删除成员。')
        return
      }
      const target = this.resolveMemberArgument(command.rest)
      if (target.uuid === warehouse.creatorUuid) {
        this.msg(username, '不能删除仓库创建者。')
        return
      }
      const removed = this.db.removeCustomWarehouseMember(warehouse.name, target.uuid)
      this.msg(username, removed ? `已从仓库 ${warehouse.name} 删除成员 ${target.username}。` : `${target.username} 不是仓库 ${warehouse.name} 的成员。`)
      return
    }

    if (this.isCustomAction(command.action, 'addAdmin')) {
      if (!isAdmin) {
        this.msg(username, '只有仓库管理员可以添加仓库管理员。')
        return
      }
      const target = this.resolveMemberArgument(command.rest)
      this.db.setCustomWarehouseMemberRole(warehouse.name, target.uuid, target.username, 'admin')
      this.msg(username, `已把 ${target.username} 设为仓库 ${warehouse.name} 的管理员。`)
      return
    }

    if (this.isCustomAction(command.action, 'removeAdmin')) {
      if (!isAdmin) {
        this.msg(username, '只有仓库管理员可以删除仓库管理员。')
        return
      }
      const target = this.resolveMemberArgument(command.rest)
      if (target.uuid === warehouse.creatorUuid) {
        this.msg(username, '不能取消仓库创建者的管理员权限。')
        return
      }
      const changed = this.db.setCustomWarehouseMemberRoleIfExists(warehouse.name, target.uuid, 'member')
      this.msg(username, changed ? `已取消 ${target.username} 在仓库 ${warehouse.name} 的管理员权限。` : `${target.username} 不是仓库 ${warehouse.name} 的成员。`)
      return
    }

    if (!isMember) {
      this.msg(username, `你不是仓库 ${warehouse.name} 的成员。`)
      return
    }

    if (this.isCustomAction(command.action, 'listMembers')) {
      if (!isAdmin) {
        this.msg(username, '只有仓库管理员可以查看成员列表。')
        return
      }
      const members = this.db.listCustomWarehouseMembers(warehouse.name)
      const text = members.map(member => `${member.username}${member.role === 'admin' ? '(管理员)' : ''}`).join('，') || '无'
      this.msg(username, `${warehouse.name} 成员：${text}`)
      return
    }

    if (command.action === '查') {
      if (!command.rest) {
        this.msg(username, `查询只支持单一物品，格式：!${warehouse.name} 查 石头`)
        return
      }
      const items = this.resolveStoredItemsForOwnerQuery(owner.uuid, command.rest, actor.uuid)
      const shulkers = this.resolveShulkerContentsForOwnerQuery(owner.uuid, command.rest, actor.uuid)
      if (!items.length && !shulkers.length) {
        this.msg(username, `${warehouse.name} 当前没有匹配当前库存的物品：${command.rest}`)
        return
      }
      this.sendQueryResult(username, `${warehouse.name} 当前`, items, shulkers)
      return
    }

    if (command.action === '存') {
      if (command.rest) {
        this.msg(username, `格式：!${warehouse.name} 存`)
        return
      }
      await this.enqueueTask(username, 'deposit', worker => worker.handleDeposit(username, owner), taskOptions)
      return
    }

    if (command.action === '取') {
      if (!command.rest) {
        this.msg(username, `格式：!${warehouse.name} 取 石头64`)
        return
      }
      await this.enqueueTask(username, 'withdraw', worker => worker.handleWithdraw(username, `!${warehouse.name} 取 ${command.rest}`, owner), taskOptions)
    }
  }

  resolveMemberArgument (text) {
    const username = String(text || '').trim()
    if (!username || /\s/.test(username)) {
      throw new Error('成员参数必须是单个玩家ID。')
    }
    return this.resolvePlayer(username)
  }

  async handleQuota (username, text) {
    const parts = text.split(/\s+/).filter(Boolean)
    let target = null

    if (parts.length === 2) {
      target = this.resolveQuotaOwnerArgument(parts[1])
      if (target.scope === 'custom') {
        const actor = this.getPlayer(username)
        const isMember = this.db.isCustomWarehouseMember(target.vaultName, actor.uuid)
        if (!isMember && !this.isAdmin(username)) {
          this.msg(username, `你不是仓库 ${target.vaultName} 的成员。`)
          return
        }
      } else if (!this.isAdmin(username)) {
        this.msg(username, '你没有权限查询其他玩家额度。')
        return
      }
    } else if (parts.length > 2) {
      this.msg(username, '格式：!额度、!额度 玩家ID 或 !额度 仓库:仓库名')
      return
    }
    if (!target) target = this.defaultStorageOwnerForPlayer(this.getPlayer(username))

    const quota = this.getStorageQuota(target.uuid, target.scope)
    const percent = quota.quotaSlots > 0 ? Math.floor((quota.usedSlots / quota.quotaSlots) * 100) : 0
    const prefix = target.scope === 'custom'
      ? `仓库 ${target.vaultName} 当前`
      : (target.username === username ? '你当前' : `${target.username} 当前`)
    this.msg(username, `${prefix}已使用 ${quota.usedSlots}/${quota.quotaSlots} 格，约 ${quota.usedItems} 个物品，${percent}%。`)
  }

  async handleAddAdmin (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限添加管理员。')
      return
    }

    const parts = text.split(/\s+/).filter(Boolean)
    if (parts.length !== 2) {
      this.msg(username, '格式：!加管理员 玩家ID')
      return
    }

    const target = this.resolvePlayer(parts[1])
    this.db.addAdmin(target.username, target.uuid.startsWith('name:') ? null : target.uuid)
    this.msg(username, `已添加管理员：${target.username}`)
  }

  isBotGameCommand (text) {
    return /^!(指令|切换)(?:\s|$)/.test(String(text || ''))
  }

  async handleBotGameCommand (username, text, context = {}) {
    if (/^!切换(?:\s|$)/.test(String(text || ''))) {
      await this.handleSwitchHotbarCommand(username, text, context)
      return
    }
    const command = String(text || '').replace(/^!指令(?:\s+)?/, '').trim()
    const privateSource = this.isPrivateSource(context.source)
    if (!this.isAdmin(username)) {
      if (privateSource) this.msg(username, '你没有权限让机器人发送游戏内指令。')
      return
    }
    if (!command) {
      if (privateSource) this.msg(username, '格式：!指令 要让机器人发送的内容')
      return
    }
    if (this.active?.type?.startsWith('craft') || this.db?.hasPendingCraft?.(this.botId)) {
      if (privateSource) this.msg(username, '机器人正在合成或等待恢复，暂时不允许改变位置或快捷栏。')
      return
    }
    if (this.active?.type === 'deposit' || this.active?.type === 'withdraw') {
      this.msg(username, `机器人正在为 ${this.active.username} 执行${this.active.type === 'deposit' ? '存货' : '取货'}任务，暂时不允许使用 !指令，以免打断返回 /home。`)
      return
    }
    if (this.config.debugChat) console.log(`[bot-command:${this.bot.username}] ${username} -> ${this.redactSensitiveText(command)}`)
    this.bot.chat(command)
    if (privateSource) this.msg(username, `已执行：${command}`)
  }

  // 手动把主手切到快捷栏第 n 格：排查手持物品干扰开箱（右键触发了物品效果而非开箱）等问题用。
  async handleSwitchHotbarCommand (username, text, context = {}) {
    const privateSource = this.isPrivateSource(context.source)
    if (!this.isAdmin(username)) {
      if (privateSource) this.msg(username, '你没有权限切换机器人快捷栏。')
      return
    }
    const slot = Number(String(text || '').replace(/^!切换(?:\s+)?/, '').trim())
    if (!Number.isInteger(slot) || slot < 1 || slot > 9) {
      if (privateSource) this.msg(username, '格式：切换 1～9，把机器人主手切到快捷栏第 n 格。')
      return
    }
    if (this.active?.type?.startsWith('craft') || this.db?.hasPendingCraft?.(this.botId)) {
      if (privateSource) this.msg(username, '机器人正在合成或等待恢复，暂时不允许改变位置或快捷栏。')
      return
    }
    if (this.active?.type === 'deposit' || this.active?.type === 'withdraw') {
      if (privateSource) this.msg(username, `机器人正在为 ${this.active.username} 执行${this.active.type === 'deposit' ? '存货' : '取货'}任务，暂时不允许切换快捷栏。`)
      return
    }
    const before = this.describeHeldItemForSwitch()
    this.bot.setQuickBarSlot(slot - 1)
    if (privateSource) this.msg(username, `已切换到快捷栏第 ${slot} 格：${before} -> ${this.describeHeldItemForSwitch()}。`)
  }

  describeHeldItemForSwitch () {
    const held = this.bot.heldItem
    if (!held) return '空手'
    const display = this.catalog?.getDisplayName?.(held.name) || held.name
    return `${display} x${held.count}`
  }

  // ---------- 每日任务 / 停止开始 / 基础动作（平台 smart-runtime 同源移植） ----------

  isInstantBotCommand (text) {
    return DAILY_TASK_COMMAND.test(text) || DAILY_QUEST_COMMAND.test(text) || STOP_COMMAND.test(text) || START_COMMAND.test(text) || this.isBotActionCommand(text)
  }

  // 基础动作命令解析：!上车 / !拿出 石头 / !挖掘 准星 / !kiss 玩家名 等，
  // 返回 null 或 { command, args }。与平台侧同名命令的参数格式保持一致，
  // 私聊可以省略 ! 前缀（handleIncoming 的 normalize 已统一补 !）。
  parseBotActionCommand (text) {
    const normalized = String(text || '').replace(/^!/, '')
    if (!normalized) return null
    const parts = normalized.split(/\s+/).filter(part => part.length > 0)
    if (!parts.length) return null
    const command = parts[0].toLowerCase() === 'kiss' ? 'kiss' : parts[0]
    if (!BOT_ACTION_COMMANDS.has(command)) return null
    return { command, args: parts.slice(1) }
  }

  isBotActionCommand (text) {
    return this.parseBotActionCommand(text) !== null
  }

  // 串行队列：玩家连发多条动作命令时按顺序执行（平台 runBotAction 同款）。
  runBotAction (task) {
    const running = this.botActionTail.catch(() => {}).then(task)
    this.botActionTail = running
    return running
  }

  // bot 是否正忙：有任务在身（存/取/合成/修装备）、死亡恢复或有恢复记录
  // 时不接基础动作——动作会动 bot 的背包/位置，跟任务流程互相打架。
  botBusyForAction (username) {
    if (this.active) return `机器人正在执行${this.active.type === 'deposit' ? '存货' : this.active.type === 'withdraw' ? '取货' : this.active.type.startsWith('craft') ? '合成' : ''}任务`
    if (this.db?.hasPendingCraft?.(this.botId)) return '机器人有未完成的合成恢复记录'
    if (this.db?.hasPendingPacking?.(this.botId)) return '机器人有未完成的装盒记录'
    if (this.db?.getRecoveryTask?.(this.botId)) return '机器人有未完成的任务恢复记录'
    return null
  }

  async handleBotActionCommand (username, text, context = {}) {
    const parsed = this.parseBotActionCommand(text)
    if (!parsed) return
    const privateSource = this.isPrivateSource(context.source)
    if (!this.isAdmin(username)) {
      if (privateSource) this.msg(username, '你没有权限使用基础动作命令。')
      return
    }
    const { command, args } = parsed
    const busy = this.botBusyForAction(username)
    if (busy) {
      this.msg(username, `${busy}，请稍后再试${command === 'kiss' ? ' kiss' : ` ${command}`}。`)
      return
    }
    try {
      botActions.validateActionArgs(command, args)
    } catch (error) {
      this.msg(username, error.message)
      return
    }
    const bot = this.bot
    const name = this.bot.username || this.botId
    if (this.config.debugChat) console.log(`[bot-action:${name}] ${username} -> ${command} ${args.join(' ')}`)
    try {
      if (command === '上车') {
        const result = await this.runBotAction(() => botActions.mountNearestMinecart(bot))
        if (result.status === 'missing') this.msg(username, '附近 6 格内没有可乘坐的矿车。')
        else if (result.status === 'failed') this.msg(username, '上车失败，请确认矿车可乘坐且距离足够近。')
        else this.msg(username, '机器人已上车。')
      } else if (command === '下车') {
        const result = await this.runBotAction(() => botActions.dismountVehicle(bot))
        if (result.status === 'missing') this.msg(username, '机器人当前没有乘坐矿车。')
        else if (result.status === 'failed') this.msg(username, '下车失败，请稍后重试。')
        else this.msg(username, '机器人已下车。')
      } else if (command === '拿出') {
        try {
          const result = await this.runBotAction(() => botActions.collectItemToHand(bot, args[0]))
          const item = this.catalog?.getDisplayName?.(result.item) || botActions.displayItemId(result.item)
          this.msg(username, `已将 ${item} 拿到主手。`)
        } catch {
          const item = this.catalog?.getDisplayName?.(args[0]) || botActions.displayItemId(args[0])
          this.msg(username, `背包中没有 ${item}。`)
        }
      } else if (command === '副手') {
        try {
          const result = await this.runBotAction(() => botActions.moveHeldItemToOffhand(bot))
          const item = this.catalog?.getDisplayName?.(result.item) || botActions.displayItemId(result.item)
          this.msg(username, result.destination === 'hand'
            ? `已将副手的 ${item} 放到主手。`
            : `已将主手的 ${item} 放到副手。`)
        } catch (error) {
          if (error?.code === 'HAND_EMPTY') this.msg(username, '主手和副手都没有物品。')
          else this.msg(username, '切换主手和副手失败，请稍后重试。')
        }
      } else if (command === '丢弃') {
        const item = this.catalog?.getDisplayName?.(args[0]) || botActions.displayItemId(args[0])
        try {
          const result = await this.runBotAction(() => botActions.discardInventoryItems(bot, args[0]))
          this.msg(username, `已丢弃背包中的全部 ${result.item}，共 ${result.stacks} 组、${result.items} 个。`)
        } catch (error) {
          if (error?.code === 'ITEM_MISSING') this.msg(username, `背包中没有 ${item}。`)
          else this.msg(username, `丢弃 ${item} 中断，已丢出 ${Number(error?.droppedItems || 0)} 个。原因: ${error?.message || '未知错误'}`)
        }
      } else if (command === '攻击') {
        try {
          const result = await this.runBotAction(() => botActions.attackAtCursor(bot))
          this.msg(username, result.status === 'attacked' ? '已攻击准星指向的目标。' : '准星方向没有可攻击目标，已挥动主手。')
        } catch {
          this.msg(username, '攻击失败，请确认机器人已进入服务器。')
        }
      } else if (command === '挖掘') {
        try {
          await this.runBotAction(() => botActions.digBlockTarget(bot, args))
          this.msg(username, '挖掘成功。')
        } catch (error) {
          this.msg(username, `挖掘失败：${error?.message || error}`)
        }
      } else if (command === '右键') {
        try {
          await this.runBotAction(() => botActions.rightClickTarget(bot, args))
          this.msg(username, '右键交互成功。')
        } catch {
          this.msg(username, '右键交互失败，请确认目标存在且在交互距离内。')
        }
      } else if (command === '放置') {
        try {
          await this.runBotAction(() => botActions.placeAtCursor(bot))
          this.msg(username, '放置成功。')
        } catch (error) {
          this.msg(username, `放置失败：${error?.message || error}`)
        }
      } else if (command === '移动') {
        const plan = botActions.resolveMovePlan(bot, args)
        if (!plan) {
          this.msg(username, '正确格式: 移动 x y z [停止距离]，或 移动 玩家名 [停止距离]，或 移动 东|西|南|北 格数 [停止距离]')
          return
        }
        try {
          await this.runBotAction(() => botActions.moveTowardsTarget(bot, plan))
          this.msg(username, '已移动到目标附近。')
        } catch {
          this.msg(username, '移动失败，请确认目标可达。')
        }
      } else if (command === '注视') {
        try {
          await this.runBotAction(() => botActions.lookAtPlayer(bot, args[0]))
          this.msg(username, '已调整视角。')
        } catch {
          this.msg(username, '注视失败，请确认目标存在。')
        }
      } else if (command === 'kiss') {
        try {
          const player = await this.runBotAction(() => botActions.kissPlayer(bot, args[0]))
          this.msg(username, `已对 ${player} 潜行右键一次。`)
        } catch {
          this.msg(username, 'kiss 失败，请确认目标玩家在 5 格内且机器人可以交互。')
        }
      }
    } catch (error) {
      console.error(`[bot-action:${this.botId}] failed:`, error)
      this.msg(username, `操作失败：${error?.message || error}`)
    }
  }

  // 每日任务：bot 用 /daily 打开自己的每日任务菜单，读 12/13/14 槽位
  // lore 报进度，明确出现「左键领取奖励」的槽位替玩家点一次再复读确认
  // （平台 queryDailyTasks 同源；菜单互斥、错误菜单不点、伪造不点）。
  // context.dailyTaskOptions 供测试注入节奏参数（menuTimeoutMs 等）。
  async handleDailyTasksCommand (username, context = {}) {
    const privateSource = this.isPrivateSource(context.source)
    if (!this.isAdmin(username)) {
      if (privateSource) this.msg(username, '你没有权限查询每日任务。')
      return
    }
    const name = this.bot.username || this.botId
    const busy = this.botBusyForAction(username)
    if (busy) {
      this.msg(username, `${busy}，请稍后再试每日任务。`)
      return
    }
    if (this.config.debugChat) console.log(`[daily-tasks:${name}] ${username} -> 查询并领取`)
    try {
      const tasks = await this.runBotAction(() => queryDailyTasks(this.bot, {
        ...context.dailyTaskOptions,
        log: message => console.log(`[daily-tasks:${name}] ${message}`)
      }))
      whisperDailyTasks(this.bot, username, tasks.map(formatDailyTask))
    } catch (error) {
      whisperDailyTasks(this.bot, username, [`查询失败：${error?.message || error}`])
    }
  }

  // ---------- 「做任务」（平台 smart-runtime/dailyQuest 同源移植） ----------

  // 步骤配方：config/daily-quest-recipes.json，每次执行时重读——
  // 编辑这一个 JSON 文件即生效，不用热重载/重启。形状与平台网页
  // 「每日任务步骤」配置一致：{ "all": [步骤…], "任务名": [步骤…] }，
  // 步骤 {type:'command',command,args} 或 {type:'wait',ticks}。
  // context.dailyQuestRecipes 供测试注入；dailyQuestRecipesFile 同。
  loadDailyQuestRecipes (context = {}) {
    if (context.dailyQuestRecipes !== undefined) return context.dailyQuestRecipes
    try {
      const fs = require('node:fs')
      const file = context.dailyQuestRecipesFile || DAILY_QUEST_RECIPES_FILE
      if (!fs.existsSync(file)) return {}
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch (error) {
      console.warn(`[daily-quest:${this.botId}] 步骤配置读取失败（当作未配置）：${error?.message || error}`)
      return {}
    }
  }

  // 配方里的物品名 → minecraft id：优先 catalog 中文别名（zh_cn 语言文件），
  // 「金萝卜/金胡萝卜」能解析成 minecraft:golden_carrot；catalog 不认识时
  // 回落 botActions.normalizeItemId（命名空间补全，英文名/id 直通用）。
  // botActions 自身不带别名表（见其头部注释）——中文步骤必须在这里过桥。
  // 常用别名内置（zh_cn 正名之外的口语/简称）：金萝卜=金胡萝卜（golden_carrot）。
  resolveQuestItemId (itemId) {
    const raw = String(itemId || '').trim()
    if (!raw) return ''
    const builtin = { 金萝卜: 'minecraft:golden_carrot' }
    if (builtin[raw]) return builtin[raw]
    if (this.catalog?.aliases instanceof Map) {
      try {
        const resolved = this.catalog.aliases.get(raw) || this.catalog.aliases.get(raw.toLowerCase())
        if (resolved) return resolved
      } catch {}
    }
    return botActions.normalizeItemId(raw)
  }

  // 步骤执行器：把配方步骤逐条映射到 botActions（与基础动作命令同一套
  // 实现——同一套准星几何/背包操作/窗口守卫）。失败不抛出，压进 failures
  // 由 dailyQuest 汇总成一条（平台 #70 防刷屏口径）。
  async executeDailyQuestSteps (bot, task) {
    const failures = []
    for (let index = 0; index < (task.steps || []).length; index++) {
      const step = task.steps[index]
      try {
        if (step?.type === 'wait') {
          await sleep(Math.max(0, Number(step.ticks) || 0) * 50)
        } else if (step?.type === 'command') {
          const args = Array.isArray(step.args) ? step.args : []
          switch (step.command) {
            case '指令': {
              const text = String(args.join(' ')).trim()
              if (!text) throw new Error('指令为空')
              await bot.chat(text)
              break
            }
            // 物品步骤统一过 resolveQuestItemId（中文别名→id，与预检同一套）：
            // 「金萝卜/金胡萝卜」在 botActions 裸查会 minecraft:金萝卜 对不上。
            case '拿出': await botActions.collectItemToHand(bot, this.resolveQuestItemId(args[0])); break
            case '使用': await botActions.useItemOnce(bot, this.resolveQuestItemId(args[0])); break
            case '副手': await botActions.moveHeldItemToOffhand(bot); break
            case '丢弃': await botActions.discardInventoryItems(bot, this.resolveQuestItemId(args[0])); break
            case '切换': bot.setQuickBarSlot?.(Number(args[0]) - 1); break
            case '攻击': await botActions.attackAtCursor(bot); break
            case '挖掘': await botActions.digBlockTarget(bot, args); break
            case '右键': {
              const before = bot.currentWindow
              await botActions.rightClickTarget(bot, args)
              // 任务里的右键同样收尾：打开的容器操作完自动关闭。
              if (bot.currentWindow && bot.currentWindow !== before) {
                await botActions.closeBlockingWindow(bot)
              }
              break
            }
            case '放置': {
              // 准星=对着准星放；三坐标=placeAtCoordinates（找邻面参考放）。
              // 放置偶发 blockUpdate 超时（服务端已放下但事件没回来）：
              // 复核已放下（blockPlacedActually）当成功，再重试一次；
              // 仍失败静默进 failures（平台 #70 口径）。
              const placeOnce = async () => {
                if (args.length === 1 && args[0] === '准星') await botActions.placeAtCursor(bot)
                else await botActions.placeAtCoordinates(bot, args[0], args[1], args[2])
              }
              try {
                await placeOnce()
              } catch {
                if (botActions.blockPlacedActually(bot, args)) { /* 已放下：当成功 */ }
                else {
                  await botActions.closeBlockingWindow(bot)
                  try { await placeOnce() } catch (secondError) {
                    failures.push({ commandIndex: index, command: step.command, message: String(secondError?.message || secondError) })
                  }
                }
              }
              break
            }
            case '移动': {
              const plan = botActions.resolveMovePlan(bot, args)
              if (!plan) throw new Error('移动命令参数无效。')
              await botActions.moveTowardsTarget(bot, plan)
              break
            }
            case '注视': await botActions.lookAtPlayer(bot, args[0]); break
            default: throw new Error(`未知步骤命令：${step.command}`)
          }
        } else {
          throw new Error(`未知步骤类型：${step?.type}`)
        }
      } catch (error) {
        failures.push({ commandIndex: index, command: step?.type === 'wait' ? '等待' : step?.command, message: String(error?.message || error) })
      }
    }
    return { failures }
  }

  // 「!做任务」：读今天实际任务→跳过正常游玩→按 recipes 执行步骤→
  // 重读菜单确认并领奖（平台 executeDailyQuests 同源）。权限与每日任务
  // 同口径（云仓库只有管理员档）；忙时回「忙」与每日任务一致。
  async handleDailyQuestCommand (username, context = {}) {
    const privateSource = this.isPrivateSource(context.source)
    if (!this.isAdmin(username)) {
      if (privateSource) this.msg(username, '你没有权限使用做任务命令。')
      return
    }
    const name = this.bot.username || this.botId
    const busy = this.botBusyForAction(username)
    if (busy) {
      this.msg(username, `${busy}，请稍后再试做任务。`)
      return
    }
    if (this.config.debugChat) console.log(`[daily-quest:${name}] ${username} -> 做任务`)
    try {
      const options = {
        ...context.dailyTaskOptions,
        dailyTaskRecipes: this.loadDailyQuestRecipes(context),
        // 物品判定与执行器同一套解析（2026-12-12 实锤「给了金萝卜还报缺」）：
        // botActions.normalizeItemId 只做命名空间补全、不认中文——「金胡萝卜」
        // 会补成 minecraft:金胡萝卜 对不上背包的 golden_carrot。统一走
        // this.resolveQuestItemId：优先 catalog 中文别名（zh_cn 语言文件，
        // 金萝卜/金胡萝卜→golden_carrot），查不到回落 botActions 补全。
        hasItem: (bot, itemId) => Boolean(botActions.findInventoryItem(bot, this.resolveQuestItemId(itemId))),
        executeSteps: (bot, task) => this.executeDailyQuestSteps(bot, task),
        log: message => console.log(`[daily-quest:${name}] ${message}`)
      }
      const result = await this.runBotAction(() => dailyQuest.executeDailyQuests(this.bot, options))
      whisperDailyTasks(this.bot, username, result.lines?.length ? result.lines : result.notice ? [result.notice] : ['今日没有需要做的任务。'])
    } catch (error) {
      whisperDailyTasks(this.bot, username, [`做任务失败：${error?.message || error}`])
    }
  }

  // 停止：本 bot 不再领取新任务（合成、存取货、修装备），正在执行的照常
  // 完成。管理员带 bot 出去做每日任务/活动时用，做完「开始」恢复接单。
  handleStopTasksCommand (username) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限使用停止命令。')
      return
    }
    this.paused = true
    this.taskPool?.dispatch?.()
    const name = this.bot.username || this.botId
    this.msg(username, `${name} 已停止领取任务，正在执行的会做完。带它出完任务后私聊「开始」恢复。`)
    console.log(`[pause:${this.botId}] ${username} 停止领任务`)
  }

  handleStartTasksCommand (username) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限使用开始命令。')
      return
    }
    const wasPaused = this.paused
    this.paused = false
    this.taskPool?.dispatch?.()
    const name = this.bot.username || this.botId
    this.msg(username, wasPaused ? `${name} 已恢复领取任务。` : `${name} 本来就在领取任务。`)
    console.log(`[pause:${this.botId}] ${username} 恢复领任务`)
  }

  isWebLoginTokenCommand (text) {
    return /^!设置(?:密钥|密码)(?:\s+.*)?$/.test(text)
  }

  isWebLoginCodeCommand (text) {
    return /^!登录(?:\s+\d{6})?$/.test(text)
  }

  async handleWebLoginCode (username, text, context = {}) {
    if (!this.isPrivateSource(context.source)) {
      this.msg(username, '为了避免验证码泄露，请私聊我发送：登录 验证码。')
      return
    }
    const code = String(text || '').match(/^!登录\s+(\d{6})$/)?.[1] || ''
    if (!code) {
      this.msg(username, '格式：登录 网页上显示的6位验证码。')
      return
    }
    if (!this.webAuth?.approveLoginChallenge) {
      this.msg(username, '网页登录服务暂不可用，请稍后再试。')
      return
    }
    const result = this.webAuth.approveLoginChallenge(username, code)
    if (result.ok) {
      this.msg(username, '网页登录成功，请回到网页继续使用。')
    } else if (result.reason === 'unknown_player') {
      this.msg(username, '登录失败：没有获取到你的正版 UUID，请重新进服后再试。')
    } else {
      this.msg(username, '验证码无效或已过期，请回到网页重新获取。')
    }
  }

  async handleWebLoginToken (username, text, context = {}) {
    if (!this.isPrivateSource(context.source)) {
      this.msg(username, '为了避免泄露，请私聊我发送：设置密码 你自己的密码。')
      return
    }

    const player = this.getPlayer(username)
    const { customToken } = this.parseWebLoginTokenCommand(text)
    if (!customToken) {
      this.msg(username, '格式：设置密码 你自己的密码。每次设置都会覆盖旧密码。')
      return
    }
    const result = this.db.setWebLoginToken(player.uuid, player.username, customToken)
    const dashboardUrl = this.webAuth?.publicUrl?.() || this.config.web?.dashboardUrl || this.config.dashboardUrl || ''
    const loginHint = dashboardUrl
      ? `网页登录地址：${dashboardUrl}  已设置密码：${result.token}`
      : `已设置密码：${result.token}`
    this.msg(username, `${loginHint}。每次设置都会覆盖旧密码。注意：密码不检查复杂度，太简单可能被别人猜到；被破解造成库存信息泄露，后果自负。`)
  }

  parseWebLoginTokenCommand (text) {
    const match = String(text || '').match(/^!设置(?:密钥|密码)(?:\s+([\s\S]+))?$/)
    return { customToken: String(match?.[1] || '').trim() }
  }

  async handleSetQuota (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限设置额度。')
      return
    }

    const parts = text.split(/\s+/).filter(Boolean)
    if (parts.length !== 3) {
      this.msg(username, '格式：!设置额度 玩家ID 格数 或 !设置额度 仓库:仓库名 格数')
      return
    }

    const target = this.resolveQuotaOwnerArgument(parts[1])
    const slots = Number.parseInt(parts[2], 10)
    if (!Number.isFinite(slots) || slots < 0) {
      this.msg(username, '额度必须是大于等于 0 的整数格数。')
      return
    }

    this.db.setQuotaSlots(target.uuid, slots)
    const quota = this.getStorageQuota(target.uuid, target.scope)
    const label = target.scope === 'custom' ? `仓库 ${target.vaultName}` : target.username
    this.msg(username, `已设置 ${label} 的额度为 ${slots} 格；当前已用 ${quota.usedSlots}/${quota.quotaSlots} 格。`)
  }

  async handleAdjustBalance (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限修改玩家库存。')
      return
    }

    const match = text.match(/^!(增加|减少)\s+(\S+)\s+(.+?)\s+(\d+)$/)
    if (!match) {
      this.msg(username, '格式：!增加 玩家ID 物品名 数量 或 !减少 玩家ID 物品名 数量')
      return
    }

    const [, action, targetName, itemName, amountText] = match
    const amount = Number.parseInt(amountText, 10)
    if (!Number.isFinite(amount) || amount <= 0) {
      this.msg(username, '数量必须是大于 0 的整数。')
      return
    }

    const target = this.resolvePlayer(targetName)
    const resolved = this.catalog.resolveName(itemName)
    const item = this.catalog.fromItemIdAmount(resolved.itemId, amount)

    if (action === '增加') {
      this.db.addBalanceItems(target.uuid, [item])
      this.db.addTransaction('admin_adjust_add', 'ok', target.uuid, target.username, [item], `admin=${username}`)
      const total = this.db.getOwnerTotalByItemId(target.uuid, item.itemId)
      this.msg(username, `已给 ${target.username} 增加 ${this.catalog.getDisplayName(item.itemId)} x${amount}，当前共 x${total}。`)
      return
    }

    const current = this.db.getOwnerTotalByItemId(target.uuid, item.itemId)
    const removeAmount = Math.min(amount, current)
    if (removeAmount <= 0) {
      this.msg(username, `${target.username} 当前没有 ${this.catalog.getDisplayName(item.itemId)}。`)
      return
    }

    let total = current
    let removed = 0
    this.db.transaction(() => {
      const removals = this.buildAdminRemovalItems(target.uuid, item.itemId, removeAmount)
      const before = new Map(removals.map(row => [row.itemKey, this.db.getBalance(target.uuid, row.itemKey)]))
      this.db.removeBalanceItems(target.uuid, removals)
      const changed = removals.map(row => ({ ...row, amount: before.get(row.itemKey) - this.db.getBalance(target.uuid, row.itemKey) })).filter(row => row.amount > 0)
      removed = this.totalAmount(changed)
      if (removed) this.db.addTransaction('admin_adjust_remove', 'ok', target.uuid, target.username, changed, `admin=${username}, requested=${amount}, actual=${removed}`)
      total = this.db.getOwnerTotalByItemId(target.uuid, item.itemId)
    })
    this.msg(username, `已从 ${target.username} 减少 ${this.catalog.getDisplayName(item.itemId)} x${removed}，当前剩余 x${total}。`)
  }

  buildAdminRemovalItems (ownerUuid, itemId, amount) {
    const rows = this.db.getOwnerItemsByItemId(ownerUuid, itemId)
    const removals = []
    let remaining = amount

    for (const row of rows) {
      if (remaining <= 0) break
      const removeAmount = Math.min(row.amount, remaining)
      removals.push({
        itemKey: row.itemKey,
        itemId: row.itemId,
        displayName: row.displayName,
        nbtJson: row.nbtJson || '',
        metaJson: row.metaJson || '',
        amount: removeAmount
      })
      remaining -= removeAmount
    }

    return removals
  }

  // ── 多 bot 并行全仓同步 ──────────────────────────────────────────────
  // 硬约束：对账（applyWarehouseScan）必须一次性拿到全仓快照，否则会出现
  // "账 > 实物"的假缺口。因此并行只发生在扫描阶段：各 bot 分区扫完后，
  // 由协调 bot 持仓库锁统一重读变更桶、换记录、对账。

  // 按既有扫描顺序切空间连续条带（findContainerBlocks 按距离排序，连续段
  // = 同心环带），减少并行 bot 互相穿越挡路；并集=全集、互不重叠。
  splitBlocksForParallelSync (workerCount, blocks) {
    const strips = Array.from({ length: workerCount }, () => [])
    blocks.forEach((block, index) => {
      strips[Math.min(workerCount - 1, Math.floor((index * workerCount) / blocks.length))].push(block)
    })
    return strips
  }

  // 收集并行参与者：协调 bot + 其他空闲健康 bot（跳过正在跑任务、
  // 死亡恢复中、紧急救援中的），maxParallelSyncBots 可限制并行上限。
  collectSyncParticipants (coordinator) {
    if (!this.taskPool) return [coordinator]
    const cap = Number(this.config.warehouse.maxParallelSyncBots || 0)
    const idle = [...this.taskPool.workers].filter(candidate =>
      candidate !== coordinator &&
      candidate.ready && !candidate.active && !candidate.deathContext && !candidate.recoveringFromDeath &&
      !candidate.emergencyRescueActive && !this.taskPool.isWorkerDraining?.(candidate))
    const picked = cap > 0 ? idle.slice(0, cap - 1) : idle
    return [coordinator, ...picked]
  }

  // 管理员同步入口的前置流程：先强停全池的存取/合成/打包业务任务并等它们退出
  // （格子占用由任务自身 finally 解除）。等待超时保留原任务的占用。必须在管理员校验通过之后调用；notify=false 供 Web 路径静默执行。
  async forceStopWarehouseTasksBeforeSync (username, label, { notify = true } = {}) {
    const drain = await this.taskPool?.cancelAndDrainWarehouseTasks('admin sync')
    if (drain?.drained === false) {
      throw new Error(`${label}暂缓，机器人仍在收尾（${drain.pendingBots?.join('、') || '未知机器人'}），请稍后重试。`)
    }
    const stopped = (drain?.cancelledQueued || 0) + (drain?.stopRequested || 0)
    if (notify && stopped > 0) {
      this.msg(username, `已停止 ${stopped} 个进行中的存取/合成任务（${label}），已退出，准备同步。`)
    }
  }

  async syncWarehouseWithTeam (coordinator, radius, trace, options = {}) {
    const blocks = await coordinator.warehouse.prepareSyncBlocks(radius, options)
    // Servux 隔空模式只派一只 bot：扫描不跑路不开箱，借别的 bot 并行没有意义，
    // 反而让它们各自回 home 空跑一趟。!同步-n（servuxDisabled）走老路，允许并行。
    const servuxOnly = options.servuxDisabled !== true &&
      coordinator.config.timing?.servux?.enabled !== false &&
      coordinator.db.listChests().length > 0
    const participants = servuxOnly ? [coordinator] : this.collectSyncParticipants(coordinator)
    // 桶数不足就不分区（<=1 个桶并行没有意义）。
    const workerCount = blocks.length > 1 ? Math.min(participants.length, blocks.length) : 1
    const team = participants.slice(0, workerCount)

    if (workerCount === 1) {
      const scan = await coordinator.warehouse.scanBarrelBlocks(blocks, radius, options)
      const result = await coordinator.warehouse.withWarehouseLock(() => coordinator.warehouse.applyWarehouseScan(scan, radius, options))
      return { ...result, botCount: 1, servuxRead: scan.servuxRead || 0 }
    }

    const strips = this.splitBlocksForParallelSync(workerCount, blocks)
    traceEvent(trace, 'sync', 'sync_partition_plan', {
      botCount: workerCount,
      partitionSizes: strips.map(strip => strip.length),
      decision: `分区并行扫描：${team.map(service => service.botId).join(' + ')}`
    })

    // 借用的 bot 挂上任务标记：快照如实显示"同步中"，任务池派发双保险。
    const borrowed = team.slice(1)
    for (const service of borrowed) {
      service.active = { type: 'sync', name: 'sync', username: 'admin', exclusive: false, borrowedBySync: coordinator.botId }
    }

    try {
      // 等所有分区全部落地再合并：任一分区失败整体中止，旧记录原样保留。
      const settled = await Promise.allSettled(strips.map((strip, index) => team[index].warehouse.scanSyncPartition(radius, strip, options)))
      const failure = settled.find(outcome => outcome.status === 'rejected')
      if (failure) throw failure.reason
      const scans = settled.map(outcome => outcome.value)
      const merged = {
        radius,
        blocks,
        snapshots: scans.flatMap(scan => scan.snapshots),
        actualItems: scans.flatMap(scan => scan.actualItems)
      }
      const result = await coordinator.warehouse.withWarehouseLock(() => coordinator.warehouse.applyWarehouseScan(merged, radius, options))
      return { ...result, botCount: workerCount, servuxRead: scans.reduce((sum, scan) => sum + (scan.servuxRead || 0), 0) }
    } finally {
      for (const service of borrowed) {
        if (service.active?.borrowedBySync === coordinator.botId) service.active = null
      }
    }
  }

  // !servux探测-- x y z：管理员诊断用。按坐标对单个木桶做 Servux 隔空读取，
  // 服务器原始 NBT 条目 vs 解析结果逐条对照（解析含完整指纹输入 itemKey +
  // metaJson），与账本登记信息一并输出到终端实时日志（web 面板可见）。
  // 不需要 bot 走到该桶——Servux 查询直接按方块坐标发。支持负数坐标，
  // 如：!servux探测-- -12 65 127
  async handleServuxChestProbe (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限使用探测命令。')
      return
    }
    const parts = text.split(/\s+/).filter(Boolean)
    const nums = parts.slice(1).map(Number)
    if (nums.length !== 3 || !nums.every(Number.isInteger)) {
      this.msg(username, '用法：!servux探测-- x y z（支持负数，如 !servux探测-- -12 65 127）')
      return
    }
    const [x, y, z] = nums
    this.msg(username, `开始探测木桶 (${x}, ${y}, ${z})，结果输出到终端实时日志。`)
    const log = line => console.log(`[servux桶探测] ${line}`)
    try {
      const sample = await this.warehouse.debugServuxChestAt(x, y, z)
      if (sample.note) {
        log(`by=${username} 木桶 (${x}, ${y}, ${z})：${sample.note}`)
        this.msg(username, `探测结果已输出到终端实时日志。`)
        return
      }
      log(`by=${username} === 木桶 ${sample.chest} | db 登记：${sample.registered} ===`)
      log(`服务器条目总数=${sample.rawCount}`)
      for (const raw of sample.rawEntries) log(`  raw:    ${JSON.stringify(raw).slice(0, 1000)}`)
      for (const parsed of sample.parsed) {
        log(`  parsed: ${JSON.stringify({ itemId: parsed.itemId, displayName: parsed.displayName, amount: parsed.amount, slot: parsed.slot })}`)
        log(`          key=${parsed.itemKey}`)
        log(`          metaJson=${(parsed.metaJson && JSON.stringify(parsed.metaJson)).slice(0, 1000)}`)
      }
      log(`=== 探测结束（raw ${sample.rawCount} 条，解析 ${sample.parsed.length} 条）===`)
    } catch (error) {
      log(`探测异常：${error && error.message}`)
    }
    this.msg(username, '探测结果已输出到终端实时日志。')
  }

  // !servux探测：管理员诊断用。发 register + 握手，然后监听 6 秒内所有到达的
  // custom_payload，报告：服务器下发的通道注册表（minecraft:register 回执）、
  // servux:litematics 有无回包。用于劈开「包没到服务器」vs「回了没收着」。
  async handleServuxProbe (username) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限使用探测命令。')
      return
    }
    const client = this.bot._client
    const seen = new Map() // channel -> { count, bytes }
    const registers = [] // 服务器下发的 S2C register 通道列表
    const servuxPackets = []
    const onPayload = packet => {
      const channel = packet?.channel || '?'
      const size = Buffer.isBuffer(packet.data) ? packet.data.length : -1
      const entry = seen.get(channel) || { count: 0, bytes: 0 }
      entry.count++
      entry.bytes += Math.max(0, size)
      seen.set(channel, entry)
      if (channel === 'minecraft:register' && Buffer.isBuffer(packet.data)) {
        registers.push(packet.data.toString('utf8').split('\0').filter(Boolean))
      }
      if (channel === 'servux:litematics' && Buffer.isBuffer(packet.data)) {
        servuxPackets.push(packet.data.subarray(0, 16).toString('hex'))
      }
    }
    client.on('custom_payload', onPayload)
    this.msg(username, '探测开始：发 minecraft:register + servux 握手，监听 6 秒内所有插件通道包…')
    try {
      client.write('custom_payload', {
        channel: 'minecraft:register',
        data: Buffer.from('servux:litematics\0', 'utf8')
      })
      client.write('custom_payload', {
        channel: 'servux:litematics',
        data: buildRegisterPacket()
      })
    } catch (error) {
      this.msg(username, `发包失败：${error.message}`)
    }
    await sleep(6000)
    client.removeListener('custom_payload', onPayload)
    const lines = []
    lines.push(`6 秒内收到 ${[...seen.values()].reduce((sum, e) => sum + e.count, 0)} 个插件通道包，涉及 ${seen.size} 个通道：`)
    for (const [channel, entry] of [...seen.entries()].sort((a, b) => b[1].count - a[1].count).slice(0, 12)) {
      lines.push(`- ${channel}：${entry.count} 个 / ${entry.bytes} 字节`)
    }
    if (!seen.size) lines.push('（一个都没收到）')
    if (registers.length) {
      lines.push(`服务器注册表回执：${JSON.stringify([...new Set(registers.flat())])}`)
    } else {
      lines.push('没有收到服务器的 minecraft:register 回执。')
    }
    if (servuxPackets.length) {
      lines.push(`servux:litematics 回包 ${servuxPackets.length} 个，首个前 16 字节：${servuxPackets[0]}`)
    } else {
      lines.push('servux:litematics 没有任何回包。')
    }
    console.log(`[servux] probe by ${username}: channels=${JSON.stringify([...seen.entries()])} registers=${JSON.stringify(registers)}`)
    // 早期取证：从程序启动（configuration）至今收到的全部 custom_payload 摘要
    const early = getEarlyPayloadLog()
    const earlyLines = [`\n[早期取证] 自启动以来共录到 ${early.length} 个 custom_payload：`]
    const byState = new Map()
    for (const item of early) {
      const key = `${item.state}|${item.channel}`
      const entry = byState.get(key) || { count: 0, bytes: 0 }
      entry.count++
      entry.bytes += Math.max(0, item.bytes)
      byState.set(key, entry)
    }
    for (const [key, entry] of [...byState.entries()].slice(0, 15)) {
      earlyLines.push(`- [${key}] ${entry.count} 个 / ${entry.bytes} 字节`)
    }
    if (!byState.size) earlyLines.push('（一个都没录到——configuration 期服务器/Via 也没下发过任何通道包）')
    const earlyRegisters = early.filter(i => i.channel === 'minecraft:register' && i.state === 'configuration')
    if (earlyRegisters.length) {
      earlyLines.push(`configuration 期收到过服务器 register ${earlyRegisters.length} 次，首 24 字节：${earlyRegisters[0].head}`)
    } else {
      earlyLines.push('configuration 期没收到过服务器的 register——S2C 通道声明没被转回来。')
    }
    this.msg(username, lines.join('\n') + earlyLines.join('\n'))
  }

  // !物品诊断：临时诊断命令（2026-11 物品解析排查，排查完连同本方法一起移除）。
  // 结果只进终端实时日志（web 面板可见），不刷游戏聊天：
  //   1) 账本最近 25 条物品档案           —— 看“奇奇怪怪”条目的真实 item_id/指纹/入库时间
  //   2) 同一 item_id 的多个指纹          —— 组件解析漂移的直接证据（修复前后指纹不同）
  //   3) 木桶槽位聚合 top 20              —— 当前账本实物分布
  //   4) Servux 实读样本（前 2 个登记桶） —— 服务器原始 NBT 条目 vs 解析结果逐条对照
  async handleItemDiagnostics (username) {
    this.msg(username, '物品诊断开始，结果输出到终端实时日志。')
    const log = line => console.log(`[物品诊断] ${line}`)
    try {
      log(`bot=${this.botId} 版本=${this.bot?.registry?.version?.minecraftVersion ?? this.bot?.version ?? '未知'}`)
      log('=== 1) 账本最近 25 条物品档案 ===')
      for (const row of this.db.debugRecentItems(25)) {
        log(`${row.created_at} | ${row.item_id} | ${row.display_name} | key=${String(row.item_key).slice(0, 44)}`)
      }
      log('=== 2) 同一 item_id 出现多个指纹（组件解析漂移证据）===')
      const dups = this.db.debugDuplicateItemKeys()
      if (!dups.length) log('（无重复指纹）')
      for (const row of dups) {
        log(`${row.item_id} × ${row.keyCount} 个指纹：`)
        for (const v of row.variants) log(`    ${String(v.item_key).slice(0, 52)} | ${v.display_name} | ${v.created_at}`)
      }
      log('=== 3) 木桶槽位聚合 top 20（item_key 粒度）===')
      for (const row of this.db.debugChestSlotTotals(20)) {
        log(`${row.total} 个 | ${row.item_id} | ${row.display_name}`)
      }
      log('=== 4) Servux 实读样本（前 2 个登记桶：原始 NBT vs 解析结果）===')
      const sample = await this.warehouse.debugServuxBarrelSample(2)
      if (sample.note) log(`servux 样本不可用：${sample.note}`)
      for (const s of sample.samples) {
        if (s.note) { log(`--- 木桶 ${s.chest}：${s.note}`); continue }
        log(`--- 木桶 ${s.chest}（${s.blockName}）条目总数=${s.rawCount}`)
        for (const raw of s.rawEntries) log(`  raw:    ${JSON.stringify(raw).slice(0, 600)}`)
        for (const parsed of s.parsed) {
          // 潜影盒样本额外输出完整指纹输入（itemKey + metaJson），与账本里同一
          // AxShulkers-UUID 的旧 key 做 diff 即可定位两条读路径的分岔点
          const uuid = parsed.metaJson?.components?.find?.(c => c.type === 'custom_data')?.data?.['AxShulkers-UUID']
          log(`  parsed: ${JSON.stringify({ itemId: parsed.itemId, displayName: parsed.displayName, amount: parsed.amount })}`)
          log(`          key=${parsed.itemKey}`)
          log(`          metaJson=${(parsed.metaJson && JSON.stringify(parsed.metaJson)).slice(0, 800)}`)
          if (uuid) log(`          AxShulkers-UUID=${uuid}`)
        }
      }
      log('=== 物品诊断结束 ===')
    } catch (error) {
      log(`诊断失败：${error.message}`)
      console.error(error)
    }
  }

  // !servux测速 [数量]：管理员诊断用。对已登记木桶的坐标全速批量发 servux:litematics
  // 查询（解除生产限速：每刻4个/在途100），实测通道每秒最多能收多少个回包，
  // 顺带报往返延迟，方便对比生产配置（每刻 N 个 = N×20/秒）是否还有余量。
  async handleServuxBenchmark (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限使用测速命令。')
      return
    }
    if (this.servuxBenchmarkRunning) {
      this.msg(username, '测速还在跑，等这轮出结果再来喵。')
      return
    }
    const chests = this.db.listChests()
    if (!chests.length) {
      this.msg(username, '还没有已登记的木桶，先执行 !同步仓库 登记之后才能测速。')
      return
    }
    const parts = text.split(/\s+/).filter(Boolean)
    const samples = clampInt(Number(parts[1]), 200, 10, 2000)
    this.servuxBenchmarkRunning = true
    this.msg(username, `开始 servux 测速：一口气发 ${samples} 个查询包，全在途、不等回包…`)
    const client = new ServuxClient(this.bot._client, {
      perTick: samples,
      maxInFlight: samples,
      requestTimeoutMs: 5000,
      handshakeTimeoutMs: 5000
    })
    try {
      const usable = await client.handshake()
      if (!usable) {
        this.msg(username, '测速失败：服务器没有响应 servux:litematics 通道（未装 Servux 或未启用）。')
        return
      }
      const positions = []
      for (let index = 0; index < samples; index++) {
        const chest = chests[index % chests.length]
        positions.push({ x: chest.x, y: chest.y, z: chest.z })
      }
      const startAt = Date.now()
      const { list: outcomes } = await client.queryBlocks(positions)
      const elapsedMs = Math.max(1, Date.now() - startAt)
      let ok = 0
      let timeouts = 0
      let otherFails = 0
      let rttMin = Infinity
      let rttMax = 0
      let rttSum = 0
      let rttCount = 0
      for (const outcome of outcomes) {
        if (outcome?.ok) {
          ok++
          if (Number.isFinite(outcome.rttMs)) {
            rttMin = Math.min(rttMin, outcome.rttMs)
            rttMax = Math.max(rttMax, outcome.rttMs)
            rttSum += outcome.rttMs
            rttCount++
          }
        } else if (outcome?.reason === 'timeout') timeouts++
        else otherFails++
      }
      const throughput = Math.round(ok / (elapsedMs / 1000))
      const avgRtt = rttCount ? Math.round(rttSum / rttCount) : 0
      const perTick = Number(this.config.timing?.servux?.perTickPackets ?? 4)
      const configLimit = perTick * 20
      console.log(`[servux] benchmark by ${username}: ${ok}/${samples} ok in ${elapsedMs}ms, ~${throughput}/s, rtt ${rttCount ? `${rttMin}~${rttMax}ms avg ${avgRtt}ms` : 'n/a'}`)
      this.msg(username, [
        `测速完成：${ok}/${samples} 成功${timeouts ? `，超时 ${timeouts}` : ''}${otherFails ? `，其他失败 ${otherFails}` : ''}；`,
        `总耗时 ${(elapsedMs / 1000).toFixed(1)} 秒，最高吞吐约 ${throughput} 个/秒；`,
        `往返 ${rttCount ? `${rttMin}~${rttMax}ms（平均 ${avgRtt}ms）` : '无数据'}。`,
        `生产配置（每刻 ${perTick} 个）上限 ${configLimit} 个/秒：${throughput >= configLimit ? '通道余量充足，瓶颈在自身限速' : '通道更紧，别再调高每刻发包数'}。`
      ].join(''))
    } finally {
      client.destroy()
      this.servuxBenchmarkRunning = false
    }
  }

  async handleSync (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限同步仓库。')
      return
    }

    // 同步前置：强停在跑/排队的存取与合成任务并清任务占用，保证对账读到稳定状态。
    await this.forceStopWarehouseTasksBeforeSync(username, '全仓同步')
    await this.enqueueTask(username, 'sync', async worker => {
      const parts = text.split(/\s+/).filter(Boolean)
      // "强制" 用于确属拆除木桶后的缩量重扫，跳过缩量守卫（守卫默认开启，
      // 防止小半径同步误删半径外的桶记录并对账抽干 momo）。
      const force = parts.slice(1).some(part => part === '强制' || part.toLowerCase() === 'force')
      // "!同步-n" / "!同步仓库-n"：强制走非 Servux 老路（bot 跑路逐桶开箱），
      // 用于 Servux 通道异常时的人工兜底；枚举也回到 bot 球形搜索。
      const legacy = /^!同步(仓库)?-n\b/.test(parts[0] || '')
      const numericArg = parts.slice(1).find(part => /^-?\d+$/.test(part))
      const radius = clampInt(
        numericArg,
        this.config.warehouse.defaultSyncRadius,
        1,
        this.config.warehouse.maxSyncRadius
      )
      const trace = startTrace({ bot: this.botId, kind: 'sync', actor: username, radius })
      this.attachWarehouseTrace(trace)
      this.msg(username, `开始同步仓库，半径 ${radius}${force ? '（强制，跳过缩量守卫）' : ''}${legacy ? '（非Servux老路：跑路开箱）' : ''}。`)
      try {
        const result = await this.syncWarehouseWithTeam(worker, radius, trace, { allowShrink: force, servuxDisabled: legacy })
        // 格子账下每个桶的账本在刷新时已跟着实物走：同步收尾只剩「没实物支撑的无着账被消掉」（缺失）
        // 和「实物比账面多、有桶记录没刷新到」（多余）两类。
        const unrefreshedAmount = this.totalAmount(result.unrefreshed)
        const unresolvedAmount = this.totalAmount(result.unresolved)
        const deductedAmount = this.totalAmount(result.deductedUnlocated)
        const missingKinds = new Set([...(result.deductedUnlocated || []), ...(result.unresolved || [])].map(item => item.itemKey)).size
        const failureText = result.failures.length ? `，失败${result.failures.length}` : ''
        const parallelText = result.botCount > 1 ? `，${result.botCount}台并行` : ''
        const servuxText = result.servuxRead > 0
          ? `，Servux隔空读${result.servuxRead}个桶${result.servuxMissed > 0 ? `（漏读${result.servuxMissed}个已保留旧记录）` : ''}`
          : ''
        const packingText = result.deferredForPacking?.length ? `，${result.deferredForPacking.length}种物品待装盒恢复结算后再对账` : ''
        const craftText = result.deferredForCraft?.length ? `，${result.deferredForCraft.length}种物品待合成恢复结算后再对账` : ''
        const driftRepair = result.driftRepair
        const driftRepairText = driftRepair?.repaired
          ? `，兜底回填${driftRepair.movedAmount}/${driftRepair.repaired}种`
          : ''
        this.msg(username, `同步完成：木桶${result.chestCount}，打开${result.openedChestCount}，重读${result.rescanCount || 0}${failureText}${parallelText}${servuxText}，多余${unrefreshedAmount}/${this.itemTypeCount(result.unrefreshed)}种，缺失${deductedAmount + unresolvedAmount}/${missingKinds}种${driftRepairText}${packingText}${craftText}。详情见Web管理页。`)
        traceSummary(trace, {
          status: 'ok',
          chests: result.chestCount,
          opened: result.openedChestCount,
          rescan: result.rescanCount || 0,
          bots: result.botCount,
          addedTotal: unrefreshedAmount,
          unresolvedTotal: deductedAmount + unresolvedAmount
        })
        // 对账分歧明细（诊断）：把"账面≠实物"的 key 分类统计 + top 明细写进 trace 和控制台，
        // 用于定位"哪些 key 在漂移、是盒子还是散货、账面挂谁头上"。
        const diff = result.diffSummary
        if (diff && (diff.missingTop.length || diff.extraTop.length)) {
          traceEvent(trace, 'result', 'sync_diff_details', diff)
          console.warn(`[sync-diff] 盒子缺失 ${diff.missingBoxKinds} 种 / 散货缺失 ${diff.missingPlainKinds} 种；盒子多余 ${diff.extraBoxKinds} 种 / 散货多余 ${diff.extraPlainKinds} 种`)
          for (const [label, list] of [['缺失', diff.missingTop], ['多余', diff.extraTop]]) {
            for (const row of list) {
              console.warn(`[sync-diff] ${label} ${row.isBox ? '盒子' : '散货'} ${row.itemId} key=…${row.keyTail} 账面=${row.ledger} 实物=${row.actual} 持有者=${row.holders}`)
            }
          }
        }
      } catch (error) {
        traceEvent(trace, 'error', 'sync_error', { message: error?.message || String(error) })
        traceSummary(trace, { status: 'failed', message: error?.message || String(error) })
        throw error
      } finally {
        this.detachWarehouseTrace()
      }
    }, { exclusive: true })
  }

  // 调试命令 !同步木桶：只同步一个木桶并回报该桶的详细物品信息（含潜影盒内容展开），
  // 用于快速核对“账本 vs 实物”而不用跑一次耗时的全仓同步。
  parseBarrelCoords (text) {
    const match = String(text || '').match(/^!同步木桶\s+(.+)$/)
    if (!match) return null
    const parts = match[1].trim().split(/[\s,，]+/).filter(Boolean)
    if (parts.length !== 3) return null
    const coords = parts.map(part => Number(part))
    if (coords.some(value => !Number.isFinite(value))) return null
    const [x, y, z] = coords
    return { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
  }

  async handleSyncBarrel (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限同步木桶。')
      return
    }

    const coords = this.parseBarrelCoords(text)
    if (!coords) {
      this.msg(username, '格式：!同步木桶 x y z（也支持 x,y,z）。坐标可用 !查 或 Web 管理页里的木桶位置。')
      return
    }

    // 同步前置：同全仓同步，先强停业务任务并清任务占用再排 sync。
    await this.forceStopWarehouseTasksBeforeSync(username, '同步木桶')
    await this.enqueueTask(username, 'sync', async worker => {
      const chestLabel = `${coords.x},${coords.y},${coords.z}`
      const trace = startTrace({
        bot: this.botId,
        kind: 'barrel-debug',
        actor: username,
        chest: chestLabel,
        commandText: String(text || '')
      })
      this.attachWarehouseTrace(trace)
      this.msg(username, `开始同步木桶 ${chestLabel}……`)
      try {
        const detail = await worker.warehouse.syncSingleBarrel(coords)
        traceSummary(trace, {
          status: 'ok',
          chest: detail.chest?.describe || chestLabel,
          types: detail.types,
          total: detail.total
        })
        const lines = this.formatBarrelDetailLines(detail)
        for (const chunk of lines) this.msg(username, chunk)
      } catch (error) {
        traceEvent(trace, 'error', 'barrel_debug_error', { message: error?.message || String(error) })
        traceSummary(trace, { status: 'failed', message: error?.message || String(error) })
        throw error
      } finally {
        this.detachWarehouseTrace()
      }
    }, { exclusive: true })
  }

  // Web 管理页“木桶视图”的实时重读：与 !同步木桶 同一条链路（开桶 → 替换槽位记录），
  // 但不向游戏内发消息，结果直接回给面板。专用排他任务，避免与存取/全仓同步并发。
  resyncBarrelForAdmin (coords, admin) {
    const actor = String(admin?.username || 'web-admin')
    // 同步前置：强停业务任务并清任务占用；不发游戏内消息，结果走 Web 回传。
    return this.forceStopWarehouseTasksBeforeSync(actor, '网页单桶重读', { notify: false })
      .then(() => this.enqueueTask(actor, 'sync', async worker => {
      const chestLabel = `${coords.x},${coords.y},${coords.z}`
      const trace = startTrace({
        bot: this.botId,
        kind: 'barrel-debug',
        actor,
        source: 'web',
        chest: chestLabel
      })
      this.attachWarehouseTrace(trace)
      try {
        const detail = await worker.warehouse.syncSingleBarrel(coords)
        traceSummary(trace, { status: 'ok', source: 'web', chest: detail.chest?.describe || chestLabel, types: detail.types, total: detail.total })
        return detail
      } catch (error) {
        traceEvent(trace, 'error', 'barrel_debug_error', { source: 'web', message: error?.message || String(error) })
        traceSummary(trace, { status: 'failed', source: 'web', message: error?.message || String(error) })
        throw error
      } finally {
        this.detachWarehouseTrace()
      }
    }, { exclusive: true }))
  }

  formatBarrelDetailLines (detail) {
    const chestLabel = detail.chest?.describe || `${detail.chest?.x},${detail.chest?.y},${detail.chest?.z}`
    const lines = [`木桶 ${chestLabel} 同步完成：${detail.types} 种物品，共 ${detail.total} 个。`]
    if (!detail.items.length) {
      lines.push('（桶是空的）')
      return lines
    }
    for (const item of detail.items) {
      let line = `槽${item.slot}：${item.name} x${item.amount}（短码 ${item.keyTail}）`
      if (Array.isArray(item.shulkerContents) && item.shulkerContents.length) {
        const contents = item.shulkerContents
          .map(entry => `${entry.name}x${entry.n}`)
          .join('、')
        line += `，盒内：${contents}`
      } else if (Array.isArray(item.shulkerContents)) {
        line += '，盒内：空'
      }
      lines.push(line)
    }
    return lines
  }

  async handleClearInventory (username, text) {
    if (!this.isAdmin(username)) {
      this.msg(username, '你没有权限清空库存记录。')
      return
    }

    const poolState = this.taskPool?.snapshot()
    if (this.active || poolState?.active?.length || poolState?.queued?.length) {
      this.msg(username, '当前仍有存取或同步任务，不能清空库存记录。')
      return
    }

    const parts = text.split(/\s+/).filter(Boolean)
    if (parts[1] !== '确认') {
      this.msg(username, '此操作会清空库存、木桶位置、同步异常、存取记录和历史物品档案；保留管理员、组织仓库、成员、玩家、额度和配置别名。确认执行请输入：!清空库存 确认')
      return
    }

    const counts = this.db.clearInventoryData()
    this.msg(username, `已清空库存记录：库存${counts.balances}条，木桶${counts.chests}个，槽位${counts.chestSlots}条，潜影盒索引${counts.shulkerContents}条，异常${counts.inventoryMismatches || 0}条，记录${counts.transactions}条，物品档案${counts.items}条。`)
  }

  collectWithdrawSourceContext (player, storageOwner, requests, { snapshotOnly = false, approachOverrides = new Map() } = {}) {
    const cache = new Map()
    const read = (name, key, callback) => {
      const id = `${name}|${key}`
      if (!cache.has(id)) cache.set(id, callback())
      return cache.get(id)
    }
    const owners = this.withdrawSourceOwners(player, storageOwner)
    const jobs = []
    const actions = []
    const budgets = new Map()
    const physical = new Map()
    const chests = new Map()
    let legacyUnlocated = false
    const origin = this.bot?.entity?.position || this.warehouse.homePosition || null
    const approaches = new Map()
    const approachBudget = { remaining: 20000 }
    const passBudget = () => Math.min(200000, Math.max(20000, chests.size * 32))
    const geometryCache = this.warehouse.createContainerGeometryCache?.()
    const directedApproaches = new Map()
    const resolveApproach = (chest, { fromPosition } = {}) => {
      const key = `${chest.chestId}|${fromPosition?.x},${fromPosition?.y},${fromPosition?.z}`
      if (approachOverrides.has(key)) return approachOverrides.get(key)
      if (approachOverrides.has(chest.chestId)) return approachOverrides.get(chest.chestId)
      if (!directedApproaches.has(key)) directedApproaches.set(key,
        this.warehouse.resolveContainerApproach(chest, { fromPosition, budget: approachBudget, geometryCache, trace: false }))
      return directedApproaches.get(key)
    }
    const slotsFor = (ownerUuid, key) => read('slots', `${ownerUuid}|${key}`, () => {
      const rows = this.db.listSlotsForItemKey(key, ownerUuid)
      const unclaimed = this.warehouse.withdrawSourceReservations?.unclaimedRows(rows) || rows
      return unclaimed.filter(row => !this.warehouse.isSlotLeasedByOther?.(row.chestId, row.slot))
    })
    const add = (job, row, kind, key, capacity, perBox = 1) => {
      const resource = `${job.owner.uuid}\u0000${key}`
      budgets.set(resource, Math.max(budgets.get(resource) || 0, capacity))
      const rows = slotsFor(job.owner.uuid, key)
      if (snapshotOnly) return
      const groups = new Map()
      for (const slot of rows) {
        if (!Number.isInteger(slot.slot) || !(Number(slot.amount) > 0)) continue
        const slotId = `${slot.chestId}\u0000${slot.slot}`
        physical.set(slotId, Math.max(physical.get(slotId) || 0, Number(slot.amount)))
        const group = groups.get(slot.chestId) || { ...slot, slots: [], capacity: 0 }
        group.slots.push({ slot: slot.slot, count: Number(slot.amount), resource: slotId })
        group.capacity += Number(slot.amount)
        groups.set(slot.chestId, group)
      }
      for (const group of groups.values()) {
        const chest = { chestId: group.chestId, x: group.x, y: group.y, z: group.z, blockName: group.blockName }
        chests.set(chest.chestId, chest)
        const source = { ...chest, slots: group.slots.sort((a, b) => a.slot - b.slot), approach: null }
        const id = `${job.id}|${kind}|${key}|${row.containedItemKey || ''}|${chest.chestId}`
        actions.push({ id, jobId: job.id, job, kind, row, key, resource, perBox,
          demand: Number(job.request.amount || 0), capacity: Math.min(capacity, group.capacity), source })
      }
    }
    for (let ownerIndex = 0; ownerIndex < owners.length; ownerIndex++) {
      const owner = owners[ownerIndex]
      const ownerQuick = read('quick', owner.uuid, () => !this.db.isQuickShulkerExtractionEnabled || this.db.isQuickShulkerExtractionEnabled(owner.uuid))
      for (let requestIndex = 0; requestIndex < requests.length; requestIndex++) {
        const request = { ...requests[requestIndex], requestIndex: Number.isInteger(requests[requestIndex].requestIndex) ? requests[requestIndex].requestIndex : requestIndex }
        const looseOnly = read('looseOnly', `${owner.uuid}|${requestIndex}`, () => request.looseOnly === true)
        const quick = ownerQuick || looseOnly
        const selector = request.itemKey ? `key:${request.itemKey}` : `id:${request.itemId}`
        const rows = read('stock', `${owner.uuid}|${selector}`, () => request.itemKey
          ? this.db.getOwnerItemsByItemKey(owner.uuid, request.itemKey)
          : this.db.getOwnerItemsByItemId(owner.uuid, request.itemId))
        const boxes = read('boxes', `${owner.uuid}|${selector}`, () => this.resolveShulkerRowsForWithdraw(owner.uuid, request))
        const job = { id: `${ownerIndex}:${requestIndex}`, owner, ownerIndex, requestIndex, request, quick,
          displayName: request.displayName || this.catalog.getDisplayName(request.itemId) }
        jobs.push(job)
        for (const row of rows) {
          if (Number(row.amount) > 0) {
            if (typeof this.db.getUnlocatedAmount === 'function' && read('unlocated', `${owner.uuid}|${row.itemKey}`,
              () => this.db.getUnlocatedAmount(owner.uuid, row.itemKey)) > 0) legacyUnlocated = true
            add(job, row, 'loose', row.itemKey, Number(row.amount))
          }
        }
        for (const row of boxes) {
          const perBox = Number(row.containedAmount || 0)
          const capacity = Number(row.shulkerAmount || 0)
          if (!(perBox > 0 && capacity > 0) || (request.itemKey && row.containedItemKey !== request.itemKey)) continue
          if (!looseOnly && (!quick || (request.amount >= WHOLE_SHULKER_WITHDRAW_THRESHOLD && this.isFullSingleItemShulkerRow(row)))) {
            add(job, row, 'whole', row.shulkerItemKey, capacity, perBox)
          }
          if (quick) add(job, row, 'extract', row.shulkerItemKey, capacity, perBox)
        }
      }
    }
    // This lower bound only schedules expensive geometry queries; final
    // source selection always uses verified interaction feet, never centers.
    const lowerBound = chest => origin && [chest.x, chest.y, chest.z].every(Number.isFinite)
      ? Math.max(0, Math.hypot(chest.x - origin.x, chest.y - origin.y, chest.z - origin.z) - 7) : Infinity
    const resolveInitialApproaches = () => {
      if (snapshotOnly) return
      const ordered = [...chests.values()].sort((a, b) => lowerBound(a) - lowerBound(b) || a.chestId.localeCompare(b.chestId))
      for (const chest of ordered) {
        approaches.set(chest.chestId, approachBudget.remaining > 0
          ? resolveApproach(chest, { fromPosition: origin })
          : { status: 'unknown', reason: 'source_geometry_budget_exhausted' })
      }
      for (const action of actions) action.source.approach = approaches.get(action.source.chestId)
    }
    if (!snapshotOnly) {
      approachBudget.remaining = passBudget()
      resolveInitialApproaches()
    }
    // Includes every stock/contents/slot query, not just the eventual winners.
    const signature = JSON.stringify([...cache].map(([key, rows]) => [key, rows]))
    return { requests, owners, jobs, actions, budgets, physical, chests, origin, signature, resolveApproach, resolveInitialApproaches, legacyUnlocated,
      resetGeometryCache: () => {
        geometryCache?.blocks.clear()
        directedApproaches.clear()
        approaches.clear()
        approachBudget.remaining = passBudget()
      } }
  }

  selectWithdrawSourceActions (context, selected) {
    const budgets = new Map(context.budgets)
    const physical = new Map(context.physical)
    const remaining = context.requests.map(request => Number(request.amount || 0))
    const coverage = remaining.map(() => 0)
    const ownerCoverage = context.owners.map(() => 0)
    const allocations = []
    let wholeCoverage = 0
    const byJob = new Map()
    const resourceSelectors = new Map()
    const resourceJobs = new Map()
    const selectorKeyOf = job => `${job.ownerIndex}|${job.request.itemKey ? `key:${job.request.itemKey}` : `id:${job.request.itemId}`}`
    for (const action of selected) {
      const group = byJob.get(action.jobId) || []
      group.push(action)
      byJob.set(action.jobId, group)
      const selectors = resourceSelectors.get(action.resource) || new Set()
      selectors.add(selectorKeyOf(action.job))
      resourceSelectors.set(action.resource, selectors)
      const jobs = resourceJobs.get(action.resource) || new Set()
      jobs.add(action.job)
      resourceJobs.set(action.resource, jobs)
    }
    const isContestedByUnfilledOther = (resource, currentJob) => {
      const currentKey = selectorKeyOf(currentJob)
      const jobs = resourceJobs.get(resource)
      if (!jobs || jobs.size <= 1) return false
      for (const other of jobs) {
        if (selectorKeyOf(other) !== currentKey && remaining[other.requestIndex] > 0) return true
      }
      return false
    }
    const available = action => Math.min(budgets.get(action.resource) || 0,
      action.source.slots.reduce((sum, slot) => sum + Math.min(slot.count, physical.get(slot.resource) || 0), 0))
    const consume = (action, units, amount) => {
      const job = action.job
      let left = units
      const slots = []
      for (const slot of action.source.slots) {
        const count = Math.min(left, slot.count, physical.get(slot.resource) || 0)
        if (count > 0) {
          slots.push({ slot: slot.slot, count })
          physical.set(slot.resource, physical.get(slot.resource) - count)
          left -= count
        }
      }
      if (left > 0) throw new Error('联合取货规划的固定格子预算不足。')
      budgets.set(action.resource, budgets.get(action.resource) - units)
      remaining[job.requestIndex] -= amount
      coverage[job.requestIndex] += amount
      ownerCoverage[job.ownerIndex] += amount
      let allocation
      if (action.kind === 'extract') allocation = this.shulkerRowToExtractionAllocation(action.row, units, job.displayName, job.request, amount)
      else if (action.kind === 'whole') {
        allocation = this.shulkerRowToAllocation(action.row, units, job.displayName, job.request, amount)
        wholeCoverage += amount
      } else {
        allocation = { ...action.row, amount, requestIndex: job.request.requestIndex,
          requestItemKey: job.request.itemKey || '', requestItemId: job.request.itemId || '', requestDisplayName: job.displayName }
      }
      allocation.sourcePlanId = action.id
      allocation.sourcePlan = { sources: [{ ...action.source, slots,
        ...(action.kind === 'extract' ? { boxCount: units } : { amount: units }) }] }
      allocations.push(...this.withWithdrawOwner([allocation], job.owner))
    }
    // 按 (ownerIndex, selector) 分组，同物品保留原始 requestIndex 顺序；
    // 同仓内优先处理依赖跨物品共享盒且单盒补缺增益更高的稀缺物品，避免前序有替代源的物品抢走混装盒。
    const jobGroups = new Map()
    context.jobs.forEach((job, index) => {
      const pool = byJob.get(job.id) || []
      const uncontested = new Map()
      const contested = []
      for (const action of pool) {
        if ((resourceSelectors.get(action.resource)?.size || 0) <= 1) {
          const entry = uncontested.get(action.resource) || { units: 0, perBox: action.perBox }
          entry.units += action.source.slots.reduce((sum, slot) => sum + Math.min(slot.count, physical.get(slot.resource) || 0), 0)
          uncontested.set(action.resource, entry)
        } else {
          contested.push(action)
        }
      }
      const uncontestedCapacity = [...uncontested].reduce((sum, [resource, entry]) =>
        sum + Math.min(entry.units, budgets.get(resource) || 0) * entry.perBox, 0)
      const shortfall = Math.max(0, Number(job.request.amount || 0) - uncontestedCapacity)
      const contestedGain = shortfall > 0
        ? Math.max(0, ...contested.map(action => Math.min(shortfall, action.perBox)))
        : 0
      const key = selectorKeyOf(job)
      const group = jobGroups.get(key) || { ownerIndex: job.ownerIndex, maxGain: 0, firstIndex: index, jobs: [] }
      group.maxGain = Math.max(group.maxGain, contestedGain)
      group.jobs.push(job)
      jobGroups.set(key, group)
    })
    const orderedJobs = [...jobGroups.values()]
      .sort((a, b) => a.ownerIndex - b.ownerIndex || b.maxGain - a.maxGain || a.firstIndex - b.firstIndex)
      .flatMap(group => group.jobs)
    for (const job of orderedJobs) {
      const pool = byJob.get(job.id) || []
      const byDistance = (a, b) => Number(a.source.approach.distance || 0) - Number(b.source.approach.distance || 0) || a.id.localeCompare(b.id)
      const stages = job.request.looseOnly ? ['loose', 'extract'] : !job.quick || job.request.amount >= WHOLE_SHULKER_WITHDRAW_THRESHOLD
        ? ['preferred', 'loose', job.quick ? 'extract' : 'remainder']
        : ['loose', 'extract']
      for (const stage of stages) {
        const kind = stage === 'preferred' || stage === 'remainder' ? 'whole' : stage
        let looseAllowance = Infinity
        if (stage === 'loose' && job.quick) {
          const sameSelector = other => job.request.itemKey
            ? other.request.itemKey === job.request.itemKey
            : !other.request.itemKey && other.request.itemId === job.request.itemId
          const future = context.jobs.filter(other => other.ownerIndex === job.ownerIndex &&
            other.requestIndex > job.requestIndex && sameSelector(other))
            .reduce((sum, other) => sum + remaining[other.requestIndex], 0)
          if (future > 0) {
            const capacityByResource = kind => {
              const capacities = new Map()
              for (const action of pool.filter(action => action.kind === kind)) {
                const current = capacities.get(action.resource) || { units: 0, perBox: action.perBox }
                current.units += action.source.slots.reduce((sum, slot) => sum + Math.min(slot.count, physical.get(slot.resource) || 0), 0)
                capacities.set(action.resource, current)
              }
              return [...capacities].reduce((sum, [resource, entry]) => sum +
                Math.min(entry.units, budgets.get(resource) || 0) * entry.perBox, 0)
            }
            const loose = capacityByResource('loose')
            const inside = capacityByResource('extract')
            // Identical later requests still need independent boxes. Preserve
            // loose units that a box already needed by this request can cover,
            // instead of consuming all loose and stranding a later small job.
            const preserve = Math.min(future, Math.max(0, loose + inside - remaining[job.requestIndex]))
            looseAllowance = Math.max(0, loose - preserve)
          }
        }
        const candidates = pool.filter(action => action.kind === kind &&
          (stage !== 'preferred' || (job.quick ? this.isFullSingleItemShulkerRow(action.row) : this.isSingleItemShulkerRow(action.row))))
        candidates.sort((a, b) => {
          const contention = Number(isContestedByUnfilledOther(a.resource, job)) - Number(isContestedByUnfilledOther(b.resource, job))
          if (contention) return contention
          if (kind === 'whole') return byDistance(a, b)
          const wanted = remaining[job.requestIndex]
          const enoughA = available(a) * a.perBox >= wanted
          const enoughB = available(b) * b.perBox >= wanted
          return Number(enoughB) - Number(enoughA) || byDistance(a, b)
        })
        for (const action of candidates) {
          const wanted = remaining[job.requestIndex]
          if (!(wanted > 0)) break
          const stock = Math.min(available(action), kind === 'loose' ? looseAllowance : Infinity)
          const units = kind === 'loose' ? Math.min(wanted, stock)
            : Math.min(stock, stage === 'preferred' ? Math.floor(wanted / action.perBox) : Math.ceil(wanted / action.perBox))
          if (!(units > 0)) continue
          consume(action, units, Math.min(wanted, units * action.perBox))
          if (kind === 'loose') looseAllowance -= units
        }
      }
    }
    return { allocations, coverage, ownerCoverage, wholeCoverage }
  }

  buildWithdrawSourcePlan (context) {
    const result = planWithdrawSources({ actions: context.actions, fromPosition: context.origin,
      jobCount: context.jobs.length, resolveApproach: context.resolveApproach,
      select: selected => this.selectWithdrawSourceActions(context, selected) })
    const notices = []
    const supplementNames = [...new Set(result.allocations.filter(item => item.ownerScope === 'custom' && item.ownerUuid !== context.owners[0]?.uuid).map(item => item.ownerVaultName))]
    if (supplementNames.length) notices.push(`个人仓库库存不足，已自动从组织仓库 ${supplementNames.join('、')} 补取。`)
    for (let index = 0; index < context.requests.length; index++) {
      const request = context.requests[index]
      const amount = result.coverage[index] || 0
      if (amount < request.amount) {
        const name = request.displayName || this.catalog.getDisplayName(request.itemId)
        notices.push(`可定位库存只有 ${amount} 个${name}，${amount > 0 ? '将尽量取出' : `无法取出 ${request.amount} 个`}。`)
      }
    }
    return { notices, allocations: this.mergeAllocations(result.allocations), sourceSelection: { reason: result.reason, ...result.metrics } }
  }

  async refineWithdrawPlanForRequest (player, storageOwner, requests, trace = null) {
    if (typeof this.warehouse.resolveContainerApproach !== 'function' || typeof this.db.listSlotsForItemKey !== 'function') {
      return this.buildWithdrawPlanForRequest(player, storageOwner, requests)
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const overrides = new Map()
      const context = this.collectWithdrawSourceContext(player, storageOwner, requests, { approachOverrides: overrides })
      // Unlocated-owner claims from momo are deliberately left to the existing
      // claim-aware execution path; pins must not pretend these are own slots.
      if (context.legacyUnlocated) {
        const legacy = this.buildWithdrawPlanForRequest(player, storageOwner, requests)
        legacy.sourceSnapshot = context.signature
        legacy.sourceSelection = { reason: 'legacy_unlocated_owner_claim' }
        return legacy
      }
      let plan = this.buildWithdrawSourcePlan(context)
      let awaited = false
      let changed = false
      const prepared = new Set()
      // Only finalists with a real geometric target get path probes. Bound the
      // shortlist to two 40ms probes; unknown evidence never becomes noPath.
      if (typeof this.warehouse.prepareContainerApproach === 'function') {
        for (let probe = 0; probe < 2; probe++) {
          const route = [...new Map(plan.allocations.flatMap(item => item.sourcePlan.sources)
            .map(source => [source.chestId, source])).values()].sort((a, b) => a.routeIndex - b.routeIndex)
          const index = route.findIndex(source => !prepared.has(source.chestId))
          if (index < 0) break
          const source = route[index]
          const fromPosition = index ? route[index - 1].approach.position : context.origin
          prepared.add(source.chestId)
          const approach = await this.warehouse.prepareContainerApproach(source, { fromPosition, approach: source.approach })
          awaited = true
          if (this.isActiveCancelled()) return { notices: [], allocations: [] }
          const refreshed = this.collectWithdrawSourceContext(player, storageOwner, requests, { snapshotOnly: true })
          if (refreshed.signature !== context.signature) { changed = true; break }
          const key = `${source.chestId}|${fromPosition?.x},${fromPosition?.y},${fromPosition?.z}`
          if (approach?.status === 'ready') overrides.set(key, approach)
          // 仅把不可达结论作用域限定到当前起点 -> 目标分段；若按 chestId 全局拉黑，
          // 模拟后续分段失败会误伤原本可从当前站位或其它前驱直达的候选桶。
          else if (approach?.status === 'unreachable') overrides.set(key, approach)
          // Failed verification invalidates the previous route, not inventory.
          // Unknown keeps its explicit status; another finalist may still work.
          else overrides.set(key, approach || { status: 'unknown', reason: 'path_probe_incomplete' })
          // A path probe yielded to the event loop; don't reuse planning geometry afterward.
          context.resetGeometryCache?.()
          context.resolveInitialApproaches?.()
          const actions = typeof context.resolveInitialApproaches === 'function'
            ? context.actions
            : context.actions.map(action => ({ ...action, source: { ...action.source,
                approach: context.resolveApproach(action.source, { fromPosition: context.origin }) } }))
          plan = this.buildWithdrawSourcePlan({ ...context, actions })
        }
      }
      if (changed) {
        traceEvent(trace, 'plan', 'source_snapshot_changed', { attempt: attempt + 1, decision: '开桶落脚点探测期间库存变化，重新收集所有指纹再规划' })
        if (attempt === 1) {
          const error = new Error('货源规划期间库存持续变化，已停止，未取出任何物品。')
          error.code = 'WITHDRAW_SOURCE_CHANGED'
          throw error
        }
        continue
      }
      // Geometry failures are NOT stock shortages. Refuse before reservation
      // instead of reporting zero inventory or falling back to arbitrary keys.
      const stockTarget = this.buildWithdrawPlanForRequest(player, storageOwner, requests.map((request, index) => ({
        ...request, requestIndex: Number.isInteger(request.requestIndex) ? request.requestIndex : index
      })))
      const stockCoverage = this.sumWithdrawCoverageByKey(stockTarget.allocations)
      const plannedCoverage = this.sumWithdrawCoverageByKey(plan.allocations)
      const totalStock = [...stockCoverage.values()].reduce((sum, amount) => sum + amount, 0)
      const totalPlanned = [...plannedCoverage.values()].reduce((sum, amount) => sum + amount, 0)
      const gappedKeys = new Set([...stockCoverage].filter(([key, amount]) => amount > Number(plannedCoverage.get(key) || 0)).map(([key]) => key))
      if (gappedKeys.size > 0) {
        const gappedActions = context.actions.filter(action => gappedKeys.has(this.withdrawCoverageKey(action.job.request)))
        const gappedChestIds = new Set(gappedActions.map(action => action.source.chestId))
        const gappedOverrides = [...overrides.entries()]
          .filter(([key]) => gappedChestIds.has(key.split('|')[0]))
          .map(([, approach]) => approach)
        const hasUnknown = gappedActions.some(action => action.source.approach?.status === 'unknown') ||
          gappedOverrides.some(approach => approach?.status === 'unknown')
        const hasNonReady = hasUnknown ||
          gappedActions.some(action => action.source.approach?.status !== 'ready') ||
          gappedOverrides.some(approach => approach?.status !== 'ready')
        if (totalPlanned < totalStock || hasNonReady) {
          const reason = hasUnknown
            ? '开桶落脚点或路径尚未确认'
            : hasNonReady
              ? '没有可达的固定货源'
              : '混装潜影盒或固定货源规划冲突'
          throw new Error(`${reason}，已停止取货；账面库存未扣减，请稍后重试。`)
        }
      }
      plan.sourceSnapshot = context.signature
      return plan
    }
    throw new Error('无法确认取货货源，已停止，未取出任何物品。')
  }

  async planAndReserveWithdraw (player, storageOwner, requests, reservationId, trace) {
    const maxAttempts = Math.max(2, this.taskPool?.workers?.size || 4)
    for (let attempt = 1; ; attempt++) {
      let plan
      try {
        plan = await this.refineWithdrawPlanForRequest(player, storageOwner, requests, trace)
        if (this.isActiveCancelled()) return null
        if (!plan.allocations.length) return plan
        this.assertWithdrawSourceAvailability(plan, player, storageOwner, requests)
      } catch (error) {
        if (error.code !== 'WITHDRAW_SOURCE_CHANGED' || attempt >= maxAttempts) throw error
        continue
      }
      // Publish stock and slot claims in the same turn, before another order can plan.
      this.db.reserveInventory(reservationId, plan.allocations)
      if (this.active) this.active.reservationId = reservationId
      this.warehouse.withdrawSourceReservations?.reserve(this.warehouse.leaseOwner, plan.allocations)
      return plan
    }
  }

  assertWithdrawSourceAvailability (plan, player, storageOwner, requests) {
    if (!plan.sourceSnapshot) return
    // Called synchronously immediately before reserveInventory. The caller
    // must not insert an await between this check and the DB reservation.
    const current = this.collectWithdrawSourceContext(player, storageOwner, requests, { snapshotOnly: true })
    if (current.signature !== plan.sourceSnapshot) {
      const error = new Error('取货固定货源已变化，已停止，未取出任何物品。')
      error.code = 'WITHDRAW_SOURCE_CHANGED'
      throw error
    }
  }

  buildWithdrawPlan (ownerUuid, requests, ownerLabel = '你当前') {
    const notices = []
    const allocations = []
    const reservedLooseItems = new Map()
    const reservedShulkerBoxes = new Map()

    for (const request of requests) {
      const rows = request.itemKey
        ? this.db.getOwnerItemsByItemKey(ownerUuid, request.itemKey)
        : this.db.getOwnerItemsByItemId(ownerUuid, request.itemId)
      const availableRows = rows
        .map(row => ({
          ...row,
          // 同一指纹盒既是"货"（整盒交付）也是"拆盒容器"（盒装取货）：
          // 两本预留账必须合并扣减，否则同一实例会被各预定一次导致超卖
          //（2026-12-03 生产案例：9 个盒子被规划了 10 次使用）。
          availableAmount: Math.max(0, Number(row.amount || 0)
            - Number(reservedLooseItems.get(row.itemKey) || 0)
            - Number(reservedShulkerBoxes.get(row.itemKey) || 0))
        }))
        .filter(row => row.availableAmount > 0)
      const looseAvailable = availableRows.reduce((sum, row) => sum + row.availableAmount, 0)
      const displayName = request.displayName || this.catalog.getDisplayName(request.itemId)
      const shulkerRows = this.resolveShulkerRowsForWithdraw(ownerUuid, request)
      const shulkerAvailable = shulkerRows.reduce((sum, row) => {
        const reserved = Math.min(
          Number(reservedShulkerBoxes.get(row.shulkerItemKey) || 0)
            + Number(reservedLooseItems.get(row.shulkerItemKey) || 0),
          Number(row.shulkerAmount || 0)
        )
        const availableBoxes = Math.max(0, Number(row.shulkerAmount || 0) - reserved)
        return sum + availableBoxes * Number(row.containedAmount || 0)
      }, 0)
      const available = looseAvailable + shulkerAvailable

      if (available <= 0) {
        notices.push(`${ownerLabel}只有 0 个${displayName}，无法取出 ${request.amount} 个。`)
        continue
      }

      if (available < request.amount) {
        notices.push(`${ownerLabel}散装和潜影盒内合计只有 ${available} 个${displayName}，将尽量取出。`)
      }

      if (!request.looseOnly && this.db.isQuickShulkerExtractionEnabled && !this.db.isQuickShulkerExtractionEnabled(ownerUuid)) {
        this.planLegacyWholeShulkerWithdrawals({
          shulkerRows,
          availableRows,
          request,
          displayName,
          remainingRequest: Math.min(request.amount, available),
          reservedLooseItems,
          reservedShulkerBoxes,
          allocations
        })
        continue
      }

      let remainingRequest = Math.min(request.amount, available)
      const deliverWholeShulkers = !request.looseOnly && request.amount >= WHOLE_SHULKER_WITHDRAW_THRESHOLD

      for (const row of deliverWholeShulkers ? shulkerRows : []) {
        if (remainingRequest <= 0) break
        const perBox = Number(row.containedAmount || 0)
        const ownedBoxes = Number(row.shulkerAmount || 0)
        const reserved = (reservedShulkerBoxes.get(row.shulkerItemKey) || 0)
          + (reservedLooseItems.get(row.shulkerItemKey) || 0)
        const availableBoxes = Math.max(0, ownedBoxes - reserved)
        if (perBox <= 0 || availableBoxes <= 0 || !this.isFullSingleItemShulkerRow(row)) continue

        const boxes = Math.min(availableBoxes, Math.floor(remainingRequest / perBox))
        if (boxes <= 0) continue

        const coveredAmount = boxes * perBox
        const allocation = this.shulkerRowToAllocation(row, boxes, displayName, request, coveredAmount)
        allocations.push(allocation)
        reservedShulkerBoxes.set(row.shulkerItemKey, reserved + boxes)
        remainingRequest -= coveredAmount
      }

      const loosePlanned = Math.min(remainingRequest, looseAvailable)
      let remaining = loosePlanned
      for (const row of availableRows) {
        if (remaining <= 0) break
        const amount = Math.min(row.availableAmount, remaining)
        const { availableAmount, ...item } = row
        allocations.push({
          ...item,
          amount,
          requestIndex: Number.isInteger(request?.requestIndex) ? request.requestIndex : undefined,
          requestItemKey: request?.itemKey || '',
          requestItemId: request?.itemId || '',
          requestDisplayName: displayName
        })
        reservedLooseItems.set(row.itemKey, Number(reservedLooseItems.get(row.itemKey) || 0) + amount)
        remaining -= amount
      }

      let remainingInside = Math.max(0, remainingRequest - loosePlanned)
      for (const row of shulkerRows) {
        if (remainingInside <= 0) break
        const perBox = Number(row.containedAmount || 0)
        const ownedBoxes = Number(row.shulkerAmount || 0)
        const reserved = (reservedShulkerBoxes.get(row.shulkerItemKey) || 0)
          + (reservedLooseItems.get(row.shulkerItemKey) || 0)
        const availableBoxes = Math.max(0, ownedBoxes - reserved)
        if (perBox <= 0 || availableBoxes <= 0) continue

        const boxes = Math.min(availableBoxes, Math.ceil(remainingInside / perBox))
        if (boxes <= 0) continue

        const coveredAmount = Math.min(remainingInside, boxes * perBox)
        const deliverWholeBox = deliverWholeShulkers &&
          remainingInside >= perBox &&
          this.isFullSingleItemShulkerRow(row)
        const allocation = deliverWholeBox
          ? this.shulkerRowToAllocation(row, boxes, displayName, request, coveredAmount)
          : this.shulkerRowToExtractionAllocation(row, boxes, displayName, request, coveredAmount)
        allocations.push(allocation)
        reservedShulkerBoxes.set(row.shulkerItemKey, reserved + boxes)
        remainingInside -= coveredAmount
      }

    }

    return { notices, allocations: this.mergeAllocations(allocations) }
  }

  planLegacyWholeShulkerWithdrawals ({ shulkerRows, availableRows, request, displayName, remainingRequest, reservedLooseItems, reservedShulkerBoxes, allocations }) {
    let preferredShulkerCovered = 0
    for (const row of shulkerRows) {
      if (remainingRequest <= 0) break
      const perBox = Number(row.containedAmount || 0)
      const ownedBoxes = Number(row.shulkerAmount || 0)
      const reserved = Number(reservedShulkerBoxes.get(row.shulkerItemKey) || 0)
        + Number(reservedLooseItems.get(row.shulkerItemKey) || 0)
      const availableBoxes = Math.max(0, ownedBoxes - reserved)
      if (perBox <= 0 || availableBoxes <= 0) continue
      if (!this.isSingleItemShulkerRow(row)) continue
      const boxes = Math.min(availableBoxes, Math.floor(remainingRequest / perBox))
      if (boxes <= 0) continue
      const coveredAmount = boxes * perBox
      allocations.push(this.shulkerRowToAllocation(row, boxes, displayName, request, coveredAmount))
      reservedShulkerBoxes.set(row.shulkerItemKey, reserved + boxes)
      preferredShulkerCovered += coveredAmount
      remainingRequest -= coveredAmount
    }
    const loosePlanned = Math.min(remainingRequest, availableRows.reduce((sum, row) => sum + row.availableAmount, 0))
    let looseRemaining = loosePlanned
    for (const row of availableRows) {
      if (looseRemaining <= 0) break
      const amount = Math.min(row.availableAmount, looseRemaining)
      const { availableAmount, ...item } = row
      allocations.push({ ...item, amount, requestIndex: Number.isInteger(request?.requestIndex) ? request.requestIndex : undefined, requestItemKey: request?.itemKey || '', requestItemId: request?.itemId || '', requestDisplayName: displayName })
      reservedLooseItems.set(row.itemKey, Number(reservedLooseItems.get(row.itemKey) || 0) + amount)
      looseRemaining -= amount
    }
    let remainingInside = request.amount - preferredShulkerCovered - loosePlanned
    for (const row of shulkerRows) {
      if (remainingInside <= 0) break
      const perBox = Number(row.containedAmount || 0)
      const ownedBoxes = Number(row.shulkerAmount || 0)
      const reserved = Number(reservedShulkerBoxes.get(row.shulkerItemKey) || 0)
        + Number(reservedLooseItems.get(row.shulkerItemKey) || 0)
      const availableBoxes = Math.max(0, ownedBoxes - reserved)
      if (perBox <= 0 || availableBoxes <= 0) continue
      const boxes = Math.min(availableBoxes, Math.ceil(remainingInside / perBox))
      if (boxes <= 0) continue
      const coveredAmount = Math.min(remainingInside, boxes * perBox)
      allocations.push(this.shulkerRowToAllocation(row, boxes, displayName, request, coveredAmount))
      reservedShulkerBoxes.set(row.shulkerItemKey, reserved + boxes)
      remainingInside -= coveredAmount
    }
  }

  isSingleItemShulkerRow (row) {
    const slotCount = Number(row?.slotCount || 0)
    const totalSlotCount = Number(row?.totalSlotCount || 0)
    const containedAmount = Number(row?.containedAmount || 0)
    const totalContainedAmount = Number(row?.boxContainedAmount || 0)
    return slotCount > 0 &&
      containedAmount > 0 &&
      totalSlotCount === slotCount &&
      totalContainedAmount === containedAmount
  }

  isFullSingleItemShulkerRow (row) {
    if (!this.isSingleItemShulkerRow(row)) return false
    const stackSize = Math.max(1, Number(this.catalog.getStackSize(row.containedItemId) || 64))
    const fullAmount = 27 * stackSize
    return Number(row.containedAmount || 0) === fullAmount &&
      Number(row.slotCount || 0) === 27
  }

  buildWithdrawPlanForRequest (player, storageOwner, requests) {
    if (storageOwner.scope !== 'personal' || storageOwner.uuid !== player.uuid || storageOwner.strictPersonal) {
      const ownerLabel = storageOwner.scope === 'custom' ? `${storageOwner.vaultName} 当前` : '你当前'
      const plan = this.buildWithdrawPlan(storageOwner.uuid, requests, ownerLabel)
      return {
        notices: plan.notices,
        allocations: this.withWithdrawOwner(plan.allocations, storageOwner)
      }
    }

    const indexedRequests = requests.map((request, index) => ({
      ...request,
      requestIndex: index,
      requestedAmount: Number(request.amount || 0)
    }))
    const owners = this.withdrawSourceOwners(player, storageOwner)

    const allocations = []
    const supplementNames = []
    let remainingRequests = indexedRequests

    for (let index = 0; index < owners.length && remainingRequests.length; index++) {
      const owner = owners[index]
      const label = owner.scope === 'custom' ? `${owner.vaultName} 当前` : '你当前'
      const plan = this.buildWithdrawPlan(owner.uuid, remainingRequests, label)
      const tagged = this.withWithdrawOwner(plan.allocations, owner)
      if (tagged.length && owner.scope === 'custom') supplementNames.push(owner.vaultName)
      allocations.push(...tagged)
      remainingRequests = this.remainingWithdrawRequestsAfterPlan(remainingRequests, plan.allocations)
    }

    const notices = []
    if (supplementNames.length) {
      notices.push(`个人仓库库存不足，已自动从组织仓库 ${[...new Set(supplementNames)].join('、')} 补取。`)
    }
    // 同名（不同 NBT 变种）请求逐条成消息会连刷同文案（2026-11-21 烟花案：
    // Web 取货同 key 请求 10 条只满足 1 条，玩家连收 9 条重复拒绝）。
    // 按显示名合并加总，一条说清总量。
    const remainingByName = new Map()
    for (const request of remainingRequests) {
      const displayName = request.displayName || this.catalog.getDisplayName(request.itemId)
      const agg = remainingByName.get(displayName) || { wanted: 0, covered: 0 }
      agg.wanted += Number(request.requestedAmount || request.amount || 0)
      agg.covered += Number(request.amount || 0)
      remainingByName.set(displayName, agg)
    }
    for (const [displayName, agg] of remainingByName) {
      const got = Math.max(0, agg.wanted - agg.covered)
      if (got > 0) {
        notices.push(`个人仓库和组织仓库合计只有 ${got} 个${displayName}，将尽量取出。`)
      } else {
        notices.push(`个人仓库和组织仓库都没有 ${displayName}，无法取出 ${agg.wanted} 个。`)
      }
    }

    return { notices, allocations }
  }

  withdrawSourceOwners (player, storageOwner) {
    if (storageOwner.scope !== 'personal' || storageOwner.uuid !== player.uuid || storageOwner.strictPersonal) {
      return [storageOwner]
    }
    return [
      storageOwner,
      ...this.db.listCustomWarehousesForPlayer(player.uuid).map(row => this.resolveCustomWarehouseOwner(row))
    ]
  }

  withWithdrawOwner (allocations, owner) {
    return (allocations || []).map(item => ({
      ...item,
      ownerUuid: owner.uuid,
      ownerUsername: owner.username,
      ownerScope: owner.scope || 'personal',
      ownerVaultName: owner.vaultName || ''
    }))
  }

  remainingWithdrawRequestsAfterPlan (requests, allocations) {
    const coveredByKey = this.sumWithdrawCoverageByKey(allocations)
    const remaining = []
    for (const request of requests || []) {
      const key = this.withdrawCoverageKey(request)
      const covered = Number(coveredByKey.get(key) || 0)
      const used = Math.min(Number(request.amount || 0), covered)
      if (covered > 0) coveredByKey.set(key, covered - used)
      const left = Number(request.amount || 0) - used
      if (left > 0) remaining.push({ ...request, amount: left })
    }
    return remaining
  }

  allocateWithdrawnToPlanned (planned, withdrawn) {
    const actualByKey = sumBy(withdrawn || [], item => item.itemKey)
    const delivered = []
    for (const item of planned || []) {
      const available = actualByKey.get(item.itemKey) || 0
      const amount = Math.min(Number(item.amount || 0), available)
      if (amount > 0) {
        delivered.push(this.withDeliveredCoverageAmount(item, amount))
        actualByKey.set(item.itemKey, available - amount)
      }
    }
    return delivered
  }

  itemsExceedingPlan (actual, planned) {
    const plannedByKey = sumBy(planned || [], item => item.itemKey)
    const excess = []
    for (const item of this.mergeItems(actual || [])) {
      const allowed = Number(plannedByKey.get(item.itemKey) || 0)
      const amount = Math.max(0, Number(item.amount || 0) - allowed)
      if (amount > 0) excess.push({ ...item, amount })
    }
    return excess
  }

  recordWithdrawDeduction (fallbackOwner, items, message, deductionKey = '', referralActorUuid = '') {
    traceEvent(this.warehouse.activeTrace, 'ledger', 'deduct_commit', {
      deductionKey: deductionKey || '',
      message,
      items: (items || []).map(item => ({
        name: item.displayName || item.itemId,
        amount: item.amount,
        owner: item.ownerUuid || fallbackOwner.uuid,
        keyTail: shortKey(item.itemKey)
      })),
      decision: '仅记录已确认交付流水（幂等防重复）；余额已在实物取出和回存时更新'
    })
    const groups = new Map()
    for (const item of items || []) {
      const ownerUuid = item.ownerUuid || fallbackOwner.uuid
      let group = groups.get(ownerUuid)
      if (!group) {
        group = {
          ownerUuid,
          username: item.ownerUsername || (ownerUuid === fallbackOwner.uuid ? fallbackOwner.username : this.db.ownerLabel(ownerUuid)),
          items: []
        }
        groups.set(ownerUuid, group)
      }
      group.items.push(item)
    }

    if (deductionKey && typeof this.db.applyWithdrawDeduction === 'function') {
      return this.db.applyWithdrawDeduction(deductionKey, [...groups.values()], message, referralActorUuid)
    }

    this.db.transaction(() => {
      for (const group of groups.values()) {
        const merged = this.mergeItems(group.items)
        for (const item of merged) {
          const stored = this.db.getItemByKey(item.itemKey)
          const complete = {
            ...stored,
            ...item,
            itemId: item.itemId || stored?.itemId,
            displayName: item.displayName || stored?.displayName,
            nbtJson: item.nbtJson ?? stored?.nbtJson,
            metaJson: item.metaJson ?? stored?.metaJson
          }
          if (!complete.itemId || !complete.displayName || complete.nbtJson === undefined || complete.metaJson === undefined) {
            throw new Error(`扣账物品记录不完整：${item.itemKey}`)
          }
          this.db.upsertItem(complete)
        }
        // 格子账下取货那一刻账目已跟着实物扣掉，这里只留流水，不再扣一次。
        this.db.addTransaction('withdraw', 'ok', group.ownerUuid, group.username, merged, message)
      }
    })
  }

  mergeAllocations (allocations) {
    const byKey = new Map()
    for (const item of allocations) {
      const requestIndex = Number.isInteger(item.requestIndex) ? item.requestIndex : ''
      const pinKey = item.sourcePlanId || (item.sourcePlan ? JSON.stringify(item.sourcePlan.sources) : '')
      const key = `${item.ownerUuid || ''}|${item.withdrawMode || 'item'}|${item.sourceShulkerItemKey || ''}|${item.itemKey}|${this.withdrawCoverageKey(item)}|${requestIndex}|${pinKey}`
      const existing = byKey.get(key)
      if (existing) {
        existing.amount += item.amount
        if (item.sourcePlan) {
          const sources = new Map()
          for (const source of [...existing.sourcePlan.sources, ...item.sourcePlan.sources]) {
            const previous = sources.get(source.chestId)
            if (!previous) sources.set(source.chestId, { ...source, slots: source.slots.map(slot => ({ ...slot })) })
            else {
              const counts = new Map(previous.slots.map(slot => [slot.slot, slot.count]))
              for (const slot of source.slots) counts.set(slot.slot, (counts.get(slot.slot) || 0) + slot.count)
              previous.slots = [...counts].map(([slot, count]) => ({ slot, count }))
              for (const field of ['amount', 'boxCount']) {
                if (previous[field] != null || source[field] != null) previous[field] = Number(previous[field] || 0) + Number(source[field] || 0)
              }
            }
          }
          existing.sourcePlan = { ...existing.sourcePlan, sources: [...sources.values()] }
        }
        if (item.withdrawMode === 'shulker_extract') {
          existing.sourceBoxCount = Number(existing.sourceBoxCount || 0) + Number(item.sourceBoxCount || 0)
          existing.reservationAmount = Number(existing.reservationAmount || 0) + Number(item.reservationAmount || 0)
        }
        if (Number(item.coverageAmount || 0) > 0 || Number(existing.coverageAmount || 0) > 0) {
          existing.coverageAmount = Number(existing.coverageAmount || 0) + Number(item.coverageAmount || 0)
        }
      } else {
        byKey.set(key, { ...item })
      }
    }
    return [...byKey.values()]
  }

  splitAllocationsIntoInventoryBatches (allocations, maxSlots = WITHDRAW_BACKPACK_SLOTS) {
    const batches = []
    let current = []
    let usedSlots = 0
    let workspaceSlots = 0
    const limit = Math.max(1, Number.parseInt(maxSlots, 10) || WITHDRAW_BACKPACK_SLOTS)

    const pushCurrent = () => {
      if (!current.length) return
      batches.push(current)
      current = []
      usedSlots = 0
      workspaceSlots = 0
    }

    for (const item of allocations || []) {
      let remaining = Number.parseInt(item.amount, 10)
      if (!Number.isFinite(remaining) || remaining <= 0) continue
      const stackSize = Math.max(1, this.catalog.getStackSize(item.itemId))
      let sourceOffset = 0
      const pinnedExtraction = item.sourcePlan && item.withdrawMode === 'shulker_extract'
      const perBox = Math.max(1, Number(item.sourceContainedAmountPerBox || 0))

      while (remaining > 0) {
        const itemWorkspaceSlots = item.withdrawMode === 'shulker_extract' ? 1 : 0
        const requiredWorkspaceSlots = Math.max(workspaceSlots, itemWorkspaceSlots)
        if (usedSlots >= limit - requiredWorkspaceSlots) pushCurrent()
        workspaceSlots = Math.max(workspaceSlots, itemWorkspaceSlots)
        let freeSlots = Math.max(1, limit - workspaceSlots - usedSlots)
        // An extraction job owns independent source boxes. Never split one
        // physical box into two batches (its fingerprint changes on return).
        if (pinnedExtraction && remaining > freeSlots * stackSize && freeSlots * stackSize < Math.min(perBox, remaining)) {
          pushCurrent()
          workspaceSlots = 1
          freeSlots = Math.max(1, limit - workspaceSlots)
        }
        let amount = Math.min(remaining, freeSlots * stackSize)
        if (pinnedExtraction && amount < remaining) {
          amount = Math.floor(amount / perBox) * perBox
          if (amount <= 0) throw new Error('取货批次无法容纳一个独立源盒，已停止。')
        }
        const slots = Math.ceil(amount / stackSize)
        const part = this.withDeliveredCoverageAmount(item, amount)
        if (item.sourcePlan) {
          const units = pinnedExtraction ? Math.ceil(amount / perBox) : amount
          part.sourcePlan = takeSourcePlan(item.sourcePlan, sourceOffset, units, pinnedExtraction)
          sourceOffset += units
          if (pinnedExtraction) {
            part.sourceBoxCount = units
            part.reservationAmount = units
          }
        }
        current.push(part)
        usedSlots += slots
        remaining -= amount
        if (usedSlots >= limit - workspaceSlots) pushCurrent()
      }
    }

    pushCurrent()
    return batches
  }

  withdrawBatchNoticeSuffix (batchCount) {
    return batchCount > 1 ? `，本次会分 ${batchCount} 批` : ''
  }

  setWithdrawBatchProgress (batchIndex, totalBatches, phase) {
    if (!this.active) return
    this.active.phase = phase
    this.active.batchIndex = batchIndex
    this.active.totalBatches = totalBatches
  }

  inventorySlotsForItems (items) {
    return (items || []).reduce((sum, item) => {
      const stackSize = Math.max(1, this.catalog.getStackSize(item.itemId))
      return sum + Math.ceil(Number(item.amount || 0) / stackSize)
    }, 0)
  }

  groupMissingByDisplay (planned, delivered, missingItems = []) {
    const plannedByKey = this.sumWithdrawCoverageByKey(planned)
    const deliveredByKey = this.sumWithdrawCoverageByKey(delivered)
    // 背包已满导致的少取不是仓库缺货：单独提示，且不参与确认缺失自动修账
    const inventoryFullKeys = new Set(
      (missingItems || []).filter(item => item.inventoryFull).map(item => item.itemKey)
    )
    // 同 coverage key 在 planned 里可能多条（分批分配），每条都会算出同一个
    // 总缺口——先按 key 去重再算；同名不同变种（key 不同、显示名相同）此前靠
    // 全文 Set 去重，把各变种的缺量压成单变种量（2026-11-21 烟花案：三个变种
    // 各缺 64 实缺 192 只报 64）。改为按（显示名，是否背包满）合并加总。
    const missingByPlanKey = new Map()
    for (const item of planned) {
      const planKey = this.withdrawCoverageKey(item)
      if (missingByPlanKey.has(planKey)) continue
      const missing = (plannedByKey.get(planKey) || 0) - (deliveredByKey.get(planKey) || 0)
      if (missing <= 0) continue
      const name = item.requestDisplayName || item.displayName || this.catalog.getDisplayName(item.itemId)
      const full = inventoryFullKeys.has(item.itemKey) || inventoryFullKeys.has(item.requestItemKey)
      missingByPlanKey.set(planKey, { name, full, missing })
    }
    const noticesByName = new Map()
    for (const entry of missingByPlanKey.values()) {
      const aggKey = `${entry.full ? 1 : 0}|${entry.name}`
      const agg = noticesByName.get(aggKey) || { name: entry.name, full: entry.full, missing: 0 }
      agg.missing += entry.missing
      noticesByName.set(aggKey, agg)
    }
    return [...noticesByName.values()].map(entry => entry.full
      ? `${entry.name} 机器人背包已满，少取 ${entry.missing} 个；仓库有货未扣库存，可稍后单独再取。`
      : `${entry.name} 仓库实际库存不足，少取 ${entry.missing} 个；库存已按实物更新，确认缺失另作核对。`)
  }

  withdrawCoverageKey (item) {
    if (Number.isInteger(item.requestIndex)) return `request:${item.requestIndex}`
    return item.requestItemKey || item.requestItemId || item.itemKey
  }

  withdrawCoverageAmount (item) {
    const coverage = Number(item.coverageAmount || 0)
    return coverage > 0 ? coverage : Number(item.amount || 0)
  }

  withDeliveredCoverageAmount (item, amount) {
    const next = { ...item, amount }
    if (Number(item.coverageAmount || 0) > 0) {
      const perBox = Number(item.containedAmountPerBox || 0)
      next.coverageAmount = perBox > 0
        ? Math.min(Number(item.coverageAmount || 0), amount * perBox)
        : Math.ceil(Number(item.coverageAmount || 0) * (amount / Math.max(1, Number(item.amount || 1))))
    }
    return next
  }

  sumWithdrawCoverageByKey (items) {
    const result = new Map()
    for (const item of items || []) {
      const key = this.withdrawCoverageKey(item)
      result.set(key, (result.get(key) || 0) + this.withdrawCoverageAmount(item))
    }
    return result
  }

  subtractLeftoverFromDelivered (delivered, leftover) {
    const leftoverByKey = sumBy(leftover, item => item.itemKey)
    const result = []
    for (const item of delivered || []) {
      const left = leftoverByKey.get(item.itemKey) || 0
      const subtract = Math.min(Number(item.amount || 0), left)
      const amount = Math.max(0, Number(item.amount || 0) - subtract)
      leftoverByKey.set(item.itemKey, left - subtract)
      if (amount > 0) result.push(this.withDeliveredCoverageAmount(item, amount))
    }
    return result
  }

  resolveByAliasChain (name, playerUuid) {
    const shortCodeItem = this.resolveStoredItemByShortCode(name)
    if (shortCodeItem) return { layer: 'shortCode', item: shortCodeItem }
    const personalAliasItem = this.db.findItemByPlayerAlias(playerUuid, name)
    if (personalAliasItem) return { layer: 'personal', item: personalAliasItem }
    const globalAliasItem = this.db.findItemByGlobalAlias(name, playerUuid)
    if (globalAliasItem) return { layer: 'global', item: globalAliasItem }
    if (this.db.isGlobalItemAliasDisabled(playerUuid, name)) return { layer: 'disabled', item: null }
    return { layer: 'none', item: null }
  }

  resolveStoredItem (name, playerUuid = '', { allowPinyin = false } = {}) {
    const alias = this.resolveByAliasChain(name, playerUuid)
    if (alias.item) return alias.item
    if (alias.layer === 'disabled') throw new Error(`你已禁用全局别名：${name}`)

    let resolved
    try {
      resolved = this.catalog.resolveName(name)
    } catch (error) {
      const matches = this.db.findItemsByDisplayQuery(name, playerUuid)
      if (!matches.length) {
        const phonetic = allowPinyin ? findWithdrawPinyinItems(this.catalog, name) : []
        if (phonetic.length > 1) {
          const names = phonetic.slice(0, 5).map(item => `${item.displayName}(${item.itemId})`).join('，')
          const ambiguity = new Error(`物品名不够精确：${name}，匹配到 ${names}`)
          ambiguity.code = 'WITHDRAW_PINYIN_AMBIGUOUS'
          throw ambiguity
        }
        if (phonetic.length === 1) return phonetic[0]
        throw error
      }
      const trimmed = String(name || '').trim().toLowerCase()
      const compact = trimmed.replace(/\s+/g, '')
      const exact = matches.filter(item => item.displayName.toLowerCase() === trimmed)
      const compactExact = exact.length
        ? exact
        : matches.filter(item => item.displayName.toLowerCase().replace(/\s+/g, '') === compact)
      const candidates = compactExact.length ? compactExact : matches
      if (candidates.length > 1) {
        const names = candidates.map(item => this.formatCandidateForWithdraw(item)).slice(0, 5).join('，')
        const ambiguity = new Error(`物品名不够精确：${name}，匹配到 ${names}`)
        ambiguity.candidates = candidates
        throw ambiguity
      }
      const item = candidates[0]
      return {
        itemKey: item.itemKey,
        itemId: item.itemId,
        displayName: item.displayName
      }
    }

    // 烟花火箭按飞行等级和是否含爆炸星区分成了不同变体（烟花火箭 一/爆炸烟花 一等）；
    // 若直接返回无 itemKey 的裸 itemId，buildWithdrawPlan 会把所有变体（含爆炸烟花）混在一起取出。
    // 这里必须在 try/catch 外消歧：若放在 try 内抛出会被下面的 findItemsByDisplayQuery 兜底吞掉。
    if (resolved.itemId === 'minecraft:firework_rocket' && typeof this.db?.getItemsByItemId === 'function') {
      const variants = this.db.getItemsByItemId(resolved.itemId)
      if (variants.length > 1) {
        const names = variants.map(item => this.formatCandidateForWithdraw(item)).slice(0, 5).join('，')
        const ambiguity = new Error(`物品名不够精确：${name}，匹配到 ${names}`)
        ambiguity.candidates = variants
        throw ambiguity
      }
      if (variants.length === 1) {
        const item = variants[0]
        return {
          itemKey: item.itemKey,
          itemId: item.itemId,
          displayName: item.displayName
        }
      }
    }
    return resolved
  }

  resolveStoredItemForWithdraw (name, playerUuid = '', storageOwner = null) {
    try {
      return this.resolveStoredItem(name, playerUuid, { allowPinyin: true })
    } catch (error) {
      if (error.code === 'WITHDRAW_PINYIN_AMBIGUOUS') throw error
      // 模糊候选只保留“真的取得到货”的物品：玩家没权限或没库存的不进提示名单，
      // 免得把别家仓库的东西列出来误导；全都取不到就直接说没有。
      if (error.candidates?.length > 1 && storageOwner) {
        const ownerUuids = this.withdrawSourceOwners({ uuid: playerUuid }, storageOwner).map(owner => owner.uuid)
        const drawable = error.candidates.filter(item => ownerUuids.some(ownerUuid =>
          this.db.getOwnerItemsByItemKey(ownerUuid, item.itemKey).length > 0 ||
          this.db.getOwnerShulkersContainingItemKey(ownerUuid, item.itemKey, { locatedOnly: true }).length > 0
        ))
        if (drawable.length === 1) {
          const item = drawable[0]
          return { itemKey: item.itemKey, itemId: item.itemId, displayName: item.displayName }
        }
        // 多个可取的模糊匹配先走裸附魔名回退：纯书优先 + 最高级规则
        // （2026-12-01 生产回归：耐久三纯书与复合书都 drawable 时，
        // 这里直接报不够精确，轮不到 #155 修过的最高级纯书逻辑）。
        const enchantedBook = this.resolveHighestStockedEnchantedBook(name, playerUuid, storageOwner)
        if (enchantedBook) return enchantedBook
        if (drawable.length > 1) {
          const names = drawable.map(item => this.formatCandidateForWithdraw(item)).slice(0, 5).join('，')
          throw new Error(`物品名不够精确：${name}，匹配到 ${names}`)
        }
        throw new Error(`没有找到你能取的物品：${name}`)
      }
      const enchantedBook = this.resolveHighestStockedEnchantedBook(name, playerUuid, storageOwner)
      if (enchantedBook) return enchantedBook
      throw error
    }
  }

  resolveHighestStockedEnchantedBook (name, playerUuid = '', storageOwner = null) {
    const query = String(name || '').trim()
    if (!query || !storageOwner || typeof this.db.findItemsByDisplayQuery !== 'function') return null

    const ownerUuids = this.withdrawSourceOwners({ uuid: playerUuid }, storageOwner).map(owner => owner.uuid)
    const candidates = this.db.findItemsByDisplayQuery(query, playerUuid)
      .filter(item => item.itemId === 'minecraft:enchanted_book')
      .map(item => {
        const meta = this.catalog.parseStoredJson(item.metaJson, {})
        const enchantments = this.catalog.extractEnchantments(meta.components)
        const enchantment = enchantments
          .find(entry => String(entry.displayName || '').toLowerCase() === query.toLowerCase())
        if (!enchantment) return null
        return { item, level: Number(enchantment.level || 0), pure: enchantments.length === 1 }
      })
      .filter(Boolean)
      .filter(candidate => ownerUuids.some(ownerUuid => {
        const loose = this.db.getOwnerItemsByItemKey(ownerUuid, candidate.item.itemKey)
        if (loose.length) return true
        const shulkers = this.db.getOwnerShulkersContainingItemKey(ownerUuid, candidate.item.itemKey, { locatedOnly: true })
        return shulkers.length > 0
      }))
      .sort((a, b) => (b.level - a.level) || (b.pure - a.pure))

    if (!candidates.length) return null
    // 同为最高级时，裸附魔名（如“耐久”）优先返回只含这一条附魔的纯附魔书，
    // 不再让“耐久三”与“耐久三+其他”并列报不够精确；纯书并列多条才报。
    const highest = candidates.filter(candidate => candidate.level === candidates[0].level)
    const pureHighest = highest.filter(candidate => candidate.pure)
    const pool = pureHighest.length ? pureHighest : highest
    if (pool.length > 1) {
      const names = pool.map(candidate => this.formatCandidateForWithdraw(candidate.item)).slice(0, 5).join('，')
      throw new Error(`最高等级附魔书不够精确：${query}，匹配到 ${names}`)
    }
    const item = pool[0].item
    return {
      itemKey: item.itemKey,
      itemId: item.itemId,
      displayName: item.displayName
    }
  }

  resolveStoredItemForOwnerQuery (ownerUuid, name, playerUuid = '') {
    const items = this.resolveStoredItemsForOwnerQuery(ownerUuid, name, playerUuid)
    if (!items.length) return null
    if (items.length > 1) {
      const names = items
        .map(item => `${this.formatCandidateForWithdraw(item)} x${item.amount}`)
        .slice(0, 5)
        .join('，')
      throw new Error(`物品名不够精确：${name}，匹配到 ${names}`)
    }
    return items[0]
  }

  resolveStoredItemsForOwnerQuery (ownerUuid, name, playerUuid = '') {
    const alias = this.resolveByAliasChain(name, playerUuid)
    if (alias.item) {
      const amount = this.db.getOwnerTotalByItemKey(ownerUuid, alias.item.itemKey)
      return amount > 0 ? [{ ...alias.item, amount }] : []
    }
    if (alias.layer === 'disabled') return []

    const raw = String(name || '').trim()
    try {
      const resolved = this.catalog.resolveName(raw)
      const rows = this.db.getOwnerItemsByItemId(ownerUuid, resolved.itemId)
      if (rows.length) return rows
      return []
    } catch (error) {
      const matches = this.db.findOwnerItemsByDisplayQuery(ownerUuid, raw, playerUuid)
      if (!matches.length) return []
      const trimmed = raw.toLowerCase()
      const compact = trimmed.replace(/\s+/g, '')
      const exact = matches.filter(item => item.displayName.toLowerCase() === trimmed)
      const compactExact = exact.length
        ? exact
        : matches.filter(item => item.displayName.toLowerCase().replace(/\s+/g, '') === compact)
      return compactExact.length ? compactExact : matches
    }
  }

  resolveShulkerRowsForWithdraw (ownerUuid, request) {
    if (request.itemKey) {
      return this.db.getOwnerShulkersContainingItemKey(ownerUuid, request.itemKey, { locatedOnly: true })
    }
    return this.db.getOwnerShulkersContainingItemId(ownerUuid, request.itemId, { locatedOnly: true })
  }

  resolveShulkerContentsForOwnerQuery (ownerUuid, name, playerUuid = '') {
    const alias = this.resolveByAliasChain(name, playerUuid)
    if (alias.item) {
      return this.db.getOwnerShulkersContainingItemKey(ownerUuid, alias.item.itemKey)
    }
    if (alias.layer === 'disabled') return []

    const raw = String(name || '').trim()
    try {
      const resolved = this.catalog.resolveName(raw)
      return this.db.getOwnerShulkersContainingItemId(ownerUuid, resolved.itemId)
    } catch {
      return this.db.findOwnerShulkersByContainedDisplayQuery(ownerUuid, raw)
    }
  }

  shulkerRowToAllocation (row, amount, requestedDisplayName = '', request = null, coveredAmount = 0) {
    return {
      itemKey: row.shulkerItemKey,
      itemId: row.shulkerItemId,
      displayName: row.shulkerDisplayName,
      nbtJson: row.shulkerNbtJson || '',
      metaJson: row.shulkerMetaJson || '',
      amount,
      shulkerForItem: requestedDisplayName,
      containedAmountPerBox: Number(row.containedAmount || 0),
      requestIndex: Number.isInteger(request?.requestIndex) ? request.requestIndex : undefined,
      requestItemKey: request?.itemKey || '',
      requestItemId: request?.itemId || '',
      requestDisplayName: requestedDisplayName,
      coverageAmount: Number(coveredAmount || 0)
    }
  }

  shulkerRowToExtractionAllocation (row, sourceBoxCount, requestedDisplayName = '', request = null, amount = 0) {
    const itemKey = request?.itemKey || row.containedItemKey || ''
    if (!itemKey) throw new Error(`潜影盒内容缺少物品指纹：${requestedDisplayName || row.containedItemId || 'unknown'}`)
    return {
      withdrawMode: 'shulker_extract',
      itemKey,
      itemId: row.containedItemId || request?.itemId || '',
      displayName: row.containedDisplayName || requestedDisplayName,
      amount: Number(amount || 0),
      sourceShulkerItemKey: row.shulkerItemKey,
      sourceShulkerItemId: row.shulkerItemId,
      sourceShulkerDisplayName: row.shulkerDisplayName,
      sourceShulkerNbtJson: row.shulkerNbtJson || '',
      sourceShulkerMetaJson: row.shulkerMetaJson || '',
      sourceBoxCount: Number(sourceBoxCount || 0),
      sourceContainedAmountPerBox: Number(row.containedAmount || 0),
      reservationItemKey: row.shulkerItemKey,
      reservationAmount: Number(sourceBoxCount || 0),
      shulkerForItem: requestedDisplayName,
      requestIndex: Number.isInteger(request?.requestIndex) ? request.requestIndex : undefined,
      requestItemKey: request?.itemKey || '',
      requestItemId: request?.itemId || '',
      requestDisplayName: requestedDisplayName
    }
  }

  resolveStoredItemByShortCode (name) {
    const code = String(name || '').trim().replace(/^#/, '')
    if (!/^[0-9a-fA-F]{6}$/.test(code)) return null
    const item = this.db.findItemByShortCode(code)
    if (!item) return null
    return {
      itemKey: item.itemKey,
      itemId: item.itemId,
      displayName: item.displayName,
      nbtJson: item.nbtJson || '',
      metaJson: item.metaJson || ''
    }
  }

  itemShortCode (item) {
    const match = String(item?.itemKey || '').match(/\|([0-9a-f]{6})/i)
    return match ? match[1].toLowerCase() : ''
  }

  formatItemNameWithCode (item) {
    const name = item.displayName || this.catalog.getDisplayName(item.itemId) || item.itemId
    const code = this.itemShortCode(item)
    return code ? `${name}(${code})` : name
  }

  formatQueryItemNameWithCode (item) {
    const code = this.itemShortCode(item)
    const baseName = this.catalog.getDisplayName(item.itemId) || item.itemId
    const customName = this.extractStoredCustomName(item)
    if (customName && customName !== baseName) {
      return code ? `${customName}/${baseName}(${code})` : `${customName}/${baseName}`
    }
    return this.formatItemNameWithCode(item)
  }

  extractStoredCustomName (item) {
    const meta = this.catalog.parseStoredJson(item?.metaJson, {})
    return this.catalog.extractCustomName(meta.components) || ''
  }

  formatWithdrawToken (item) {
    return this.itemShortCode(item) || item.displayName || this.catalog.getDisplayName(item.itemId) || item.itemId
  }

  formatCandidateForWithdraw (item) {
    return this.formatQueryItemNameWithCode(item)
  }

  sendQueryResult (username, prefix, items, shulkers = []) {
    if (!items.length) {
      this.msg(username, `${prefix}没有散装匹配库存。`)
    } else if (items.length === 1) {
      const item = items[0]
      this.msg(username, `${prefix}有 ${this.formatQueryItemNameWithCode(item)} x${item.amount}`)
    } else {
      const total = items.reduce((sum, item) => sum + item.amount, 0)
      const lines = items.slice(0, 6).map(item => `${this.formatQueryItemNameWithCode(item)} x${item.amount}`)
      this.msg(username, `${prefix}共有 ${total} 个，分为 ${items.length} 种：${lines.join('；')}`)
      if (items.length > 6) {
        this.msg(username, `还有 ${items.length - 6} 种未显示，请输入更精确的名字。`)
      }
    }

    if (shulkers.length) {
      this.msg(username, `潜影盒内有：${this.formatShulkerContentRows(shulkers)}`)
    }
  }

  formatShulkerContentRows (rows) {
    const lines = rows.slice(0, 5).map(row => {
      const box = this.formatItemNameWithCode({
        itemKey: row.shulkerItemKey,
        itemId: row.shulkerItemId,
        displayName: row.shulkerDisplayName,
        nbtJson: row.shulkerNbtJson || '',
        metaJson: row.shulkerMetaJson || ''
      })
      const containedNames = String(row.containedDisplayNames || this.catalog.getDisplayName(row.containedItemId) || row.containedItemId)
        .split(',')
        .filter(Boolean)
        .slice(0, 3)
        .join('/')
      const total = Number(row.totalContainedAmount || 0)
      const boxes = Number(row.shulkerAmount || 0)
      return `${box} x${boxes}盒，内含 ${containedNames} x${total}`
    })
    const suffix = rows.length > 5 ? `；还有 ${rows.length - 5} 种未显示` : ''
    return `${lines.join('；')}${suffix}`
  }

  formatShulkerAllocationList (items) {
    return items.map(item => `${this.formatItemNameWithCode(item)} x${item.amount}盒`).join('，')
  }

  parseWithdraw (text, playerUuid = '', storageOwner = null) {
    const tokens = text.split(/\s+/).filter(Boolean)
    const requests = []
    let nameParts = []

    const addRequest = (name, amountText = '1', source = name) => {
      const item = this.resolveStoredItemForWithdraw(name, playerUuid, storageOwner)
      const amount = this.parsePositiveAmount(amountText, `数量：${source}`)
      requests.push({ ...item, amount })
    }

    const canResolve = name => {
      try {
        this.resolveStoredItemForWithdraw(name, playerUuid, storageOwner)
        return true
      } catch {
        return false
      }
    }

    const flushDefaultRequest = () => {
      if (!nameParts.length) return
      const name = nameParts.join(' ')
      addRequest(name, '1', name)
      nameParts = []
    }

    for (const token of tokens) {
      if (/^[0-9a-fA-F]{6}$/.test(token) && this.resolveStoredItemByShortCode(token)) {
        nameParts.push(token)
        continue
      }

      const shortCodeCombined = token.match(/^([0-9a-fA-F]{6})(\d+)$/)
      if (shortCodeCombined && this.resolveStoredItemByShortCode(shortCodeCombined[1])) {
        addRequest(shortCodeCombined[1], shortCodeCombined[2], token)
        nameParts = []
        continue
      }

      if (/^\d+$/.test(token)) {
        if (!nameParts.length) {
          if (this.resolveStoredItemByShortCode(token)) {
            nameParts.push(token)
            continue
          }
          throw new Error(`无法解析：${token}，格式示例 石头64 或 石头 64`)
        }
        addRequest(nameParts.join(' '), token, `${nameParts.join(' ')} ${token}`)
        nameParts = []
        continue
      }

      const combined = token.match(/^(.+?)(\d+)$/)
      if (combined) {
        const name = [...nameParts, combined[1]].join(' ')
        if (!nameParts.length || canResolve(name)) {
          addRequest(name, combined[2], `${name}${combined[2]}`)
        } else {
          flushDefaultRequest()
          addRequest(combined[1], combined[2], token)
        }
        nameParts = []
        continue
      }

      if (nameParts.length && !canResolve([...nameParts, token].join(' ')) && canResolve(nameParts.join(' '))) flushDefaultRequest()
      nameParts.push(token)
    }

    flushDefaultRequest()
    return requests
  }

  parsePositiveAmount (value, label = '数量') {
    const text = String(value ?? '').trim()
    if (!/^\d+$/.test(text)) throw new Error(`${label}必须是大于 0 的整数。`)
    const amount = Number(text)
    if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error(`${label}必须是大于 0 的整数。`)
    return amount
  }

  // 精确取货格式：!取*名字/短码*数量*-*名字/短码*数量*...-@目标玩家
  // 例：!取*61bd06*5* 或 !取*61bd06*5*-*圆石*1*-@Linzuor_
  // 以开头的 * 触发；每段必须“名字*数量”，段间用 -* 或 - 分隔；
  // 尾部可用 -@玩家名 指定代取对象。解析失败直接报错，不做模糊猜测。
  parseStrictWithdrawList (raw, playerUuid = '', storageOwner = null) {
    let body = raw
    let targetUsername = ''
    const at = body.lastIndexOf('-@')
    if (at !== -1) {
      targetUsername = body.slice(at + 2).trim()
      if (!/^[A-Za-z0-9_]{3,16}$/.test(targetUsername)) {
        throw new Error(`精确格式：-@ 后面的玩家 ID 格式不正确（"${targetUsername}"）。`)
      }
      body = body.slice(0, at)
    }
    body = body.replace(/^\*+/, '')
    const chunks = body.split('-')
      .map(chunk => chunk.replace(/^\*+/, '').replace(/\*+$/, '').trim())
      .filter(Boolean)
    if (!chunks.length) throw new Error('精确格式：没有解析到任何取货段。格式示例：!取*石头*64。')
    const requests = []
    for (const chunk of chunks) {
      const parts = chunk.split('*').map(part => part.trim()).filter(Boolean)
      if (parts.length !== 2) {
        throw new Error(`精确格式错误："*${chunk}*" 每段应为 名字*数量。格式示例：!取*石头*64*-@玩家。`)
      }
      const [name, amountText] = parts
      let item
      if (/^[0-9a-fA-F]{6}$/.test(name) && this.resolveStoredItemByShortCode(name)) {
        item = this.resolveStoredItemByShortCode(name)
      } else {
        item = this.resolveStoredItemForWithdraw(name, playerUuid, storageOwner)
      }
      const amount = this.parsePositiveAmount(amountText, `数量：${name}`)
      requests.push({ ...item, amount })
    }
    return { requests, targetUsername }
  }

  parseWithdrawCommand (text, owner, fallbackTarget = '', playerUuid = '') {
    const raw = this.extractWithdrawText(text, owner).trim()
    if (!raw) return { requests: [], targetUsername: fallbackTarget }

    // 精确格式分支：以 * 开头走严格解析，绝不回落到模糊匹配
    if (raw.startsWith('*')) {
      const parsed = this.parseStrictWithdrawList(raw, playerUuid, owner)
      return { requests: parsed.requests, targetUsername: parsed.targetUsername || fallbackTarget }
    }

    const targetMatch = raw.match(/\s+([A-Za-z0-9_]{3,16})$/)
    if (targetMatch) {
      const candidateTarget = targetMatch[1]
      const itemText = raw.slice(0, -targetMatch[0].length).trim()
      if (itemText) {
        try {
          return {
            requests: this.parseWithdraw(itemText, playerUuid, owner),
            targetUsername: candidateTarget
          }
        } catch {
          // If the prefix is not a valid withdraw list, parse the whole text normally.
        }
      }
    }

    return {
      requests: this.parseWithdraw(raw, playerUuid, owner),
      targetUsername: fallbackTarget
    }
  }

  async flushResidual () {
    if (!this.active?.packingInventoryClean && (this.db.hasPendingPacking?.(this.botId) || this.taskPool?.hasInFlightPacking?.(this.botId))) await this.recoverOwnPacking()
    if (this.db.hasPendingCraft?.(this.botId)) throw new Error('存在合成恢复记录，禁止将其残留物记入 momo；请执行 !合成恢复。')
    await this.warehouse?.recoverWithdrawBeforeInventory?.()
    const held = this.catalog.aggregatePrismarineItems(this.bot.inventory.items())
    const task = this.db.getRecoveryTask(this.botId)
    if (!held.length) {
      const pendingRepack = this.db.getShulkerRepackRecovery?.(this.botId)
      if (pendingRepack && !this.clearOrphanedPreparedShulkerRepack(pendingRepack, task, held)) {
        console.warn(`[shulker-repack-recovery] no held items while recovery remains pending; keeping the record and continuing task: bot=${this.botId} state=${pendingRepack.state}`)
      }
      return
    }

    const pendingRepack = this.resolvePreparedShulkerRepackRecovery()
    if (task?.type === 'deposit') {
      const owner = this.recoveryOwnerFromTask(task)
      console.warn(`[residual-recovery] continuing pending deposit before task: actor=${task.actorUsername}, owner=${owner.uuid}, held=${this.formatItemList(held)}`)
      const referralActorUuid = this.db.getPlayerByUsername?.(task.actorUsername)?.uuid
      const result = await this.storePlayerDeposit(owner, referralActorUuid)
      if (result.leftover?.length) {
        throw new Error(`机器人背包里还有上次 ${task.actorUsername || owner.username} 存入的物品未能入库：${this.formatItemList(result.leftover)}。请先检查仓库路径或空间。`)
      }
      this.db.addTransaction('deposit_residual_recovery', result.deposited.length ? 'ok' : 'empty', owner.uuid, owner.username, result.deposited, `actor=${task.actorUsername}, phase=${task.phase}`)
      this.db.clearRecoveryTask(this.botId)
      return
    }

    if (task?.type === 'withdraw') {
      console.warn(`[residual-recovery] returning pending withdraw items before task: actor=${task.actorUsername}, target=${task.targetUsername}, held=${this.formatItemList(held)}`)
      const owner = this.recoveryOwnerFromTask(task)
      const delivered = this.isWithdrawDeliveryPhase(task.phase) && task.items?.length
        ? this.subtractLeftoverFromDelivered(task.items, held)
        : []
      const ownersByKey = this.withdrawOwnersByKey(task.items, owner, task.ownersByKey, pendingRepack)
      if (delivered.length) {
        this.recordWithdrawDeduction(owner, delivered, `actor=${task.actorUsername}, target=${task.targetUsername}, phase=${task.phase}, recovery=residual`, this.recoveryDeductionKey(task))
      }
      this.saveRecoveryTask('withdraw', task.actorUsername, owner, task.targetUsername, 'withdraw_return_home', [], task.deductionKey, ownersByKey)
      const result = await this.warehouse.depositInventoryWithoutBalance('withdraw_residual_recovery', `actor=${task.actorUsername}, target=${task.targetUsername}, phase=${task.phase}`, { ownerUuid: owner.uuid, ownersByKey })
      if (result.leftover?.length) {
        throw new Error(`机器人背包里还有上次取货未交付物品未能回收入库：${this.formatItemList(result.leftover)}。请先检查仓库路径或空间。`)
      }

      if (pendingRepack) this.commitRecoveredShulkerRepack(result, 'residual')
      this.db.clearRecoveryTask(this.botId)
      return
    }

    if (pendingRepack) {
      console.warn(`[shulker-repack-recovery] returning pending repack without generic task bot=${this.botId}`)
      const result = await this.warehouse.depositInventoryWithoutBalance('shulker_repack_residual_recovery', `bot=${this.botId}`, { ownerUuid: pendingRepack.ownerUuid || '' })
      this.commitRecoveredShulkerRepack(result, 'residual_without_task')
      return
    }

    const unaccounted = this.unaccountedResidualItems(held)
    if (unaccounted.length) {
      this.accountResidualAsMomo(unaccounted, 'flush residual before task')
    }

    const alreadyCredited = new Map(this.creditedResidualItems(held).map(item => [item.itemKey, item.amount]))
    const result = await this.warehouse.depositInventoryWithoutBalance('momo_residual_physical_store', 'already_accounted_as_momo', { ownerUuid: this.config.momoOwner, alreadyCredited })
    if (result.deposited.length) {
      this.markAccountedResidualStored(result.deposited)
      console.warn(`Residual inventory physically stored for momo: ${this.formatItemList(result.deposited)}`)
    }
    if (result.leftover?.length) {
      throw new Error(`机器人背包仍有已记为 momo 的残留物品无法入库，为避免影响下一个玩家，已停止本次服务：${this.formatItemList(result.leftover)}`)
    }
  }

  accountResidualAsMomo (items, message = '') {
    const normalized = this.mergeItems(items || []).filter(item => item.amount > 0)
    if (!normalized.length) return
    // 「已记账」数量和记账写在同一事务里落库。它只存在内存里的话，记账后、实物入库前
    // 进程重启（热重载、崩溃），下次任务前同一批实物会再记一次。
    const record = () => {
      this.db.addBalanceItems(this.config.momoOwner, normalized)
      this.db.addTransaction('residual_to_momo', 'ok', this.config.momoOwner, 'momo', normalized, message)
      for (const item of normalized) {
        this.db.addAccountedResidual?.(this.botId, item.itemKey, item.amount)
      }
    }
    if (typeof this.db.transaction === 'function') this.db.transaction(record)
    else record()
    console.warn(`Residual inventory accounted as momo: ${this.formatItemList(normalized)} ${message}`)
  }

  accountedResidualAmount (itemKey) {
    return Number(this.db.getAccountedResidual?.(this.botId, itemKey) || 0)
  }

  // 背包里已经记过 momo 账、还没入库的残留：标记数量和背包实物取交集。
  creditedResidualItems (held) {
    const result = []
    for (const item of held) {
      const accounted = this.accountedResidualAmount(item.itemKey)
      if (accounted > 0) result.push({ ...item, amount: Math.min(accounted, item.amount) })
    }
    return result
  }

  unaccountedResidualItems (held) {
    const result = []
    this.db.trimAccountedResidual?.(this.botId, new Map(held.map(item => [item.itemKey, item.amount])))
    for (const item of held) {
      const amount = item.amount - this.accountedResidualAmount(item.itemKey)
      if (amount > 0) result.push({ ...item, amount })
    }
    return result
  }

  markAccountedResidualStored (items) {
    for (const item of items || []) {
      this.db.addAccountedResidual?.(this.botId, item.itemKey, -item.amount)
    }
  }

  isActiveCancelled () {
    return Boolean(this.active?.cancelled || this.active?.dead)
  }

  // Shared resolver: verify the real session UUID or a YuiMorph-derived UUID.
  // No entity-id identity cache; source identifies the successful lookup path.
  resolvePlayerEntity (username) {
    return resolveCurrentPlayerEntity(this.bot, username)
  }

  getPlayer (username) {
    // bot.players 的 UUID 来自 tab 列表（player_info 包）。协议层丢包（Via 解析炸、
    // PartialReadError）或玩家离线后 tab 条目被清，都会让这里查不到 UUID；
    // 直接落 name: 幽灵号会绕过 canonical/v3→v4 改挂，触发“没有可用仓库”误报
    // （仓库、成员资格都挂在正版号上）。所以 name: 兜底前先问 DB：同名已知
    // 正版号在库就沿用；查不到或只查到幽灵行才落 name:（真新玩家不受影响）。
    // 归属复核交给后续 canonical/v3→v4（merged 冲突表 + 同名 v4 主号改挂）。
    const online = this.bot.players[username]?.uuid
    const known = this.db.getPlayerByUsername(username)?.uuid
    const rawUuid = online || (known && !known.startsWith('name:') ? known : '') || `name:${username}`
    // upsertPlayer 内部会再过一次 canonical + v3→v4 改挂；这里先 canonical 是为了
    // 返回给调用方的 uuid 就是最终归属，避免调用方拿旧 v3 去写 balances。
    const uuid = this.db.resolveOfflineUuidToMojang(this.db.canonicalPlayerUuid(rawUuid), username)
    this.db.upsertPlayer(uuid, username)
    return { uuid, username }
  }

  resolvePlayer (username) {
    const onlineName = Object.keys(this.bot.players).find(name => name.toLowerCase() === username.toLowerCase())
    const online = onlineName ? this.bot.players[onlineName] : null
    if (online?.uuid) {
      const uuid = this.db.resolveOfflineUuidToMojang(this.db.canonicalPlayerUuid(online.uuid), onlineName)
      this.db.upsertPlayer(uuid, onlineName)
      return { uuid, username: onlineName }
    }

    const known = this.db.getPlayerByUsername(username)
    if (known) return known

    const fallback = { uuid: `name:${username}`, username }
    this.db.upsertPlayer(fallback.uuid, fallback.username)
    return fallback
  }

  touchPlayer (username) {
    this.getPlayer(username)
  }

  resolveCustomWarehouseOwner (warehouse) {
    return {
      uuid: `vault:${warehouse.nameLower}`,
      username: `仓库:${warehouse.name}`,
      vaultName: warehouse.name,
      scope: 'custom'
    }
  }

  defaultStorageOwnerForPlayer (player) {
    const ownerUuid = this.db.getEffectiveDefaultOwnerUuid(player.uuid)
    if (ownerUuid.startsWith('vault:')) {
      const warehouse = this.db.getCustomWarehouse(ownerUuid.slice(6))
      if (warehouse && this.db.isCustomWarehouseMember(warehouse.name, player.uuid)) {
        return this.resolveCustomWarehouseOwner(warehouse)
      }
    }
    if (ownerUuid === player.uuid && this.db.hasPersonalWarehouse(player.uuid)) return { ...player, scope: 'personal' }
    throw new Error('你目前没有可用仓库。请联系云仓库管理员创建个人仓库，或让组织仓库管理员把你加入仓库。')
  }

  defaultOwnerLabel (owner) {
    if (owner?.scope === 'custom') return `自定义仓库 ${owner.vaultName}`
    return '个人仓库'
  }

  resolveStorageOwnerByKeyword (username, text) {
    const raw = String(text || '').trim()
    const player = this.getPlayer(username)
    if (!raw || raw === '个人') {
      if (!this.db.hasPersonalWarehouse(player.uuid)) throw new Error('你没有个人仓库。请联系云仓库管理员创建。')
      return { ...player, scope: 'personal' }
    }
    const warehouse = this.db.getCustomWarehouse(raw)
    if (!warehouse) throw new Error(`找不到自定义仓库：${raw}`)
    if (!this.db.isCustomWarehouseMember(warehouse.name, player.uuid)) {
      throw new Error(`你不是仓库 ${warehouse.name} 的成员。`)
    }
    return this.resolveCustomWarehouseOwner(warehouse)
  }

  resolveQuotaOwnerArgument (text) {
    const raw = String(text || '').trim()
    if (!raw) throw new Error('目标不能为空。')
    if (raw.startsWith('仓库:') || raw.toLowerCase().startsWith('vault:')) {
      const name = raw.startsWith('仓库:') ? raw.slice(3).trim() : raw.slice(6).trim()
      if (!name) throw new Error('仓库名不能为空。')
      const warehouse = this.db.getCustomWarehouse(name)
      if (!warehouse) throw new Error(`找不到自定义仓库：${name}`)
      return this.resolveCustomWarehouseOwner(warehouse)
    }
    const onlineName = Object.keys(this.bot.players).find(name => name.toLowerCase() === raw.toLowerCase())
    const online = onlineName ? this.bot.players[onlineName] : null
    if (online?.uuid) {
      this.db.upsertPlayer(online.uuid, onlineName)
      const uuid = this.db.canonicalPlayerUuid(online.uuid)
      if (!this.db.hasPersonalWarehouse(uuid)) throw new Error(`${onlineName} 还没有个人仓库。请先创建仓库。`)
      return { uuid, username: onlineName, scope: 'personal' }
    }
    const known = this.db.getPlayerByUsername(raw)
    if (!known) {
      throw new Error(`找不到玩家：${raw}。设置额度需要玩家至少使用过机器人或在线。`)
    }
    if (!this.db.hasPersonalWarehouse(known.uuid)) throw new Error(`${known.username} 还没有个人仓库。请先创建仓库。`)
    return { ...known, scope: 'personal' }
  }

  validateCustomWarehouseName (name) {
    const text = String(name || '').trim()
    if (!text) return '仓库名不能为空。'
    if (/\s/.test(text)) return '仓库名不能包含空格。'
    if ([...text].length > 15) return '仓库名最多 15 个字。'
    return null
  }

  ownerScopeName (owner) {
    if (owner?.scope === 'custom') return `自定义仓库 ${owner.vaultName}`
    return '仓库'
  }

  ownerSubjectName (owner) {
    if (owner?.scope === 'custom') return `仓库 ${owner.vaultName}`
    return '你的仓库'
  }

  ownerActionPrefix (owner) {
    if (owner?.scope === 'custom') return `${owner.vaultName} `
    return ''
  }

  queryOwnerLabel (owner) {
    if (owner?.uuid === this.config.momoOwner) return 'momo 当前'
    if (owner?.scope === 'custom') return `${owner.vaultName} 当前`
    return '你当前'
  }

  extractWithdrawText (text, owner) {
    if (owner?.strictPersonal) {
      return text.replace(/^!个人\s+取\s*/, '')
    }
    if (/^!(取物品|取)\s*/.test(text)) {
      return text.replace(/^!(取物品|取)\s*/, '')
    }
    if (owner?.scope === 'custom') {
      const escaped = owner.vaultName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return text.replace(new RegExp(`^!${escaped}\\s+取\\s*`), '')
    }
    return text.replace(/^!(取物品|取)\s*/, '')
  }

  isAdmin (username) {
    const uuid = this.bot.players[username]?.uuid || null
    return this.db.isAdmin(username, uuid)
  }

  isSelfUsername (username) {
    if (!username) return false
    return String(username).toLowerCase() === String(this.bot.username || '').toLowerCase()
  }

  async teleportToPlayer (username, options = {}) {
    // 2026-12 服务端 tpa 语法族：请求 /tsl tpa <玩家>（与实测的 cancel 同族），
    // 旧部署可在 config.commands.tpa 覆盖回 /tpa {player}。
    const commandTemplate = this.config.commands.tpa || '/tsl tpa {player}'
    const timeoutMs = this.config.timing.teleportRequestTimeoutMs || 15000
    const radius = this.config.timing.teleportDetectRadius || 8

    if (options.notify !== false) {
      this.msg(username, `已向你发送传送请求，请在${timeoutMs / 1000}秒内接受。`)
    }
    const ok = await measureTracePhase(options.trace, 'tpa_arrival', { batchId: options.batchId, timeoutMs }, () => {
      this.bot.chat(commandTemplate.replace('{player}', username))
      return this.waitForPlayerNearby(username, timeoutMs, radius, options)
    })
    if (ok) {
      if (this.config.debug) {
        const arrivedEntity = this.resolvePlayerEntity(username).entity
        const botEntity = this.bot.entity
        const playerPart = arrivedEntity
          ? `玩家=${this.describePosition(arrivedEntity.position)} 碰撞箱=${arrivedEntity.width ?? '?'}x${arrivedEntity.height ?? '?'}`
          : '玩家实体未解析到'
        console.log(`[teleport] arrived near ${username} bot=${this.describePosition(botEntity?.position)} 视角 yaw=${notchYawDeg(botEntity?.yaw ?? 0).toFixed(1)}° pitch=${notchPitchDeg(botEntity?.pitch ?? 0).toFixed(1)}° ${playerPart}`)
      }
      await measureTracePhase(options.trace, 'tpa_chunks', { batchId: options.batchId },
        () => this.waitForTeleportChunksReady(username, { ignoreCancellation: options.ignoreCancellation }))
      return true
    }

    const resolved = this.resolvePlayerEntity(username)
    const resolvedPos = resolved.entity?.position
    const botPos = this.bot.entity?.position
    const resolvedDistance = resolvedPos && botPos ? resolvedPos.distanceTo(botPos) : null
    console.warn(`[teleport] /tpa ${username} timed out after ${timeoutMs}ms` +
      ` (resolve=${resolved.source || 'none'}, distance=${resolvedDistance === null ? 'unknown' : Math.round(resolvedDistance)}, bot=${this.describePosition(botPos)})`)
    // 服务端不会主动撤回超时的 tpa 请求：玩家屏幕上会一直挂着过期请求，手滑接受
    // 会把机器人传送到不合适的时机。超时即补发撤回；插件可能已过期/语法不通用
    // 导致撤回静默失败，故下方提示仍保留兜底告诫。
    this.bot.chat((this.config.commands.tpacancel || '/tsl tpa cancel {player}').replace('{player}', username))
    this.msg(username, `${timeoutMs / 1000}秒内没有检测到你在附近，本次操作已取消，传送请求已撤回。若之后仍看到该请求，请不要再接受。`)
    return false
  }

  // 传送后不等区块全量加载：只要 bot 自己和目标玩家所在区块都已就绪，
  // 就让调用方立即瞄准丢物。postTeleportWaitMs 的含义由"固定等待时长"
  // 改为"等待上限"，超时仍继续交付（玩家已在传送检测半径内）。
  async waitForTeleportChunksReady (username, { ignoreCancellation = false } = {}) {
    const timeoutMs = Number(this.config.timing.postTeleportWaitMs) || 500
    const startedAt = Date.now()
    while (Date.now() - startedAt < timeoutMs) {
      if (!ignoreCancellation && this.isActiveCancelled()) return false
      const botPos = this.bot.entity?.position
      const targetPos = this.resolvePlayerEntity(username).entity?.position
      const botChunkReady = Boolean(botPos && this.bot.world?.getColumnAt?.(botPos))
      const targetChunkReady = Boolean(targetPos && this.bot.world?.getColumnAt?.(targetPos))
      if (botChunkReady && targetChunkReady) return true
      await sleep(250)
    }
    return false
  }

  // 等玩家出现在传送检测半径内。三条判定路径：
  //   1. 玩家实体距离 ≤ radius —— 常规同维度传送；
  //   2. 跨维度传送已生效（bot 自身坐标大幅跳变）后，players 引用可能失效：
  //      此时用实体表兜底解析并重试一段时间（宽限窗口）；
  //   3. 宽限窗结束时实体表仍无该玩家，但 bot 明确已传送到别处
  //      （跳变 > 50 格且自身区块已就绪）——按"传送已生效但实体未知"降级放行。
  //      放行是安全的：后续 lookAtPlayer/dropItemsToPlayer 同样用兜底解析器，
  //      解析不到会显式报错，不会丢歪。
  async waitForPlayerNearby (username, timeoutMs, radius, options = {}) {
    const startedAt = Date.now()
    const startPos = this.bot.entity?.position?.clone()
    let movedLogged = false
    let teleportJumped = false
    const graceMs = 5000
    let graceLogged = false

    while (Date.now() - startedAt < timeoutMs) {
      if (!options.ignoreCancellation && this.isActiveCancelled()) return false

      const botPos = this.bot.entity?.position
      const resolved = this.resolvePlayerEntity(username)
      if (resolved.entity && botPos) {
        const distance = resolved.entity.position.distanceTo(botPos)
        if (distance <= radius) {
          if (resolved.source && resolved.source !== 'players') {
            console.log(`[teleport] near ${username} resolved via ${resolved.source}, distance=${Math.round(distance)}`)
          }
          return true
        }
      }

      if (!movedLogged && startPos && botPos && botPos.distanceTo(startPos) > 3) {
        movedLogged = true
        if (this.config.debug) {
          console.log(`[teleport] bot position changed while waiting for ${username}: ${this.describePosition(startPos)} -> ${this.describePosition(botPos)}`)
        }
      }

      // 传送已生效的信号：bot 自身坐标相对发出 tpa 时大幅跳变。
      // 说明玩家已接受传送（tpa 只会把 bot 传过去），此时玩家实体
      // 引用失效是跨维度重置的已知模式，不该死磕 8 格判定。
      if (!teleportJumped && startPos && botPos && botPos.distanceTo(startPos) > 50) {
        teleportJumped = true
        console.log(`[teleport] bot jumped ${Math.round(botPos.distanceTo(startPos))} blocks while waiting for ${username}: teleport accepted, player entity may be detached (cross-dimension). Grace window ${graceMs}ms starts.`)
      }
      if (teleportJumped && !graceLogged) {
        graceLogged = true
        // 宽限窗：给 spawn/respawn 包时间到达，期间每轮继续尝试上面的实体判定
        const graceDeadline = Math.min(Date.now() + graceMs, startedAt + timeoutMs)
        while (Date.now() < graceDeadline) {
          if (!options.ignoreCancellation && this.isActiveCancelled()) return false
          const graceResolved = this.resolvePlayerEntity(username)
          const graceBotPos = this.bot.entity?.position
          if (graceResolved.entity && graceBotPos) {
            const graceDistance = graceResolved.entity.position.distanceTo(graceBotPos)
            if (graceDistance <= radius) {
              console.log(`[teleport] near ${username} after teleport grace, distance=${Math.round(graceDistance)}, source=${graceResolved.source || 'players'}`)
              return true
            }
          }
          await sleep(250)
        }
        // 宽限窗结束：实体表仍找不到该玩家。bot 确实传送了（tpa 不会失败成
        // "bot 坐标跳到别处"），此时大概率站在玩家身边只是实体未关联。
        // 自身区块就绪即降级放行；不就绪再等到主循环超时。
        const botReady = Boolean(this.bot.entity?.position && this.bot.world?.getColumnAt?.(this.bot.entity.position))
        if (botReady) {
          console.log(`[teleport] player entity for ${username} unresolved after grace window; teleport was accepted, passing through (drop will fail loudly if aim fails).`)
          return true
        }
      }

      await sleep(250)
    }

    return false
  }

  describePosition (pos) {
    if (!pos) return '?'
    return `${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)}`
  }

  msg (username, message, { detached = false } = {}) {
    const template = this.config.commands.msg
    // 出口统一清洗：任何来源的文本（含 git 报错、异常堆栈）只保留聊天过滤器认可的字符，防 bot 被踢
    const chunks = this.splitMessage(sanitizeChatText(message), 80)
    for (let index = 0; index < chunks.length; index++) {
      const chunk = chunks[index]
      const privateCommand = template.replace('{player}', username).replace('{message}', chunk)
      if (this.config.debugChat) console.log(`[reply] ${this.redactSensitiveText(privateCommand)}`)
      this.traceReply(username, chunk, chunks.length > 1 ? `${index + 1}/${chunks.length}` : '', detached)
      this.bot.chat(privateCommand)
      this.db.addCommandReply({
        targetUsername: username,
        channel: 'private',
        botId: this.botId,
        botName: this.bot.username || this.config.server?.botName || this.botId,
        message: this.redactSensitiveText(chunk)
      })
      if (this.config.commands.publicFallback) {
        const publicMessage = `@${username} ${chunk}`
        if (this.config.debugChat) console.log(`[reply:publicFallback] ${this.redactSensitiveText(publicMessage)}`)
        this.bot.chat(publicMessage)
        this.db.addCommandReply({
          targetUsername: username,
          channel: 'public',
          botId: this.botId,
          botName: this.bot.username || this.config.server?.botName || this.botId,
          message: this.redactSensitiveText(publicMessage)
        })
      }
    }
  }

  // 机器人回复玩家：挂在当前任务链路上；任务之外的回复（如机器人忙、查询结果）单独成行。
  traceReply (to, message, chunk = '', detached = false) {
    const data = { to, message: this.redactSensitiveText(message) }
    if (chunk) data.chunk = chunk
    const trace = !detached && this.warehouse?.activeTrace
    if (trace) traceEvent(trace, 'reply', 'bot_reply', data)
    else traceStandalone('reply', 'reply', 'bot_reply', { bot: this.botId, ...data })
  }

  redactSensitiveText (text) {
    const value = String(text || '')
    if (!/设置密钥|设置密码|登录/.test(value)) return value
    return value
      .replace(/(!设置(?:密钥|密码))\s+.+$/u, '$1 [已隐藏]')
      .replace(/(已设置(?:密钥|密码)：)[^。 ]+/gu, '$1[已隐藏]')
      .replace(/(!登录)\s+\d{6}$/u, '$1 [验证码已隐藏]')
      .replace(/(登录)\s+\d{6}$/u, '$1 [验证码已隐藏]')
  }

  normalizeCommandText (message) {
    const text = this.stripChatCommandSuffix(String(message || '').trim())
    return text.startsWith('！') ? `!${text.slice(1)}` : text
  }

  stripChatCommandSuffix (text) {
    return text
      .replace(/\s*喵[~～!！。.]?\s*$/u, '')
      .trim()
  }

  normalizePrivateCommandText (message, source) {
    const text = this.normalizeCommandText(message)
    if (!this.isPrivateSource(source) || text.startsWith('!')) return text
    if (text === '修装备' || text.startsWith('修装备 ')) return `!${text}`

    const commandNames = [
      '调试',
      '创建仓库',
      '我的仓库',
      '默认仓库',
      '设置默认仓库',
      '个人',
      '查询',
      '查',
      '额度',
      '加管理员',
      '加管理',
      '指令',
      '切换',
      '设置密钥',
      '设置密码',
      '登录',
      '设置额度',
      '增加',
      '减少',
      '清空库存',
      '清理库存',
      '清空背包',
      '同步木桶',
      '同步仓库',
      '同步',
      '急救',
      '热重载',
      '存物品',
      '存取',
      '取存',
      '热重载',
      '存',
      '取物品',
      '取',
      // 基础动作 / 每日任务 / 停止开始（平台 smart-runtime 同源命令）：
      // 私聊省略 ! 前缀也要能触发。
      '每日任务',
      '做任务',
      '停止',
      '开始',
      '上车',
      '下车',
      '拿出',
      '副手',
      '丢弃',
      '攻击',
      '挖掘',
      '右键',
      '放置',
      '移动',
      '注视',
      'kiss'
    ]

    for (const name of commandNames) {
      if (text === name || text.startsWith(`${name} `)) {
        return `!${text}`
      }
    }

    if (/^\S{1,15}\s+(添加成员|加成员|删除成员|删成员|添加管理|添加管理员|加管理|加管理员|删除管理|删除管理员|删管理|删管理员|查|存|取|仓库成员|成员|查看成员|成员列表)(?:\s+.*)?$/.test(text)) {
      return `!${text}`
    }

    return text
  }

  isPrivateSource (source) {
    return String(source || '').includes('private') || String(source || '').includes('whisper')
  }

  splitMessage (message, maxLength) {
    const chunks = []
    let text = String(message ?? '')
    while (text.length > maxLength) {
      // 优先在空格或句读处断行，避免把英文单词、文件名（如 .hotreload-pull.lock）切成两半
      const window = text.slice(0, maxLength)
      let cut = window.lastIndexOf(' ')
      for (const mark of ['，', '。', '；', '、', '：', '！', '？']) {
        cut = Math.max(cut, window.lastIndexOf(mark) + 1)
      }
      if (cut < Math.floor(maxLength / 2)) cut = maxLength
      chunks.push(text.slice(0, cut))
      text = text.slice(cut).replace(/^\s+/, '')
    }
    chunks.push(text)
    return chunks
  }

  totalAmount (items) {
    return items.reduce((sum, item) => sum + item.amount, 0)
  }

  itemTypeCount (items) {
    return new Set((items || []).map(item => item.itemKey || item.itemId).filter(Boolean)).size
  }

  mergeItems (items) {
    const byKey = new Map()
    for (const item of items || []) {
      if (!item?.itemKey || !item.amount) continue
      const existing = byKey.get(item.itemKey)
      if (existing) {
        existing.amount += item.amount
        if (Number(item.coverageAmount || 0) > 0 || Number(existing.coverageAmount || 0) > 0) {
          existing.coverageAmount = Number(existing.coverageAmount || 0) + Number(item.coverageAmount || 0)
        }
      } else {
        byKey.set(item.itemKey, { ...item })
      }
    }
    return [...byKey.values()]
  }

  formatItemList (items) {
    if (!items.length) return '无'
    return items.map(item => `${this.formatItemNameWithCode(item)} x${item.amount}`).join('，')
  }

  formatDepositSummary (items) {
    const typeCount = this.itemTypeCount(items)
    return `${typeCount}种物品`
  }

  formatWithdrawSummary (items) {
    return `${this.itemTypeCount(items)}种物品，共${this.totalAmount(items)}个`
  }

  getStorageQuota (ownerUuid, scope = 'personal') {
    const quotaSlots = this.subscriptions
      ? this.subscriptions.getOwnerEntitlement(ownerUuid).quotaSlots
      : this.db.getQuotaSlots(ownerUuid, scope === 'custom'
        ? (this.config.storage?.defaultCustomWarehouseQuotaSlots || this.config.storage?.defaultQuotaSlots || 270)
        : (this.config.storage?.defaultQuotaSlots || 270))
    const rows = this.db.getOwnerBalances(ownerUuid)
    let usedSlots = 0
    let usedItems = 0

    for (const row of rows) {
      const stackSize = Math.max(1, this.catalog.getStackSize(row.itemId))
      usedSlots += Math.ceil(row.amount / stackSize)
      usedItems += row.amount
    }

    return { usedSlots, quotaSlots, usedItems }
  }
}

module.exports = CloudStoreService
