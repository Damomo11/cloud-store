'use strict'

const { createHash } = require('node:crypto')
const states = new WeakMap()
const MAX_PROFILES = 4096
const playerName = value => typeof value === 'string' && /^[A-Za-z0-9_]{1,16}$/.test(value)

function normalizeUuid (value) {
  if (typeof value !== 'string') return null
  const hex = value.replace(/-/g, '').toLowerCase()
  if (!/^[0-9a-f]{32}$/.test(hex)) return null
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

// Java UUID.nameUUIDFromBytes: MD5 of the bytes, without a UUID namespace.
function yuiMorphUuid (owner, disguiseName, skinName = disguiseName) {
  const uuid = normalizeUuid(owner)
  if (!uuid || !playerName(disguiseName) || !playerName(skinName)) return null
  const bytes = createHash('md5').update(`yuimorph:${uuid}:${disguiseName.toLowerCase()}:${skinName.toLowerCase()}`, 'utf8').digest()
  bytes[6] = (bytes[6] & 0x0f) | 0x30
  bytes[8] = (bytes[8] & 0x3f) | 0x80
  return normalizeUuid(bytes.toString('hex'))
}

function skinProfileName (properties) {
  if (!Array.isArray(properties)) return null
  const encoded = properties.find(property => property?.name === 'textures')?.value
  if (typeof encoded !== 'string' || encoded.length > 16384) return null
  try {
    const name = JSON.parse(Buffer.from(encoded, 'base64').toString('utf8')).profileName
    return playerName(name) ? name : null
  } catch { return null }
}

// Mineflayer only retains skin URL/model. Preserve the server-supplied profile
// name needed to verify a custom-skin virtual UUID. Do not send any packets.
function installPlayerIdentityTracker (bot) {
  if (states.has(bot)) return states.get(bot).dispose
  const profiles = new Map()
  const client = bot._client
  const clear = () => profiles.clear()
  const remove = packet => {
    for (const uuid of packet?.players || []) profiles.delete(normalizeUuid(uuid))
  }
  const info = packet => {
    const action = packet?.action
    const add = action === 0 || action === 'add_player' || action?.add_player === true
    const deleted = action === 4 || action === 'remove_player'
    for (const row of packet?.data || []) {
      const uuid = normalizeUuid(row?.uuid)
      if (!uuid) continue
      if (deleted) { profiles.delete(uuid); continue }
      const previous = profiles.get(uuid)
      if (!add && !previous) continue
      const name = add ? (row.player?.name || row.name) : previous.name
      if (!playerName(name)) continue
      const properties = row.player?.properties || row.properties
      profiles.set(uuid, {
        name,
        listed: typeof row.listed === 'boolean' ? row.listed : previous?.listed,
        skinName: add ? skinProfileName(properties) : previous.skinName
      })
      if (profiles.size > MAX_PROFILES) profiles.delete(profiles.keys().next().value)
    }
  }
  const dispose = () => {
    clear()
    client?.removeListener?.('player_info', info)
    client?.removeListener?.('player_remove', remove)
    client?.removeListener?.('login', clear)
    client?.removeListener?.('end', dispose)
    states.delete(bot)
  }
  states.set(bot, { profiles, dispose })
  client?.on?.('player_info', info)
  client?.on?.('player_remove', remove)
  client?.on?.('login', clear)
  client?.on?.('end', dispose)
  return dispose
}

function resolvePlayerEntity (bot, username, getKnownAccountUuid) {
  const name = String(username || '')
  const missing = { entity: null, source: '' }
  if (!name) return missing
  installPlayerIdentityTracker(bot)
  const profiles = states.get(bot).profiles
  const lower = name.toLowerCase()
  const entries = bot.entities instanceof Map ? [...bot.entities.values()] : Object.values(bot.entities || {})
  const usable = entity => entity && entity !== bot.entity && entity.isValid !== false &&
    entity.position && ['x', 'y', 'z'].every(axis => Number.isFinite(entity.position[axis])) &&
    (entity.id == null || bot.entity?.id == null || entity.id !== bot.entity.id)
  const live = entries.filter(usable)
  const tabName = Object.keys(bot.players || {}).find(key => key.toLowerCase() === lower)
  const tab = tabName ? bot.players[tabName] : null
  // YuiMorph advertises virtual player profiles as unlisted. Keep these out of
  // real identity selection, including when their names shadow real players.
  const realProfiles = [...profiles].filter(([, profile]) => profile.name.toLowerCase() === lower && profile.listed !== false)
  const tabUuid = normalizeUuid(tab?.uuid)
  // A name-based Tab entry can point at a v3 disguise while the real player
  // is already spawned. Accept a known online account only on a live UUID
  // match, and leave a conflicting online profile to the regular resolver.
  if (tabUuid?.[14] === '3') {
    const accountUuid = normalizeUuid(getKnownAccountUuid?.(name))
    if (accountUuid?.[14] === '4' && realProfiles.every(([uuid]) => uuid[14] === '3' || uuid === accountUuid)) {
      const matches = live.filter(entity => normalizeUuid(entity.uuid) === accountUuid)
      if (matches.length > 1) return missing
      const accountEntity = matches[0]
      if (typeof accountEntity?.username === 'string' && accountEntity.username.toLowerCase() === lower) {
        return { entity: accountEntity, source: 'account-uuid' }
      }
    }
  }
  if (realProfiles.length > 1) return missing
  const trackedTab = profiles.get(tabUuid)
  const expected = realProfiles[0]?.[0] || (tabUuid &&
    (!profiles.size || (trackedTab && trackedTab.listed !== false)) ? tabUuid : null)
  if (expected) {
    const matches = live.filter(entity => normalizeUuid(entity.uuid) === expected)
    if (matches.length > 1) return missing
    if (matches.length === 1) return { entity: matches[0], source: 'uuid' }
    // A directly linked real entity is valid only if it is current in the
    // entity table (or the table is absent on an older client).
    if (usable(tab?.entity) && normalizeUuid(tab.entity.uuid) === expected &&
        (bot.entities == null || live.includes(tab.entity))) return { entity: tab.entity, source: 'uuid' }
    const virtual = live.filter(entity => {
      const observed = normalizeUuid(entity.uuid)
      if (!observed || observed[14] !== '3') return false
      const profile = profiles.get(observed)
      const disguiseName = profile?.name || entity.username
      if (!playerName(disguiseName)) return false
      return [...new Set([disguiseName, profile?.skinName].filter(Boolean))]
        .some(skinName => yuiMorphUuid(expected, disguiseName, skinName) === observed)
    })
    return virtual.length === 1 ? { entity: virtual[0], source: 'yuimorph-uuid' } : missing
  }
  // Legacy protocol adapters without UUID fields keep the existing name path.
  // A conflicting or unrecognized UUID never falls back to matching a name.
  const legacy = entity => usable(entity) && !normalizeUuid(entity.uuid)
  if (legacy(tab?.entity) && !normalizeUuid(tab?.uuid) && !profiles.size) {
    return { entity: tab.entity, source: tabName === name ? 'players' : 'players-variant' }
  }
  if (profiles.size || normalizeUuid(tab?.uuid)) return missing
  const matches = live.filter(entity => legacy(entity) && entity.type === 'player' &&
    typeof entity.username === 'string' && entity.username.toLowerCase() === lower)
  return matches.length === 1 ? { entity: matches[0], source: 'entities' } : missing
}

module.exports = { resolvePlayerEntity, installPlayerIdentityTracker, yuiMorphUuid }
