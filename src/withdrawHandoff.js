const { setTimeout: delay } = require('node:timers/promises')

// The drop click alone cannot establish who got an item. Match new item
// entities at the throw position and require that the server names the
// intended recipient as their collector. Missing or ambiguous evidence
// leaves the remainder unconfirmed.
async function confirmDropPickup ({ bot, identify, itemKey, amount, recipientId, timeoutMs, signal, drop }) {
  const origin = bot.entity.position.clone()
  const spawned = new Set()
  const observed = new Map()
  let observedAmount = 0
  let pickedUp = 0
  let failed = false
  const onSpawn = entity => {
    if (entity.position?.distanceTo(origin) <= 2.5 &&
      (entity.name === 'item' || entity.name === 'item_stack')) spawned.add(entity.id)
  }
  const onDrop = entity => {
    if (!spawned.has(entity.id) || observed.has(entity.id)) return
    try {
      const item = entity.getDroppedItem?.()
      if (item && Number.isSafeInteger(item.count) && item.count > 0 && identify(item) === itemKey) {
        observed.set(entity.id, item.count)
        observedAmount += item.count
      }
    } catch {
      // An unreadable item is not evidence of this delivery.
    }
  }
  const onCollect = packet => {
    const remaining = observed.get(packet.collectedEntityId) || 0
    if (!remaining || !Number.isSafeInteger(packet.pickupItemCount) || packet.pickupItemCount <= 0) return
    const count = Math.min(remaining, packet.pickupItemCount)
    observed.set(packet.collectedEntityId, remaining - count)
    if (packet.collectorEntityId === recipientId) pickedUp += count
    else failed = true
  }
  bot.on('entitySpawn', onSpawn)
  bot.on('itemDrop', onDrop)
  bot._client.on('collect', onCollect)
  try {
    signal?.throwIfAborted()
    await drop()
    const deadline = Date.now() + timeoutMs
    while (!failed && observedAmount <= amount && pickedUp < amount && Date.now() < deadline) {
      await delay(50, undefined, { signal })
    }
  } catch {
    failed = true
  } finally {
    bot.off('entitySpawn', onSpawn)
    bot.off('itemDrop', onDrop)
    bot._client.off('collect', onCollect)
  }
  return { pickedUp: observedAmount > amount ? 0 : pickedUp, confirmed: !failed && observedAmount === amount && pickedUp === amount }
}

module.exports = { confirmDropPickup }
