const { CushionLeaseRegistry } = require('./path/cushion-lease-registry')

function notifyTaskCancelled (task, reason) {
  if (typeof task.onCancelled !== 'function') return
  try {
    task.onCancelled(reason)
  } catch (error) {
    console.warn(`[task-pool] cancelled-task callback failed: ${error?.message || error}`)
  }
}

class AsyncMutex {
  constructor () {
    this.tail = Promise.resolve()
  }

  async run (fn, { signal } = {}) {
    signal?.throwIfAborted()
    const previous = this.tail
    let release
    this.tail = new Promise(resolve => { release = resolve })
    let detach
    try {
      if (signal) {
        await new Promise((resolve, reject) => {
          const onAbort = () => reject(signal.reason)
          detach = () => signal.removeEventListener('abort', onAbort)
          signal.addEventListener('abort', onAbort, { once: true })
          previous.then(resolve, reject)
          if (signal.aborted) onAbort()
        })
      } else await previous
    } catch (error) {
      // Skip this waiter only after its predecessor drains. Releasing now
      // would let later callers run concurrently with the current lock owner.
      previous.then(release, release)
      throw error
    } finally {
      detach?.()
    }
    try {
      signal?.throwIfAborted()
      return await fn()
    } finally {
      release()
    }
  }

  // 管理员强制清场用：抛弃当前等待链。持有者结束时的 release() 解析的是它自己
  // 捕获的那颗 promise，不受影响；新调用从空链起步。挂死在旧链上的等待者被
  // 一并放弃（配合 hardClearAll 抛弃对应任务），不会泄漏成新的阻塞。
  reset () {
    this.tail = Promise.resolve()
  }
}

class BotTaskPool {
  constructor (config = {}) {
    this.config = config
    this.workers = new Set()
    this.queue = []
    this.sequence = 0
    this.fused = false
    this.fuseDrain = null
    this.seenMessages = new Map()
    // Retain the execution lease even when death/reconnect changes worker.active
    // or unregisters a disconnected worker. Its network calls may still drain.
    this.inFlight = new Map()
    this.drainWaiters = new Set()
    this.packingDrainWaiters = new Set()
    this.packingRecoveryLeases = new Set()
    this.cushionLeaseRegistry = new CushionLeaseRegistry({
      ttlMs: config.travel?.cushion?.leaseTtlMs
    })
    this.warehouseMutex = new AsyncMutex()
    // barrelSlotLeases：chestId -> Map<botId, Set<槽位号>>，散装取货登记的
    // 任务占用：精确到桶内槽位，归登记的 bot 专用，任务结束即解除。
    this.warehouseState = { revision: 0, chestRevisions: new Map(), barrelSlotLeases: new Map() }
  }

  register (service) {
    this.workers.add(service)
    this.dispatch()
  }

  unregister (service) {
    const ownerId = String(service?.botId || '').trim().toLowerCase()
    const cushionCleanupPending = service?.hasActiveCushionTravel?.() === true
    if (ownerId && !cushionCleanupPending) this.cushionLeaseRegistry.releaseOwner(ownerId)
    this.workers.delete(service)
    this.dispatch()
  }

  cancelQueuedForWorker (worker) {
    const cancelled = []
    this.queue = this.queue.filter(task => {
      if (task.stickyWorker !== worker) return true
      cancelled.push(task)
      notifyTaskCancelled(task, 'worker-unavailable')
      task.resolve?.(null)
      return false
    })
    if (cancelled.length) this.dispatch()
    return cancelled.length
  }

  cancelQueuedCraftRecovery (botId) {
    const cancelled = []
    this.queue = this.queue.filter(task => {
      if (task.type !== 'craft_recovery' || task.stickyWorker?.botId !== botId) return true
      cancelled.push(task)
      notifyTaskCancelled(task, 'craft-recovery-cancelled')
      task.resolve?.(null)
      return false
    })
    if (cancelled.length) this.dispatch()
    return cancelled.length
  }

  acceptIncoming (username, message, source = '') {
    if (!String(message || '').trim().startsWith('!')) return true
    const now = Date.now()
    const localTtl = Math.max(500, Number(this.config.timing?.commandDedupeMs || 1500))
    // Public broadcasts can reach different bots several seconds apart. Keep
    // their shared claim longer without delaying private command retries.
    const ttl = source === 'public'
      ? Math.max(localTtl, Number(this.config.timing?.publicCommandDedupeMs || 10000))
      : localTtl
    const key = `${String(username).toLowerCase()}|${source}|${String(message).trim()}`
    if (now < (this.seenMessages.get(key) || 0)) return false
    this.seenMessages.set(key, now + ttl)
    for (const [entry, expiresAt] of this.seenMessages) {
      if (now >= expiresAt) this.seenMessages.delete(entry)
    }
    return true
  }

  enqueue (task) {
    return new Promise((resolve, reject) => {
      if (this.fused) {
        notifyTaskCancelled(task, 'fused')
        resolve(null)
        return
      }
      const queued = {
        ...task,
        id: ++this.sequence,
        resolve,
        reject,
        enqueuedAt: Date.now()
      }
      this.queue.push(queued)
      task.onQueued?.(this.queue.length)
      this.dispatch()
    })
  }

  beginFuse (reason = 'admin task fuse') {
    if (this.fuseDrain) return this.fuseDrain.result
    this.fused = true
    const cancelled = this.queue.splice(0)
    for (const task of cancelled) {
      notifyTaskCancelled(task, 'fused')
      task.resolve?.(null)
    }
    let resolveDrained
    const drained = new Promise(resolve => { resolveDrained = resolve })
    const result = { cancelledQueued: cancelled.length, stopRequested: 0, drained }
    this.fuseDrain = { result, resolveDrained }
    const workers = new Set([...this.inFlight.keys(), ...this.workers].filter(worker => worker.active))
    for (const worker of workers) {
      try {
        if (worker.cancelActiveTask?.(reason)) result.stopRequested++
      } catch (error) {
        console.warn(`[task-fuse] failed to stop ${worker.botId || worker.bot?.username || 'worker'}: ${error.message}`)
      }
    }
    this.resolveFuseDrain()
    return result
  }

  // 管理员同步前的定点强停：只停业务占仓任务（withdraw/deposit/craft/craft_recovery/
  // packing/packing_recovery），不动 sync 与救援类，也不用 beginFuse 的全量熔断
  // （熔断会把 sync 自己也拦下）。排队中的直接取消并结算；进行中的走
  // worker.cancelActiveTask（AbortController 中止，任务自身 finally 解除任务占用），
  // 之后轮询等 inFlight 清空——格子占用由任务自己释放，这里不代删。
  async cancelAndDrainWarehouseTasks (reason = 'admin sync') {
    const targets = new Set(['withdraw', 'deposit', 'craft', 'craft_recovery', 'packing', 'packing_recovery'])
    const isTarget = task => targets.has(task?.type)
    const cancelledQueued = []
    this.queue = this.queue.filter(task => {
      if (!isTarget(task)) return true
      cancelledQueued.push(task)
      notifyTaskCancelled(task, reason)
      task.resolve?.(null)
      return false
    })
    this.dispatch()
    let stopRequested = 0
    for (const [worker, task] of this.inFlight) {
      if (!isTarget(task)) continue
      try {
        if (worker.cancelActiveTask?.(reason)) stopRequested++
      } catch (error) {
        console.warn(`[task-fuse] failed to stop ${worker.botId || worker.bot?.username || 'worker'}: ${error.message}`)
      }
    }
    const deadline = Date.now() + 30000
    while (Date.now() < deadline) {
      if (![...this.inFlight.values()].some(isTarget)) {
        return { cancelledQueued: cancelledQueued.length, stopRequested, drained: true }
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
    return { cancelledQueued: cancelledQueued.length, stopRequested, drained: false }
  }

  resolveFuseDrain () {
    if (!this.fused || this.inFlight.size || this.packingRecoveryLeases.size) return
    const fuse = this.fuseDrain
    if (!fuse) return
    this.fused = false
    this.fuseDrain = null
    fuse.resolveDrained()
  }

  // !任务清空：连挂死任务一起强制清场。熔断只能"请求"运行任务停止，任务若
  // 卡死在不可取消的 await 上（2026-12-04 事故：合成回库恢复重试全程持有仓库
  // 大锁，所有存货在选桶处无限等锁），熔断永远清不掉。这里做硬复位：抛弃
  // 任务链、强制解除 worker 占坑、重置仓库大锁等待链与桶级占用表。
  hardClearAll (reason = '!任务清空') {
    const cancelled = this.queue.splice(0)
    for (const task of cancelled) {
      notifyTaskCancelled(task, reason)
      task.resolve?.(null)
    }
    let stopRequested = 0
    for (const worker of this.workers) {
      try {
        if (worker.cancelActiveTask?.(reason)) stopRequested++
      } catch (error) {
        console.warn(`[task-clear] failed to stop ${worker.botId || worker.bot?.username || 'worker'}: ${error.message}`)
      }
    }
    const inFlightCleared = this.inFlight.size
    for (const [worker, task] of this.inFlight) {
      try { task.resolve?.(null) } catch {}
      if (worker) worker.active = null
    }
    this.inFlight.clear()
    this.packingRecoveryLeases.clear()
    this.fused = false
    this.fuseDrain = null
    if (this.warehouseMutex?.reset) this.warehouseMutex.reset()
    this.warehouseState?.barrelLeases?.clear?.()
    this.resolveCraftDrainWaiters()
    this.resolvePackingDrainWaiters()
    this.dispatch()
    return { cancelledQueued: cancelled.length, stopRequested, inFlightCleared }
  }

  eligibleWorkerForTask (task) {
    // Craft recovery is bound to the bot that owns its physical inventory and
    // durable journal. Unlike ordinary private tasks, it must never fall back.
    if (task.type === 'craft_recovery' || task.type === 'packing_recovery' || (task.type === 'craft' && task.resumeOperationId)) {
      const original = task.stickyWorker
      const sticky = this.workers.has(original) ? original : original?.botId
        ? [...this.workers].find(worker => worker.botId === original.botId)
        : null
      if (!sticky) return null
      return sticky.ready && !sticky.connectionInvalidated && !sticky.active && !this.inFlight.has(sticky) &&
        !(sticky.botId && this.hasInFlightPacking(sticky.botId)) &&
        !(sticky.botId && this.hasInFlightCraft(sticky.botId)) && !sticky.recoveringFromDeath && !sticky.emergencyRescueActive ? sticky : null
    }
    // 私聊进来的业务任务优先发给接收私信的机器人；它忙或身上挂着未恢复的
    // 合成记录时，退回任意空闲机器人，避免一条恢复循环把队列粘死
    // （2026-11-22 活塞恢复期间全站排队，空闲机器人空转 19 分钟）。
    const sticky = task.stickyWorker && this.workers.has(task.stickyWorker) ? task.stickyWorker : null
    const available = candidate => candidate.ready && !candidate.active && !this.inFlight.has(candidate) &&
      !(candidate.botId && this.hasInFlightPacking(candidate.botId)) &&
      !candidate.recoveringFromDeath && !candidate.emergencyRescueActive &&
      !candidate.db?.hasPendingCraft?.(candidate.botId)
    if (sticky && available(sticky)) return sticky
    return [...this.workers].find(available) || null
  }

  hasInFlightPacking (botId = '') {
    return [...this.packingRecoveryLeases].some(worker => !botId || worker.botId === botId) || [...this.inFlight].some(([worker, task]) =>
      (task.type === 'packing' || task.type === 'packing_recovery') && (!botId || worker.botId === botId))
  }

  async withPackingRecoveryLease (worker, fn) {
    if (this.hasInFlightPacking(worker.botId)) throw new Error('Previous packing calls must drain before lifecycle recovery')
    this.packingRecoveryLeases.add(worker)
    try { return await fn() } finally {
      this.packingRecoveryLeases.delete(worker)
      this.resolvePackingDrainWaiters()
      this.resolveFuseDrain()
      this.dispatch()
    }
  }

  waitForPackingDrain (botId = '') {
    if (!this.hasInFlightPacking(botId)) return Promise.resolve()
    return new Promise(resolve => this.packingDrainWaiters.add({ botId, resolve }))
  }

  resolvePackingDrainWaiters () {
    for (const waiter of this.packingDrainWaiters) {
      if (!this.hasInFlightPacking(waiter.botId)) {
        this.packingDrainWaiters.delete(waiter)
        waiter.resolve()
      }
    }
  }

  hasInFlightCraft (botId = '') {
    return [...this.inFlight].some(([worker, task]) =>
      (task.type === 'craft' || task.type === 'craft_recovery') && (!botId || worker.botId === botId))
  }

  waitForCraftDrain (botId = '') {
    if (!this.hasInFlightCraft(botId)) return Promise.resolve()
    return new Promise(resolve => this.drainWaiters.add({ botId, resolve }))
  }

  resolveCraftDrainWaiters () {
    for (const waiter of this.drainWaiters) {
      if (!this.hasInFlightCraft(waiter.botId)) {
        this.drainWaiters.delete(waiter)
        waiter.resolve()
      }
    }
  }

  snapshot () {
    const active = [...this.workers]
      .filter(worker => worker.active)
      .map(worker => ({ ...worker.active, botName: worker.bot.username }))
    return {
      queued: this.queue.map(task => ({
        id: task.id,
        type: task.type,
        username: task.username,
        stickyBotName: this.workers.has(task.stickyWorker) ? task.stickyWorker.bot.username : ''
      })),
      active,
      onlineBots: this.workers.size
    }
  }

  dispatch () {
    if (this.fused) return
    // A queued exclusive request may be bypassed, but a running one owns the
    // pool until its original promise drains (including disconnect cleanup).
    if ([...this.inFlight.values()].some(task => task.exclusive)) return
    for (let index = 0; index < this.queue.length; index++) {
      const task = this.queue[index]
      // Only one craft runs at a time, but its long execution must not hold
      // the whole pool. Recovery/admin tasks can still request full exclusion.
      if (task.type === 'craft' && this.hasInFlightCraft()) continue
      const worker = this.eligibleWorkerForTask(task)
      // Pending exclusive requests do not starve ordinary tasks while waiting
      // for the pool to become idle. Once started, the guard above protects it.
      if (task.exclusive) {
        if (this.inFlight.size || [...this.workers].some(current => current.active) || !worker) continue
        this.queue.splice(index, 1)
        this.run(worker, task)
        return
      }
      if (!worker) continue
      this.queue.splice(index, 1)
      index--
      this.run(worker, task)
    }
  }

  async run (worker, task) {
    this.inFlight.set(worker, task)
    try {
      const result = await worker.runExclusive(task.username, task.type, () => task.run(worker), {
        taskId: task.id,
        commandLogId: task.commandLogId || 0,
        exclusive: Boolean(task.exclusive),
        resumeOperationId: task.resumeOperationId
      })
      task.resolve(result)
    } catch (error) {
      if (task.rejectOnError) {
        task.reject(error)
      } else {
        worker.handleCommandError(task.username, error)
        task.resolve(null)
      }
    } finally {
      this.inFlight.delete(worker)
      this.resolveCraftDrainWaiters()
      this.resolvePackingDrainWaiters()
      this.resolveFuseDrain()
      this.dispatch()
    }
  }
}

module.exports = { AsyncMutex, BotTaskPool }
