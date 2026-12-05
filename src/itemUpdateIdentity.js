'use strict'

// Normalize representation details only. Stored metadata stays intact for
// inspection; these values are used for identity comparisons and fingerprints.
function normalizeUpdateComponents (components) {
  if (!Array.isArray(components)) return components
  const charm = components.some(c => c?.type === 'custom_data' &&
    Number(c.data?.PublicBukkitValues?.['tslplugins:thunder_charm']) === 1 &&
    Number(c.data?.PublicBukkitValues?.['tslplugins:thunder_charm_version']) > 0)
  return components.filter(c => !(charm && c?.type === 'item_model')).map(component => {
    if (!component || typeof component !== 'object') return component
    let data = component.data
    if (component.type === 'enchantment_glint_override' && [0, 1, false, true].includes(data)) data = Boolean(data)
    if (component.type === 'custom_model_data' && data && typeof data === 'object' && !Array.isArray(data)) {
      data = { ...data }
      for (const key of ['floats', 'flags', 'strings', 'colors']) {
        if (Array.isArray(data[key]) && !data[key].length) delete data[key]
      }
    }
    if (component.type === 'consumable' && data && typeof data === 'object' && !Array.isArray(data)) {
      data = { ...data }
      if (data.makes_particles === undefined && data.has_consume_particles !== undefined) data.makes_particles = Boolean(data.has_consume_particles)
      delete data.has_consume_particles
      if (data.makes_particles === 0 || data.makes_particles === 1) data.makes_particles = Boolean(data.makes_particles)
      if (Array.isArray(data.effects) && !data.effects.length) delete data.effects
      // This plugin's versioned marker identifies the charm. Its playback
      // sound/model can change with a resource-pack update; effects and version
      // remain part of identity. Do not guess numeric sound IDs globally.
      if (charm) delete data.sound
    }
    if (component.type === 'custom_data' && typeof data?.['craftengine:id'] === 'string' && data['craftengine:id']) {
      data = { ...data }
      delete data['craftengine:network_data']
      delete data['craftengine:network_modifiers']
    }
    return { ...component, data }
  })
}

function isContainer (item) {
  if (/(?:shulker_box|bundle)$/.test(item?.itemId || '')) return true
  try {
    const meta = JSON.parse(item.metaJson || '{}')
    return meta?.components?.some(c => ['container', 'bundle_contents', 'charged_projectiles'].includes(c?.type)) || false
  } catch { return true }
}

// Continuity is local to one unchanged slot and quantity. This transfers no
// identity to other slots and never merges same-name variants in the catalog.
function sameSlotName (before, after) {
  return Boolean(before && after && before.itemId === after.itemId &&
    typeof before.displayName === 'string' && before.displayName.trim() &&
    before.displayName === after.displayName && !isContainer(before) && !isContainer(after))
}

module.exports = { normalizeUpdateComponents, sameSlotName }
