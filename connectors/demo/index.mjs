// 見本の connector。item のフィールドをひととおり使う。新しい connector を書くときは、このファイルを写して source と中身を替える（説明は docs/connector.md）。
import { defineConnector } from '../../sdk/index.mjs';

const notes = [];

export default defineConnector({
  source: 'demo',
  title: 'Demo',

  async start(ctx) {
    const started = Date.now();
    await ctx.paddock.describe({
      pos: 900,
      expect_every_sec: ctx.config.intervalSec ?? 30,
      actions: [{ id: 'note', label: 'Add a note to the demo', type: 'demo.note', fields: [{ name: 'text', label: 'Note', required: true }] }],
    });

    ctx.every(ctx.config.intervalSec ?? 30, async () => {
      const muted = new Set((await ctx.paddock.items({ user_status: 'muted' })).map((i) => i.key));
      ctx.log(`Muted items: ${muted.size}`);

      await ctx.paddock.snapshot({
        sections: [
          { id: 'todo', title: 'To do', group: 'Demo', pos: 900, tone: 'warn', headline: true },
          { id: 'info', title: 'Reference', group: 'Demo', pos: 901 },
        ],
        items: [
          {
            key: 'review-1011',
            section: 'todo',
            name: 'api#1011',
            title: 'Replace the Timeout middleware with ContextTimeout',
            url: 'https://github.com/example/api/pull/1011',
            state: 'review', tone: 'warn',
            tags: [{ text: 'Direct', tone: 'bad' }, 'medium'],
            summary: 'Direct request from alice. 5 empty 200 responses in production',
            badges: [{ text: 'CI ok', tone: 'ok' }, 'approved 0'],
            at: started - 3 * 3600e3,
            revision: 'sha-abc123',
            details: [
              { name: 'why', title: 'Why', md: '5 **empty 200 responses** in production in the last 30 days.\n\n- Does the handler check `ctx.Done()`?\n- Is the timeout turned into a 503/504?' },
              { name: 'pre-review', title: 'Pre-review', md: 'Weight: medium (about 15 min)\n\n```go\nrouter.Use(middleware.ContextTimeout(30 * time.Second))\n```' },
            ],
            actions: [{ id: 'echo', label: 'Run the demo action', type: 'demo.echo', params: { message: 'from review-1011' }, confirm: true }],
            data: { head_sha: 'abc123', additions: 383 },
          },
          { key: 'reply-3041', section: 'todo', name: 'infra#3041', title: 'Reply to the question on role.tf', tags: ['Reply'], badges: [{ text: 'CI failed', tone: 'bad' }], at: started - 86400e3 },
          { key: 'agent-1', section: 'info', name: 'demo agent', title: 'Looking at review-1011', state: 'working', tone: 'info', links: [{ rel: 'works-on', source: 'demo', key: 'review-1011' }] },
          { key: 'bot-1', section: 'info', title: 'Request from dependabot (not shown in the list)', hidden: 'bot_author' },
          ...notes.map((text, n) => ({ key: 'note-' + n, section: 'info', title: text, tags: ['Note'] })),
        ],
      });
    });
  },

  commands: {
    async echo({ message }, ctx, meta) {
      ctx.log('echo:', message, meta?.item?.key ?? '');
      return { echoed: message, from: meta?.item?.key ?? null };
    },
    async note({ text }, ctx) {
      notes.push(text);
      await ctx.paddock.upsert([{ key: 'note-' + (notes.length - 1), section: 'info', title: text, tags: ['Note'] }]);
      return { notes: notes.length };
    },
  },
});
