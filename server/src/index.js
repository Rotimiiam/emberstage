await import('./sentry-instrument.js');

const [{ default: http }, { config }, { initDatabase }, { handleRequest, drainStreamOperations }, { workerManager }, Sentry, { streamPreview }] = await Promise.all([
  import('node:http'),
  import('./config.js'),
  import('./db.js'),
  import('./server.js'),
  import('./worker-manager.js'),
  import('@sentry/node'),
  import('./stream-preview.js')
]);

// Initialize SQLite tables & schema (Migrations at startup)
try {
  initDatabase();
  await workerManager.reconcileAfterRestart();
  console.log('[Emberstage DB] Database schema initialized successfully.');
} catch (err) {
  console.error('[Emberstage DB Error] Database initialization failed:', err);
  Sentry.captureException(err);
  await Sentry.flush(2000);
  process.exit(1);
}

// Start HTTP server binding loopback (127.0.0.1) by default
const server = http.createServer(handleRequest);

server.listen(config.PORT, config.HOST, () => {
  console.log(`[Emberstage Server] Active and listening on http://${config.HOST}:${config.PORT}`);
  console.log(`[Emberstage Server] Enforced local loopback binding: ${config.HOST}`);
});

// Graceful shutdown support
let shuttingDown = false;
function gracefulShutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`[Emberstage Server] ${signal} received. Closing HTTP server...`);
  server.close(async () => {
    try {
      let previewCleanupFailed = false;
      try { await streamPreview.shutdown(); }
      catch {
        previewCleanupFailed = true;
        console.error('[StreamPreview] Monitor cleanup failed; continuing real relay cleanup.');
      }
      await drainStreamOperations();
      const { cleanupPending } = await workerManager.reconcileAfterRestart();
      if (cleanupPending) {
        console.error('[Emberstage Server] Remote cleanup pending; persisted for retry on startup or stop.');
        process.exit(1);
      }
      if (previewCleanupFailed) process.exit(1);
      console.log('[Emberstage Server] Server stopped.');
      process.exit(0);
    } catch (error) {
      console.error('[Emberstage Server] Relay cleanup failed during shutdown.');
      process.exit(1);
    }
  });
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT', () => gracefulShutdown('SIGINT'));
