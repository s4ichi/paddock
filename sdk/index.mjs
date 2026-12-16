// connector を書くための入口（依存パッケージなし、Node 22.13 以降）。
//
//   import { defineConnector } from '<paddock>/sdk/index.mjs';
//   export default defineConnector({
//     source: 'my-source',
//     start(ctx) { ctx.every(30, async () => { await ctx.paddock.snapshot({ sections: [...], items: [...] }); }); },
//   });
//
// connector は Paddock のプロセスの中で動き、ctx.paddock で item を入れる（仕様は docs/connector.md）。
export * from './schema.mjs';
export { defineConnector, startConnector } from './runtime.mjs';
