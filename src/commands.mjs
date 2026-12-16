import { ValidationError } from '../sdk/schema.mjs';
import { NotFound } from './ingest.mjs';

const TIMEOUT_MS = 30_000;

export class NeedsConfirm extends Error {
  constructor(preview) { super('実行前の確認が要る'); this.name = 'NeedsConfirm'; this.preview = preview; }
}

const itemRef = (i) => (i ? { id: i.id, source: i.source, key: i.key, title: i.body.title, url: i.body.url ?? null } : null);

export function createCommands(store, { now = Date.now } = {}) {
  const handlers = new Map();

  function resolve(action, values = {}) {
    const params = { ...(action.params ?? {}) };
    const errs = [];
    for (const f of action.fields ?? []) {
      const v = values[f.name] ?? f.value ?? '';
      if (typeof v !== 'string') errs.push(`${f.name}: 文字列で送る`);
      else if (f.required && !v.trim()) errs.push(`${f.label}: 入力が要る`);
      else if (v !== '') params[f.name] = v;
    }
    if (errs.length) throw new ValidationError(errs);
    return params;
  }

  async function run(action, { item = null, values, confirmed = false } = {}) {
    const params = resolve(action, values);
    const handler = handlers.get(action.type);
    const executor = action.type.split('.')[0];
    const t = now();
    if (!handler) {
      const id = store.createCommand({ executor, type: action.type, params, item_id: item?.id, status: 'running' }, t);
      store.finishCommand(id, { ok: false, error: `${action.type} を実行する connector（${executor}）が、この Paddock で動いていない（設定の connectors に ${executor} があるか、起動に失敗していないかを見る）` }, t);
      return store.command(id);
    }
    if ((action.confirm || handler.confirm) && !confirmed) throw new NeedsConfirm({ label: action.label, type: action.type, params });
    const id = store.createCommand({ executor, type: action.type, params, item_id: item?.id, status: 'running' }, t);
    let timer;
    const limit = handler.timeoutMs ?? TIMEOUT_MS;
    try {
      const result = await Promise.race([
        handler.run(params, { item }),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${limit / 1000} 秒で終わらなかった`)), limit); }),
      ]);
      store.finishCommand(id, { ok: true, result: result ?? null }, now());
    } catch (e) {
      store.finishCommand(id, { ok: false, error: String(e?.message ?? e).slice(0, 2000) }, now());
    } finally { clearTimeout(timer); }
    return store.command(id);
  }

  return {
    register(type, fn, { confirm = false, timeoutMs } = {}) { handlers.set(type, { run: fn, confirm, timeoutMs }); },
    handles(type) { return handlers.has(type); },

    runItemAction(itemId, actionId, opts = {}) {
      const item = store.itemById(itemId);
      if (!item || item.gone_at != null) throw new NotFound(`item ${itemId}`);
      const action = (item.body.actions ?? []).find((a) => a.id === actionId);
      if (!action) throw new NotFound(`item ${itemId} の action ${actionId}`);
      return run(action, { ...opts, item: itemRef(item) });
    },
    runSourceAction(source, actionId, opts = {}) {
      const action = (store.source(source)?.actions ?? []).find((a) => a.id === actionId);
      if (!action) throw new NotFound(`${source} の action ${actionId}`);
      return run(action, opts);
    },
  };
}
