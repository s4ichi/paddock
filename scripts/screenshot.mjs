#!/usr/bin/env node
//   node scripts/screenshot.mjs [OUT]   場面ごとに OUT/<場面>.png（動きの場面は .gif）を書く。OUT の既定はリポジトリ直下の screenshots/
import { execFile, spawn } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mock } from 'node:test';
import { promisify } from 'node:util';
import { loadConfig, ROOT } from '../src/config.mjs';
import { createPaddock } from '../src/server.mjs';
import { gif } from './gif.mjs';
import { which } from './launchd.mjs';

const ROW_WITH_PRE_REVIEW = 'api#101';
const ROW_WITH_ACTION = 'api#1011';
const ROWS_DRAWN = "document.querySelector('.row')";
const DIALOG_OPEN = "document.querySelector('#overlay:not([hidden]) .opt')";
const HELP_OPEN = "document.querySelector('#overlay:not([hidden]) .keys')";
const detailsLoaded = (count) => `[...document.querySelectorAll('.review')].filter((r) => r.querySelector('h4.part')).length === ${count}`;
const VIEWPORT = { width: 1280, height: 800 };
const SCENES = [
  { name: 'board', steps: [], ready: ROWS_DRAWN },
  { name: 'details', steps: [{ click: ROW_WITH_PRE_REVIEW }, { key: 'f' }, { click: ROW_WITH_ACTION }, { key: 'f' }], ready: detailsLoaded(2) },
  { name: 'row', steps: [{ click: ROW_WITH_ACTION }, { key: 'f' }], ready: detailsLoaded(1), view: ROW_WITH_ACTION },
  { name: 'action', steps: [{ click: ROW_WITH_ACTION }, { key: 'f' }, { key: 'a' }], ready: DIALOG_OPEN, view: ROW_WITH_ACTION },
  { name: 'help', steps: [{ key: 'h', ctrl: true }], ready: HELP_OPEN, viewportOnly: true },
  { name: 'board-light', theme: 'light', steps: [], ready: ROWS_DRAWN },
  // 上のほうの行を開くと、下の行が押し下げられる様子も見える
  { name: 'motion', steps: [{ click: ROW_WITH_PRE_REVIEW }], ready: ROWS_DRAWN, motion: [{ key: 'f', ready: detailsLoaded(1) }, { key: 'h', ctrl: true, ready: HELP_OPEN }] },
];
// motion の GIF は実際の 2 倍の遅さ（15ms を 3/100 秒で見せる）。ui/style.css の動きは長くて 220ms
const MOTION_STEP_MS = 15;
const MOTION_END_MS = 240;
const MOTION_FRAME_CS = 3;
const MOTION_HOLD_CS = 120;
const CHROME_NAMES = ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser', 'Google Chrome'];
const CHROME_PATH = [process.env.PATH, '/Applications/Google Chrome.app/Contents/MacOS'].filter(Boolean).join(path.delimiter);
const WAIT_MS = 20_000;
const RETRY_MS = 100;
const fx = (...p) => path.join(ROOT, 'test', 'fixtures', ...p);

const out = path.resolve(process.argv[2] ?? path.join(ROOT, 'screenshots'));
const chromeBin = process.env.CHROME || CHROME_NAMES.map((name) => which(name, CHROME_PATH)).find(Boolean);
if (!chromeBin) {
  console.error('screenshot: Chrome が見つからない。CHROME=<Chrome の実行ファイル> で場所を指定する');
  process.exit(1);
}

mock.timers.enable({ apis: ['Date'], now: Date.parse(JSON.parse(readFileSync(fx('gh-triage', 'raw.json'), 'utf8')).now) });

const tmp = mkdtempSync(path.join(os.tmpdir(), 'paddock-shot-'));
let paddock = null, chrome = null, pageError = null, loads = 0;
const pending = new Map();
let nextId = 1;

function receive(msg) {
  const p = pending.get(msg.id);
  if (p) {
    pending.delete(msg.id);
    clearTimeout(p.timer);
    return msg.error ? p.reject(new Error(`${p.method}: ${msg.error.message}`)) : p.resolve(msg.result);
  }
  if (msg.method === 'Page.loadEventFired') loads++;
  if (msg.method === 'Runtime.exceptionThrown') {
    const d = msg.params.exceptionDetails;
    pageError ??= `ページで例外: ${d.exception?.description ?? d.text}（${d.url ?? ''}:${d.lineNumber}）`;
  }
}
function send(method, params = {}, sessionId) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} に Chrome が ${WAIT_MS / 1000} 秒答えない`)); }, WAIT_MS);
    pending.set(id, { method, resolve, reject, timer });
    chrome.stdio[3].write(JSON.stringify({ id, method, params, sessionId }) + '\0');
  });
}
// --remote-debugging-pipe: Chrome は fd 3 から読み fd 4 に書く。どちらも NUL で区切った JSON
function startChrome() {
  chrome = spawn(chromeBin, [
    '--headless', '--remote-debugging-pipe', `--user-data-dir=${path.join(tmp, 'chrome')}`,
    '--no-first-run', '--no-default-browser-check', '--hide-scrollbars', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  chrome.stdio[2].on('data', (c) => { stderr = (stderr + c).slice(-2000); });
  chrome.stdio[3].on('error', () => {}); // Chrome が先に終わったときの EPIPE。理由は下の exit で言う
  let parts = [];
  chrome.stdio[4].on('data', (chunk) => {
    for (let i; (i = chunk.indexOf(0)) >= 0; chunk = chunk.subarray(i + 1)) {
      parts.push(chunk.subarray(0, i));
      receive(JSON.parse(Buffer.concat(parts).toString('utf8')));
      parts = [];
    }
    parts.push(chunk);
  });
  const gone = (why) => { for (const p of pending.values()) { clearTimeout(p.timer); p.reject(new Error([why, stderr.trim()].filter(Boolean).join('\n'))); } pending.clear(); };
  chrome.on('error', (e) => gone(`Chrome を起動できない: ${e.message}`));
  chrome.on('exit', (code, signal) => gone(`Chrome が終了した（${signal ?? code}）`));
}
async function stopChrome() {
  if (!chrome || chrome.exitCode !== null || chrome.signalCode !== null || chrome.pid === undefined) return;
  const exited = new Promise((r) => chrome.once('exit', r));
  chrome.kill();
  const t = setTimeout(() => chrome.kill('SIGKILL'), 5000);
  await exited;
  clearTimeout(t);
}

async function until(scene, what, fn) {
  for (let left = WAIT_MS / RETRY_MS; ; left--) {
    if (pageError) throw new Error(`${scene}: ${pageError}`);
    const v = await fn();
    if (v) return v;
    if (left <= 0) throw new Error(`${scene}: ${what} を ${WAIT_MS / 1000} 秒待っても満たされない`);
    await new Promise((r) => setTimeout(r, RETRY_MS));
  }
}
// 既定はページと同じダーク。テーマは選んでいなければ prefers-color-scheme で決まる。
// 静止画は動きを止めて、動き終えた画面を撮る。motion は動きを 1 コマずつ進めて撮り、GIF にする
// view: その行がヘッダーのすぐ下に来るまでスクロールし、見えている画面を撮る
async function page(session, url, scene, { theme = 'dark', motion = false } = {}) {
  const evaluate = async (expression) => {
    const r = await send('Runtime.evaluate', { expression, returnByValue: true }, session);
    if (r.exceptionDetails) throw new Error(`${scene}: ${expression} が例外: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
    return r.result.value;
  };
  await send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }, { name: 'prefers-reduced-motion', value: motion ? 'no-preference' : 'reduce' }] }, session);
  const loaded = loads;
  const nav = await send('Page.navigate', { url }, session);
  if (nav.errorText) throw new Error(`${scene}: ${url} を開けない: ${nav.errorText}`);
  await until(scene, `${url} の読み込み`, () => loads > loaded);
  const shoot = async (params) => {
    const shot = await send('Page.captureScreenshot', { format: 'png', ...params }, session);
    if (pageError) throw new Error(`${scene}: ${pageError}`);
    return Buffer.from(shot.data, 'base64');
  };
  return {
    evaluate, shoot,
    ready: (expression) => until(scene, expression, () => evaluate(expression)),
    async act(step) {
      if (step.key) {
        for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: step.key, modifiers: step.ctrl ? 2 : 0, text: type === 'keyDown' && !step.ctrl ? step.key : undefined }, session);
        return;
      }
      await until(scene, `行 ${step.click}`, () => evaluate(`(() => {
        const row = [...document.querySelectorAll('.row')].find((r) => r.querySelector('.name').textContent === ${JSON.stringify(step.click)});
        row?.click();
        return !!row;
      })()`));
    },
    view: (name) => evaluate(`(() => {
      const row = [...document.querySelectorAll('.row')].find((r) => r.querySelector('.name').textContent === ${JSON.stringify(name)});
      const head = document.querySelector('header').offsetHeight;
      window.scrollTo(0, row.getBoundingClientRect().top + window.scrollY - head - 8);
      // ページの終わりで止まると、ヘッダーの下端に行がかかって半分隠れる。そのときはその行が見えるところまで戻す
      const hidden = [...document.querySelectorAll('main > *')].find((e) => { const r = e.getBoundingClientRect(); return r.top < head && r.bottom > head; });
      if (hidden) window.scrollBy(0, hidden.getBoundingClientRect().top - head - 8);
    })()`),
  };
}

async function still(session, url, { name, steps, ready, viewportOnly = false, view, theme }) {
  const p = await page(session, url, name, { theme });
  for (const step of steps) await p.act(step);
  await p.ready(ready);
  if (view) {
    await p.view(view);
    return p.shoot();
  }
  await p.evaluate('window.scrollTo(0, 0)');
  // position: fixed の層（ダイアログの背景）は、ページ全体を撮っても viewport の分しか覆わない
  const size = viewportOnly ? VIEWPORT : (await send('Page.getLayoutMetrics', {}, session)).cssContentSize;
  return p.shoot({ captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 } });
}

// 操作のたびに、ページの動きをすべて止めて MOTION_STEP_MS ずつ進めて撮る。時計に頼らないので、毎回同じコマになる
async function motion(session, url, { name, steps, view, ready, motion: moves }) {
  const p = await page(session, url, name, { motion: true });
  for (const step of steps) await p.act(step);
  await p.ready(ready);
  if (view) await p.view(view);
  const frames = [{ png: await p.shoot(), delay: MOTION_HOLD_CS }];
  // 前の操作の動きは止めたまま残る。進めるのはこの操作で始まった動きだけ
  const fresh = '(window.seen ??= new Set(), document.getAnimations().filter((a) => !window.seen.has(a)))';
  for (const move of moves) {
    await p.evaluate('window.seen = new Set(document.getAnimations())');
    await p.act(move);
    await p.ready(`(${move.ready}) && ${fresh}.length > 0`);
    for (let t = 0; t <= MOTION_END_MS; t += MOTION_STEP_MS) {
      await p.evaluate(`${fresh}.forEach((a) => { a.pause(); a.currentTime = ${t} + a.effect.getTiming().delay; })`);
      frames.push({ png: await p.shoot(), delay: MOTION_FRAME_CS });
    }
    frames.at(-1).delay = MOTION_HOLD_CS;
  }
  return gif(frames);
}

try {
  const cache = path.join(tmp, 'gh-triage');
  cpSync(fx('gh-triage', 'cache'), cache, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('PADDOCK_')));
  await promisify(execFile)(process.execPath, [path.join(ROOT, '.claude', 'skills', 'gh-triage', 'scripts', 'collect.mjs'), '--from-raw', fx('gh-triage', 'raw.json')], { env: { ...env, GH_TRIAGE_CACHE: cache } });

  const connectors = {
    herdr: { hcSnapshot: fx('hc.json'), appSnapshot: fx('app.json'), git: false },
    'gh-triage': { cache },
    logseq: { path: fx('logseq') },
    demo: {},
  };
  const data = path.join(tmp, 'data');
  paddock = await createPaddock({ ...loadConfig({ data, port: 0, env: { PADDOCK_CONFIG: path.join(data, 'none.json') } }), connectors });
  const url = `http://127.0.0.1:${await paddock.listen()}/`;
  await until('起動', 'すべての connector の行', async () => {
    const b = await (await fetch(url + 'api/v1/board')).json();
    const bad = b.sources.find((s) => !s.ok);
    if (bad) throw new Error(`connector ${bad.id} が失敗: ${bad.error}`);
    return Object.keys(connectors).every((id) => b.groups.some((g) => g.sections.some((s) => s.source === id && s.items.length)));
  });

  startChrome();
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  await Promise.all(['Page.enable', 'Runtime.enable'].map((m) => send(m, {}, sessionId)));
  await send('Emulation.setDeviceMetricsOverride', { ...VIEWPORT, deviceScaleFactor: 1, mobile: false }, sessionId);

  mkdirSync(out, { recursive: true });
  for (const s of SCENES) {
    const file = path.join(out, s.name + (s.motion ? '.gif' : '.png'));
    writeFileSync(file, await (s.motion ? motion : still)(sessionId, url, s));
    console.log(file);
  }
} catch (e) {
  console.error(`screenshot: ${e.message}`);
  process.exitCode = 1;
} finally {
  await stopChrome();
  await paddock?.close();
  rmSync(tmp, { recursive: true, force: true });
}
