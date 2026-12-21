// herdr（Herdr.app / herdr-core）の agent を Paddock に入れる同梱 connector。
// Mac のローカルにしか無い情報源で、数秒の鮮度と Paddock からの操作（タブを開く・セッションを起こす）が要る。
//
// 決めたこと:
// 1. source は herdr。`hc ls --json` が毎回いまの全ターミナルを返すので snapshot。
// 2. 読むのは `hc ls --json`・`hc get`・`herdr-app ls` と、作業ディレクトリの git ブランチ。
// 3. key は hc のターミナルのアドレス（t...）。
// 4. 節（group: Agents（herdr）、pos 100 番台）は状態ごと: needs you → done · unseen → working → idle → unknown。
//    idle の中は手が空いたのが新しい順（時刻が分からないものは最後）。
// 5. 起こした端末には LINK_LABEL（値は「source|key」）を付け、その item と links で結ぶ。
// 6. hidden と revision は使わない。操作: 行ごとに「Herdr で開く」（herdr.focus）、source 全体に「新しいセッション」（herdr.launch。必ず確認が入る）。
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { defineConnector } from '../../sdk/index.mjs';

const run = promisify(execFile);
const SHELLS = new Set(['zsh', 'bash', 'fish', 'sh', 'nu']);
const GROUP = 'Agents (herdr)';
const SECTIONS = [
  { id: 'blocked', title: 'needs you', tone: 'bad', headline: true },
  { id: 'done', title: 'done · unseen', tone: 'ok', headline: true },
  { id: 'working', title: 'working', tone: 'info', headline: true },
  { id: 'idle', title: 'idle', headline: true },
  { id: 'unknown', title: 'unknown', tone: 'dim' },
].map((s, n) => ({ ...s, group: GROUP, pos: 100 + n }));
const TONE = { blocked: 'bad', done: 'ok', working: 'info', idle: 'dim', unknown: 'dim' };
const TEMPLATE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const LINK_LABEL = 'paddock.item';

const readJson = async (file) => JSON.parse(await readFile(file, 'utf8'));
const cleanTitle = (raw) => raw.replace(/^[\s⠀-⣿✳✻✽✶✢·*•◐◓◑◒]+/u, '').trim(); // 先頭のスピナー記号は落とす

async function runJson(cmd, args) {
  try {
    return JSON.parse((await run(cmd, args, { timeout: 5000, maxBuffer: 32 << 20 })).stdout);
  } catch (e) {
    const name = [cmd, ...args].join(' ');
    if (e.code === 'ENOENT') throw new Error(cmd + ' command not found');
    if (e.killed) throw new Error(`${name} did not respond (${e.signal ?? 'timeout'}, stopped after 5 seconds)`);
    if (e instanceof SyntaxError) throw new Error(name + ' output is not JSON: ' + e.message);
    const detail = String(e.stderr || e.stdout || '').trim().split('\n').slice(-3).join(' / ');
    throw new Error(`${name} failed (exit ${e.code})` + (detail ? ': ' + detail : ''));
  }
}

/**
 * `hc run` に渡す引数を作る。herdr の API は「つながれば何でも実行できる」ので、ここで入口を絞る:
 * 起こせるのはテンプレート名だけ（任意のシェル行は受けない）、引数はシェルを通さず 1 つずつ渡す。
 */
export function launchArgs({ template, task, cwd, on, name } = {}, cfg = {}, item = null) {
  if (!TEMPLATE.test(template ?? '')) throw new Error('Invalid template name: ' + template);
  const allowed = cfg.launch?.templates;
  if (Array.isArray(allowed) && !allowed.includes(template)) throw new Error(`Template ${template} is not allowed by the config (connectors.herdr.launch.templates)`);
  if (typeof task !== 'string' || !task.trim()) throw new Error('The prompt (task) is empty');
  const args = ['run', '--bg'];
  if (cwd) args.push('--cwd', String(cwd));
  if (on) args.push('--on', String(on));
  if (name) args.push('--name', String(name));
  if (item) args.push('--label', `${LINK_LABEL}=${item.source}|${item.key}`);
  args.push('--', template, task);
  return args;
}

export default defineConnector({
  source: 'herdr',
  title: GROUP,

  async start(ctx) {
    const cfg = ctx.config;
    const seen = new Map();   // 状態が最後に変わった時刻。hc が status_ms を返さないときの控え
    const titles = new Map();
    const git = new Map();
    let note; // 注記は DB に残る。最初の回は必ず書いて、前の起動のものを残さない

    await ctx.paddock.describe({
      pos: 100,
      actions: [{
        id: 'launch', label: 'New session', type: 'herdr.launch',
        fields: [
          { name: 'template', label: 'Template (a name from hc templates)', required: true, value: cfg.launch?.template },
          { name: 'cwd', label: 'Working directory', value: cfg.launch?.cwd },
          { name: 'task', label: 'prompt', multiline: true, required: true },
        ],
      }],
    });
    for (const i of await ctx.paddock.items()) if (i.data?.seq) seen.set(i.key, { seq: i.data.seq, at: i.at ?? null });

    async function gitBranch(cwd) {
      if (!cwd || cfg.git === false) return undefined;
      const hit = git.get(cwd);
      if (hit && Date.now() - hit.at < 60_000) return hit.branch;
      const info = { at: Date.now() };
      try { info.branch = (await run('git', ['-C', cwd, 'rev-parse', '--abbrev-ref', 'HEAD'], { timeout: 3000 })).stdout.trim(); }
      catch { /* git 管理外、またはこのマシンから見えないパス */ }
      git.set(cwd, info);
      return info.branch;
    }
    // ターミナルのタイトル（Claude Code は作業内容の要約を入れる）と状態の変化時刻は、hc ls には無いので `hc get` で取る
    async function title(t, key) {
      if (cfg.hcSnapshot) return { title: cleanTitle(t.title ?? ''), status_ms: t.status_ms ?? null };
      const hit = titles.get(t.address);
      if (hit && hit.key === key && Date.now() - hit.at < 30_000) return hit;
      const info = { key, at: Date.now(), title: hit?.title ?? '', status_ms: hit?.status_ms ?? null };
      try {
        const j = await runJson('hc', ['get', t.address, '--json']);
        const x = j.terminal ?? j;
        const raw = [x.title, x.terminal_title, x.osc_title, x.window_title].find((v) => typeof v === 'string');
        info.title = raw == null ? '' : cleanTitle(raw);
        info.status_ms = typeof x.status_ms === 'number' ? x.status_ms : null;
        if (raw == null) info.keys = Object.keys(x).join(', ');
      } catch {}
      titles.set(t.address, info);
      return info;
    }

    ctx.every(cfg.intervalSec ?? 3, async () => {
      // Herdr GUI のターミナルは herdr-core（hc）が動かしている。`hc ls --json` が一覧の元で、
      // GUI 側の `herdr-app ls` が取れればその status を優先する（GUI は見た後の done を idle に戻して返す）
      const ls = cfg.hcSnapshot ? await readJson(cfg.hcSnapshot) : await runJson('hc', ['ls', '--json']);
      if (!Array.isArray(ls.terminals)) throw new Error('hc ls --json has no terminals (keys: ' + Object.keys(ls).join(', ') + ')');
      const app = new Map();
      const warnings = [];
      try {
        const tree = cfg.appSnapshot ? await readJson(cfg.appSnapshot) : await runJson('herdr-app', ['ls']);
        for (const sp of tree.spaces ?? []) for (const tb of sp.tabs ?? []) for (const t of tb.terminals ?? []) app.set(t.terminal, t);
      } catch (e) { warnings.push('Could not read the GUI state, showing the hc status: ' + e.message); }

      const now = Date.now();
      const live = ls.terminals.filter((t) => {
        const a = app.get(t.address);
        return t.state === 'live' && (a?.status || t.status || !SHELLS.has(a?.app || t.agent));
      });
      const agents = await Promise.all(live.map(async (t) => {
        const a = app.get(t.address);
        const status = a?.status || t.status || 'unknown';
        const seq = status + ':' + t.turn;
        const prev = seen.get(t.address);
        if (!prev) seen.set(t.address, { seq, at: null });
        else if (prev.seq !== seq) seen.set(t.address, { seq, at: now });
        const [space, ...tabParts] = String(t.where ?? '').split(' / ');
        const tab = tabParts.join(' / ');
        const [branch, info] = await Promise.all([gitBranch(t.cwd), title(t, seq)]);
        if (info.keys) warnings.push('hc get has no title (keys: ' + info.keys + ')');
        // タブ名と作業ディレクトリ名。名前を付けていないタブ（自動の番号）と、space 名と同じディレクトリ名は出さない
        const place = [!/^\d+$/.test(tab) && tab, t.cwd && path.basename(t.cwd) !== space && path.basename(t.cwd)].filter(Boolean).join(' · ');
        const agent = a?.app || t.agent || '';
        const since = info.status_ms ?? seen.get(t.address).at;
        const [linkSource, ...linkKey] = String(t.labels?.[LINK_LABEL] ?? '').split('|');
        const facts = [
          ['Title', info.title], ['space / tab', [space, tab].filter(Boolean).join(' / ')], ['Working directory', t.cwd], ['Branch', branch],
          ['agent', agent], ['Status', status + (a?.status && t.status && a.status !== t.status ? ` (GUI: ${a.status} / hc: ${t.status})` : '')],
          ['turn', t.turn], ['Terminal / pane', [t.address, a?.pane].filter(Boolean).join(' / ')],
        ].filter(([, v]) => v != null && v !== '');
        return {
          key: t.address,
          section: TONE[status] ? status : 'unknown',
          name: space || t.address,
          title: info.title || place || agent || t.address,
          summary: info.title ? place : '',
          state: status, tone: TONE[status] ?? 'dim',
          badges: [agent, t.address].filter(Boolean),
          at: since ?? undefined,
          details: [{ name: 'info', md: facts.map(([k, v]) => `- **${k}** ${v}`).join('\n') }],
          actions: [{ id: 'focus', label: 'Open in Herdr', type: 'herdr.focus', params: { terminal: t.address } }],
          links: linkSource && linkKey.length ? [{ rel: 'works-on', source: linkSource, key: linkKey.join('|') }] : [],
          data: { seq, cwd: t.cwd ?? null, branch: branch ?? null, turn: t.turn ?? null, tab, pane: a?.pane ?? null },
        };
      }));
      const keys = new Set(agents.map((x) => x.key));
      for (const m of [seen, titles]) for (const k of m.keys()) if (!keys.has(k)) m.delete(k);

      const order = (x) => SECTIONS.findIndex((s) => s.id === x.section);
      agents.sort((a, b) => order(a) - order(b) || (a.section === 'idle' ? (b.at ?? 0) - (a.at ?? 0) : 0));
      await ctx.paddock.snapshot({ sections: SECTIONS, items: agents });

      const next = [...new Set(warnings)].join(' / ') || null;
      if (next !== note) { note = next; await ctx.paddock.describe({ note }); }
    });
  },

  commands: {
    async focus({ terminal }) {
      if (!/^t[0-9a-z]+$/.test(terminal ?? '')) throw new Error('Invalid terminal: ' + terminal);
      const tree = await runJson('herdr-app', ['ls']);
      let hit;
      for (const sp of tree.spaces ?? []) for (const tb of sp.tabs ?? []) for (const t of tb.terminals ?? [])
        if (t.terminal === terminal) hit = { space: sp.id, tab: tb.id, pane: t.pane };
      if (!hit) throw new Error(terminal + ' is not in a Herdr tab (it was closed or runs outside the GUI)');
      for (const [cmd, flag, id] of [['space.select', '--id', hit.space], ['tab.select', '--id', hit.tab], ['pane.focus', '--pane', hit.pane]]) {
        if (id) await runJson('herdr-app', ['do', cmd, flag, String(id)]).catch((e) => { if (!e.message.includes('is not JSON')) throw e; });
      }
      if (process.platform === 'darwin') await run('open', ['-a', 'Herdr']).catch(() => {});
      return hit;
    },

    // hc は agent の準備ができるのを待ってから最初の指示を送る（既定で最長 30 秒）ので、待ち時間を長めに取る
    launch: {
      confirm: true,
      timeoutSec: 120,
      async run(params, ctx, meta) {
        const args = launchArgs(params, ctx.config, meta?.item);
        try {
          const { stdout } = await run('hc', args, { timeout: 110_000, maxBuffer: 1 << 20 });
          return { started: stdout.trim().split('\n').slice(-3).join(' / ') };
        } catch (e) {
          if (e.code === 'ENOENT') throw new Error('hc command not found');
          throw new Error('hc run failed: ' + String(e.stderr || e.message).trim().split('\n').slice(-3).join(' / '));
        }
      },
    },
  },
});
