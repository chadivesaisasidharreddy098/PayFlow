/**
 * PayFlow — FinTech Payment & Transaction Management Core Engine
 * Standalone HTTP Server Entrypoint
 */

const http = require('http');
const path = require('path');
const { createApp } = require('./src/app');
const { startLockScheduler } = require('./src/locks/lockScheduler');

const STATIC_DIR = path.join(__dirname, 'frontend');
const DEFAULT_PORT = process.env.PORT || 3000;

const app = createApp();
const server = http.createServer(app);

function startServer(port) {
  server.listen(port, () => {
    console.log(`\n==================================================`);
    console.log(`⚡ PayFlow FinTech Transaction Platform is LIVE!`);
    console.log(`🔗 Local URL: http://localhost:${port}`);
    console.log(`📡 FinTech REST API: http://localhost:${port}/api/v1/health`);
    console.log(`📁 Serving Directory: ${STATIC_DIR}`);
    console.log(`==================================================\n`);
  });

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.log(`Port ${port} in use, trying port ${port + 1}...`);
      startServer(port + 1);
    } else {
      console.error('Server error:', err);
    }
  });
}

if (require.main === module) {
  startServer(DEFAULT_PORT);
  const scheduler = startLockScheduler(app.store);
  server.on('close', () => scheduler.stop());
}

module.exports = { server, app, startServer };
