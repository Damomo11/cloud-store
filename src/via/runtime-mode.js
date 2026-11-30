'use strict'

const VIA_VERSION = '26.3'
const FALLBACK_VERSION = '1.21.11'

function resolveViaRuntime ({ viaReady, configuredVersion }) {
  if (viaReady) {
    return {
      connectionVersion: VIA_VERSION,
      catalogVersion: configuredVersion || FALLBACK_VERSION,
      viaCompat: true
    }
  }
  return {
    connectionVersion: FALLBACK_VERSION,
    catalogVersion: FALLBACK_VERSION,
    viaCompat: false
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
