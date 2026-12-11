'use strict'

const crypto = require('node:crypto')

function roundedCoordinate (value) {
  const number = Number(value)
  if (!Number.isFinite(number)) throw new TypeError('cushion coordinate must be finite')
  return (Math.round(number * 100) / 100).toFixed(2)
}

function cushionLeaseKey (dimension, position) {
  const scope = String(dimension || 'unknown')
  return `${scope}|${roundedCoordinate(position.x)}|${roundedCoordinate(position.y)}|${roundedCoordinate(position.z)}`
}

function normalizedOwnerId (ownerId) {
  const owner = String(ownerId || '').trim().toLowerCase()
  if (!owner) throw new TypeError('cushion lease owner is required')
  return owner
}

class CushionLeaseRegistry {
  constructor ({ ttlMs = 5000, now = Date.now } = {}) {
    const configuredTtl = Number(ttlMs)
    this.ttlMs = Number.isFinite(configuredTtl)
      ? Math.min(60000, Math.max(1, configuredTtl))
      : 5000
    this.now = now
    this.leases = new Map()
    this.waiters = new Map()
    this.ownerWaits = new Map()
  }

  prune () {
    const now = this.now()
    let removed = 0
    for (const [key, lease] of this.leases) {
      if (lease.sticky || lease.expiresAt > now) continue
      this.leases.delete(key)
      removed++
      this.grantNext(key)
    }
    return removed
  }

  createLease ({ ownerId, key, dimension, x, y, z, sticky }) {
    return {
      id: crypto.randomUUID(),
      ownerId,
      key,
      dimension: String(dimension || 'unknown'),
      x: Number(x),
      y: Number(y),
      z: Number(z),
      sticky: Boolean(sticky),
      expiresAt: this.now() + this.ttlMs
    }
  }

  tryAcquire ({ ownerId, dimension, x, y, z, sticky = false }) {
    this.prune()
    const key = cushionLeaseKey(dimension, { x, y, z })
    const owner = normalizedOwnerId(ownerId)
    const current = this.leases.get(key)
    if (current) {
      if (current.ownerId !== owner) return null
      current.expiresAt = this.now() + this.ttlMs
      if (sticky) current.sticky = true
      return current
    }
    if (this.waiters.get(key)?.length) return null

    const lease = this.createLease({
      ownerId: owner,
      key,
      dimension,
      x,
      y,
      z,
      sticky
    })
    this.leases.set(key, lease)
    return lease
  }

  acquire ({ ownerId, dimension, x, y, z, signal = null }) {
    this.prune()
    const key = cushionLeaseKey(dimension, { x, y, z })
    const owner = normalizedOwnerId(ownerId)
    if (signal?.aborted) return Promise.resolve(null)

    const current = this.leases.get(key)
    if (current) {
      if (current.ownerId !== owner) {
        if (this.wouldDeadlock(owner, key)) {
          const error = new Error('cushion lease wait would deadlock')
          error.code = 'CUSHION_LEASE_DEADLOCK'
          return Promise.reject(error)
        }
        return this.enqueue({
          ownerId: owner,
          key,
          dimension,
          x,
          y,
          z,
          signal
        })
      }
      this.renew(current)
      return Promise.resolve(current)
    }

    if (!this.waiters.get(key)?.length) {
      const lease = this.createLease({
        ownerId: owner,
        key,
        dimension,
        x,
        y,
        z,
        sticky: true
      })
      this.leases.set(key, lease)
      return Promise.resolve(lease)
    }

    return this.enqueue({
      ownerId: owner,
      key,
      dimension,
      x,
      y,
      z,
      signal
    })
  }

  enqueue ({ ownerId, key, dimension, x, y, z, signal }) {
    return new Promise(resolve => {
      const entry = {
        ownerId,
        key,
        dimension,
        x,
        y,
        z,
        signal,
        resolve,
        settled: false
      }
      const queue = this.waiters.get(key) || []
      queue.push(entry)
      this.waiters.set(key, queue)
      const ownerQueue = this.ownerWaits.get(ownerId) || new Set()
      ownerQueue.add(entry)
      this.ownerWaits.set(ownerId, ownerQueue)
      entry.onAbort = () => this.finishWaiter(entry, null)
      signal?.addEventListener?.('abort', entry.onAbort, { once: true })
    })
  }

  finishWaiter (entry, lease) {
    if (!entry || entry.settled) return false
    entry.settled = true
    entry.signal?.removeEventListener?.('abort', entry.onAbort)

    const queue = this.waiters.get(entry.key)
    if (queue) {
      const index = queue.indexOf(entry)
      if (index >= 0) queue.splice(index, 1)
      if (!queue.length) this.waiters.delete(entry.key)
    }
    const ownerQueue = this.ownerWaits.get(entry.ownerId)
    if (ownerQueue) {
      ownerQueue.delete(entry)
      if (!ownerQueue.size) this.ownerWaits.delete(entry.ownerId)
    }
    entry.resolve(lease || null)
    return true
  }

  grantNext (key) {
    if (this.leases.has(key)) return null
    const queue = this.waiters.get(key)
    if (!queue?.length) {
      this.waiters.delete(key)
      return null
    }

    while (queue.length) {
      const entry = queue[0]
      if (entry.signal?.aborted) {
        this.finishWaiter(entry, null)
        continue
      }
      const lease = this.createLease({
        ownerId: entry.ownerId,
        key,
        dimension: entry.dimension,
        x: entry.x,
        y: entry.y,
        z: entry.z,
        sticky: true
      })
      this.leases.set(key, lease)
      this.finishWaiter(entry, lease)
      return lease
    }
    this.waiters.delete(key)
    return null
  }

  cancelWait (ownerId, key = null) {
    const owner = normalizedOwnerId(ownerId)
    const entries = [...(this.ownerWaits.get(owner) || [])]
    let cancelled = 0
    for (const entry of entries) {
      if (key && entry.key !== key) continue
      if (this.finishWaiter(entry, null)) cancelled++
    }
    return cancelled
  }

  wouldDeadlock (ownerId, key) {
    const requester = normalizedOwnerId(ownerId)
    const seen = new Set()
    const visit = currentOwner => {
      if (!currentOwner) return false
      if (currentOwner === requester) return true
      if (seen.has(currentOwner)) return false
      seen.add(currentOwner)
      for (const entry of this.ownerWaits.get(currentOwner) || []) {
        const holder = this.leases.get(entry.key)?.ownerId
        if (visit(holder)) return true
      }
      return false
    }
    return visit(this.leases.get(key)?.ownerId)
  }

  renew (lease) {
    this.prune()
    const current = lease && this.leases.get(lease.key)
    if (!current || current !== lease) return false
    current.expiresAt = this.now() + this.ttlMs
    return true
  }

  release (lease) {
    this.prune()
    const current = lease && this.leases.get(lease.key)
    if (!current || current !== lease) return false
    this.leases.delete(lease.key)
    this.grantNext(lease.key)
    return true
  }

  releaseOwner (ownerId) {
    this.prune()
    const owner = normalizedOwnerId(ownerId)
    let released = 0
    for (const [key, lease] of this.leases) {
      if (lease.ownerId !== owner) continue
      this.leases.delete(key)
      this.grantNext(key)
      released++
    }
    this.cancelWait(owner)
    return released
  }

  waiterCount (key = null) {
    if (key) return this.waiters.get(key)?.length || 0
    let count = 0
    for (const queue of this.waiters.values()) count += queue.length
    return count
  }
}

module.exports = { CushionLeaseRegistry, cushionLeaseKey }
