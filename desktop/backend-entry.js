const path = require('node:path');
const { server } = require(path.join(process.argv[2], 'server', 'index.js'));

function announceReady() {
  const address = server.address();
  if (process.connected && address) process.send({ type: 'ready', port: address.port });
}

if (server.listening) announceReady();
else server.once('listening', announceReady);

function shutdown() {
  const timeout = setTimeout(() => process.exit(0), 2000);
  timeout.unref();
  server.close(() => process.exit(0));
  server.closeAllConnections();
}

if (process.connected) process.once('disconnect', shutdown);
else shutdown();
