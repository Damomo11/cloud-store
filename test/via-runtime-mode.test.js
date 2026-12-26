'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { applyRuntimeCatalogVersion, resolveViaRuntime } = require('../src/via/runtime-mode')

for (const version of ['1.20.4', '1.21.11', '26.3']) {
  test('use configured protocol and matching catalog for ' + version, () => {
    const runtime = resolveViaRuntime({ configuredVersion: version })
    assert.deepEqual(runtime, { connectionVersion: version, catalogVersion: version, viaCompat: version === '26.3' })
    const config = { server: { host: 'localhost' } }
    assert.deepEqual(applyRuntimeCatalogVersion(config, runtime).server, { host: 'localhost', version })
    assert.equal(config.server.version, undefined)
  })
}

test('unsupported protocols fail before connecting', () => {
  assert.throws(() => resolveViaRuntime({ configuredVersion: '99.99.99' }), /server.version/)
})
