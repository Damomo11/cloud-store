'use strict'

function slotKey (chestId, slot) {
  return chestId + ':' + slot
}

function plannedSlots (allocations) {
  const slots = new Map()
  for (const allocation of allocations) {
    for (const source of allocation.sourcePlan?.sources || []) {
      for (const { slot, count } of source.slots || []) {
        const key = slotKey(source.chestId, slot)
        slots.set(key, (slots.get(key) || 0) + count)
      }
    }
  }
  return slots
}

// Order claims reserve quantities across all batches. Window leases still
// guard the actual movement of a container slot.
class WithdrawSourceReservations {
  constructor () {
    this.byOrder = new Map()
    this.totals = new Map()
  }

  reserve (order, allocations) {
    const claimed = plannedSlots(allocations)
    if (!claimed.size) return
    const existing = this.byOrder.get(order) || new Map()
    for (const [key, count] of claimed) {
      existing.set(key, (existing.get(key) || 0) + count)
      this.totals.set(key, (this.totals.get(key) || 0) + count)
    }
    this.byOrder.set(order, existing)
  }

  release (order, allocations) {
    const existing = this.byOrder.get(order)
    if (!existing) return
    const claims = allocations ? plannedSlots(allocations) : existing
    for (const [key, count] of claims) {
      const released = Math.min(count, existing.get(key) || 0)
      if (!released) continue
      const orderRemaining = existing.get(key) - released
      if (orderRemaining) existing.set(key, orderRemaining)
      else existing.delete(key)
      const totalRemaining = this.totals.get(key) - released
      if (totalRemaining) this.totals.set(key, totalRemaining)
      else this.totals.delete(key)
    }
    if (!existing.size) this.byOrder.delete(order)
  }

  reservedByOther (chestId, slot, order) {
    const key = slotKey(chestId, slot)
    return (this.totals.get(key) || 0) - (this.byOrder.get(order)?.get(key) || 0)
  }

  unclaimedRows (rows, { wholeSlot = false } = {}) {
    if (!this.totals.size) return rows
    return rows.flatMap(row => {
      const reserved = this.totals.get(slotKey(row.chestId, row.slot)) || 0
      if (!reserved) return [row]
      const amount = Number(row.amount) - reserved
      return !wholeSlot && amount > 0 ? [{ ...row, amount }] : []
    })
  }
}

module.exports = { WithdrawSourceReservations }
