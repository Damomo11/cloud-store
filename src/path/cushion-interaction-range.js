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

function resolveCushionInteractionRange (bot, maxRange = MAX_CUSHION_INTERACTION_RANGE) {
  const ceiling = finiteRange(maxRange, MAX_CUSHION_INTERACTION_RANGE, 0, MAX_CUSHION_INTERACTION_RANGE)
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

module.exports = {
  DEFAULT_ENTITY_INTERACTION_RANGE,
  MAX_CUSHION_INTERACTION_RANGE,
  resolveCushionInteractionRange
}
