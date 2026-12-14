const WITHDRAW_BACKPACK_SLOTS = 36

function ceilDivide (amount, divisor) {
  return (amount + divisor - 1n) / divisor
}

function smaller (left, right) {
  return left < right ? left : right
}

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
  const backpack = BigInt(WITHDRAW_BACKPACK_SLOTS)
  const jobs = []
  let pending = []
  let used = 0n
  let workspace = 0n
  const flush = () => {
    if (!pending.length) return
    jobs.push({ items: pending, slots: used + workspace, trips: 1n, copies: 1n })
    pending = []
    used = 0n
    workspace = 0n
  }
  const appendTogether = (items, slots, extra) => {
    if (used + slots + (workspace || extra) > backpack) flush()
    if (slots + extra > backpack) {
      jobs.push({ items, slots: slots + extra, trips: ceilDivide(slots, backpack - extra), copies: 1n })
      return
    }
    pending.push(...items)
    used += slots
    workspace ||= extra
  }
  const appendUnits = (line, amount, unit, slots = 1n, extra = 0n) => {
    if (!amount) return
    if (pending.length) {
      const free = backpack - used - (workspace || extra)
      const fit = free > 0n ? free / slots : 0n
      const take = smaller(amount, fit * unit)
      if (take > 0n) appendTogether([{ ...line, amount: take }], ceilDivide(take, unit) * slots, extra)
      amount -= take
      if (!amount) return
      flush()
    }
    // Large orders can contain billions of trips. Store repeated identical
    // backpacks as one run and distribute it without enumerating the trips.
    const perTrip = (backpack - extra) / slots
    const copies = (ceilDivide(amount, unit) - 1n) / perTrip
    if (copies > 0n) {
      jobs.push({ items: [{ ...line, amount: perTrip * unit }], slots: perTrip * slots + extra, trips: 1n, copies })
      amount -= copies * perTrip * unit
    }
    appendTogether([{ ...line, amount }], ceilDivide(amount, unit) * slots, extra)
  }

  const boxSize = BigInt(fullBoxSize)
  for (const group of linked.values()) {
    const [line] = group
    if (group.length > 1 || line.boxes.some(box => !box.full)) {
      // Keep related physical boxes on one Bot so its planner can reserve the
      // box once and assign the different contents together.
      const slots = group.reduce((total, row) => total + ceilDivide(row.amount, row.stackSize), 0n)
      appendTogether(group, slots, group.some(row => row.boxes.length) ? 1n : 0n)
      continue
    }
    if (!line.boxes.length) {
      appendUnits(line, line.amount, line.stackSize)
      continue
    }

    const demand = line.amount / boxSize
    const supply = line.boxes.every(box => Number.isSafeInteger(box.count))
      ? line.boxes.reduce((sum, box) => sum + BigInt(box.count), 0n)
      : demand + 1n
    const fullBoxes = smaller(demand, supply)
    const unpack = line.request.looseOnly === true
    const slotsPerBox = unpack ? ceilDivide(boxSize, line.stackSize) : 1n
    if (slotsPerBox >= backpack && unpack) {
      appendTogether([line], ceilDivide(line.amount, line.stackSize), 1n)
      continue
    }
    appendUnits(line, fullBoxes * boxSize, boxSize, slotsPerBox, unpack ? 1n : 0n)
    const remaining = line.amount - fullBoxes * boxSize
    if (remaining && remaining < boxSize && supply > fullBoxes) {
      // If the remainder comes from one box, it must stay with one Bot.
      appendTogether([{ ...line, amount: remaining }], ceilDivide(remaining, line.stackSize), 1n)
    } else {
      appendUnits(line, remaining, line.stackSize)
    }
  }
  flush()

  const count = Number(smaller(BigInt(limit), jobs.reduce((sum, job) => sum + job.copies, 0n)))
  const parts = Array.from({ length: count }, () => ({ trips: 0n, items: new Map() }))
  jobs.sort((left, right) => left.slots === right.slots ? 0 : left.slots > right.slots ? -1 : 1)
  for (const job of jobs) {
    let remaining = job.copies
    while (remaining > 0n) {
      const lowest = parts.reduce((min, part) => smaller(min, part.trips), parts[0].trips)
      const free = parts.filter(part => part.trips === lowest)
      const next = parts.reduce((min, part) => part.trips > lowest ? smaller(min, part.trips) : min, lowest + remaining)
      const copies = smaller(remaining, (next - lowest) * BigInt(free.length))
      const count = BigInt(free.length)
      for (const [index, part] of free.entries()) {
        const assigned = copies / count + (BigInt(index) < copies % count ? 1n : 0n)
        if (!assigned) continue
        part.trips += job.trips * assigned
        for (const line of job.items) {
          const amount = (part.items.get(line.index)?.amount || 0) + Number(line.amount * assigned)
          part.items.set(line.index, { ...line.request, amount })
        }
      }
      remaining -= copies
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

module.exports = { WITHDRAW_BACKPACK_SLOTS, splitWithdrawRequests, makeWithdrawBatch, parallelReceipt }
