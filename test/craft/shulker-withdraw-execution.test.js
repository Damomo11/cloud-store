'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Warehouse = require('../../src/warehouse')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { DEFAULT_CONFIG } = require('../../src/config')

const ingot = {
  itemKey: 'iron|plain',
  itemId: 'minecraft:iron_ingot',
  displayName: '铁锭',
  nbtJson: '',
  metaJson: ''
}

const box = {
  itemKey: 'box|iron',
  itemId: 'minecraft:shulker_box',
  displayName: '潜影盒',
  nbtJson: '',
  metaJson: '{}'
}

test('craft batch delegates reserved shulker allocations to the confirmed extraction path', async () => {
  const calls = []
  const warehouse = {
    bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
    homePosition: null,
    db: {
      assertInventoryReservation: (...args) => {
        calls.push({ type: 'reservation', args })
      }
    },
    withdrawFromShulkerBoxes: async allocation => {
      calls.push({ type: 'extract', allocation })
      return {
        withdrawn: [{ ...ingot, amount: 5 }],
        missing: [{ ...ingot, amount: 1 }]
      }
    },
    // 合成批次取料会按当前位置解析木桶落脚点，夹具带上真实方法。
    createContainerGeometryCache: Warehouse.prototype.createContainerGeometryCache,
    containerRouteResolver: Warehouse.prototype.containerRouteResolver,
    mergeItems: Warehouse.prototype.mergeItems
  }

  const result = await Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, [{
    ...ingot,
    amount: 6,
    withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: box.itemKey,
    sourceBoxCount: 1,
    reservationItemKey: box.itemKey,
    reservationAmount: 1,
    ownerUuid: 'alice',
    ownerUsername: 'Alice'
  }], {
    requireServerEvidence: true,
    craftBatch: true,
    operationId: 'craft:test',
    prepareInputs: async () => { calls.push({ type: 'prepare' }) }
  })

  assert.deepEqual(result, {
    withdrawn: [{ ...ingot, amount: 5 }],
    missing: [{ ...ingot, amount: 1 }],
    unlocated: [],
    searchedUnlocatedBarrels: 0
  })
  assert.deepEqual(calls.map(call => call.type), ['reservation', 'extract', 'prepare'])
  assert.deepEqual(calls[0].args, ['craft:test', 'alice', box.itemKey, 1])
  assert.equal(calls[1].allocation.allowSourceFallback, false)
  assert.deepEqual(calls[1].allocation.reservationContext, { reservationId: 'craft:test', sourceBox: true })
})

test('craft batch extraction runs under its own operation context', async () => {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  const db = new StoreDb(':memory:', config)
  const ledger = new CraftLedger(db)
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal', vaultName: '' }
  const remainingBox = { ...box, itemKey: 'box|iron-remaining', metaJson: '{"contents":59}' }
  try {
    db.addBalanceItems(owner.uuid, [{ ...box, amount: 1 }])
    const allocation = {
      ...ingot,
      amount: 5,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: box.itemKey,
      sourceBoxCount: 1,
      reservationItemKey: box.itemKey,
      reservationAmount: 1,
      ownerUuid: owner.uuid,
      ownerUsername: owner.username
    }
    ledger.begin({
      id: 'craft:boxed',
      botId: 'bot-a',
      owner,
      actor: owner.username,
      target: { name: 'piston', quantity: 1 },
      allocations: [allocation],
      data: { held: [], pending: null, stepIndex: 0 }
    })

    const warehouse = {
      botId: 'bot-a',
      bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
      homePosition: null,
      db,
      withdrawFromShulkerBoxes: async request => {
        assert.deepEqual(db.transactionContext.getStore(), {
          craftOperationId: 'craft:boxed',
          botId: 'bot-a'
        })
        db.applyShulkerExtraction(
          owner.uuid,
          box.itemKey,
          remainingBox,
          [{ ...ingot, amount: 5 }],
          owner.username,
          '',
          request.reservationContext
        )
        return {
          withdrawn: [{ ...ingot, amount: 5 }],
          missing: []
        }
      },
      createContainerGeometryCache: Warehouse.prototype.createContainerGeometryCache,
    containerRouteResolver: Warehouse.prototype.containerRouteResolver,
      mergeItems: Warehouse.prototype.mergeItems
    }

    const result = await Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(
      warehouse,
      [allocation],
      { requireServerEvidence: true, craftBatch: true, operationId: 'craft:boxed' }
    )

    assert.deepEqual(result.withdrawn, [{ ...ingot, amount: 5 }])
    assert.deepEqual(
      db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key').all('craft:boxed'),
      [
        { itemKey: remainingBox.itemKey, amount: 1 },
        { itemKey: ingot.itemKey, amount: 5 }
      ]
    )
  } finally {
    db.close()
  }
})

test('craft batch extraction requires the complete source-box reservation', async () => {
  const calls = []
  const warehouse = {
    bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
    homePosition: null,
    db: {
      assertInventoryReservation: (...args) => {
        calls.push(args)
        throw new Error('not enough source boxes')
      }
    },
    withdrawFromShulkerBoxes: async () => {
      throw new Error('physical extraction must not start')
    },
    mergeItems: Warehouse.prototype.mergeItems
  }

  await assert.rejects(
    Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, [{
      ...ingot,
      amount: 10,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: box.itemKey,
      sourceBoxCount: 2,
      reservationItemKey: box.itemKey,
      reservationAmount: 2,
      ownerUuid: 'alice',
      ownerUsername: 'Alice'
    }], {
      requireServerEvidence: true,
      craftBatch: true,
      operationId: 'craft:test'
    }),
    /not enough source boxes/
  )
  assert.deepEqual(calls, [['craft:test', 'alice', box.itemKey, 2]])
})

test('craft batch extraction rejects a reservation for a different source box', async () => {
  const warehouse = {
    bot: { entity: { position: { x: 0, y: 64, z: 0 } } },
    homePosition: null,
    db: {},
    withdrawFromShulkerBoxes: async () => {
      throw new Error('physical extraction must not start')
    },
    mergeItems: Warehouse.prototype.mergeItems
  }

  await assert.rejects(
    Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, [{
      ...ingot,
      amount: 5,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: box.itemKey,
      sourceBoxCount: 1,
      reservationItemKey: 'box|other',
      reservationAmount: 1,
      ownerUuid: 'alice',
      ownerUsername: 'Alice'
    }], {
      requireServerEvidence: true,
      craftBatch: true,
      operationId: 'craft:test'
    }),
    /源盒预留信息/
  )
})


test('craft extraction stops before touching a reserved box when the owner disables quick extraction', async () => {
  const warehouse = {
    db: { isQuickShulkerExtractionEnabled: () => false },
    withdrawFromShulkerBoxes: async () => assert.fail('disabled extraction must not move the source box')
  }
  await assert.rejects(Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, [{
    ...ingot, ownerUuid: 'alice', amount: 5, withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: box.itemKey, sourceBoxCount: 1,
    reservationItemKey: box.itemKey, reservationAmount: 1
  }], { requireServerEvidence: true, operationId: 'craft:disabled' }), /关闭快捷潜影盒取料/)
})

test('an unconfirmed player-menu handoff stops before the next loose withdrawal', async () => {
  let extracted = false
  const warehouse = {
    db: {
      assertInventoryReservation: () => {},
      getItemByKey: () => assert.fail('loose withdrawal must wait for menu confirmation')
    },
    withdrawFromShulkerBoxes: async () => {
      extracted = true
      return { withdrawn: [{ ...ingot, amount: 5 }], missing: [] }
    }
  }
  await assert.rejects(Warehouse.prototype.withdrawCraftBatchAllocationsLocked.call(warehouse, [{
    ...ingot, ownerUuid: 'alice', amount: 5, withdrawMode: 'shulker_extract',
    sourceShulkerItemKey: box.itemKey, sourceBoxCount: 1,
    reservationItemKey: box.itemKey, reservationAmount: 1
  }, { ...ingot, amount: 1 }], {
    requireServerEvidence: true, operationId: 'craft:unconfirmed-menu',
    prepareInputs: async () => { throw new Error('no server menu confirmation') }
  }), /no server menu confirmation/)
  assert.equal(extracted, true)
})
