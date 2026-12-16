// 画面に渡す一覧を DB から組み立てる。ここは並べるだけで、item の中身（PR か agent か）は見ない。
const STALE_FACTOR = 2; // 想定の間隔の 2 倍たっても来なければ「古い」と出す

const brief = (i, sectionTitle) => ({ id: i.id, source: i.source, name: i.body.name ?? null, title: i.body.title, state: i.body.state ?? null, tone: i.body.tone ?? null, section: sectionTitle ?? i.section });

export function buildBoard(store, { now = Date.now(), all = false, boot = 0 } = {}) {
  const sections = store.sections();
  const sectionOf = new Map(sections.map((s) => [s.source + '\0' + s.id, s]));
  const items = store.items();
  const byKey = new Map(items.map((i) => [i.source + '\0' + i.key, i]));
  const detailNames = new Map();
  for (const d of store.detailNames()) (detailNames.get(d.item_id) ?? detailNames.set(d.item_id, []).get(d.item_id)).push({ name: d.name, title: d.title });

  // links は両方向に見せる（agent から PR へ張ってあれば、PR の行にも agent が出る）。相手がまだ居なければ出さないだけ
  const linked = new Map();
  const link = (from, to, rel, dir) => (linked.get(from.id) ?? linked.set(from.id, []).get(from.id))
    .push({ rel, dir, ...brief(to, sectionOf.get(to.source + '\0' + to.section)?.title) });
  for (const i of items) for (const l of i.body.links ?? []) {
    const to = byKey.get(l.source + '\0' + l.key);
    if (to && to.id !== i.id) { link(i, to, l.rel, 'out'); link(to, i, l.rel, 'in'); }
  }

  const sources = new Map(store.sources().map((s) => [s.id, {
    id: s.id, title: s.title, note: s.note, ok: s.ok, error: s.error, last_sync_at: s.last_sync_at, actions: s.actions,
    stale: !!(s.expect_every_sec && s.last_sync_at && now - s.last_sync_at > s.expect_every_sec * 1000 * STALE_FACTOR),
    hidden: {}, user_hidden: {},
  }]));

  const rows = new Map(); // section -> items
  for (const i of items) {
    const src = sources.get(i.source);
    const snoozed = i.user.status === 'snoozed' && (i.user.snooze_until ?? 0) > now;
    const userHidden = i.user.status === 'done' || i.user.status === 'muted' || snoozed ? i.user.status : null;
    const hidden = i.body.hidden ?? null;
    if (hidden) src.hidden[hidden] = (src.hidden[hidden] ?? 0) + 1;
    else if (userHidden) src.user_hidden[userHidden] = (src.user_hidden[userHidden] ?? 0) + 1;
    if ((hidden || userHidden) && !all) continue;
    const { data: _data, links: _links, hidden: _hidden, ...body } = i.body;
    const k = i.source + '\0' + i.section;
    (rows.get(k) ?? rows.set(k, []).get(k)).push({
      id: i.id, source: i.source, key: i.key, ...body,
      details: detailNames.get(i.id) ?? [], linked: linked.get(i.id) ?? [],
      user: { status: snoozed || i.user.status !== 'snoozed' ? i.user.status : 'open', snooze_until: i.user.snooze_until, pinned: i.user.pinned, note: i.user.note },
      ...(hidden ? { hidden } : {}), updated_at: i.updated_at,
    });
  }

  // 節が消えたのに item が残っている、という食い違いがあっても item は見せる（節の id を題にする）
  for (const k of rows.keys()) if (!sectionOf.has(k)) {
    const [source, id] = k.split('\0');
    sectionOf.set(k, { source, id, title: id, group: null, pos: 1e9, tone: null, headline: false });
  }
  const groups = new Map();
  for (const [k, s] of [...sectionOf].sort((a, b) => a[1].pos - b[1].pos)) {
    const title = s.group ?? sources.get(s.source)?.title ?? s.source;
    const g = groups.get(title) ?? groups.set(title, { title, pos: s.pos, sections: [] }).get(title);
    g.sections.push({ source: s.source, id: s.id, title: s.title, tone: s.tone, headline: s.headline, items: rows.get(k) ?? [] });
  }
  return { rev: store.rev(), boot, now, all, sources: [...sources.values()], groups: [...groups.values()].sort((a, b) => a.pos - b.pos) };
}

/** 1 件の全部（詳細の本文つき）。C-f で開いたときに取りに来る。 */
export function itemView(store, id) {
  const i = store.itemById(id);
  if (!i) return null;
  const { data: _data, ...body } = i.body;
  return { id: i.id, source: i.source, key: i.key, section: i.section, ...body, details: store.details(i.id), user: i.user, gone: i.gone_at != null, updated_at: i.updated_at };
}
