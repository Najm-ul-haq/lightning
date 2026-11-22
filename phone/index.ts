/**
 * Plexo Phone — React Native entry point.
 * Product name is read from the brand config; never hard-coded here.
 */
import { AppRegistry } from 'react-native'
import { App } from './src/App'
import { BRAND } from './src/config/brand'

AppRegistry.registerComponent('plexo-phone', () => App)
