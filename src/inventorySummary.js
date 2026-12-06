const crypto = require('node:crypto')

function detailVersion (row) {
  return crypto.createHash('sha256').update(JSON.stringify([row.nbtJson || '', row.metaJson || '', (row.shulkerContents || []).map(child => [child.itemKey, child.amount, child.slotCount])])).digest('hex')
}

// Counts and small presentation hints travel with the list. Exact components
// and container slots are loaded through the owner-scoped detail endpoint.
function compactInventory (inventory) {
  const rows = new Map()
  const hints = new Set(['custom_name', 'item_name', 'enchantments', 'stored_enchantments', 'damage', 'max_damage', 'unbreakable', 'enchantment_glint_override', 'dyed_color', 'trim', 'potion_contents'])
  const add = (row, loose, boxed) => {
    if (!Number.isSafeInteger(loose) || !Number.isSafeInteger(boxed) || loose < 0 || boxed < 0) throw new Error('库存数量超过安全范围。')
    if (!loose && !boxed) return
    const old = rows.get(row.itemKey)
    if (old) {
      old.loose += loose
      old.boxed += boxed
      if (!Number.isSafeInteger(old.loose + old.boxed)) throw new Error('库存数量超过安全范围。')
      return
    }
    let meta = {}
    try { meta = typeof row.metaJson === 'string' ? JSON.parse(row.metaJson || '{}') : row.metaJson || {} } catch {}
    const components = Array.isArray(meta?.components)
      ? meta.components.filter(value => hints.has(String(value?.type || '').replace(/^minecraft:/, '')))
      : Object.fromEntries(Object.entries(meta?.components || {}).filter(([key]) => hints.has(key.replace(/^minecraft:/, ''))))
    const metadata = meta?.metadata && typeof meta.metadata === 'object'
      ? Object.fromEntries(Object.entries(meta.metadata).filter(([key]) => ['display', 'Enchantments', 'StoredEnchantments', 'Damage', 'Unbreakable'].includes(key))) : null
    rows.set(row.itemKey, {
      itemKey: row.itemKey, itemId: row.itemId, displayName: row.displayName,
      baseDisplayName: row.baseDisplayName || '', shortCode: row.shortCode || '',
      globalAliases: row.globalAliases || [], personalAliases: row.personalAliases || [],
      contentsText: (row.shulkerContents || []).map(child => `${child.displayName} ${child.itemId} ${(child.personalAliases || []).join(' ')} ${(child.globalAliases || []).join(' ')}`).join(' '),
      metaJson: JSON.stringify({ components, metadata }),
      nbtJson: row.itemId.endsWith('shulker_box') ? '' : row.nbtJson || '',
      detailsVersion: detailVersion(row), detailsPending: true, loose, boxed
    })
  }
  for (const row of inventory.items) {
    const available = Math.max(0, row.available)
    add(row, available, 0)
    for (const child of row.shulkerContents || []) add(child, 0, available * child.amount)
  }
  return { format: 2, ownerUuid: inventory.ownerUuid, ownerLabel: inventory.ownerLabel, stats: inventory.stats, items: [...rows.values()] }
}

module.exports = { compactInventory, detailVersion }
