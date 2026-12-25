const test = require('node:test')
const assert = require('node:assert/strict')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture (withdrawAmounts) {
  const item = {
    itemKey: 'minecraft:stone|plain',
    itemId: 'minecraft:stone',
    displayName: '石头'
  }
  const allocation = {
    ...item,
    amount: 10,
    ownerUuid: 'vault-1',
    ownerUsername: 'Vault',
    ownerScope: 'custom',
    ownerVaultName: '测试仓库'
  }
  let inventory = []
  let withdrawCalls = 0
  let teleportCalls = 0
  let teleportResult = true
  const depositCalls = []
  const depositOptions = []
  const recoveryTasks = []
  const dropRequests = []
  const balanceChanges = []
  const upsertedItems = []
  const sent = []

  const bot = {
    username: 'BotA',
    players: { Alice: { uuid: 'uuid-alice' } },
    inventory: { items: () => inventory },
    chat: message => sent.push(message)
  }
  const db = {
    upsertPlayer: () => {},
    canonicalPlayerUuid: uuid => uuid,
    resolveOfflineUuidToMojang: uuid => uuid,
    getPlayerByUsername: () => null,
    currentCommandLogId: () => 1,
    addCommandReply: () => {},
    runWithCommandContext: (commandLogId, fn) => fn(),
    runWithBotContext: (botContext, fn) => fn(),
    getRecoveryTask: () => null,
    reserveInventory: () => {},
    releaseInventoryReservation: () => {},
    saveRecoveryTask: task => recoveryTasks.push(structuredClone(task)),
    clearRecoveryTask: () => {},
    transaction: fn => fn(),
    getItemByKey: itemKey => itemKey === item.itemKey
      ? { ...item, nbtJson: 'null', metaJson: '{"components":null,"metadata":null}' }
      : null,
    upsertItem: entry => {
      assert.notEqual(entry.nbtJson, undefined)
      assert.notEqual(entry.metaJson, undefined)
      upsertedItems.push(entry)
    },
    adjustBalance: (ownerUuid, itemKey, amount) => balanceChanges.push({ ownerUuid, itemKey, amount }),
    addTransaction: () => {}
  }
  const catalog = {
    aggregatePrismarineItems: items => items.map(entry => ({
      ...item,
      amount: Number(entry.count ?? entry.amount ?? 0)
    })),
    getStackSize: () => 64,
    getDisplayName: () => item.displayName,
    fromPrismarineItem: entry => ({ ...item, amount: entry.count })
  }
  const warehouse = {
    goHomeIfAway: async () => {},
    goHome: async () => {},
    withdrawAllocations: async () => {
      const amount = withdrawAmounts[Math.min(withdrawCalls, withdrawAmounts.length - 1)]
      withdrawCalls++
      inventory = amount > 0 ? [{ ...item, count: amount }] : []
      return { withdrawn: amount > 0 ? [{ ...item, amount }] : [], missing: [] }
    },
    depositInventoryForOwner: async () => ({ deposited: [], leftover: [] }),
    depositInventoryWithoutBalance: async (type, message, options) => {
      depositCalls.push(type)
      depositOptions.push(options)
      const deposited = catalog.aggregatePrismarineItems(inventory)
      inventory = []
      return { deposited, leftover: [] }
    },
    dropItemsToPlayer: async (username, requested) => {
      dropRequests.push({ username, requested })
      const dropped = requested.map(entry => ({ ...entry }))
      const requestedByKey = new Map(requested.map(entry => [entry.itemKey, entry.amount]))
      inventory = inventory
        .map(entry => ({ ...entry, count: entry.count - Number(requestedByKey.get(entry.itemKey) || 0) }))
        .filter(entry => entry.count > 0)
      return dropped
    },
    repairPlayerWithExperienceBottles: async () => {
      const used = catalog.aggregatePrismarineItems(inventory)
      inventory = []
      return used
    },
    dropInventoryToPlayer: async () => {
      throw new Error('full inventory delivery must not be used')
    }
  }
  const config = structuredClone(DEFAULT_CONFIG)
  config.server.botName = 'BotA'
  config.commands.msg = '/msg {player} {message}'
  config.timing.containerSettleMs = 0
  config.debugChat = false

  const service = new CloudStoreService(bot, db, catalog, warehouse, config)
  service.buildWithdrawPlanForRequest = () => ({ notices: [], allocations: [allocation] })
  service.teleportToPlayer = async () => {
    teleportCalls++
    return teleportResult
  }

  return {
    service,
    allocation,
    depositCalls,
    depositOptions,
    recoveryTasks,
    dropRequests,
    balanceChanges,
    upsertedItems,
    sent,
    setTeleportResult: result => {
      teleportResult = result
    },
    getWithdrawCalls: () => withdrawCalls,
    getTeleportCalls: () => teleportCalls
  }
}

for (const outcome of ['returned', 'pending', 'overage', 'wrong owner', 'other batch', 'delivery started', 'uncertain click']) {
  test(`a single tracked pick interrupted before taking a box settles only after verified return: ${outcome}`, async () => {
    const f = createFixture([])
    const { service, allocation } = f
    const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
    let cleared = 0
    let returns = 0
    const picked = [{ ...allocation, amount: outcome === 'overage' ? 11 : 8 }]
    if (outcome === 'wrong owner') allocation.ownerUuid = 'vault-2'
    if (outcome === 'other batch') service.splitAllocationsIntoInventoryBatches = () => [[allocation], [allocation]]
    service.db.getRecoveryTask = () => {
      const task = f.recoveryTasks.at(-1)
      return task && outcome === 'delivery started' ? { ...task, phase: 'withdraw_dropping' } : task
    }
    service.db.clearRecoveryTask = () => { cleared++ }
    service.warehouse.withdrawAllocations = async () => {
      throw Object.assign(new Error('opening failed'), { pickedBeforeBox: picked, uncertainTransfer: outcome === 'uncertain click',
        withdrawalUnresolved: outcome === 'uncertain click' })
    }
    service.warehouse.returnUndeliveredPick = async (items, ownerUuid) => {
      assert.deepEqual(items, picked)
      assert.equal(ownerUuid, owner.uuid)
      returns++
      if (outcome === 'pending') throw new Error('unconfirmed return')
    }
    const result = service.handleWithdraw('Alice', '', owner, [allocation], 'Alice', { requestId: 'original-id' })
    if (outcome === 'returned') {
      const receipt = await result
      assert.equal(receipt.status, 'failed_no_withdraw')
      assert.deepEqual(receipt.delivered, [])
    } else await assert.rejects(result, /opening failed|unconfirmed return/)
    assert.equal(returns, ['returned', 'pending'].includes(outcome) ? 1 : 0)
    assert.equal(cleared, outcome === 'returned' ? 1 : 0)
    assert.equal(f.getTeleportCalls(), 0)
    assert.deepEqual(f.dropRequests, [])
    assert.deepEqual(f.balanceChanges, [])
  })
}

test('quantity guard return preserves the batch owner map', async () => {
  const fixture = createFixture([64, 10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone', displayName: '石头', amount: 10
  }])

  const returned = fixture.depositOptions.find(options => options?.ownersByKey)
  assert.equal(returned.ownersByKey.get(fixture.allocation.itemKey), 'vault-1')
  assert.equal(fixture.recoveryTasks[0].ownersByKey[0][1], 'vault-1')
})

test('only ordinary multi-item orders enable fast withdrawal across their batches', async () => {
  for (const [distinct, options, expected] of [
    [true, {}, true], [false, {}, false],
    [true, { continueWithDeposit: true }, false], [true, { deliveryMode: 'repair' }, false]
  ]) {
    const { service, allocation } = createFixture([0])
    const second = { ...allocation, itemKey: distinct ? 'k:dirt' : allocation.itemKey,
      itemId: distinct ? 'minecraft:dirt' : allocation.itemId }
    service.buildWithdrawPlanForRequest = () => ({ notices: [], allocations: [allocation, second] })
    service.assertWithdrawSourceAvailability = () => {}
    service.buildShortageCraftPlan = () => ({ shortages: [], craft: [] })
    let enabled
    service.runWithdrawBatches = async args => {
      enabled = args.multiItemWithdraw
      return { cancelled: true }
    }
    await service.handleWithdraw('Alice', '', { uuid: 'vault-1', scope: 'custom' }, [allocation, second], 'Alice', options)
    assert.equal(enabled, expected)
  }
})

test('over-withdrawn loose stack is returned and only the requested amount is delivered', async () => {
  const fixture = createFixture([64, 10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone',
    displayName: '石头',
    amount: 10
  }])

  assert.equal(fixture.getWithdrawCalls(), 2)
  assert.equal(fixture.getTeleportCalls(), 1)
  assert.equal(fixture.depositCalls.filter(type => type === 'withdraw_overage_return').length, 1)
  assert.equal(fixture.dropRequests.length, 1)
  assert.equal(fixture.dropRequests[0].requested[0].amount, 10)
  assert.deepEqual(fixture.balanceChanges, [])
  assert.equal(fixture.upsertedItems[0].nbtJson, 'null')
  assert.equal(fixture.upsertedItems[0].metaJson, '{"components":null,"metadata":null}')
})

test('uncertain transfer returns the whole batch before retrying without double deduction', async () => {
  const f = createFixture([10])
  const withdraw = f.service.warehouse.withdrawAllocations
  let uncertain = true
  f.service.warehouse.withdrawAllocations = async (...args) => {
    const result = await withdraw(...args)
    if (uncertain) { uncertain = false; throw Object.assign(new Error('uncertain arrival'), { uncertainTransfer: true }) }
    return result
  }
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  await f.service.handleWithdraw('Alice', '', owner, [{ itemId: 'minecraft:stone', displayName: '石头', amount: 10 }])
  assert.equal(f.getWithdrawCalls(), 2)
  assert.equal(f.depositCalls.filter(type => type === 'withdraw_overage_return').length, 1)
  assert.equal(f.dropRequests.length, 1)
  assert.equal(f.dropRequests[0].requested[0].amount, 10)
  assert.deepEqual(f.balanceChanges, [])
})

test('repeated uncertain batches are returned and aborted before any delivery', async () => {
  const f = createFixture([10])
  const withdraw = f.service.warehouse.withdrawAllocations
  f.service.warehouse.withdrawAllocations = async (...args) => {
    await withdraw(...args)
    throw Object.assign(new Error('uncertain arrival'), { uncertainTransfer: true })
  }
  await assert.rejects(f.service.withdrawBatchWithQuantityGuard([f.allocation]), /确认连续异常.*回库/)
  assert.equal(f.getWithdrawCalls(), 2)
  assert.equal(f.depositCalls.filter(type => type === 'withdraw_overage_return').length, 2)
  assert.deepEqual(f.dropRequests, [])
  assert.deepEqual(f.balanceChanges, [])
})

test('unknown cursor recovery is preserved instead of blindly returning and retrying', async () => {
  const f = createFixture([10])
  const error = Object.assign(new Error('cursor requires recovery'), { uncertainTransfer: true, recoveryRequired: true })
  f.service.warehouse.withdrawAllocations = async () => { throw error }
  await assert.rejects(f.service.withdrawBatchWithQuantityGuard([f.allocation]), e => e === error)
  assert.deepEqual(f.depositCalls, [])
  assert.deepEqual(f.dropRequests, [])
  assert.deepEqual(f.balanceChanges, [])
})

test('delivery result is sent to both recipient and actor when withdrawing for another player', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone',
    displayName: '石头',
    amount: 10
  }], 'Bob')

  assert.ok(fixture.sent.includes('/msg Bob Alice 给你的取货已送达：1种物品，共10个。'))
  assert.ok(fixture.sent.includes('/msg Alice 给 Bob 的取货已送达：1种物品，共10个。'))
})

test('self-withdraw sends only one final result', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone',
    displayName: '石头',
    amount: 10
  }])

  assert.equal(fixture.sent.filter(message => message.includes('取货完成')).length, 1)
  assert.equal(fixture.sent.filter(message => message.includes('取货已送达')).length, 0)
})

test('actor is told when the recipient cannot be confirmed after the teleport request', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  fixture.setTeleportResult(false)

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone',
    displayName: '石头',
    amount: 10
  }], 'Bob')

  assert.ok(fixture.sent.includes('/msg Alice 给 Bob 的取货已取消：未能确认对方的玩家实体。'))
})

test('actor and recipient are both told when requested inventory is unavailable', async () => {
  const fixture = createFixture([0])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  fixture.service.buildWithdrawPlanForRequest = () => ({ notices: [], allocations: [] })

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:stone',
    displayName: '石头',
    amount: 10
  }], 'Bob')

  assert.ok(fixture.sent.includes('/msg Bob Alice 想给你取物品，但仓库没有可取出的物品。'))
  assert.ok(fixture.sent.includes('/msg Alice 给 Bob 的取货失败：仓库没有可取出的物品。'))
})

test('repair result is sent to both recipient and actor', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await fixture.service.handleWithdraw('Alice', '', owner, [{
    itemId: 'minecraft:experience_bottle',
    displayName: '附魔之瓶',
    amount: 10
  }], 'Bob', { deliveryMode: 'repair' })

  assert.ok(fixture.sent.some(message => message.startsWith('/msg Bob Alice 给你修装备已完成：共用了 10 个')))
  assert.ok(fixture.sent.some(message => message.startsWith('/msg Alice 给 Bob 修装备已完成：共用了 10 个')))
})

test('generic delegated-withdraw error is sent to both recipient and actor', async () => {
  const fixture = createFixture([10])
  const error = new Error('测试异常')
  error.commandContext = {
    type: 'withdraw',
    targetUsername: 'Bob',
    deliveryMode: 'drop'
  }

  fixture.service.handleCommandError('Alice', error)

  assert.ok(fixture.sent.includes('/msg Bob Alice 给你的取货失败：测试异常'))
  assert.ok(fixture.sent.includes('/msg Alice 给 Bob 的取货失败：测试异常'))
})

test('repeated over-withdraw aborts before teleporting or delivering items', async () => {
  const fixture = createFixture([64, 64])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }

  await assert.rejects(
    fixture.service.handleWithdraw('Alice', '', owner, [{
      itemId: 'minecraft:stone',
      displayName: '石头',
      amount: 10
    }]),
    /散装取货数量连续异常/
  )

  assert.equal(fixture.getWithdrawCalls(), 2)
  assert.equal(fixture.getTeleportCalls(), 0)
  assert.equal(fixture.dropRequests.length, 0)
  assert.equal(fixture.depositCalls.filter(type => type === 'withdraw_overage_return').length, 2)
  assert.deepEqual(fixture.balanceChanges, [])
})

test('ambiguous same-key owner batches fail before moving physical items', async () => {
  const f = createFixture([10])
  await assert.rejects(f.service.withdrawBatchWithQuantityGuard([
    f.allocation,
    { ...f.allocation, ownerUuid: 'another-owner' }
  ]), /多个取货归属/)
  assert.equal(f.getWithdrawCalls(), 0)
  assert.deepEqual(f.depositCalls, [])
  assert.throws(() => f.service.saveRecoveryTask('withdraw', 'Alice', { uuid: 'fallback' }, 'Alice', '', [
    f.allocation, { ...f.allocation, ownerUuid: 'another-owner' }
  ]), /多个取货归属/)
})

test('parallel withdrawal executes the assigned batches without planning or splitting again', async () => {
  const fixture = createFixture([10, 10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  fixture.service.planAndReserveWithdraw = async () => assert.fail('the order is already planned and reserved')
  fixture.service.splitAllocationsIntoInventoryBatches = () => assert.fail('the worker must keep the assigned batch boundaries')
  fixture.service.taskPool = { playerDeliveries: { acquire: async () => () => {} } }
  const request = { ...fixture.allocation, amount: 20 }
  const prepared = {
    worker: fixture.service,
    reservationId: 'existing-reservation',
    plan: { notices: [], allocations: [request] },
    batches: [[fixture.allocation], [fixture.allocation]]
  }

  const result = await fixture.service.handleWithdraw('Alice', '', owner, [request], 'Alice', { parallelDelivery: true, prepared })

  assert.equal(result.status, 'delivered')
  assert.equal(fixture.getWithdrawCalls(), 2)
  assert.equal(fixture.getTeleportCalls(), 2)
  assert.equal(result.delivered[0].amount, 20)
})

test('combined deposit leaves outgoing drops before starting a separate collection visit', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  const requestId = 'combined-order'
  let collection
  let atDelivery = true
  let collected = false
  fixture.service.bot.inventory.emptySlotCount = () => 36
  fixture.service.getStorageQuota = () => ({ quotaSlots: 270, usedSlots: 0 })
  fixture.service.warehouse.collectNearbyDropsUntil = async () => {
    assert.equal(fixture.getTeleportCalls(), 2, 'collection needs its own accepted teleport')
    collected = true
  }
  fixture.service.warehouse.waitForPickupSettle = async () => {}
  fixture.service.storePlayerDeposit = async () => ({ deposited: [], leftover: [] })
  fixture.service.warehouse.goHome = async options => {
    assert.deepEqual(options, { requireWarehouse: true })
    atDelivery = false
  }
  fixture.service.handleDeposit = async function (username, storageOwner, options) {
    assert.equal(this, fixture.service)
    assert.equal(atDelivery, false, 'collection must not chase the items just dropped to the player')
    assert.equal(fixture.service.bot.inventory.items().length, 0)
    collection = { username, storageOwner, options }
    return CloudStoreService.prototype.handleDeposit.call(this, username, storageOwner, options)
  }

  const result = await fixture.service.handleWithdraw('Alice', '', owner, [fixture.allocation], 'Alice', {
    continueWithDeposit: true,
    requestId
  })

  assert.equal(fixture.getTeleportCalls(), 2)
  assert.equal(collected, true)
  assert.equal(result.status, 'delivered_then_deposit')
  assert.deepEqual(collection, { username: 'Alice', storageOwner: owner, options: { requestId } })
})

test('combined deposit does not start if leaving the delivery position fails', async () => {
  const fixture = createFixture([10])
  const owner = { uuid: 'vault-1', username: 'Vault', scope: 'custom', vaultName: '测试仓库' }
  fixture.service.warehouse.goHome = async () => { throw new Error('home unconfirmed') }
  fixture.service.handleDeposit = async () => assert.fail('delivery and collection must remain separate')

  await assert.rejects(fixture.service.handleWithdraw('Alice', '', owner, [fixture.allocation], 'Alice', {
    continueWithDeposit: true, requestId: 'combined-order'
  }), /home unconfirmed/)
  assert.equal(fixture.getWithdrawCalls(), 1)
  assert.equal(fixture.dropRequests.length, 1)
})

test('post-delivery leftovers return to source owners before combined deposit overwrites recovery', async () => {
  const f = createFixture([10])
  const owner = { uuid: 'uuid-alice', username: 'Alice', scope: 'personal' }
  let residualOptions
  f.service.dropWithdrawItemsToPlayer = async () => []
  f.service.warehouse.depositInventoryForOwner = async (ownerUuid, username, options) => {
    residualOptions = options
    return f.service.warehouse.depositInventoryWithoutBalance('test_return', '', options)
  }
  const result = await f.service.runWithdrawBatches({
    username: 'Alice', storageOwner: owner, deliveryTarget: 'Alice', deliveryToOther: false,
    deliveryMode: 'drop', batches: [[f.allocation]], continueWithDeposit: true,
    msgActor: () => {}, msgTarget: () => {}, trace: null
  })
  assert.equal(residualOptions.ownersByKey.get(f.allocation.itemKey), 'vault-1')
  assert.equal(result.cancelled, false)
  assert.ok(f.recoveryTasks.every(task => task.ownersByKey[0][1] === 'vault-1'))
})

test('disconnect recovery preserves distinct owners and keeps the durable record on partial return', async () => {
  const f = createFixture([10])
  await f.service.warehouse.withdrawAllocations()
  const task = {
    type: 'withdraw', actorUsername: 'Alice', targetUsername: 'Alice', ownerUuid: 'uuid-alice',
    ownerUsername: 'Alice', phase: 'withdraw_return_home', deductionKey: 'batch-1', items: [],
    ownersByKey: [[f.allocation.itemKey, 'vault-1'], ['dirt-key', 'uuid-alice']]
  }
  f.service.db.getRecoveryTask = () => task
  let cleared = false
  f.service.db.clearRecoveryTask = () => { cleared = true }
  let returnedOptions
  f.service.warehouse.depositInventoryWithoutBalance = async (type, message, options) => {
    returnedOptions = options
    return { deposited: [], leftover: [{ ...f.allocation }] }
  }
  await assert.rejects(f.service.recoverPersistedTaskOnSpawn(), /保留归属/)
  assert.equal(returnedOptions.ownersByKey.get(f.allocation.itemKey), 'vault-1')
  assert.equal(returnedOptions.ownersByKey.get('dirt-key'), 'uuid-alice')
  assert.equal(cleared, false)
  assert.deepEqual(f.recoveryTasks.at(-1).ownersByKey, task.ownersByKey)
})

test('residual recovery records delivered items before deposits and retains source owners', async () => {
  const f = createFixture([10])
  await f.service.warehouse.withdrawAllocations()
  const task = {
    type: 'withdraw', actorUsername: 'Alice', targetUsername: 'Alice', ownerUuid: 'uuid-alice',
    ownerUsername: 'Alice', phase: 'withdraw_dropping', deductionKey: 'batch-1',
    items: [{ ...f.allocation, amount: 12 }], ownersByKey: [[f.allocation.itemKey, 'vault-1']]
  }
  f.service.db.getRecoveryTask = () => task
  const events = []
  f.service.recordWithdrawDeduction = (owner, delivered) => events.push(['record', delivered[0].amount])
  const deposit = f.service.warehouse.depositInventoryWithoutBalance
  f.service.warehouse.depositInventoryWithoutBalance = async (...args) => {
    assert.deepEqual(f.recoveryTasks.at(-1).items, [])
    events.push(['deposit', args[2].ownersByKey.get(f.allocation.itemKey)])
    return deposit(...args)
  }
  await f.service.flushResidual()
  assert.deepEqual(events, [['record', 2], ['deposit', 'vault-1']])
})

test('death recovery returns remaining items to persisted source owners', async () => {
  const f = createFixture([10])
  await f.service.warehouse.withdrawAllocations()
  f.service.deathContext = { type: 'withdraw', username: 'Alice', owner: { uuid: 'uuid-alice', username: 'Alice' } }
  f.service.db.getRecoveryTask = () => ({
    type: 'withdraw', ownerUuid: 'uuid-alice', ownerUsername: 'Alice', actorUsername: 'Alice',
    phase: 'withdraw_from_chests', items: [], ownersByKey: [[f.allocation.itemKey, 'vault-1']]
  })
  await f.service.handleRespawn()
  assert.equal(f.depositOptions[0].ownersByKey.get(f.allocation.itemKey), 'vault-1')
  assert.equal(f.recoveryTasks[0].ownersByKey[0][1], 'vault-1')
})

test('repack recovery maps new physical box keys to the repack owner', () => {
  const f = createFixture([10])
  const owners = f.service.withdrawOwnersByKey([], { uuid: 'uuid-alice' }, [[f.allocation.itemKey, 'vault-1']], {
    ownerUuid: 'vault-1', oldBoxItemKey: 'old-box', newBoxItem: { itemKey: 'new-box' }, extractedItems: [f.allocation]
  })
  assert.equal(owners.get('new-box'), 'vault-1')
  assert.equal(owners.get('old-box'), 'vault-1')
})
