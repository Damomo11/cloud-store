'use strict'

const { randomUUID } = require('node:crypto')
const { craftReconciliationKeys } = require('./snapshots')
const { itemLabel, stationName } = require('./messages')
const CraftLedger = require('./ledger')
const { isPlainCraftInput } = require('./ingredients')
const { planToCraftCommand } = require('./index')
const { shortKey, traceStandalone } = require('../traceLog')
const { logLocalError } = require('../localErrorLog')

function merge (items) {
  const totals = new Map()
  for (const item of items || []) {
    if (!item?.itemKey || !Number.isSafeInteger(item.amount) || item.amount < 0) throw new Error('invalid craft inventory snapshot')
    if (!item.amount) continue
    const previous = totals.get(item.itemKey)
    const amount = (previous?.amount || 0) + item.amount
    if (!Number.isSafeInteger(amount)) throw new Error('invalid craft inventory snapshot total')
    totals.set(item.itemKey, { ...item, amount })
  }
  return [...totals.values()]
}

function mergeAllocations (items) {
  const totals = new Map()
  for (const item of items || []) {
    if (!item?.itemKey || !Number.isSafeInteger(item.amount) || item.amount <= 0) throw new Error('invalid craft withdrawal allocation')
    const identity = JSON.stringify([
      item.itemKey,
      String(item.withdrawMode || ''),
      String(item.sourceShulkerItemKey || ''),
      String(item.reservationItemKey || '')
    ])
    const previous = totals.get(identity)
    const amount = (previous?.amount || 0) + item.amount
    if (!Number.isSafeInteger(amount)) throw new Error('invalid craft withdrawal allocation total')
    const merged = { ...item, amount }
    if (item.withdrawMode === 'shulker_extract' && previous) {
      merged.sourceBoxCount = Math.max(Number(previous.sourceBoxCount || 0), Number(item.sourceBoxCount || 0))
      merged.reservationAmount = Math.max(Number(previous.reservationAmount || 0), Number(item.reservationAmount || 0))
    }
    totals.set(identity, merged)
  }
  return [...totals.values()]
}

function same (left, right) {
  const a = new Map(merge(left).map(item => [item.itemKey, item.amount]))
  const b = new Map(merge(right).map(item => [item.itemKey, item.amount]))
  return a.size === b.size && [...a].every(([key, amount]) => b.get(key) === amount)
}

function difference (left, right) {
  const remaining = new Map(merge(right).map(item => [item.itemKey, item.amount]))
  return merge(merge(left).map(item => ({
    ...item,
    amount: Math.max(0, item.amount - (remaining.get(item.itemKey) || 0))
  })).filter(item => item.amount > 0))
}

function assertWithdrawnInputs (actual, expected, withdrawal) {
  if (same(actual, expected)) return
  if (withdrawal?.missing?.some(item => item.inventoryFull && item.amount > 0)) {
    throw new Error('合成取料时机器人背包已满，本批原料未取齐。')
  }
  throw new Error('仓库原料取出失败或不足。')
}

function summarizePlanRejection (plan) {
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

function converted (before, consumed, produced) {
  const result = new Map(merge(before).map(item => [item.itemKey, { ...item }]))
  for (const item of consumed) {
    const previous = result.get(item.itemKey)
    if (!previous || previous.amount < item.amount) throw new Error('craft physical baseline lacks input')
    previous.amount -= item.amount
    if (!previous.amount) result.delete(item.itemKey)
  }
  return merge([...result.values(), ...produced])
}

function scaledProducedItems (values, totalTriggers, completedTriggers) {
  if (!Number.isSafeInteger(totalTriggers) || totalTriggers <= 0 ||
    !Number.isSafeInteger(completedTriggers) || completedTriggers < 0 || completedTriggers > totalTriggers) return null
  const result = []
  for (const value of values || []) {
    if (!value?.itemKey || !value.itemId || !Number.isSafeInteger(value.amount) || value.amount <= 0 || value.amount % totalTriggers !== 0) return null
    const amount = (value.amount / totalTriggers) * completedTriggers
    if (amount > 0) result.push({ ...value, amount })
  }
  return result
}

// Input variants are allocated by concrete itemKey, so their counts do not
// necessarily divide evenly across a batch. Derive gross consumption from the
// observed inventory equation instead of inventing a proportional split.
function deriveObservedConsumption (before, observed, produced, expectedConsumed, totalTriggers, completedTriggers) {
  if (!Number.isSafeInteger(totalTriggers) || totalTriggers <= 0 ||
    !Number.isSafeInteger(completedTriggers) || completedTriggers < 0 || completedTriggers > totalTriggers) return null
  const beforeByKey = new Map(merge(before).map(item => [item.itemKey, item]))
  const observedByKey = new Map(merge(observed).map(item => [item.itemKey, item]))
  const producedByKey = new Map(merge(produced).map(item => [item.itemKey, item]))
  const expectedByKey = new Map(merge(expectedConsumed).map(item => [item.itemKey, item]))
  const consumed = []
  const keys = new Set([...beforeByKey.keys(), ...observedByKey.keys(), ...producedByKey.keys()])
  for (const itemKey of keys) {
    const baseline = beforeByKey.get(itemKey)
    const output = producedByKey.get(itemKey)
    const current = observedByKey.get(itemKey)
    const amount = (baseline?.amount || 0) + (output?.amount || 0) - (current?.amount || 0)
    if (!Number.isSafeInteger(amount) || amount < 0) return null
    if (!amount) continue
    const expected = expectedByKey.get(itemKey)
    if (!baseline || !expected || amount > baseline.amount || amount > expected.amount ||
      (expected.itemId && baseline.itemId && expected.itemId !== baseline.itemId)) return null
    consumed.push({ ...baseline, amount })
  }

  const expectedById = new Map()
  for (const item of expectedConsumed || []) {
    if (!item?.itemKey || !item.itemId || !Number.isSafeInteger(item.amount) || item.amount <= 0) return null
    const total = (expectedById.get(item.itemId) || 0) + item.amount
    if (!Number.isSafeInteger(total)) return null
    expectedById.set(item.itemId, total)
  }
  const consumedById = new Map()
  for (const item of consumed) {
    const total = (consumedById.get(item.itemId) || 0) + item.amount
    if (!Number.isSafeInteger(total)) return null
    consumedById.set(item.itemId, total)
  }
  for (const [itemId, total] of expectedById) {
    if (total % totalTriggers !== 0 || (consumedById.get(itemId) || 0) !== (total / totalTriggers) * completedTriggers) return null
  }
  for (const itemId of consumedById.keys()) if (!expectedById.has(itemId)) return null
  return consumed
}

// 合成失败自动恢复的兜底时限：断线后底层网络调用可能不再返回，与其无限
// 挂住合成任务（死亡钩子也在等它 drain），不如放弃本轮，把恢复记录留给
// 重连/spawn 钩子或人工。放弃后后台的 recover 若最终跑完，同样是一笔经
// 对账核对的状态落库，没有账目风险。
const AUTO_RECOVER_TIMEOUT_MS = 120000
const INTERRUPTION_SETTLEMENT_TIMEOUT_MS = 30000
// 恢复对账失败后的自愈重试次数与间隔：单次失败（服务器包竞速、卡顿窗口读数漂移
// 等）不应把全库锁到人工介入；重试无果才降级为记异常销账（settleRecoveryDiff）。
const RECOVER_RETRY_ATTEMPTS = 3
const RECOVER_RETRY_DELAY_MS = 500

function sleep (ms) { return new Promise(resolve => setTimeout(resolve, ms)) }

function awaitClickWithAbort (clickPromise, signals, timeoutMs, timeoutMessage) {
  const activeSignals = (signals || []).filter(Boolean)
  for (const signal of activeSignals) {
    if (signal.aborted) return Promise.reject(signal.reason || new Error('合成操作已取消'))
  }
  const safeClick = Promise.resolve(clickPromise)
  safeClick.catch(() => {})
  return new Promise((resolve, reject) => {
    let settled = false
    const cleanups = []
    const finish = fn => value => {
      if (settled) return
      settled = true
      for (const cleanup of cleanups) cleanup()
      fn(value)
    }
    const timer = setTimeout(finish(reject), timeoutMs, new Error(timeoutMessage))
    // Keep the timeout alive until this awaited click resolves, even after a disconnect.
    cleanups.push(() => clearTimeout(timer))
    for (const signal of activeSignals) {
      const onAbort = () => finish(reject)(signal.reason || new Error('合成操作已取消'))
      signal.addEventListener('abort', onAbort, { once: true })
      cleanups.push(() => signal.removeEventListener('abort', onAbort))
    }
    safeClick.then(finish(resolve), finish(reject))
  })
}

class CraftController {
  constructor ({ bot, db, catalog, config, warehouse, executor, botId, ledger, validateOwner, quota, debugCraft = () => {} }) {
    Object.assign(this, { bot, db, catalog, config, warehouse, executor, botId, validateOwner, quota, debugCraft })
    this.ledger = ledger || new CraftLedger(db)
    this.active = null
  }

  debug (event, details = {}) {
    try { this.debugCraft(event, details) } catch { /* Diagnostics must not change craft behavior. */ }
  }

  async measurePhase (phase, details, action) {
    this.debug('controller.phase_start', { ...details, phase })
    const startedAt = new Date().toISOString()
    const started = performance.now()
    let outcome = 'error'
    try {
      const result = await action()
      outcome = 'ok'
      this.debug('controller.phase_complete', { ...details, phase, elapsedMs: performance.now() - started })
      return result
    } catch (cause) {
      this.debug('controller.phase_failure', {
        ...details, phase, elapsedMs: performance.now() - started, message: cause?.message || String(cause),
        ...(cause?.targetChestReconciled ? { targetChestReconciled: true } : {}),
        ...(cause?.recoveryChestDiff ? {
          recoveryChestDiff: {
            chestId: cause.recoveryChestDiff.chestId,
            chest: cause.recoveryChestDiff.chest || null,
            missing: this.summarizeItems(Array.isArray(cause.recoveryChestDiff.missing) ? cause.recoveryChestDiff.missing : []),
            extra: this.summarizeItems(Array.isArray(cause.recoveryChestDiff.extra) ? cause.recoveryChestDiff.extra : []),
            addedToMomo: this.summarizeItems(Array.isArray(cause.recoveryChestDiff.addedToMomo) ? cause.recoveryChestDiff.addedToMomo : []),
            removedFromMomo: this.summarizeItems(Array.isArray(cause.recoveryChestDiff.removedFromMomo) ? cause.recoveryChestDiff.removedFromMomo : []),
            unresolved: this.summarizeItems(Array.isArray(cause.recoveryChestDiff.unresolved) ? cause.recoveryChestDiff.unresolved : [])
          }
        } : {}),
        ...(cause?.containerSnapshot ? { containerSnapshot: cause.containerSnapshot } : {})
      })
      throw cause
    } finally {
      traceStandalone('craft', phase, 'phase_timing', {
        ...details, bot: this.botId, startedAt, durationMs: Math.round(performance.now() - started), outcome
      })
    }
  }

  summarizeItems (items) {
    return (items || []).map(item => ({
      itemId: item.itemId,
      amount: item.amount,
      fingerprint: shortKey(item.itemKey)
    }))
  }

  summarizeAmounts (items) {
    return (items || []).map(item => [item.itemId, item.amount]).sort((a, b) => a[0].localeCompare(b[0]))
  }

  inventory () { return merge(this.catalog.aggregatePrismarineItems(this.bot.inventory.items())) }
  isBusy () { return Boolean(this.active) }
  cancel (reason = '合成已取消') {
    const error = reason instanceof Error ? reason : new Error(String(reason))
    error.cancelled = true
    this.active?.abort.abort(error)
    this.executor?.cancel(error)
  }

  hasInventoryResidue () {
    return Boolean(this.inventory().length || this.bot.currentWindow || this.bot.inventory.selectedItem ||
      this.bot.inventory.slots?.slice(0, 5).some(Boolean))
  }

  targetChestReconciliation (error) {
    const diff = error?.recoveryChestDiff
    if (!error?.targetChestReconciled || !diff || typeof diff !== 'object' ||
      typeof diff.chestId !== 'string' || !diff.chestId ||
      !['missing', 'extra', 'addedToMomo', 'removedFromMomo', 'unresolved'].every(key => Array.isArray(diff[key]))) {
      return null
    }
    return diff
  }

  canFinishAfterTargetChestReconciliation (operation, error) {
    return Boolean(this.targetChestReconciliation(error) &&
      operation?.botId === this.botId && !['completed', 'complete', 'failed'].includes(operation?.state) &&
      operation?.phase === 'withdrawing' && operation.data?.pending === null &&
      !operation.data?.held?.length && !this.hasInventoryResidue())
  }

  finishAfterTargetChestReconciliation (operation, error) {
    const diff = this.targetChestReconciliation(error)
    if (!diff) throw new Error('目标木桶定点对账收尾缺少完整证据。')
    const failed = this.ledger.finish(operation.id, 'failed',
      `${error.message}；目标木桶已定点对账，本次原料未取出，预留已释放。`)
    this.debug('controller.target_chest_reconciled_terminal', {
      operationId: operation.id,
      chestId: diff.chestId,
      chest: diff.chest || null,
      missing: this.summarizeItems(diff.missing),
      extra: this.summarizeItems(diff.extra),
      addedToMomo: this.summarizeItems(diff.addedToMomo),
      removedFromMomo: this.summarizeItems(diff.removedFromMomo),
      unresolved: this.summarizeItems(diff.unresolved),
      reservationReleased: this.ledger.listCraftReservations(operation.id).length === 0,
      decision: '目标桶槽位与账目已在同一事务内对账，当前订单安全失败并立即释放预留'
    })
    return failed
  }

  residueDescription () {
    const parts = []
    const backpack = this.inventory()
    if (backpack.length) {
      parts.push(`背包 ${backpack.map(item => `${itemLabel(this.catalog, item)}×${item.amount}`).join('、')}`)
    }
    if (this.bot.currentWindow) parts.push(`窗口 ${stationName(this.bot.currentWindow.type)}`)
    if (this.bot.inventory.selectedItem) {
      const cursor = this.catalog.fromPrismarineItem(this.bot.inventory.selectedItem)
      parts.push(`光标 ${itemLabel(this.catalog, cursor)}`)
    }
    const grid = this.bot.inventory.slots?.slice(0, 5)
    if (Array.isArray(grid)) {
      for (const [slot, value] of grid.entries()) {
        if (!value) continue
        const item = this.catalog.fromPrismarineItem(value)
        parts.push(`合成格${slot} ${itemLabel(this.catalog, item)}×${value.count}`)
      }
    }
    return parts.join('；') || '未知残留'
  }

  // Recovery self-heal: an interrupted bot.craft() may leave the cursor holding
  // a picked-up stack or a mid-click window open. Closing the window returns
  // grid items to the server-side inventory; parking the cursor merges it back
  // into backpack slots. Both moves relocate existing items without creating or
  // destroying any, so the operation's physicalTotals baseline stays valid.
  async settleResidue (check = () => {}) {
    check()
    if (this.bot.currentWindow) {
      try { this.bot.closeWindow(this.bot.currentWindow) } catch {}
      await new Promise(resolve => setTimeout(resolve, 150))
      check()
    }
    const selectedItem = this.bot.inventory.selectedItem
    if (!selectedItem) return
    const cursor = this.catalog.fromPrismarineItem(selectedItem)
    const slots = this.bot.inventory.slots
    if (!Array.isArray(slots)) throw new Error(`无法自愈光标残留：${itemLabel(this.catalog, cursor)}（背包槽位数据不可用）。`)
    let target = -1
    for (let slot = 9; slot < 45; slot++) {
      const value = slots[slot]
      if (value && value.count < value.stackSize && this.catalog.fromPrismarineItem(value).itemKey === cursor.itemKey) { target = slot; break }
    }
    if (target < 0) {
      for (let slot = 9; slot < 45; slot++) {
        if (!slots[slot]) { target = slot; break }
      }
    }
    if (target < 0) {
      const error = new Error(`无法自愈光标残留：${itemLabel(this.catalog, cursor)}（背包没有可合并或空置的槽位）。`)
      error.cursorParkingBlocked = true
      throw error
    }
    check()
    const timeoutMs = Math.max(1000, Number(this.config?.craft?.confirmTimeoutMs || 15000))
    await awaitClickWithAbort(
      this.bot.clickWindow(target, 0, 0),
      [this.active?.abort?.signal, this.warehouse?.connectionAbortController?.signal],
      timeoutMs,
      `光标残留归位超时（槽位 ${target}）。`
    )
    check()
  }

  // settle 管得到的是窗口和光标。没有窗口可关、光标也空着时，本地缓存里还可能留着上次
  // 快捷拆盒带来的合成格幻影：先让服务器重发完整玩家菜单覆盖本地视图再判断。服务器
  // 确认已清空就照常开工；服务器仍报有物品才当真残留拦下，不替它清本地格子。
  async settleStaleMenu (check = () => {}) {
    check()
    if (!this.bot.inventory.slots?.slice(0, 5).some(Boolean)) return
    await this.executor?.prepareInputs?.(check,
      `开工前向服务器重读背包菜单，仍未确认窗口、光标及合成格已清空（${this.residueDescription()}）；需要人工核对。`)
  }

  // 非背包区域全清理：窗口、光标、2×2 合成格里的物品收回背包。执行器支持服务端确认时
  // 先向服务器重读菜单，只搬服务器确认存在的物品；否则沿用本地自愈（关窗 + 光标归位）。
  // 返回 { collected, blocked }：blocked 表示背包放不下、仍有物品留在原地，调用方先回存
  // 背包后再调一次。
  async collectNonBackpackResidue (check = () => {}) {
    check()
    const executor = this.executor
    if (typeof executor?.collectNonBackpackResidue === 'function' && executor.supportsConfirmedClicks?.()) {
      return executor.collectNonBackpackResidue(check)
    }
    let blocked = false
    try {
      await this.settleResidue(check)
    } catch (error) {
      if (!error.cursorParkingBlocked) throw error
      blocked = true
    }
    blocked ||= Boolean(this.bot.inventory.selectedItem || this.bot.inventory.slots?.slice(1, 5).some(Boolean))
    return { collected: [], blocked }
  }

  // 恢复前可能遗留容器弹窗、光标或 2×2 合成格状态（包含重启/开桶/1.21+
  // set_player_inventory 错位写入 slots[0..4] 的幻影，以及中断残留的真实物品）。
  // 只开目标木桶只会刷新 36 格主背包，不会刷新 slots[0..4]；若执行器支持服务端
  // 确认点击，则先向服务端重读玩家菜单并安全收拢窗口/光标/合成格残留。
  async assertSettledResidue (check) {
    if (typeof this.executor?.collectNonBackpackResidue === 'function' && this.executor.supportsConfirmedClicks?.()) {
      const settled = await this.collectNonBackpackResidue(check)
      if (settled?.blocked || this.bot.currentWindow || this.bot.inventory.selectedItem ||
        this.bot.inventory.slots?.slice(0, 5).some(Boolean)) {
        throw new Error(`自愈后仍存在光标/窗口/合成格残留：${this.residueDescription()}；需要人工核对。`)
      }
      return
    }
    await this.settleResidue(check)
    if (this.bot.currentWindow || this.bot.inventory.selectedItem) {
      throw new Error(`自愈后仍存在光标/窗口残留：${this.residueDescription()}；需要人工核对。`)
    }
  }

  assertCleanInventory () {
    // 报错带具体残留描述：笼统的"背包、窗口、光标或合成格"排查不了，
    // 玩家/维护需要知道到底卡了什么才能处理。
    if (this.hasInventoryResidue()) throw new Error(`需先处理机器人背包、窗口、光标或合成格残留物品。当前残留：${this.residueDescription()}`)
  }

  availableItems (ownerUuid) {
    const rows = typeof this.ledger.getCraftAvailableRows === 'function'
      ? this.ledger.getCraftAvailableRows(ownerUuid)
      : this.ledger.getCraftAvailableItems(ownerUuid)
    return rows.filter(isPlainCraftInput)
  }
  availableStock (ownerUuid) {
    const totals = {}
    for (const item of this.availableItems(ownerUuid)) {
      const name = item.itemId.replace(/^minecraft:/, '')
      totals[name] = (totals[name] || 0) + item.amount
    }
    return totals
  }

  allocate (uses, rows) {
    const pool = rows.filter(isPlainCraftInput).map(item => ({ ...item }))
    const allocations = []
    for (const use of uses) {
      let remaining = use.quantity
      for (const row of pool) {
        if (row.itemId !== `minecraft:${use.name}` || !row.amount || !remaining) continue
        const amount = Math.min(row.amount, remaining)
        const allocation = { ...row, amount }
        if (row.withdrawMode === 'shulker_extract') {
          const perBox = Number(row.sourceContainedAmountPerBox)
          if (!Number.isSafeInteger(perBox) || perBox <= 0) {
            throw new Error(`潜影盒内容数量无效：${itemLabel(this.catalog, row.sourceShulkerItemId || row.sourceShulkerItemKey || row.itemId || row.itemKey)}`)
          }
          const sourceBoxCount = Math.ceil(amount / perBox)
          if (Number.isSafeInteger(row.sourceBoxesAvailable) &&
              sourceBoxCount > Number(row.sourceBoxesAvailable)) {
            throw new Error(`潜影盒源盒数量不足：${itemLabel(this.catalog, row.sourceShulkerItemId || row.sourceShulkerItemKey || row.itemId || row.itemKey)}`)
          }
          allocation.sourceBoxCount = sourceBoxCount
          allocation.reservationItemKey = row.sourceShulkerItemKey
          allocation.reservationAmount = sourceBoxCount
        }
        allocations.push(allocation)
        row.amount -= amount
        remaining -= amount
      }
      if (remaining) throw new Error(`仓库原料不足或已被预留：${itemLabel(this.catalog, use.name)} ×${remaining}`)
    }
    return mergeAllocations(allocations)
  }

  batchInputUses (step, triggers) {
    const totals = new Map()
    for (const input of step.inputs || []) {
      const name = String(input.names?.[0] || '')
      const quantity = Number(input.count) * Number(triggers)
      if (!name || !Number.isSafeInteger(quantity) || quantity <= 0) throw new Error('合成配方原料数量无效。')
      totals.set(name, Number(totals.get(name) || 0) + quantity)
    }
    return [...totals.entries()].map(([name, quantity]) => ({ name, quantity }))
  }

  stopReturnedCraft (operation, reason) {
    if (operation.phase !== 'ready' || operation.data.pendingReturnChestId != null || operation.data.returning) {
      throw new Error('原合成仍待核对回仓。')
    }
    this.assertCleanInventory()
    this.ledger.finish(operation.id, 'failed', reason)
    throw Object.assign(new Error(reason), { craftSettled: true, groupPart: Boolean(operation.data.groupPart) })
  }

  // Orders reserved by older versions can still own a custom item under a
  // vanilla ID. Only substitute the deficit of the unfinished step, after
  // recovery has proved all physical returns and before a new withdrawal.
  inputsForStep (operation, step, remaining) {
    const rows = this.ledger.getReservedCraftRows(operation)
    const plain = rows.filter(isPlainCraftInput)
    if (plain.length === rows.length) return { operation, rows }
    const released = []
    const needs = []
    for (const use of this.batchInputUses(step, remaining)) {
      const id = 'minecraft:' + use.name
      let gap = use.quantity - plain.reduce((sum, row) => sum + (row.itemId === id ? row.amount : 0), 0)
      if (gap <= 0) continue
      const invalid = rows.filter(row => row.itemId === id && !isPlainCraftInput(row))
      if (!invalid.length) continue
      needs.push({ name: use.name, quantity: gap })
      for (const row of invalid) {
        if (!gap) break
        const amount = Math.min(row.amount, gap)
        released.push({ ...row, amount })
        gap -= amount
      }
    }
    if (!needs.length) return { operation, rows: plain }
    const available = this.availableItems(operation.owner.uuid)
    for (const use of needs) {
      const shortage = use.quantity - available.reduce((sum, row) => sum + (row.itemId === 'minecraft:' + use.name ? row.amount : 0), 0)
      if (shortage > 0) this.stopReturnedCraft(operation, `已核实回仓，排除自定义物品后缺普通原料 ${itemLabel(this.catalog, use.name)} ×${shortage}，请补货。`)
    }
    const replacements = this.allocate(needs, available)
    operation = this.ledger.replaceCraftInputs(operation.id, released, replacements)
    this.debug('controller.replaced_ingredients', { operationId: operation.id, needs })
    return { operation, rows: this.ledger.getReservedCraftRows(operation).filter(isPlainCraftInput) }
  }

  unusedReservedRows (operation) {
    const remaining = new Map()
    for (const item of this.inventory()) remaining.set(item.itemKey, Number(item.amount || 0))
    return this.ledger.getReservedCraftRows(operation).map(item => {
      const used = Math.min(item.amount, Number(remaining.get(item.itemKey) || 0))
      if (used > 0) remaining.set(item.itemKey, Number(remaining.get(item.itemKey) || 0) - used)
      return { ...item, amount: item.amount - used }
    }).filter(item => item.amount > 0)
  }

  async withdrawBatchInputs (operation, step, triggers, check, resumed = false) {
    let current = operation
    const uses = this.batchInputUses(step, triggers)
    const allAllocations = this.allocate(uses, this.unusedReservedRows(current))
    const sourceAllocationCounts = new Map()
    for (const allocation of allAllocations) {
      if (!allocation.sourceShulkerItemKey) continue
      const key = allocation.sourceShulkerItemKey
      sourceAllocationCounts.set(key, Number(sourceAllocationCounts.get(key) || 0) + 1)
    }
    const sequentialSources = [...sourceAllocationCounts.values()].some(count => count > 1)
    const inputs = []
    const withdrawn = []
    const missing = []
    const withdraw = async allocations => {
      check()
      this.debug('controller.withdraw_requirement', {
        operationId: current.id,
        item: sequentialSources ? allocations[0].itemId : 'batch',
        amount: allocations.reduce((sum, item) => sum + item.amount, 0),
        allocations: allocations.map(item => ({
          ...this.summarizeItems([item])[0],
          sourceKey: item.sourceShulkerItemKey ? shortKey(item.sourceShulkerItemKey) : null,
          sourceBoxes: Number(item.sourceBoxCount || 0)
        })),
        resumed
      })
      const result = await this.warehouse.withdrawAllocationsLocked(allocations, {
        requireServerEvidence: true,
        craftBatch: true,
        operationId: current.id,
        prepareInputs: () => this.executor.prepareInputs?.(check)
      })
      inputs.push(...allocations)
      withdrawn.push(...(result.withdrawn || []))
      missing.push(...(result.missing || []))
      current = this.ledger.get(current.id) || current
      current = this.ledger.checkpoint(current.id, current.phase, { ...current.data, held: this.inventory() })
      return result
    }

    if (!sequentialSources) {
      await withdraw(allAllocations)
    } else {
      let blocked = false
      for (const use of uses) {
        let remaining = use.quantity
        while (remaining > 0 && !blocked) {
          const allocation = this.allocate(
            [{ name: use.name, quantity: remaining }],
            this.unusedReservedRows(current)
          )[0]
          if (!allocation) throw new Error(`仓库原料不足或已被预留：${itemLabel(this.catalog, use.name)} ×${remaining}`)
          const result = await withdraw([allocation])
          remaining -= allocation.amount
          blocked = (result.missing || []).some(item => Number(item.amount || 0) > 0)
        }
        if (blocked) break
      }
    }
    return {
      operation: current,
      inputs: mergeAllocations(inputs),
      withdrawal: { withdrawn, missing }
    }
  }

  physicalTotals () {
    // Physical rows, peer movements and their ledger pair share one DB view.
    if (this.db.db?.inTransaction === false && typeof this.db.transaction === 'function') {
      const startedAt = new Date().toISOString()
      const started = performance.now()
      let outcome = 'error'
      try {
        const totals = this.db.transaction(() => CraftController.prototype.physicalTotals.call(this))
        outcome = 'ok'
        return totals
      } finally {
        traceStandalone('craft', 'inventory_snapshot', 'phase_timing', {
          bot: this.botId, operationId: this.active?.operationId,
          startedAt, durationMs: Math.round(performance.now() - started), outcome
        })
      }
    }
    // Aggregate registered storage by exact identity before loading metadata.
    // Read afresh at each checkpoint; recovery must never use cached amounts.
    const slots = typeof this.db.db?.prepare === 'function'
      ? this.db.db.prepare(`
          SELECT totals.itemKey, totals.amount, totals.invalid, i.item_id AS itemId,
                 i.display_name AS displayName, i.nbt_json AS nbtJson, i.meta_json AS metaJson
          FROM (
            SELECT cs.item_key AS itemKey, SUM(cs.amount) AS amount,
                   MAX(typeof(cs.amount) <> 'integer' OR cs.amount > 9007199254740991) AS invalid
            FROM chest_slots cs JOIN chests c ON c.chest_id = cs.chest_id
            WHERE cs.amount > 0 GROUP BY cs.item_key
          ) totals LEFT JOIN items i ON i.item_key = totals.itemKey
        `).all().map(({ invalid, ...row }) => {
          if (invalid) throw new Error('invalid craft inventory snapshot')
          return row
        })
      : this.db.listChestSlots().filter(row => Number(row.amount) > 0).map(row => ({
          ...this.db.getItemByKey(row.itemKey), itemKey: row.itemKey, amount: Number(row.amount)
        }))
    const totals = merge([...slots, ...this.inventory()])
    if (this.db.peerStorageMovements) Object.defineProperty(totals, 'peerMoves', { value: this.db.peerStorageMovements(this.botId) })
    if (this.db.getLedgerTotals) Object.defineProperty(totals, 'ledgerTotals', { value: this.db.getLedgerTotals() })
    return totals
  }

  recoveryItemKeys (operation) {
    return craftReconciliationKeys({
      data: operation.data, reservations: operation.reservations,
      reserved: this.ledger.listCraftReservations?.(operation.id), observed: this.inventory(),
      itemsById: id => this.db.getItemsByItemId?.(id)
    })
  }

  sameRecoveryTotals (operation, left, right, peers = right.peerMoves ?? operation.data.physicalPeerMoves) {
    const keys = this.recoveryItemKeys(operation)
    const actual = new Map(left.map(item => [item.itemKey, item.amount]))
    const expected = new Map(right.map(item => [item.itemKey, item.amount]))
    for (const key of keys) {
      const foreign = left.peerMoves && peers ? (left.peerMoves[key] || 0) - (peers[key] || 0) : 0
      if ((actual.get(key) || 0) !== (expected.get(key) || 0) + foreign) return false
    }
    return true
  }

  checkQuota (owner, plan, preparedAllocations = null) {
    const quota = this.quota?.(owner)
    if (this.quota && (!Number.isSafeInteger(quota?.quotaSlots) || quota.quotaSlots < 0)) throw new Error('仓库额度配置无效。')
    const Item = require('prismarine-item')(this.catalog.mcData)
    const amount = new Map(this.db.getOwnerBalances(owner.uuid).map(row => [row.itemKey, { ...row }]))
    // Simulate the same concrete reservations and item-key order used at runtime.
    // A final-only estimate misses peaks while some inputs still occupy slots.
    const allocations = preparedAllocations || this.allocate(plan.inventoryUses, this.availableItems(owner.uuid))
    const reserved = new Map(merge(allocations).map(row => [row.itemKey, { ...row, withdrawMode: undefined }]))
    const loose = new Map(merge(allocations.filter(row => row.withdrawMode !== 'shulker_extract')).map(row => [row.itemKey, row.amount]))
    const checkSpace = () => {
      const used = [...amount.values()].reduce((sum, item) => sum + Math.ceil(item.amount / Math.max(1, this.catalog.getStackSize(item.itemId))), 0)
      if (quota && used > quota.quotaSlots) throw new Error(`合成过程中的仓库占用超出额度（${used}/${quota.quotaSlots} 槽）。`)
    }
    for (const step of plan.craftSteps) {
      // Batch granularity mirrors execution: each batch deducts its full input
      // set at once, then credits outputs after the batch's triggers complete.
      for (let start = 0; start < step.times;) {
        const remaining = step.times - start
        const pool = [...reserved.values()].filter(item => item.amount > 0).sort((a, b) => a.itemKey.localeCompare(b.itemKey))
        const triggers = Math.min(this.maxTriggersPerBatch(step, pool, remaining), remaining)
        const inputs = this.allocate(step.inputs.map(input => ({ name: input.names[0], quantity: input.count * triggers })), pool)
        for (const input of inputs) {
          const fromLoose = Math.min(loose.get(input.itemKey) || 0, input.amount)
          loose.set(input.itemKey, (loose.get(input.itemKey) || 0) - fromLoose)
          const extracted = input.amount - fromLoose
          const previous = amount.get(input.itemKey)
          amount.set(input.itemKey, { ...input, amount: (previous?.amount || 0) + extracted })
        }
        // Extraction briefly adds loose balances while the source shell remains.
        checkSpace()
        for (const input of inputs) {
          amount.get(input.itemKey).amount -= input.amount
          reserved.get(input.itemKey).amount -= input.amount
        }
        for (const output of step.outputs?.length ? step.outputs : [step.result]) {
          const resolved = this.catalog.resolveName(output.name)
          const item = this.catalog.fromPrismarineItem(new Item(resolved.type, output.count * triggers, output.metadata))
          for (const pool of [amount, reserved]) {
            const previous = pool.get(item.itemKey)
            pool.set(item.itemKey, { ...item, amount: (previous?.amount || 0) + output.count * triggers })
          }
          loose.set(item.itemKey, (loose.get(item.itemKey) || 0) + output.count * triggers)
        }
        checkSpace()
        start += triggers
      }
    }
  }

  batchBudget (step, sourceRows, limit = 64) {
    const inventorySlots = 36
    const reserveSlots = 1
    const maxUsedSlots = inventorySlots - reserveSlots
    const inputTotals = new Map()
    let gridStackLimit = 64
    for (const input of step.inputs || []) {
      const resolved = this.catalog.resolveName(input.names[0])
      const itemId = `minecraft:${resolved.name}`
      const stackSize = Math.max(1, this.catalog.getStackSize(itemId))
      inputTotals.set(itemId, (inputTotals.get(itemId) || 0) + input.count)
      gridStackLimit = Math.min(gridStackLimit, stackSize)
    }

    const requirements = [...inputTotals].map(([itemId, count]) => ({
      name: itemId.replace(/^minecraft:/, ''),
      itemId,
      count
    }))
    const requestedLimit = Math.max(1, Math.floor(Number(limit) || 1))
    const pool = (sourceRows || requirements.map(input => ({
      ...this.catalog.fromItemIdAmount(input.itemId, input.count * requestedLimit),
      amount: input.count * requestedLimit
    }))).filter(item => item.amount > 0 && isPlainCraftInput(item)).sort((a, b) => a.itemKey.localeCompare(b.itemKey))
    const availableByItemId = new Map()
    for (const item of pool) availableByItemId.set(item.itemId, (availableByItemId.get(item.itemId) || 0) + item.amount)
    let supplyLimit = requestedLimit
    for (const input of requirements) {
      const stackSize = Math.max(1, this.catalog.getStackSize(input.itemId))
      supplyLimit = Math.min(
        supplyLimit,
        Math.floor((availableByItemId.get(input.itemId) || 0) / input.count),
        Math.floor((maxUsedSlots * stackSize) / input.count)
      )
    }

    const outputPerTrigger = new Map()
    const Item = require('prismarine-item')(this.catalog.mcData)
    for (const output of step.outputs?.length ? step.outputs : [step.result]) {
      const resolved = this.catalog.resolveName(output.name)
      const item = this.catalog.fromPrismarineItem(new Item(resolved.type, output.count, output.metadata))
      const previous = outputPerTrigger.get(item.itemKey)
      outputPerTrigger.set(item.itemKey, { ...item, amount: (previous?.amount || 0) + output.count })
      const stackSize = Math.max(1, this.catalog.getStackSize(item.itemId))
      supplyLimit = Math.min(supplyLimit, Math.floor((maxUsedSlots * stackSize) / (outputPerTrigger.get(item.itemKey).amount)))
    }

    const layoutSlots = entries => {
      const slots = Array(inventorySlots).fill(null)
      for (const entry of entries) {
        const stackSize = Math.max(1, this.catalog.getStackSize(entry.itemId))
        const key = entry.itemKey || `${entry.itemId}|${entry.metadata ?? ''}`
        let remaining = entry.amount
        for (let slot = 0; slot < maxUsedSlots && remaining > 0; slot++) {
          const occupied = slots[slot]
          if (!occupied || occupied.key !== key || occupied.amount >= stackSize) continue
          const moved = Math.min(stackSize - occupied.amount, remaining)
          occupied.amount += moved
          remaining -= moved
        }
        while (remaining > 0) {
          const slot = slots.findIndex((occupied, index) => index < maxUsedSlots && !occupied)
          if (slot < 0) return null
          const moved = Math.min(stackSize, remaining)
          slots[slot] = { key, itemId: entry.itemId, amount: moved }
          remaining -= moved
        }
      }
      return slots.filter(Boolean).length
    }

    for (let triggers = supplyLimit; triggers >= 1; triggers--) {
      let allocatedInputs
      try {
        allocatedInputs = this.allocate(requirements.map(input => ({ name: input.name, quantity: input.count * triggers })), pool)
      } catch { continue }
      const inputSlots = layoutSlots(allocatedInputs)
      // Different source boxes can yield the same stack identity. Once in the
      // backpack their amounts add; source metadata remains on allocations.
      const remainingInputs = new Map(merge(allocatedInputs).map(item => [item.itemKey, { ...item }]))
      const produced = new Map()
      let usedSlots = inputSlots
      let fits = inputSlots !== null

      // The grid holds at most one stack per recipe cell. Simulate complete
      // grid waves, releasing confirmed inputs before reserving their outputs.
      for (let completed = 0; fits && completed < triggers;) {
        const wave = Math.min(gridStackLimit, triggers - completed)
        for (const input of requirements) {
          let needed = input.count * wave
          for (const item of allocatedInputs) {
            if (item.itemId !== input.itemId || needed <= 0) continue
            const remaining = remainingInputs.get(item.itemKey)
            if (!remaining?.amount) continue
            const consumed = Math.min(needed, remaining.amount)
            remaining.amount -= consumed
            needed -= consumed
            if (!remaining.amount) remainingInputs.delete(item.itemKey)
          }
          if (needed) {
            fits = false
            break
          }
        }
        if (!fits) break

        const afterPlacement = layoutSlots([...remainingInputs.values(), ...produced.values()])
        if (afterPlacement === null) {
          fits = false
          break
        }
        usedSlots = Math.max(usedSlots, afterPlacement)

        for (const output of outputPerTrigger.values()) {
          const previous = produced.get(output.itemKey)
          produced.set(output.itemKey, { ...output, amount: (previous?.amount || 0) + output.amount * wave })
        }
        const afterOutput = layoutSlots([...remainingInputs.values(), ...produced.values()])
        if (afterOutput === null) {
          fits = false
          break
        }
        usedSlots = Math.max(usedSlots, afterOutput)
        completed += wave
      }

      const outputSlots = layoutSlots([...produced.values()])
      if (!fits || outputSlots === null) continue
      if (usedSlots <= maxUsedSlots) {
        return {
          triggers,
          inputSlots,
          outputSlots,
          usedSlots,
          reserveSlots,
          freeSlots: inventorySlots - usedSlots - reserveSlots,
          gridStackLimit
        }
      }
    }

    return { triggers: 0, inputSlots: 0, outputSlots: 0, usedSlots: 0, reserveSlots, freeSlots: maxUsedSlots, gridStackLimit }
  }

  maxTriggersPerBatch (step, sourceRows, limit) {
    const budget = this.batchBudget(step, sourceRows, limit)
    if (budget.triggers < 1) {
      if (sourceRows) {
        for (const input of this.batchInputUses(step, 1)) {
          const available = sourceRows.reduce((sum, row) =>
            row.itemId === 'minecraft:' + input.name && isPlainCraftInput(row) ? sum + row.amount : sum, 0)
          if (available < input.quantity) {
            throw new Error(`合成 ${itemLabel(this.catalog, step.result.name)} 原料不足：本步至少需要 ${itemLabel(this.catalog, input.name)} ×${input.quantity}，当前可用 ${available}。`)
          }
        }
      }
    throw new Error('无法在保留 1 个保险槽位时装入单次合成材料和产物。')
    }
    return budget.triggers
  }

  async run (request, { settleOnInterruption = false } = {}) {
    if (this.active) throw new Error('合成任务尚未结束。')
    const requestStartedAt = performance.now()
    const id = request.part?.id || `craft:${randomUUID()}`
    this.debug('controller.request_start', {
      target: { name: request.item, quantity: request.quantity },
      ownerScope: request.owner?.scope || null
    })
    // Settle old journals before taking the new order’s warehouse lock.
    if (this.ledger.pending(this.botId).length) {
      if (settleOnInterruption) await this.settleInterrupted()
      else {
        this.debug('controller.pending_recovery_start', { pendingCount: this.ledger.pending(this.botId).length })
        const recovered = await this.recover()
        this.debug('controller.pending_recovery_complete', { status: recovered.status, operationId: recovered.operationId || null })
        if (this.ledger.pending(this.botId).length) throw new Error('本机器人存在未恢复的合成任务，请先执行 !合成恢复。')
      }
    }
    const abort = new AbortController()
    const lease = { abort, operationId: id }
    this.active = lease
    try {
      // 取料 sweep 已改桶级租约保护（warehouse.withdrawAllocationsLocked），合成流程
      // 不再整段持全局仓库锁，避免一只 bot 的合成取料阻塞其他 bot 的仓库操作。
      return await (async () => {
        await this.validateOwner?.(request.owner, request.actor)
        // 开工先自愈窗口/光标残留：多为上次取货/拆盒操作遗留的窗口未关或光标
        // 未归位（服务器包 staleness 的幻影），关窗重读即可纠正。之前直接断言
        // 会把幻影当真残留拒绝开工（2026-11-05 金苹果合成即被此路径打挂）。
        // 真背包物品残留 settle 后依然 fail-fast，不会误开工。
        await this.measurePhase('preflight', { operationId: id }, async () => {
          const preflightCheck = () => {
            if (abort.signal.aborted) throw abort.signal.reason
            this.warehouse?.assertConnectionHealthy?.()
          }
          await this.settleResidue(preflightCheck)
          await this.settleStaleMenu(preflightCheck)
          await this.warehouse?.reconcilePendingSlotLedger?.()
        })
        this.assertCleanInventory()
        this.debug('controller.preflight_complete', { inventory: this.summarizeItems(this.inventory()) })
        const planningStartedAt = performance.now()
        const planned = request.part ? { ok: true, plan: request.part.command, command: request.part.command } : planToCraftCommand({ item: request.item, quantity: request.quantity, available: this.availableStock(request.owner.uuid), config: this.config, forceCraft: true, allowMixedPlanks: true, bot: this.bot })
        this.debug('controller.planning_complete', { elapsedMs: performance.now() - planningStartedAt, ok: planned.ok })
        if (!planned.ok) {
          this.debug('controller.plan_rejected', {
            target: { name: request.item, quantity: request.quantity },
            reason: planned.reason || 'unknown',
            ...summarizePlanRejection(planned.plan)
          })
          // A stocked target is not a failure: the planner already reported
          // already_in_warehouse for zero-craft-step plans, but any other
          // rejection (missing inputs, unreachable recipe) stops the order.
          if (planned.reason === 'already_in_warehouse') return { status: 'already_sufficient' }
          const failure = new Error('仓库原料不足或配方不可达；合成仅使用已登记的散装库存和可定位潜影盒内容。')
          failure.reason = planned.reason
          throw failure
        }
        this.debug('controller.plan_ready', {
          target: planned.command.target,
          steps: planned.command.craftSteps.map((step, index) => ({
            index,
            result: `minecraft:${step.result.name}`,
            resultPerTrigger: step.result.count,
            triggers: step.times,
            requiresTable: step.requiresTable,
            inputs: step.inputs.map(input => ({ itemId: `minecraft:${input.names[0]}`, amountPerTrigger: input.count })),
            outputs: (step.outputs?.length ? step.outputs : [step.result]).map(output => ({
              itemId: `minecraft:${output.name}`,
              amountPerTrigger: output.count
            }))
          }))
        })
        const allocations = request.part?.allocations || this.allocate(planned.plan.inventoryUses, this.availableItems(request.owner.uuid))
        this.checkQuota(request.owner, planned.plan, allocations)
        let operation = this.ledger.begin({ id, preReserved: Boolean(request.part), botId: this.botId, owner: request.owner, actor: request.actor, target: planned.command.target, allocations,
          data: { ...(request.part ? { groupPart: true } : {}), held: [], pending: null, physicalTotals: this.physicalTotals(), stepIndex: 0,
            progress: { stepIndex: 0, nextTrigger: 0 }, plan: planned.command,
            boxReservations: this.ledger.boxReservations(allocations) } })
        this.debug('controller.operation_started', {
          operationId: id,
          target: planned.command.target,
          reserved: this.summarizeItems(allocations),
          stepCount: planned.command.craftSteps.length
        })
        const batchTimeoutMs = planned.command.budgetMs
        let deadline = Date.now() + batchTimeoutMs
        const check = () => {
          if (abort.signal.aborted) throw abort.signal.reason
          if (Date.now() >= deadline) throw new Error('合成任务超时。')
        }
        try {
          await this.measurePhase('home', { operationId: id }, () => this.warehouse.goHomeIfAway())
          for (const [index, step] of planned.command.craftSteps.entries()) {
            let trigger = 0
            while (trigger < step.times) {
              check()
              this.assertCleanInventory()
              const remaining = step.times - trigger
              const prepared = this.inputsForStep(operation, step, remaining)
              operation = prepared.operation
              const heldAllocations = prepared.rows
              const triggers = Math.min(this.maxTriggersPerBatch(step, heldAllocations, remaining), remaining)
              const budget = this.batchBudget(step, heldAllocations, triggers)
              this.warehouse.debug?.(`craft batch budget item=${step.result.name} triggers=${triggers} inputSlots=${budget.inputSlots} outputSlots=${budget.outputSlots} usedSlots=${budget.usedSlots}/36 reserve=1 freeSlots=${budget.freeSlots} gridStackLimit=${budget.gridStackLimit}`)
              const plannedInputs = this.allocate(this.batchInputUses(step, triggers), heldAllocations)
              const stepId = `${index}:${trigger}+${triggers}`
              this.debug('controller.batch_budget', {
                operationId: id,
                stepId,
                result: `minecraft:${step.result.name}`,
                triggers,
                remainingTriggers: remaining,
                inputSlots: budget.inputSlots,
                outputSlots: budget.outputSlots,
                usedSlots: budget.usedSlots,
                freeSlots: budget.freeSlots,
                reserveSlots: 1,
                gridStackLimit: budget.gridStackLimit,
                inputs: this.summarizeItems(plannedInputs)
              })
              const progressBefore = { stepIndex: index, nextTrigger: trigger }
              const progressAfter = trigger + triggers >= step.times
                ? { stepIndex: index + 1, nextTrigger: 0 }
                : { stepIndex: index, nextTrigger: trigger + triggers }
              const data = { ...operation.data, held: [], pending: null, physicalTotals: this.physicalTotals(), inputs: plannedInputs,
                stepIndex: index, trigger, progress: progressBefore }
              operation = this.ledger.checkpoint(id, 'withdrawing', data)
              this.debug('controller.withdraw_start', { operationId: id, stepId, items: this.summarizeItems(plannedInputs) })
              const withdrawalBundle = await this.measurePhase('withdraw', { operationId: id, stepId },
                () => this.withdrawBatchInputs(operation, step, triggers, check))
              operation = withdrawalBundle.operation
              const inputs = withdrawalBundle.inputs
              const withdrawal = withdrawalBundle.withdrawal
              await this.executor.prepareInputs?.(check)
              const before = this.inventory()
              this.debug('controller.withdraw_confirmed', {
                operationId: id,
                stepId,
                items: this.summarizeItems(before),
                requested: this.summarizeItems(inputs),
                withdrawn: this.summarizeItems(withdrawal?.withdrawn || [])
              })
              assertWithdrawnInputs(before, inputs, withdrawal)
              check()
              const intent = this.executor.preview ? this.executor.preview(step, triggers) : {
                expectedConsumed: before,
                expectedProduced: [{ itemId: `minecraft:${step.result.name}`, amount: step.result.count * triggers }]
              }
              operation = this.ledger.checkpoint(id, 'crafting', { ...operation.data, held: before, inputs,
                physicalTotals: this.physicalTotals(), pending: { stepId, before, ...intent, triggers,
                  progressBefore, progressAfter } })
              this.debug('controller.batch_start', {
                operationId: id,
                stepId,
                triggers,
                inputs: this.summarizeAmounts(before),
                expected: this.summarizeAmounts(intent.expectedProduced)
              })
              const result = await this.measurePhase('execute', { operationId: id, stepId },
                () => this.executor.execute({ step, triggers, signal: abort.signal, deadline, operationId: id, stepId }))
              check()
              if (!same(result.before, before) || !same(result.after, this.inventory())) throw new Error('合成前后物品证据不一致。')
              this.debug('controller.batch_confirmed', {
                operationId: id,
                stepId,
                triggers,
                consumed: this.summarizeAmounts(result.consumed),
                produced: this.summarizeAmounts(result.produced),
                inventory: this.summarizeItems(result.after)
              })
              const ledgerStartedAt = performance.now()
              operation = this.ledger.confirm(id, stepId, result.consumed, result.produced, {
                ...operation.data, before: result.before, after: result.after, held: result.after, pending: null,
                progress: progressAfter, physicalTotals: this.physicalTotals()
              })
              this.debug('controller.ledger_confirmed', { operationId: id, stepId, elapsedMs: performance.now() - ledgerStartedAt })
              operation = await this.store(operation, check, stepId)
              deadline = Date.now() + batchTimeoutMs
              request.onProgress?.({ index, trigger: trigger + triggers, steps: planned.command.craftSteps.length })
              trigger += triggers
            }
          }
          this.assertCleanInventory()
          const delivery = await this.completeDelivery(id, check)
          this.debug('controller.operation_complete', { ...delivery, elapsedMs: performance.now() - requestStartedAt })
          return delivery
        } catch (error) {
          logLocalError('craft_operation', error, { botId: this.botId, operationId: id,
            actor: request.actor, phase: this.ledger.get(id)?.phase || '' },
          { directory: this.config?.localLogDirectory })
          this.debug('controller.operation_failure', {
            operationId: id,
            elapsedMs: performance.now() - requestStartedAt,
            phase: this.ledger.get(id)?.phase || null,
            message: error.message,
            partial: Boolean(error.partial),
            consumed: this.summarizeAmounts(error.consumed),
            produced: this.summarizeAmounts(error.produced),
            inventory: this.summarizeItems(this.inventory())
          })
          operation = this.ledger.get(id)
          if (error.craftSettled) throw error
          const interrupted = abort.signal.aborted &&
            (error === abort.signal.reason || error?.message === abort.signal.reason?.message)
          // Only a provably unchanged transfer can be cleaned up automatically.
          // A prepared craft may already have consumed items: retain its journal.
          try {
            if (this.canFinishAfterTargetChestReconciliation(operation, error)) {
              operation = this.finishAfterTargetChestReconciliation(operation, error)
            } else if (operation.phase === 'withdrawing' && !interrupted && !error.uncertainTransfer &&
              this.sameRecoveryTotals(operation, this.physicalTotals(), operation.data.physicalTotals)) {
              operation = this.ledger.checkpoint(id, 'storing', { ...operation.data, held: this.inventory(), pending: null, physicalTotals: this.physicalTotals() })
              operation = await this.store(operation, check)
              this.ledger.markRecovery(id, error.message, { ...operation.data, recoveryPhase: 'ready' })
              this.debug('controller.failed_operation_returned', { operationId: id, status: 'unchanged_inputs_returned' })
            } else if (error.partial && operation.data.pending && !interrupted) {
              // Keep the concrete pending journal until recovery can return
              // the live backpack and prove the exact trigger delta. Settling
              // here before store() is durable would leave a stale cursor if
              // the return fails after the partial conversion was booked.
              this.ledger.markRecovery(id, error.message, {
                ...operation.data, recoveryPhase: operation.phase, held: this.inventory()
              })
              this.debug('controller.partial_batch_pending_recovery', {
                operationId: id,
                stepId: operation.data.pending.stepId,
                consumed: this.summarizeAmounts(error.consumed),
                produced: this.summarizeAmounts(error.produced),
                progressBefore: operation.data.pending.progressBefore,
                progressAfter: operation.data.pending.progressAfter
              })
            } else if (!interrupted && operation.phase === 'ready' && !this.hasInventoryResidue()) {
              this.ledger.markRecovery(id, error.message, { ...operation.data, recoveryPhase: 'ready' })
            } else this.ledger.markRecovery(id, error.message, {
              ...operation.data, recoveryPhase: operation.phase, held: this.inventory()
            })
          } catch (cleanupError) {
            this.debug('controller.failure_cleanup_error', { operationId: id, message: cleanupError.message })
            const current = this.ledger.get(id)
            this.ledger.markRecovery(id, `${error.message}; ${cleanupError.message}`, {
              ...current.data, recoveryPhase: current.data.recoveryPhase || current.phase
            })
          }
          throw error
        }
      })()
    } catch (error) {
      if (settleOnInterruption) {
        this.active = null
        const settlement = await this.settleInterrupted({ reason: error.playerMessage || error.message, cancelled: abort.signal.aborted })
        if (settlement.status === 'aborted') {
          error.message += `；合成已判失败并释放预留，实物待核对：${settlement.message}`
        }
        throw error
      }
      // Callers managing recovery themselves can keep a proven cursor for explicit resume.
      const cancelled = abort.signal.aborted &&
        (error === abort.signal.reason || error?.message === abort.signal.reason?.message)
      this.active = null
      if (!cancelled && this.ledger.pending(this.botId).length) {
        this.debug('controller.auto_recovery_start', { pendingCount: this.ledger.pending(this.botId).length })
        try {
          const recovered = await this.measurePhase('auto_recovery', { operationId: id }, () => this.recover())
          this.debug('controller.auto_recovery_complete', {
            status: recovered.status,
            operationId: recovered.operationId || null,
            diffRegistered: Boolean(recovered.diffRegistered)
          })
          if (recovered.status === 'resumable' && recovered.operationId) return recovered
        } catch (recoverError) {
          this.debug('controller.auto_recovery_failure', { message: recoverError.message })
          if (recoverError?.cancelled || abort.signal.aborted) {
            // 外层任务本身也被取消了（死亡/断线）：把记录留给新连接的钩子。
            error.message = `${error.message}；自动恢复未完成，将在连接恢复后自动重试：${recoverError.message}`
          } else {
            // 重试+差异销账后仍然留有记录（如木桶登记为空、恢复自身网络失败）：
            // Keep the journal for the caller to reconcile later.
            error.message = `${error.message}；自动恢复未完成，将自动重试：${recoverError.message}`
          }
        }
      }
      throw error
    } finally {
      if (this.active === lease) this.active = null
    }
  }

  // Continue a journal that recovery proved safe to resume. The operation id
  // and its reservations are reused; no new planning or warehouse reservation
  // is created, so a confirmed batch cannot be charged twice.
  async resume (operationId, onProgress) {
    if (this.active) throw new Error('合成任务尚未结束。')
    const requestStartedAt = performance.now()
    const id = String(operationId || '')
    let operation = this.ledger.get(id)
    if (!operation || operation.botId !== this.botId) throw new Error('找不到可续跑的原合成订单。')
    if (operation.state === 'completed' || operation.state === 'complete') return { status: 'complete', operationId: id, target: operation.target }
    const plan = operation.data?.plan
    if (!plan || !Array.isArray(plan.craftSteps)) throw new Error('原合成订单缺少可续跑的合成计划。')
    const saved = operation.data.progress
    if (operation.phase !== 'ready' || operation.data.pending || operation.data.held?.length) {
      throw new Error('原合成订单尚未完成安全恢复，不能继续执行。')
    }
    if (!saved || !Number.isSafeInteger(saved.stepIndex) || !Number.isSafeInteger(saved.nextTrigger) ||
      saved.stepIndex > plan.craftSteps.length ||
      (saved.stepIndex < plan.craftSteps.length && saved.nextTrigger > plan.craftSteps[saved.stepIndex].times)) {
      throw new Error('原合成订单缺少有效的续跑位置，不能继续执行。')
    }
    const start = saved
    const abort = new AbortController()
    const lease = { abort, operationId: id }
    this.active = lease
    const batchTimeoutMs = Number(plan.budgetMs) || Number(this.config?.craft?.timeoutMs) || 1200000
    let deadline = Date.now() + batchTimeoutMs
    const check = () => {
      if (abort.signal.aborted) throw abort.signal.reason
      if (Date.now() >= deadline) throw new Error('合成任务超时。')
    }
    const request = { owner: operation.owner, actor: operation.actor, onProgress }
    try {
      // 同 run()：取料 sweep 已有桶级租约保护，不再整段持全局仓库锁。
      return await (async () => {
        const resumeData = { ...operation.data }
        delete resumeData.recoveryIntent
        delete resumeData.recoveryBaseline
        delete resumeData.recoveryPeerMoves
        delete resumeData.recoveryLedgerBaseline
        delete resumeData.recoveryPhase
        delete resumeData.recoveryReconciled
        operation = this.ledger.checkpoint(id, 'ready', resumeData)
        await this.validateOwner?.(operation.owner, operation.actor)
        await this.measurePhase('preflight', { operationId: id, resumed: true }, async () => {
          await this.settleResidue(check)
          await this.settleStaleMenu(check)
        })
        this.assertCleanInventory()
        if (operation.data.rejectedResult?.count >= 3) {
          this.stopReturnedCraft(operation, `配方 ${itemLabel(this.catalog, plan.craftSteps[start.stepIndex]?.result?.name)} 连续 3 次未得到预期产物，已核实原料未消耗并回仓，停止重试。`)
        }
        await this.measurePhase('home', { operationId: id, resumed: true }, () => this.warehouse.goHomeIfAway())
        for (let index = start.stepIndex; index < plan.craftSteps.length; index++) {
          const step = plan.craftSteps[index]
          let trigger = index === start.stepIndex ? start.nextTrigger : 0
          while (trigger < step.times) {
            check()
            this.assertCleanInventory()
            const remaining = step.times - trigger
            const prepared = this.inputsForStep(operation, step, remaining)
            operation = prepared.operation
            const heldAllocations = prepared.rows
            const triggers = Math.min(this.maxTriggersPerBatch(step, heldAllocations, remaining), remaining)
            const plannedInputs = this.allocate(this.batchInputUses(step, triggers), heldAllocations)
            const stepId = `${index}:${trigger}+${triggers}`
            const progressBefore = { stepIndex: index, nextTrigger: trigger }
            const progressAfter = trigger + triggers >= step.times
              ? { stepIndex: index + 1, nextTrigger: 0 }
              : { stepIndex: index, nextTrigger: trigger + triggers }
            const data = { ...operation.data, held: [], pending: null, physicalTotals: this.physicalTotals(), inputs: plannedInputs,
              stepIndex: index, trigger, progress: progressBefore }
            operation = this.ledger.checkpoint(id, 'withdrawing', data)
            const withdrawalBundle = await this.measurePhase('withdraw', { operationId: id, stepId, resumed: true },
              () => this.withdrawBatchInputs(operation, step, triggers, check, true))
            operation = withdrawalBundle.operation
            const inputs = withdrawalBundle.inputs
            const withdrawal = withdrawalBundle.withdrawal
            await this.executor.prepareInputs?.(check)
            const before = this.inventory()
            assertWithdrawnInputs(before, inputs, withdrawal)
            check()
            const intent = this.executor.preview ? this.executor.preview(step, triggers) : {
              expectedConsumed: before,
              expectedProduced: [{ itemId: `minecraft:${step.result.name}`, amount: step.result.count * triggers }]
            }
            operation = this.ledger.checkpoint(id, 'crafting', { ...operation.data, held: before, inputs,
              physicalTotals: this.physicalTotals(), pending: { stepId, before, ...intent, triggers, progressBefore, progressAfter } })
            try {
              const result = await this.measurePhase('execute', { operationId: id, stepId, resumed: true },
                () => this.executor.execute({ step, triggers, signal: abort.signal, deadline, operationId: id, stepId }))
              check()
              if (!same(result.before, before) || !same(result.after, this.inventory())) throw new Error('合成前后物品证据不一致。')
              const ledgerStartedAt = performance.now()
              operation = this.ledger.confirm(id, stepId, result.consumed, result.produced, {
                ...operation.data, before: result.before, after: result.after, held: result.after, pending: null,
                progress: progressAfter, physicalTotals: this.physicalTotals()
              })
              this.debug('controller.ledger_confirmed', { operationId: id, stepId, resumed: true, elapsedMs: performance.now() - ledgerStartedAt })
              operation = await this.store(operation, check, stepId)
              deadline = Date.now() + batchTimeoutMs
              onProgress?.({ index, trigger: trigger + triggers, steps: plan.craftSteps.length })
              trigger += triggers
            } catch (error) {
              operation = this.ledger.get(id)
              const interrupted = abort.signal.aborted &&
                (error === abort.signal.reason || error?.message === abort.signal.reason?.message)
              if (error.partial && operation?.data?.pending && !interrupted) {
                this.debug('controller.resume_partial_pending_reconciliation', {
                  operationId: id,
                  stepId: operation.data.pending.stepId,
                  consumed: this.summarizeAmounts(error.consumed),
                  produced: this.summarizeAmounts(error.produced),
                  progressBefore: operation.data.pending.progressBefore,
                  progressAfter: operation.data.pending.progressAfter
                })
              }
              this.ledger.markRecovery(id, error.message, {
                ...operation.data, recoveryPhase: operation.phase, held: this.inventory()
              })
              throw error
            }
          }
        }
        this.assertCleanInventory()
        const delivery = await this.completeDelivery(id, check)
        this.debug('controller.operation_complete', { ...delivery, resumed: true, elapsedMs: performance.now() - requestStartedAt })
        return delivery
      })()
    } catch (error) {
      const reconciledTarget = this.targetChestReconciliation(error)
      if (lease.abort.signal.aborted) {
        const reason = lease.abort.signal.reason
        if (reason instanceof Error) reason.cancelled = true
        error = reason instanceof Error ? reason : Object.assign(new Error(String(reason || error.message)), { cancelled: true })
        if (reconciledTarget) {
          error.targetChestReconciled = true
          error.recoveryChestDiff = reconciledTarget
        }
      }
      // Resume has already passed recovery's evidence checks, but navigation,
      // withdrawal, preview or the final return can still fail transiently.
      // Keep the original reservation and cursor durable so the live watchdog
      // or the next connection can retry from the last confirmed batch.
      this.debug('controller.operation_failure', { operationId: id, resumed: true, elapsedMs: performance.now() - requestStartedAt, message: error.message })
      const current = this.ledger.get(id)
      if (current && !['completed', 'complete', 'failed'].includes(current.state)) {
        try {
          if (this.canFinishAfterTargetChestReconciliation(current, error)) {
            this.finishAfterTargetChestReconciliation(current, error)
          } else {
            this.ledger.markRecovery(id, error.message, {
              ...current.data,
              recoveryPhase: current.data.recoveryPhase || current.phase,
              held: this.inventory()
            })
          }
        } catch (journalError) {
          this.debug('controller.resume_recovery_journal_failure', {
            operationId: id,
            message: journalError.message
          })
        }
      }
      throw error
    } finally {
      if (this.active === lease) this.active = null
    }
  }

  async completeDelivery (id, check) {
    // A sibling's storing reservation also covers outputs still in its backpack.
    // Keep our reservation and retry the full physical check after it returns.
    const deadline = Date.now() + 30000
    for (;;) {
      try {
        return this.ledger.completeDelivery(id)
      } catch (error) {
        if (error.code !== 'CRAFT_DELIVERY_STOCK_PENDING' || Date.now() >= deadline ||
            !this.ledger.db.db.prepare(`SELECT 1 FROM craft_parts p JOIN craft_parts peer ON peer.group_id=p.group_id
              WHERE p.id=? AND p.state='running' AND peer.id!=p.id AND peer.state='running' LIMIT 1`).get(id)) throw error
        check()
        await sleep(100)
        check()
      }
    }
  }

  async depositReturn (operation, check, { warehouseLockHeld = false } = {}) {
    const deposited = await this.warehouse.depositAllPossible({
      // 格子账下东西落进谁名下的格子就记谁的账：合成成品和剩下的原料都是这位主人的。
      ownerUuid: operation.owner.uuid,
      // Ordinary returns acquire short barrel-selection locks. Recovery already
      // holds the global lock across reconciliation: do not acquire it twice.
      barrelLease: true,
      warehouseLockHeld,
      requireServerEvidence: true,
      craftBatch: true,
      onCraftDepositDebug: (event, details) => this.debug(event, { ...details, operationId: operation.id, transfer: 'deposit' }),
      ...(check ? { check } : {}),
      // Persist before the first click so even a disconnect between the
      // physical move and its confirmation can recover the exact barrel.
      onPendingReturnChest: chestId => {
        const data = { ...operation.data }
        if (chestId === null) delete data.pendingReturnChestId
        else data.pendingReturnChestId = chestId
        operation = this.ledger.checkpoint(operation.id, 'storing', data)
      }
    })
    return { deposited, operation }
  }

  async store (operation, check = () => {}, stepId = null) {
    return this.measurePhase('return', { operationId: operation.id, stepId }, async () => {
      check()
      const before = this.inventory()
      if (!same(before, operation.data.held)) throw new Error('回库前背包与合成记录不一致。')
      this.debug('controller.return_start', {
        operationId: operation.id,
        phase: operation.phase,
        items: this.summarizeItems(before)
      })
      const baseline = this.physicalTotals()
      operation = this.ledger.checkpoint(operation.id, 'storing', { ...operation.data, held: before, physicalTotals: baseline })
      const { deposited: depositResult, operation: verified } = await this.depositReturn(operation, check)
      operation = verified
      check()
      const deposited = depositResult?.deposited || []
      const held = this.inventory()
      const removed = difference(before, held)
      if (!same(deposited, removed)) {
        this.debug('controller.return_conservation_failure', {
          operationId: operation.id,
          backpackRemoved: this.summarizeItems(removed),
          depositConfirmed: this.summarizeItems(deposited),
          missingConfirmation: this.summarizeItems(difference(removed, deposited)),
          unexpectedConfirmation: this.summarizeItems(difference(deposited, removed))
        })
        throw new Error('合成回库确认明细与背包减少不一致。')
      }
      operation = this.ledger.checkpoint(operation.id, 'storing', { ...operation.data, held, physicalTotals: baseline })
      if (held.length) throw new Error('仓库空间不足，合成物品保留在机器人背包并等待恢复。')
      this.assertCleanInventory()
      check()
      this.debug('controller.return_complete', {
        operationId: operation.id,
        deposited: this.summarizeItems(deposited),
        remaining: this.summarizeItems(held),
        depositConservationConfirmed: true
      })
      return this.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null })
    })
  }

  async settleInterrupted ({ reason = '', cancelled = false } = {}) {
    const pending = this.ledger.pending(this.botId)
    if (!pending.length) return { status: 'empty' }
    if (this.active || this.executor?.isBusy()) throw new Error('旧合成操作尚未结束，不能结算中断订单。')
    const operation = pending[0]
    const failure = reason || operation.message || '合成中断'
    let message = '合成执行已取消'
    if (!cancelled) {
      try {
        const result = await this.recover({ timeoutMs: INTERRUPTION_SETTLEMENT_TIMEOUT_MS })
        if (result.status === 'resumable') {
          this.ledger.finish(result.operationId, 'failed', failure)
        }
        if (!this.ledger.pending(this.botId).length) return { ...result, status: 'recovered' }
        message = '仍有未确认的合成实物'
      } catch (error) {
        message = error.message
      }
    }
    // Keep the journal evidence for inventory review while releasing the order and reservations.
    for (const order of this.ledger.pending(this.botId)) {
      this.ledger.abortCraftOperation(order.id, `${reason || order.message || '合成中断'}；实物未核对：${message}`)
      this.debug('controller.interrupted_craft_aborted', { operationId: order.id, message })
    }
    return { status: 'aborted', operationId: operation.id, message }
  }

  async recover ({ timeoutMs = AUTO_RECOVER_TIMEOUT_MS } = {}) {
    if (this.active || this.executor?.isBusy()) throw new Error('旧合成操作尚未结束，不能开始恢复。')
    const pending = this.ledger.pending(this.botId)
    this.debug('controller.recovery_start', { botId: this.botId, pendingCount: pending.length })
    const lease = { abort: new AbortController(), operationId: pending[0]?.id }
    this.active = lease
    // Abort the work itself, not just the caller waiting for it. Retain the
    // active lease and lock until in-flight physical operations have drained.
    const timeout = setTimeout(() => {
      if (this.active !== lease) return
      const error = new Error(`自动恢复超时（${Math.round(timeoutMs / 1000)} 秒）`)
      error.recoveryTimeout = true
      this.cancel(error)
    }, Math.max(1, Number(timeoutMs) || AUTO_RECOVER_TIMEOUT_MS))
    const check = () => {
      if (lease.abort.signal.aborted) {
        const reason = lease.abort.signal.reason
        if (reason instanceof Error) reason.cancelled = true
        throw reason
      }
      this.warehouse.assertConnectionHealthy?.()
    }
    try {
      // All retries and the fallback share one lease/lock. A gap between them
      // would invalidate the warehouse baseline used by the final reconciliation.
      return await this.warehouse.withWarehouseLock(async () => {
        let lastError
        for (let attempt = 0; attempt < RECOVER_RETRY_ATTEMPTS; attempt++) {
          try {
            check()
            this.debug('controller.recovery_attempt', { attempt: attempt + 1, maxAttempts: RECOVER_RETRY_ATTEMPTS })
            const result = await this.measurePhase('recovery_attempt', { operationId: pending[0]?.id, attempt: attempt + 1 },
              () => this.recoverLocked(check, { finalAttempt: attempt + 1 === RECOVER_RETRY_ATTEMPTS }))
            check()
            this.debug('controller.recovery_complete', { status: result.status, operationId: result.operationId || null, diffRegistered: Boolean(result.diffRegistered) })
            return result
          } catch (error) {
            lastError = error
            this.debug('controller.recovery_attempt_failure', {
              attempt: attempt + 1,
              maxAttempts: RECOVER_RETRY_ATTEMPTS,
              message: error.message,
              recoveryMismatch: Boolean(error.recoveryMismatch),
              inventory: this.summarizeItems(this.inventory())
            })
            if (error?.cancelled || lease.abort.signal.aborted) throw error
            if (!this.ledger.pending(this.botId).length) throw error
            if (attempt + 1 < RECOVER_RETRY_ATTEMPTS) await sleep(RECOVER_RETRY_DELAY_MS)
          }
        }
        check()
        if (!this.canSettleRecoveryFailure(lastError)) throw lastError
        // Reconcile only net changes since this journal's baseline. Unvisited
        // barrels retain their cached slots and must not create false shortages.
        const actual = this.physicalTotals()
        check()
        this.assertCleanInventory()
        this.debug('controller.recovery_diff_settlement', {
          message: lastError.message,
          actual: this.summarizeItems(actual)
        })
        const result = this.settleRecoveryDiff(lastError, actual, check)
        this.debug('controller.recovery_complete', { status: result.status, operationId: result.operationId, diffRegistered: Boolean(result.diffRegistered) })
        return result
      }, { signal: lease.abort.signal })
    } finally {
      clearTimeout(timeout)
      if (this.active === lease) this.active = null
    }
  }

  canSettleRecoveryFailure (error) {
    const operation = this.ledger.pending(this.botId)[0]
    const baseline = operation?.data?.recoveryIntent?.baseline || operation?.data?.recoveryBaseline || operation?.data?.physicalTotals
    return Boolean(error?.recoveryMismatch && !error?.cancelled && !this.db.getShulkerRepackRecovery?.(this.botId) &&
      this.ledger.pending(this.botId).length === 1 &&
      Array.isArray(baseline) && (operation?.data?.recoveryIntent || operation?.data?.recoveryBaseline) &&
      Array.isArray(this.recoveryLedgerBaseline(operation)) && operation?.data?.pendingReturnChestId == null && !this.inventory().length &&
      !this.hasInventoryResidue() && this.db.listChests().length)
  }

  recoveryLedgerBaseline (operation) {
    const data = operation?.data || {}
    if (Array.isArray(data.recoveryIntent?.ledgerBaseline)) return data.recoveryIntent.ledgerBaseline
    if (Array.isArray(data.recoveryLedgerBaseline)) return data.recoveryLedgerBaseline
    if (Array.isArray(data.physicalLedgerTotals) &&
      (data.recoveryIntent?.baseline ? same(data.recoveryIntent.baseline, data.physicalTotals) :
        data.recoveryBaseline ? same(data.recoveryBaseline, data.physicalTotals) : true)) {
      return data.physicalLedgerTotals
    }
    return null
  }

  recoveryAccountingBaseline (operation, physicalBaseline) {
    const baselineLedger = this.recoveryLedgerBaseline(operation)
    if (!Array.isArray(baselineLedger) || typeof this.db.getLedgerTotals !== 'function') {
      throw new Error('恢复差异结算缺少实物基线对应的账本快照；恢复记录仍保留。')
    }
    const baselineByKey = new Map(baselineLedger.map(item => [item.itemKey, item]))
    const currentByKey = new Map(this.db.getLedgerTotals().map(item => [item.itemKey, item]))
    const physicalByKey = new Map(physicalBaseline.map(item => [item.itemKey, item]))
    const keys = this.recoveryItemKeys(operation)
    const adjusted = []
    for (const itemKey of new Set([...baselineByKey.keys(), ...currentByKey.keys(), ...physicalByKey.keys()])) {
      if (!keys.has(itemKey)) continue
      const baselineLedgerItem = baselineByKey.get(itemKey)
      const current = currentByKey.get(itemKey)
      const physical = physicalByKey.get(itemKey)
      const amount = Number(physical?.amount || 0) + Number(current?.amount || 0) - Number(baselineLedgerItem?.amount || 0)
      if (!Number.isSafeInteger(amount) || amount < 0) {
        throw new Error(`恢复差异结算无法安全校正起始账本：${itemLabel(this.catalog, itemKey)}；恢复记录仍保留。`)
      }
      if (amount > 0) adjusted.push({ ...(physical || current || baselineLedgerItem), amount })
    }
    return adjusted
  }

  settleRecoveryDiff (error, actual, check) {
    const operation = this.ledger.pending(this.botId)[0]
    if (!operation || !Array.isArray(actual)) throw new Error('恢复差异结算缺少本轮实物账本。')
    const intent = operation.data.recoveryIntent
    const pending = intent?.pending
    if (pending && (!Array.isArray(pending.before) || !Array.isArray(intent.observed))) {
      throw new Error('恢复差异结算缺少本单合成前后的背包证据；恢复记录仍保留。')
    }
    const missing = pending ? difference(pending.before, intent.observed) : []
    const extra = pending ? difference(intent.observed, pending.before) : []
    const baseline = intent?.baseline || operation.data.recoveryBaseline || operation.data.physicalTotals
    if (!Array.isArray(baseline)) throw new Error('恢复差异结算缺少原始实物基线。')
    const ledgerBaseline = this.recoveryLedgerBaseline(operation)
    const accountingBaseline = this.recoveryAccountingBaseline(operation, baseline)
    const itemKeys = [...this.recoveryItemKeys(operation)]
    const reconciliation = () => this.db.reconcileRecoveryDeltaToMomo(accountingBaseline, actual, operation.id,
      { itemKeys, ownerUuid: operation.owner.uuid })
    return this.ledger.transaction(() => {
      check()
      const result = this.db.runWithBotContext
        ? this.db.runWithBotContext({ botId: this.botId }, reconciliation)
        : reconciliation()
      // Slot refreshes already booked the take and return. Keep the interrupted
      // backpack delta for review without deducting the missing input again.
      for (const [kind, items] of [['missing', missing], ['extra', extra]]) {
        for (const item of items) {
          this.db.addInventoryMismatch(kind, operation.owner.uuid, operation.owner.username || operation.owner.uuid,
            item, item.amount, `合成恢复 operation=${operation.id}；中断背包${kind === 'missing' ? '减少' : '增加'} x${item.amount}；取存已按格子账记账，本次只留痕待复核。`,
            kind === 'missing' ? item.amount : 0)
        }
      }
      this.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
        physicalTotals: actual, recoveryBaseline: baseline, recoveryLedgerBaseline: ledgerBaseline, recoveryReconciled: true })
      this.ledger.finish(operation.id, 'failed', `恢复对账重试 ${RECOVER_RETRY_ATTEMPTS} 次未通过，已同步实物账目并登记差异：${error.message}`)
      return { status: 'recovered', operationId: operation.id,
        diffRegistered: Boolean(missing.length || extra.length || result.addedToMomo.length || result.removedFromMomo.length ||
          result.deductedUnlocated?.length || result.unresolved.length) }
    })
  }

  async settleResumeFailure (operationId, error) {
    if (error?.cancelled) throw error
    const id = String(operationId || '')
    const current = this.ledger.get(id)
    if (!current || current.botId !== this.botId || this.ledger.pending(this.botId).length !== 1) throw error
    const recovery = await this.recover()
    if (recovery.status !== 'resumable') return recovery
    if (this.active) throw new Error(`续跑失败后无法安全核验实物差异，恢复记录仍保留：${error.message}`)
    const lease = { abort: new AbortController(), operationId: id }
    this.active = lease
    const check = () => {
      if (lease.abort.signal.aborted) {
        const reason = lease.abort.signal.reason
        if (reason instanceof Error) reason.cancelled = true
        throw reason
      }
      this.warehouse.assertConnectionHealthy?.()
    }
    try {
      return await this.warehouse.withWarehouseLock(async () => {
        check()
        const operation = this.ledger.get(id)
        const baseline = operation?.data?.recoveryIntent?.baseline || operation?.data?.recoveryBaseline || operation?.data?.physicalTotals
        const expectedActual = operation?.data?.physicalTotals
        const actual = this.physicalTotals()
        if (!operation || operation.botId !== this.botId || this.ledger.pending(this.botId).length !== 1 ||
          !Array.isArray(baseline) || !Array.isArray(expectedActual) || !this.sameRecoveryTotals(operation, actual, expectedActual) ||
          operation.phase !== 'ready' || operation.data.pending || operation.data.pendingReturnChestId != null ||
          operation.data.held?.length || this.inventory().length || this.hasInventoryResidue() || !this.db.listChests().length) {
          throw new Error(`续跑失败后仓库实物状态已变化，无法安全核验差异；恢复记录仍保留：${error.message}`)
        }
        this.debug('controller.resume_failure_settlement', {
          operationId: id,
          message: error.message,
          actual: this.summarizeItems(actual)
        })
        check()
        return this.settleRecoveryDiff(error, actual, check)
      })
    } finally {
      if (this.active === lease) this.active = null
    }
  }

  async recheckPendingReturn (operation, chests, check, expectedTotals = null) {
    const chestId = operation.data.pendingReturnChestId
    const chest = chests.find(value => value.chestId === chestId)
    if (!chest) throw new Error('合成回库待复核的木桶未登记，无法核对本次转移。')
    check()
    // 回库时东西是记在合成主人名下的，复核重读这个桶时也要带上主人，新出现的成品才会记到它名下。
    await this.warehouse.refreshUnconfirmedCraftReturn(chest, { cause: 'return', owner: operation.owner.uuid })
    check()
    if (expectedTotals !== null && (this.hasInventoryResidue() || !this.sameRecoveryTotals(operation, this.physicalTotals(), expectedTotals))) {
      throw Object.assign(new Error('合成回库复核未能确认背包已清空且实物总量一致。'), { uncertainTransfer: true })
    }
    const data = { ...operation.data }
    delete data.pendingReturnChestId
    return this.ledger.checkpoint(operation.id, operation.phase, data)
  }

  reconcileCraftExtraction (operation) {
    let repack = this.db.getShulkerRepackRecovery?.(this.botId)
    if (!repack) return operation
    if (repack.ownerUuid !== operation.owner.uuid || repack.reservationContext?.reservationId !== operation.id ||
      repack.reservationContext?.sourceBox !== true) throw new Error('拆盒恢复记录与当前合成订单不符，已保留记录。')
    if (repack.state === 'prepared') {
      this.warehouse.resolvePreparedShulkerRepackFromInventory?.()
      repack = this.db.getShulkerRepackRecovery(this.botId)
      if (!repack) return operation
    }
    const data = operation.data
    const intent = data.recoveryIntent
    if (repack.state !== 'physical_changed' || (intent?.phase || data.recoveryPhase || operation.phase) !== 'withdrawing' ||
      intent?.pending || data.pending) throw new Error('拆盒恢复尚未确认原料转换，已保留记录。')
    const baseline = intent?.baseline || data.recoveryBaseline || data.physicalTotals
    const peers = intent ? intent.peerMoves : data.recoveryBaseline ? data.recoveryPeerMoves : data.physicalPeerMoves
    const source = this.db.getItemByKey(repack.oldBoxItemKey)
    const moved = repack.extractedItems.reduce((sum, item) => sum + item.amount, 0)
    this.warehouse.verifyShulkerExtraction(repack.newBoxItem, repack.targetItem?.itemKey, repack.beforeAmount, moved, source)
    const produced = [{ ...repack.newBoxItem, amount: 1 }, ...repack.extractedItems]
    const expected = converted(baseline, [{ ...source, amount: 1 }], produced)
    // Include the new shell even when it already landed before the interruption.
    const proof = { ...operation, data: { ...data, held: [...data.held, ...produced] } }
    if (!this.sameRecoveryTotals(proof, this.physicalTotals(), expected, peers ?? null)) {
      throw new Error('拆盒恢复实物与已确认的换盒记录不一致，已保留两份恢复记录。')
    }
    this.db.commitShulkerRepackRecovery(this.botId)
    this.debug('controller.recovery_extraction_confirmed', { operationId: operation.id, oldBox: repack.oldBoxItemKey,
      newBox: repack.newBoxItem.itemKey, extracted: this.summarizeItems(repack.extractedItems) })
    return this.ledger.get(operation.id)
  }

  async recoverLocked (check, { finalAttempt = false } = {}) {
    check()
    const operations = this.ledger.pending(this.botId)
    if (!operations.length) {
      this.debug('controller.recovery_empty', { botId: this.botId })
      return { status: 'empty' }
    }
    if (operations.length !== 1) throw new Error('同一机器人存在多个合成恢复记录，需要人工核对。')
    let operation = operations[0]
    this.debug('controller.recovery_journal', {
      operationId: operation.id,
      phase: operation.phase,
      held: this.summarizeItems(this.inventory()),
      stepId: operation.data.pending?.stepId || null
    })
    this.db.assertNoPendingCraft(operation.id)
    let saved = operation.data.recoveryIntent
    let baseline = saved?.baseline || operation.data.recoveryBaseline || operation.data.physicalTotals
    let peers = saved ? saved.peerMoves : operation.data.recoveryBaseline ? operation.data.recoveryPeerMoves : operation.data.physicalPeerMoves
    if (!baseline) throw new Error('恢复记录缺少实物基线，需要人工核对。')
    await this.assertSettledResidue(check)
    check()
    await this.warehouse.goHomeIfAway()
    check()
    const pendingChestIds = operation.data.pendingReturnChestId == null ? [] : [operation.data.pendingReturnChestId]
    await this.warehouse.reconcilePendingSlotLedger?.({ excludeChestIds: pendingChestIds })
    check()
    // Prove and commit box -> changed shell + inputs before any return checkpoint
    // replaces the pre-extraction baseline. Ordinary recovery then sees the same
    // representation as the real inventory instead of treating inputs as gains.
    operation = this.reconcileCraftExtraction(operation)
    saved = operation.data.recoveryIntent
    baseline = saved?.baseline || operation.data.recoveryBaseline || operation.data.physicalTotals
    peers = saved ? saved.peerMoves : operation.data.recoveryBaseline ? operation.data.recoveryPeerMoves : operation.data.physicalPeerMoves
    const chests = this.db.listChests()
    if (!chests.length) throw new Error('恢复没有可用的入库木桶；请先登记可用容器。')
    if (operation.data.pendingReturnChestId != null) {
      operation = await this.recheckPendingReturn(operation, chests, check)
    }
    if (!saved) {
      operation = this.ledger.checkpoint(operation.id, operation.phase, { ...operation.data, recoveryIntent: {
        phase: operation.data.recoveryPhase || operation.phase,
        baseline, peerMoves: peers, ledgerBaseline: this.recoveryLedgerBaseline(operation), pending: operation.data.pending || null, observed: this.inventory(),
        progress: operation.data.progress || null
      } })
    }
    const intent = operation.data.recoveryIntent
    const depositBaseline = this.physicalTotals()
    operation = this.ledger.checkpoint(operation.id, 'storing', {
      ...operation.data, held: this.inventory(), pending: null, physicalTotals: depositBaseline,
      recoveryBaseline: baseline, recoveryPeerMoves: peers, recoveryLedgerBaseline: this.recoveryLedgerBaseline(operation)
    })
    this.debug('controller.recovery_return_start', { operationId: operation.id, items: this.summarizeItems(this.inventory()) })
    let deposited
    try {
      const returned = await this.depositReturn(operation, check, { warehouseLockHeld: true })
      deposited = returned.deposited
      operation = returned.operation
    } catch (error) {
      if (!finalAttempt || !error?.uncertainTransfer || error.cancelled || this.hasInventoryResidue()) throw error
      check()
      const pendingReturn = this.ledger.get(operation.id)
      const chestId = pendingReturn?.data?.pendingReturnChestId
      if (chestId == null) throw error
      // After the last attempt there is no next retry to reread the barrel.
      // Prove conservation before clearing the unconfirmed return checkpoint.
      this.debug('controller.recovery_return_recheck', { operationId: operation.id, chestId, message: error.message })
      operation = await this.recheckPendingReturn(pendingReturn, chests, check, depositBaseline)
    }
    check()
    if (this.inventory().length) throw new Error('仓库空间不足，恢复的物品保留在机器人背包并等待恢复。')
    this.assertCleanInventory()
    const actual = this.physicalTotals()
    this.debug('controller.recovery_return_complete', {
      operationId: operation.id,
      deposited: this.summarizeItems(deposited?.deposited || []),
      actual: this.summarizeItems(actual),
      physicalTotalsConfirmed: this.sameRecoveryTotals(operation, actual, depositBaseline, depositBaseline.peerMoves)
    })
    const mismatch = message => Object.assign(new Error(message), { recoveryMismatch: true })
    if (!this.sameRecoveryTotals(operation, actual, depositBaseline, depositBaseline.peerMoves)) throw mismatch('合成回库实物总量校验失败。')
    const pending = intent.pending
    let conversion = false
    let partialConversion = false
    let completedTriggers = 0
    if (intent.phase === 'crafting' || pending) {
      if (!pending) throw new Error('恢复记录缺少合成意图。')
      const triggers = Number(pending.triggers)
      let provenProgress = null
      let stateProven = false
      const canScale = Number.isSafeInteger(triggers) && triggers > 0 &&
        Array.isArray(pending.expectedConsumed) && Array.isArray(pending.expectedProduced) &&
        pending.expectedConsumed.every(item => item?.itemKey && item.itemId && Number.isSafeInteger(item.amount) && item.amount > 0) &&
        pending.expectedProduced.every(item => item?.itemKey && item.itemId && Number.isSafeInteger(item.amount) && item.amount > 0 && item.amount % triggers === 0) &&
        pending.progressBefore && Number.isSafeInteger(pending.progressBefore.stepIndex) &&
        Number.isSafeInteger(pending.progressBefore.nextTrigger)
      if (canScale) {
        const matches = []
        for (let done = 0; done <= triggers; done++) {
          const produced = scaledProducedItems(pending.expectedProduced, triggers, done)
          const consumed = deriveObservedConsumption(pending.before, intent.observed, produced,
            pending.expectedConsumed, triggers, done)
          if (!consumed || !produced) continue
          const expectedInventory = converted(pending.before, consumed, produced)
          if (!this.sameRecoveryTotals(operation, actual, converted(baseline, consumed, produced), peers ?? null) || !same(intent.observed, expectedInventory)) continue
          const absoluteTrigger = pending.progressBefore.nextTrigger + done
          const step = operation.data.plan?.craftSteps?.[pending.progressBefore.stepIndex]
          const progress = step && absoluteTrigger >= step.times
            ? { stepIndex: pending.progressBefore.stepIndex + 1, nextTrigger: 0 }
            : { stepIndex: pending.progressBefore.stepIndex, nextTrigger: absoluteTrigger }
          matches.push({ done, consumed, produced, progress })
        }
        if (matches.length === 1) {
          const match = matches[0]
          stateProven = true
          completedTriggers = match.done
          provenProgress = match.progress
          conversion = match.done === triggers
          partialConversion = match.done > 0 && match.done < triggers
          pending.recoveryConsumed = match.consumed
          pending.recoveryProduced = match.produced
        }
        this.debug('controller.recovery_progress_match', {
          operationId: operation.id,
          candidateCount: matches.length,
          completedTriggers: matches.length === 1 ? matches[0].done : null
        })
      } else {
        this.debug('controller.recovery_candidate_rejected', {
          operationId: operation.id,
          triggers,
          expectedConsumed: this.summarizeItems(pending.expectedConsumed || []),
          expectedProduced: this.summarizeItems(pending.expectedProduced || [])
        })
      }
      if (!stateProven && this.sameRecoveryTotals(operation, actual, baseline, peers ?? null) && same(intent.observed, pending.before)) {
        stateProven = true
        completedTriggers = 0
        provenProgress = pending.progressBefore || intent.progress || operation.data.progress || null
      }
      if (!stateProven && this.sameRecoveryTotals(operation, actual, converted(baseline, pending.expectedConsumed, pending.expectedProduced), peers ?? null) &&
        same(intent.observed, pending.expectedProduced)) {
        stateProven = true
        conversion = true
        completedTriggers = Number.isSafeInteger(triggers) ? triggers : 0
        provenProgress = pending.progressAfter || intent.progress || operation.data.progress || null
      }
      if (!stateProven) {
        this.debug('controller.recovery_mismatch', {
          operationId: operation.id,
          baseline: this.summarizeItems(baseline),
          actual: this.summarizeItems(actual),
          observed: this.summarizeItems(intent.observed || []),
          expectedConsumed: this.summarizeItems(pending.expectedConsumed || []),
          expectedProduced: this.summarizeItems(pending.expectedProduced || [])
        })
        throw mismatch('无法确认中断合成的实际消耗和产出；已回库，需要同步核对。')
      }
      pending.recoveryProgress = provenProgress
    } else if (!this.sameRecoveryTotals(operation, actual, baseline, peers ?? null)) throw mismatch('中断取存的实物与记录不一致，需要同步核对。')
    check()
    const resumable = Array.isArray(operation.data.plan?.craftSteps) &&
      operation.data.progress && Number.isSafeInteger(operation.data.progress.stepIndex) &&
      Number.isSafeInteger(operation.data.progress.nextTrigger)
    if (resumable && (intent.phase === 'withdrawing' || intent.phase === 'crafting' || !pending)) {
      // Keep the journal open. A safe unchanged withdrawal is retried from its
      // original cursor; a proven conversion is committed above and resumes
      // from the cursor after that batch. Unknown deltas never reach here.
      const nextProgress = pending?.recoveryProgress ||
        (conversion ? (pending.progressAfter || operation.data.progress) : (pending?.progressBefore || operation.data.progress))
      let rejectedResult = operation.data.rejectedResult
      if (conversion || partialConversion) rejectedResult = null
      else if (intent.phase === 'crafting' && pending && operation.message === 'unexpected or unconfirmed craft result slot') {
        const same = rejectedResult?.stepIndex === nextProgress.stepIndex && rejectedResult.nextTrigger === nextProgress.nextTrigger
        rejectedResult = { ...nextProgress, count: same ? rejectedResult.count + 1 : 1 }
      }
      this.ledger.transaction(() => {
        if (conversion || partialConversion) {
          operation = this.ledger.checkpoint(operation.id, 'crafting', { ...operation.data, held: pending.before, pending })
          if (partialConversion) {
            operation = this.ledger.confirmPartial(operation.id, pending.stepId,
              pending.recoveryConsumed, pending.recoveryProduced, {
                ...operation.data, before: pending.before, after: intent.observed, held: intent.observed,
                pending: null, progress: nextProgress, physicalTotals: actual
              })
          } else {
            operation = this.ledger.confirm(operation.id, pending.stepId, pending.expectedConsumed,
              pending.recoveryProduced || difference(intent.observed, difference(pending.before, pending.expectedConsumed)), {
              ...operation.data, before: pending.before, after: intent.observed, held: [], pending: null,
              progress: nextProgress, physicalTotals: actual, recovery: true
            })
          }
        }
        operation = this.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null,
          progress: nextProgress, physicalTotals: actual, recoveryReconciled: true, rejectedResult })
      })
      this.debug('controller.recovery_resumable', {
        operationId: operation.id,
        conversionConfirmed: conversion,
        partialConversion,
        completedTriggers,
        progress: nextProgress
      })
      return { status: 'resumable', operationId: operation.id, ...nextProgress, conversionConfirmed: conversion }
    }
    // A crash/finish failure must not leave a committed conversion with the old
    // pre-conversion recovery intent. Roll back all ledger changes together.
    this.ledger.transaction(() => {
      if (conversion) {
        operation = this.ledger.checkpoint(operation.id, 'crafting', { ...operation.data, held: pending.before, pending })
        operation = this.ledger.confirm(operation.id, pending.stepId, pending.expectedConsumed,
          pending.recoveryProduced || difference(intent.observed, difference(pending.before, pending.expectedConsumed)), {
          ...operation.data, before: pending.before, after: intent.observed, held: [], pending: null,
          physicalTotals: actual, recovery: true
        })
      }
      operation = this.ledger.checkpoint(operation.id, 'ready', { ...operation.data, held: [], pending: null, physicalTotals: actual })
      this.ledger.finish(operation.id, 'failed', '中断的合成已安全回仓，可以重新提交。')
    })
    this.debug('controller.recovery_reconciled', {
      operationId: operation.id,
      conversionConfirmed: conversion,
      observed: this.summarizeItems(intent.observed || []),
      expected: this.summarizeItems(pending?.expectedProduced || [])
    })
    return { status: 'recovered', operationId: operation.id }
  }
}

module.exports = { CraftController, merge, same, converted }
