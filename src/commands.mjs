// Paddock から外へ作用する操作（command）。type は「実行する connector の source 名.操作名」（herdr.focus など）。
// 実行するのは、この Paddock の中で動いている connector が登録した関数。その場で実行し、結果を返す。
// 登録が無い操作（その connector が設定に無い・起動できなかった）は、待たせずに失敗にする。
// 何を実行するか（type と params）は item / source に connector が書いた action から取る。画面が送れるのは
// 「どの action か」と、action が fields で宣言した入力値だけ。
import { ValidationError } from '../sdk/schema.mjs';
import { NotFound } from './ingest.mjs';

const TIMEOUT_MS = 30_000;

export class NeedsConfirm extends Error {
  constructor(preview) { super('実行前の確認が要る'); this.name = 'NeedsConfirm'; this.preview = preview; }
}

// 実行する側に渡す「どの item からの操作か」
const itemRef = (i) => (i ? { id: i.id, source: i.source, key: i.key, title: i.body.title, url: i.body.url ?? null } : null);

export function createCommands(store, { now = Date.now } = {}) {
  const handlers = new Map(); // type -> { run, confirm, timeoutMs }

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
    if (!handler) { // 実行できないものに、確認は求めない
      const id = store.createCommand({ executor, type: action.type, params, item_id: item?.id, status: 'running' }, t);
      store.finishCommand(id, { ok: false, error: `${action.type} を実行する connector（${executor}）が、この Paddock で動いていない（設定の connectors に ${executor} があるか、起動に失敗していないかを見る）` }, t);
      return store.command(id);
    }
    // 確認が要るかは、action の申告と実行側の申告のどちらかで決まる（item を書いた connector が confirm を外しても、実行側が要ると言えば要る）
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
    /** connector の実行関数を登録する。confirm: true なら必ず画面で確認してから走る。timeoutMs を過ぎたら失敗にする（既定 30 秒）。 */
    register(type, fn, { confirm = false, timeoutMs } = {}) { handlers.set(type, { run: fn, confirm, timeoutMs }); },
    handles(type) { return handlers.has(type); },

    /** item に付いた action を実行する。 */
    runItemAction(itemId, actionId, opts = {}) {
      const item = store.itemById(itemId);
      if (!item || item.gone_at != null) throw new NotFound(`item ${itemId}`);
      const action = (item.body.actions ?? []).find((a) => a.id === actionId);
      if (!action) throw new NotFound(`item ${itemId} の action ${actionId}`);
      return run(action, { ...opts, item: itemRef(item) });
    },
    /** source 全体への action（新しいセッションを起こす、など）を実行する。 */
    runSourceAction(source, actionId, opts = {}) {
      const action = (store.source(source)?.actions ?? []).find((a) => a.id === actionId);
      if (!action) throw new NotFound(`${source} の action ${actionId}`);
      return run(action, opts);
    },
  };
}
