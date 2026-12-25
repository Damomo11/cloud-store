'use strict'

const Vec3 = require('vec3')
const { sleep: defaultSleep } = require('../utils')
const {
  distanceBetween,
  isValidEntityId,
  normalizeCushionName,
  planCushionHop
} = require('./cushion-candidate-planner')
const {
  cushionInteractionDistance,
  resolveCushionInteractionRange
} = require('./cushion-interaction-range')
const { CushionClickPacer } = require('./cushion-click-pacer')
const { CushionTravelDiagnostics } = require('./cushion-travel-diagnostics')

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

function controlState (bot, name) {
  try {
    if (typeof bot?.getControlState === 'function') {
      return { known: true, value: Boolean(bot.getControlState(name)) }
    }
  } catch {}
  if (bot?.controlState && typeof bot.controlState[name] === 'boolean') {
    return { known: true, value: bot.controlState[name] }
  }
  return { known: false, value: false }
}

class CushionTravelController {
  constructor ({
    bot,
    botId,
    config = {},
    leaseRegistry,
    isEnabled = () => false,
    isDebugEnabled = () => false,
    logger = () => {},
    debugLogger = () => {},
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
    this.isDebugEnabled = typeof isDebugEnabled === 'function' ? isDebugEnabled : () => false
    this.logger = typeof logger === 'function' ? logger : () => {}
    this.debugLogger = typeof debugLogger === 'function' ? debugLogger : () => {}
    this.now = now
    this.sleep = sleep
    const configuredInteractionRange = Number(settings.interactionRange)
    this.interactionRange = Number.isFinite(configuredInteractionRange) && configuredInteractionRange > 0
      ? Math.min(6, configuredInteractionRange)
      : null
    this.mountTimeoutMs = finiteRange(settings.mountTimeoutMs, 1500, 1, 60000)
    this.landingTimeoutMs = finiteRange(settings.landingTimeoutMs, 500, 1, 5000)
    this.lateMountGraceMs = finiteRange(settings.lateMountGraceMs, 1000, 1, 60000)
    this.dismountTimeoutMs = finiteRange(settings.dismountTimeoutMs, 800, 1, 60000)
    this.dismountAttempts = Math.floor(finiteRange(settings.dismountAttempts, 2, 1, 2))
    this.dismountFallbacks = Array.isArray(settings.dismountFallbacks)
      ? settings.dismountFallbacks.filter(method => method === 'jump' || method === 'interact')
      : []
    this.maxHops = Math.floor(finiteRange(settings.maxHops, 128, 1, 128))
    this.progressEpsilon = finiteRange(settings.progressEpsilon, 0.05, 0, 6)
    this.pacer = new CushionClickPacer({
      intervalMs: settings.clickIntervalMs,
      now,
      sleep
    })
    this.active = null
    this.routeSequence = 0
    this.diagnostics = new CushionTravelDiagnostics({
      bot,
      botId: this.botId,
      leaseRegistry,
      isEnabled: this.isDebugEnabled,
      getActive: () => this.active,
      interactionRange: this.interactionRange,
      writer: this.debugLogger,
      now
    })
  }

  dimension () {
    return String(this.bot.game?.dimension ?? this.bot.game?.dimensionName ?? 'unknown')
  }

  debugActive () {
    return this.diagnostics.active()
  }

  vehicleSnapshot () {
    return this.diagnostics.vehicleSnapshot()
  }

  localCushionSnapshot (visited = new Set(), target = null) {
    return this.diagnostics.localCushionSnapshot({
      visited,
      target,
      progressEpsilon: this.progressEpsilon
    })
  }

  leaseSnapshot () {
    return this.diagnostics.leaseSnapshot()
  }

  debug (context, event, fields = {}) {
    this.diagnostics.log(context, event, fields)
  }

  debugError (context, event, error, fields = {}) {
    this.diagnostics.error(context, event, error, fields)
  }

  safeElapsedSince (startedAt) {
    return this.diagnostics.elapsedSince(startedAt)
  }

  describeCandidate (candidate) {
    return this.diagnostics.describeCandidate(candidate)
  }

  createDismountState () {
    return {
      cancelledReason: '',
      cushionEntityIds: new Set(),
      currentLease: null,
      leases: new Map(),
      sneakPrepared: false,
      initialSneak: controlState(this.bot, 'sneak'),
      wakeWaiters: new Set()
    }
  }

  // A late mount can outlive a route, even after cushion travel is disabled.
  // Only detach here. Never plan a hop or restore a held Shift before a task.
  async standBeforeTask () {
    if (this.active) throw cushionError('CUSHION_ROUTE_ALREADY_ACTIVE', 'cushion travel is already active for this bot')
    const state = {
      ...this.createDismountState(),
      routeId: `${this.botId}:stand:${++this.routeSequence}`,
      startedAt: this.now()
    }
    this.active = state
    try {
      await this.clearExistingCushion(state)
      if (this.bot.vehicle) throw cushionError('CUSHION_DISMOUNT_FAILED', 'vehicle still attached before task')
    } finally {
      // clearExistingCushion releases the seat on success. On timeout keep
      // the sticky lease so only this bot can retry on the next task.
      if (this.active === state) this.active = null
    }
  }

  approach ({ target, maxHops = this.maxHops, arrivalRadius = 2, routeId = null } = {}) {
    return this.runApproach({ target, maxHops, arrivalRadius, routeId })
  }

  async runApproach ({ target, maxHops, arrivalRadius, routeId }) {
    if (!finitePosition(target)) throw new TypeError('cushion travel target must contain finite coordinates')
    const cleanTarget = copyPosition(target)
    const start = copyPosition(this.bot.entity?.position)
    const dimension = this.dimension()
    const startedAt = this.now()
    const interaction = resolveCushionInteractionRange(this.bot, undefined, this.interactionRange)
    this.routeSequence++
    const context = {
      routeId: String(routeId || `${this.botId}:${startedAt.toString(36)}:${this.routeSequence}`),
      startedAt
    }
    this.debug(context, 'route_request', {
      target: cleanTarget,
      start,
      dimension,
      requestedMaxHops: maxHops,
      requestedArrivalRadius: arrivalRadius,
      settings: {
        maxHops: this.maxHops,
        interactionRange: interaction.range,
        interactionRangeSource: interaction.source,
        mountTimeoutMs: this.mountTimeoutMs,
        landingTimeoutMs: this.landingTimeoutMs,
        lateMountGraceMs: this.lateMountGraceMs,
        dismountTimeoutMs: this.dismountTimeoutMs,
        dismountAttempts: this.dismountAttempts,
        clickIntervalMs: this.pacer.intervalMs,
        progressEpsilon: this.progressEpsilon
      },
      pathfinder: {
        available: Boolean(this.bot.pathfinder),
        cancelNow: typeof this.bot.pathfinder?.cancelNow === 'function',
        stop: typeof this.bot.pathfinder?.stop === 'function'
      }
    })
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
      this.debug(context, 'route_disabled', {
        outcome: result.outcome,
        reason: result.reason,
        end: result.end
      })
      return result
    }
    if (this.active) {
      this.debug(context, 'route_rejected', {
        reason: 'CUSHION_ROUTE_ALREADY_ACTIVE',
        activeRouteId: this.active.routeId || null
      })
      throw new Error('cushion travel is already active for this bot')
    }

    const state = {
      ...context,
      ...this.createDismountState(),
      clicks: 0,
      dimension,
      hops: 0,
      pendingMount: null,
      radius: null,
      target: cleanTarget,
      unsettledMount: null,
      visited: new Set(),
      leaseWaitAbort: new AbortController()
    }
    this.active = state
    const radius = finiteRange(arrivalRadius, 2, 0, 6)
    const hopLimit = Math.floor(finiteRange(maxHops, this.maxHops, 1, 128))
    state.radius = radius
    let outcome = 'exhausted'
    let reason = 'HOP_LIMIT'

    try {
      this.debug(state, 'pathfinder_cancel_start')
      this.cancelPathfinder()
      this.debug(state, 'pathfinder_cancel')
      await this.clearExistingCushion(state)
      for (let index = 0; index < hopLimit; index++) {
        this.debug(state, 'route_loop', { loop: index + 1, hopLimit })
        if (this.checkpoint()) {
          reason = 'CANCELLED'
          this.debug(state, 'route_cancelled', { loop: index + 1, reason })
          break
        }
        const distance = distanceBetween(this.bot.entity.position, cleanTarget)
        this.debug(state, 'arrival_check', {
          loop: index + 1,
          distance: Number(distance.toFixed(4)),
          radius,
          arrived: distance <= radius
        })
        if (distance <= radius) {
          outcome = 'arrived'
          reason = ''
          break
        }
        let transition
        while (true) {
          const candidate = await this.planCandidate(cleanTarget, state)
          if (!candidate) {
            reason = this.checkpoint() ? 'CANCELLED' : 'NO_CANDIDATE'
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
        const distanceAfterHop = distanceBetween(this.bot.entity.position, cleanTarget)
        this.debug(state, 'post_hop_arrival_check', {
          hop: state.hops,
          distance: Number(distanceAfterHop.toFixed(4)),
          radius,
          arrived: distanceAfterHop <= radius
        })
        if (distanceAfterHop <= radius) {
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
      this.debugError(state, 'route_error', error, { reason })
    }

    let cleanupError = null
    this.debug(state, 'cleanup_start', {
      outcome,
      reason,
      hops: state.hops,
      clicks: state.clicks,
      leaseCount: state.leases.size
    })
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
      clicks: state.clicks,
      cancelReason: state.cancelledReason || null,
      mountUnsettled: Boolean(state.unsettledMount),
      cushionEntityIds: [...state.cushionEntityIds]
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
      fallbackPath: !cleanupError && !this.bot.vehicle && !result.mountUnsettled && result.outcome !== 'arrived',
      reason: result.reason,
      cancelReason: result.cancelReason,
      mountUnsettled: result.mountUnsettled,
      cushionEntityIds: result.cushionEntityIds
    })
    this.debug(state, 'route_finish', {
      outcome: result.outcome,
      reason: result.reason,
      end: result.end,
      hops: result.hops,
      clicks: result.clicks,
      dismounted: result.dismounted,
      mountUnsettled: result.mountUnsettled,
      cushionEntityIds: result.cushionEntityIds,
      fallbackPath: !cleanupError && !this.bot.vehicle && !result.mountUnsettled && result.outcome !== 'arrived',
      cleanupError: cleanupError ? cleanupError?.message || String(cleanupError) : null
    })
    if (cleanupError) throw cleanupError
    return result
  }

  makeResult ({
    outcome,
    reason,
    start,
    end,
    hops,
    clicks,
    cancelReason = null,
    mountUnsettled = false,
    cushionEntityIds = []
  }) {
    return {
      outcome,
      start,
      end,
      hops,
      clicks,
      reason,
      cancelReason,
      mountUnsettled,
      cushionEntityIds,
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
    this.debug(this.active, 'abort_requested', {
      reason: this.active.cancelledReason,
      wakeWaiters: this.active.wakeWaiters.size
    })
    try {
      this.active.leaseWaitAbort?.abort(this.active.cancelledReason)
    } catch {}
    for (const wake of [...this.active.wakeWaiters]) wake()
    return true
  }

  async planCandidate (target, state) {
    const dimension = this.dimension()
    while (true) {
      if (this.checkpoint()) return null
      const interaction = resolveCushionInteractionRange(this.bot, undefined, this.interactionRange)
      this.debug(state, 'candidate_scan', {
        target,
        visitedCount: state.visited.size,
        leaseCount: state.leases.size,
        leases: [...state.leases.keys()],
        interactionRange: interaction.range,
        interactionRangeSource: interaction.source,
        localCushions: this.localCushionSnapshot(state.visited, target),
        registryLeases: this.leaseSnapshot()
      })
      const planOptions = {
        entities: this.bot.entities,
        current: this.bot.entity?.position,
        target,
        dimension,
        radius: interaction.range,
        progressEpsilon: this.progressEpsilon,
        visited: state.visited,
        distanceToEntity: entity => cushionInteractionDistance(this.bot, entity)
      }
      let planned = planCushionHop({
        ...planOptions,
        isAvailable: key => {
          this.leaseRegistry.prune()
          const lease = this.leaseRegistry.leases.get(key)
          return !lease || lease.ownerId === this.botId
        }
      })
      let waitForTurn = false
      if (!planned) {
        planned = planCushionHop({
          ...planOptions,
          isAvailable: () => true
        })
        waitForTurn = Boolean(planned)
      }
      if (!planned) {
        this.debug(state, 'candidate_none', {
          target,
          visitedCount: state.visited.size,
          leaseCount: state.leases.size,
          interactionRange: interaction.range,
          interactionRangeSource: interaction.source
        })
        return null
      }
      const candidate = {
        ...planned,
        dimension,
        entityId: Number(planned.entity.id),
        position: copyPosition(planned.position)
      }

      // Capture and validate the entity snapshot before reserving its coordinate.
      try {
        this.validateCandidate(candidate)
      } catch (error) {
        this.debugError(state, 'candidate_validation_failed', error, {
          candidate: this.describeCandidate(candidate)
        })
        throw error
      }
      let lease = null
      if (waitForTurn) {
        if (typeof this.leaseRegistry.acquire !== 'function') {
          this.debug(state, 'candidate_wait_unavailable', {
            candidate: this.describeCandidate(candidate),
            reason: 'lease registry has no shared queue'
          })
          return null
        }
        this.debug(state, 'candidate_wait', {
          candidate: this.describeCandidate(candidate),
          waiterCount: this.leaseRegistry.waiterCount?.(candidate.key) ?? null,
          interactionRange: interaction.range,
          interactionRangeSource: interaction.source
        })
        lease = await this.leaseRegistry.acquire({
          ownerId: this.botId,
          dimension: candidate.dimension,
          x: candidate.position.x,
          y: candidate.position.y,
          z: candidate.position.z,
          signal: state.leaseWaitAbort.signal
        })
        if (!lease) {
          this.debug(state, 'candidate_wait_cancelled', {
            candidate: this.describeCandidate(candidate),
            reason: state.cancelledReason || 'signalled'
          })
          return null
        }
        if (this.checkpoint()) {
          this.leaseRegistry.release(lease)
          this.debug(state, 'candidate_wait_cancelled', {
            candidate: this.describeCandidate(candidate),
            reason: state.cancelledReason || 'cancelled'
          })
          return null
        }
        try {
          this.validateCandidate(candidate)
        } catch (error) {
          this.debugError(state, 'candidate_validation_after_wait_failed', error, {
            candidate: this.describeCandidate(candidate)
          })
          this.leaseRegistry.release(lease)
          state.visited.add(candidate.key)
          continue
        }
      } else {
        lease = this.leaseRegistry.tryAcquire({
          ownerId: this.botId,
          dimension: candidate.dimension,
          x: candidate.position.x,
          y: candidate.position.y,
          z: candidate.position.z,
          sticky: true
        })
      }
      if (lease) {
        candidate.lease = lease
        state.leases.set(candidate.key, lease)
        this.debug(state, 'candidate_selected', this.describeCandidate(candidate))
        this.debug(state, 'lease_acquired', {
          key: candidate.key,
          ownerId: lease.ownerId,
          expiresAt: lease.expiresAt ?? lease.expiresAtMs ?? null,
          leaseCount: state.leases.size
        })
        return candidate
      }
      this.debug(state, 'candidate_lease_conflict', {
        candidate: this.describeCandidate(candidate),
        lease: this.leaseRegistry.leases.get(candidate.key) || null
      })
    }
  }

  async performHop (candidate, state) {
    let wait = null
    const hopNumber = state.hops + 1
    const candidateSummary = this.describeCandidate(candidate)
    try {
      this.debug(state, 'hop_start', candidateSummary)
      try {
        this.validateCandidate(candidate)
      } catch (error) {
        this.debugError(state, 'validation_failed', error, { stage: 'before_look', candidate: candidateSummary })
        throw error
      }
      this.debug(state, 'validation_passed', { stage: 'before_look', candidate: candidateSummary })
      if (typeof this.bot.lookAt === 'function') {
        const position = candidate.position
        const lookTarget = new Vec3(position.x, position.y + 0.125, position.z)
        this.debug(state, 'look_start', { candidate: candidateSummary, lookAt: copyPosition(lookTarget) })
        await this.bot.lookAt(lookTarget, true)
        this.debug(state, 'look_end', { candidate: candidateSummary })
      }
      try {
        this.validateCandidate(candidate)
      } catch (error) {
        this.debugError(state, 'validation_failed', error, { stage: 'after_look', candidate: candidateSummary })
        throw error
      }
      this.debug(state, 'validation_passed', { stage: 'after_look', candidate: candidateSummary })
      if (this.checkpoint()) {
        this.debug(state, 'hop_cancelled', { stage: 'after_look', candidate: candidateSummary })
        return { ok: false, reason: 'CANCELLED' }
      }

      const lease = this.leaseRegistry.tryAcquire({
        ownerId: this.botId,
        dimension: candidate.dimension,
        x: candidate.position.x,
        y: candidate.position.y,
        z: candidate.position.z,
        sticky: true
      })
      if (!lease) {
        this.leaseRegistry.release(candidate.lease)
        state.leases.delete(candidate.key)
        state.visited.add(candidate.key)
        this.debug(state, 'lease_lost', { stage: 'before_click', key: candidate.key, leaseCount: state.leases.size })
        return { ok: false, retry: true, reason: 'CUSHION_LEASE_LOST' }
      }
      if (lease !== candidate.lease) {
        this.debug(state, 'lease_replaced', {
          key: candidate.key,
          previousOwnerId: candidate.lease?.ownerId || null,
          ownerId: lease.ownerId
        })
        this.leaseRegistry.release(candidate.lease)
        state.leases.delete(candidate.key)
        state.leases.set(candidate.key, lease)
        candidate.lease = lease
      }

      const pacerStartedAt = this.now()
      this.debug(state, 'pacer_start', { hop: hopNumber, key: candidate.key })
      await this.pacer.run(() => {
        if (this.checkpoint()) {
          this.debug(state, 'hop_cancelled', { stage: 'before_click', candidate: candidateSummary })
          throw cushionError('CANCELLED', 'cushion travel cancelled before click')
        }
        try {
          this.validateCandidate(candidate)
        } catch (error) {
          this.debugError(state, 'validation_failed', error, { stage: 'before_click', candidate: candidateSummary })
          throw error
        }
        this.debug(state, 'click_ready', {
          hop: hopNumber,
          key: candidate.key,
          pacerWaitMs: this.safeElapsedSince(pacerStartedAt),
          candidate: candidateSummary
        })
        this.prepareCushionUse(state)
        wait = this.createMountWait(candidate.entityId, this.mountTimeoutMs, state)
        state.pendingMount = {
          entityId: candidate.entityId,
          key: candidate.key,
          lease: candidate.lease,
          position: copyPosition(candidate.position)
        }
        state.clicks++
        try {
          this.debug(state, 'mount_wait_start', {
            hop: hopNumber,
            key: candidate.key,
            expectedEntityId: candidate.entityId,
            timeoutMs: this.mountTimeoutMs
          })
          this.recordCushionOwnership(state, candidate.entityId, 'click')
          this.bot.useOn(candidate.entity)
          this.debug(state, 'click_sent', {
            hop: hopNumber,
            key: candidate.key,
            clickCount: state.clicks,
            expectedEntityId: candidate.entityId
          })
        } catch (error) {
          this.debugError(state, 'click_error', error, { hop: hopNumber, key: candidate.key })
          throw error
        }
      })
      this.debug(state, 'pacer_complete', {
        hop: hopNumber,
        key: candidate.key,
        elapsedMsSincePacerStart: this.safeElapsedSince(pacerStartedAt)
      })
      if (!wait) throw new Error('cushion click did not start')
      const first = await wait.promise
      wait.cancel()
      this.debug(state, 'mount_wait_result', { hop: hopNumber, result: first, key: candidate.key })
      if (first === 'cancelled') {
        this.debug(state, 'cancelled_mount_grace_start', {
          hop: hopNumber,
          key: candidate.key,
          expectedEntityId: candidate.entityId,
          timeoutMs: this.lateMountGraceMs
        })
        const cancelledWait = this.createMountWait(
          candidate.entityId,
          this.lateMountGraceMs,
          state,
          { observeCancel: false }
        )
        const cancelledResult = await cancelledWait.promise
        cancelledWait.cancel()
        this.debug(state, 'cancelled_mount_grace_result', {
          hop: hopNumber,
          result: cancelledResult,
          key: candidate.key,
          expectedEntityId: candidate.entityId
        })
        if (cancelledResult === 'mounted') this.adoptPendingMount(candidate.entityId, state)
        else this.markPendingMountUnsettled(state)
        return { ok: false, reason: 'CANCELLED' }
      }
      if (first === 'mounted') {
        this.debug(state, 'mount_confirmed', { hop: hopNumber, key: candidate.key, expectedEntityId: candidate.entityId })
        return this.acceptMount(candidate, state)
      }
      if (this.checkpoint()) {
        this.markPendingMountUnsettled(state)
        return { ok: false, reason: 'CANCELLED' }
      }

      this.debug(state, 'late_mount_wait_start', {
        hop: hopNumber,
        key: candidate.key,
        expectedEntityId: candidate.entityId,
        timeoutMs: this.lateMountGraceMs
      })
      const late = this.createMountWait(Number(candidate.entity.id), this.lateMountGraceMs, state)
      const lateResult = await late.promise
      late.cancel()
      this.debug(state, 'late_mount_wait_result', { hop: hopNumber, result: lateResult, key: candidate.key })
      if (lateResult === 'cancelled') {
        this.markPendingMountUnsettled(state)
        return { ok: false, reason: 'CANCELLED' }
      }
      if (lateResult === 'mounted') {
        this.debug(state, 'late_mount_confirmed', { hop: hopNumber, key: candidate.key })
        this.adoptPendingMount(candidate.entityId, state)
        return { ok: false, reason: 'CUSHION_LATE_MOUNT' }
      }
      state.pendingMount = null
      return { ok: false, reason: 'CUSHION_MOUNT_TIMEOUT' }
    } catch (error) {
      if (error?.code) this.safeLog({ event: 'hop_error', reason: error.code, message: error.message })
      this.debugError(state, 'hop_error', error, {
        hop: hopNumber,
        candidate: candidateSummary,
        clicks: state.clicks
      })
      return { ok: false, reason: error?.code || 'CUSHION_ROUTE_ERROR' }
    } finally {
      wait?.cancel()
    }
  }

  async acceptMount (candidate, state) {
    const previous = state.currentLease
    this.adoptPendingMount(candidate.entityId, state)
    state.currentLease = candidate.lease
    this.debug(state, 'landing_wait_start', {
      hop: state.hops + 1,
      key: candidate.key,
      expectedEntityId: candidate.entityId,
      timeoutMs: this.landingTimeoutMs
    })
    if (!await this.waitForLanding(candidate, state)) {
      this.debug(state, 'landing_failed', {
        hop: state.hops + 1,
        key: candidate.key,
        vehicle: this.vehicleSnapshot(),
        position: finitePosition(this.bot.entity?.position) ? copyPosition(this.bot.entity.position) : null,
        distance: finitePosition(this.bot.entity?.position) ? Number(distanceBetween(this.bot.entity.position, candidate.position).toFixed(4)) : null
      })
      return {
        ok: false,
        reason: this.checkpoint() ? 'CANCELLED' : 'CUSHION_LANDING_TIMEOUT'
      }
    }
    this.debug(state, 'landing_confirmed', {
      hop: state.hops + 1,
      key: candidate.key,
      vehicle: this.vehicleSnapshot(),
      position: finitePosition(this.bot.entity?.position) ? copyPosition(this.bot.entity.position) : null
    })
    if (!this.leaseRegistry.renew(candidate.lease)) {
      this.debug(state, 'lease_renew_failed', { hop: state.hops + 1, key: candidate.key })
      return { ok: false, reason: 'CUSHION_LEASE_LOST' }
    }
    this.debug(state, 'lease_renewed', {
      hop: state.hops + 1,
      key: candidate.key,
      expiresAt: candidate.lease.expiresAt ?? candidate.lease.expiresAtMs ?? null
    })
    if (previous && previous !== candidate.lease) {
      this.leaseRegistry.release(previous)
      state.leases.delete(previous.key)
      this.debug(state, 'lease_released', {
        key: previous.key,
        reason: 'replaced_by_new_hop',
        leaseCount: state.leases.size
      })
    }
    state.hops++
    this.debug(state, 'hop_complete', {
      hop: state.hops,
      key: candidate.key,
      distanceToTarget: Number(distanceBetween(this.bot.entity.position, state.target).toFixed(4))
    })
    return { ok: true, reason: '' }
  }

  adoptPendingMount (entityId, state) {
    const pending = state.pendingMount
    if (!pending || Number(pending.entityId) !== Number(entityId)) return false
    state.currentLease = pending.lease
    state.pendingMount = null
    this.debug(state, 'pending_mount_adopted', {
      expectedEntityId: pending.entityId,
      leaseKey: pending.lease?.key || null
    })
    return true
  }

  markPendingMountUnsettled (state) {
    if (!state.pendingMount) return false
    state.unsettledMount = state.pendingMount
    state.pendingMount = null
    this.debug(state, 'mount_unsettled', {
      expectedEntityId: state.unsettledMount.entityId,
      key: state.unsettledMount.key,
      leaseKey: state.unsettledMount.lease?.key || null
    })
    return true
  }

  reconcilePendingMount (state) {
    if (!state.pendingMount) return
    if (Number(this.bot.vehicle?.id) === Number(state.pendingMount.entityId)) {
      this.adoptPendingMount(state.pendingMount.entityId, state)
    } else {
      this.markPendingMountUnsettled(state)
    }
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
    const live = isValidEntityId(expectedId) && this.bot.entities?.[expectedId]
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
    const interaction = resolveCushionInteractionRange(this.bot, undefined, this.interactionRange)
    if (cushionInteractionDistance(this.bot, live) > interaction.range) {
      throw cushionError('CUSHION_ENTITY_CHANGED', 'cushion moved outside interaction radius')
    }
    return true
  }

  createMountWait (targetId, timeoutMs, state, { observeCancel = true } = {}) {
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
      if (observeCancel) state.wakeWaiters.add(onCancel)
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

  async clearExistingCushion (state) {
    const vehicle = this.bot.vehicle
    if (!vehicle) return
    if (normalizeCushionName(vehicle.name) !== 'cushion') {
      throw cushionError('CUSHION_VEHICLE_CONFLICT', 'another vehicle remained before cushion travel')
    }
    if (!finitePosition(vehicle.position)) {
      throw cushionError('CUSHION_VEHICLE_CONFLICT', 'existing cushion vehicle position is unavailable')
    }
    const lease = this.leaseRegistry.tryAcquire({
      ownerId: this.botId,
      dimension: this.dimension(),
      x: vehicle.position.x,
      y: vehicle.position.y,
      z: vehicle.position.z,
      sticky: true
    })
    if (!lease) {
      throw cushionError('CUSHION_LEASE_LOST', 'existing cushion vehicle is leased by another bot')
    }
    state.leases.set(lease.key, lease)
    state.currentLease = lease
    this.recordCushionOwnership(state, vehicle.id, 'existing_cushion')
    this.debug(state, 'existing_cushion_detected', {
      vehicle: this.vehicleSnapshot(),
      leaseKey: lease.key
    })
    this.prepareCushionUse(state)
    await this.dismountWithShift(state)
    this.leaseRegistry.release(lease)
    state.leases.delete(lease.key)
    state.currentLease = null
    this.debug(state, 'existing_cushion_cleared', {
      leaseKey: lease.key,
      leaseCount: state.leases.size
    })
  }

  recordCushionOwnership (state, entityId, stage) {
    const id = Number(entityId)
    if (!isValidEntityId(id)) {
      throw cushionError('CUSHION_VEHICLE_CONFLICT', 'cushion entity id is unavailable')
    }
    if (state.cushionEntityIds.has(id)) return false
    state.cushionEntityIds.add(id)
    this.debug(state, 'cushion_ownership_recorded', {
      entityId: id,
      stage
    })
    return true
  }

  prepareCushionUse (state) {
    if (state.sneakPrepared) return
    if (state.initialSneak.known && !state.initialSneak.value) return
    try {
      this.bot.setControlState?.('sneak', false)
    } catch (error) {
      throw cushionError('CUSHION_CONTROL_FAILED', `cannot prepare sneak for cushion use: ${error?.message || error}`, error)
    }
    state.sneakPrepared = true
    this.debug(state, 'controls_prepared', {
      control: 'sneak',
      enabled: false,
      previous: state.initialSneak
    })
  }

  async cleanup (state) {
    try {
      try {
        state.leaseWaitAbort?.abort('route cleanup')
      } catch {}
      await this.releaseRouteResources(state)
    } finally {
      if (this.active === state) this.active = null
    }
  }

  async releaseRouteResources (state) {
    let cleanupError = null
    this.reconcilePendingMount(state)
    const vehicle = this.bot.vehicle
    this.debug(state, 'cleanup_vehicle_check', {
      vehicle: this.vehicleSnapshot(),
      leaseCount: state.leases.size
    })
    if (vehicle) {
      const vehicleId = Number(vehicle.id)
      if (normalizeCushionName(vehicle.name) !== 'cushion') {
        cleanupError = cushionError('CUSHION_DISMOUNT_FAILED', 'unexpected vehicle remained after cushion travel')
        this.debugError(state, 'cleanup_vehicle_invalid', cleanupError)
      } else if (!Number.isInteger(vehicleId) || !state.cushionEntityIds.has(vehicleId)) {
        cleanupError = cushionError(
          'CUSHION_VEHICLE_CONFLICT',
          'cleanup refused a vehicle that was not used by this cushion route'
        )
        this.debugError(state, 'cleanup_vehicle_invalid', cleanupError)
        this.debug(state, 'cleanup_vehicle_unowned', {
          vehicle: this.vehicleSnapshot(),
          ownedEntityIds: [...state.cushionEntityIds]
        })
      } else {
        try {
          await this.dismountWithShift(state)
        } catch (error) {
          cleanupError = error
        }
      }
    }

    if (state.sneakPrepared) {
      try {
        this.bot.setControlState?.('sneak', state.initialSneak.value)
        state.sneakPrepared = false
        this.debug(state, 'controls_restored', {
          control: 'sneak',
          enabled: state.initialSneak.value
        })
      } catch (error) {
        cleanupError ||= cushionError('CUSHION_DISMOUNT_FAILED', `cushion control restore failed: ${error?.message || error}`, error)
        this.debugError(state, 'controls_restore_error', error)
      }
    }

    const retainedLeases = new Set()
    if (cleanupError?.code === 'CUSHION_DISMOUNT_FAILED' && state.currentLease) {
      retainedLeases.add(state.currentLease)
    }
    if (state.unsettledMount?.lease) retainedLeases.add(state.unsettledMount.lease)
    for (const [key, lease] of state.leases) {
      if (retainedLeases.has(lease)) {
        this.debug(state, 'lease_retained', {
          key,
          reason: state.unsettledMount?.lease === lease ? 'mount_unsettled' : cleanupError?.code || 'cleanup_error',
          ownerId: lease.ownerId
        })
        continue
      }
      this.leaseRegistry.release(lease)
      state.leases.delete(key)
      this.debug(state, 'lease_released', {
        key,
        reason: 'cleanup',
        leaseCount: state.leases.size
      })
    }
    state.currentLease = cleanupError?.code === 'CUSHION_DISMOUNT_FAILED'
      ? state.currentLease
      : null

    if (cleanupError) this.debugError(state, 'cleanup_error', cleanupError)
    else this.debug(state, 'cleanup_complete', {
      leaseCount: state.leases.size,
      dismounted: !this.bot.vehicle
    })
    if (cleanupError) throw cleanupError
  }

  sendPlayerInput (inputs) {
    try {
      this.bot._client?.write?.('player_input', { inputs })
    } catch {}
  }

  async waitForDismountAction (state, action, label, timeoutMs) {
    const wait = this.createDismountWait(state)
    let result = 'timeout'
    try {
      action()
      result = await wait.promise
      this.debug(state, `${label}_wait_result`, { result, timeoutMs })
    } finally {
      wait.cancel()
    }
    return result
  }

  async dismountWithShift (state) {
    for (let attempt = 0; attempt < this.dismountAttempts; attempt++) {
      if (!this.bot.vehicle) {
        this.debug(state, 'dismount_confirmed', { attempt: attempt + 1, alreadyDismounted: true })
        return true
      }
      this.debug(state, 'dismount_attempt', {
        attempt: attempt + 1,
        maxAttempts: this.dismountAttempts,
        timeoutMs: this.dismountTimeoutMs,
        vehicle: this.vehicleSnapshot()
      })
      const wait = this.createDismountWait(state)
      let result
      let controlError = null
      let inputTicker = null
      try {
        this.bot.setControlState?.('sneak', true)
        this.debug(state, 'sneak_enabled', { attempt: attempt + 1, control: 'sneak', enabled: true })
        this.sendPlayerInput({ shift: true })
        inputTicker = setInterval(() => this.sendPlayerInput({ shift: true }), 50)
        result = await wait.promise
        this.debug(state, 'dismount_wait_result', { attempt: attempt + 1, result })
      } catch (error) {
        controlError = cushionError('CUSHION_DISMOUNT_FAILED', `cushion Shift dismount failed: ${error?.message || error}`, error)
        this.debugError(state, 'sneak_enable_error', error, { attempt: attempt + 1 })
      } finally {
        if (inputTicker) clearInterval(inputTicker)
        wait.cancel()
        try {
          this.bot.setControlState?.('sneak', false)
          this.sendPlayerInput({ shift: false })
          this.debug(state, 'sneak_disabled', { attempt: attempt + 1, control: 'sneak', enabled: false })
        } catch (error) {
          this.debugError(state, 'sneak_disable_error', error, { attempt: attempt + 1 })
          controlError ||= cushionError('CUSHION_DISMOUNT_FAILED', `cushion Shift dismount could not clear sneak: ${error?.message || error}`, error)
        }
      }
      if (controlError) {
        this.debugError(state, 'dismount_control_failed', controlError, { attempt: attempt + 1, vehicle: this.vehicleSnapshot() })
        throw controlError
      }
      if (result === 'dismounted') {
        this.debug(state, 'dismount_confirmed', { attempt: attempt + 1, vehicle: this.vehicleSnapshot() })
        return true
      }
    }

    for (const method of this.dismountFallbacks) {
      if (!this.bot.vehicle) {
        this.debug(state, 'dismount_confirmed', { attempt: `fallback:${method}`, alreadyDismounted: true })
        return true
      }
      this.debug(state, 'dismount_fallback_attempt', {
        method,
        timeoutMs: Math.max(1000, this.dismountTimeoutMs),
        vehicle: this.vehicleSnapshot()
      })
      if (method === 'jump') {
        let actionError = null
        const result = await this.waitForDismountAction(state, () => {
          try {
            this.bot.dismount?.()
            this.sendPlayerInput({ jump: true })
          } catch (error) {
            actionError = error
          }
        }, 'dismount_jump', Math.max(1000, this.dismountTimeoutMs))
        if (actionError) this.debugError(state, 'dismount_jump_error', actionError)
        if (result === 'dismounted') {
          this.debug(state, 'dismount_confirmed', { attempt: 'fallback:jump', vehicle: this.vehicleSnapshot() })
          return true
        }
      } else if (method === 'interact') {
        const vehicle = this.bot.vehicle
        if (!vehicle) return true
        let actionError = null
        const result = await this.waitForDismountAction(state, () => {
          try {
            if (typeof this.bot.activateEntity === 'function') this.bot.activateEntity(vehicle)
            else if (typeof this.bot.useOn === 'function') this.bot.useOn(vehicle)
          } catch (error) {
            actionError = error
          }
        }, 'dismount_interact', Math.max(1000, this.dismountTimeoutMs))
        if (actionError) this.debugError(state, 'dismount_interact_error', actionError)
        if (result === 'dismounted') {
          this.debug(state, 'dismount_confirmed', { attempt: 'fallback:interact', vehicle: this.vehicleSnapshot() })
          return true
        }
      }
    }

    const error = cushionError('CUSHION_DISMOUNT_FAILED', 'cushion Shift dismount was not confirmed')
    this.debugError(state, 'dismount_failed', error, { vehicle: this.vehicleSnapshot() })
    throw error
  }

  createDismountWait (state) {
    let settle = () => {}
    let timer = null
    const finish = value => {
      if (timer) clearTimeout(timer)
      timer = null
      this.bot.off?.('dismount', onDismount)
      state.wakeWaiters.delete(onDismount)
      settle(value)
    }
    const onDismount = () => {
      if (!this.bot.vehicle) finish('dismounted')
    }
    const promise = new Promise(resolve => {
      settle = resolve
      if (!this.bot.vehicle) {
        finish('dismounted')
        return
      }
      this.bot.on?.('dismount', onDismount)
      state.wakeWaiters.add(onDismount)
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
