'use strict'

const VIA_VERSION = '26.3'
const DEFAULT_VERSION = '1.21.11'

function resolveViaRuntime ({ configuredVersion = DEFAULT_VERSION }) {
  const data = require('minecraft-data')
  if (configuredVersion !== VIA_VERSION &&
      (!data(configuredVersion) || data(configuredVersion).version.version > data(DEFAULT_VERSION).version.version)) {
    throw new Error('不支持的 server.version：' + configuredVersion)
  }
  return {
    connectionVersion: configuredVersion,
    catalogVersion: configuredVersion,
    viaCompat: configuredVersion === VIA_VERSION
  }
}

function applyRuntimeCatalogVersion (config, runtime) {
  return {
    ...config,
    server: {
      ...(config.server || {}),
      version: runtime.catalogVersion
    }
  }
}

module.exports = { applyRuntimeCatalogVersion, resolveViaRuntime }
