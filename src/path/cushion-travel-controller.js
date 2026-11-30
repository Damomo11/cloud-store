'use strict'

const { sleep: defaultSleep } = require('../utils')
const {
  distanceBetween,
  normalizeCushionName,
  planCushionHop
} = require('./cushion-candidate-planner')
const { CushionClickPacer } = require('./cushion-click-pacer')
const { cushionLeaseKey } = require('./cushion-lease-registry')

function finiteRange (value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function copyPosition (position) {
  if (!position) return null
  return { x: Number(position.x), y: Number(position.y), z: Number(position.z) }
}

function finitePosition (position) {
  return Boolean(position) &&
    Number.isFinite(Number(position.x)) &&
    Number.isFinite(Number(position.y)) &&
    Number.isFinite(Number(position.z))
}

function samePosition (left, right) {
  return finitePosition(left) && finitePosition(right) &&
    Number(left.x) === Number(right.x) &&
    Number(left.y) === Number(right.y) &&
    Number(left.z) === Number(right.z)
}

function cushionError (code, message, cause = null) {
  const error = new Error(message, cause ? { cause } : undefined)
  error.code = code
  return error
}

class CushionTravelController {
  constructor ({
    bot,
    botId,
    config = {},
    leaseRegistry,
    isEnabled = () => false,
    logger = () => {},
    now = Date.now,
    sleep = defaultSleep
  } = {}) {
    if (!bot || typeof bot.useOn !== 'function') throw new TypeError('cushion travel requires a Mineflayer bot')
    if (!leaseRegistry) throw new TypeError('cushion travel requires a lease registry')
    const settings = config.travel?.cushion || {}
    this.bot = bot
    this.botId = String(botId || bot.username || 'bot').toLowerCase()
    this.config = config
    this.leaseRegistry = leaseRegistry
    this.isEnabled = isEnabled
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.now = now
    this.sleep = sleep
    this.mountTimeoutMs = finiteRange(settings.mountTimeoutMs, 1500, 1, 60000)
    this.landingTimeoutMs = finiteRange(settings.landingTimeoutMs, 500, 1, 5000)
    this.lateMountGraceMs = finiteRange(settings.lateMountGraceMs, 1000, 1, 60000)
    this.dismountTimeoutMs = finiteRange(settings.dismountTimeoutMs, 800, 1, 60000)
    this.dismountAttempts = Math.floor(finiteRange(settings.dismountAttempts, 2, 1, 2))
    this.maxHops = Math.floor(finiteRange(settings.maxHops, 128, 1, 128))
    this.progressEpsilon = finiteRange(settings.progressEpsilon, 0.05, 0, 6)
    this.pacer = new CushionClickPacer({
      intervalMs: settings.clickIntervalMs,
      now,
      sleep
    })
    this.active = null
  }

  dimension () {
    return String(this.bot.game?.dimension ?? this.bot.game?.dimensionName ?? 'unknown')
  }

  approach ({ target, maxHops = this.maxHops, arrivalRadius = 2 } = {}) {
    return this.runApproach({ target, maxHops, arrivalRadius })
  }

  async runApproach ({ target, maxHops, arrivalRadius }) {
    if (!finitePosition(target)) throw new TypeError('cushion travel target must contain finite coordinates')
    const cleanTarget = copyPosition(target)
    const start = copyPosition(this.bot.entity?.position)
    const dimension = this.dimension()
    const startedAt = this.now()
    if (!this.isEnabled()) {
      const result = this.makeResult({
        outcome: 'disabled',
        reason: 'CUSHION_MODE_DISABLED',
        start,
        end: copyPosition(this.bot.entity?.position),
        hops: 0,
        clicks: 0
      })
      this.logRoute({
        timestamp: new Date().toISOString(),
        botId: this.botId,
        dimension,
        target: cleanTarget,
        start,
        end: result.end,
        hops: result.hops,
        clicks: result.clicks,
        elapsedMs: this.now() - startedAt,
        outcome: result.outcome,
        fallbackPath: !this.bot.vehicle && result.outcome !== 'arrived',
        reason: result.reason
      })
      return result
    }
    if (this.active) throw new Error('cushion travel is already active for this bot')

    const state = {
      cancelledReason: '',
      clicks: 0,
      currentLease: null,
      hops: 0,
      leases: new Map(),
      visited: new Set(),
      wakeWaiters: new Set()
    }
    this.active = state
    const radius = finiteRange(arrivalRadius, 2, 0, 6)
    const hopLimit = Math.floor(finiteRange(maxHops, this.maxHops, 1, 128))
    let outcome = 'exhausted'
    let reason = 'HOP_LIMIT'

    try {
      this.cancelPathfinder()
      for (let index = 0; index < hopLimit; index++) {
        if (this.checkpoint()) {
          reason = 'CANCELLED'
          break
        }
        if (distanceBetween(this.bot.entity.position, cleanTarget) <= radius) {
          outcome = 'arrived'
          reason = ''
          break
        }
        let transition
        while (true) {
          const candidate = this.planCandidate(cleanTarget, state)
          if (!candidate) {
            reason = 'NO_CANDIDATE'
            break
          }
          state.visited.add(candidate.key)
          transition = await this.performHop(candidate, state)
          if (transition.retry) continue
          if (!transition.ok) {
            reason = transition.reason
            break
          }
          break
        }
        if (!transition?.ok) break
        if (distanceBetween(this.bot.entity.position, cleanTarget) <= radius) {
          outcome = 'arrived'
          reason = ''
          break
        }
      }
    } catch (error) {
      outcome = 'exhausted'
      reason = error?.code || 'CUSHION_ROUTE_ERROR'
      this.safeLog({
        event: 'route_error',
        reason,
        message: error?.message || String(error)
      })
    }

    let cleanupError = null
    try {
      await this.cleanup(state)
    } catch (error) {
      cleanupError = error
      outcome = 'exhausted'
      reason = error?.code || 'CUSHION_CLEANUP_ERROR'
    }

    const result = this.makeResult({
      outcome,
      reason,
      start,
      end: copyPosition(this.bot.entity?.position),
      hops: state.hops,
      clicks: state.clicks
    })
    this.logRoute({
      timestamp: new Date().toISOString(),
      botId: this.botId,
      dimension,
      target: cleanTarget,
      start,
      end: result.end,
      hops: result.hops,
      clicks: result.clicks,
      elapsedMs: this.now() - startedAt,
      outcome: result.outcome,
      fallbackPath: !cleanupError && !this.bot.vehicle && result.outcome !== 'arrived',
      reason: result.reason
    })
    if (cleanupError) throw cleanupError
    return result
  }

  makeResult ({ outcome, reason, start, end, hops, clicks }) {
    return {
      outcome,
      start,
      end,
      hops,
      clicks,
      reason,
      dismounted: !this.bot.vehicle
    }
  }

  checkpoint () {
    if (!this.isEnabled()) this.abort('mode disabled')
    return Boolean(this.active?.cancelledReason)
  }

  abort (reason = 'cancelled') {
    if (!this.active) return false
    if (!this.active.cancelledReason) this.active.cancelledReason = String(reason || 'cancelled')
    for (const wake of [...this.active.wakeWaiters]) wake()
    return true
  }

  planCandidate (target, state) {
    const dimension = this.dimension()
    while (true) {
      const planned = planCushionHop({
        entities: this.bot.entities,
        current: this.bot.entity?.position,
        target,
        dimension,
        radius: 6,
        progressEpsilon: this.progressEpsilon,
        visited: state.visited,
        isAvailable: key => {
          this.leaseRegistry.prune()
          const lease = this.leaseRegistry.leases.get(key)
          return !lease || lease.ownerId === this.botId
        }
      })
      if (!planned) return null
      const candidate = {
        ...planned,
        dimension,
        entityId: Number(planned.entity.id),
        position: copyPosition(planned.position)
      }

      // Capture and validate the entity snapshot before reserving its coordinate.
      this.validateCandidate(candidate)
      const lease = this.leaseRegistry.tryAcquire({
        ownerId: this.botId,
        dimension: candidate.dimension,
        x: candidate.position.x,
        y: candidate.position.y,
        z: candidate.position.z
      })
      if (lease) {
        candidate.lease = lease
        state.leases.set(candidate.key, lease)
        return candidate
      }
      state.visited.add(candidate.key)
    }
  }

  async performHop (candidate, state) {
    let wait = null
    try {
      this.validateCandidate(candidate)
      if (typeof this.bot.lookAt === 'function') {
        const position = candidate.position
        await this.bot.lookAt({ x: position.x, y: position.y + 0.125, z: position.z }, true)
      }
      this.validateCandidate(candidate)
      if (this.checkpoint()) return { ok: false, reason: 'CANCELLED' }

      const lease = this.leaseRegistry.tryAcquire({
        ownerId: this.botId,
        dimension: candidate.dimension,
        x: candidate.position.x,
        y: candidate.position.y,
        z: candidate.position.z
      })
      if (!lease) {
        this.leaseRegistry.release(candidate.lease)
        state.leases.delete(candidate.key)
        state.visited.add(candidate.key)
        return { ok: false, retry: true, reason: 'CUSHION_LEASE_LOST' }
      }
      if (lease !== candidate.lease) {
        this.leaseRegistry.release(candidate.lease)
        state.leases.delete(candidate.key)
        state.leases.set(candidate.key, lease)
        candidate.lease = lease
      }

      await this.pacer.run(() => {
        this.validateCandidate(candidate)
        wait = this.createMountWait(candidate.entityId, this.mountTimeoutMs, state)
        state.clicks++
        this.bot.useOn(candidate.entity)
      })
      if (!wait) throw new Error('cushion click did not start')
      const first = await wait.promise
      wait.cancel()
      if (first === 'cancelled') return { ok: false, reason: 'CANCELLED' }
      if (first === 'mounted') return this.acceptMount(candidate, state)
      if (this.checkpoint()) return { ok: false, reason: 'CANCELLED' }

      const late = this.createMountWait(Number(candidate.entity.id), this.lateMountGraceMs, state)
      const lateResult = await late.promise
      late.cancel()
      if (lateResult === 'cancelled') return { ok: false, reason: 'CANCELLED' }
      if (lateResult === 'mounted') {
        return { ok: false, reason: 'CUSHION_LATE_MOUNT' }
      }
      return { ok: false, reason: 'CUSHION_MOUNT_TIMEOUT' }
    } catch (error) {
      if (error?.code) this.safeLog({ event: 'hop_error', reason: error.code, message: error.message })
      return { ok: false, reason: error?.code || 'CUSHION_ROUTE_ERROR' }
    } finally {
      wait?.cancel()
    }
  }

  async acceptMount (candidate, state) {
    const previous = state.currentLease
    state.currentLease = candidate.lease
    if (!await this.waitForLanding(candidate, state)) {
      return {
        ok: false,
        reason: this.checkpoint() ? 'CANCELLED' : 'CUSHION_LANDING_TIMEOUT'
      }
    }
    if (!this.leaseRegistry.renew(candidate.lease)) {
      return { ok: false, reason: 'CUSHION_LEASE_LOST' }
    }
    if (previous && previous !== candidate.lease) {
      this.leaseRegistry.release(previous)
      state.leases.delete(previous.key)
    }
    state.hops++
    return { ok: true, reason: '' }
  }

  async waitForLanding (candidate, state) {
    const deadline = this.now() + this.landingTimeoutMs
    while (this.now() < deadline) {
      if (this.checkpoint()) return false
      if (Number(this.bot.vehicle?.id) !== candidate.entityId) return false
      if (distanceBetween(this.bot.entity?.position, candidate.position) <= 1.75) return true
      await this.sleep(Math.min(20, Math.max(1, deadline - this.now())))
    }
    return Number(this.bot.vehicle?.id) === candidate.entityId &&
      distanceBetween(this.bot.entity?.position, candidate.position) <= 1.75
  }

  validateCandidate (candidate) {
    const entity = candidate?.entity
    const expectedId = Number(candidate?.entityId)
    const live = Number.isInteger(expectedId) && this.bot.entities?.[expectedId]
    if (!live || live !== entity || Number(live.id) !== expectedId || normalizeCushionName(live.name) !== 'cushion') {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion entity changed before click')
    }
    const currentDimension = this.dimension()
    if (candidate.dimension !== currentDimension) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion travel dimension changed before click')
    }
    const declaredDimension = live.dimension ?? live.dimensionName
    if (declaredDimension && declaredDimension !== candidate.dimension) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion dimension changed before click')
    }
    if (!samePosition(live.position, candidate.position) || !finitePosition(this.bot.entity?.position)) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion entity snapshot changed before click')
    }
    if (!finitePosition(this.bot.entity?.position)) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion or bot position is unavailable')
    }
    if (distanceBetween(this.bot.entity.position, live.position) > 6) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion moved outside interaction radius')
    }
    return true
  }

  createMountWait (targetId, timeoutMs, state) {
    let settle = () => {}
    let timer = null
    const finish = value => {
      if (timer) clearTimeout(timer)
      timer = null
      this.bot.off?.('mount', onMount)
      this.bot.off?.('entityAttach', onAttach)
      state.wakeWaiters.delete(onCancel)
      settle(value)
    }
    const onMount = () => {
      if (Number(this.bot.vehicle?.id) === targetId) finish('mounted')
    }
    const onAttach = entity => {
      if (Number(entity?.id) === Number(this.bot.entity?.id) && Number(this.bot.vehicle?.id) === targetId) {
        finish('mounted')
      }
    }
    const onCancel = () => finish('cancelled')
    const promise = new Promise(resolve => {
      settle = resolve
      if (Number(this.bot.vehicle?.id) === targetId) {
        finish('mounted')
        return
      }
      this.bot.on?.('mount', onMount)
      this.bot.on?.('entityAttach', onAttach)
      state.wakeWaiters.add(onCancel)
      timer = setTimeout(() => finish('timeout'), timeoutMs)
    })
    return {
      promise,
      cancel: () => finish('cancelled')
    }
  }

  cancelPathfinder () {
    const pathfinder = this.bot.pathfinder
    if (!pathfinder) return
    if (typeof pathfinder.cancelNow === 'function') {
      pathfinder.cancelNow('cushion-travel')
    } else if (typeof pathfinder.stop === 'function') {
      pathfinder.stop()
    }
  }

  async cleanup (state) {
    let cleanupError = null
    const vehicle = this.bot.vehicle
    if (vehicle) {
      if (normalizeCushionName(vehicle.name) !== 'cushion') {
        cleanupError = cushionError('CUSHION_DISMOUNT_FAILED', 'unexpected vehicle remained after cushion travel')
      } else {
        try {
          await this.dismountWithShift(state)
        } catch (error) {
          cleanupError = error
        }
      }
    }

    const keepLease = cleanupError?.code === 'CUSHION_DISMOUNT_FAILED' ? state.currentLease : null
    for (const [key, lease] of state.leases) {
      if (keepLease && lease === keepLease) continue
      this.leaseRegistry.release(lease)
      state.leases.delete(key)
    }
    state.currentLease = keepLease

    try { this.bot.clearControlStates?.() } catch {}
    if (this.active === state) this.active = null
    if (cleanupError) throw cleanupError
  }

  async dismountWithShift (state) {
    for (let attempt = 0; attempt < this.dismountAttempts; attempt++) {
      if (!this.bot.vehicle) return true
      const wait = this.createDismountWait(state)
      try {
        this.bot.setControlState?.('sneak', true)
        const result = await wait.promise
        if (result === 'dismounted') return true
      } finally {
        wait.cancel()
        try { this.bot.setControlState?.('sneak', false) } catch {}
      }
    }
    throw cushionError('CUSHION_DISMOUNT_FAILED', 'cushion Shift dismount was not confirmed')
  }

  createDismountWait (state) {
    let settle = () => {}
    let timer = null
    const finish = value => {
      if (timer) clearTimeout(timer)
      timer = null
      this.bot.off?.('dismount', onDismount)
      state.wakeWaiters.delete(onCancel)
      settle(value)
    }
    const onDismount = () => finish('dismounted')
    const onCancel = () => {
      if (!this.bot.vehicle) finish('dismounted')
    }
    const promise = new Promise(resolve => {
      settle = resolve
      if (!this.bot.vehicle) {
        finish('dismounted')
        return
      }
      this.bot.on?.('dismount', onDismount)
      state.wakeWaiters.add(onCancel)
      timer = setTimeout(() => finish('timeout'), this.dismountTimeoutMs)
    })
    return {
      promise,
      cancel: () => finish('cancelled')
    }
  }

  safeLog (record) {
    try { this.logger(record) } catch {}
  }

  logRoute (record) {
    try { this.logger(`[cushion-travel] ${JSON.stringify(record)}`) } catch {}
  }
}

module.exports = {
  CushionTravelController,
  copyPosition,
  finitePosition
}
