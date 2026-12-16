import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startConnector, commandsOf, defineConnector } from '../sdk/runtime.mjs';
import { ROOT } from './config.mjs';

export function localClient(source, { ingest }) {
  const wrap = (fn) => async (...a) => fn(...a);
  return {
    source,
    describe: wrap((fields) => ingest.describe(source, fields)),
    sections: wrap((sections) => ingest.sections(source, sections)),
    snapshot: wrap((snap) => ingest.snapshot(source, snap)),
    upsert: wrap((items) => ingest.upsert(source, items)),
    patch: wrap((key, fields) => ingest.patch(source, key, fields)),
    remove: wrap((keys) => ingest.remove(source, keys)),
    detail: wrap((key, name, detail) => ingest.detail(source, key, name, detail ?? null)),
    status: wrap((s = { ok: true }) => ingest.status(source, s)),
    items: wrap((filter = {}) => ingest.items(source, filter)),
  };
}

export async function startConnectors({ config, ingest, commands, log }) {
  const running = [];
  for (const [name, cfg] of Object.entries(config.connectors ?? {})) {
    if (cfg?.enabled === false) continue;
    const file = cfg?.module ? path.resolve(cfg.module) : path.join(ROOT, 'connectors', name, 'index.mjs');
    let def;
    try {
      def = defineConnector((await import(pathToFileURL(file).href)).default);
      const paddock = localClient(def.source, { ingest });
      const { enabled: _e, module: _m, ...own } = cfg ?? {};
      const r = await startConnector(def, { paddock, config: own, log });
      for (const [cmd, c] of Object.entries(commandsOf(def))) commands.register(`${def.source}.${cmd}`, (params, meta) => c.run(params, r.ctx, meta), { confirm: c.confirm, timeoutMs: c.timeoutSec ? c.timeoutSec * 1000 : undefined });
      running.push(r);
      log('info', 'paddock', `started connector ${name} (source: ${def.source})`);
    } catch (e) {
      log('error', 'paddock', `cannot start connector ${name} (${file}): ${e?.message ?? e}`);
      try { ingest.status(def?.source ?? name, { ok: false, error: 'Cannot start: ' + (e?.message ?? e) }); } catch {}
    }
  }
  return { running, stop() { for (const r of running) r.stop(); } };
}
