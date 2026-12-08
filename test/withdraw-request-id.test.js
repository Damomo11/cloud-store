const test = require('node:test')
const assert = require('node:assert/strict')
const os = require('node:os')
const path = require('node:path')
const fs = require('node:fs')
const { randomUUID } = require('node:crypto')
const StoreDb = require('../src/db')
const Service = require('../src/service')
const { DEFAULT_CONFIG } = require('../src/config')

test('a retried withdrawal reuses its physical job and final receipt across a restart', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsl-withdraw-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  const file = path.join(dir, 'store.db')
  let db = new StoreDb(file, DEFAULT_CONFIG)
  const user = { uuid: 'requester', username: 'Builder' }
  const row = { itemKey: 'stone-key', itemId: 'minecraft:stone', amount: 8, looseOnly: true }
  const jobs = []
  const service = Object.assign(Object.create(Service.prototype), {
    db, resolveWebStorageOwner: () => ({ uuid: 'warehouse' }), ownerScopeName: () => 'warehouse',
    normalizeWebWithdrawRequests: (_, items) => items, enqueueTask: (_, type, run) => { jobs.push(run); return Promise.resolve() }
  })
  const id = randomUUID()
  const submit = items => service.startWebWithdrawMany(user, 'warehouse', items, user.username, { requestId: id })
  submit([row]); submit([row])
  assert.equal(jobs.length, 1)
  assert.throws(() => submit([{ ...row, amount: 7 }]), /内容不一致/)
  const worker = { handleWithdraw: async () => ({ status: 'delivered', delivered: [row] }) }
  await jobs[0](worker)
  assert.equal(db.withdrawRequest('requester', 'warehouse', id).receipt.delivered[0].amount, 8)
  db.db.close(); db = service.db = new StoreDb(file, DEFAULT_CONFIG)
  assert.equal(db.withdrawRequest('requester', 'warehouse', id).status, 'delivered')
  submit([row]); assert.equal(jobs.length, 1)
  assert.equal(db.withdrawRequest('other', 'warehouse', id).status, 'not_found')
  assert.equal(db.withdrawRequest('requester', 'other', id).status, 'not_found')
  const queued = randomUUID(), started = randomUUID()
  for (const key of [queued, started]) assert.ok(db.reserveWithdrawRequest('a', 'w', key, 'original'))
  assert.ok(db.beginWithdrawRequest('a', 'w', started)); assert.equal(db.beginWithdrawRequest('a', 'w', started), false)
  db.db.close(); db = new StoreDb(file, DEFAULT_CONFIG)
  assert.equal(db.withdrawRequest('a', 'w', queued).status, 'not_started')
  assert.ok(db.reserveWithdrawRequest('a', 'w', queued, 'original'))
  assert.ok(db.beginWithdrawRequest('a', 'w', queued))
  assert.equal(db.reserveWithdrawRequest('a', 'w', started, 'original'), false)
  assert.equal(db.withdrawRequest('a', 'w', started).status, 'running')
  db.db.close()
})
