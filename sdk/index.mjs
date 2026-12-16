// connector を書くための入口（依存パッケージなし、Node 22.13 以降）。
//
//   import { defineConnector } from '<paddock>/sdk/index.mjs';
//   export default defineConnector({
//     source: 'my-source',
//     start(ctx) { ctx.every(30, async () => { await ctx.paddock.snapshot({ sections: [...], items: [...] }); }); },
//   });
//
// connector は Paddock のプロセスの中で動き、ctx.paddock で item を入れる（仕様は docs/connector.md）。
// Paddock の外から書く入口は無い（以前の connect() / ping() と、その先の HTTP・Unix socket の口は閉じた）。
// Paddock の外で集めたものは、ファイルに書いて connector に読ませる（手本は connectors/gh-triage）。
export * from './schema.mjs';
export { defineConnector, startConnector } from './runtime.mjs';
