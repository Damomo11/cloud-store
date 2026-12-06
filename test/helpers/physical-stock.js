'use strict'

// 模拟一次已确认的木桶变化，余额、异常和预留仍由真实 StoreDb 处理。
function moveStock (db, owner, item, delta, options = {}) {
  if (!delta) return
  const stack = item.itemId.endsWith('shulker_box') ? 1 : 64
  let remaining = Math.abs(delta)
  const sources = delta < 0 ? db.listSlotsForItemKey(item.itemKey, owner) : []
  const chestIds = [...new Set(sources.map(row => row.chestId))]
  if (delta < 0 && sources.reduce((n, row) => n + row.amount, 0) < remaining) throw new Error('测试货架库存不足')
  for (let x = 0; remaining > 0; x++) {
    const chestId = delta < 0 ? chestIds[x] : `${x},64,0`
    if (!chestId) throw new Error('测试归属格库存不足')
    const rows = db.listChestSlots(chestId).filter(row => row.slot != null)
    if (delta > 0) db.upsertChest({ chestId, x, y: 64, z: 0, blockName: 'barrel' })
    const slots = new Map(rows.map(row => [row.slot, { ...db.getItemByKey(row.itemKey), slot: row.slot, amount: row.amount }]))
    const owners = db.listSlotOwners(chestId)
    const takes = []
    for (let slot = 0; slot < 27 && remaining; slot++) {
      const row = slots.get(slot)
      if (row && (row.itemKey !== item.itemKey || owners.get(slot) !== owner)) continue
      const amount = Math.min(remaining, delta < 0 ? row?.amount || 0 : stack - (row?.amount || 0))
      if (!amount) continue
      remaining -= amount
      const after = (row?.amount || 0) + Math.sign(delta) * amount
      if (after) slots.set(slot, { ...item, amount: after, slot })
      else slots.delete(slot)
      if (delta < 0) takes.push({ ownerUuid: owner, itemKey: item.itemKey, slot, amount })
    }
    db.replaceChestSlots(chestId, [...slots.values()], { cause: delta < 0 ? 'withdraw' : 'deposit', owner, takes, ...options })
  }
}

module.exports = { moveStock }
