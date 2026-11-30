import { AsyncLocalStorage } from 'node:async_hooks';

// Better Auth has a dedicated connection to the same SQLite file. A synchronous
// app writer must fail fast rather than block Node while that async transaction
// needs the event loop to commit. Reads and native device authority remain open.
let transactions = 0;
const requests = new AsyncLocalStorage();

export function enterAuthTransaction() {
  transactions++;
  let released = false;
  return () => {
    if (!released) { released = true; transactions--; }
  };
}

export function authTransactionOpen() { return transactions !== 0; }

export function assertAppWriteAllowed() {
  if (!authTransactionOpen()) return;
  const request = requests.getStore();
  if (request) request.blocked = true;
  throw new Error('AUTH_DB_BUSY');
}

export function runWithAppWriteContext(action) {
  return requests.run({ blocked: false }, action);
}

export function appWriteWasBlocked() { return requests.getStore()?.blocked === true; }
