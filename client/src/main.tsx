import React from 'react';
import ReactDOM from 'react-dom/client';
import { SpacetimeDBProvider } from 'spacetimedb/react';
import { DbConnection } from './module_bindings';
import { SPACETIMEDB_URI, MODULE_NAME, TOKEN_STORAGE_KEY } from './config';
import { Cartographer } from './Cartographer';
import './styles.css';

// Persisted per-browser token -> stable identity across reloads (so the same
// viewer keeps the same cursor presence). SpacetimeDB returns a fresh token on
// first connect; we capture it inside .onConnect and stash it.
const savedToken = localStorage.getItem(TOKEN_STORAGE_KEY) ?? undefined;

// IMPORTANT: SpacetimeDBProvider takes the *builder* (un-built). It manages the
// connection lifecycle (retain/release, StrictMode-safe) itself.
const connectionBuilder = DbConnection.builder()
  .withUri(SPACETIMEDB_URI)
  .withDatabaseName(MODULE_NAME)
  .withToken(savedToken)
  .onConnect((_conn, _identity, token) => {
    if (token) localStorage.setItem(TOKEN_STORAGE_KEY, token);
  })
  .onConnectError((_ctx, err) => {
    // eslint-disable-next-line no-console
    console.error('[cartographer] connect error', err);
  });

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <SpacetimeDBProvider connectionBuilder={connectionBuilder}>
      <Cartographer />
    </SpacetimeDBProvider>
  </React.StrictMode>
);
