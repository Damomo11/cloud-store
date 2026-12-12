'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const Service = require('../../src/service')

test('death respawn settles the interrupted original craft after the old task drains', async () => {
  const service = Object.assign(Object.create(Service.prototype), {
    recoveringFromDeath: false,
    deathContext: { type: 'craft' },
    botId: 'bot-a',
    bot: { health: 20, _craftingExecutor: { isBusy: () => false } },
    db: { hasPendingCraft: () => true },
    taskPool: {
      hasInFlightCraft: () => true,
      waitForCraftDrain: async () => service.events.push({ event: 'drain' }),
      dispatch: () => {}
    },
    events: [],
    getCraftController: () => ({
      isBusy: () => false,
      cancel: () => {},
      settleInterrupted: async () => {
        service.events.push({ event: 'settle' })
        return { status: 'recovered', operationId: 'craft:original' }
      }
    })
  })

  await Service.prototype.handleRespawn.call(service)

  assert.deepEqual(service.events.map(event => event.event), ['drain', 'settle'])
  assert.equal(service.recoveringFromDeath, false)
})
