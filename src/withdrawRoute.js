'use strict'

const EXACT_CANDIDATES = 12
const EXACT_COVER_WORK = 1000000
const EXACT_ROUTE_STOPS = 10
const GREEDY_WORK = 1000000
const NEAREST_WORK = 100000
const TWO_OPT_WORK = 20000
const APPROACH_WORK = 20000

function positive (value) {
  const amount = Number(value)
  return Number.isFinite(amount) && amount > 0 ? amount : 0
}

function positionOf (point, center = false) {
  if (![point?.x, point?.y, point?.z].every(Number.isFinite)) return null
  return { x: point.x + (center ? 0.5 : 0), y: point.y, z: point.z + (center ? 0.5 : 0) }
}

function distance (from, to) {
  return from && to ? Math.hypot(from.x - to.x, from.y - to.y, from.z - to.z) : 0
}

function enough (available, target) {
  return available >= target || target - available <= Number.EPSILON * 32 * target
}

function coverage (job, own, claim) {
  return Math.min(job.target, own + Math.min(job.claimAmount, claim))
}

function prepare (candidates) {
  const jobs = []
  const byJob = new Map()
  const rows = []
  for (let index = 0; index < candidates.length; index++) {
    const candidate = candidates[index]
    const capacities = []
    for (const [source, serve] of candidate?.serves || []) {
      const remaining = positive(source?.remaining)
      const claimAmount = Math.min(remaining, positive(source?.claimAmount))
      const own = Math.min(remaining, positive(serve?.own))
      const claim = Math.min(claimAmount, positive(serve?.claim))
      if (!(own > 0 || claim > 0)) continue
      let job = byJob.get(source)
      if (!job) {
        job = { index: jobs.length, source, remaining, claimAmount, own: 0, claim: 0, target: 0 }
        jobs.push(job)
        byJob.set(source, job)
      }
      capacities.push({ job: job.index, own, claim })
      job.own += own
      job.claim += claim
    }
    if (capacities.length) rows.push({ index, candidate, position: positionOf(candidate, true), capacities })
  }

  const byKey = new Map()
  for (const job of jobs) {
    const key = job.source.allocation?.itemKey
    if (key != null) {
      const owner = String(job.source.allocation.ownerUuid || '')
      const previous = byKey.get(key)
      // Independent sums cannot model duplicate owner stock or shared claim stock.
      if (previous && (previous.owners.has(owner) || previous.claim || job.claim > 0)) return null
      if (previous) previous.owners.add(owner)
      else byKey.set(key, { owners: new Set([owner]), claim: job.claim > 0 })
    }
    // Missing stock is still worth collecting; optimize all attainable coverage.
    job.target = Math.min(job.remaining, job.own + Math.min(job.claimAmount, job.claim))
  }
  return { jobs, rows }
}

function maskSizes (length) {
  const sizes = new Uint8Array(1 << length)
  for (let mask = 1; mask < sizes.length; mask++) sizes[mask] = sizes[mask & (mask - 1)] + 1
  return sizes
}

function minimumCoverMasks (rows, jobs) {
  const n = rows.length
  const size = 1 << n
  const own = new Float64Array(jobs.length * n)
  const claim = new Float64Array(jobs.length * n)
  for (let index = 0; index < n; index++) {
    for (const entry of rows[index].capacities) {
      own[entry.job * n + index] = entry.own
      claim[entry.job * n + index] = entry.claim
    }
  }
  const ownSums = new Float64Array(size)
  const claimSums = new Float64Array(size)
  const satisfied = new Uint32Array(size)
  for (const job of jobs) {
    const offset = job.index * n
    for (let mask = 1; mask < size; mask++) {
      const bit = mask & -mask
      const index = 31 - Math.clz32(bit)
      const previous = mask ^ bit
      ownSums[mask] = ownSums[previous] + own[offset + index]
      claimSums[mask] = claimSums[previous] + claim[offset + index]
      if (enough(coverage(job, ownSums[mask], claimSums[mask]), job.target)) satisfied[mask]++
    }
  }
  const sizes = maskSizes(n)
  let stops = n + 1
  const masks = []
  for (let mask = 1; mask < size; mask++) {
    if (satisfied[mask] !== jobs.length || sizes[mask] > stops) continue
    if (sizes[mask] < stops) {
      stops = sizes[mask]
      masks.length = 0
    }
    masks.push(mask)
  }
  return masks
}

// Held-Karp for an open path: start at the bot, without a return-to-origin leg.
function exactRoute (rows, origin, masks = [(1 << rows.length) - 1]) {
  const n = rows.length
  const size = 1 << n
  const sizes = maskSizes(n)
  const maxStops = sizes[masks[0]]
  const costs = new Float64Array(size * n).fill(Infinity)
  const parents = new Int8Array(size * n).fill(-1)
  const edges = new Float64Array(n * n)
  for (let i = 0; i < n; i++) {
    costs[(1 << i) * n + i] = distance(origin, rows[i].position)
    for (let j = 0; j < n; j++) edges[i * n + j] = distance(rows[i].position, rows[j].position)
  }
  for (let mask = 1; mask < size; mask++) {
    if (sizes[mask] >= maxStops) continue
    for (let last = 0; last < n; last++) {
      if (!(mask & (1 << last))) continue
      const cost = costs[mask * n + last]
      for (let next = 0; next < n; next++) {
        if (mask & (1 << next)) continue
        const offset = (mask | (1 << next)) * n + next
        const nextCost = cost + edges[last * n + next]
        if (nextCost < costs[offset]) {
          costs[offset] = nextCost
          parents[offset] = last
        }
      }
    }
  }
  let bestCost = Infinity
  let bestMask = 0
  let last = -1
  for (const mask of masks) {
    for (let end = 0; end < n; end++) {
      if ((mask & (1 << end)) && costs[mask * n + end] < bestCost) {
        bestCost = costs[mask * n + end]
        bestMask = mask
        last = end
      }
    }
  }
  const route = []
  while (last >= 0) {
    route.push(rows[last])
    const previous = parents[bestMask * n + last]
    bestMask ^= 1 << last
    last = previous
  }
  return route.reverse()
}

function greedyCover (rows, jobs, origin) {
  const own = new Float64Array(jobs.length)
  const claim = new Float64Array(jobs.length)
  const pending = new Set(rows)
  const selected = []
  let missing = jobs.length
  let current = origin
  const entries = rows.reduce((sum, row) => sum + row.capacities.length, 0)
  const rounds = Math.max(1, Math.min(64, Math.floor(GREEDY_WORK / Math.max(1, entries))))
  const add = row => {
    selected.push(row)
    pending.delete(row)
    current = row.position || current
    for (const entry of row.capacities) {
      const job = jobs[entry.job]
      const before = coverage(job, own[entry.job], claim[entry.job])
      own[entry.job] += entry.own
      claim[entry.job] += entry.claim
      if (!enough(before, job.target) && enough(coverage(job, own[entry.job], claim[entry.job]), job.target)) missing--
    }
  }
  for (let round = 0; round < rounds && missing > 0; round++) {
    let best = null
    let bestGain = 0
    let bestDistance = Infinity
    for (const row of pending) {
      let gain = 0
      for (const entry of row.capacities) {
        const job = jobs[entry.job]
        gain += (coverage(job, own[entry.job] + entry.own, claim[entry.job] + entry.claim) -
          coverage(job, own[entry.job], claim[entry.job])) / job.target
      }
      const travel = distance(current, row.position)
      if (gain > bestGain || (gain === bestGain && gain > 0 && travel < bestDistance)) {
        best = row
        bestGain = gain
        bestDistance = travel
      }
    }
    if (!best) break
    add(best)
  }
  // A bounded greedy scan must not discard rare sources in a large warehouse.
  for (const row of pending) {
    if (missing === 0) break
    add(row)
  }
  const kept = []
  for (let index = selected.length - 1; index >= 0; index--) {
    const row = selected[index]
    const redundant = row.capacities.every(entry => enough(coverage(jobs[entry.job],
      own[entry.job] - entry.own, claim[entry.job] - entry.claim), jobs[entry.job].target))
    if (redundant) {
      for (const entry of row.capacities) {
        own[entry.job] -= entry.own
        claim[entry.job] -= entry.claim
      }
    } else kept.push(row)
  }
  return kept.reverse()
}

function approximateRoute (rows, origin) {
  const pending = new Set(rows)
  const route = []
  let current = origin
  let work = 0
  while (pending.size && work < NEAREST_WORK) {
    let best = null
    let bestDistance = Infinity
    for (const row of pending) {
      if (work++ >= NEAREST_WORK) break
      const travel = distance(current, row.position)
      if (travel < bestDistance) {
        best = row
        bestDistance = travel
      }
    }
    if (!best) break
    route.push(best)
    pending.delete(best)
    current = best.position || current
  }
  for (const row of pending) route.push(row)

  let comparisons = 0
  let reversals = 0
  for (let pass = 0; pass < 4; pass++) {
    let improved = false
    for (let first = 0; first < route.length - 1; first++) {
      for (let last = first + 1; last < route.length; last++) {
        if (comparisons++ >= TWO_OPT_WORK) return route
        const before = first ? route[first - 1].position : origin
        const after = last + 1 < route.length ? route[last + 1].position : null
        const oldCost = distance(before, route[first].position) + distance(route[last].position, after)
        const newCost = distance(before, route[last].position) + distance(route[first].position, after)
        if (newCost >= oldCost - 1e-9) continue
        if (reversals + last - first + 1 > NEAREST_WORK) return route
        reversals += last - first + 1
        for (let left = first, right = last; left < right; left++, right--) {
          const temporary = route[left]
          route[left] = route[right]
          route[right] = temporary
        }
        improved = true
      }
    }
    if (!improved) break
  }
  return route
}

function routeLength (route, origin) {
  let length = 0
  let current = origin
  for (const row of route) {
    length += distance(current, row.position)
    current = row.position
  }
  return length
}

// Approach legs are directed: even the next feet position may depend on the
// previous position. Enumerate bounded prefixes, never merge by subset/last alone.
function orderByApproach (original, origin, resolveApproach) {
  const prepared = prepare(original)
  let best = { route: [], cost: 0, gain: 0, complete: false }
  let exact = false
  if (origin && prepared?.rows.length) {
    const { rows, jobs } = prepared
    const own = new Float64Array(jobs.length)
    const claim = new Float64Array(jobs.length)
    let work = APPROACH_WORK
    const spend = row => {
      // Charge scans and coverage updates as well as resolver calls. Preparation
      // stays linear in the input; all subsequent work shares this one budget.
      const cost = 1 + 3 * row.capacities.length
      if (cost > work) {
        work = 0
        return false
      }
      work -= cost
      return true
    }
    const resolve = (row, from) => {
      let approach
      try {
        approach = resolveApproach
          ? resolveApproach(row.candidate, { fromPosition: { ...from } })
          : row.candidate.approach
      } catch {
        return null
      }
      if (approach?.status !== 'ready') return null
      const position = positionOf(approach.position)
      if (!position) return null
      // Callback distances are authoritative. A supplied fixed feet target has
      // to be measured again from each projected origin, not its initial origin.
      const travel = resolveApproach ? approach.distance : distance(from, position)
      if (!Number.isFinite(travel) || travel < 0) return null
      return { ...approach, position, distance: travel }
    }
    const contribution = row => {
      let gain = 0
      let satisfied = 0
      for (const entry of row.capacities) {
        const job = jobs[entry.job]
        const before = coverage(job, own[entry.job], claim[entry.job])
        const after = coverage(job, own[entry.job] + entry.own, claim[entry.job] + entry.claim)
        gain += (after - before) / job.target
        if (!enough(before, job.target) && enough(after, job.target)) satisfied++
      }
      return { gain, satisfied }
    }
    const add = row => row.capacities.map(entry => {
      const previous = [entry.job, own[entry.job], claim[entry.job]]
      own[entry.job] += entry.own
      claim[entry.job] += entry.claim
      return previous
    })
    const consider = (route, cost, gain, missing) => {
      const complete = missing === 0
      const betterCoverage = (complete && !best.complete) || (!complete && !best.complete && gain > best.gain)
      const sameCoverage = complete === best.complete && (complete || gain === best.gain)
      const betterRoute = route.length < best.route.length || (route.length === best.route.length && cost < best.cost)
      if (betterCoverage || (sameCoverage && betterRoute)) best = { route: route.slice(), cost, gain, complete }
    }

    // Seed a useful prefix even when enumeration is too large or runs out of
    // budget. Unknown/unreachable legs are never assigned a zero/center cost.
    const pending = new Set(rows)
    const greedy = []
    let current = origin
    let cost = 0
    let gain = 0
    let missing = jobs.length
    while (pending.size && missing && work > 0) {
      let next = null
      for (const row of pending) {
        if (!spend(row)) break
        const change = contribution(row)
        if (!(change.gain > 0)) continue
        const approach = resolve(row, current)
        if (!approach || !Number.isFinite(cost + approach.distance)) continue
        if (!next || change.gain > next.gain ||
          (change.gain === next.gain && approach.distance < next.approach.distance)) {
          next = { row, approach, ...change }
        }
      }
      if (!next) break
      add(next.row)
      pending.delete(next.row)
      greedy.push(next)
      current = next.approach.position
      cost += next.approach.distance
      gain += next.gain
      missing -= next.satisfied
      consider(greedy, cost, gain, missing)
    }

    if (rows.length <= EXACT_CANDIDATES && (1 << rows.length) * jobs.length <= EXACT_COVER_WORK) {
      own.fill(0)
      claim.fill(0)
      const visited = new Set()
      const route = []
      const visit = (from, cost, gain, missing) => {
        consider(route, cost, gain, missing)
        if (!missing || (best.complete && route.length >= best.route.length)) return true
        for (const row of rows) {
          if (visited.has(row)) continue
          if (!spend(row)) return false
          const approach = resolve(row, from)
          if (!approach || !Number.isFinite(cost + approach.distance)) continue
          const change = contribution(row)
          // A currently redundant stop can still enable a later directed leg.
          const previous = add(row)
          visited.add(row)
          route.push({ row, approach })
          const finished = visit(approach.position, cost + approach.distance,
            gain + change.gain, missing - change.satisfied)
          route.pop()
          visited.delete(row)
          for (const [job, oldOwn, oldClaim] of previous) {
            own[job] = oldOwn
            claim[job] = oldClaim
          }
          if (!finished) return false
        }
        return true
      }
      exact = visit(origin, 0, 0, jobs.length) && best.complete
    }
  }
  const selected = new Set(best.route.map(entry => entry.row.index))
  const result = best.route.map(({ row, approach }) => ({ ...row.candidate, approach }))
  for (let index = 0; index < original.length; index++) {
    if (!selected.has(index)) result.push(original[index])
  }
  Object.defineProperties(result, {
    exact: { value: exact },
    optimizedCount: { value: best.route.length }
  })
  return result
}

// Without approach data, retain the legacy fixed-center optimizer and identities.
// With a synchronous deterministic resolveApproach(candidate, { fromPosition }),
// or supplied candidate.approach descriptors, only ready legs enter the optimized
// prefix. Selected clones carry their full chosen approach (feet already centered).
// Nonenumerable exact/optimizedCount describe this prefix; all other entries stay
// in original order as unverified fallbacks and must be resolved before execution.
function orderWithdrawCandidates (candidates, position = null, options = {}) {
  const original = Array.from(candidates || [])
  const resolveApproach = typeof options?.resolveApproach === 'function' ? options.resolveApproach : null
  if (resolveApproach || original.some(candidate => candidate?.approach != null)) {
    return orderByApproach(original, positionOf(position), resolveApproach)
  }
  const prepared = prepare(original)
  if (!prepared || !prepared.rows.length) return original
  const { jobs, rows } = prepared
  const origin = positionOf(position)
  let route
  if (rows.length <= EXACT_CANDIDATES && (1 << rows.length) * jobs.length <= EXACT_COVER_WORK) {
    const masks = minimumCoverMasks(rows, jobs)
    if (rows.length <= EXACT_ROUTE_STOPS) route = exactRoute(rows, origin, masks)
    else {
      let bestLength = Infinity
      for (const mask of masks) {
        const selected = rows.filter((row, index) => mask & (1 << index))
        const ordered = selected.length <= EXACT_ROUTE_STOPS
          ? exactRoute(selected, origin)
          : approximateRoute(selected, origin)
        const length = routeLength(ordered, origin)
        if (!route || length < bestLength) {
          route = ordered
          bestLength = length
        }
      }
    }
  } else {
    const selected = greedyCover(rows, jobs, origin)
    route = selected.length <= EXACT_ROUTE_STOPS
      ? exactRoute(selected, origin)
      : approximateRoute(selected, origin)
  }
  const selected = new Set(route.map(row => row.index))
  const result = route.map(row => row.candidate)
  for (let index = 0; index < original.length; index++) {
    if (!selected.has(index)) result.push(original[index])
  }
  return result
}

module.exports = { orderWithdrawCandidates }
