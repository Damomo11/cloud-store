const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')
const { planWithdrawSources } = require('../src/withdrawSourcePlan')

function fixture ({ loose = [], boxes = [], slots = [], owners = ['owner'], quick = true, resolve } = {}) {
  const item = { itemKey: 'stone', itemId: 'minecraft:stone', displayName: '石头', nbtJson: '', metaJson: '' }
  const calls = { slots: new Map(), reserved: [], events: [] }
  const owned = (row, owner) => (row.ownerUuid || 'owner') === owner
  const db = {
    getOwnerItemsByItemKey: (owner, key) => loose.filter(row => owned(row, owner) && row.itemKey === key),
    getOwnerItemsByItemId: (owner, id) => loose.filter(row => owned(row, owner) && row.itemId === id),
    getOwnerShulkersContainingItemKey: (owner, key) => boxes.filter(row => owned(row, owner) && row.containedItemKey === key),
    getOwnerShulkersContainingItemId: (owner, id) => boxes.filter(row => owned(row, owner) && row.containedItemId === id),
    listSlotsForItemKey: (key, owner) => {
      const id = `${owner}|${key}`
      calls.slots.set(id, (calls.slots.get(id) || 0) + 1)
      return slots.filter(row => owned(row, owner) && row.itemKey === key).map(row => ({ ...row }))
    },
    isQuickShulkerExtractionEnabled: () => quick,
    reserveInventory: (id, rows) => { calls.events.push('reserve'); calls.reserved.push(...rows) },
    listCustomWarehousesForPlayer: () => []
  }
  const warehouse = {
    homePosition: { x: 0, y: 0, z: 0 },
    resolveContainerApproach: resolve || ((chest, { fromPosition }) => {
      const position = { x: chest.feet ?? chest.x, y: chest.y, z: chest.z }
      return { status: 'ready', position, distance: Math.hypot(position.x - (fromPosition?.x || 0), position.y, position.z) }
    }),
    goHomeIfAway: async () => { calls.events.push('home') }
  }
  const catalog = { getDisplayName: id => id, getStackSize: id => id.endsWith('shulker_box') ? 1 : 64 }
  const service = new CloudStoreService({ username: 'bot', entity: { position: { x: 0, y: 0, z: 0 } } }, db, catalog, warehouse, structuredClone(DEFAULT_CONFIG))
  service.withdrawSourceOwners = () => owners.map((uuid, index) => ({ uuid, scope: index ? 'custom' : 'personal', vaultName: index ? uuid : '', username: uuid }))
  const player = { uuid: 'owner', username: 'Owner' }
  const owner = { uuid: 'owner', scope: 'personal', strictPersonal: true }
  return { service, item, calls, slots, boxes, loose, player, owner }
}

function box (key, amount = 64, count = 1, extra = {}) {
  return { shulkerItemKey: key, shulkerItemId: 'minecraft:shulker_box', shulkerDisplayName: key,
    shulkerAmount: count, containedItemKey: 'stone', containedItemId: 'minecraft:stone',
    containedDisplayName: '石头', containedAmount: amount, slotCount: amount === 1728 ? 27 : 1,
    totalSlotCount: amount === 1728 ? 27 : 1, boxContainedAmount: amount, ...extra }
}

function slot (key, chestId, x, amount = 1, slotIndex = 0, extra = {}) {
  return { itemKey: key, chestId, x, y: 0, z: 0, amount, slot: slotIndex, blockName: 'minecraft:barrel', ...extra }
}

async function runtime (data, requests) {
  return data.service.refineWithdrawPlanForRequest(data.player, data.owner, requests || [{ ...data.item, amount: 64 }])
}

test('runtime jointly rejects loose6 plus largest far fingerprint58 for one nearby different box64', async () => {
  const data = fixture({
    loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 6 }],
    boxes: [box('largest-far', 64, 40), box('near', 64)],
    slots: [slot('stone', 'loose', 1, 6), slot('largest-far', 'far', 100, 40), slot('near', 'near', 3)]
  })
  const plan = await runtime(data)
  assert.equal(plan.allocations.length, 1)
  assert.equal(plan.allocations[0].amount, 64)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'near')
  assert.equal(plan.allocations[0].sourcePlan.sources[0].chestId, 'near')
  assert.equal(plan.allocations[0].sourcePlan.sources[0].routeIndex, 0)
  assert.equal(plan.sourceSelection.opens, 2)
  assert.ok(data.calls.slots.has('owner|largest-far'))
  assert.ok(data.calls.slots.has('owner|near'))
})

test('runtime considers every chest for the same fingerprint instead of SQL first row', async () => {
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'first-far', 90), slot('box', 'second-near', 2)] })
  const plan = await runtime(data)
  assert.equal(plan.allocations[0].sourcePlan.sources[0].chestId, 'second-near')
})

test('source selection compares actual opening feet, not barrel center', async () => {
  const data = fixture({ boxes: [box('center-close'), box('feet-close')],
    slots: [slot('center-close', 'center-close', 1), slot('feet-close', 'feet-close', 20)],
    resolve: (chest, { fromPosition }) => {
      const position = { x: chest.chestId === 'center-close' ? 70 : 2, y: 0, z: 0 }
      return { status: 'ready', position, distance: Math.abs(position.x - (fromPosition?.x || 0)), face: 'north' }
    } })
  const plan = await runtime(data)
  const source = plan.allocations[0].sourcePlan.sources[0]
  assert.equal(source.chestId, 'feet-close')
  assert.equal(source.approach.face, 'north')
  assert.equal(plan.sourceSelection.distance, 2)
})

test('directed route re-resolves approach from projected previous feet and pins route order', async () => {
  const seen = []
  const data = fixture({ loose: [
    { itemKey: 'stone', itemId: 'minecraft:stone', amount: 64 },
    { itemKey: 'dirt', itemId: 'minecraft:dirt', amount: 64 }
  ], slots: [slot('stone', 'a', 1, 64), slot('dirt', 'b', 3, 64)],
  resolve: (chest, { fromPosition }) => {
    seen.push([chest.chestId, fromPosition?.x])
    const x = chest.chestId === 'a' ? 1 : fromPosition?.x === 1 ? 2 : 100
    return { status: 'ready', position: { x, y: 0, z: 0 }, distance: Math.abs(x - (fromPosition?.x || 0)) }
  } })
  const plan = await runtime(data, [{ ...data.item, amount: 64 }, { itemKey: 'dirt', itemId: 'minecraft:dirt', amount: 64 }])
  assert.equal(plan.sourceSelection.distance, 2)
  const sources = plan.allocations.flatMap(item => item.sourcePlan.sources).sort((a, b) => a.routeIndex - b.routeIndex)
  assert.deepEqual(sources.map(source => source.chestId), ['a', 'b'])
  assert.equal(sources[1].approach.position.x, 2)
  assert.ok(seen.some(([id, from]) => id === 'b' && from === 1))
})

test('personal source is retained before a cheaper organization source and exact keys stay exact', async () => {
  const data = fixture({ owners: ['owner', 'vault:team'],
    boxes: [box('personal', 64), box('org', 64, 1, { ownerUuid: 'vault:team' }), box('wrong-key', 500, 1, { containedItemKey: 'variant' })],
    slots: [slot('personal', 'personal', 40), slot('org', 'org', 1, 1, 0, { ownerUuid: 'vault:team' }), slot('wrong-key', 'wrong', 0)] })
  const plan = await runtime(data)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'personal')
  assert.equal(plan.allocations[0].ownerUuid, 'owner')
  assert.equal(plan.allocations[0].itemKey, 'stone')
  assert.equal(data.calls.slots.has('owner|wrong-key'), false)
})

test('one mixed physical box cannot independently cover two extraction jobs', async () => {
  const data = fixture({ boxes: [box('mixed'), box('mixed', 64, 1, { containedItemKey: 'dirt', containedItemId: 'minecraft:dirt' })], slots: [slot('mixed', 'mixed', 1)] })
  const plan = await runtime(data, [{ ...data.item, amount: 64 }, { itemKey: 'dirt', itemId: 'minecraft:dirt', amount: 64 }])
  assert.equal(plan.allocations.reduce((sum, item) => sum + item.sourceBoxCount, 0), 1)
  assert.equal(plan.sourceSelection.covered, 64)
})

test('source boxes and direct box delivery share a reservation resource', async () => {
  const data = fixture({ boxes: [box('box')],
    loose: [{ itemKey: 'box', itemId: 'minecraft:shulker_box', amount: 1 }], slots: [slot('box', 'box', 1)] })
  const plan = await runtime(data, [{ ...data.item, amount: 64 }, { itemKey: 'box', itemId: 'minecraft:shulker_box', amount: 1 }])
  const physical = plan.allocations.reduce((sum, item) => sum + (item.reservationAmount || item.amount), 0)
  assert.equal(physical, 1)
})

test('full-box 1728 delivery and quick-disabled legacy whole-box semantics survive runtime refinement', async () => {
  const full = fixture({ boxes: [box('full', 1728)], slots: [slot('full', 'full', 1)] })
  const plan = await runtime(full, [{ ...full.item, amount: 1728 }])
  assert.equal(plan.allocations[0].withdrawMode, undefined)
  assert.equal(plan.allocations[0].coverageAmount, 1728)
  assert.equal(plan.allocations[0].amount, 1)
  const legacy = fixture({ quick: false, boxes: [box('partial', 64)], slots: [slot('partial', 'partial', 1)] })
  const small = await runtime(legacy, [{ ...legacy.item, amount: 10 }])
  assert.equal(small.allocations[0].withdrawMode, undefined)
  assert.equal(small.allocations[0].itemKey, 'partial')
  assert.equal(small.allocations[0].coverageAmount, 10)
})

test('same barrel multiple loose requests shares one actual open and exact slot budgets', async () => {
  const data = fixture({ loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 64 }], slots: [slot('stone', 'shared', 1, 64)] })
  const plan = await runtime(data, [{ ...data.item, amount: 20 }, { ...data.item, amount: 30 }])
  assert.equal(plan.sourceSelection.opens, 1)
  assert.deepEqual(plan.allocations.map(item => item.sourcePlan.sources[0].slots[0].count), [20, 30])
  assert.equal(data.calls.slots.get('owner|stone'), 1)
})

test('finalist path preparation re-reads all fingerprints and stale second change fails before moving', async () => {
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'box', 1)] })
  data.service.warehouse.prepareContainerApproach = async () => { data.slots[0].amount++; return { status: 'unknown' } }
  await assert.rejects(runtime(data), /库存持续变化/)
  assert.equal(data.calls.reserved.length, 0)
})

test('pre-reservation revalidation rejects a changed selected physical source', async () => {
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'box', 1)] })
  const plan = await runtime(data)
  data.slots[0].amount = 0
  assert.throws(() => data.service.assertWithdrawSourceAvailability(plan, data.player, data.owner, [{ ...data.item, amount: 64 }]), /固定货源已变化/)
  assert.equal(data.calls.reserved.length, 0)
})

test('batching slices loose pins and extraction boxes without duplicated physical budgets', () => {
  const data = fixture()
  const source = { chestId: 'a', x: 0, y: 0, z: 0, routeIndex: 0, approach: { status: 'ready', position: { x: 0, y: 0, z: 0 } } }
  const loose = data.service.splitAllocationsIntoInventoryBatches([{ ...data.item, amount: 130,
    sourcePlan: { sources: [{ ...source, amount: 130, slots: [{ slot: 0, count: 64 }, { slot: 1, count: 64 }, { slot: 2, count: 2 }] }] } }], 1).flat()
  assert.deepEqual(loose.map(item => item.sourcePlan.sources[0].slots.map(slot => slot.count)), [[64], [64], [2]])
  const extract = data.service.splitAllocationsIntoInventoryBatches([{ ...data.item, amount: 190,
    withdrawMode: 'shulker_extract', sourceContainedAmountPerBox: 100, sourceBoxCount: 2, reservationAmount: 2,
    sourcePlan: { sources: [{ ...source, boxCount: 2, slots: [{ slot: 0, count: 1 }, { slot: 1, count: 1 }] }] } }], 3).flat()
  assert.deepEqual(extract.map(item => item.amount), [100, 90])
  assert.deepEqual(extract.map(item => item.sourceBoxCount), [1, 1])
  assert.deepEqual(extract.map(item => item.sourcePlan.sources[0].slots[0].slot), [0, 1])
})

test('bounded large candidate heuristic still considers a nearby non-largest fingerprint', async () => {
  const boxes = Array.from({ length: 100 }, (_, index) => box(`far-${index}`, 64, 100 - index))
  const slots = boxes.map((row, index) => slot(row.shulkerItemKey, row.shulkerItemKey, 100 + index, 100 - index))
  boxes.push(box('near', 64))
  slots.push(slot('near', 'near', 1))
  const data = fixture({ boxes, slots })
  const plan = await runtime(data)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'near')
  assert.equal(plan.sourceSelection.exactSelection, false)
  assert.ok(plan.sourceSelection.evaluations <= 96)
})

test('many far full barrels cannot exhaust geometry before a later near192 fingerprint', async () => {
  const queried = []
  const boxes = [box('far-full', 1728, 16), box('near192', 192)]
  const slots = Array.from({ length: 16 }, (_, index) => slot('far-full', `far-${index}`, 100 + index))
  slots.push(slot('near192', 'near', 3))
  const data = fixture({ boxes, slots, resolve: (chest, { fromPosition, budget }) => {
    queried.push(chest.chestId)
    if (budget.remaining < 1500) return { status: 'unknown', reason: 'budget_exhausted' }
    budget.remaining -= 1500
    return { status: 'ready', position: { x: chest.x, y: 0, z: 0 }, distance: Math.abs(chest.x - (fromPosition?.x || 0)) }
  } })
  const plan = await runtime(data)
  assert.equal(queried[0], 'near')
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'near192')
})

test('large fingerprint pool chooses nearby448 instead of loose6 plus far full boxes', async () => {
  const boxes = Array.from({ length: 30 }, (_, index) => box(`far-full-${index}`, 1728, 100 - index))
  const slots = boxes.map((row, index) => slot(row.shulkerItemKey, row.shulkerItemKey, 100 + index, 100 - index))
  boxes.push(box('near448', 448))
  slots.push(slot('near448', 'near', 2), slot('stone', 'loose', 1, 6))
  const data = fixture({ boxes, slots, loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 6 }] })
  const plan = await runtime(data)
  assert.equal(plan.allocations.length, 1)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'near448')
  assert.equal(plan.allocations[0].amount, 64)
  assert.equal(plan.sourceSelection.opens, 2)
})

test('preview stays stock-count synchronous when geometry is unknown, runtime reports geometry not zero stock', async () => {
  let queries = 0
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'box', 1)],
    resolve: () => { queries++; return { status: 'unknown', reason: 'unloaded' } } })
  const preview = data.service.buildWithdrawPlanForRequest(data.player, data.owner, [{ ...data.item, amount: 64 }])
  assert.equal(typeof preview.then, 'undefined')
  assert.equal(preview.allocations[0].amount, 64)
  assert.equal(queries, 0)
  await assert.rejects(runtime(data), /开桶落脚点或路径尚未确认/)
  assert.equal(data.calls.reserved.length, 0)
})

test('unlocated owner stock retains existing momo-claim execution plan without fake pins', async () => {
  const data = fixture({ loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 64 }] })
  data.service.db.getUnlocatedAmount = () => 64
  const plan = await runtime(data)
  assert.equal(plan.allocations[0].amount, 64)
  assert.equal(plan.allocations[0].sourcePlan, undefined)
  assert.equal(plan.sourceSelection.reason, 'legacy_unlocated_owner_claim')
})

test('shortlisted path preparation retains returned verified endpoint and only probes two finalists', async () => {
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'box', 1)] })
  let probes = 0
  data.service.warehouse.prepareContainerApproach = async () => {
    probes++
    return { status: 'ready', position: { x: 7, y: 0, z: 0 }, distance: 7, pathVerified: true, reason: 'verified' }
  }
  const plan = await runtime(data)
  assert.equal(probes, 1)
  assert.equal(plan.allocations[0].sourcePlan.sources[0].approach.pathVerified, true)
  assert.equal(plan.allocations[0].sourcePlan.sources[0].approach.position.x, 7)
  let geometry = 0
  data.service.warehouse.resolveContainerApproach = () => { geometry++; throw new Error('must not raycast at reservation') }
  data.service.assertWithdrawSourceAvailability(plan, data.player, data.owner, [{ ...data.item, amount: 64 }])
  assert.equal(geometry, 0)
})

test('path-proven unreachable finalist selects a different reserved fingerprint', async () => {
  const data = fixture({ boxes: [box('near'), box('next')], slots: [slot('near', 'near', 1), slot('next', 'next', 4)] })
  data.service.warehouse.prepareContainerApproach = async source => source.chestId === 'near'
    ? { status: 'unreachable', reason: 'noPath' }
    : { ...source.approach, pathVerified: true }
  const plan = await runtime(data)
  assert.equal(plan.allocations[0].sourceShulkerItemKey, 'next')
})

test('duplicate exact demands reserve later loose stock instead of fragmenting one independent box', async () => {
  const data = fixture({ loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 50 }],
    boxes: [box('box60', 60)], slots: [slot('stone', 'loose', 1, 50), slot('box60', 'box', 2)] })
  const plan = await runtime(data, [{ ...data.item, amount: 100 }, { ...data.item, amount: 10 }])
  assert.equal(plan.sourceSelection.covered, 110)
  assert.equal(plan.allocations.filter(item => item.requestIndex === 0).reduce((sum, item) => sum + item.amount, 0), 100)
  assert.equal(plan.allocations.filter(item => item.requestIndex === 1).reduce((sum, item) => sum + item.amount, 0), 10)
  assert.equal(plan.allocations.filter(item => item.withdrawMode === 'shulker_extract').reduce((sum, item) => sum + item.sourceBoxCount, 0), 1)
})

test('pinned quantity guard returns all items then stops instead of reusing stale pins', async () => {
  const data = fixture()
  const service = data.service
  let withdrawals = 0
  let returned = 0
  service.config.timing.containerSettleMs = 0
  service.bot.inventory = { items: () => [{ amount: 65 }] }
  service.catalog.aggregatePrismarineItems = () => [{ ...data.item, amount: 65 }]
  service.warehouse.withdrawAllocations = async () => { withdrawals++; return { withdrawn: [] } }
  service.warehouse.depositInventoryWithoutBalance = async () => { returned++; return { leftover: [] } }
  await assert.rejects(service.withdrawBatchWithQuantityGuard([{ ...data.item, ownerUuid: 'owner', amount: 64,
    sourcePlan: { sources: [{ chestId: 'a', amount: 64, slots: [{ slot: 0, count: 64 }] }] } }], { storageOwner: data.owner }), /全部回库.*固定货源已变化/)
  assert.equal(withdrawals, 1)
  assert.equal(returned, 1)
})

test('a loose order spanning 89 barrels verifies every leg within the shared route budget', async () => {
  const amount = 54373
  const slots = Array.from({ length: 89 }, (_, i) => {
    const count = i === 88 ? amount - 88 * 610 : 610
    return Array.from({ length: Math.ceil(count / 64) }, (_, j) =>
      slot('stone', 'barrel-' + i, i + 1, Math.min(64, count - 64 * j), j))
  }).flat()
  const boxes = [27, 22, 9, 6].flatMap((count, i) =>
    Array.from({ length: count }, (_, j) => slot('full', 'boxes-' + i, 90 + i, 1, j)))
  const data = fixture({
    loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount }],
    boxes: [box('full', 1728, 64)],
    slots: [...slots, ...boxes]
  })
  const plan = await runtime(data, [{ ...data.item, amount, looseOnly: true }])
  assert.equal(plan.sourceSelection.covered, amount)
  assert.equal(plan.sourceSelection.routeWorkUsed, 89)
  const sources = plan.allocations.flatMap(item => item.sourcePlan.sources).sort((a, b) => a.routeIndex - b.routeIndex)
  assert.equal(sources.length, 89)
  assert.equal(sources.reduce((sum, source) => sum + source.amount, 0), amount)
  assert.ok(sources.every((source, index) => source.chestId === 'barrel-' + index && source.approach.distance === 1))
})

test('directed route CPU budget also charges unknown legs across large selections', () => {
  const origin = { x: 0, y: 0, z: 0 }
  let resolved = 0
  const actions = Array.from({ length: 400 }, (_, index) => ({ id: `action-${String(index).padStart(3, '0')}`, jobId: index,
    demand: 1, capacity: 1, kind: 'loose', source: { chestId: `chest-${index}`, slots: [{ slot: 0, count: 1 }],
      amount: 1, approach: { status: 'ready', position: { x: index + 1, y: 0, z: 0 } } } }))
  planWithdrawSources({ actions, jobCount: 400, fromPosition: origin,
    select: selected => ({ coverage: [selected.length], allocations: selected.map(action => ({ amount: 1,
      sourcePlanId: action.id, sourcePlan: { sources: [action.source] } })) }),
    resolveApproach: (source, { fromPosition }) => {
      resolved++
      return fromPosition.x === 0 || source.chestId === 'chest-399'
        ? source.approach : { status: 'unknown', reason: 'adversarial_unloaded' }
    } })
  assert.ok(resolved <= 12000, `directed resolutions exceeded shared cap: ${resolved}`)
})

test('runWithdrawFlow refines after home and flush, and validates before inventory reservation', async () => {
  const data = fixture({ boxes: [box('box')], slots: [slot('box', 'box', 1)] })
  const service = data.service
  service.flushResidual = async () => { data.calls.events.push('flush') }
  const original = service.refineWithdrawPlanForRequest.bind(service)
  service.refineWithdrawPlanForRequest = async (...args) => { data.calls.events.push('refine'); return original(...args) }
  const validate = service.assertWithdrawSourceAvailability.bind(service)
  service.assertWithdrawSourceAvailability = (...args) => { data.calls.events.push('validate'); return validate(...args) }
  service.msg = () => {}
  service.buildShortageCraftPlan = () => ({ shortages: [], craft: [] })
  service.runWithdrawBatches = async () => ({ cancelled: true })
  await service.runWithdrawFlow({ username: 'Owner', player: data.player, storageOwner: data.owner,
    requests: [{ ...data.item, amount: 64 }], deliveryTarget: 'Owner', trace: null })
  assert.deepEqual(data.calls.events.slice(0, 5), ['home', 'flush', 'refine', 'validate', 'reserve'])
  assert.equal(data.calls.reserved[0].sourceShulkerItemKey, 'box')
})

test('identity-only replan releases old reservation and rebuilds exact requests before retry', async () => {
  const data = fixture()
  const service = data.service
  service.active = { taskId: 77 }
  service.bot.inventory = { items: () => [] }
  service.flushResidual = async () => {}
  service.msg = () => {}
  service.buildShortageCraftPlan = () => ({ shortages: [], craft: [] })
  service.assertWithdrawSourceAvailability = () => {}
  const requested = []
  service.refineWithdrawPlanForRequest = async (player, owner, requests) => {
    requested.push(requests[0].itemKey)
    return { notices: [], allocations: [{ ...requests[0], ownerUuid: 'owner' }] }
  }
  const released = []
  service.db.releaseInventoryReservation = id => released.push(id)
  let cleared = 0
  service.db.clearRecoveryTask = () => { cleared++ }
  let attempts = 0
  service.runWithdrawBatches = async () => {
    if (++attempts === 1) throw Object.assign(new Error('updated'), {
      code: 'ITEM_IDENTITY_UPDATED', identityReplanSafe: true,
      keyUpdates: [{ oldItemKey: 'stone', itemKey: 'stone-new', ownerUuid: 'owner' }]
    })
    return { cancelled: true }
  }
  await service.runWithdrawFlow({ username: 'Owner', player: data.player, storageOwner: data.owner,
    requests: [{ ...data.item, amount: 5 }], deliveryTarget: 'Owner' })
  assert.deepEqual(requested, ['stone', 'stone-new'])
  assert.deepEqual(released, [`${service.botId}:77`])
  assert.equal(cleared, 1)
  assert.deepEqual(data.calls.reserved.map(r => r.itemKey), ['stone', 'stone-new'])
})

test('identity replanning is bounded and rejects unsafe or foreign-owner changes', async () => {
  for (const mode of ['limit', 'unsafe', 'foreign', 'ambiguous']) {
    const data = fixture()
    const service = data.service
    service.active = { taskId: 77 }
    service.bot.inventory = { items: () => [] }
    service.flushResidual = async () => {}
    service.msg = () => {}
    service.buildShortageCraftPlan = () => ({ shortages: [], craft: [] })
    service.assertWithdrawSourceAvailability = () => {}
    service.refineWithdrawPlanForRequest = async () => ({ notices: [], allocations: [{ ...data.item, ownerUuid: 'owner', amount: 1 }] })
    let released = 0
    service.db.releaseInventoryReservation = () => { released++ }
    service.db.clearRecoveryTask = () => {}
    let attempts = 0
    service.runWithdrawBatches = async () => {
      attempts++
      throw Object.assign(new Error('updated'), { code: 'ITEM_IDENTITY_UPDATED', identityReplanSafe: mode !== 'unsafe',
        keyUpdates: [{ oldItemKey: 'stone', itemKey: 'new', ownerUuid: mode === 'foreign' ? 'other' : 'owner' },
          ...(mode === 'ambiguous' ? [{ oldItemKey: 'stone', itemKey: 'different-new', ownerUuid: 'owner' }] : [])] })
    }
    await assert.rejects(service.runWithdrawFlow({ username: 'Owner', player: data.player, storageOwner: data.owner,
      requests: [{ ...data.item, amount: 1 }], deliveryTarget: 'Owner' }), error => error.code === 'ITEM_IDENTITY_UPDATED')
    assert.equal(attempts, mode === 'limit' ? 3 : 1, mode)
    assert.equal(released, mode === 'limit' ? 2 : 0, mode)
  }
})

test('only an empty first batch without prior transfer is eligible for identity replay', async () => {
  for (const mode of ['safe', 'held', 'transferred', 'later']) {
    const data = fixture()
    const service = data.service
    service.bot.inventory = { items: () => mode === 'held' ? [{}] : [] }
    service.setWithdrawBatchProgress = () => {}
    service.saveRecoveryTask = () => {}
    let calls = 0
    service.withdrawBatchWithQuantityGuard = async () => {
      if (mode === 'later' && calls++ === 0) return { withdrawn: [], missing: [] }
      throw Object.assign(new Error('updated'), { code: 'ITEM_IDENTITY_UPDATED', identityTransferStarted: mode === 'transferred' })
    }
    await assert.rejects(service.runWithdrawBatches({ username: 'Owner', storageOwner: data.owner,
      deliveryTarget: 'Owner', batches: [[{ ...data.item, amount: 1 }], [{ ...data.item, amount: 1 }]],
      msgActor: () => {}, msgTarget: () => {} }), error => {
      assert.equal(error.identityReplanSafe, mode === 'safe', mode)
      return true
    })
  }
})

test('unreachable probe on second route leg only rejects that leg, not origin access', async () => {
  const data = fixture({
    boxes: [box('first', 64), box('second', 64)],
    slots: [slot('first', 'east', 3), slot('second', 'west', -12)]
  })
  data.service.warehouse.prepareContainerApproach = async (source, { fromPosition, approach }) => {
    // 第一段（origin -> east）通过；模拟第二段（east -> west）返回 unreachable
    if (source.chestId === 'west' && fromPosition?.x === 3) {
      return { status: 'unreachable', reason: 'no_openable_stand' }
    }
    return { ...approach, pathVerified: true }
  }
  const plan = await runtime(data, [{ ...data.item, amount: 128 }])
  const ordered = [...new Map(plan.allocations.flatMap(item => item.sourcePlan.sources)
    .map(source => [source.chestId, source])).values()].sort((a, b) => a.routeIndex - b.routeIndex)
  assert.deepEqual(ordered.map(source => source.chestId), ['west', 'east'])
})

test('explicit loose delivery extracts contents even when the owner prefers whole boxes', async () => {
  const data = fixture({ quick: false, boxes: [box('partial', 64)], slots: [slot('partial', 'partial', 1)] })
  const request = { ...data.item, amount: 10, looseOnly: true }
  const preview = data.service.buildWithdrawPlan('owner', [request])
  assert.equal(preview.allocations[0].withdrawMode, 'shulker_extract')
  assert.equal(preview.allocations[0].amount, 10)
  const actual = await runtime(data, [request])
  assert.equal(actual.allocations[0].withdrawMode, 'shulker_extract')
  assert.equal(actual.allocations[0].itemKey, 'stone')
  assert.equal(actual.allocations[0].amount, 10)
  assert.equal(data.service.db.isQuickShulkerExtractionEnabled(), false)
  assert.deepEqual(data.calls.reserved, [])
})

test('explicit loose delivery does not substitute a full box for a large material request', async () => {
  const data = fixture({ boxes: [box('full', 1728)], slots: [slot('full', 'full', 1)] })
  const request = { ...data.item, amount: 1728, looseOnly: true }
  const preview = data.service.buildWithdrawPlan('owner', [request])
  assert.equal(preview.allocations[0].withdrawMode, 'shulker_extract')
  const actual = await runtime(data, [request])
  assert.equal(actual.allocations[0].withdrawMode, 'shulker_extract')
  assert.equal(actual.allocations[0].amount, 1728)
  assert.equal(actual.allocations[0].reservationAmount, 1)
})

test('loose delivery is scoped to one request and is bound into the source snapshot', async () => {
  const data = fixture({ quick: false, boxes: [box('full', 1728, 2)], slots: [slot('full', 'full', 1, 2)] })
  const requests = [{ ...data.item, amount: 64, looseOnly: true }, { ...data.item, amount: 1728 }]
  const plan = await runtime(data, requests)
  assert.equal(plan.allocations.find(row => row.requestIndex === 0).withdrawMode, 'shulker_extract')
  assert.equal(plan.allocations.find(row => row.requestIndex === 1).withdrawMode, undefined)
  data.service.assertWithdrawSourceAvailability(plan, data.player, data.owner, requests)
  assert.throws(() => data.service.assertWithdrawSourceAvailability(plan, data.player, data.owner,
    requests.map(row => ({ ...row, looseOnly: false }))), /固定货源已变化/)
})

test('web withdrawal preserves an explicit loose flag and rejects ambiguous option types', () => {
  const data = fixture()
  data.service.db.getItemByKey = key => key === data.item.itemKey ? data.item : null
  const plain = data.service.normalizeWebWithdrawRequests(data.player, [{ itemKey: 'stone', amount: 10 }])[0]
  assert.equal(Object.hasOwn(plain, 'looseOnly'), false)
  assert.equal(data.service.normalizeWebWithdrawRequests(data.player, [{ itemKey: 'stone', amount: 10, looseOnly: true }])[0].looseOnly, true)
  for (const looseOnly of ['true', 1, null, {}]) assert.throws(() =>
    data.service.normalizeWebWithdrawRequests(data.player, [{ itemKey: 'stone', amount: 10, looseOnly }]), /布尔值/)
})

test('large multi-item withdraw replenishes geometry budget on cache reset and suppresses candidate trace spam', async () => {
  const requests = []
  const loose = []
  const slots = []
  let nextX = 1
  for (let i = 0; i < 65; i++) {
    const key = `item-${i}`
    requests.push({ itemKey: key, itemId: `minecraft:stone_${i}`, displayName: `物品${i}`, amount: 64 })
    loose.push({ itemKey: key, itemId: `minecraft:stone_${i}`, amount: 1280 })
    for (let j = 0; j < 20; j++) {
      const x = nextX++
      slots.push(slot(key, `chest-${x}`, x, 64))
    }
  }
  const traceFlags = []
  const data = fixture({
    loose,
    slots,
    resolve: (chest, { fromPosition, budget, trace }) => {
      traceFlags.push(trace)
      if (!budget || budget.remaining < 8) return { status: 'unknown', reason: 'budget_exhausted' }
      budget.remaining -= 8
      const position = { x: chest.x, y: chest.y, z: chest.z }
      return { status: 'ready', position, distance: Math.abs(position.x - (fromPosition?.x || 0)) }
    }
  })
  data.service.warehouse.prepareContainerApproach = async (_source, { approach }) => ({ ...approach, pathVerified: true })
  const plan = await runtime(data, requests)
  assert.equal(plan.allocations.length, 65)
  assert.ok(traceFlags.length > 1300)
  assert.ok(traceFlags.every(flag => flag === false), '批量取货选源评估不应触发 container_approach trace 刷屏')
})

test('scarce item using unique mixed shulker is not starved by earlier item with alternative chest', async () => {
  const data = fixture({
    boxes: [
      box('mixed', 8, 1, { containedItemKey: 'campfire', containedItemId: 'minecraft:campfire' }),
      box('alt-campfire', 8, 1, { containedItemKey: 'campfire', containedItemId: 'minecraft:campfire' }),
      box('mixed', 8, 1, { containedItemKey: 'cherry_sign', containedItemId: 'minecraft:cherry_sign' })
    ],
    slots: [slot('mixed', 'near-mixed', 1), slot('alt-campfire', 'far-alt', 10)]
  })
  data.service.warehouse.prepareContainerApproach = async (_source, { approach }) => ({ ...approach, pathVerified: true })
  const plan = await runtime(data, [
    { itemKey: 'campfire', itemId: 'minecraft:campfire', displayName: '营火', amount: 8 },
    { itemKey: 'cherry_sign', itemId: 'minecraft:cherry_sign', displayName: '樱花木告示牌', amount: 8 }
  ])
  const covered = data.service.sumWithdrawCoverageByKey(plan.allocations)
  assert.equal(covered.get('request:0'), 8)
  assert.equal(covered.get('request:1'), 8)
  assert.equal(plan.allocations.find(a => a.requestIndex === 0).sourceShulkerItemKey, 'alt-campfire')
  assert.equal(plan.allocations.find(a => a.requestIndex === 1).sourceShulkerItemKey, 'mixed')
})

test('higher-gain reallocation of a single mixed shulker succeeds without false approach error', async () => {
  const data = fixture({
    loose: [{ itemKey: 'slab', itemId: 'minecraft:dark_oak_slab', amount: 13 }],
    boxes: [
      box('mixed', 12, 1, { containedItemKey: 'slab', containedItemId: 'minecraft:dark_oak_slab' }),
      box('mixed', 61, 1, { containedItemKey: 'trapdoor', containedItemId: 'minecraft:dark_oak_trapdoor' })
    ],
    slots: [slot('slab', 'loose-chest', 2, 13), slot('mixed', 'mixed-chest', 1)]
  })
  data.service.warehouse.prepareContainerApproach = async (_source, { approach }) => ({ ...approach, pathVerified: true })
  // 模拟 stockTarget 顺位把 mixed 给了第一项 slab(12)，而实际联合规划把唯一 mixed 让给了更高收益的 trapdoor(61)
  data.service.buildWithdrawPlanForRequest = () => ({
    notices: [],
    allocations: [
      { itemKey: 'slab', amount: 13, requestIndex: 0 },
      { itemKey: 'slab', amount: 12, requestIndex: 0 }
    ]
  })
  const plan = await runtime(data, [
    { itemKey: 'slab', itemId: 'minecraft:dark_oak_slab', displayName: '深色橡木台阶', amount: 25 },
    { itemKey: 'trapdoor', itemId: 'minecraft:dark_oak_trapdoor', displayName: '深色橡木活板门', amount: 61 }
  ])
  const covered = data.service.sumWithdrawCoverageByKey(plan.allocations)
  assert.equal(covered.get('request:0'), 13)
  assert.equal(covered.get('request:1'), 61)
})

test('coverage gap still distinguishes unknown geometry from unreachable sources after ready probes', async () => {
  const unknownData = fixture({
    boxes: [box('box-a', 8, 1), box('box-b', 8, 1, { containedItemKey: 'dirt', containedItemId: 'minecraft:dirt' })],
    slots: [slot('box-a', 'ready-chest', 1), slot('box-b', 'unknown-chest', 5)],
    resolve: chest => chest.chestId === 'unknown-chest'
      ? { status: 'unknown', reason: 'unloaded' }
      : { status: 'ready', position: { x: chest.x, y: 0, z: 0 }, distance: chest.x }
  })
  unknownData.service.warehouse.prepareContainerApproach = async (_source, { approach }) => ({ ...approach, pathVerified: true })
  await assert.rejects(runtime(unknownData, [
    { ...unknownData.item, amount: 8 },
    { itemKey: 'dirt', itemId: 'minecraft:dirt', amount: 8 }
  ]), /开桶落脚点或路径尚未确认/)

  const unreachableData = fixture({
    boxes: [box('box-a', 8, 1), box('box-b', 8, 1, { containedItemKey: 'dirt', containedItemId: 'minecraft:dirt' })],
    slots: [slot('box-a', 'ready-chest', 1), slot('box-b', 'blocked-chest', 5)],
    resolve: chest => chest.chestId === 'blocked-chest'
      ? { status: 'unreachable', reason: 'no_openable_stand' }
      : { status: 'ready', position: { x: chest.x, y: 0, z: 0 }, distance: chest.x }
  })
  unreachableData.service.warehouse.prepareContainerApproach = async (_source, { approach }) => ({ ...approach, pathVerified: true })
  await assert.rejects(runtime(unreachableData, [
    { ...unreachableData.item, amount: 8 },
    { itemKey: 'dirt', itemId: 'minecraft:dirt', amount: 8 }
  ]), /没有可达的固定货源/)
})

test('four concurrent 64-box orders reserve distinct slots across both delivery batches', async () => {
  const { WithdrawSourceReservations } = require('../src/withdrawSourceReservations')
  const reservations = new WithdrawSourceReservations()
  const item = { itemKey: 'empty-box', itemId: 'minecraft:shulker_box', displayName: '潜影盒' }
  const rows = Array.from({ length: 256 }, (_, i) => slot(item.itemKey, `barrel-${Math.floor(i / 27)}`, Math.floor(i / 27) + 1, 1, i % 27))
  const bots = Array.from({ length: 4 }, (_, i) => {
    const data = fixture({ loose: [{ ...item, amount: 256 }], slots: rows })
    const warehouse = data.service.warehouse
    warehouse.withdrawSourceReservations = reservations
    warehouse.leaseOwner = { id: i }
    warehouse.prepareContainerApproach = async (_source, { approach }) => approach
    return data
  })
  const plans = await Promise.all(bots.map(({ service, player, owner }, i) =>
    service.planAndReserveWithdraw(player, owner, [{ ...item, amount: 64 }], `order-${i}`)))
  const claimed = new Set()
  for (const [i, plan] of plans.entries()) {
    const batches = bots[i].service.splitAllocationsIntoInventoryBatches(plan.allocations)
    assert.deepEqual(batches.map(batch => batch.reduce((sum, item) => sum + item.amount, 0)), [36, 28])
    for (const part of batches.flat()) {
      for (const source of part.sourcePlan.sources) {
        for (const row of source.slots) {
          const key = `${source.chestId}:${row.slot}`
          assert.equal(claimed.has(key), false, `slot assigned twice: ${key}`)
          claimed.add(key)
        }
      }
    }
  }
  assert.equal(claimed.size, 256)

  const firstWarehouse = bots[0].service.warehouse
  const [firstBatch] = bots[0].service.splitAllocationsIntoInventoryBatches(plans[0].allocations)
  reservations.release(firstWarehouse.leaseOwner, firstBatch)
  assert.equal(reservations.unclaimedRows(rows).length, 36)
  reservations.release(firstWarehouse.leaseOwner)
  assert.equal(reservations.unclaimedRows(rows).length, 64)
})

test('slot claims share stack capacity and a rejected inventory reservation leaves no claim', async () => {
  const { WithdrawSourceReservations } = require('../src/withdrawSourceReservations')
  const reservations = new WithdrawSourceReservations()
  const data = fixture({ loose: [{ itemKey: 'stone', itemId: 'minecraft:stone', amount: 64 }],
    slots: [slot('stone', 'shared', 1, 64)] })
  data.service.warehouse.withdrawSourceReservations = reservations
  data.service.warehouse.leaseOwner = { id: 'primary' }
  const request = [{ ...data.item, amount: 20 }]
  data.service.db.reserveInventory = () => { throw new Error('stock reserved by another task') }
  await assert.rejects(data.service.planAndReserveWithdraw(data.player, data.owner, request, 'first'), /stock reserved/)
  assert.equal(reservations.unclaimedRows(data.slots)[0].amount, 64)
  data.service.db.reserveInventory = () => {}
  await data.service.planAndReserveWithdraw(data.player, data.owner, request, 'second')
  assert.equal(reservations.unclaimedRows(data.slots)[0].amount, 44)
  assert.equal(reservations.reservedByOther('shared', 0, data.service.warehouse.leaseOwner), 0)
  assert.equal(reservations.reservedByOther('shared', 0, {}), 20)
})

test('confirmed shortfalls reserve only alternate unclaimed slots for the same item owner', () => {
  const Warehouse = require('../src/warehouse')
  const { WithdrawSourceReservations } = require('../src/withdrawSourceReservations')
  const warehouse = Object.create(Warehouse.prototype)
  warehouse.bot = { entity: { position: { x: 0, y: 0, z: 0 } } }
  warehouse.warehouseState = {}
  warehouse.withdrawSourceReservations = new WithdrawSourceReservations()
  const rows = [slot('stone', 'old', 1, 20), slot('stone', 'new', 2, 6), slot('stone', 'new', 2, 2, 1)]
  warehouse.db = { listSlotsForItemKey: (key, owner) => {
    assert.equal(key, 'stone')
    assert.equal(owner, 'owner')
    return rows
  } }
  warehouse.isSlotLeasedByOther = () => false
  warehouse.orderChestGroupsForWithdrawal = groups => groups.map(group => ({ ...group, approach: { status: 'ready' } }))
  warehouse.withdrawSourceReservations.reserve({}, [{ sourcePlan: { sources: [{ chestId: 'new', slots: [{ slot: 0, count: 4 }] }] } }])
  const job = { remaining: 4, confirmedSourceShortfall: true, exhausted: true,
    allocation: { ownerUuid: 'owner', itemKey: 'stone', sourcePlan: { sources: [{ chestId: 'old' }] } } }
  const replacements = warehouse.reserveReplacementWithdrawSources([job, { remaining: 9 }], new Set(['old']))
  assert.equal(replacements.length, 1)
  assert.deepEqual(replacements[0].sourcePlan.sources[0].slots, [{ slot: 0, count: 2 }, { slot: 1, count: 2 }])
  assert.equal(job.exhausted, false)
  assert.equal(warehouse.withdrawSourceReservations.reservedByOther('new', 0, warehouse.leaseOwner), 4)
})
