'use strict'

const DEFAULT_ENTITY_INTERACTION_RANGE = 3
const MAX_CUSHION_INTERACTION_RANGE = 6
const ENTITY_INTERACTION_ATTRIBUTE_NAMES = new Set([
  'entity_interaction_range',
  'generic.entity_interaction_range',
  'player.entity_interaction_range'
])

function finiteRange (value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, number))
}

function normalizeAttributeName (key) {
  return String(key || '')
    .trim()
    .toLowerCase()
    .replace(/^minecraft:/, '')
}

function attributeValue (attribute) {
  const base = Number(attribute?.value ?? attribute)
  if (!Number.isFinite(base)) return null
  const modifiers = Array.isArray(attribute?.modifiers) ? attribute.modifiers : []
  const validModifier = modifier => (
    modifier &&
    Number.isInteger(Number(modifier.operation)) &&
    Number.isFinite(Number(modifier.amount))
  )

  let value = base
  for (const modifier of modifiers) {
    if (validModifier(modifier) && Number(modifier.operation) === 0) {
      value += Number(modifier.amount)
    }
  }
  const afterAdd = value
  for (const modifier of modifiers) {
    if (validModifier(modifier) && Number(modifier.operation) === 1) {
      value += afterAdd * Number(modifier.amount)
    }
  }
  for (const modifier of modifiers) {
    if (validModifier(modifier) && Number(modifier.operation) === 2) {
      value += value * Number(modifier.amount)
    }
  }
  return value
}

function resolveCushionInteractionRange (
  bot,
  maxRange = MAX_CUSHION_INTERACTION_RANGE,
  override = null
) {
  const ceiling = finiteRange(maxRange, MAX_CUSHION_INTERACTION_RANGE, 0, MAX_CUSHION_INTERACTION_RANGE)
  const configured = Number(override)
  if (Number.isFinite(configured) && configured > 0) {
    return {
      range: Math.min(ceiling, configured),
      source: 'config'
    }
  }
  const attributes = bot?.entity?.attributes || {}
  for (const [key, attribute] of Object.entries(attributes)) {
    if (!ENTITY_INTERACTION_ATTRIBUTE_NAMES.has(normalizeAttributeName(key))) continue
    const value = attributeValue(attribute)
    if (value === null) continue
    return {
      range: Math.min(ceiling, Math.max(0, value)),
      source: key
    }
  }
  return {
    range: Math.min(ceiling, DEFAULT_ENTITY_INTERACTION_RANGE),
    source: 'default'
  }
}

function finiteDimension (value, fallback = 0) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : fallback
}

function cushionInteractionDistance (bot, entity) {
  const player = bot?.entity
  const playerPosition = player?.position
  const entityPosition = entity?.position
  if (!playerPosition || !entityPosition) return Number.POSITIVE_INFINITY

  const coordinates = [
    playerPosition.x, playerPosition.y, playerPosition.z,
    entityPosition.x, entityPosition.y, entityPosition.z
  ].map(Number)
  if (!coordinates.every(Number.isFinite)) return Number.POSITIVE_INFINITY

  const [px, py, pz, ex, ey, ez] = coordinates
  const isCushion = String(entity?.name || '').trim().replace(/^minecraft:/i, '').toLowerCase() === 'cushion'
  const playerHalfWidth = finiteDimension(player.width, 0.6) / 2
  const entityHalfWidth = finiteDimension(entity.width, isCushion ? 1 : 0) / 2
  const horizontalX = Math.max(0, Math.abs(px - ex) - playerHalfWidth - entityHalfWidth)
  const horizontalZ = Math.max(0, Math.abs(pz - ez) - playerHalfWidth - entityHalfWidth)

  const playerMinY = py
  const playerMaxY = py + finiteDimension(player.height, 1.8)
  const entityMinY = ey
  const entityMaxY = ey + finiteDimension(entity.height, isCushion ? 0.25 : 0)
  const vertical = entityMaxY < playerMinY
    ? playerMinY - entityMaxY
    : (playerMaxY < entityMinY ? entityMinY - playerMaxY : 0)

  return Math.hypot(horizontalX, vertical, horizontalZ)
}

module.exports = {
  DEFAULT_ENTITY_INTERACTION_RANGE,
  MAX_CUSHION_INTERACTION_RANGE,
  cushionInteractionDistance,
  resolveCushionInteractionRange
}
