// 見本の connector。item のフィールドをひととおり使う。動かし方: config.json の connectors に "demo": {} を足して Paddock を起動する。
// 新しい connector を書くときは、このファイルを写して source と中身を替える（説明は docs/connector.md）。
import { defineConnector } from '../../sdk/index.mjs';

const notes = []; // demo.note で足されたメモ

export default defineConnector({
  source: 'demo',
  title: 'Demo',

  async start(ctx) {
    const started = Date.now();
    await ctx.paddock.describe({
      pos: 900,
      expect_every_sec: ctx.config.intervalSec ?? 30,
      // source 全体への操作。画面の n（新規）に出る
      actions: [{ id: 'note', label: 'デモにメモを足す', type: 'demo.note', fields: [{ name: 'text', label: 'メモ', required: true }] }],
    });

    ctx.every(ctx.config.intervalSec ?? 30, async () => {
      // 「見ない」にされたものを読む。connector はこうしてユーザーの判断を知る
      const muted = new Set((await ctx.paddock.items({ user_status: 'muted' })).map((i) => i.key));
      ctx.log(`見ないことにされた item: ${muted.size} 件`);

      await ctx.paddock.snapshot({
        sections: [
          { id: 'todo', title: 'やること', group: 'Demo', pos: 900, tone: 'warn', headline: true },
          { id: 'info', title: '参考', group: 'Demo', pos: 901 },
        ],
        items: [
          {
            key: 'review-1011',                    // この source の中で変わらない名前
            section: 'todo',
            name: 'api#1011',                // 行の左の短い名前（url があればリンクになる）
            title: 'Timeout ミドルウェアを ContextTimeout に置き換える',
            url: 'https://github.com/example/api/pull/1011',
            state: 'review', tone: 'warn',         // 状態と、点の色
            tags: [{ text: '直接', tone: 'bad' }, 'medium'],
            summary: 'alice から直接依頼。本番で 200・空ボディが 5 件',
            badges: [{ text: 'CI ok', tone: 'ok' }, 'approved 0'],
            at: started - 3 * 3600e3,              // 右端の経過時間の起点
            revision: 'sha-abc123',                // これが変わると「済み」「後で」が外れて一覧に戻る
            details: [
              { name: 'why', title: 'なぜ', md: '本番で **200・空ボディ** が直近 30 日に 5 件。\n\n- handler 側で `ctx.Done()` を見ているか\n- timeout を 503/504 に変換しているか' },
              { name: 'pre-review', title: '事前レビュー', md: '重さ: medium（約 15 分）\n\n```go\nrouter.Use(middleware.ContextTimeout(30 * time.Second))\n```' },
            ],
            actions: [{ id: 'echo', label: 'デモの操作を実行', type: 'demo.echo', params: { message: 'review-1011 から' }, confirm: true }],
            data: { head_sha: 'abc123', additions: 383 }, // Paddock は解釈しない。connector が自分で読み返すためのもの
          },
          { key: 'reply-3041', section: 'todo', name: 'infra#3041', title: 'role.tf の質問に返信する', tags: ['返信'], badges: [{ text: 'CI failed', tone: 'bad' }], at: started - 86400e3 },
          { key: 'agent-1', section: 'info', name: 'demo agent', title: 'review-1011 を見ている', state: 'working', tone: 'info', links: [{ rel: 'works-on', source: 'demo', key: 'review-1011' }] },
          { key: 'bot-1', section: 'info', title: 'dependabot の依頼（一覧には出さない）', hidden: 'bot_author' },
          ...notes.map((text, n) => ({ key: 'note-' + n, section: 'info', title: text, tags: ['メモ'] })),
        ],
      });
    });
  },

  commands: {
    // type は「source.名前」→ demo.echo。返した値は操作の結果として記録される
    async echo({ message }, ctx, meta) {
      ctx.log('echo:', message, meta?.item?.key ?? '');
      return { echoed: message, from: meta?.item?.key ?? null };
    },
    async note({ text }, ctx) {
      notes.push(text);
      await ctx.paddock.upsert([{ key: 'note-' + (notes.length - 1), section: 'info', title: text, tags: ['メモ'] }]);
      return { notes: notes.length };
    },
  },
});
