import { createHash } from 'node:crypto';
import {
  ValidationError, USER_STATUSES, isSourceId, orderItem,
  normalizeSnapshot, normalizeItems, normalizePatch, normalizeSections, normalizeDetail, normalizeSource,
} from '../sdk/schema.mjs';

export class NotFound extends Error {
  constructor(what) { super(what + ' not found'); this.name = 'NotFound'; }
}

const hashOf = (i, details) => createHash('sha1')
  .update(JSON.stringify([i.section, i.rank, i.revision ?? null, i.body, details.map((d) => [d.name, d.title ?? null, d.md])]))
  .digest('hex');
const split = ({ key, section, rank, revision, details, ...body }) => ({ key, section, rank, revision: revision ?? null, details: details ?? [], body });
const minute = (t) => Math.floor((t ?? 0) / 60_000);

export function createIngest(store, { now = Date.now } = {}) {
  function ensure(source) {
    if (!isSourceId(source)) throw new ValidationError([`source: ${JSON.stringify(source)} is not a valid name (lowercase letters, digits, _ . - only, starting with a letter or digit)`]);
    if (!store.source(source)) { store.createSource(source, now()); store.bump(); }
  }
  function finish(source, t, changed) {
    const s = store.source(source);
    store.updateSource(source, { last_sync_at: t, ok: true, error: null });
    if (changed || !s.ok || minute(s.last_sync_at) !== minute(t)) store.bump();
    return { changed, rev: store.rev() };
  }
  function checkSections(source, items) {
    const ids = new Set(store.sections(source).map((s) => s.id));
    const bad = items.filter((i) => !ids.has(i.section)).map((i) => `items ${i.key}: section ${i.section} is not in this source's sections`);
    if (bad.length) throw new ValidationError(bad);
  }
  function reopenIfRevised(cur, revision, t) {
    if (cur.revision == null || revision == null || cur.revision === revision) return;
    if (cur.user.status === 'done' || cur.user.status === 'snoozed') store.setUser(cur.id, { ...cur.user, status: 'open', snooze_until: null }, t);
  }
  function apply(source, normalized, defaultRank, t) {
    const i = split(normalized);
    const cur = store.item(source, i.key);
    i.source = source;
    i.rank = i.rank ?? defaultRank ?? cur?.rank ?? store.maxRank(source) + 1;
    i.hash = hashOf(i, i.details);
    if (!cur) {
      store.replaceDetails(store.insertItem(i, t), i.details, t);
      return 'created';
    }
    if (cur.hash === i.hash && cur.gone_at == null) return 'unchanged';
    store.updateItem(cur.id, i, t);
    store.replaceDetails(cur.id, i.details, t);
    reopenIfRevised(cur, i.revision, t);
    return cur.gone_at != null ? 'returned' : 'updated';
  }
  function setSections(source, sections) {
    if (JSON.stringify(store.sections(source).map(({ source: _, ...s }) => s)) === JSON.stringify(sections.map((s) => ({ id: s.id, title: s.title, group: s.group ?? null, pos: s.pos, tone: s.tone ?? null, headline: !!s.headline })))) return false;
    store.replaceSections(source, sections);
    return true;
  }
  function setSource(source, fields) {
    const cur = store.source(source);
    const diff = Object.fromEntries(Object.entries(fields).filter(([k, v]) => JSON.stringify(cur[k]) !== JSON.stringify(v)));
    store.updateSource(source, diff);
    return Object.keys(diff).length > 0;
  }
  function live(source, key) {
    const cur = store.item(source, key);
    if (!cur || cur.gone_at != null) throw new NotFound(`item ${JSON.stringify(key)} in ${source}`);
    return cur;
  }

  return {
    describe(source, raw) {
      const fields = normalizeSource(raw);
      return store.tx(() => { ensure(source); const changed = setSource(source, fields); if (changed) store.bump(); return { changed, rev: store.rev() }; });
    },

    sections(source, raw) {
      const sections = normalizeSections(raw);
      return store.tx(() => { ensure(source); return finish(source, now(), setSections(source, sections)); });
    },

    snapshot(source, raw) {
      const snap = normalizeSnapshot(raw);
      return store.tx(() => {
        ensure(source);
        const t = now();
        let changed = snap.source ? setSource(source, snap.source) : false;
        if (snap.sections) changed = setSections(source, snap.sections) || changed;
        checkSections(source, snap.items);
        const counts = { created: 0, updated: 0, returned: 0, unchanged: 0, gone: 0 };
        const keys = new Set();
        snap.items.forEach((n, index) => { keys.add(n.key); counts[apply(source, n, index, t)]++; });
        for (const cur of store.items({ source })) if (!keys.has(cur.key)) { store.markGone(cur.id, t); counts.gone++; }
        changed = changed || counts.created + counts.updated + counts.returned + counts.gone > 0;
        return { ...counts, ...finish(source, t, changed) };
      });
    },

    upsert(source, raw) {
      const items = normalizeItems(raw);
      return store.tx(() => {
        ensure(source);
        checkSections(source, items);
        const t = now();
        const counts = { created: 0, updated: 0, returned: 0, unchanged: 0 };
        for (const n of items) counts[apply(source, n, undefined, t)]++;
        return { ...counts, ...finish(source, t, counts.created + counts.updated + counts.returned > 0) };
      });
    },

    patch(source, key, raw) {
      const p = normalizePatch(raw);
      return store.tx(() => {
        const cur = live(source, key);
        const t = now();
        const body = { ...cur.body };
        const i = { section: cur.section, rank: cur.rank, revision: cur.revision };
        for (const [k, v] of Object.entries(p)) {
          if (k === 'section' || k === 'rank') i[k] = v ?? cur[k];
          else if (k === 'revision') i.revision = v;
          else body[k] = v;
        }
        i.body = orderItem(body);
        checkSections(source, [{ key, section: i.section }]);
        i.hash = hashOf(i, store.details(cur.id));
        if (i.hash === cur.hash) return finish(source, t, false);
        store.updateItem(cur.id, i, t);
        reopenIfRevised(cur, i.revision, t);
        return finish(source, t, true);
      });
    },

    remove(source, keys) {
      if (!Array.isArray(keys) || keys.some((k) => typeof k !== 'string')) throw new ValidationError(['keys: must be an array of strings']);
      return store.tx(() => {
        ensure(source);
        const t = now();
        let gone = 0;
        for (const key of keys) { const cur = store.item(source, key); if (cur && cur.gone_at == null) { store.markGone(cur.id, t); gone++; } }
        return { gone, ...finish(source, t, gone > 0) };
      });
    },

    detail(source, key, name, raw) {
      if (!isSourceId(name)) throw new ValidationError([`detail name ${JSON.stringify(name)} is not valid (lowercase letters, digits, _ . - only)`]);
      const d = raw == null ? null : normalizeDetail(raw);
      return store.tx(() => {
        const cur = live(source, key);
        const t = now();
        const before = JSON.stringify(store.details(cur.id).map(({ updated_at: _, ...x }) => x));
        if (d) store.putDetail(cur.id, { name, ...d }, t); else store.deleteDetail(cur.id, name);
        const after = store.details(cur.id);
        const changed = before !== JSON.stringify(after.map(({ updated_at: _, ...x }) => x));
        if (changed) store.setHash(cur.id, hashOf(cur, after), t);
        return finish(source, t, changed);
      });
    },

    status(source, { ok = true, error = null } = {}) {
      return store.tx(() => {
        ensure(source);
        if (ok) return finish(source, now(), false);
        const msg = String(error ?? 'failed').slice(0, 500);
        const cur = store.source(source);
        if (cur.ok || cur.error !== msg) { store.updateSource(source, { ok: false, error: msg }); store.bump(); }
        return { changed: true, rev: store.rev() };
      });
    },

    items(source, { user_status, section, include_gone = false } = {}) {
      if (!isSourceId(source)) throw new ValidationError([`source: ${JSON.stringify(source)} is not a valid name`]);
      return store.items({ source, includeGone: include_gone })
        .filter((i) => (!user_status || i.user.status === user_status) && (!section || i.section === section))
        .map((i) => ({
          key: i.key, section: i.section, rank: i.rank, ...(i.revision != null ? { revision: i.revision } : {}), ...i.body,
          user: { status: i.user.status, snooze_until: i.user.snooze_until, pinned: i.user.pinned, note: i.user.note },
          gone: i.gone_at != null, first_seen_at: i.first_seen_at, updated_at: i.updated_at,
        }));
    },

    user(id, raw) {
      return store.tx(() => {
        const cur = store.itemById(id);
        if (!cur) throw new NotFound(`item ${id}`);
        const t = now();
        const u = { ...cur.user };
        const errs = [];
        if (raw.status !== undefined) {
          if (!USER_STATUSES.includes(raw.status)) errs.push(`status must be one of ${USER_STATUSES.join(' / ')}`);
          u.status = raw.status;
          u.snooze_until = null;
        }
        if (u.status === 'snoozed') {
          const until = raw.snooze_until ?? cur.user.snooze_until;
          if (!(typeof until === 'number' && until > t)) errs.push('snoozed needs a snooze_until later than now (epoch milliseconds)');
          u.snooze_until = until;
        }
        if (raw.pinned !== undefined) u.pinned = !!raw.pinned;
        if (raw.note !== undefined) u.note = raw.note == null || raw.note === '' ? null : String(raw.note).slice(0, 4000);
        if (errs.length) throw new ValidationError(errs);
        store.setUser(id, u, t);
        store.bump();
        return { user: u, rev: store.rev() };
      });
    },
  };
}
