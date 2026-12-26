'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const StoreDb = require('../../src/db')
const CraftLedger = require('../../src/craft/ledger')
const { CraftController } = require('../../src/craft/controller')
const { planToCraftCommand } = require('../../src/craft')
const ItemCatalog = require('../../src/itemCatalog')
const { DEFAULT_CONFIG } = require('../../src/config')

function fixture (filename = ':memory:') {
  const config = structuredClone(DEFAULT_CONFIG)
  config.warehouse.quickShulkerExtractionEnabled = true
  config.server.version = '1.21.11'
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(catalog.mcData)
  const db = new StoreDb(filename, config)
  const ledger = new CraftLedger(db)
  const owner = { uuid: 'alice', username: 'Alice', scope: 'personal', vaultName: '' }
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)

  function item (name, amount = 0, key = `minecraft:${name}|plain`) {
    const data = catalog.mcData.itemsByName[name]
    assert.ok(data, `unknown test item ${name}`)
    return {
      itemKey: key,
      itemId: `minecraft:${name}`,
      displayName: data.displayName || name,
      nbtJson: '',
      metaJson: '',
      amount
    }
  }

  // 格子账下余额跟着实物走：桶里的东西登记在主人名下的格子，取走和放回都从这里记账。
  // 每次按桶里现有的记录改写，重开数据库后也能接着用。
  function store (changes, context = {}) {
    const slots = new Map(db.listChestSlots().filter(row => row.chestId === chest.chestId)
      .map(row => [row.itemKey, { ...db.getItemByKey(row.itemKey), amount: row.amount, slot: row.slot }]))
    for (const item of changes) {
      if (!slots.has(item.itemKey)) {
        const used = new Set([...slots.values()].filter(row => row.amount > 0).map(row => row.slot))
        let slot = 0
        while (used.has(slot)) slot++
        slots.set(item.itemKey, { ...db.getItemByKey(item.itemKey), ...item, slot })
      }
      slots.get(item.itemKey).amount = Number(item.amount || 0)
    }
    return db.replaceChestSlots(chest.chestId, [...slots.values()].filter(row => row.amount > 0),
      { cause: 'deposit', owner: owner.uuid, ...context })
  }

  function addBox (boxKey, contents, { boxes = 1, located = true } = {}) {
    const box = {
      itemKey: boxKey,
      itemId: 'minecraft:shulker_box',
      displayName: '潜影盒',
      nbtJson: '',
      metaJson: '{}',
      amount: boxes
    }
    if (located) store([box])
    else db.addBalanceItems(owner.uuid, [box])
    for (const content of contents) {
      db.upsertItem({ ...content, amount: undefined })
      db.db.prepare(`
        INSERT OR REPLACE INTO shulker_contents
          (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
        VALUES (?, ?, ?, ?, 1)
      `).run(boxKey, content.itemKey, content.itemId, content.amount)
    }
    return box
  }

  return {
    config, catalog, Item, db, ledger, owner, chest, addBox, item, store,
    close () { db.close() }
  }
}

test('available craft stock includes exact contents of located source boxes', () => {
  const f = fixture()
  try {
    const loose = f.item('oak_planks', 3)
    f.db.addBalanceItems(f.owner.uuid, [loose])
    f.addBox('box|planks', [{ ...f.item('oak_planks', 8), itemKey: 'oak|plain' }])
    f.addBox('box|missing-source', [{ ...f.item('oak_planks', 5), itemKey: 'oak|plain' }], { located: false })

    const rows = f.ledger.getCraftAvailableRows(f.owner.uuid)
    assert.deepEqual(rows.filter(row => row.itemId === 'minecraft:oak_planks').map(row => ({
      itemKey: row.itemKey,
      amount: row.amount,
      box: row.sourceShulkerItemKey || null
    })), [
      { itemKey: loose.itemKey, amount: 3, box: null },
      { itemKey: 'oak|plain', amount: 8, box: 'box|planks' }
    ])
  } finally {
    f.close()
  }
})

test('batch allocation consumes loose stock before extracting the shortfall from a shulker', () => {
  const f = fixture()
  try {
    const loose = f.item('oak_planks', 2)
    f.db.addBalanceItems(f.owner.uuid, [loose])
    f.addBox('box|planks', [{ ...loose, amount: 8 }])
    const controller = new CraftController({
      db: f.db, catalog: f.catalog, config: f.config,
      bot: { inventory: { items: () => [] } }, ledger: f.ledger
    })

    const allocations = controller.allocate(
      [{ name: 'oak_planks', quantity: 4 }],
      f.ledger.getCraftAvailableRows(f.owner.uuid)
    )
    assert.deepEqual(allocations.map(row => ({
      itemKey: row.itemKey,
      amount: row.amount,
      box: row.sourceShulkerItemKey || null
    })), [
      { itemKey: loose.itemKey, amount: 2, box: null },
      { itemKey: loose.itemKey, amount: 2, box: 'box|planks' }
    ])
  } finally {
    f.close()
  }
})

test('boxed contents from one source box reserve that physical box once', () => {
  const f = fixture()
  try {
    const planks = f.item('oak_planks', 8, 'oak|plain')
    const iron = f.item('iron_ingot', 4, 'iron|plain')
    f.addBox('box|mixed', [planks, iron])
    const allocations = [
      {
        ...planks,
        amount: 2,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: 'box|mixed',
        sourceShulkerItemId: 'minecraft:shulker_box',
        sourceContainedAmountPerBox: 8,
        sourceBoxCount: 1,
        reservationItemKey: 'box|mixed',
        reservationAmount: 1
      },
      {
        ...iron,
        amount: 1,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: 'box|mixed',
        sourceShulkerItemId: 'minecraft:shulker_box',
        sourceContainedAmountPerBox: 4,
        sourceBoxCount: 1,
        reservationItemKey: 'box|mixed',
        reservationAmount: 1
      }
    ]
    const operation = f.ledger.begin({
      id: 'craft:mixed-source',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: { name: 'stick', quantity: 4 },
      allocations,
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        boxReservations: f.ledger.boxReservations(allocations)
      }
    })

    assert.deepEqual(
      f.db.db.prepare(`SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?`).all(operation.id),
      [{ itemKey: 'box|mixed', amount: 1 }]
    )
    assert.deepEqual(operation.data.boxReservations, [{ itemKey: 'box|mixed', amount: 1 }])
    assert.deepEqual(f.ledger.getReservedCraftRows(operation)
      .map(row => [row.itemId, row.amount, row.sourceShulkerItemKey]).sort(), [
      ['minecraft:iron_ingot', 4, 'box|mixed'],
      ['minecraft:oak_planks', 8, 'box|mixed']
    ])
  } finally {
    f.close()
  }
})

test('confirmed extraction atomically moves a craft reservation to the changed box and material', () => {
  const f = fixture()
  try {
    const planks = f.item('oak_planks', 8, 'oak|plain')
    f.addBox('box|planks', [planks])
    const allocation = {
      ...planks,
      amount: 2,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: 'box|planks',
      sourceShulkerItemId: 'minecraft:shulker_box',
      sourceContainedAmountPerBox: 8,
      sourceBoxCount: 1,
      reservationItemKey: 'box|planks',
      reservationAmount: 1
    }
    f.ledger.begin({
      id: 'craft:atomic-box',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: { name: 'stick', quantity: 4 },
      allocations: [allocation],
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        boxReservations: [{ itemKey: 'box|planks', amount: 1 }]
      }
    })
    const changed = {
      itemKey: 'box|planks-remaining',
      itemId: 'minecraft:shulker_box',
      displayName: '潜影盒',
      nbtJson: '',
      metaJson: '{"remaining":6}',
      amount: 1
    }

    f.db.applyShulkerExtraction(
      f.owner.uuid,
      'box|planks',
      changed,
      [{ ...planks, amount: 2 }],
      f.owner.username,
      '',
      { reservationId: 'craft:atomic-box', sourceBox: true }
    )
    // 余盒放回原格是实物搬运，记到主人名下；旧盒离格由本次拆盒自己解释。
    f.store([{ ...changed, amount: 1 }], { takeKeys: ['box|planks'] })
    f.db.upsertItem({ ...planks, amount: undefined })
    f.db.db.prepare(`
      INSERT OR REPLACE INTO shulker_contents
        (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
      VALUES (?, ?, ?, ?, 1)
    `).run(changed.itemKey, planks.itemKey, planks.itemId, 6)

    const operation = f.ledger.get('craft:atomic-box')
    assert.deepEqual(operation.data.boxReservations, [{ itemKey: changed.itemKey, amount: 1 }])
    assert.deepEqual(
      f.db.db.prepare(`SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ? ORDER BY item_key`).all(operation.id),
      [
        { itemKey: changed.itemKey, amount: 1 },
        { itemKey: planks.itemKey, amount: 2 }
      ]
    )
    assert.deepEqual(f.ledger.getReservedCraftRows(operation)
      .map(row => [row.itemKey, row.amount, row.sourceShulkerItemKey || null]).sort(), [
      [planks.itemKey, 2, null],
      [planks.itemKey, 6, changed.itemKey]
    ])
  } finally {
    f.close()
  }
})

test('a failed source-box journal update rolls back balances and reservations', () => {
  const f = fixture()
  try {
    const planks = f.item('oak_planks', 8)
    f.addBox('box|rollback', [planks])
    f.ledger.begin({
      id: 'craft:rollback-box',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: { name: 'stick', quantity: 4 },
      allocations: [{
        ...planks,
        amount: 2,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: 'box|rollback',
        sourceShulkerItemId: 'minecraft:shulker_box',
        sourceContainedAmountPerBox: 8,
        sourceBoxCount: 1,
        reservationItemKey: 'box|rollback',
        reservationAmount: 1
      }],
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        boxReservations: []
      }
    })
    const changed = {
      itemKey: 'box|rollback-remaining',
      itemId: 'minecraft:shulker_box',
      displayName: '潜影盒',
      nbtJson: '',
      metaJson: '{"remaining":6}',
      amount: 1
    }

    assert.throws(() => f.db.applyShulkerExtraction(
      f.owner.uuid,
      'box|rollback',
      changed,
      [{ ...planks, amount: 2 }],
      f.owner.username,
      '',
      { reservationId: 'craft:rollback-box', sourceBox: true }
    ), /source-box/)
    assert.equal(f.db.getBalance(f.owner.uuid, 'box|rollback'), 1)
    assert.equal(f.db.getBalance(f.owner.uuid, changed.itemKey), 0)
    assert.equal(f.db.getBalance(f.owner.uuid, planks.itemKey), 0)
    assert.deepEqual(
      f.db.db.prepare('SELECT item_key AS itemKey, amount FROM inventory_reservations WHERE reservation_id = ?').all('craft:rollback-box'),
      [{ itemKey: 'box|rollback', amount: 1 }]
    )
  } finally {
    f.close()
  }
})

test('a mixed-content box is consumed by successive input passes using its persisted successor box', async () => {
  const f = fixture()
  try {
    const planks = f.item('oak_planks', 8, 'oak|plain')
    const iron = f.item('iron_ingot', 4, 'iron|plain')
    f.addBox('box|mixed', [planks, iron])
    const allocations = [
      {
        ...planks,
        amount: 1,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: 'box|mixed',
        sourceShulkerItemId: 'minecraft:shulker_box',
        sourceContainedAmountPerBox: 8,
        sourceBoxCount: 1,
        reservationItemKey: 'box|mixed',
        reservationAmount: 1
      },
      {
        ...iron,
        amount: 1,
        withdrawMode: 'shulker_extract',
        sourceShulkerItemKey: 'box|mixed',
        sourceShulkerItemId: 'minecraft:shulker_box',
        sourceContainedAmountPerBox: 4,
        sourceBoxCount: 1,
        reservationItemKey: 'box|mixed',
        reservationAmount: 1
      }
    ]
    const operation = f.ledger.begin({
      id: 'craft:mixed-pass',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: { name: 'piston', quantity: 1 },
      allocations,
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        boxReservations: f.ledger.boxReservations(allocations)
      }
    })
    let inventory = []
    let boxContents = [
      { itemKey: planks.itemKey, itemId: planks.itemId, displayName: planks.displayName, amount: 8 },
      { itemKey: iron.itemKey, itemId: iron.itemId, displayName: iron.displayName, amount: 4 }
    ]
    const bot = {
      inventory: { items: () => inventory, selectedItem: null, slots: [] }
    }
    const calls = []
    const warehouse = {
      withdrawAllocationsLocked: async (values, options) => {
        assert.equal(values.length, 1)
        const source = values[0]
        const call = calls.length + 1
        const changedKey = `box|mixed-${call}`
        boxContents = boxContents.map(row => row.itemId === source.itemId
          ? { ...row, amount: row.amount - source.amount }
          : row).filter(row => row.amount > 0)
        f.db.applyShulkerExtraction(
          f.owner.uuid,
          source.sourceShulkerItemKey,
          {
            itemKey: changedKey,
            itemId: 'minecraft:shulker_box',
            displayName: '潜影盒',
            nbtJson: '',
            metaJson: `{"step":${call}}`,
            amount: 1
          },
          [{ itemKey: source.itemKey, itemId: source.itemId, displayName: source.displayName,
            nbtJson: source.nbtJson, metaJson: source.metaJson, amount: source.amount }],
          f.owner.username,
          '',
          { reservationId: options.operationId, sourceBox: true }
        )
        for (const row of boxContents) {
          f.db.db.prepare(`
            INSERT OR REPLACE INTO shulker_contents
              (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
            VALUES (?, ?, ?, ?, 1)
          `).run(changedKey, row.itemKey, row.itemId, row.amount)
        }
        inventory.push(new f.Item(f.catalog.mcData.itemsByName[source.itemId.replace('minecraft:', '')].id, source.amount))
        calls.push({ source: source.sourceShulkerItemKey, itemId: source.itemId })
        return {
          withdrawn: [{ itemKey: source.itemKey, itemId: source.itemId, amount: source.amount }],
          missing: []
        }
      }
    }
    const controller = new CraftController({
      bot, db: f.db, catalog: f.catalog, config: f.config,
      warehouse, executor: { isBusy: () => false }, botId: 'bot-a', ledger: f.ledger
    })
    const result = await controller.withdrawBatchInputs(operation, {
      result: { name: 'piston', count: 1 },
      inputs: [
        { names: ['oak_planks'], count: 1 },
        { names: ['iron_ingot'], count: 1 }
      ]
    }, 1, () => {})

    assert.deepEqual(calls, [
      { source: 'box|mixed', itemId: 'minecraft:oak_planks' },
      { source: 'box|mixed-1', itemId: 'minecraft:iron_ingot' }
    ])
    assert.deepEqual(result.operation.data.boxReservations, [{ itemKey: 'box|mixed-2', amount: 1 }])
    assert.deepEqual(result.inputs.map(row => row.itemId).sort(), ['minecraft:iron_ingot', 'minecraft:oak_planks'])
  } finally {
    f.close()
  }
})

test('same-id exact variants from one box are extracted through each successor fingerprint', async () => {
  const f = fixture()
  try {
    const planksA = f.item('oak_planks', 4, 'oak|variant-a')
    const planksB = f.item('oak_planks', 4, 'oak|variant-b')
    f.addBox('box|variant-source', [planksA, planksB])
    const boxed = content => ({
      ...content,
      amount: 4,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: 'box|variant-source',
      sourceShulkerItemId: 'minecraft:shulker_box',
      sourceContainedAmountPerBox: 4,
      sourceBoxCount: 1,
      reservationItemKey: 'box|variant-source',
      reservationAmount: 1
    })
    const operation = f.ledger.begin({
      id: 'craft:variant-source',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: { name: 'stick', quantity: 16 },
      allocations: [boxed(planksA), boxed(planksB)],
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        boxReservations: [{ itemKey: 'box|variant-source', amount: 1 }]
      }
    })
    assert.deepEqual(f.ledger.getReservedCraftRows(operation).map(row => ({
      itemKey: row.itemKey,
      amount: row.amount,
      source: row.sourceShulkerItemKey || null,
      mode: row.withdrawMode || null
    })), [
      { itemKey: planksA.itemKey, amount: 4, source: 'box|variant-source', mode: 'shulker_extract' },
      { itemKey: planksB.itemKey, amount: 4, source: 'box|variant-source', mode: 'shulker_extract' }
    ])
    let inventory = []
    let remainingContents = [planksA, planksB]
    const calls = []
    const warehouse = {
      withdrawAllocationsLocked: async (values, options) => {
        assert.equal(values.length, 1)
        const source = values[0]
        assert.equal(source.ownerUuid, f.owner.uuid)
        assert.ok(source.sourceShulkerItemKey, JSON.stringify(source))
        assert.ok(source.amount > 0)
        assert.ok(options.operationId)
        const call = calls.length + 1
        const changedKey = `box|variant-source-${call}`
        remainingContents = remainingContents
          .map(row => row.itemKey === source.itemKey ? { ...row, amount: row.amount - source.amount } : row)
          .filter(row => row.amount > 0)
        f.db.applyShulkerExtraction(
          f.owner.uuid,
          source.sourceShulkerItemKey,
          {
            itemKey: changedKey,
            itemId: 'minecraft:shulker_box',
            displayName: '潜影盒',
            nbtJson: '',
            metaJson: `{"step":${call}}`,
            amount: 1
          },
          [{ ...source, amount: source.amount }],
          f.owner.username,
          '',
          { reservationId: options.operationId, sourceBox: true }
        )
        f.db.db.prepare(`DELETE FROM shulker_contents WHERE shulker_item_key = ?`).run(changedKey)
        for (const row of remainingContents) {
          f.db.db.prepare(`
            INSERT INTO shulker_contents
              (shulker_item_key, contained_item_key, contained_item_id, amount, slot_count)
            VALUES (?, ?, ?, ?, 1)
          `).run(changedKey, row.itemKey, row.itemId, row.amount)
        }
        inventory.push({ itemKey: source.itemKey, itemId: source.itemId, amount: source.amount })
        calls.push({ source: source.sourceShulkerItemKey, itemKey: source.itemKey })
        return {
          withdrawn: [{ ...source, amount: source.amount }],
          missing: []
        }
      }
    }
    const controller = new CraftController({
      bot: { inventory: { items: () => [], selectedItem: null, slots: [] } },
      db: f.db,
      catalog: f.catalog,
      config: f.config,
      warehouse,
      executor: { isBusy: () => false },
      botId: 'bot-a',
      ledger: f.ledger
    })
    controller.inventory = () => inventory
    assert.deepEqual(controller.unusedReservedRows(operation).map(row => ({
      itemKey: row.itemKey,
      source: row.sourceShulkerItemKey || null
    })), [
      { itemKey: planksA.itemKey, source: 'box|variant-source' },
      { itemKey: planksB.itemKey, source: 'box|variant-source' }
    ])
    assert.deepEqual(controller.allocate(
      [{ name: 'oak_planks', quantity: 8 }],
      controller.unusedReservedRows(operation)
    ).map(row => [row.itemKey, row.sourceShulkerItemKey || null]), [
      [planksA.itemKey, 'box|variant-source'],
      [planksB.itemKey, 'box|variant-source']
    ])

    const result = await controller.withdrawBatchInputs(operation, {
      result: { name: 'stick', count: 4 },
      inputs: [{ names: ['oak_planks'], count: 8 }]
    }, 1, () => {})

    assert.deepEqual(calls, [
      { source: 'box|variant-source', itemKey: planksA.itemKey },
      { source: 'box|variant-source-1', itemKey: planksB.itemKey }
    ])
    assert.deepEqual(result.inputs.map(row => [row.itemKey, row.amount]).sort(), [
      [planksA.itemKey, 4],
      [planksB.itemKey, 4]
    ])
  } finally {
    f.close()
  }
})

test('a persisted craft resume uses recovered reserved material without re-extracting the old box', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'craft-box-resume-'))
  const filename = path.join(directory, 'store.sqlite')
  let f = fixture(filename)
  try {
    const planks = { ...f.catalog.fromItemIdAmount('minecraft:oak_planks', 8) }
    const stick = { ...f.catalog.fromItemIdAmount('minecraft:stick', 4) }
    f.addBox('box|planks', [planks])
    const planned = planToCraftCommand({
      item: 'stick', quantity: 4, available: { oak_planks: 2 },
      config: f.config, forceCraft: true, bot: { registry: f.catalog.mcData }
    })
    assert.equal(planned.ok, true)
    const sourceAllocation = {
      ...planks,
      amount: 2,
      withdrawMode: 'shulker_extract',
      sourceShulkerItemKey: 'box|planks',
      sourceShulkerItemId: 'minecraft:shulker_box',
      sourceContainedAmountPerBox: 8,
      sourceBoxCount: 1,
      reservationItemKey: 'box|planks',
      reservationAmount: 1
    }
    f.ledger.begin({
      id: 'craft:resume-box',
      botId: 'bot-a',
      owner: f.owner,
      actor: f.owner.username,
      target: planned.command.target,
      allocations: [sourceAllocation],
      data: {
        held: [], pending: null, stepIndex: 0,
        progress: { stepIndex: 0, nextTrigger: 0 },
        plan: planned.command,
        boxReservations: [{ itemKey: 'box|planks', amount: 1 }]
      }
    })
    const changed = {
      itemKey: 'box|planks-resume',
      itemId: 'minecraft:shulker_box',
      displayName: '潜影盒',
      nbtJson: '',
      metaJson: '{"remaining":6}',
      amount: 1
    }
    f.db.applyShulkerExtraction(
      f.owner.uuid,
      'box|planks',
      changed,
      [{ ...planks, amount: 2 }],
      f.owner.username,
      '',
      { reservationId: 'craft:resume-box', sourceBox: true }
    )
    // 余盒放回原格、拆出的原料回库暂存，都是实物搬运，记到主人名下。
    f.store([{ ...changed, amount: 1 }], { takeKeys: ['box|planks'] })
    f.store([{ ...planks, amount: 2 }])
    const interrupted = f.ledger.get('craft:resume-box')
    f.ledger.checkpoint(interrupted.id, 'ready', {
      ...interrupted.data,
      held: [], pending: null,
      physicalTotals: CraftController.prototype.physicalTotals.call({
        db: f.db, catalog: f.catalog, inventory: () => []
      })
    })
    f.close()

    f = fixture(filename)
    let inventory = []
    const bot = {
      username: 'CraftBot',
      registry: f.catalog.mcData,
      inventory: { items: () => inventory, selectedItem: null, slots: [] }
    }
    const boxExtractions = []
    const warehouse = {
      withWarehouseLock: fn => fn(),
      goHomeIfAway: async () => {},
      withdrawAllocationsLocked: async allocations => {
        assert.equal(allocations.some(row => row.withdrawMode === 'shulker_extract'), false)
        const loose = allocations.find(row => row.itemKey === planks.itemKey)
        assert.equal(loose.amount, 2)
        f.store([{ ...planks, amount: 0 }], { cause: 'craft', takeKeys: [planks.itemKey] })
        inventory = [new f.Item(f.catalog.mcData.itemsByName.oak_planks.id, 2)]
        return {
          withdrawn: [{ ...planks, amount: 2 }],
          missing: []
        }
      },
      depositAllPossible: async options => {
        const deposited = f.catalog.aggregatePrismarineItems(inventory)
        f.store([{ ...stick, amount: 4 }], { cause: 'return' })
        inventory = []
        return { deposited, stopReason: '' }
      },
      withdrawFromShulkerBoxes: async allocation => {
        boxExtractions.push(allocation.sourceShulkerItemKey)
        throw new Error('resume must not reopen the source box')
      }
    }
    const executor = {
      execute: async () => {
        const before = f.catalog.aggregatePrismarineItems(inventory)
        inventory = [new f.Item(f.catalog.mcData.itemsByName.stick.id, 4)]
        const after = f.catalog.aggregatePrismarineItems(inventory)
        return { before, after, consumed: before, produced: after }
      },
      preview: () => ({
        expectedConsumed: [{ ...planks, amount: 2 }],
        expectedProduced: [{ ...stick, amount: 4 }]
      }),
      cancel: () => {},
      isBusy: () => false
    }
    const controller = new CraftController({
      bot, db: f.db, catalog: f.catalog, config: f.config,
      warehouse, executor, botId: 'bot-a', ledger: f.ledger
    })

    const result = await controller.resume('craft:resume-box')

    assert.equal(result.status, 'complete')
    assert.deepEqual(boxExtractions, [])
    assert.equal(f.db.getBalance(f.owner.uuid, stick.itemKey), 4)
    assert.equal(f.db.getBalance(f.owner.uuid, changed.itemKey), 1)
    assert.deepEqual(f.ledger.listCraftReservations('craft:resume-box'), [])
  } finally {
    try { f.close() } catch {}
    fs.rmSync(directory, { recursive: true, force: true })
  }
})

test('controller plans and completes a recipe from material available only inside a shulker', async () => {
  const f = fixture()
  try {
    const planks = { ...f.catalog.fromItemIdAmount('minecraft:oak_planks', 8) }
    const stick = { ...f.catalog.fromItemIdAmount('minecraft:stick', 4) }
    f.addBox('box|planks', [planks])
    let inventory = []
    const bot = Object.assign(new EventEmitter(), {
      username: 'CraftBot',
      registry: f.catalog.mcData,
      inventory: {
        items: () => inventory,
        selectedItem: null,
        slots: Array(46).fill(null)
      }
    })
    const sourceKeys = []
    const warehouse = {
      withWarehouseLock: fn => fn(),
      goHomeIfAway: async () => {},
      withdrawAllocationsLocked: async (allocations, options) => {
        const source = allocations.find(row => row.withdrawMode === 'shulker_extract')
        assert.ok(source)
        sourceKeys.push(source.sourceShulkerItemKey)
        const changed = {
          itemKey: 'box|planks-empty',
          itemId: 'minecraft:shulker_box',
          displayName: '潜影盒',
          nbtJson: '',
          metaJson: '{"empty":true}',
          amount: 1
        }
        f.db.applyShulkerExtraction(
          f.owner.uuid,
          source.sourceShulkerItemKey,
          changed,
          [{ ...planks, amount: source.amount }],
          f.owner.username,
          '',
          { reservationId: options.operationId, sourceBox: true }
        )
        // 拆空的盒子放回原格是实物搬运，记到主人名下；拆出的原料在机器人手上，没有余额。
        f.store([changed], { takeKeys: [source.sourceShulkerItemKey] })
        inventory = [new f.Item(f.catalog.mcData.itemsByName.oak_planks.id, source.amount)]
        return {
          withdrawn: [{ ...planks, amount: source.amount }],
          missing: []
        }
      },
      depositAllPossible: async options => {
        const deposited = f.catalog.aggregatePrismarineItems(inventory)
        // 回库落地的东西记在合成主人名下。
        f.store(inventory.map(value => ({ ...f.catalog.fromPrismarineItem(value), amount: value.count })), { cause: 'return' })
        inventory = []
        return { deposited, stopReason: '' }
      }
    }
    const executor = {
      execute: async ({ step, triggers }) => {
        const before = f.catalog.aggregatePrismarineItems(inventory)
        inventory = [new f.Item(f.catalog.mcData.itemsByName[step.result.name].id, step.result.count * triggers)]
        const after = f.catalog.aggregatePrismarineItems(inventory)
        return { before, after, consumed: before, produced: after }
      },
      preview: () => ({
        expectedConsumed: f.catalog.aggregatePrismarineItems(inventory),
        expectedProduced: [stick]
      }),
      cancel: () => {},
      isBusy: () => false
    }
    const controller = new CraftController({
      bot, db: f.db, catalog: f.catalog, config: f.config,
      warehouse, executor, botId: 'bot-a', ledger: f.ledger
    })

    const result = await controller.run({
      actor: f.owner.username,
      owner: f.owner,
      item: 'stick',
      quantity: 4
    })

    assert.equal(result.status, 'complete')
    assert.deepEqual(sourceKeys, ['box|planks'])
    assert.equal(f.db.getBalance(f.owner.uuid, planks.itemKey), 0)
    assert.equal(f.db.getBalance(f.owner.uuid, stick.itemKey), 4)
    assert.deepEqual(f.ledger.listCraftReservations(result.operationId), [])
  } finally {
    f.close()
  }
})

test('located spruce plank supply counts only this owner’s matching shells after reservations', t => {
  const f = fixture()
  t.after(() => f.close())
  const planks = f.item('spruce_planks', 8)
  const box = f.addBox('identical-shell', [planks], { boxes: 2 })
  f.db.transferSlots('alice', 'bob', box.itemKey, { slots: [{ chestId: f.chest.chestId, slot: 0 }] })
  f.db.adjustUnlocated('alice', box.itemKey, 1)
  const supply = (owner, locatedOnly) => [
    f.db.getOwnerShulkersContainingItemId(owner, planks.itemId, { locatedOnly })[0]?.totalContainedAmount || 0,
    f.db.getOwnerShulkersContainingItemKey(owner, planks.itemKey, { locatedOnly })[0]?.totalContainedAmount || 0
  ]
  const craft = owner => f.db.getCraftAvailableRows(owner).find(row => row.itemKey === planks.itemKey)?.amount || 0
  assert.deepEqual(supply('alice', true), [0, 0])
  assert.deepEqual(supply('alice', false), [8, 8])
  assert.equal(craft('alice'), 0)
  assert.deepEqual(supply('bob', true), [16, 16])
  f.db.adjustUnlocated('bob', box.itemKey, 1)
  f.db.reserveInventory('ordinary', [{ ownerUuid: 'bob', itemKey: box.itemKey, amount: 1 }])
  assert.deepEqual(supply('bob', true), [8, 8])
  assert.equal(craft('bob'), 8)
  f.db.setQuickShulkerExtractionEnabled('bob', false)
  assert.equal(craft('bob'), 0)
})
