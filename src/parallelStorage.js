function splitWithdrawRequests (requests, limit, stackSizeFor, boxesFor = () => [], fullBoxSize = 1728) {
  const lines = requests.map((request, index) => ({
    request, index, amount: BigInt(request.amount), stackSize: BigInt(stackSizeFor(request.itemId)), boxes: boxesFor(request)
  }))
  const parents = lines.map(line => line.index)
  const root = index => {
    while (parents[index] !== index) {
      parents[index] = parents[parents[index]]
      index = parents[index]
    }
    return index
  }
  const joins = new Map()
  for (const line of lines) {
    for (const box of line.boxes) {
      const other = joins.get(box.key)
      if (other === undefined) joins.set(box.key, line.index)
      else parents[root(line.index)] = root(other)
    }
  }
  // An exact Shulker item can also be a source of the contents on another line.
  for (const line of lines) {
    const other = joins.get(line.request.itemKey)
    if (other !== undefined) parents[root(line.index)] = root(other)
  }
  const linked = new Map()
  for (const line of lines) {
    const id = root(line.index)
    if (!linked.has(id)) linked.set(id, [])
    linked.get(id).push(line)
  }
  const jobs = []
  for (const group of linked.values()) {
    const [line] = group
    if (group.length > 1 || line.boxes.some(box => !box.full)) {
      // Keep related physical boxes on one Bot so its planner can reserve the
      // box once and assign the different contents together.
      jobs.push({
        items: group,
        weight: group.reduce((total, row) => total + (row.amount + row.stackSize - 1n) / row.stackSize, 0n)
      })
      continue
    }
    const unit = line.boxes.length ? BigInt(fullBoxSize) : line.stackSize
    const units = (line.amount + unit - 1n) / unit
    const count = units < BigInt(limit) ? units : BigInt(limit)
    let remaining = line.amount
    for (let index = 0n; index < count; index++) {
      const weight = units / count + (index < units % count ? 1n : 0n)
      const chunk = weight * unit
      const amount = chunk < remaining ? chunk : remaining
      jobs.push({ items: [{ ...line, amount }], weight })
      remaining -= amount
    }
  }

  const parts = Array.from({ length: Math.min(limit, jobs.length) }, () => ({ weight: 0n, items: new Map() }))
  jobs.sort((left, right) => left.weight === right.weight ? 0 : left.weight > right.weight ? -1 : 1)
  for (const job of jobs) {
    const part = parts.reduce((best, candidate) => candidate.weight < best.weight ? candidate : best)
    part.weight += job.weight
    for (const line of job.items) {
      const amount = (part.items.get(line.index)?.amount || 0) + Number(line.amount)
      part.items.set(line.index, { ...line.request, amount })
    }
  }
  return parts.map(part => [...part.items.entries()].sort(([a], [b]) => a - b)
    .map(([, request], requestIndex) => ({ ...request, requestIndex })))
}

function waitForDeliveries (deliveriesDone, signal) {
  if (!signal) return deliveriesDone.then(() => true)
  if (signal.aborted) return Promise.resolve(false)
  return new Promise(resolve => {
    const onAbort = () => finish(false)
    const finish = ready => {
      signal.removeEventListener('abort', onAbort)
      resolve(ready)
    }
    signal.addEventListener('abort', onAbort, { once: true })
    deliveriesDone.then(() => finish(true))
  })
}

function makeWithdrawBatch (parts, withdraw, deposit) {
  const delivery = { uncertain: false }
  if (!deposit) return { runs: parts.map(items => worker => withdraw(worker, items, delivery)) }

  // Complete deliveries and return to the warehouse before collecting.
  // Otherwise a Bot could pick up another Bot's outbound drop as a deposit.
  const finished = new Set()
  let open
  const deliveriesDone = new Promise(resolve => { open = resolve })
  const partFinished = index => {
    finished.add(index)
    if (finished.size === parts.length) open()
  }
  return {
    partFinished,
    runs: parts.map((items, index) => async worker => {
      const result = await withdraw(worker, items, delivery)
      if (result?.status !== 'delivered') return result
      if (worker.active) worker.active.phase = 'await_parallel_delivery'
      partFinished(index)
      const ready = await waitForDeliveries(deliveriesDone, worker.taskAbortSignal || worker.warehouse?.connectionAbortController?.signal)
      if (!ready || delivery.uncertain || worker.connectionInvalidated || worker.isActiveCancelled?.()) {
        return { ...result, status: 'interrupted' }
      }
      try {
        const collected = await deposit(worker)
        return { ...result, status: collected && !collected.reason ? 'delivered_then_deposit' : 'interrupted', deposit: collected }
      } catch (error) {
        // Preserve the already delivered items even if the second phase fails.
        return { ...result, status: 'interrupted', error }
      }
    })
  }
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
  const complete = errors.length === 0 && receipts.every(result => type === 'deposit'
    ? result && !result.reason
    : result?.status === 'delivered' || result?.status === 'delivered_then_deposit')
  const empty = errors.length === 0 && receipts.every(result =>
    ['empty_plan', 'failed_no_location', 'failed_no_withdraw'].includes(result?.status))
  const status = complete ? 'delivered' : empty ? 'no_delivery' : 'needs_review'
  return {
    status,
    errors,
    receipt: {
      outcome: complete ? (type === 'deposit' ? 'deposit' : 'delivered') : empty ? 'no_delivery' : 'partial',
      delivered: mergeReceiptItems(receipts.flatMap(result => result?.delivered || [])),
      deposited: mergeReceiptItems(receipts.flatMap(result => (type === 'deposit' ? result?.deposited : result?.deposit?.deposited) || [])),
      bots: parts.length
    }
  }
}

module.exports = { splitWithdrawRequests, makeWithdrawBatch, parallelReceipt }
