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

// A whole-warehouse baseline supplies variants for old itemId-only evidence.
// Its unrelated rows never become part of the order's reconciliation scope.
function craftReconciliationKeys ({ data, reservations, reserved, observed, candidates, itemsById }) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('合成记录格式无效')
  if (Object.hasOwn(data, 'snapshotFormat') && data.snapshotFormat !== FORMAT) throw new Error('未知合成快照格式')
  const keys = new Set()
  const ids = new Set()
  const add = rows => {
    if (rows == null) return
    if (!Array.isArray(rows)) throw new Error('合成物品记录格式无效')
    for (const row of rows) {
      if (!row?.itemKey && !row?.itemId && !row?.sourceShulkerItemKey && !row?.reservationItemKey) throw new Error('缺少物品标识')
      for (const key of [row.itemKey, row.sourceShulkerItemKey, row.reservationItemKey]) {
        if (key) keys.add(String(key))
      }
      if (!row.itemKey && row.itemId) ids.add(String(row.itemId))
    }
  }
  for (const rows of [reservations, reserved, data.inputs, data.boxReservations, data.held, data.recoveryIntent?.observed, observed]) add(rows)
  for (const pending of [data.pending, data.recoveryIntent?.pending]) {
    if (pending == null) continue
    for (const field of ['before', 'expectedConsumed', 'expectedProduced']) add(pending[field])
  }
  if (ids.size) {
    for (const id of ids) add(itemsById(id))
    for (const rows of [data.physicalTotals, data.recoveryBaseline, data.recoveryIntent?.baseline, candidates]) {
      for (const row of rows || []) if (row?.itemKey && ids.has(row.itemId)) keys.add(row.itemKey)
    }
  }
  return keys
}

module.exports = { compactCraftSnapshots, expandCraftSnapshots, craftReconciliationKeys }
