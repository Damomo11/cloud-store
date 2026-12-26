const test = require('node:test')
const assert = require('node:assert/strict')
const Vec3 = require('vec3')
const Warehouse = require('../src/warehouse')
const CloudStoreService = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

function fixture () {
  const config = structuredClone(DEFAULT_CONFIG)
  config.commands.home = ''
  config.commands.tpa = ''
  const sent = []
  const uuid = '11111111-2222-3333-8444-555555555555'
  const alex = { id: 1, type: 'player', uuid, username: 'Alex', position: new Vec3(3, 64, 0) }
  const bot = {
    username: 'WarehouseBot',
    entity: { id: 2, position: new Vec3(0, 64, 0) },
    players: { Alex: { uuid, entity: alex } },
    entities: { 1: alex },
    blockAt: () => ({ name: 'barrel' }),
    chat: text => sent.push(text)
  }
  const db = {
    isAdmin: () => true,
    addCommandReply: () => {},
    listChests: () => [{ x: 0, y: 64, z: -1 }]
  }
  const catalog = { fromPrismarineItem: item => ({ itemKey: item.itemKey, itemId: item.itemKey, amount: item.count }) }
  const warehouse = new Warehouse(bot, db, catalog, config)
  const service = new CloudStoreService(bot, db, catalog, warehouse, config)
  service.getPlayer = () => ({ uuid, username: 'Alex' })
  return { bot, alex, db, warehouse, service, sent }
}

test('首次同步以当前位置为原点，现场模式不会发送任何传送命令', async () => {
  const { service, warehouse, bot, db, sent } = fixture()
  const chestList = db.listChests
  db.listChests = () => []
  await warehouse.goHome()
  assert.deepEqual(warehouse.homePosition, bot.entity.position)
  db.listChests = chestList
  await warehouse.goHome({ requireWarehouse: true })
  assert.equal(await service.teleportToPlayer('Alex'), true)
  service.handleMessageString('Alex has requested to teleport to you.', 'system')
  assert.deepEqual(sent, [])
})

test('缺少现场木桶、玩家距离过远或 UUID 无法确认时拒绝现场交付', async () => {
  const { bot, alex, warehouse, service, sent } = fixture()
  alex.position.x = 3.01
  const denied = () => service.teleportToPlayer('Alex', { allowUnverifiedArrival: true })
  assert.equal(await denied(), false)
  alex.position.x = 1
  bot.players.Alex.uuid = '11111111-2222-3333-8444-666666666666'
  assert.equal(await denied(), false)
  bot.players.Alex.uuid = alex.uuid
  bot.blockAt = () => null
  assert.equal(await denied(), false)
  await assert.rejects(warehouse.goHome({ requireWarehouse: true }), /已同步的仓库/)
  assert.equal(sent.length, 3)
  assert.ok(sent.every(command => command.startsWith('/msg Alex ')))
})

test('玩家未到仓库时不开始远程取货，也不将机器人脚下残留记作玩家存入', async () => {
  const { alex, bot, service, warehouse } = fixture()
  alex.position.x = 50
  bot.inventory = { items: () => [] }
  service.getStorageQuota = () => ({ usedSlots: 0, quotaSlots: 20 })
  service.logDepositSession = () => {}
  service.runWithdrawFlow = () => assert.fail('should not pick from storage')
  warehouse.waitForPickupSettle = () => assert.fail('should not collect unverified drops')
  assert.equal((await service.handleWithdraw('Alex', '', null, [{ itemKey: 'stone', amount: 1 }])).status, 'failed_no_withdraw')
  assert.match((await service.handleDeposit('Alex')).reason, /机器人身边/)
  assert.match((await service.handleDeposit('Alex', null, { alreadyAtPlayer: true })).reason, /机器人身边/)
})

test('现场模式逐次丢出前校验距离，玩家离开时停止并只统计已丢出的物品', async () => {
  const { alex, warehouse, bot } = fixture()
  const item = { itemKey: 'stone', slot: 12, count: 64 }
  bot.inventory = { items: () => [item] }
  bot.clickWindow = async (slot, button, mode) => {
    assert.deepEqual([slot, button, mode], [12, 0, 4])
    item.count--
    alex.position.x = 8
  }
  warehouse.lookAtPlayer = async () => {}
  warehouse.waitForInventoryIdle = async () => {}
  warehouse.inventoryCountByItemKey = () => item.count
  const request = [{ itemKey: 'stone', itemId: 'stone', amount: 5 }]
  const result = await warehouse.dropItemsToPlayer('Alex', request)
  assert.equal(result[0].amount, 1)
  assert.equal(item.count, 63)
})

test('瞄准后玩家消失时整组物品不丢出', async () => {
  const { bot, warehouse } = fixture()
  bot.inventory = { items: () => [{ itemKey: 'stone', count: 64, slot: 12 }] }
  warehouse.inventoryCountByItemKey = () => 64
  warehouse.lookAtPlayer = async () => { bot.entities = {} }
  warehouse.waitForInventoryIdle = async () => {}
  warehouse.dropStackFast = async () => assert.fail('should not drop a stack')
  assert.deepEqual(await warehouse.dropItemsToPlayer('Alex', [{ itemKey: 'stone', itemId: 'stone', amount: 64 }]), [])
})
