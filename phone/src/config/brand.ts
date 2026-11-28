/**
 * Brand configuration for the Lightning phone app.
 * Re-exports the shared brand config from the desktop monorepo so that
 * the product name is always consistent.
 *
 * Metro's watchFolders and extraNodeModules make '../src/shared/brand' resolvable.
 */
export { BRAND } from '@shared/brand'
