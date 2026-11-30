'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')

const { applyRuntimeCatalogVersion, resolveViaRuntime } = require('../src/via/runtime-mode')

test('successful Via initialization connects with 26.3 and keeps the configured catalog', () => {
  assert.deepEqual(resolveViaRuntime({
    viaReady: true,
    configuredVersion: '1.21.11'
  }), {
    connectionVersion: '26.3',
    catalogVersion: '1.21.11',
    viaCompat: true
  })
})

test('successful Via initialization preserves a configured 26.3 catalog', () => {
  assert.deepEqual(resolveViaRuntime({
    viaReady: true,
    configuredVersion: '26.3'
  }), {
    connectionVersion: '26.3',
    catalogVersion: '26.3',
    viaCompat: true
  })
})

test('failed Via initialization falls back to the 1.21.11 connection and catalog', () => {
  assert.deepEqual(resolveViaRuntime({
    viaReady: false,
    configuredVersion: '1.21.11'
  }), {
    connectionVersion: '1.21.11',
    catalogVersion: '1.21.11',
    viaCompat: false
  })
})

test('a configured 26.3 catalog cannot override the connection fallback', () => {
  assert.deepEqual(resolveViaRuntime({
    viaReady: false,
    configuredVersion: '26.3'
  }), {
    connectionVersion: '1.21.11',
    catalogVersion: '1.21.11',
    viaCompat: false
  })
})

test('runtime catalog selection replaces a configured 26.3 version without mutating config', () => {
  const config = {
    language: { file: 'data/zh_cn.json' },
    server: { version: '26.3', host: 'example.invalid' }
  }
  const runtime = resolveViaRuntime({ viaReady: false, configuredVersion: '26.3' })

  assert.deepEqual(applyRuntimeCatalogVersion(config, runtime), {
    language: { file: 'data/zh_cn.json' },
    server: { version: '1.21.11', host: 'example.invalid' }
  })
  assert.equal(config.server.version, '26.3')
})
