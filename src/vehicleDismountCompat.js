'use strict'

// mineflayer's set_passengers handler only updates bot.vehicle when the bot id is
// present in the new passenger list. The server removes a rider by sending the
// vehicle with an empty list, so bot.vehicle stays stale and every later action
// believes the bot is still mounted. Treat an empty list for the current vehicle
// as an authoritative dismount and notify the normal mineflayer event consumers.
function installVehicleDismountCompat (bot) {
  if (!bot?._client?.on || !bot.on) return

  bot._client.on('set_passengers', packet => {
    const current = bot.vehicle
    if (!current || bot.entity?.id == null) return

    const vehicleId = Number(packet?.entityId)
    const passengers = Array.isArray(packet?.passengers) ? packet.passengers : []
    const stillAttached = passengers.some(id => Number(id) === Number(bot.entity.id))
    if (stillAttached) return
    if (vehicleId !== -1 && vehicleId !== Number(current.id)) return

    if (Array.isArray(current.passengers)) {
      const index = current.passengers.indexOf(bot.entity)
      if (index !== -1) current.passengers.splice(index, 1)
    }
    if (bot.entity.vehicle === current) bot.entity.vehicle = null
    bot.vehicle = null
    bot.emit('dismount', current)
  })
}

module.exports = { installVehicleDismountCompat }
