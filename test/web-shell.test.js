const test = require('node:test')
const assert = require('node:assert/strict')
const vm = require('node:vm')
const { login, client, botForm } = require('../src/webShell')

function fixture () {
  const controls = new Map()
  function control (id) {
    if (!controls.has(id)) controls.set(id, {
      value: '',
      dataset: {},
      handlers: {},
      addEventListener (event, fn) { this.handlers[event] = fn },
      classList: {
        toggle (name, value) { this[name] = value },
        remove (name) { this[name] = false }
      }
    })
    return controls.get(id)
  }
  const requests = []
  const context = {
    state: {},
    document: {
      querySelectorAll: selector => [control(selector)]
    },
    $: control,
    post: async (path, body) => {
      requests.push({ path, body: { ...body } })
      return { ok: true, message: 'added' }
    },
    loadMe () {},
    loadAdminBots () {},
    toast () {}
  }
  vm.runInNewContext(client, context)
  return { control, requests, context }
}

test('setup and administrator forms send only the selected mode, name and optional setup code', async () => {
  const { control, requests } = fixture()
  for (const html of [login, botForm('admin')]) {
    assert.match(html, /value="microsoft"/)
    assert.match(html, /value="offline"/)
    assert.doesNotMatch(html, /type="email"/)
  }
  control('setupBotAuth').value = 'offline'
  control('setupBotAuth').handlers.change()
  assert.equal(control('setupBotName').maxLength, 16)
  control('setupBotName').value = 'StorageBot'
  control('setupCode').value = 'one-time'
  await control('setupBotForm').handlers.submit({ preventDefault () {} })
  assert.equal(control('setupCode').value, '')
  assert.equal(control('setupResult').textContent, 'added')
  control('adminBotAuth').value = 'microsoft'
  control('adminBotName').value = 'warehouse-2'
  await control('adminBotForm').handlers.submit({ preventDefault () {} })
  assert.deepEqual(requests, [
    { path: '/api/setup/bot', body: { auth: 'offline', botName: 'StorageBot', code: 'one-time' } },
    { path: '/api/admin/bots/add', body: { auth: 'microsoft', botName: 'warehouse-2' } }
  ])
})

test('the server controls initial setup, branding and optional navigation on every session refresh', () => {
  const { control, context } = fixture()
  context.showSiteSettings({ needsSetup: true, siteTitle: '<Local>', localDelivery: true })
  assert.equal(control('deposit').textContent, '现场存储')
  assert.match(control('deliveryHint').textContent, /3 格内/)
  assert.doesNotMatch(control('helpDelivery').textContent, /传送/)
  assert.equal(control('[data-site-title]').textContent, '<Local>')
  assert.equal(control('signInPanel').classList.hidden, true)
  assert.equal(control('setupPanel').classList.hidden, false)
  const menu = control('[data-feature="subscriptions"], [data-admin-tab="subscriptions"]')
  assert.equal(menu.classList.hidden, true)
  context.showSiteSettings({ features: { subscriptions: true } })
  assert.equal(control('deposit').textContent, '远程存储')
  assert.equal(control('deliveryHint').textContent, '')
  assert.match(control('helpDelivery').textContent, /传送请求/)
  assert.equal(menu.classList.hidden, false)
  assert.equal(control('setupPanel').classList.hidden, true)
  assert.equal(control('signInPanel').classList.hidden, false)
})
