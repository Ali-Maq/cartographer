// Cartographer client config.
// --------------------------------------------------------------------------
// The SpacetimeDB module is published locally as 'cartographer'. Flip
// USE_MAINCLOUD (or set VITE_USE_MAINCLOUD=1) to point at Maincloud instead.
// You can also override the URI directly with VITE_SPACETIMEDB_URI.

const env = import.meta.env as Record<string, string | undefined>;

export const MODULE_NAME = env.VITE_MODULE_NAME ?? 'cartographer';

const USE_MAINCLOUD = /^(1|true|yes)$/i.test(env.VITE_USE_MAINCLOUD ?? '');

const LOCAL_URI = 'ws://127.0.0.1:3456';
const MAINCLOUD_URI = 'wss://maincloud.spacetimedb.com';

export const SPACETIMEDB_URI =
  env.VITE_SPACETIMEDB_URI ?? (USE_MAINCLOUD ? MAINCLOUD_URI : LOCAL_URI);

// localStorage key for the per-browser auth token. SpacetimeDB hands us a token
// on first connect; persisting it keeps the same identity (and thus cursor
// presence) across reloads.
export const TOKEN_STORAGE_KEY = `cartographer.token::${MODULE_NAME}`;

// A node is considered "freshly edited" (and pulses) when its updatedAt is
// within this window of now. Keep in sync with the pulse keyframe duration.
export const PULSE_WINDOW_MS = 2600;
