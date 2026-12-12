'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const StoreDb = require('../../src/db')
const ItemCatalog = require('../../src/itemCatalog')
const Service = require('../../src/service')
const { CraftController } = require('../../src/craft/controller')
const { DEFAULT_CONFIG } = require('../../src/config')
const { attachRecoverySnapshots } = require('./recovery-snapshot-fixture')

function fixture (quantity, partial = false, failFirstExecution = true) {
  const config = structuredClone(DEFAULT_CONFIG)
  const catalog = new ItemCatalog(config.server.version, {}, {})
  const Item = require('prismarine-item')(catalog.mcData)
  const make = (name, count) => new Item(catalog.mcData.itemsByName[name].id, count)
  const db = new StoreDb(':memory:', config)
  const chest = { chestId: '0,64,0', x: 0, y: 64, z: 0, blockName: 'barrel' }
  db.upsertChest(chest)
  const stored = new Map([['oak_planks', quantity / 2]])
  let held = []
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.username = 'CraftBot'
  bot.inventory = { items: () => held, selectedItem: null, slots: [] }
  const refresh = () => db.replaceChestSlots(chest.chestId, [...stored]
    .filter(([, count]) => count > 0)
    .map(([name, count], slot) => ({ ...catalog.fromPrismarineItem(make(name, count)), slot })),
  { owner: 'alice', cause: 'craft' })
  refresh()
  let deposits = 0
  const warehouse = {
    withWarehouseLock: fn => fn(), goHomeIfAway: async () => {},
    withdrawAllocationsLocked: async rows => {
      const withdrawn = []
      for (const row of rows) {
        const name = row.itemId.split(':')[1]
        assert.ok(stored.get(name) >= row.amount)
        stored.set(name, stored.get(name) - row.amount)
        held.push(make(name, row.amount))
        withdrawn.push(row)
      }
      refresh()
      return { withdrawn, missing: [] }
    },
    depositAllPossible: async () => {
      deposits++
      const deposited = catalog.aggregatePrismarineItems(held)
      for (const item of held) stored.set(item.name, (stored.get(item.name) || 0) + item.count)
      held = []
      refresh()
      return { deposited, stopReason: '' }
    },
    refreshChestSnapshot: refresh
  }
  attachRecoverySnapshots(warehouse, bot, catalog, () => [...stored]
    .filter(([, count]) => count > 0).map(([name, count]) => make(name, count)))
  let executions = 0
  const executor = {
    isBusy: () => false, cancel: () => {},
    preview: (_step, triggers) => ({
      expectedConsumed: catalog.aggregatePrismarineItems([make('oak_planks', 2 * triggers)]),
      expectedProduced: catalog.aggregatePrismarineItems([make('stick', 4 * triggers)])
    }),
    execute: async ({ triggers }) => {
      executions++
      const before = catalog.aggregatePrismarineItems(held)
      if (executions === 1 && failFirstExecution && !partial) throw new Error('temporary craft window failure')
      const done = executions === 1 && partial ? 1 : triggers
      const planks = held.filter(item => item.name === 'oak_planks').reduce((sum, item) => sum + item.count, 0)
      held = [make('oak_planks', planks - 2 * done), make('stick', 4 * done)].filter(item => item.count > 0)
      const after = catalog.aggregatePrismarineItems(held)
      const consumed = catalog.aggregatePrismarineItems([make('oak_planks', 2 * done)])
      const produced = catalog.aggregatePrismarineItems([make('stick', 4 * done)])
      if (executions === 1 && partial) throw Object.assign(new Error('partial craft window failure'), { partial: true, before, after, consumed, produced })
      return { before, after, consumed, produced }
    }
  }
  const controller = new CraftController({ bot, db, catalog, config, warehouse, executor, botId: 'owner' })
  return { db, bot, catalog, controller, stored, warehouse, deposits: () => deposits, executions: () => executions,
    request: { actor: 'Alice', owner: { uuid: 'alice', username: 'Alice', scope: 'personal' }, item: 'stick', quantity } }
}

for (const stage of ['goHomeIfAway', 'withdrawAllocationsLocked']) {
  test('interrupted ' + stage + ' fails the original order and a new order can run', async () => {
    const f = fixture(4, false, false)
    try {
      const original = f.warehouse[stage]
      let attempts = 0
      f.warehouse[stage] = async (...args) => {
        if (++attempts === 1) throw new Error('temporary navigation/withdrawal error')
        return original(...args)
      }
      const service = { bot: f.bot, catalog: f.catalog, db: f.db, botId: 'owner',
        debugCraft: () => {}, hasResidueOutsideBackpack: () => false,
        getCraftController: () => f.controller, msg: () => {} }
      const command = { player: 'Alice', owner: f.request.owner, target: { name: 'stick', quantity: 4 } }
      await assert.rejects(Service.prototype.runCraftCommand.call(service, command), /temporary navigation/)
      assert.equal(f.controller.ledger.pending('owner').length, 0)
      assert.equal(f.executions(), 0)
      const result = await Service.prototype.runCraftCommand.call(service, command)
      assert.equal(result.status, 'complete')
      assert.equal(f.stored.get('stick'), 4)
      assert.equal(f.executions(), 1)
    } finally { f.db.close() }
  })
}

for (const partial of [false, true]) {
  test((partial ? 'partially completed' : 'unchanged') + ' interrupted craft is reckoned once and fails', async () => {
    const f = fixture(partial ? 8 : 4, partial)
    try {
      await assert.rejects(f.controller.run(f.request, { settleOnInterruption: true }), /craft window failure/)
      const order = f.db.db.prepare('SELECT id, state FROM craft_operations').get()
      assert.equal(order.state, 'failed')
      assert.equal(f.controller.ledger.pending('owner').length, 0)
      assert.deepEqual(f.controller.ledger.listCraftReservations(order.id), [])
      assert.equal(f.executions(), 1)
      assert.equal(f.stored.get('oak_planks'), 2)
      assert.equal(f.stored.get('stick') || 0, partial ? 4 : 0)
      const key = f.catalog.fromItemIdAmount('minecraft:stick', 1).itemKey
      assert.equal(f.db.getBalance('alice', key), partial ? 4 : 0)
      assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM craft_batches').get().n, partial ? 1 : 0)
    } finally { f.db.close() }
  })
}

test('an unconfirmed container snapshot leaves evidence and releases the scheduled bot', async () => {
  const f = fixture(4)
  try {
    f.controller.recover = async () => { throw new Error('missing confirmed container snapshot') }
    await assert.rejects(f.controller.run(f.request, { settleOnInterruption: true }), /missing confirmed container snapshot/)
    const row = f.db.db.prepare('SELECT id, state, message FROM craft_operations').get()
    assert.equal(row.state, 'failed')
    assert.match(row.message, /missing confirmed container snapshot/)
    assert.equal(f.controller.ledger.get(row.id).data.held.length, 1)
    assert.deepEqual(f.controller.ledger.listCraftReservations(row.id), [])
    assert.equal(f.db.hasPendingCraft('owner'), false)
    assert.equal(f.executions(), 1)
  } finally { f.db.close() }
})
