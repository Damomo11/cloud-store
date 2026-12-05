'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { orderWithdrawCandidates } = require('../src/withdrawRoute')

const origin = { x: 0.5, y: 64, z: 0.5 }
const job = (itemKey, remaining = 1, claimAmount = 0, ownerUuid = 'owner') => ({
  allocation: { itemKey, ownerUuid }, remaining, claimAmount
})
const barrel = (chestId, x, entries, z = 0) => ({ chestId, x, y: 64, z, serves: new Map(entries) })
const own = (source, amount = 1) => [source, { own: amount, claim: 0 }]
const ids = route => route.map(row => row.chestId)

function firstCover (route, jobs) {
  const totals = new Map(jobs.map(source => [source, { own: 0, claim: 0 }]))
  for (let index = 0; index < route.length; index++) {
    for (const [source, serve] of route[index].serves) {
      const total = totals.get(source)
      if (!total) continue
      total.own += serve.own
      total.claim += serve.claim
    }
    if (jobs.every(source => {
      const total = totals.get(source)
      return total.own + Math.min(source.claimAmount, total.claim) >= source.remaining - 1e-10
    })) return index + 1
  }
  return Infinity
}

test('two broad-cover barrels beat three attractive partial barrels', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map(key => job(key))
  const rows = [
    barrel('greedy', 1, [own(jobs[0]), own(jobs[1]), own(jobs[3]), own(jobs[4])]),
    barrel('c-only', 2, [own(jobs[2])]),
    barrel('f-only', 3, [own(jobs[5])]),
    barrel('left', 20, jobs.slice(0, 3).map(source => own(source))),
    barrel('right', 21, jobs.slice(3).map(source => own(source)))
  ]
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(new Set(ids(route.slice(0, 2))), new Set(['left', 'right']))
  assert.equal(firstCover(route, jobs), 2)
  assert.deepEqual(ids(route.slice(2)), ['greedy', 'c-only', 'f-only'])
})

test('minimum barrel count precedes travel, including fractional capacities', () => {
  const source = job('fraction', 1)
  const rows = [barrel('near-half', 1, [own(source, 0.5)]), barrel('near-rest', 2, [own(source, 0.5)]), barrel('far-full', 100, [own(source)])]
  assert.equal(orderWithdrawCandidates(rows, origin)[0].chestId, 'far-full')
})

test('distance breaks minimum-stop ties using the full open route', () => {
  const a = job('a')
  const b = job('b')
  const rows = [barrel('near-a', -1, [own(a)]), barrel('b', 10, [own(b)]), barrel('route-a', 9, [own(a)])]
  assert.deepEqual(ids(orderWithdrawCandidates(rows, origin)), ['route-a', 'b', 'near-a'])
})

test('global claim cap prevents two barrels spending the same unlocated balance', () => {
  const source = job('item', 10, 4)
  const rows = [
    barrel('claim-1', 1, [[source, { own: 0, claim: 4 }]]),
    barrel('claim-2', 2, [[source, { own: 0, claim: 6 }]]),
    barrel('owned', 20, [own(source, 6)])
  ]
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(firstCover(route, [source]), 2)
  assert.equal(route.slice(0, 2).some(row => row.chestId === 'owned'), true)
})

test('fractional partial coverage is accumulated and shortages still select useful stock', () => {
  const a = job('a', 0.75)
  const b = job('b', 10)
  const rows = [barrel('quarter', 1, [own(a, 0.25)]), barrel('half', 2, [own(a, 0.5)]), barrel('shortage', 3, [own(b, 2)])]
  assert.deepEqual(new Set(ids(orderWithdrawCandidates(rows, origin).slice(0, 3))), new Set(ids(rows)))
  const tiny = job('tiny', 1e-18)
  assert.equal(orderWithdrawCandidates([barrel('tiny', 1, [own(tiny, 1e-18)]), barrel('empty', 0, [])], origin)[0].chestId, 'tiny')
})

test('ambiguous duplicate owner/item jobs or shared claim stock retain original ordering', () => {
  for (const [a, b] of [[job('same'), job('same')], [job('same', 1, 1, 'alice'), job('same', 1, 1, 'bob')]]) {
    const rows = [barrel('far', 10, [own(a)]), barrel('near', 1, [[b, { own: b.claimAmount ? 0 : 1, claim: b.claimAmount }]])]
    assert.deepEqual(orderWithdrawCandidates(rows, origin), rows)
  }
})

test('different owners with disjoint owned stock remain independently routable', () => {
  const a = job('same', 1, 0, 'alice')
  const b = job('same', 1, 0, 'bob')
  const rows = [barrel('far', 10, [own(a)]), barrel('near', 1, [own(b)])]
  assert.deepEqual(ids(orderWithdrawCandidates(rows, origin)), ['near', 'far'])
})

test('pure helper preserves candidates, jobs, serves, and fallback order', () => {
  const source = Object.freeze({ ...job('a'), allocation: Object.freeze({ itemKey: 'a', ownerUuid: 'owner' }) })
  const far = Object.freeze(barrel('far', 20, [[source, Object.freeze({ own: 1, claim: 0 })]]))
  const empty = Object.freeze(barrel('empty', 0, []))
  const near = Object.freeze(barrel('near', 1, [[source, Object.freeze({ own: 1, claim: 0 })]]))
  const rows = Object.freeze([far, empty, near])
  const before = [...near.serves.entries()]
  const route = orderWithdrawCandidates(rows, Object.freeze({ ...origin }))
  assert.notEqual(route, rows)
  assert.deepEqual(route, [near, far, empty])
  assert.deepEqual(rows, [far, empty, near])
  assert.deepEqual([...near.serves.entries()], before)
  assert.equal(source.remaining, 1)
})

test('large-pool normalized coverage greedy avoids raw-quantity bias and keeps extras', () => {
  const bulk = job('bulk', 1000)
  const rare = job('rare')
  const rows = [barrel('bulk-only', 1, [own(bulk, 1000)]), barrel('broad', 20, [own(bulk, 1000), own(rare)])]
  for (let index = 0; index < 20; index++) rows.push(barrel(`extra-${index}`, index + 2, [own(bulk, 1)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(route[0].chestId, 'broad')
  assert.deepEqual(route.slice(1), rows.filter(row => row.chestId !== 'broad'))
})

test('large-pool pruning removes a greedy barrel made redundant by later sources', () => {
  const jobs = ['a', 'b', 'c', 'd', 'e', 'f'].map(key => job(key))
  const rows = [
    barrel('greedy', 1, [own(jobs[0]), own(jobs[1]), own(jobs[3]), own(jobs[4])]),
    barrel('left', 10, jobs.slice(0, 3).map(source => own(source))),
    barrel('right', 11, jobs.slice(3).map(source => own(source)))
  ]
  for (let index = 0; index < 12; index++) rows.push(barrel(`extra-${index}`, index + 20, [own(jobs[0], 0.25)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(new Set(ids(route.slice(0, 2))), new Set(['left', 'right']))
  assert.equal(firstCover(route, jobs), 2)
  assert.equal(route[2].chestId, 'greedy')
})

test('twelve-candidate exact search finds the nearer minimum-stop subset', () => {
  const a = job('a', 3)
  const b = job('b', 3)
  const rows = Array.from({ length: 12 }, (_, index) => barrel(`b${index}`, 12 - index,
    [own(index % 2 ? b : a, 1)]))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(firstCover(route, [a, b]), 6)
  assert.deepEqual(new Set(ids(route.slice(0, 6))), new Set(['b6', 'b7', 'b8', 'b9', 'b10', 'b11']))
})

test('bounded large-pool path retains every uniquely necessary source', () => {
  const jobs = Array.from({ length: 350 }, (_, index) => job(`item-${index}`))
  const rows = jobs.map((source, index) => barrel(`barrel-${index}`, index % 20, [own(source)], Math.floor(index / 20)))
  const route = orderWithdrawCandidates(rows, origin)
  assert.equal(route.length, rows.length)
  assert.equal(new Set(route).size, rows.length)
  assert.equal(firstCover(route, jobs), rows.length)
})

test('small exact routes agree with exhaustive minimum-count and distance oracle', () => {
  let seed = 519
  const random = maximum => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % maximum
  }
  for (let iteration = 0; iteration < 16; iteration++) {
    const jobs = [job('a', 3, 1), job('b', 2)]
    const rows = Array.from({ length: 6 }, (_, index) => barrel(`b${index}`, random(15) - 7,
      jobs.map(source => [source, { own: random(3), claim: source.claimAmount ? random(2) : 0 }]), random(15) - 7))
    const targets = jobs.map(source => Math.min(source.remaining,
      rows.reduce((sum, row) => sum + row.serves.get(source).own, 0) + Math.min(source.claimAmount,
        rows.reduce((sum, row) => sum + row.serves.get(source).claim, 0))))
    let bestCount = Infinity
    let bestDistance = Infinity
    const visit = (mask, count, point, travel, owned, claims) => {
      if (jobs.every((source, index) => owned[index] + Math.min(source.claimAmount, claims[index]) >= targets[index])) {
        if (count < bestCount || (count === bestCount && travel < bestDistance)) {
          bestCount = count
          bestDistance = travel
        }
        return
      }
      if (count >= bestCount) return
      for (let index = 0; index < rows.length; index++) {
        if (mask & (1 << index)) continue
        const row = rows[index]
        const next = { x: row.x + 0.5, y: row.y, z: row.z + 0.5 }
        visit(mask | (1 << index), count + 1, next,
          travel + Math.hypot(next.x - point.x, next.y - point.y, next.z - point.z),
          jobs.map((source, jobIndex) => owned[jobIndex] + row.serves.get(source).own),
          jobs.map((source, jobIndex) => claims[jobIndex] + row.serves.get(source).claim))
      }
    }
    visit(0, 0, origin, 0, [0, 0], [0, 0])
    const route = orderWithdrawCandidates(rows, origin)
    let point = origin
    let travel = 0
    const owned = [0, 0]
    const claims = [0, 0]
    let count = 0
    for (const row of route) {
      if (jobs.every((source, index) => owned[index] + Math.min(source.claimAmount, claims[index]) >= targets[index])) break
      count++
      const next = { x: row.x + 0.5, y: row.y, z: row.z + 0.5 }
      travel += Math.hypot(next.x - point.x, next.y - point.y, next.z - point.z)
      point = next
      jobs.forEach((source, index) => {
        owned[index] += row.serves.get(source).own
        claims[index] += row.serves.get(source).claim
      })
    }
    assert.equal(count, bestCount)
    assert.ok(Math.abs(travel - bestDistance) < 1e-8, `${travel} != ${bestDistance}`)
  }
})

test('empty candidates, missing position, zero demand, and invalid amounts stay safe', () => {
  assert.deepEqual(orderWithdrawCandidates([]), [])
  const source = job('a', 0)
  const rows = [barrel('empty', 0, [own(source, Infinity)]), barrel('invalid', NaN, [own(source, -1)])]
  assert.deepEqual(orderWithdrawCandidates(rows), rows)
})

const ready = (position, from, details = {}) => ({
  ...details,
  status: 'ready',
  position,
  distance: Math.hypot(position.x - from.x, position.y - from.y, position.z - from.z)
})
const feet = x => ({ ...origin, x })

test('supplied feet approaches beat barrel centers without applying another half-block offset', () => {
  const source = job('a')
  const centerNear = barrel('center-near', 0, [own(source)])
  const standNear = barrel('stand-near', 100, [own(source)])
  centerNear.approach = ready(feet(20.5), origin)
  standNear.approach = ready(feet(0.5), origin, { direction: 'north', opening: { x: 100, y: 64, z: 0 } })
  const rows = [centerNear, standNear]
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(ids(route), ['stand-near', 'center-near'])
  assert.deepEqual(route[0].approach, standNear.approach)
  assert.equal(route[0].approach.distance, 0)
  assert.deepEqual(route[0].approach.position, origin)
  assert.equal(route[1], centerNear)
  assert.equal(route.optimizedCount, 1)
  assert.equal(route.exact, true)
  assert.equal(Object.keys(route).includes('exact'), false)
  assert.equal(Object.keys(route).includes('optimizedCount'), false)
})

test('callback receives projected feet positions and chosen full descriptors match one-stop targets', () => {
  const a = job('a')
  const b = job('b')
  const rows = [barrel('a', 100, [own(a)]), barrel('b', 0, [own(b)])]
  const calls = []
  const resolveApproach = (row, { fromPosition }) => {
    calls.push({ chestId: row.chestId, from: { ...fromPosition } })
    const position = row.chestId === 'a' ? feet(2.5) : fromPosition.x === 2.5 ? feet(3.5) : feet(20.5)
    return ready(position, fromPosition, { chestId: row.chestId, sourcePosition: { ...fromPosition } })
  }
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.deepEqual(ids(route), ['a', 'b'])
  assert.equal(route.optimizedCount, 2)
  assert.equal(route.exact, true)
  assert.ok(calls.some(call => call.chestId === 'b' && call.from.x === 2.5))
  let current = origin
  for (const row of route) {
    const direct = resolveApproach(row, { fromPosition: current })
    const single = orderWithdrawCandidates([rows.find(candidate => candidate.chestId === row.chestId)], current, { resolveApproach })
    assert.deepEqual(row.approach, direct)
    assert.deepEqual(single[0].approach, direct)
    current = row.approach.position
  }
})

test('directed search retains different endpoint states for the same visited subset and last stop', () => {
  const jobs = ['a', 'b', 'c', 'd'].map(key => job(key))
  const rows = jobs.map((source, index) => barrel(source.allocation.itemKey, index, [own(source)]))
  const resolveApproach = (row, { fromPosition }) => {
    const from = fromPosition.x
    const transitions = {
      '0.5:a': [1, 1], '1:b': [3, 1], '3:c': [4, 1], '4:d': [5, 100],
      '0.5:b': [2, 2], '2:a': [6, 2], '6:c': [7, 2], '7:d': [8, 1]
    }
    const transition = transitions[`${from}:${row.chestId}`]
    return transition ? { status: 'ready', position: feet(transition[0]), distance: transition[1] } : { status: 'unreachable' }
  }
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  // A->B->C is cheaper than B->A->C, but its endpoint makes D much dearer.
  assert.deepEqual(ids(route), ['b', 'a', 'c', 'd'])
  assert.deepEqual(route.map(row => row.approach.position.x), [2, 6, 7, 8])
  assert.equal(route.reduce((sum, row) => sum + row.approach.distance, 0), 7)
  assert.equal(route.exact, true)
})

test('callback distances are directed authoritative costs and zero-cost reach stays valid', () => {
  const source = job('a')
  const rows = [barrel('center-near', 0, [own(source)]), barrel('zero-move', 200, [own(source)])]
  const resolveApproach = (row, { fromPosition }) => ({
    status: 'ready', position: { ...fromPosition }, distance: row.chestId === 'zero-move' ? 0 : 30,
    targetBlock: { x: row.x, y: row.y, z: row.z }
  })
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.equal(route[0].chestId, 'zero-move')
  assert.equal(route[0].approach.distance, 0)
  assert.deepEqual(route[0].approach.position, origin)
  assert.deepEqual(route[0].approach.targetBlock, { x: 200, y: 64, z: 0 })
  assert.equal(route.exact, true)
})

test('unknown, unreachable, absent and invalid approaches remain ordered fallbacks, not free centers', () => {
  const source = job('a')
  const rows = ['unloaded', 'unreachable', 'missing', 'invalid', 'negative', 'known', 'unused'].map((id, index) =>
    barrel(id, index === 5 ? 100 : 0, [own(source)]))
  const resolveApproach = row => ({
    unloaded: { status: 'unknown', position: origin, distance: 0 },
    unreachable: { status: 'unreachable', position: origin, distance: 0 },
    invalid: { status: 'ready', position: { ...origin, x: NaN }, distance: 0 },
    negative: { status: 'ready', position: origin, distance: -1 },
    known: { status: 'ready', position: feet(30.5), distance: 30 },
    unused: { status: 'ready', position: feet(40.5), distance: 40 }
  })[row.chestId]
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.deepEqual(ids(route), ['known', 'unloaded', 'unreachable', 'missing', 'invalid', 'negative', 'unused'])
  assert.equal(route.optimizedCount, 1)
  assert.equal(route.exact, true)
  assert.deepEqual(route.slice(1), rows.filter(row => row.chestId !== 'known'))
  assert.ok(route.slice(1).every(row => rows.includes(row)))
})

test('approach mode without loaded targets or a valid origin fails closed', () => {
  const source = job('a')
  const rows = [barrel('near', 0, [own(source)]), barrel('far', 20, [own(source)])]
  let calls = 0
  const resolveApproach = () => { calls++; return { status: 'unknown' } }
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.deepEqual(route, rows)
  assert.equal(route.optimizedCount, 0)
  assert.equal(route.exact, false)
  const before = calls
  const unlocated = orderWithdrawCandidates(rows, null, { resolveApproach })
  assert.deepEqual(unlocated, rows)
  assert.equal(unlocated.optimizedCount, 0)
  assert.equal(calls, before)
  const supplied = rows.map(row => ({ ...row, approach: { status: 'unknown' } }))
  const unknown = orderWithdrawCandidates(supplied, origin)
  assert.deepEqual(unknown, supplied)
  assert.equal(unknown.optimizedCount, 0)
})

test('a route can reach a target that is unknown from the initial position', () => {
  const a = job('a')
  const b = job('b')
  const rows = [barrel('a', 10, [own(a)]), barrel('b', 0, [own(b)])]
  const resolveApproach = (row, { fromPosition }) => row.chestId === 'b' && fromPosition.x === origin.x
    ? { status: 'unknown' }
    : ready(feet(row.chestId === 'a' ? 2.5 : 3.5), fromPosition)
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.deepEqual(ids(route), ['a', 'b'])
  assert.equal(route.optimizedCount, 2)
  assert.equal(route.exact, true)
})

test('supplied fixed approach distances are recomputed after each projected stop', () => {
  const a = job('a')
  const b = job('b')
  const rows = [barrel('far', 0, [own(a)]), barrel('near', 100, [own(b)])]
  rows[0].approach = ready(feet(10.5), origin)
  rows[1].approach = ready(feet(4.5), origin)
  const route = orderWithdrawCandidates(rows, origin)
  assert.deepEqual(ids(route), ['near', 'far'])
  assert.deepEqual(route.map(row => row.approach.distance), [4, 6])
  assert.equal(route.exact, true)
})

test('approach selection never mutates frozen candidates, positions, or resolver descriptors', () => {
  const source = job('a')
  const initial = Object.freeze({ ...origin })
  const position = Object.freeze(feet(1.5))
  const approach = Object.freeze({ status: 'ready', position, distance: 1, marker: 'preserved' })
  const row = Object.freeze(barrel('a', 100, [own(source)]))
  const rows = Object.freeze([row])
  const route = orderWithdrawCandidates(rows, initial, { resolveApproach: () => approach })
  assert.notEqual(route[0], row)
  assert.notEqual(route[0].approach, approach)
  assert.notEqual(route[0].approach.position, position)
  assert.deepEqual(route[0].approach, approach)
  assert.equal(route[0].serves, row.serves)
  assert.equal(Object.hasOwn(row, 'approach'), false)
  const legacy = orderWithdrawCandidates(rows, initial)
  assert.equal(legacy[0], row)
  assert.equal(Object.hasOwn(legacy, 'exact'), false)
})

test('small approach routes agree with a directed permutation oracle', () => {
  const rows = ['a', 'b', 'c', 'd', 'e'].map((key, index) => barrel(key, index, [own(job(key))]))
  const resolveApproach = (row, { fromPosition }) => {
    const index = rows.findIndex(candidate => candidate.chestId === row.chestId)
    const from = fromPosition.x
    const position = feet(1 + index * 3 + (Math.floor(from * 2) % 3))
    return { status: 'ready', position, distance: 1 + ((index * 7 + Math.floor(from * 3)) % 11) }
  }
  let bestCost = Infinity
  const visit = (remaining, point, cost) => {
    if (!remaining.length) { bestCost = Math.min(bestCost, cost); return }
    for (const row of remaining) {
      const approach = resolveApproach(row, { fromPosition: point })
      visit(remaining.filter(candidate => candidate !== row), approach.position, cost + approach.distance)
    }
  }
  visit(rows, origin, 0)
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.equal(route.exact, true)
  assert.equal(route.optimizedCount, 5)
  assert.equal(route.reduce((sum, row) => sum + row.approach.distance, 0), bestCost)
})

test('approach routing still minimizes stops before travel and respects shared claim caps', () => {
  const source = job('a', 10, 4)
  const rows = [
    barrel('claim-near', 0, [[source, { own: 0, claim: 4 }]]),
    barrel('claim-extra', 1, [[source, { own: 0, claim: 4 }]]),
    barrel('owned', 2, [own(source, 6)]),
    barrel('full', 100, [own(source, 10)])
  ]
  const resolveApproach = (row, { fromPosition }) => ready(feet(row.x + 0.5), fromPosition)
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.equal(route[0].chestId, 'full')
  assert.equal(route.optimizedCount, 1)
  assert.equal(route.exact, true)
  const partial = orderWithdrawCandidates(rows.slice(0, 3), origin, { resolveApproach })
  assert.equal(partial.optimizedCount, 2)
  assert.ok(partial.slice(0, 2).some(row => row.chestId === 'owned'))
  assert.equal(partial.exact, true)
})

test('callback mode explicitly overrides supplied stale or unknown approaches', () => {
  const source = job('a')
  const rows = [barrel('stale', 0, [own(source)]), barrel('now-ready', 100, [own(source)])]
  rows[0].approach = ready(origin, origin)
  rows[1].approach = { status: 'unknown' }
  const resolveApproach = row => row.chestId === 'stale'
    ? { status: 'unreachable' }
    : { status: 'ready', position: feet(10.5), distance: 10, marker: 'fresh' }
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.equal(route[0].chestId, 'now-ready')
  assert.equal(route[0].approach.marker, 'fresh')
  assert.equal(route[1], rows[0])
  assert.equal(rows[1].approach.status, 'unknown')
})

test('resolver failures and nonfinite distances cannot create cheap approach legs', () => {
  const source = job('a')
  const rows = ['throws', 'infinite', 'missing-distance', 'ready'].map((id, index) => barrel(id, index, [own(source)]))
  const resolveApproach = row => {
    if (row.chestId === 'throws') throw new Error('unloaded chunk')
    return {
      status: 'ready', position: feet(row.x + 0.5),
      distance: { infinite: Infinity, ready: 3 }[row.chestId]
    }
  }
  const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
  assert.deepEqual(ids(route), ['ready', 'throws', 'infinite', 'missing-distance'])
  assert.equal(route.optimizedCount, 1)
})

test('directed route work is bounded across all permutations and large candidate pools', () => {
  for (const count of [12, 10000]) {
    const rows = Array.from({ length: count }, (_, index) => barrel(`b${index}`, index, [own(job(`j${index}`))]))
    let calls = 0
    const resolveApproach = (row, { fromPosition }) => {
      calls++
      return ready(feet(row.x + 0.5), fromPosition)
    }
    const route = orderWithdrawCandidates(rows, origin, { resolveApproach })
    assert.ok(calls <= 20000, `${count} candidates used ${calls} callbacks`)
    assert.equal(route.exact, false)
    assert.equal(route.length, rows.length)
    assert.equal(new Set(ids(route)).size, rows.length)
    assert.ok(route.slice(0, route.optimizedCount).every(row => row.approach.status === 'ready'))
    assert.deepEqual(route.slice(route.optimizedCount), rows.filter(row => !route.slice(0, route.optimizedCount).some(selected => selected.chestId === row.chestId)))
  }
})
