const path = require('path')
const { getDefaultConfig, mergeConfig } = require('@react-native/metro-config')

const defaultConfig = getDefaultConfig(__dirname)

const sharedPath = path.resolve(__dirname, '..', 'src', 'shared')
const phoneNodeModules = path.resolve(__dirname, 'node_modules')

/**
 * Metro configuration for Lightning phone app.
 */
const config = {
  watchFolders: [sharedPath],
  resolver: {
    sourceExts: ['ts', 'tsx', 'js', 'jsx', 'json'],
    nodeModulesPaths: [phoneNodeModules],
    resolveRequest: (context, moduleName, platform) => {
      if (moduleName.startsWith('@shared/')) {
        const subPath = moduleName.replace('@shared/', '')
        const targetPath = path.join(sharedPath, subPath)
        return context.resolveRequest(context, targetPath, platform)
      }
      return context.resolveRequest(context, moduleName, platform)
    },
  },
}

module.exports = mergeConfig(defaultConfig, config)
