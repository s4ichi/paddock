// HTTP の入口。相手にするのは、この Paddock のページ（画面）だけ。やることは「ページからの要求か確かめる」「commands / board の関数に渡す」だけ。
//
// HTTP から item は書けない。item を入れるのは、この Paddock の中で動く connector だけ（src/connectors.mjs。関数を直接呼ぶ）。
// 以前あった、外から書く口（token つきの HTTP と Unix socket）は閉じた。Paddock の外で集めたものは、ファイルに書いて
// connector に読ませる（docs/connector.md の「Paddock の外で集めたものを入れる」）。
// ページにできるのは、読む・ユーザーの状態（済み・後で・見ない）を変える・操作を起こす、の 3 つ。
// ページかどうかはヘッダーで見分けるので、防げるのはブラウザの中の別のページまで。TCP のポートに届くプロセスはページのふりができる
// （docs/DESIGN.md の「操作」）。それでも item は書けない。
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { ValidationError } from '../sdk/schema.mjs';
import { NotFound } from './ingest.mjs';
import { NeedsConfirm } from './commands.mjs';
import { buildBoard, itemView } from './board.mjs';
import { ROOT } from './config.mjs';

const run = promisify(execFile);
const MAX_BODY = 16 << 20;

const STATIC = {
  '/': ['index.html', 'text/html'],
  '/app.js': ['app.js', 'text/javascript'],
  '/md.js': ['md.js', 'text/javascript'],
  '/style.css': ['style.css', 'text/css'],
  '/icon.svg': ['icon.svg', 'image/svg+xml'],
};
const MANIFEST = JSON.stringify({
  name: 'Paddock', short_name: 'Paddock', start_url: '/', scope: '/', display: 'standalone',
  background_color: '#0d1117', theme_color: '#0d1117',
  icons: [{ src: '/icon.svg', sizes: 'any', type: 'image/svg+xml', purpose: 'any' }],
});

class Forbidden extends Error {}
class BadRequest extends Error {}

export function createApi({ store, ingest, commands, config, boot, platform = process.platform, opener = (url) => run('open', [url], { timeout: 5000 }) }) {
  const hostOk = (host) => {
    const name = String(host ?? '').replace(/:\d+$/, '');
    return config.allowHosts.includes(name);
  };

  /** この Paddock のページからの要求か。 */
  function fromPage(req) {
    if (!hostOk(req.headers.host)) return false;
    if (req.method === 'GET') return true;
    // 状態を変える要求は、このページだけが付ける独自ヘッダーと Origin を確かめる。独自ヘッダーを付けるとブラウザが
    // 事前確認を挟み、このサーバーは CORS を許さないので、別サイトのページからは届かない
    const origin = req.headers.origin;
    return req.headers['x-paddock'] === '1' && (!origin || origin === 'http://' + req.headers.host);
  }

  async function body(req) {
    const chunks = [];
    let size = 0;
    for await (const c of req) {
      size += c.length;
      if (size > MAX_BODY) throw new BadRequest('本文が大きすぎる');
      chunks.push(c);
    }
    if (!size) return {};
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch (e) { throw new BadRequest('本文が JSON として読めない: ' + e.message); }
  }

  // ブラウザで開く。開けるのは設定で許した行き先だけ。macOS では `open` に任せ、他ではページ側で開かせる
  async function openUrl(raw) {
    let u;
    try { u = new URL(raw ?? ''); } catch { throw new BadRequest('URL が不正: ' + raw); }
    const https = u.protocol === 'https:' && config.open.hosts.some((h) => u.hostname === h || u.hostname.endsWith('.' + h));
    if (!https && !config.open.schemes.includes(u.protocol)) throw new BadRequest(`開けない行き先: ${u.protocol}//${u.host}（設定の open.hosts / open.schemes に無い）`);
    if (platform !== 'darwin') return { fallback: true, url: u.href };
    await opener(u.href);
    return { ok: true };
  }

  // 以前の書き込み口（token つきの HTTP）に送ってきた相手に返す理由。古い設定のまま動いているものが、何が起きたか分かるように
  const CLOSED = '外から item を書く口は閉じた（item を入れるのは Paddock の中の connector だけ。外で集めたものはファイルに書いて connector に読ませる。docs/connector.md）';

  async function route(req, url) {
    const p = url.pathname, m = req.method;
    let x;

    if (p === '/api/v1/health') return { ok: true, name: 'paddock', boot, rev: store.rev() };

    if (p === '/api/v1/board' && m === 'GET') {
      const all = url.searchParams.get('all') === '1';
      // 画面は rev と boot が同じなら取り直さない。boot が変わる = Paddock が作り直された（ページも読み直す）
      if (url.searchParams.get('rev') === String(store.rev()) && url.searchParams.get('boot') === String(boot)) return { status: 304 };
      return buildBoard(store, { now: Date.now(), all, boot });
    }
    if ((x = /^\/api\/v1\/items\/(\d+)$/.exec(p)) && m === 'GET') {
      const v = itemView(store, Number(x[1]));
      if (!v) throw new NotFound(`item ${x[1]}`);
      return v;
    }
    if ((x = /^\/api\/v1\/items\/(\d+)\/user$/.exec(p)) && m === 'POST') return ingest.user(Number(x[1]), await body(req));
    if ((x = /^\/api\/v1\/items\/(\d+)\/open$/.exec(p)) && m === 'POST') {
      const v = itemView(store, Number(x[1]));
      if (!v?.url) throw new NotFound(`item ${x[1]} の url`);
      return openUrl(v.url);
    }
    if (p === '/api/v1/open' && m === 'POST') return openUrl((await body(req)).url);
    if ((x = /^\/api\/v1\/items\/(\d+)\/actions\/([\w.-]+)$/.exec(p)) && m === 'POST') {
      const b = await body(req);
      return commands.runItemAction(Number(x[1]), x[2], { values: b.values, confirmed: b.confirmed === true });
    }
    if ((x = /^\/api\/v1\/sources\/([\w.-]+)\/actions\/([\w.-]+)$/.exec(p)) && m === 'POST') {
      const b = await body(req);
      return commands.runSourceAction(x[1], x[2], { values: b.values, confirmed: b.confirmed === true });
    }
    // source の下にあった口（snapshot・items・commands …）は、item を書く・読むためのものだった。ページからも使えない
    if (p.startsWith('/api/v1/sources/')) throw new Forbidden(CLOSED);
    throw new NotFound(`${m} ${p}`);
  }

  return async function handle(req, res) {
    const send = (code, type, payload) => { res.writeHead(code, { 'content-type': type + '; charset=utf-8', 'cache-control': 'no-store' }); res.end(payload); };
    const json = (code, obj) => send(code, 'application/json', JSON.stringify(obj));
    try {
      // token を付けてきた相手は、以前の書き込み口を使おうとしている。token は見ない（もう無い）が、閉じたことは伝える
      if (!fromPage(req)) return json(403, { error: req.headers.authorization ? CLOSED : 'forbidden' });
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') return json(403, { error: 'forbidden' });
        if (url.pathname === '/manifest.webmanifest') return send(200, 'application/manifest+json', MANIFEST);
        const hit = STATIC[url.pathname];
        if (!hit) return json(404, { error: 'not found' });
        return send(200, hit[1], await readFile(path.join(ROOT, 'ui', hit[0])));
      }
      const out = await route(req, url);
      if (out?.status === 304) { res.writeHead(304); return res.end(); }
      json(200, out);
    } catch (e) {
      if (e instanceof ValidationError) return json(400, { error: e.message, errors: e.errors });
      if (e instanceof BadRequest) return json(400, { error: e.message });
      if (e instanceof Forbidden) return json(403, { error: e.message });
      if (e instanceof NotFound) return json(404, { error: e.message });
      if (e instanceof NeedsConfirm) return json(409, { error: e.message, need_confirm: e.preview });
      console.error(e);
      json(500, { error: String(e?.message ?? e) });
    }
  };
}
