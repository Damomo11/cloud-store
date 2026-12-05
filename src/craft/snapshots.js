'use strict'

const FORMAT = 'item-key-v1'
const FIELDS = ['physicalTotals', 'physicalLedgerTotals', 'accountTotalsAtStart', 'recoveryBaseline', 'recoveryLedgerBaseline']

function mapSnapshots (data, transform) {
  const next = { ...data }
  for (const field of FIELDS) {
    if (Array.isArray(data[field])) next[field] = transform(data[field])
  }
  if (data.recoveryIntent && typeof data.recoveryIntent === 'object' && !Array.isArray(data.recoveryIntent)) {
    next.recoveryIntent = { ...data.recoveryIntent }
    for (const field of ['baseline', 'ledgerBaseline']) {
      if (Array.isArray(data.recoveryIntent[field])) next.recoveryIntent[field] = transform(data.recoveryIntent[field])
    }
  }
  return next
}

function compactCraftSnapshots (data, database) {
  if (Object.hasOwn(data, 'snapshotFormat') && data.snapshotFormat !== FORMAT) {
    throw new Error('unsupported craft snapshot format')
  }
  const keys = new Set()
  mapSnapshots(data, values => {
    for (const row of values) {
      if (row?.itemKey && Object.hasOwn(row, 'itemId')) keys.add(row.itemKey)
    }
    return values
  })
  if (!keys.size) return data
  // A historical baseline can predate catalog corrections. Reference only
  // identical durable metadata; preserve unregistered or different evidence.
  const catalog = new Map(database.prepare(`
    SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
           nbt_json AS nbtJson, meta_json AS metaJson FROM items
    WHERE item_key IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify([...keys])).map(row => [row.itemKey, row]))
  if (!catalog.size) return data
  const next = mapSnapshots(data, values => values.map(row => {
    const metadata = catalog.get(row?.itemKey)
    if (!metadata || ['itemId', 'displayName', 'nbtJson', 'metaJson'].some(field => row[field] !== metadata[field])) return row
    const { itemId, displayName, nbtJson, metaJson, ...quantity } = row
    return quantity
  }))
  next.snapshotFormat = FORMAT
  return next
}

function expandCraftSnapshots (data, database, { terminal = false } = {}) {
  if (!Object.hasOwn(data, 'snapshotFormat')) return data // Legacy full snapshots.
  if (data.snapshotFormat !== FORMAT) throw new Error('unsupported craft snapshot format')
  const keys = new Set()
  mapSnapshots(data, values => {
    for (const row of values) {
      if (row && Object.hasOwn(row, 'itemId')) continue // Unregistered full evidence.
      if (!row?.itemKey || !Number.isSafeInteger(row.amount) || row.amount < 0) {
        throw new Error('invalid persisted craft snapshot quantity')
      }
      keys.add(row.itemKey)
    }
    return values
  })
  // Load each identity once across all baseline copies, never once per row.
  const catalog = new Map(keys.size ? database.prepare(`
    SELECT item_key AS itemKey, item_id AS itemId, display_name AS displayName,
           nbt_json AS nbtJson, meta_json AS metaJson
    FROM items WHERE item_key IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify([...keys])).map(row => [row.itemKey, row]) : [])
  const next = mapSnapshots(data, values => values.map(row => {
    if (Object.hasOwn(row, 'itemId')) return row
    const metadata = catalog.get(row.itemKey)
    if (!metadata) {
      // Catalog clearing/canonicalization is allowed after completion. History
      // still retains exact quantities; an unfinished operation must fail closed.
      if (terminal) return row
      throw new Error('craft snapshot catalog metadata is missing: ' + row.itemKey)
    }
    return { ...metadata, ...row }
  }))
  delete next.snapshotFormat
  return next
}

module.exports = { compactCraftSnapshots, expandCraftSnapshots }
