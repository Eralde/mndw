// The daemon's limits for plugin data that the host checks too; contracts/mgmt/fixtures/plugin-storage-limits.json
// holds the daemon's numbers and a test keeps these equal to them.

/** What all plugins together may keep on the device. The daemon enforces it; the host stops the fill at it. */
export const SHARED_STORAGE_TOTAL_BYTES = 1_048_576;
/** Largest body of one save; a longer queue goes out in several requests. */
export const SHARED_STORAGE_PATCH_BODY_BYTES = 524_288;
