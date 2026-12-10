'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { installVehicleDismountCompat } = require('../src/vehicleDismountCompat')

function createFixture () {
  const bot = new EventEmitter()
  bot._client = new EventEmitter()
  bot.entity = { id: 7 }
  const cushion = { id: 42, name: 'cushion', passengers: [bot.entity] }
  bot.entity.vehicle = cushion
  bot.vehicle = cushion
  const dismounts = []
  bot.on('dismount', vehicle => dismounts.push(vehicle))
  installVehicleDismountCompat(bot)
  return { bot, cushion, dismounts }
}

test('an empty Set Passengers list clears a stale cushion attachment', () => {
  const { bot, cushion, dismounts } = createFixture()

  bot._client.emit('set_passengers', { entityId: 42, passengers: [] })

  assert.equal(bot.vehicle, null)
  assert.equal(bot.entity.vehicle, null)
  assert.deepEqual(cushion.passengers, [])
  assert.deepEqual(dismounts, [cushion])
})

test('an unrelated vehicle does not clear the current attachment', () => {
  const { bot } = createFixture()

  bot._client.emit('set_passengers', { entityId: 99, passengers: [] })

  assert.equal(bot.vehicle?.id, 42)
  assert.equal(bot.entity.vehicle?.id, 42)
})

test('a passenger list that still contains the bot is left to mineflayer', () => {
  const { bot, dismounts } = createFixture()

  bot._client.emit('set_passengers', { entityId: 42, passengers: [7] })

  assert.equal(bot.vehicle?.id, 42)
  assert.equal(dismounts.length, 0)
})

test('duplicate empty lists emit only one dismount event', () => {
  const { bot, dismounts } = createFixture()

  bot._client.emit('set_passengers', { entityId: 42, passengers: [] })
  bot._client.emit('set_passengers', { entityId: 42, passengers: [] })

  assert.equal(dismounts.length, 1)
})
