const { AsyncLocalStorage } = require('node:async_hooks')
const { setTimeout: delay } = require('node:timers/promises')
const { CushionLeaseRegistry } = require('./path/cushion-lease-registry')

function isStorageTask (task) {
  return task.type === 'withdraw' || task.type === 'deposit'
}

function notifyTaskCancelled (task, reason) {
  if (typeof task.onCancelled !== 'function') return
  try {
    task.onCancelled(reason)
  } catch (error) {
    console.warn(`[task-pool] cancelled-task callback failed: ${error?.message || error}`)
  }
}

async function waitForTurn (turn, signal) {
  if (!signal) return turn
  signal.throwIfAborted()
  let detach
  try {
    return await new Promise((resolve, reject) => {
      const onAbort = () => reject(signal.reason)
      detach = () => signal.removeEventListener('abort', onAbort)
      signal.addEventListener('abort', onAbort, { once: true })
      turn.then(resolve, reject)
    })
  } finally {
    detach?.()
  }
}

class AsyncMutex {
  constructor () {
    this.tail = Promise.resolve()
  }

  async acquire ({ signal } = {}) {
    signal?.throwIfAborted()
    const previous = this.tail
    let release
    this.tail = new Promise(resolve => { release = resolve })
    try {
      await waitForTurn(previous, signal)
    } catch (error) {
      // Skip this waiter only after its predecessor drains. Releasing now
      // would let later callers run concurrently with the current lock owner.
      previous.then(release, release)
      throw error
    }
    if (!signal?.aborted) return release
    release()
    signal.throwIfAborted()
  }

  async run (fn, options) {
    const release = await this.acquire(options)
    try {
      options?.signal?.throwIfAborted()
      return await fn()
    } finally {
      release()
    }
  }

}

class KeyedMutex {
  constructor () {
    this.keys = new Map()
    this.sharedKeys = new Map()
  }

  async acquire (key, options) {
    if (!this.keys.has(key)) this.keys.set(key, { mutex: new AsyncMutex(), users: 0 })
    const entry = this.keys.get(key)
    entry.users++
    const leave = () => {
      if (--entry.users === 0) this.keys.delete(key)
    }
    try {
      const release = await entry.mutex.acquire(options)
      return () => {
        release()
        leave()
      }
    } catch (error) {
      leave()
      throw error
    }
  }

  async run (key, fn) {
    const release = await this.acquire(key)
    try { return await fn() } finally { release() }
  }

  // Several deposits can collect at the same player, while a withdrawal
  // waits until every collector there has left.
  async acquireShared (key, { signal } = {}) {
    if (!this.sharedKeys.has(key)) {
      const controller = new AbortController()
      this.sharedKeys.set(key, { controller, ready: this.acquire(key, { signal: controller.signal }), users: 0 })
    }
    const entry = this.sharedKeys.get(key)
    entry.users++
    const leave = () => {
      if (--entry.users > 0) return
      this.sharedKeys.delete(key)
      entry.controller.abort()
      entry.ready.then(release => release(), () => {})
    }
    try {
      await waitForTurn(entry.ready, signal)
      signal?.throwIfAborted()
      return leave
    } catch (error) {
      leave()
      throw error
    }
  }
}

class BotTaskPool {
  constructor (config = {}) {
    this.config = config
    this.workers = new Set()
    this.queue = []
    this.scheduledCraftParts = new Set()
    this.sequence = 0
    this.fused = false
    this.fuseDrain = null
    this.seenMessages = new Map()
    // Retain the execution lease even when death/reconnect changes worker.active
    // or unregisters a disconnected worker. Its network calls may still drain.
    this.inFlight = new Map()
    this.activeStoragePlayers = new Set()
    this.playerDeliveries = new KeyedMutex()
    this.ownerDeposits = new KeyedMutex()
    this.depositSlotReservations = new Map()
    this.drainWaiters = new Set()
    this.packingDrainWaiters = new Set()
    this.packingRecoveryLeases = new Set()
    this.cushionLeaseRegistry = new CushionLeaseRegistry({
      ttlMs: config.travel?.cushion?.leaseTtlMs
    })
    this.warehouseMutex = new AsyncMutex()
    // barrelSlotLeases：chestId -> Map<任务, Set<槽位号>>，散装取货登记的
    // 任务占用：精确到桶内槽位，归登记的 bot 专用，任务结束即解除。
    this.warehouseState = { taskContext: new AsyncLocalStorage(), revision: 0, chestRevisions: new Map(), barrelSlotLeases: new Map() }
  }

  reserveDepositSlots (owner, available, limit) {
    const reserved = this.depositSlotReservations.get(owner) || 0
    const slots = Math.max(0, Math.min(available - reserved, limit))
    if (!slots) return null
    this.depositSlotReservations.set(owner, reserved + slots)
    return {
      slots,
      release: () => {
        const remaining = this.depositSlotReservations.get(owner) - slots
        if (remaining > 0) this.depositSlotReservations.set(owner, remaining)
        else this.depositSlotReservations.delete(owner)
      }
    }
  }

  register (service) {
    this.workers.add(service)
    this.dispatch()
  }

  unregister (service) {
    const ownerId = String(service?.botId || '').trim().toLowerCase()
    const cushionCleanupPending = service?.hasActiveCushionTravel?.() === true
    const registered = this.workers.delete(service)
    const replacement = [...this.workers].some(worker => String(worker.botId || '').trim().toLowerCase() === ownerId)
    if (registered && ownerId && !replacement && !cushionCleanupPending) this.cushionLeaseRegistry.releaseOwner(ownerId)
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
    // 私聊指令不做时间窗去重：收信 bot 只有一个，1500ms 窗口会把玩家的快速
    // 重发也吞掉（2026-12 实测两天 110 条私聊全部只经 messagestr:private 单路
    // 进入，窗口没有防到任何重复投递）。去重只保留给公屏/craft-debug 这类
    // 多 bot 共享的场景：同一句公屏指令每只 bot 都会收到，靠这张进程级表
    // 让恰好一只受理。
    if (String(source || '').startsWith('private:')) return true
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
      if (this.reloadStopping) {
        notifyTaskCancelled(task, 'hot-reload')
        reject(new Error('机器人即将重启，请上线后重试。'))
        return
      }
      if (this.fused) {
        notifyTaskCancelled(task, 'fused')
        resolve(null)
        return
      }
      const queued = {
        ...task,
        storagePlayer: isStorageTask(task) ? String(task.username || '').trim().toLowerCase() : '',
        id: ++this.sequence,
        resolve,
        reject,
        enqueuedAt: Date.now()
      }
      this.queue.push(queued)
      this.dispatch()
      const position = this.queuedPositionFor(queued)
      if (position > 0) task.onQueued?.(position)
    })
  }

  queuedPositionFor (queued) {
    const index = this.queue.indexOf(queued)
    if (index < 0) return 0
    let position = 1
    const isCraft = queued.type === 'craft'
    for (let i = 0; i < index; i++) {
      const ahead = this.queue[i]
      // 非合成任务在 dispatch 中会绕过被合成槽位/存取优先策略挡住的普通合成任务，
      // 不应把这些不会阻塞当前任务的合成项计入“前面还有 N 个任务”。
      if (!isCraft && ahead.type === 'craft' && !ahead.exclusive) continue
      position++
    }
    return position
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
    const workers = new Set([...this.inFlight.keys(), ...this.packingRecoveryLeases, ...[...this.workers].filter(worker => worker.active)])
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
    const targets = new Set(['withdraw', 'deposit', 'craft', 'craft_recovery', 'packing', 'packing_recovery', 'warehouse_recovery'])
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
    const stopping = new Set(this.packingRecoveryLeases)
    for (const [worker, task] of this.inFlight) if (isTarget(task)) stopping.add(worker)
    for (const worker of stopping) {
      try {
        if (worker.cancelActiveTask?.(reason)) stopRequested++
      } catch (error) {
        console.warn(`[task-fuse] failed to stop ${worker.botId || worker.bot?.username || 'worker'}: ${error.message}`)
      }
    }
    const deadline = Date.now() + 30000
    while (true) {
      const pending = new Set(this.packingRecoveryLeases)
      for (const [worker, task] of this.inFlight) if (isTarget(task)) pending.add(worker)
      const pendingBots = [...pending].map(worker => worker.botId || worker.bot?.username || '未知机器人')
      if (!pending.size || Date.now() >= deadline) {
        return { cancelledQueued: cancelledQueued.length, stopRequested, drained: !pending.size, pendingBots }
      }
      await new Promise(resolve => setTimeout(resolve, 200))
    }
  }

  resolveFuseDrain () {
    if (!this.fused || this.inFlight.size || this.packingRecoveryLeases.size) return
    const fuse = this.fuseDrain
    if (!fuse) return
    this.fused = false
    this.fuseDrain = null
    fuse.resolveDrained()
  }

  // 排队任务立即取消。在途任务保留 worker、仓位和锁，直至原调用退出。
  hardClearAll (reason = '!任务清空') {
    const cancelled = this.queue.splice(0)
    for (const task of cancelled) {
      notifyTaskCancelled(task, reason)
      task.resolve?.(null)
    }
    let stopRequested = 0
    for (const worker of new Set([...this.workers, ...this.inFlight.keys(), ...this.packingRecoveryLeases])) {
      try {
        if (worker.cancelActiveTask?.(reason)) stopRequested++
      } catch (error) {
        console.warn(`[task-clear] failed to stop ${worker.botId || worker.bot?.username || 'worker'}: ${error.message}`)
      }
    }
    return { cancelledQueued: cancelled.length, stopRequested, draining: new Set([...this.inFlight.keys(), ...this.packingRecoveryLeases]).size }
  }

  isWorkerDraining (worker) {
    if (this.inFlight.has(worker) || this.packingRecoveryLeases.has(worker)) return true
    if (!worker.botId) return false
    return [...this.inFlight.keys(), ...this.packingRecoveryLeases].some(other => other.botId === worker.botId)
  }

  availableWorker (candidate) {
    return candidate.ready && !candidate.connectionInvalidated && !candidate.active && !this.isWorkerDraining(candidate) &&
      !candidate.deathContext && !candidate.recoveringFromDeath && !candidate.emergencyRescueActive &&
      !candidate.db?.hasPendingCraft?.(candidate.botId) &&
      // !停止 后本 bot 不接新任务（正在执行的照常完成）；!开始 恢复。
      !candidate.paused
  }

  onlineWorkers () {
    return [...this.workers].filter(worker => worker.ready && !worker.connectionInvalidated)
  }

  craftLimit (online = this.onlineWorkers()) {
    const slots = online.length === 1 ? 1 : Math.floor(online.length / 2)
    return Math.min(slots, online.filter(worker => !worker.paused && worker.config?.craft?.enabled !== false).length)
  }

  craftCapacity (online = this.onlineWorkers()) {
    const running = [...this.inFlight.entries()]
      .filter(([worker, task]) => !worker?.connectionInvalidated && (task.type === 'craft' || task.type === 'craft_recovery'))
      .length
    const idle = online.filter(worker => this.availableWorker(worker) && worker.config?.craft?.enabled !== false).length
    return Math.max(0, Math.min(this.craftLimit(online) - running, idle))
  }

  eligibleWorkerForTask (task) {
    // Craft recovery is bound to the bot that owns its physical inventory and
    // durable journal. Unlike ordinary private tasks, it must never fall back.
    if (task.type === 'craft_recovery' || task.type === 'packing_recovery') {
      const original = task.stickyWorker
      const sticky = this.workers.has(original) ? original : original?.botId
        ? [...this.workers].find(worker => worker.botId === original.botId)
        : null
      if (!sticky) return null
      return sticky.ready && !sticky.connectionInvalidated && !sticky.active && !this.isWorkerDraining(sticky) && !sticky.deathContext && !sticky.recoveringFromDeath && !sticky.emergencyRescueActive ? sticky : null
    }
    // 私聊进来的业务任务优先发给接收私信的机器人；它忙或身上挂着未恢复的
    // 合成记录时，退回任意空闲机器人，避免一条恢复循环把队列粘死
    // （2026-11-22 活塞恢复期间全站排队，空闲机器人空转 19 分钟）。
    const sticky = task.stickyWorker && this.workers.has(task.stickyWorker) ? task.stickyWorker : null
    const available = candidate => this.availableWorker(candidate) && (task.type !== 'craft' || candidate.config?.craft?.enabled !== false)
    if (sticky && available(sticky)) return sticky
    return [...this.workers].find(available) || null
  }

  hasInFlightPacking (botId = '') {
    return [...this.packingRecoveryLeases].some(worker => !botId || worker.botId === botId) || [...this.inFlight].some(([worker, task]) =>
      (task.type === 'packing' || task.type === 'packing_recovery') && (!botId || worker.botId === botId))
  }

  // 上线与复活不是玩家排队指令。它们同样要等旧连接退出，并在实际恢复期间占住本账号。
  async withLifecycleRecovery (worker, fn) {
    while (!worker.connectionInvalidated && !this.reloadStopping) {
      if (!this.fused && !this.isWorkerDraining(worker) && ![...this.inFlight.values()].some(task => task.exclusive)) {
        const task = { type: 'warehouse_recovery', botId: worker.botId }
        this.inFlight.set(worker, task)
        try { return await this.warehouseState.taskContext.run(task, fn) } finally { this.finishRun(worker, task) }
      }
      await delay(200, undefined, { signal: worker.warehouse?.connectionAbortController?.signal })
    }
  }

  async withPackingRecoveryLease (worker, fn) {
    if (this.reloadStopping) throw new Error('机器人即将重启，请上线后恢复装盒。')
    const current = this.warehouseState.taskContext.getStore()
    const busy = [...this.inFlight].some(([other, task]) =>
      (task.exclusive || (worker.botId && other.botId === worker.botId)) && task !== current)
    if (busy || this.hasInFlightPacking(worker.botId)) throw new Error('Previous packing calls must drain before lifecycle recovery')
    this.packingRecoveryLeases.add(worker)
    try { return await this.warehouseState.taskContext.run({ botId: worker.botId }, fn) } finally {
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
    if (this.fused || this.reloadStopping) return
    // A queued exclusive request may be bypassed, but a running one owns the
    // pool until its original promise drains (including disconnect cleanup).
    if ([...this.inFlight.values()].some(task => task.exclusive)) return
    let craftCapacity, preferStorage
    for (let index = 0; index < this.queue.length; index++) {
      if (index === 0) {
        const online = this.onlineWorkers()
        craftCapacity = this.queue.some(task => task.type === 'craft') ? this.craftCapacity(online) : 0
        preferStorage = online.length > 1 && craftCapacity > 0 &&
          this.queue.some(task => isStorageTask(task) && !task.exclusive && !this.activeStoragePlayers.has(task.storagePlayer))
      }
      const task = this.queue[index]
      if (task.storagePlayer && this.activeStoragePlayers.has(task.storagePlayer)) continue
      if (task.type === 'craft' && (craftCapacity === 0 || (preferStorage && !task.exclusive))) continue
      const worker = this.eligibleWorkerForTask(task)
      // Pending exclusive requests do not starve ordinary tasks while waiting
      // for the pool to become idle. Once started, the guard above protects it.
      if (task.exclusive) {
        if (this.inFlight.size || this.packingRecoveryLeases.size || [...this.workers].some(current => current.active) || !worker) continue
        this.queue.splice(index, 1)
        this.run(worker, task)
        return
      }
      if (!worker) continue
      this.queue.splice(index, 1)
      index = -1
      if (task.createParallelBatch && task.maxBots > 1) this.runStorageBatch(worker, task)
      else this.run(worker, task)
    }
  }

  storageBatchWorkers (first, limit) {
    const workers = [first]
    for (const candidate of this.workers) {
      if (workers.length >= limit) break
      if (this.availableWorker(candidate) &&
        !workers.some(worker => worker === candidate || (candidate.botId && candidate.botId === worker.botId))) {
        workers.push(candidate)
      }
    }
    return workers
  }

  async runStorageBatch (first, task) {
    if (task.storagePlayer) this.activeStoragePlayers.add(task.storagePlayer)
    try {
      let workers = this.storageBatchWorkers(first, task.maxBots)
      let batch
      if (workers.length > 1 && task.prepareParallelBatch) {
        first = workers.find(worker => worker.warehouse?.isNearKnownWarehouse?.()) || first
        for (let attempt = 0; ; attempt++) {
          task.botId = first.botId
          this.inFlight.set(first, task)
          let prepared
          try {
            prepared = await this.runWorker(first, task, task.prepareParallelBatch)
          } finally {
            this.inFlight.delete(first)
          }
          if (!prepared || this.fused || this.reloadStopping || !this.workers.has(first) || !this.availableWorker(first)) {
            notifyTaskCancelled(task, 'worker-unavailable')
            task.resolve(null)
            return
          }
          // Other Bots can take work while the first Bot plans. Only claim those
          // still idle when the actual backpack batches are ready.
          workers = this.storageBatchWorkers(first, task.maxBots)
          batch = task.createParallelBatch(workers.length, prepared)
          try {
            this.warehouseState.taskContext.run(task, () => batch.validate?.())
            break
          } catch (error) {
            if (error.code !== 'WITHDRAW_SOURCE_CHANGED' || attempt > 0) throw error
          }
        }
      } else if (workers.length > 1) {
        batch = task.createParallelBatch(workers.length)
      }
      if (!batch || (!task.prepareParallelBatch && batch.runs.length < 2)) {
        await this.run(first, { ...task, storagePlayer: null })
        return
      }
      if (batch.begin?.() === false) {
        task.resolve(null)
        return
      }
      const jobs = batch.runs.map((run, index) => ({
        worker: workers[index],
        part: {
          ...task,
          id: index === 0 ? task.id : ++this.sequence,
          storagePlayer: null,
          rejectOnError: true,
          run
        }
      }))
      batch.reserve?.(jobs)
      // Reserve all workers before starting any run. A part may trigger dispatch
      // again while entering runExclusive, before its first await.
      const promises = jobs.map(({ worker, part }) => new Promise((resolve, reject) => {
        part.resolve = resolve
        part.reject = reject
        this.inFlight.set(worker, part)
      }))
      const settled = Promise.allSettled(promises)
      for (const { worker, part } of jobs) this.run(worker, part)
      task.resolve({ parts: await settled })
    } catch (error) {
      task.reject(error)
    } finally {
      if (task.storagePlayer) this.activeStoragePlayers.delete(task.storagePlayer)
      this.resolveFuseDrain()
      this.dispatch()
    }
  }

  runWorker (worker, task, run) {
    return this.warehouseState.taskContext.run(task, () => worker.runExclusive(task.username, task.type, () => run(worker), {
      taskId: task.id,
      enqueuedAt: task.enqueuedAt,
      startedAt: Date.now(),
      commandLogId: task.commandLogId || 0,
      exclusive: Boolean(task.exclusive)
    }))
  }

  async run (worker, task) {
    task.botId = worker.botId
    const serializedPlayer = task.serializeStorage && task.storagePlayer
    if (serializedPlayer) this.activeStoragePlayers.add(serializedPlayer)
    this.inFlight.set(worker, task)
    try {
      let result
      try {
        result = await this.runWorker(worker, task, task.run)
      } finally {
        task.releaseReservation?.()
      }
      task.resolve(result)
    } catch (error) {
      if (task.rejectOnError) {
        task.reject(error)
      } else {
        worker.handleCommandError(task.username, error)
        task.resolve(null)
      }
    } finally {
      if (serializedPlayer) this.activeStoragePlayers.delete(serializedPlayer)
      this.finishRun(worker, task)
    }
  }

  finishRun (worker, task) {
    if (this.inFlight.get(worker) === task) this.inFlight.delete(worker)
    this.resolveCraftDrainWaiters()
    this.resolvePackingDrainWaiters()
    this.resolveFuseDrain()
    this.dispatch()
  }
}

module.exports = { AsyncMutex, BotTaskPool }
