/**
 * Central branding configuration for the application.
 *
 * All user-visible product branding strings must be defined here so that
 * white-labeling or rebranding the application is a single-file change.
 */
export const BRAND = {
  /** Full product name shown in product surfaces. */
  name: 'Lightning',
  shortName: 'Lightning',
  appId: 'com.lightning.app',
  androidApplicationId: 'com.lightning.phone',
  website: '',
  supportUrl: '',
  updateFeedUrl: 'https://github.com/Najm-ul-haq/lightning/releases/latest',
  /** Brand tagline. */
  tagline: 'Multi-network download manager',
  /** Instructional prompt displayed next to the mobile pairing QR code. */
  pairingPrompt: 'Scan with the companion app to download over mobile data',
  /** Name of the companion mobile application. */
  mobileAppName: 'Lightning'
} as const

export type BrandConfig = typeof BRAND
