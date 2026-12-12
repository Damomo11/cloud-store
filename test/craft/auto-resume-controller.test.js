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

test('three proven unchanged result-slot failures return the inputs and retire the original order', async () => {
  const f = fixture(4)
  try {
    let attempts = 0
    f.controller.executor.execute = async () => {
      attempts++
      throw new Error('unexpected or unconfirmed craft result slot')
    }
    const first = await f.controller.run(f.request)
    const id = first.operationId
    assert.equal(first.status, 'resumable')
    for (let i = 1; i <= 2; i++) {
      assert.equal(f.controller.ledger.get(id).data.rejectedResult.count, i)
      await assert.rejects(f.controller.resume(id), /result slot/)
      assert.equal((await f.controller.recover()).operationId, id)
    }
    await assert.rejects(f.controller.resume(id), err => err.craftSettled && /连续 3 次/.test(err.message))
    assert.equal(attempts, 3)
    assert.equal(f.controller.ledger.get(id).state, 'failed')
    assert.equal(f.stored.get('oak_planks'), 2)
    assert.deepEqual(f.controller.ledger.listCraftReservations(id), [])
  } finally { f.db.close() }
})

for (const stage of ['goHomeIfAway', 'withdrawAllocationsLocked']) {
  test(`the service automatically completes the original order after transient ${stage} failure`, async () => {
    const f = fixture(4, false, false)
    try {
      let attempts = 0
      const original = f.warehouse[stage]
      f.warehouse[stage] = async (...args) => {
        if (++attempts === 1) throw new Error('temporary navigation/withdrawal error')
        return original(...args)
      }
      const notices = []
      const service = { bot: f.bot, catalog: f.catalog, db: f.db, botId: 'owner',
        debugCraft: () => {}, hasResidueOutsideBackpack: () => false,
        getCraftController: () => f.controller, msg: (_user, message) => notices.push(message) }
      const result = await Service.prototype.runCraftCommand.call(service, {
        player: 'Alice', owner: f.request.owner, target: { name: 'stick', quantity: 4 },
        notify: message => notices.push(message)
      })
      assert.equal(result.status, 'complete')
      assert.equal(f.stored.get('stick'), 4)
      assert.equal(f.executions(), 1)
      assert.equal(f.controller.ledger.pending('owner').length, 0)
      assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM craft_operations').get().n, 1)
      assert.ok(notices.some(message => /合成完成/.test(message)))
    } finally { f.db.close() }
  })
}

for (const partial of [false, true]) {
  test(`live craft ${partial ? 'partial conversion' : 'transient failure'} returns the proven original cursor and resumes without duplicate consumption`, async () => {
    const f = fixture(partial ? 8 : 4, partial)
    try {
      const recovered = await f.controller.run(f.request)
      assert.equal(recovered.status, 'resumable')
      const journal = f.controller.ledger.get(recovered.operationId)
      assert.equal(journal.phase, 'ready')
      assert.equal(f.controller.ledger.pending('owner').length, 1)
      assert.equal(journal.data.progress.nextTrigger, partial ? 1 : 0)
      assert.ok(f.controller.ledger.listCraftReservations(journal.id).length)
      const service = { catalog: f.catalog, msg: () => {} }
      const result = await Service.prototype.recoverAndResumeCraft.call(service, f.controller, recovered)
      assert.equal(result.status, 'complete')
      assert.equal(result.operationId, journal.id)
      assert.equal(f.executions(), 2)
      assert.equal(f.stored.get('oak_planks'), 0)
      assert.equal(f.stored.get('stick'), f.request.quantity)
      const key = f.catalog.fromItemIdAmount('minecraft:stick', 1).itemKey
      assert.equal(f.db.getBalance('alice', key), f.request.quantity)
      assert.equal(f.controller.ledger.pending('owner').length, 0)
      assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM craft_operations').get().n, 1)
      assert.equal(f.db.db.prepare('SELECT COUNT(*) n FROM craft_batches').get().n, partial ? 2 : 1)
    } finally { f.db.close() }
  })
}
