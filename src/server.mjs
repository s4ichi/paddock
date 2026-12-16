import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { Store } from './store.mjs';
import { createIngest } from './ingest.mjs';
import { createCommands } from './commands.mjs';
import { createApi } from './api.mjs';
import { startConnectors } from './connectors.mjs';
import { createLog } from './log.mjs';

const MINUTE = 60_000;

export async function createPaddock(config, { log = createLog(), connectors = true, apiOptions = {} } = {}) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  const store = new Store(config.dbFile);
  const ingest = createIngest(store);
  const commands = createCommands(store);
  const boot = Date.now();
  let host = { running: [], stop() {} };
  const server = http.createServer(createApi({ store, ingest, commands, config, boot, log, ...apiOptions }));

  const timers = [
    setInterval(() => { if (store.unsnooze(Date.now())) store.bump(); }, MINUTE),
    setInterval(housekeeping, 360 * MINUTE),
  ];
  for (const t of timers) t.unref();
  function housekeeping() {
    try {
      const purged = store.purge(Date.now());
      if (purged.items) store.bump();
      const file = store.backup(config.backupDir, Date.now());
      if (file) log('info', 'paddock', `backup: ${file}`);
    } catch (e) { log('error', 'paddock', `cleanup or backup failed: ${e.message}`); }
  }
  housekeeping();

  if (connectors) host = await startConnectors({ config, ingest, commands, log });

  return {
    store, ingest, commands, server, boot, log, connectors: host,
    listen() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => { server.off('error', reject); resolve(server.address().port); });
      });
    },
    async close() {
      host.stop();
      for (const t of timers) clearInterval(t);
      if (server.listening) {
        const closed = new Promise((r) => server.close(r));
        server.closeAllConnections?.(); // 画面が開いたままでも待たされないように
        await closed;
      }
      store.close();
    },
  };
}
