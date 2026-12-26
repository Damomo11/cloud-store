const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { once } = require('node:events')
const { spawn } = require('node:child_process')
const { setTimeout: delay } = require('node:timers/promises')
const protocol = require('minecraft-protocol')
const Database = require('better-sqlite3')

test('first-run Web setup starts an offline bot on a local Minecraft server', { timeout: 120000 }, async t => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-offline-'))
  const version = '1.21.11'
  const host = '127.0.0.1'
  const server = protocol.createServer({ host, port: 0, version, 'online-mode': false, keepAlive: false })
  let child
  t.after(async () => {
    const closed = once(server.socketServer, 'close')
    server.close()
    await closed
    if (child && child.exitCode === null && !child.signalCode) {
      const stopped = once(child, 'close')
      child.kill()
      await stopped
    }
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 3 })
  })
  await once(server, 'listening')
  const config = { server: { host, port: server.socketServer.address().port, version }, web: { host, port: 0 } }
  const configPath = path.join(cwd, 'config.json')
  fs.writeFileSync(configPath, JSON.stringify(config))
  let joined
  server.once('playerJoin', client => {
    joined = client.username
    client.write('login', {
      ...require('minecraft-data')(version).loginPacket,
      entityId: client.id, enforceSecureChat: false, viewDistance: 6, maxPlayers: 10
    })
    client.write('position', {
      teleportId: 1, x: 0, y: 64, z: 0, dx: 0, dy: 0, dz: 0, yaw: 0, pitch: 0, flags: 0
    })
    client.write('update_health', { health: 20, food: 20, foodSaturation: 5 })
  })
  child = spawn(process.execPath, [require.resolve('../src/index')], { cwd, windowsHide: true })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) {
    stream.setEncoding('utf8')
    stream.on('data', chunk => { output += chunk })
  }
  const until = async check => {
    const end = Date.now() + 50000
    while (Date.now() < end && child.exitCode === null) {
      const result = await check()
      if (result) return result
      await delay(50)
    }
    assert.fail(output.replace(/\[setup\].*/g, '[setup]'))
  }
  const url = await until(() => output.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0])
  const code = output.match(/\[setup\].*?([a-f0-9]{24})/)?.[1]
  assert.ok(code)
  const me = async () => (await fetch(url + 'api/me')).json()
  assert.equal((await me()).needsSetup, true)
  const setup = code => fetch(url + 'api/setup/bot', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ auth: 'offline', botName: 'LocalBot', code })
  })
  assert.equal((await setup('invalid')).status, 401)
  const created = await setup(code)
  assert.equal(created.status, 200, await created.text())
  assert.equal((await setup(code)).status, 409)
  await until(() => joined && output.includes('Cloud store bot spawned'))
  assert.equal(joined, 'LocalBot')
  const status = await me()
  assert.equal(status.needsSetup, false)
  assert.equal(status.loggedIn, false)
  assert.deepEqual(status.bots, [{ name: 'LocalBot', online: true }])
  assert.equal(status.botName, 'LocalBot')
  assert.equal(fs.existsSync(path.join(cwd, 'auth-cache')), false)
  assert.equal(fs.readFileSync(configPath, 'utf8'), JSON.stringify(config))
  const db = new Database(path.join(cwd, 'data', 'cloud-store.sqlite'), { readonly: true })
  try {
    assert.deepEqual(db.prepare('SELECT auth, username FROM bot_accounts').all(), [{ auth: 'offline', username: 'LocalBot' }])
  } finally {
    db.close()
  }
})
