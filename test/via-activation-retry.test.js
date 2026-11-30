'use strict'

const test = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawnSync } = require('node:child_process')

const VIA_MODULE = path.join(__dirname, '..', 'src', 'via')

function runActivationProbe (failSuffix) {
  const script = `
    const Module = require('node:module')
    const via = require(${JSON.stringify(VIA_MODULE)})
    const originalLoad = Module._load
    let injected = false

    Module._load = function (request, parent, isMain) {
      const normalized = request.replaceAll('\\\\', '/')
      if (!injected && normalized.endsWith(${JSON.stringify(failSuffix)})) {
        injected = true
        throw new Error('injected via initialization failure')
      }
      return originalLoad.apply(this, arguments)
    }

    let firstError = ''
    try {
      via.activate()
    } catch (error) {
      firstError = error.message
    }

    Module._load = originalLoad

    let secondError = ''
    try {
      via.activate()
    } catch (error) {
      secondError = error.message
    }

    const minecraftData = require('minecraft-data')
    const physicsFeatures = require('prismarine-physics/lib/features.json')
    const physicsReady = physicsFeatures.some(feature =>
      feature.name === 'proportionalLiquidGravity' &&
      feature.versions.includes('26.3')
    )
    process.stdout.write(JSON.stringify({
      firstError,
      secondError,
      dataReady: minecraftData('26.3') !== null,
      physicsReady
    }))
  `
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
    timeout: 20_000
  })

  assert.equal(result.status, 0, result.stderr || result.stdout)
  return JSON.parse(result.stdout)
}

test('Via activation can retry after base data loading fails', () => {
  const result = runActivationProbe('/minecraft-data/data.js')

  assert.match(result.firstError, /injected via initialization failure/)
  assert.equal(result.secondError, '')
  assert.equal(result.dataReady, true)
  assert.equal(result.physicsReady, true)
})

test('Via activation can retry after a compatibility installer fails', () => {
  const result = runActivationProbe('/prismarine-physics/lib/features.json')

  assert.match(result.firstError, /injected via initialization failure/)
  assert.equal(result.secondError, '')
  assert.equal(result.dataReady, true)
  assert.equal(result.physicsReady, true)
})
