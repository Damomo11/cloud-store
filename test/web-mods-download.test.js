const test = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')

const StoreDb = require('../src/db')
const CloudStoreWebServer = require('../src/webServer')
const { DEFAULT_CONFIG } = require('../src/config')

async function startFixture () {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cloud-store-mods-'))
  const config = structuredClone(DEFAULT_CONFIG)
  config.features.mods = true
  config.web.mods = [
    { id: 'example', name: 'Example', fileName: 'example.jar', author: 'Team' },
    { id: 'cloud-store', name: 'Cloud Store', fileName: 'Cloud-Store.jar', author: 'Test', features: ['a', 'b', 'c'] },
    { id: 'invalid', fileName: '../outside.jar' }
  ]
  config.web.host = '127.0.0.1'
  config.web.port = 0
  const db = new StoreDb(path.join(directory, 'store.sqlite'), config)
  const server = new CloudStoreWebServer(db, config, () => null)
  await new Promise((resolve, reject) => {
    server.start()
    if (!server.server) return reject(new Error('web server did not start'))
    const address = server.server.address()
    if (address) return resolve()
    server.server.once('listening', resolve)
    server.server.once('error', reject)
  })
  // 把一个假 jar 写进 data/mods/，文件名与目录里登记的一致。
  fs.mkdirSync(server.modsDirectory(), { recursive: true })
  const jarName = server.modCatalog().find(mod => mod.id === 'cloud-store').fileName
  const jarBytes = Buffer.from('PK fake jar bytes for download test')
  fs.writeFileSync(path.join(server.modsDirectory(), jarName), jarBytes)
  return {
    server,
    jarName,
    jarBytes,
    base: `http://127.0.0.1:${server.server.address().port}`,
    close: () => {
      server.server.closeAllConnections()
      server.server.close()
      db.close()
      fs.rmSync(directory, { recursive: true, force: true })
    }
  }
}

test('mod list shows both player mods with availability and the admin hint', async () => {
  const fixture = await startFixture()
  try {
    const response = await fetch(`${fixture.base}/api/mods`)
    assert.equal(response.status, 200)
    const body = await response.json()
    assert.equal(body.ok, true)
    const ids = body.mods.map(mod => mod.id)
    assert.deepEqual(ids, ['example', 'cloud-store'])
    const example = body.mods.find(mod => mod.id === 'example')
    assert.equal(example.author, 'Team')
    assert.equal(example.name, 'Example')
    const cloudStore = body.mods.find(mod => mod.id === 'cloud-store')
    assert.equal(cloudStore.author, 'Test')
    assert.equal(cloudStore.name, 'Cloud Store')
    assert.ok(Array.isArray(cloudStore.features) && cloudStore.features.length >= 3)
    // Example 文件还没放上去：available=false 且带提示，而不是直接报错。
    assert.equal(example.available, false)
    // Cloud-Store 文件已在 data/mods/：available=true 且带大小。
    assert.equal(cloudStore.available, true)
    assert.ok(cloudStore.sizeBytes > 0)
    assert.match(cloudStore.sizeLabel, /B$/)
  } finally {
    fixture.close()
  }
})

test('mod download streams the jar from data/mods with attachment headers', async () => {
  const fixture = await startFixture()
  try {
    const response = await fetch(`${fixture.base}/api/mods/download?id=cloud-store`)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), 'application/java-archive')
    assert.match(response.headers.get('content-disposition'), new RegExp(`attachment; filename="${fixture.jarName.replace(/[-.]/g, '\\$&')}"`))
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const bytes = Buffer.from(await response.arrayBuffer())
    assert.deepEqual(bytes, fixture.jarBytes)
  } finally {
    fixture.close()
  }
})

test('unknown mod id and missing file are rejected without crashing the panel', async () => {
  const fixture = await startFixture()
  try {
    const unknown = await fetch(`${fixture.base}/api/mods/download?id=not-a-mod`)
    assert.equal(unknown.status, 400)
    assert.equal((await unknown.json()).error, '未知的 mod。')

    // 目录里没有 Example 的文件：stat 直接抛错，走 handle 的 catch 返回 400 JSON。
    const missing = await fetch(`${fixture.base}/api/mods/download?id=example`)
    assert.equal(missing.status, 400)
    const body = await missing.json()
    assert.match(body.error, /不存在|data\/mods/)

    // 面板本身还能继续服务。
    const health = await fetch(`${fixture.base}/api/me`)
    assert.equal(health.status, 200)
    assert.equal((await health.json()).ok, true)
  } finally {
    fixture.close()
  }
})

test('nav markup contains the mods view, catalog buttons and download links', async () => {
  const fixture = await startFixture()
  try {
    let html
    await fixture.server.handle({ method: 'GET', url: '/', headers: {}, socket: {} }, {
      setHeader () {}, writeHead () {}, end: data => { html = Buffer.from(data).toString() }
    })
    assert.match(html, /data-view="mods"/)
    assert.match(html, /id="modsView"/)
    assert.match(html, /function loadMods/)
    assert.match(html, /Mod 下载/)
    assert.match(html, /data\/mods\//)
  } finally {
    fixture.close()
  }
})
