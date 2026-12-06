'use strict'

// Only fields intended for the in-game console. Account credentials and
// device authorization details belong exclusively to the account manager.
function fleetStatus (accounts, states, pool, craftRows) {
  const craftByBot = new Map(craftRows.map(row => [row.botId, row]))
  const rows = accounts.map(account => {
    const state = states.get(account.id)
    const service = state?.service
    const bot = state?.bot
    const pos = bot?.entity?.position
    const craft = craftByBot.get(service?.botId || account.botName.toLowerCase())
    const active = service?.active
    const online = Boolean(service?.ready && !service.connectionInvalidated)
    return {
      id: account.id, name: account.botName, minecraftName: online ? bot.username : '',
      enabled: Boolean(account.enabled), online, status: state?.status || (account.enabled ? 'offline' : 'disabled'),
      busy: Boolean(active || craft || service?.recoveringFromDeath || (service && pool.isWorkerDraining(service))),
      task: active?.type || (craft ? 'craft_recovery' : ''), actor: active?.username || craft?.actor || '',
      phase: craft?.phase || active?.phase || '', target: craft?.target || '', quantity: craft?.quantity || 0,
      step: craft ? Number(craft.stepIndex || 0) + 1 : 0, steps: craft?.steps || 0,
      position: online && pos ? [pos.x, pos.y, pos.z].map(Math.floor).join(', ') : '',
      dimension: online ? String(bot.game?.dimension || '') : '',
      stonecutter: online ? bot._stonecutter?.status() || null : null,
      health: online ? Math.round(bot.health ?? 0) : null, food: online ? bot.food : null,
      ping: online ? bot.player?.ping ?? null : null,
      usedSlots: online ? bot.inventory?.items().filter(item => item.slot >= 9 && item.slot <= 44).length : null
    }
  })
  return { ok: true, rows, queued: pool.queue.length, craftCapacity: pool.craftCapacity() }
}

module.exports = { fleetStatus }
