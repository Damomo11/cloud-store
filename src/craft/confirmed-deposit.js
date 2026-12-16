'use strict'

const { createConfirmedWindowClicker } = require('./confirmed-window')

// Used only by crafting's strict return-to-storage path. Each shift requests
// its own authoritative menu; ordinary warehouse deposits keep their adapter.
function createConfirmedDepositor (warehouse, check = () => {}, container, emitDebug, options = {}) {
  if (!container?.type?.match(/^minecraft:generic_9x[1-6]$/) ||
    container.inventoryEnd - container.inventoryStart !== 36 || container.slots?.length !== container.inventoryEnd) return null
  const { bot, catalog, config } = warehouse
  // 他 bot 任务占用放行：登记给其他 bot 的容器格在确认比对中豁免（窗口增量与
  // accept 整窗比对两处都跳过）；chestId 未传（如打包回存）时保持全严格。
  // inventoryStart 取自当前放货窗口（activeWindow 随每次调用更新）。
  let activeWindow = container
  const foreignSlot = options.chestId
    ? index => index < (activeWindow?.inventoryStart ?? 27) && warehouse.isSlotLeasedByOther(options.chestId, index)
    : null
  const click = createConfirmedWindowClicker(bot, catalog, config, emitDebug, {
    allowContainer: true,
    resyncSilentShift: true,
    resyncInvalidatedConfirmation: options.resyncInvalidatedConfirmation === true,
    ...(foreignSlot ? { toleratedSlot: foreignSlot } : {})
  })
  if (!click) return null
  const normalized = value => value ? { itemKey: catalog.fromPrismarineItem(value).itemKey, amount: value.count } : null
  const equal = (a, b) => a?.itemKey === b?.itemKey && a?.amount === b?.amount
  const confirmedSlots = new Map()
  return async (window, item) => {
    check()
    if (window !== activeWindow) confirmedSlots.clear()
    activeWindow = window
    const key = catalog.fromPrismarineItem(item).itemKey
    const ownerUuid = String(options.ownerFor?.(key) || '')
    if (options.ownerFor && !warehouse.canDepositForOwner(window, key, options.chestId, ownerUuid, value => {
      const confirmed = confirmedSlots.get(value.slot)
      if (confirmed && !foreignSlot?.(value.slot) && equal(confirmed, normalized(value))) return confirmed.ownerUuid
    })) return 0
    const free = warehouse.containerFreeSpaceFor(window, key, item)
    if (free <= 0) return 0
    const slot = item.windowSlot
    const before = window.slots.map(normalized)
    const source = before[slot]
    if (!Number.isInteger(slot) || slot < window.inventoryStart || slot >= window.inventoryEnd || source?.itemKey !== key) return 0
    let moved = 0
    try {
      if (window.selectedItem) throw new Error('craft deposit started with a nonempty cursor')
      const confirmation = await click(window, slot, 0, 1, check, (slots, cursor) => {
        if (cursor) return false
        const after = slots.map(normalized)
        if (after[slot] && after[slot].itemKey !== key) return false
        const decrease = source.amount - (after[slot]?.amount || 0)
        if (decrease <= 0 || decrease > Math.min(free, source.amount)) return false
        for (let index = window.inventoryStart; index < window.inventoryEnd; index++) {
          if (index !== slot && !equal(before[index], after[index])) return false
        }
        let increase = 0
        for (let index = 0; index < window.inventoryStart; index++) {
          const a = before[index]
          const b = after[index]
          if (equal(a, b)) continue
          // 他 bot 任务占用内的容器格：变化来自他 bot 的在途搬运，既不算本 bot
          // 的落货增量也不因此拒绝；本 bot 预占给自己的落货格照常严格校验。
          if (foreignSlot && foreignSlot(index)) continue
          if ((a && a.itemKey !== key) || !b || b.itemKey !== key || b.amount < (a?.amount || 0)) return false
          increase += b.amount - (a?.amount || 0)
        }
        if (increase !== decrease) return false
        moved = decrease
        return true
      })
      // The ledger is refreshed at the end of this barrel visit. Until then,
      // only reuse ownership proved by accepted clicks in this same window.
      if (options.ownerFor) {
        for (let index = 0; index < window.inventoryStart; index++) {
          if (!equal(confirmedSlots.get(index), before[index])) confirmedSlots.delete(index)
          if (foreignSlot?.(index) || (before[index] && !confirmedSlots.has(index))) continue
          const after = normalized(confirmation.slots[index])
          if (after?.itemKey === key && !equal(before[index], after)) {
            confirmedSlots.set(index, { ...after, ownerUuid })
          }
        }
      }
      return moved
    } catch (error) {
      error.uncertainTransfer = true
      throw error
    }
  }
}

module.exports = { createConfirmedDepositor }
