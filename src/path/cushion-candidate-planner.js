'use strict'

const { cushionLeaseKey } = require('./cushion-lease-registry')

const ENTITY_ID_MIN = -2147483648
const ENTITY_ID_MAX = 2147483647

function normalizeCushionName (name) {
  return String(name || '').trim().replace(/^minecraft:/i, '').toLowerCase()
}

function isValidEntityId (value) {
  if (value === null || value === undefined || value === '') return false
  const id = Number(value)
  return Number.isInteger(id) && id >= ENTITY_ID_MIN && id <= ENTITY_ID_MAX
}

function distanceBetween (a, b) {
  const dx = Number(a?.x) - Number(b?.x)
  const dy = Number(a?.y) - Number(b?.y)
  const dz = Number(a?.z) - Number(b?.z)
  return Math.hypot(dx, dy, dz)
}

function isFinitePosition (position) {
  return Boolean(position) &&
    Number.isFinite(Number(position.x)) &&
    Number.isFinite(Number(position.y)) &&
    Number.isFinite(Number(position.z))
}

function finiteRange (value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function planCushionHop ({
  entities = {},
  current,
  target,
  dimension = 'unknown',
  radius = 6,
  progressEpsilon = 0.05,
  visited = new Set(),
  isAvailable = () => true,
  distanceToEntity = null
} = {}) {
  if (!isFinitePosition(current) || !isFinitePosition(target)) return null

  const maxRadius = finiteRange(radius, 6, 0, 6)
  const minProgress = finiteRange(progressEpsilon, 0.05, 0, Number.POSITIVE_INFINITY)
  const currentTargetDistance = distanceBetween(current, target)
  const candidates = []

  for (const entity of Object.values(entities || {})) {
    if (!entity || normalizeCushionName(entity.name) !== 'cushion') continue
    if (!isValidEntityId(entity.id) || !isFinitePosition(entity.position)) continue

    const entityDimension = entity.dimension ?? entity.dimensionName
    if (entityDimension && entityDimension !== dimension) continue

    const position = {
      x: Number(entity.position.x),
      y: Number(entity.position.y),
      z: Number(entity.position.z)
    }
    const key = cushionLeaseKey(dimension, position)
    if (visited?.has?.(key) || !isAvailable(key)) continue

    const distance = distanceBetween(current, position)
    const interactionDistance = typeof distanceToEntity === 'function'
      ? Number(distanceToEntity(entity, current))
      : distance
    const targetDistance = distanceBetween(position, target)
    if (!Number.isFinite(interactionDistance) || interactionDistance > maxRadius) continue
    if (targetDistance > currentTargetDistance - minProgress) continue

    candidates.push({ entity, key, position, distance, interactionDistance, targetDistance })
  }

  candidates.sort((a, b) =>
    a.targetDistance - b.targetDistance ||
    a.distance - b.distance ||
    a.position.x - b.position.x ||
    a.position.y - b.position.y ||
    a.position.z - b.position.z ||
    Number(a.entity.id) - Number(b.entity.id)
  )
  return candidates[0] || null
}

module.exports = {
  distanceBetween,
  isValidEntityId,
  normalizeCushionName,
  planCushionHop
}
