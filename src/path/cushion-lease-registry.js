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
  }

  prune () {
    const now = this.now()
    let removed = 0
    for (const [key, lease] of this.leases) {
      if (lease.expiresAt > now) continue
      this.leases.delete(key)
      removed++
    }
    return removed
  }

  tryAcquire ({ ownerId, dimension, x, y, z }) {
    this.prune()
    const key = cushionLeaseKey(dimension, { x, y, z })
    const owner = normalizedOwnerId(ownerId)
    const current = this.leases.get(key)
    if (current) {
      if (current.ownerId !== owner) return null
      current.expiresAt = this.now() + this.ttlMs
      return current
    }

    const lease = {
      id: crypto.randomUUID(),
      ownerId: owner,
      key,
      dimension: String(dimension || 'unknown'),
      x: Number(x),
      y: Number(y),
      z: Number(z),
      expiresAt: this.now() + this.ttlMs
    }
    this.leases.set(key, lease)
    return lease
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
    return this.leases.delete(lease.key)
  }

  releaseOwner (ownerId) {
    this.prune()
    const owner = normalizedOwnerId(ownerId)
    let released = 0
    for (const [key, lease] of this.leases) {
      if (lease.ownerId !== owner) continue
      this.leases.delete(key)
      released++
    }
    return released
  }
}

module.exports = { CushionLeaseRegistry, cushionLeaseKey }
