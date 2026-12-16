import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LIMITS } from '../sdk/index.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SKILLS = path.join(ROOT, '.claude', 'skills');
const DOCS = [
  'README.md',
  'CLAUDE.md',
  ...readdirSync(path.join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => path.join('docs', f)),
  ...readdirSync(SKILLS, { recursive: true })
    .filter((f) => f.endsWith('.md') && !f.split(path.sep).includes('evals'))
    .map((f) => path.join('.claude', 'skills', f)),
];
const read = (doc) => readFileSync(path.join(ROOT, doc), 'utf8');
const REPO_PATH = /`(?:<paddock>\/)?((?:src|sdk|ui|bin|connectors|scripts|references|test|docs|\.claude)\/[^`\s<>*{}#]*)`/g;
const LINK = /\]\(([^)#\s]+)\)/g;
const USER_CREATES = new Set(['.claude/settings.local.json']);

test('docs: every repository path and relative link they name exists', () => {
  const missing = [];
  for (const doc of DOCS) {
    const text = read(doc);
    const skillDir = doc.startsWith('.claude') ? path.join(ROOT, ...doc.split(path.sep).slice(0, 3)) : null;
    for (const [, p] of text.matchAll(REPO_PATH)) {
      if (USER_CREATES.has(p)) continue;
      const bases = skillDir ? [ROOT, skillDir] : [ROOT];
      if (!bases.some((b) => existsSync(path.join(b, p)))) missing.push(`${doc}: ${p}`);
    }
    for (const [, href] of text.replace(/^```[\s\S]*?^```/gm, '').matchAll(LINK)) {
      if (/^[a-z]+:/.test(href)) continue;
      if (!existsSync(path.join(ROOT, path.dirname(doc), href))) missing.push(`${doc}: ${href}`);
    }
  }
  assert.deepEqual(missing, []);
});

test('docs: describe the current state, so they carry no dates (history belongs in commit messages)', () => {
  const dated = DOCS.flatMap((doc) => read(doc).split('\n')
    .filter((line) => /\b20\d\d-\d\d-\d\d\b/.test(line))
    .map((line) => `${doc}: ${line.trim().slice(0, 80)}`));
  assert.deepEqual(dated, []);
});

test('docs: the item limits in connector.md match sdk LIMITS', () => {
  const text = read('docs/connector.md');
  const row = (field) => text.split('\n').find((l) => l.startsWith(`| \`${field}\` |`)) ?? '';
  const expected = {
    key: `up to ${LIMITS.key} characters`,
    title: `up to ${LIMITS.title} characters`,
    name: `up to ${LIMITS.name} characters`,
    state: `up to ${LIMITS.state} characters`,
    summary: `up to ${LIMITS.summary} characters`,
    tags: `up to ${LIMITS.chips}`,
    details: `up to ${LIMITS.details}; \`md\` up to ${LIMITS.md / 1024} KiB`,
    data: `up to ${LIMITS.data / 1024} KiB`,
  };
  const wrong = Object.entries(expected).filter(([field, phrase]) => !row(field).includes(phrase)).map(([field, phrase]) => `${field}: ${phrase}`);
  assert.deepEqual(wrong, []);
  assert.match(text, new RegExp(`up to ${LIMITS.items} items per call, and up to ${LIMITS.sections} sections`));
});
