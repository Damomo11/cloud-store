'use strict'

const ENTITY_DEBUG_RADIUS = 16
const LIVING_TYPES = new Set(['player', 'mob', 'animal', 'living', 'ambient', 'hostile', 'passive'])
const validPosition = position => position && ['x', 'y', 'z'].every(axis => Number.isFinite(position[axis]))
const uuidKey = value => typeof value === 'string' ? value.replace(/-/g, '').toLowerCase() : ''
const stringOrNull = value => typeof value === 'string' && value ? value : null

// Read only the already-synchronized entity table. This does not establish
// ownership of a disguise; UUID/id comparisons are diagnostic evidence only.
function nearestEntitySnapshot (bot, actor) {
  const origin = bot?.entity?.position
  if (!validPosition(origin)) throw new Error('机器人坐标不可用')
  const entries = bot.entities instanceof Map ? bot.entities.values() : Object.values(bot.entities || {})
  let nearest = null
  let nearestDistance = Infinity
  for (const entity of entries) {
    if (!entity || entity === bot.entity || entity.isValid === false ||
        (entity.id != null && entity.id === bot.entity.id) || !validPosition(entity.position)) continue
    const type = entity.type || bot.registry?.entities?.[entity.entityType]?.type
    if (!LIVING_TYPES.has(type)) continue
    const distance = Math.hypot(entity.position.x - origin.x, entity.position.y - origin.y, entity.position.z - origin.z)
    if (distance > ENTITY_DEBUG_RADIUS || distance >= nearestDistance) continue
    nearest = entity
    nearestDistance = distance
  }
  const lower = String(actor || '').toLowerCase()
  const tabName = Object.keys(bot.players || {}).find(name => name.toLowerCase() === lower)
  const tab = tabName ? bot.players[tabName] : null
  const tabUuid = stringOrNull(tab?.uuid)
  const actorEntityId = tab?.entity?.id ?? null
  return {
    bot: bot.username || '',
    radius: ENTITY_DEBUG_RADIUS,
    origin: { x: origin.x, y: origin.y, z: origin.z },
    actorTab: { name: tabName || null, uuid: tabUuid, entityId: actorEntityId },
    nearest: nearest ? {
      id: nearest.id ?? null,
      uuid: stringOrNull(nearest.uuid),
      username: stringOrNull(nearest.username),
      name: stringOrNull(nearest.name),
      type: stringOrNull(nearest.type || bot.registry?.entities?.[nearest.entityType]?.type),
      position: { x: nearest.position.x, y: nearest.position.y, z: nearest.position.z },
      distance: Number(nearestDistance.toFixed(3)),
      width: Number.isFinite(nearest.width) ? nearest.width : null,
      height: Number.isFinite(nearest.height) ? nearest.height : null,
      matchesActorUuid: tabUuid && stringOrNull(nearest.uuid) ? uuidKey(tabUuid) === uuidKey(nearest.uuid) : null,
      matchesActorEntityId: actorEntityId != null && nearest.id != null ? actorEntityId === nearest.id : null
    } : null
  }
}

module.exports = { nearestEntitySnapshot, ENTITY_DEBUG_RADIUS }
