// Paddock を組み立てる: DB、書き込みの層、操作、画面のための HTTP、connector、定期の掃除。
import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { Store } from './store.mjs';
import { createIngest } from './ingest.mjs';
import { createCommands } from './commands.mjs';
import { createApi } from './api.mjs';
import { startConnectors } from './connectors.mjs';

const MINUTE = 60_000;

export async function createPaddock(config, { log = console.error, connectors = true, apiOptions = {} } = {}) {
  mkdirSync(config.dataDir, { recursive: true, mode: 0o700 }); // DB には PR の題名なども入る。持ち主だけが入れるフォルダにする
  const store = new Store(config.dbFile);
  const ingest = createIngest(store);
  const commands = createCommands(store);
  const boot = Date.now();
  let host = { running: [], stop() {} };
  // HTTP で待ち受けるのは画面のためだけ。item を入れるのは、下で起動する connector（この同じプロセスの中）だけ
  const server = http.createServer(createApi({ store, ingest, commands, config, boot, ...apiOptions }));

  // 期限の来た「後で」を戻す（毎分）。古いものの掃除とバックアップ（起動時と 6 時間ごと。バックアップは 1 日 1 つ）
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
      if (file) log(`[paddock] バックアップ: ${file}`);
    } catch (e) { log(`[paddock] 掃除・バックアップに失敗: ${e.message}`); }
  }
  housekeeping();

  if (connectors) host = await startConnectors({ config, ingest, commands, log });

  return {
    store, ingest, commands, server, boot, connectors: host,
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
