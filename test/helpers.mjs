import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from '../src/config.mjs';
import { createPaddock } from '../src/server.mjs';
import { localClient } from '../src/connectors.mjs';

/** 要求を 1 つ送る。Host などのヘッダーを自由に付けたいので fetch は使わない。 */
export const send = (url, method, pathname, { headers = {}, body } = {}) => new Promise((resolve, reject) => {
  const opts = { method, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers } };
  const r = http.request(url + pathname, opts, (res) => {
    let text = '';
    res.setEncoding('utf8');
    res.on('data', (c) => { text += c; });
    res.on('end', () => { let json = null; try { json = JSON.parse(text); } catch { /* 本文なし */ } resolve({ status: res.statusCode, json, text }); });
  });
  r.on('error', reject);
  r.end(body === undefined ? undefined : JSON.stringify(body));
});

/**
 * 一時フォルダに DB を作って Paddock を起動する。opened には「開く」に渡された URL がたまる。
 *   req    … HTTP の要求をそのまま送る（ヘッダーは自分で付ける）
 *   ui     … 画面と同じヘッダーで送る
 *   client … connector が受け取る ctx.paddock と同じもの。テストが item を入れるのに使う（HTTP に item を書く口は無い）
 */
export async function startPaddock(t, { connectors = {}, log = () => {} } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'paddock-test-'));
  const config = { ...loadConfig({ data: dir, port: 0, env: { PADDOCK_CONFIG: path.join(dir, 'none.json') } }), connectors };
  const opened = [];
  const paddock = await createPaddock(config, { log, apiOptions: { platform: 'darwin', opener: async (url) => { opened.push(url); } } });
  const port = await paddock.listen();
  const url = `http://127.0.0.1:${port}`;
  t.after(async () => { await paddock.close(); rmSync(dir, { recursive: true, force: true }); });

  const req = (method, pathname, o) => send(url, method, pathname, o);
  const ui = (method, pathname, body) => req(method, pathname, { headers: method === 'GET' ? {} : { 'x-paddock': '1' }, body });
  const client = (source) => localClient(source, paddock);
  const board = async (query = '') => (await ui('GET', '/api/v1/board' + query)).json;
  const rows = async (query = '') => (await board(query)).groups.flatMap((g) => g.sections.flatMap((s) => s.items));
  return { paddock, url, port, dir, req, ui, client, board, rows, opened };
}

export const sections = [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }];
export const until = async (fn, ms = 3000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('待っても条件が満たされない');
    await new Promise((r) => setTimeout(r, 20));
  }
};
