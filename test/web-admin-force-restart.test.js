'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const vm = require('node:vm')
const { Readable } = require('node:stream')

const StoreDb = require('../src/db')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

function createFixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-force-restart-'))
  const config = structuredClone(DEFAULT_CONFIG)
  config.traceLog = { ...config.traceLog, directory: path.join(directory, 'logs') }
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)

  const adminUser = { uuid: 'uuid-admin', username: 'AdminPlayer' }
  const normalUser = { uuid: 'uuid-player', username: 'NormalPlayer' }
  const orgAdminUser = { uuid: 'uuid-org-admin', username: 'OrgAdminPlayer' }
  for (const user of [adminUser, normalUser, orgAdminUser]) {
    db.upsertPlayer(user.uuid, user.username)
  }
  db.addAdmin(adminUser.username, adminUser.uuid)
  db.createCustomWarehouse('org-demo', orgAdminUser.uuid, orgAdminUser.username)

  const forceRestartCalls = []
  const botManager = {
    forceRestart (admin) {
      forceRestartCalls.push({ username: admin.username, uuid: admin.uuid })
      return {
        ok: true,
        restarting: true,
        message: '已触发强制重启，进程即将退出并由外层守护重新拉起，请稍后刷新页面。'
      }
    }
  }

  const server = new CloudStoreWebServer(db, config, () => null, () => botManager)
  return {
    directory,
    db,
    server,
    adminUser,
    normalUser,
    orgAdminUser,
    forceRestartCalls,
    issueSession (user) {
      const sid = `sid-${user.uuid}`
      const now = Date.now()
      server.sessions.set(sid, {
        sid,
        user: { uuid: user.uuid, username: user.username },
        createdAt: now,
        lastSeenAt: now,
        expiresAt: now + 60_000,
        lastPersistedAt: 0
      })
      return sid
    },
    close () {
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

async function invokeHttp (server, { method, url, cookie = '', body = null }) {
  const payload = body === null ? '' : (typeof body === 'string' ? body : JSON.stringify(body))
  const req = Readable.from(payload ? [Buffer.from(payload, 'utf8')] : [])
  req.method = method
  req.url = url
  req.headers = {
    ...(cookie ? { cookie } : {}),
    ...(payload ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) } : {})
  }
  req.socket = { remoteAddress: '127.0.0.1' }

  const headers = {}
  const chunks = []
  let statusCode = 0
  let resolveDone
  const done = new Promise(resolve => { resolveDone = resolve })
  const res = {
    setHeader (k, v) { headers[String(k).toLowerCase()] = v },
    writeHead (code, map = {}) {
      statusCode = code
      for (const [k, v] of Object.entries(map)) headers[String(k).toLowerCase()] = v
    },
    end (chunk) {
      if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      resolveDone()
    }
  }
  await server.handle(req, res)
  await done
  const text = Buffer.concat(chunks).toString('utf8')
  let json = null
  try { json = JSON.parse(text) } catch {}
  return { statusCode, headers, text, json }
}

test('force-restart rejects unauthenticated, normal player, org admin, and AI debug sessions', () => {
  const f = createFixture()
  try {
    assert.throws(
      () => f.server.apiAdminForceRestart({ user: null }, { confirm: true }),
      err => err.status === 401
    )
    assert.throws(
      () => f.server.apiAdminForceRestart({ user: f.normalUser }, { confirm: true }),
      err => err.status === 403
    )
    assert.equal(f.server.decorateUser(f.orgAdminUser).isWarehouseAdmin, true)
    assert.equal(f.server.decorateUser(f.orgAdminUser).isAdmin, false)
    assert.throws(
      () => f.server.apiAdminForceRestart({ user: f.orgAdminUser }, { confirm: true }),
      err => err.status === 403
    )

    const aiSession = f.server.createAiDebugSession(f.adminUser)
    f.server.aiDebugSession = aiSession
    assert.throws(
      () => f.server.apiAdminForceRestart(aiSession, { confirm: true }),
      err => err.status === 403 && /AI 排查/.test(err.message)
    )
    assert.equal(f.forceRestartCalls.length, 0)
  } finally {
    f.close()
  }
})

test('force-restart requires confirm: true and triggers for real system admin with audit log', () => {
  const f = createFixture()
  try {
    const adminSession = { sid: f.issueSession(f.adminUser), user: f.adminUser }
    assert.throws(
      () => f.server.apiAdminForceRestart(adminSession, {}),
      err => err.status === 400
    )
    assert.equal(f.forceRestartCalls.length, 0)

    const result = f.server.apiAdminForceRestart(adminSession, { confirm: true })
    assert.equal(result.ok, true)
    assert.equal(result.restarting, true)
    assert.deepEqual(f.forceRestartCalls, [{ username: f.adminUser.username, uuid: f.adminUser.uuid }])

    const tx = f.db.db.prepare("SELECT type, username, message FROM transactions WHERE type = 'web_admin_force_restart'").get()
    assert.equal(tx.type, 'web_admin_force_restart')
    assert.equal(tx.username, f.adminUser.username)
    assert.match(tx.message, /AdminPlayer/)
  } finally {
    f.close()
  }
})

test('force-restart HTTP route enforces POST/auth and admin HTML script parses cleanly', async () => {
  const f = createFixture()
  try {
    const playerSid = f.issueSession(f.normalUser)
    const adminSid = f.issueSession(f.adminUser)

    const getRes = await invokeHttp(f.server, {
      method: 'GET',
      url: '/api/admin/system/force-restart',
      cookie: `cs_sid=${adminSid}`
    })
    assert.equal(getRes.statusCode, 404)

    const playerPost = await invokeHttp(f.server, {
      method: 'POST',
      url: '/api/admin/system/force-restart',
      cookie: `cs_sid=${playerSid}`,
      body: { confirm: true }
    })
    assert.equal(playerPost.statusCode, 403)
    assert.equal(f.forceRestartCalls.length, 0)

    const aiSession = f.server.createAiDebugSession(f.adminUser)
    f.server.aiDebugSession = aiSession
    const aiPost = await invokeHttp(f.server, {
      method: 'POST',
      url: '/api/admin/system/force-restart',
      cookie: `cs_sid=${aiSession.sid}`,
      body: { confirm: true }
    })
    assert.equal(aiPost.statusCode, 403)
    assert.equal(f.forceRestartCalls.length, 0)

    const adminPost = await invokeHttp(f.server, {
      method: 'POST',
      url: '/api/admin/system/force-restart',
      cookie: `cs_sid=${adminSid}`,
      body: { confirm: true }
    })
    assert.equal(adminPost.statusCode, 200)
    assert.equal(adminPost.json?.ok, true)
    assert.equal(adminPost.json?.restarting, true)
    assert.equal(f.forceRestartCalls.length, 1)

    const htmlRes = await invokeHttp(f.server, { method: 'GET', url: '/admin' })
    assert.equal(htmlRes.statusCode, 200)
    assert.match(htmlRes.text, /<button id="adminForceRestart" class="danger hidden">强制重启<\/button>/)
    const scriptMatches = [...htmlRes.text.matchAll(/<script>([\s\S]*?)<\/script>/g)]
    assert.ok(scriptMatches.length >= 1)
    for (const match of scriptMatches) {
      assert.doesNotThrow(() => new vm.Script(match[1]))
    }
  } finally {
    f.close()
  }
})
