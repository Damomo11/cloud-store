const WITHDRAW_BACKPACK_SLOTS = 36

function distributeWithdrawBatches (batches, limit) {
  const count = Math.max(1, Math.min(limit, batches.length))
  const trips = Math.floor(batches.length / count)
  const extra = batches.length % count
  let offset = 0
  return Array.from({ length: count }, (_, index) => {
    const end = offset + trips + (index < extra ? 1 : 0)
    const group = batches.slice(offset, end)
    offset = end
    return group
  })
}

function mergeReceiptItems (rows) {
  const items = new Map()
  for (const { itemId, itemKey, amount } of rows) {
    items.set(itemKey, { itemId, itemKey, amount: (items.get(itemKey)?.amount || 0) + amount })
  }
  return [...items.values()]
}

function parallelReceipt (type, parts) {
  const receipts = parts.filter(part => part.status === 'fulfilled').map(part => part.value)
  const errors = parts.filter(part => part.status === 'rejected').map(part => part.reason)
  for (const receipt of receipts) if (receipt?.error) errors.push(receipt.error)
  const deposit = type === 'deposit'
  const complete = errors.length === 0 && receipts.every(result => deposit
    ? result && !result.reason
    : result?.status === 'delivered')
  const empty = errors.length === 0 && receipts.every(result =>
    ['empty_plan', 'failed_no_location', 'failed_no_withdraw'].includes(result?.status))
  const status = complete ? 'delivered' : empty ? 'no_delivery' : 'needs_review'
  return {
    status,
    errors,
    receipt: {
      outcome: complete ? (deposit ? 'deposit' : 'delivered') : empty ? 'no_delivery' : 'partial',
      delivered: mergeReceiptItems(receipts.flatMap(result => result?.delivered || [])),
      deposited: deposit ? mergeReceiptItems(receipts.flatMap(result => result?.deposited || [])) : [],
      bots: parts.length
    }
  }
}

module.exports = { WITHDRAW_BACKPACK_SLOTS, distributeWithdrawBatches, parallelReceipt }
