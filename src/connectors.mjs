// connector を Paddock のプロセスの中で動かす。item を入れられるのは、ここで起動した connector だけ（外から書く口は無い）。
// connector は ctx.paddock のメソッドで書く・読む。中身は ingest の関数の呼び出しで、connector は DB にも HTTP にも直接触らない。
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { startConnector, commandsOf, defineConnector } from '../sdk/runtime.mjs';
import { ROOT } from './config.mjs';

/** ingest を、connector が受け取る ctx.paddock の形に包む。書く先は source で決まり、ほかの source には書けない。 */
export function localClient(source, { ingest }) {
  const wrap = (fn) => async (...a) => fn(...a); // どれも Promise を返し、例外は reject になる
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

/**
 * 設定の connectors を読み込んで起動する。
 *   { "herdr": {}, "logseq": { "path": "/Users/me/notes" }, "mine": { "module": "/abs/path/index.mjs" }, "off": { "enabled": false } }
 * module を省くと、この Paddock の connectors/<名前>/index.mjs を使う。1 つが起動に失敗しても他は動かす。
 */
export async function startConnectors({ config, ingest, commands, log = console.error }) {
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
      // 操作は「source 名.操作名」で登録する。画面から起こされたら、その場でこの connector の関数を呼ぶ
      for (const [cmd, c] of Object.entries(commandsOf(def))) commands.register(`${def.source}.${cmd}`, (params, meta) => c.run(params, r.ctx, meta), { confirm: c.confirm, timeoutMs: c.timeoutSec ? c.timeoutSec * 1000 : undefined });
      running.push(r);
      log(`[paddock] connector ${name}（source: ${def.source}）を起動した`);
    } catch (e) {
      log(`[paddock] connector ${name} を起動できない（${file}）: ${e?.message ?? e}`);
      // ログだけだと気づけないので、画面にも出す
      try { ingest.status(def?.source ?? name, { ok: false, error: '起動できない: ' + (e?.message ?? e) }); } catch { /* source 名として使えない名前 */ }
    }
  }
  return { running, stop() { for (const r of running) r.stop(); } };
}
