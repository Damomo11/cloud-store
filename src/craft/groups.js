'use strict'

const { randomUUID } = require('node:crypto')
const { itemLabel, localizeCraftMessage } = require('./messages')

function splitQuantities (quantity, yieldCount, workers, threshold) {
  if (quantity < threshold || workers < 2) return []
  const units = Math.ceil(quantity / yieldCount)
  const pieces = Math.min(workers, units, Math.ceil(quantity / 64))
  if (pieces < 2) return []
  const base = Math.floor(units / pieces)
  const quantities = Array.from({ length: pieces }, (_, i) => (base + Number(i < units % pieces)) * yieldCount)
  quantities[pieces - 1] -= units * yieldCount - quantity
  return quantities
}

function createGroup (service, request, original) {
  const pool = service.taskPool
  if (!pool?.scheduledCraftParts) return null
  const workers = pool.craftLimit()
  const { name, quantity } = request.target
  const final = original.command.craftSteps.at(-1)
  const threshold = Math.max(2, Number(service.config.craft?.parallelThreshold) || 128)
  const parts = splitQuantities(quantity, final.result.count, workers, threshold)
  if (!parts.length) return null
  const controller = service.getCraftController()
  controller.checkQuota(request.owner, original.plan)
  const ledger = controller.ledger
  const sql = ledger.db.db
  const groupId = 'craft-group:' + randomUUID()
  // Material packed in a single box or a productive seed can be indivisible.
  // Trial reservations roll back together before trying fewer workers.
  for (let count = parts.length; count >= 2; count--) {
    const quantities = splitQuantities(quantity, final.result.count, count, threshold)
    const cannotSplit = new Error('分单原料不足')
    try {
      ledger.transaction(() => {
        sql.prepare('INSERT INTO craft_groups(id, actor, receiver, owner_json, item, quantity) VALUES(?,?,?,?,?,?)')
          .run(groupId, request.player, service.botId, JSON.stringify(request.owner), name, quantity)
        for (const amount of quantities) {
          const planned = require('./index').planToCraftCommand({ item: name, quantity: amount,
            available: controller.availableStock(request.owner.uuid), config: service.config, bot: service.bot,
            forceCraft: true, allowMixedPlanks: true })
          if (!planned.ok) throw cannotSplit
          const allocations = controller.allocate(planned.plan.inventoryUses, controller.availableItems(request.owner.uuid))
          const id = 'craft:' + randomUUID()
          ledger.reserveRaw(id, request.owner.uuid, allocations)
          sql.prepare('INSERT INTO craft_parts(id, group_id, command_json, allocations_json) VALUES(?,?,?,?)')
            .run(id, groupId, JSON.stringify(planned.command), JSON.stringify(allocations))
        }
      })
      return { groupId, count }
    } catch (error) {
      if (error !== cannotSplit) throw error
    }
  }
  return null
}

function failQueuedPart (store, id, message) {
  store.transaction(() => {
    const row = store.db.prepare("UPDATE craft_parts SET state = 'failed', message = ? WHERE id = ? AND state = 'queued'").run(message, id)
    if (row.changes) store.releaseInventoryReservation(id)
  })
}

function reportGroups (service) {
  const sql = service.db.db
  const ledger = service.craftLedger()
  // Settle and release stock even when the original reply bot is offline.
  for (const group of sql.prepare(`SELECT * FROM craft_groups g WHERE settled=0 AND NOT EXISTS
    (SELECT 1 FROM craft_parts p WHERE p.group_id=g.id AND p.state IN ('queued','running'))`).all()) {
    service.db.transaction(() => {
      const reserved = sql.prepare(`SELECT r.item_key AS key, SUM(r.amount) AS amount FROM inventory_reservations r
        JOIN craft_parts p ON r.reservation_id=p.id WHERE p.group_id=? GROUP BY r.item_key`).all(group.id)
      sql.prepare('DELETE FROM inventory_reservations WHERE reservation_id IN (SELECT id FROM craft_parts WHERE group_id=?)').run(group.id)
      const owner = JSON.parse(group.owner_json).uuid
      const available = reserved.reduce((sum, row) => sum + Math.min(row.amount, ledger.deliverableStock(owner, row.key)), 0)
      sql.prepare('UPDATE craft_groups SET settled=1, deliverable=? WHERE id=?').run(available, group.id)
    })
  }
  const groups = sql.prepare(`SELECT g.*, SUM(p.produced) AS produced, SUM(p.state='failed') AS failed,
    MAX(p.message) AS message FROM craft_groups g JOIN craft_parts p ON p.group_id=g.id
    WHERE g.settled=1 AND g.announced=0 AND g.receiver=? GROUP BY g.id`).all(service.botId)
  for (const group of groups) {
    const label = itemLabel(service.catalog, group.item) + ' ×' + group.quantity
    const detail = group.message ? localizeCraftMessage(service.catalog, group.message) : ''
    const notice = group.failed || group.deliverable < group.quantity
      ? '合成失败：' + label + '，分单已结束，已核实可交付 ' + group.deliverable + '。' + detail
      : '合成完成：' + label + '，所有分单均已回原云仓并记账。本单实际新增 ' + group.produced + '。'
    service.msg(group.actor, notice)
    sql.prepare('UPDATE craft_groups SET announced=1 WHERE id=?').run(group.id)
  }
}

function dispatchGroups (service) {
  const pool = service.taskPool
  if (!service.db?.db || !pool?.scheduledCraftParts || !service.ready || service.connectionInvalidated || pool.fused || pool.reloadStopping) return
  service.craftLedger()
  reportGroups(service)
  const sql = service.db.db
  const rows = sql.prepare(`SELECT p.id, g.actor, g.owner_json, p.command_json, p.allocations_json
    FROM craft_parts p JOIN craft_groups g ON g.id = p.group_id WHERE p.state = 'queued' ORDER BY p.rowid`).all()
  for (const row of rows) {
    if (pool.scheduledCraftParts.has(row.id)) continue
    const command = JSON.parse(row.command_json)
    const part = { id: row.id, command, allocations: JSON.parse(row.allocations_json) }
    pool.scheduledCraftParts.add(row.id)
    service.enqueueTask(row.actor, 'craft', worker => worker.runCraftCommand({ player: row.actor, owner: JSON.parse(row.owner_json),
      target: command.target, part, notify: () => {} }), { silent: true, rejectOnError: true,
      onCancelled: reason => { if (reason !== 'hot-reload') failQueuedPart(service.db, row.id, String(reason)) }
    }).catch(error => {
      // The controller settles started parts. An interruption before the journal exists must settle the queued part here.
      if (!pool.reloadStopping) failQueuedPart(service.db, row.id, localizeCraftMessage(service.catalog, error))
    }).finally(() => {
      pool.scheduledCraftParts.delete(row.id)
      if (service.ready && !service.connectionInvalidated) reportGroups(service)
    })
  }
}

module.exports = { splitQuantities, createGroup, dispatchGroups, reportGroups }
