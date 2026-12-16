import { ValidationError, isSourceId } from './schema.mjs';

const NAME = /^[a-z0-9][a-z0-9_.-]{0,63}$/;

/** connector の定義を検査して返す（書き間違いを起動時に見つける）。 */
export function defineConnector(def) {
  const errs = [];
  if (def === null || typeof def !== 'object') throw new ValidationError(['connector: must be `export default defineConnector({ source, start })`']);
  if (!isSourceId(def.source)) errs.push(`source: ${JSON.stringify(def.source)} is not a valid name (lowercase letters, digits, _ . - only, starting with a letter or digit)`);
  if (def.title !== undefined && typeof def.title !== 'string') errs.push('title: must be a string');
  if (def.start !== undefined && typeof def.start !== 'function') errs.push('start: must be a function');
  if (!def.start && !def.commands) errs.push('needs start or commands');
  for (const [name, c] of Object.entries(def.commands ?? {})) {
    if (!NAME.test(name)) errs.push(`commands.${name}: name must use lowercase letters, digits, _ . - only`);
    if (typeof c !== 'function' && typeof c?.run !== 'function') errs.push(`commands.${name}: must be a function or { run, confirm, timeoutSec }`);
  }
  if (errs.length) throw new ValidationError(errs);
  return def;
}

export function commandsOf(def) {
  return Object.fromEntries(Object.entries(def.commands ?? {}).map(([name, c]) => [name,
    typeof c === 'function' ? { run: c, confirm: false } : { run: c.run, confirm: !!c.confirm, timeoutSec: c.timeoutSec }]));
}

/**
 * connector を起動する。
 *   paddock … ctx.paddock になる（src/connectors.mjs の localClient。書く先はその connector の source だけ）
 * 返す { stop, settled }: settled は「最初の 1 回が全部終わった」ときに解決する。
 */
export async function startConnector(rawDef, { paddock, config = {}, log = (level, source, ...a) => console.error(`${level} [${source}]`, ...a) } = {}) {
  const def = defineConnector(rawDef);
  const ac = new AbortController();
  const timers = new Set();
  const first = [];

  const ctx = {
    source: def.source,
    config,
    paddock,
    signal: ac.signal,
    log: (...a) => log('info', def.source, ...a),
    /**
     * fn をすぐ 1 回、その後 sec 秒おきに実行する（前の回が終わってから数える。重ならない）。
     * 失敗したら理由を Paddock に知らせ（画面に出る）、次の回でまた試す。成功したら「動いている」に戻す。
     */
    every(sec, fn) {
      let failing = false;
      const tick = async () => {
        if (ac.signal.aborted) return;
        try {
          await fn();
          if (failing) { failing = false; await paddock.status({ ok: true }); }
        } catch (e) {
          failing = true;
          log('error', def.source, 'failed:', e?.message ?? e);
          await paddock.status({ ok: false, error: String(e?.message ?? e) }).catch(() => {});
        }
        if (ac.signal.aborted) return;
        const t = setTimeout(() => { timers.delete(t); tick(); }, sec * 1000);
        timers.add(t);
      };
      first.push(tick());
    },
  };

  if (def.title) await paddock.describe({ title: def.title });
  if (def.start) await def.start(ctx);

  return {
    def, ctx, commands: commandsOf(def),
    settled: Promise.all(first).then(() => {}),
    stop() { ac.abort(); for (const t of timers) clearTimeout(t); timers.clear(); },
  };
}
