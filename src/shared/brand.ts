/**
 * Central branding configuration for the application.
 *
 * All user-visible product branding strings must be defined here so that
 * white-labeling or rebranding the application is a single-file change.
 */
export const BRAND = {
  /** Full product name displayed in headers, titles, and dialogs. */
  productName: 'Plexo',
  /** Shortened brand name used in compact spaces or identifiers. */
  shortName: 'Plexo',
  /** Unique application identifier. */
  appId: 'is.plexo.app',
  /** Brand tagline. */
  tagline: 'Multi-network download manager',
  /** Instructional prompt displayed next to the mobile pairing QR code. */
  pairingPrompt: 'Scan with the companion app to download over mobile data',
  /** Name of the companion mobile application. */
  mobileAppName: 'Plexo Mobile'
} as const

export type BrandConfig = typeof BRAND
