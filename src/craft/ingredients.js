'use strict'

function decode (value) {
  return typeof value === 'string' ? JSON.parse(value || 'null') : value
}

// The recipe planner knows vanilla IDs only. A server item can have the same
// ID as an ingredient while its components make it valuable or uncraftable.
// Inspect the contents of boxed rows, never the metadata of the source box.
function isPlainCraftInput (row) {
  try {
    const nbt = decode(row.nbtJson ?? row.nbt)
    if (nbt != null && (typeof nbt !== 'object' || Array.isArray(nbt) || Object.keys(nbt).length)) return false
    const meta = decode(row.metaJson)
    if (meta == null) return true
    if (typeof meta !== 'object' || Array.isArray(meta)) return false
    return Object.entries(meta).every(([key, value]) => {
      if (key === 'metadata') return value == null || value === 0
      if (['components', 'removeComponents', 'removedComponents'].includes(key)) {
        return value == null || (Array.isArray(value) && !value.length)
      }
      return false
    })
  } catch {
    return false
  }
}

module.exports = { isPlainCraftInput }
