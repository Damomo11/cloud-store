'use strict'

const {
  distanceBetween,
  isValidEntityId,
  normalizeCushionName
} = require('./cushion-candidate-planner')
const {
  cushionInteractionDistance,
  resolveCushionInteractionRange
} = require('./cushion-interaction-range')
const { cushionLeaseKey } = require('./cushion-lease-registry')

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

class CushionTravelDiagnostics {
  constructor ({
    bot,
    botId,
    leaseRegistry,
    isEnabled = () => false,
    getActive = () => null,
    interactionRange = null,
    writer = () => {},
    now = Date.now
  } = {}) {
    this.bot = bot
    this.botId = String(botId || bot?.username || 'bot').toLowerCase()
    this.leaseRegistry = leaseRegistry
    this.isEnabled = typeof isEnabled === 'function' ? isEnabled : () => false
    this.getActive = typeof getActive === 'function' ? getActive : () => null
    const configuredRange = Number(interactionRange)
    this.interactionRange = Number.isFinite(configuredRange) && configuredRange > 0
      ? configuredRange
      : null
    this.writer = typeof writer === 'function' ? writer : () => {}
    this.now = typeof now === 'function' ? now : Date.now
  }

  active () {
    try {
      return Boolean(this.isEnabled())
    } catch {
      return false
    }
  }

  dimension () {
    return String(this.bot?.game?.dimension ?? this.bot?.game?.dimensionName ?? 'unknown')
  }

  vehicleSnapshot () {
    const vehicle = this.bot?.vehicle
    if (!vehicle) return null
    return {
      id: Number.isFinite(Number(vehicle.id)) ? Number(vehicle.id) : null,
      name: String(vehicle.name || ''),
      position: finitePosition(vehicle.position) ? copyPosition(vehicle.position) : null
    }
  }

  localCushionSnapshot ({
    visited = new Set(),
    target = null,
    progressEpsilon = 0.05
  } = {}) {
    if (!this.active()) return null
    const current = this.bot?.entity?.position
    const dimension = this.dimension()
    const currentTargetDistance = finitePosition(current) && finitePosition(target)
      ? distanceBetween(current, target)
      : null
    const interaction = resolveCushionInteractionRange(this.bot, undefined, this.interactionRange)
    let currentTime = null
    try { currentTime = this.now() } catch {}
    const result = []
    try {
      for (const entity of Object.values(this.bot?.entities || {})) {
        if (!entity || normalizeCushionName(entity.name) !== 'cushion') continue
        const entityDimension = entity.dimension ?? entity.dimensionName
        const entityId = Number(entity.id)
        const position = finitePosition(entity.position) ? copyPosition(entity.position) : null
        const distance = position && finitePosition(current) ? distanceBetween(current, position) : null
        const interactionDistance = position
          ? cushionInteractionDistance(this.bot, entity)
          : null
        const distanceToTarget = position && finitePosition(target) ? distanceBetween(position, target) : null
        let key = null
        try {
          if (position) key = cushionLeaseKey(dimension, position)
        } catch {}
        const lease = key ? this.leaseRegistry?.leases?.get(key) : null
        const isVisited = Boolean(key && visited?.has?.(key))
        const sameDimension = !entityDimension || entityDimension === dimension
        const withinInteractionRadius = interactionDistance !== null &&
          Number.isFinite(interactionDistance) &&
          interactionDistance <= interaction.range
        const improvesTarget = currentTargetDistance !== null &&
          distanceToTarget !== null &&
          distanceToTarget <= currentTargetDistance - progressEpsilon
        const leaseExpired = Boolean(
          lease &&
          !lease.sticky &&
          Number.isFinite(Number(lease.expiresAt)) &&
          currentTime !== null &&
          Number(lease.expiresAt) <= currentTime
        )
        let reason = 'available'
        if (!isValidEntityId(entityId)) reason = 'invalid_id'
        else if (!position) reason = 'invalid_position'
        else if (!sameDimension) reason = 'dimension_mismatch'
        else if (isVisited) reason = 'visited'
        else if (lease && !leaseExpired && lease.ownerId !== this.botId) reason = 'leased_by_other_bot'
        else if (!withinInteractionRadius) reason = 'outside_interaction_radius'
        else if (!improvesTarget) reason = 'no_target_progress'
        result.push({
          id: isValidEntityId(entityId) ? entityId : null,
          dimension: entityDimension || null,
          position,
          key,
          distance: distance === null ? null : Number(distance.toFixed(4)),
          interactionDistance: interactionDistance === null || !Number.isFinite(interactionDistance)
            ? null
            : Number(interactionDistance.toFixed(4)),
          distanceToTarget: distanceToTarget === null ? null : Number(distanceToTarget.toFixed(4)),
          currentTargetDistance: currentTargetDistance === null ? null : Number(currentTargetDistance.toFixed(4)),
          sameDimension,
          withinInteractionRadius,
          improvesTarget,
          visited: isVisited,
          leaseOwner: lease?.ownerId || null,
          leaseExpiresAt: lease?.expiresAt ?? null,
          leaseSticky: Boolean(lease?.sticky),
          leaseExpired,
          reason
        })
      }
    } catch (error) {
      return { error: error?.message || String(error), entities: [] }
    }
    return {
      interactionRange: interaction.range,
      interactionRangeSource: interaction.source,
      entities: result
    }
  }

  leaseSnapshot () {
    if (!this.active()) return null
    try {
      const now = this.now()
      return [...(this.leaseRegistry?.leases?.values?.() || [])].map(lease => ({
        id: lease.id || null,
        key: lease.key || null,
        ownerId: lease.ownerId || null,
        dimension: lease.dimension || null,
        position: {
          x: Number(lease.x),
          y: Number(lease.y),
          z: Number(lease.z)
        },
        expiresAt: Number.isFinite(Number(lease.expiresAt)) ? Number(lease.expiresAt) : null,
        remainingMs: Number.isFinite(Number(lease.expiresAt)) ? Math.max(0, Number(lease.expiresAt) - now) : null,
        sticky: Boolean(lease.sticky),
        expired: !lease.sticky && Number.isFinite(Number(lease.expiresAt))
          ? Number(lease.expiresAt) <= now
          : null
      }))
    } catch (error) {
      return { error: error?.message || String(error), leases: [] }
    }
  }

  describeCandidate (candidate) {
    try {
      return {
        entityId: candidate?.entityId ?? null,
        name: candidate?.entity?.name || null,
        key: candidate?.key || null,
        dimension: candidate?.dimension || null,
        position: candidate?.position ? copyPosition(candidate.position) : null,
        distance: Number.isFinite(Number(candidate?.distance)) ? Number(candidate.distance) : null,
        interactionDistance: Number.isFinite(Number(candidate?.interactionDistance))
          ? Number(candidate.interactionDistance)
          : null,
        targetDistance: Number.isFinite(Number(candidate?.targetDistance)) ? Number(candidate.targetDistance) : null
      }
    } catch (error) {
      return { error: error?.message || String(error) }
    }
  }

  elapsedSince (startedAt) {
    try {
      return Math.max(0, this.now() - startedAt)
    } catch {
      return null
    }
  }

  log (context, event, fields = {}) {
    if (!this.active()) return
    try {
      const startedAt = Number.isFinite(Number(context?.startedAt)) ? Number(context.startedAt) : null
      const record = {
        timestamp: new Date().toISOString(),
        botId: this.botId,
        routeId: context?.routeId || null,
        event,
        elapsedMs: startedAt === null ? null : this.elapsedSince(startedAt),
        dimension: this.dimension(),
        position: finitePosition(this.bot?.entity?.position) ? copyPosition(this.bot.entity.position) : null,
        vehicle: this.vehicleSnapshot(),
        active: Boolean(this.getActive()),
        ...fields
      }
      this.writer(`[cushion-travel-debug] ${JSON.stringify(record)}`)
    } catch {}
  }

  error (context, event, error, fields = {}) {
    this.log(context, event, {
      ...fields,
      error: {
        code: error?.code || null,
        name: error?.name || null,
        message: error?.message || String(error),
        stack: typeof error?.stack === 'string' ? error.stack : null
      }
    })
  }
}

module.exports = {
  CushionTravelDiagnostics
}
