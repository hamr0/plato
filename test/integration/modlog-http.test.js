// Unified /modlog dispatcher + POST /modlog/resolve HTTP tests (M5/B6).
// Module pieces are covered in mod.test.js / modlog-resolve.test.js;
// this file exercises the request-level wiring.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { knowless } from 'knowless';
import { openDb } from '../../src/db/index.js';
import { loadDisposableDomains } from '../../src/content/disposable-domain.js';
import { createApp } from '../../src/web/app.js';
import { applyAllMigrations } from '../_helpers/migrations.js';
import { SYSTEM_HANDLE } from '../../src/content/spamPatterns.js';
import { pendingFlagsAcrossSubs } from '../../src/content/flag.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const DISPOSABLE_PATH = resolve(HERE, '../../disposable-domains.txt');

function captureMailer() {
  const sent = [];
  return {
    sent,
    async submit({ to, subject, body }) { sent.push({ to, subject, body }); return { messageId: '<x@t>' }; },
    async verify() { return true; },
    close() {},
  };
}
function magicLinkFrom(email) {
  const m = email.body.match(/https?:\/\/\S+\/auth\/callback\?t=\S+/);
  if (!m) throw new Error('no link');
  return m[0];
}
function newJar() {
  const c = new Map();
  return {
    update(h) {
      if (!h) return;
      for (const raw of (Array.isArray(h) ? h : [h])) {
        const head = raw.split(';')[0]; const eq = head.indexOf('=');
        if (eq === -1) continue;
        c.set(head.slice(0, eq).trim(), head.slice(eq + 1).trim());
      }
    },
    header() { return [...c.entries()].map(([k, v]) => `${k}=${v}`).join('; '); },
  };
}
async function jfetch(jar, url, opts = {}) {
  const headers = { ...(opts.headers ?? {}) };
  const ck = jar.header(); if (ck) headers.Cookie = ck;
  const res = await fetch(url, { ...opts, headers, redirect: 'manual' });
  jar.update(res.headers.getSetCookie?.() ?? res.headers.get('set-cookie'));
  return res;
}
function ageHandles(db) {
  const old = Date.now() - 90 * 24 * 60 * 60 * 1000;
  db.prepare('UPDATE handles SET first_seen_at = ? WHERE first_seen_at > ?').run(old, old);
}

async function spinUp({ spamPatternsFile = null, urlhausCacheFile = null, maxLoginRequestsPerIpPerHour } = {}) {
  return new Promise((res) => {
    const tmp = http.createServer((q, r) => r.end()).listen(0, () => {
      const port = tmp.address().port;
      tmp.close(() => {
        const baseUrl = `http://localhost:${port}`;
        const db = openDb(':memory:');
        applyAllMigrations(db);
        const mailer = captureMailer();
        const auth = knowless({
          secret: randomBytes(32).toString('hex'),
          baseUrl, from: 'a@t', dbPath: ':memory:',
          openRegistration: true, cookieSecure: false, mailer,
          ...(maxLoginRequestsPerIpPerHour != null ? { maxLoginRequestsPerIpPerHour } : {}),
        });
        const postsDir = mkdtempSync(join(tmpdir(), 'plato-modlog-'));
        const disposableDomains = loadDisposableDomains(DISPOSABLE_PATH);
        const app = createApp({
          db, auth, disposableDomains, postsDir, baseUrl,
          spamPatternsFile, urlhausCacheFile,
        });
        const server = http.createServer(app).listen(port, () => {
          res({ db, auth, mailer, postsDir, baseUrl, server });
        });
      });
    });
  });
}
async function teardown({ auth, db, postsDir, server }) {
  await new Promise((r) => server.close(r));
  auth.close(); db.close();
  rmSync(postsDir, { recursive: true, force: true });
}

// Bootstrap a logged-in mod via the magic-link flow + sub creation.
async function bootstrapMod(ctx, { sub = 'lobby' } = {}) {
  const { db, mailer, baseUrl } = ctx;
  // Pre-create a throwaway sub so the bootstrap post has somewhere to land.
  db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run('seed', Date.now());
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'mod@x.test', sub_name: 'seed', title: 't', body: 'b' }),
  });
  assert.equal(res.status, 200);
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  assert.equal(res.status, 302);
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());
  assert.equal(res.status, 302);
  ageHandles(db);
  res = await jfetch(jar, baseUrl + '/sub/create', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ name: sub, description: 'd' }),
  });
  assert.equal(res.status, 302);
  const ownerHandle = db.prepare('SELECT owner_handle FROM subs WHERE name = ?').get(sub).owner_handle;
  return { jar, ownerHandle };
}

function seedPost(db, { id, sub, handle, title = 't' }) {
  db.prepare(`INSERT INTO posts (id, sub_name, handle, title, file_path, created_at)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run(id, sub, handle, title, `posts/${id}.md`, Date.now());
}
function seedFlag(db, { id, targetType, targetId, flagger, category = 'spam', note = null, now = Date.now() }) {
  db.prepare(`INSERT INTO flags (id, target_type, target_id, flagger_handle, category, note, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run(id, targetType, targetId, flagger, category, note, now);
}
function seedAudit(db, { id, sub, mod, action, targetType, targetId, reason = null, now = Date.now() }) {
  db.prepare(`INSERT INTO mod_actions (id, sub_name, mod_handle, action, target_type, target_id, reason, created_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, sub, mod, action, targetType, targetId, reason, now);
}

test('GET /modlog: anonymous gets the public audit view (200)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const res = await fetch(ctx.baseUrl + '/modlog');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /modlog/i);
});

test('GET /modlog?mode=open: anonymous returns 401 (mod-only mode)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const res = await fetch(ctx.baseUrl + '/modlog?mode=open');
  assert.equal(res.status, 401);
});

test('GET /modlog?mode=inbox: anonymous returns 401 (mod-only mode)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const res = await fetch(ctx.baseUrl + '/modlog?mode=inbox');
  assert.equal(res.status, 401);
});

test('GET /modlog: non-mod gets the public audit view (200)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, mailer, baseUrl } = ctx;
  db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run('seed', Date.now());
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'rando@x.test', sub_name: 'seed', title: 't', body: 'b' }),
  });
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());
  res = await jfetch(jar, baseUrl + '/modlog');
  assert.equal(res.status, 200);
});

test('GET /modlog?mode=open: non-mod returns 403 (mod-only mode)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, mailer, baseUrl } = ctx;
  db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run('seed', Date.now());
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'rando@x.test', sub_name: 'seed', title: 't', body: 'b' }),
  });
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());
  res = await jfetch(jar, baseUrl + '/modlog?mode=open');
  assert.equal(res.status, 403);
});

test('GET /modlog: defaults to audit when no pending; flips to open when pending exists', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);

  // No pending → default audit.
  let res = await jfetch(jar, baseUrl + '/modlog');
  assert.equal(res.status, 200);
  let body = await res.text();
  assert.match(body, /<a [^>]*class="[^"]*filter-toggle[^"]*"[^>]*>open<\/a>|>open<|mode=open|class="mode/);

  // Insert a flagged post → default flips to open.
  const otherHandle = 'b'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(otherHandle, 'rando', Date.now() - 60 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_open', sub: 'lobby', handle: otherHandle, title: 'flagged title' });
  seedFlag(db, { id: 'f1', targetType: 'post', targetId: 'p_open', flagger: ownerHandle });

  res = await jfetch(jar, baseUrl + '/modlog');
  body = await res.text();
  assert.match(body, /flagged title/, 'open mode should expose the flagged post');
});

test('GET /modlog?mode=audit: explicit mode wins over default', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  // Pending flag exists → default would be open. ?mode=audit must beat that.
  const other = 'c'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(other, 'rando', Date.now());
  seedPost(db, { id: 'p_aud', sub: 'lobby', handle: other, title: 'AUDIT-MARK' });
  seedFlag(db, { id: 'f2', targetType: 'post', targetId: 'p_aud', flagger: ownerHandle });
  seedAudit(db, { id: 'a1', sub: 'lobby', mod: ownerHandle, action: 'collapse', targetType: 'post', targetId: 'p_aud' });

  const res = await jfetch(jar, baseUrl + '/modlog?mode=audit');
  const body = await res.text();
  assert.match(body, /collapse/, 'audit table renders the action');
  assert.doesNotMatch(body, /AUDIT-MARK/, 'audit mode does not render post body');
});

test('GET /modlog?mode=inbox: deduped per target', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);

  const author = 'd'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_inbox', sub: 'lobby', handle: author });
  // Three events on the same target.
  for (const [i, action] of [['a', 'collapse'], ['b', 'uncollapse'], ['c', 'collapse']]) {
    seedAudit(db, { id: `aa_${i}`, sub: 'lobby', mod: ownerHandle, action,
      targetType: 'post', targetId: 'p_inbox', now: Date.now() + i.charCodeAt(0) });
  }
  const res = await jfetch(jar, baseUrl + '/modlog?mode=inbox');
  const body = await res.text();
  // Inbox dedupes to one row per target with an event count.
  const matches = body.match(/p_inbox/g) ?? [];
  assert.ok(matches.length <= 3, 'inbox should not render duplicate target rows');
});

test('GET /modlog?mode=open: marks fresh-account author and flagger with [new]', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);

  // Two authors: one fresh (1 day old), one old (60 days). Two flaggers
  // on the fresh-author's post: one fresh (2 days), one old (40 days).
  // The owner is also old (aged via bootstrapMod → ageHandles).
  const freshAuthor   = 'a1'.repeat(32);
  const oldAuthor     = 'a2'.repeat(32);
  const freshFlagger  = 'f1'.repeat(32);
  const oldFlagger    = 'f2'.repeat(32);
  const DAY = 24 * 60 * 60 * 1000;
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(freshAuthor, 'fresh-au', Date.now() - 1 * DAY);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(oldAuthor, 'old-au', Date.now() - 60 * DAY);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(freshFlagger, 'fresh-fl', Date.now() - 2 * DAY);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(oldFlagger, 'old-fl', Date.now() - 40 * DAY);

  seedPost(db, { id: 'p_fresh', sub: 'lobby', handle: freshAuthor, title: 'fresh-post' });
  seedPost(db, { id: 'p_old',   sub: 'lobby', handle: oldAuthor,   title: 'old-post' });
  // Fresh + old flagger on the fresh-author's post → forces both into
  // the breakdown line. Owner flags the old-author's post so the row
  // exists but no fresh handles touch it.
  seedFlag(db, { id: 'f_a', targetType: 'post', targetId: 'p_fresh', flagger: freshFlagger });
  seedFlag(db, { id: 'f_b', targetType: 'post', targetId: 'p_fresh', flagger: oldFlagger });
  seedFlag(db, { id: 'f_c', targetType: 'post', targetId: 'p_old',   flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog?mode=open');
  assert.equal(res.status, 200);
  const body = await res.text();

  // Both pseudonyms render; only fresh ones carry the [new] mark.
  assert.match(body, /fresh-au[\s\S]*?\[new\]/, 'fresh author should be marked');
  assert.match(body, /fresh-fl[\s\S]*?\[new\]/, 'fresh flagger should be marked');
  // The old author/flagger appear without a [new] sibling. Approximate
  // "no [new] within ~120 chars after the pseudonym" — tight enough to
  // catch a regression that marks everyone, loose enough to allow the
  // markup between pseudonym and the next cell.
  assert.doesNotMatch(body.slice(body.indexOf('old-au'), body.indexOf('old-au') + 120), /\[new\]/);
  assert.doesNotMatch(body.slice(body.indexOf('old-fl'), body.indexOf('old-fl') + 120), /\[new\]/);
});

test('GET /modlog?mod=system: filters to system-attributed events', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'e'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_sys', sub: 'lobby', handle: author });
  seedPost(db, { id: 'p_human', sub: 'lobby', handle: author });
  seedAudit(db, { id: 'as1', sub: 'lobby', mod: SYSTEM_HANDLE, action: 'collapse',
    targetType: 'post', targetId: 'p_sys', reason: 'pattern: foo' });
  seedAudit(db, { id: 'ah1', sub: 'lobby', mod: ownerHandle, action: 'collapse',
    targetType: 'post', targetId: 'p_human' });

  const res = await jfetch(jar, baseUrl + '/modlog?mode=audit&mod=system');
  const body = await res.text();
  assert.match(body, /p_sys/);
  assert.doesNotMatch(body, /p_human/, 'human-mod row excluded by mod=system filter');
  assert.match(body, /system/i);
});

test('POST /modlog/resolve: anonymous returns 401', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const res = await fetch(ctx.baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ target_type: 'post', target_id: 'x', sub_name: 's', decision: 'dismiss' }),
  });
  assert.equal(res.status, 401);
});

test('POST /modlog/resolve: non-mod returns 403', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, mailer, baseUrl } = ctx;
  db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run('seed', Date.now());
  // Login a non-mod user.
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'rando@x.test', sub_name: 'seed', title: 't', body: 'b' }),
  });
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());

  // Create a sub owned by someone else and a post in it.
  const owner = 'f'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(owner, 'own', Date.now() - 90 * 24 * 60 * 60 * 1000);
  db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)')
    .run('private', owner, Date.now());
  seedPost(db, { id: 'p_priv', sub: 'private', handle: owner });

  res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_priv', sub_name: 'private', decision: 'dismiss',
    }),
  });
  assert.equal(res.status, 403);
});

test('POST /modlog/resolve: uphold-soft collapses + resolves flags', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'g'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_soft', sub: 'lobby', handle: author });
  seedFlag(db, { id: 'fs', targetType: 'post', targetId: 'p_soft', flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_soft', sub_name: 'lobby', decision: 'uphold-soft',
    }),
  });
  assert.equal(res.status, 302);

  const post = db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get('p_soft');
  assert.ok(post.collapsed_at != null, 'post collapsed');
  const flag = db.prepare('SELECT resolution FROM flags WHERE id = ?').get('fs');
  assert.equal(flag.resolution, 'upheld');
  const audit = db.prepare(`SELECT action FROM mod_actions WHERE target_id = 'p_soft'`).get();
  assert.equal(audit.action, 'collapse');
});

test('POST /modlog/resolve: uphold-hard requires reason', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'h'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_hard', sub: 'lobby', handle: author });
  seedFlag(db, { id: 'fh', targetType: 'post', targetId: 'p_hard', flagger: ownerHandle });

  let res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_hard', sub_name: 'lobby', decision: 'uphold-hard',
    }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /reason required/);

  res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_hard', sub_name: 'lobby', decision: 'uphold-hard', reason: 'malware',
    }),
  });
  assert.equal(res.status, 302);
  const post = db.prepare('SELECT removed_at FROM posts WHERE id = ?').get('p_hard');
  assert.ok(post.removed_at != null, 'hard removal flips removed_at');
});

test('POST /modlog/resolve: dismiss closes flags + uncollapses if auto-hidden', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'i'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_dis', sub: 'lobby', handle: author });
  // Pretend it auto-hid: collapsed_at non-null, no mod 'collapse' on record.
  db.prepare(`UPDATE posts SET collapsed_at = ?, score_at_collapse = 0 WHERE id = 'p_dis'`).run(Date.now());
  seedFlag(db, { id: 'fd', targetType: 'post', targetId: 'p_dis', flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_dis', sub_name: 'lobby', decision: 'dismiss',
    }),
  });
  assert.equal(res.status, 302);
  const post = db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get('p_dis');
  assert.equal(post.collapsed_at, null, 'dismiss un-hides auto-hidden target');
  const flag = db.prepare('SELECT resolution FROM flags WHERE id = ?').get('fd');
  assert.equal(flag.resolution, 'dismissed');
  const uncollapse = db.prepare(`SELECT COUNT(*) AS n FROM mod_actions WHERE target_id = 'p_dis' AND action = 'uncollapse'`).get();
  assert.equal(uncollapse.n, 1);
});

test('POST /modlog/resolve: dismiss of system-flagged target prepends system note to audit reason (0.10.4)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);
  const author = 'j'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'auj', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_sys', sub: 'lobby', handle: author });
  db.prepare(`UPDATE posts SET collapsed_at = ?, score_at_collapse = 0 WHERE id = 'p_sys'`).run(Date.now());
  // Simulate URLhaus auto-collapse: a system-flagger flag with the
  // canonical "blocked-url: ..." note that urlhaus.js writes.
  seedFlag(db, {
    id: 'fsys', targetType: 'post', targetId: 'p_sys',
    flagger: SYSTEM_HANDLE, category: 'spam', note: 'blocked-url: github.com',
  });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_sys', sub_name: 'lobby',
      decision: 'dismiss', reason: 'false positive — github is fine',
    }),
  });
  assert.equal(res.status, 302);
  const audit = db.prepare(`SELECT reason FROM mod_actions WHERE target_id = 'p_sys' AND action = 'uncollapse'`).get();
  assert.ok(audit, 'expected an uncollapse audit row');
  assert.match(audit.reason, /^system: blocked-url: github\.com → mod: false positive — github is fine$/);
});

test('POST /modlog/resolve: dismiss of system-flagged target with no reason renders "dismissed without reason" instead of "null"', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);
  const author = 'k'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'auk', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_sys2', sub: 'lobby', handle: author });
  db.prepare(`UPDATE posts SET collapsed_at = ?, score_at_collapse = 0 WHERE id = 'p_sys2'`).run(Date.now());
  seedFlag(db, {
    id: 'fsys2', targetType: 'post', targetId: 'p_sys2',
    flagger: SYSTEM_HANDLE, category: 'spam', note: 'blocked-url: github.com',
  });
  // Dismiss WITHOUT supplying reason — pre-fix this rendered "→ mod: null".
  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_sys2', sub_name: 'lobby', decision: 'dismiss',
    }),
  });
  assert.equal(res.status, 302);
  const audit = db.prepare(`SELECT reason FROM mod_actions WHERE target_id = 'p_sys2' AND action = 'uncollapse'`).get();
  assert.ok(audit, 'expected an uncollapse audit row');
  assert.equal(audit.reason, 'system: blocked-url: github.com → mod: dismissed without reason');
  assert.doesNotMatch(audit.reason, /null/);
});

test('POST /modlog/resolve: invalid decision returns 400', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const res = await jfetch(jar, ctx.baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'x', sub_name: 'lobby', decision: 'nuke',
    }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /unknown decision/);
});

test('defenses fire end-to-end: spam regex collapses post + writes audit row', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-cfg-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);

  const res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sub_name: 'lobby', title: 'GUARANTEED RETURNS', body: 'click here' }),
  });
  assert.equal(res.status, 302);
  const post = db.prepare('SELECT id, collapsed_at FROM posts WHERE title = ?').get('GUARANTEED RETURNS');
  assert.ok(post, 'post written');
  assert.ok(post.collapsed_at != null, 'spam-regex auto-collapsed the post');
  const audit = db.prepare(`SELECT mod_handle, reason FROM mod_actions WHERE target_id = ?`).get(post.id);
  assert.ok(audit, 'system audit row written');
  assert.equal(audit.mod_handle, SYSTEM_HANDLE);
  assert.match(audit.reason, /pattern: guaranteed returns/);
});

test('defenses fire end-to-end: URLhaus host collapses post + writes audit row', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-urlhaus-cfg-'));
  const cacheFile = join(dir, 'urlhaus.txt');
  writeFileSync(cacheFile, 'http://malware.example/payload\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = await spinUp({ urlhausCacheFile: cacheFile });
  t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);

  const res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      sub_name: 'lobby', title: 'check this', body: 'see https://malware.example/here',
    }),
  });
  assert.equal(res.status, 302);
  const post = db.prepare(`SELECT id, collapsed_at FROM posts WHERE title = 'check this'`).get();
  assert.ok(post.collapsed_at != null, 'urlhaus host auto-collapsed the post');
  const audit = db.prepare(`SELECT mod_handle, reason FROM mod_actions WHERE target_id = ?`).get(post.id);
  assert.ok(audit);
  assert.equal(audit.mod_handle, SYSTEM_HANDLE);
  assert.match(audit.reason, /blocked-url: malware\.example/);
});

// The edit route used to run none of the three spam gates, so "publish clean,
// edit spam in" walked past all of them. The 15-minute title window widened
// that lane to the title — the field feeds and RSS show. These three assert the
// edit path enforces exactly what the submit path enforces.

async function seedCleanPost(ctx, jar, { title = 'clean title', body = 'clean body' } = {}) {
  const res = await jfetch(jar, ctx.baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sub_name: 'lobby', title, body }),
  });
  assert.equal(res.status, 302);
  return ctx.db.prepare('SELECT id FROM posts WHERE title = ?').get(title).id;
}

// The anonymous /draft path writes a draft row before knowless's per-IP login
// gate, so without a plato-side cap an IP could flood orphaned rows past the
// email limit. The cap shares knowless's maxLoginRequestsPerIpPerHour budget.
test('anonymous /draft is capped per IP on the knowless login budget', async (t) => {
  const ctx = await spinUp({ maxLoginRequestsPerIpPerHour: 2 });
  t.after(() => teardown(ctx));
  ctx.db.prepare('INSERT INTO subs (name, created_at) VALUES (?, ?)').run('lobby', Date.now());

  const draft = (n) => jfetch(newJar(), `${ctx.baseUrl}/draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: `anon${n}@x.test`, sub_name: 'lobby', title: `t${n}`, body: 'b' }),
  });

  assert.equal((await draft(1)).status, 200, 'first anonymous draft accepted');
  assert.equal((await draft(2)).status, 200, 'second (at the cap) accepted');
  const third = await draft(3);
  assert.equal(third.status, 429, 'third from the same IP is refused');
  assert.match(await third.text(), /too many drafts/);
  // Only the two accepted drafts were persisted — the refused one wrote nothing.
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM drafts').get().n, 2, 'refused draft wrote no row');
});

// A crafted POST can carry a body past the form's maxlength; submitDraft is
// the boundary and throws. The anonymous branch must surface that as a 400,
// not fall through to a bare 500 (and it must persist no draft row).
test('anonymous /draft: over-cap body is rejected with 400, no row written', async (t) => {
  const ctx = await spinUp();
  t.after(() => teardown(ctx));
  ctx.db.prepare('INSERT INTO subs (name, created_at) VALUES (?, ?)').run('lobby', Date.now());

  const res = await jfetch(newJar(), `${ctx.baseUrl}/draft`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'anon@x.test', sub_name: 'lobby', title: 't', body: 'x'.repeat(40001) }),
  });

  assert.equal(res.status, 400, 'over-cap body is a 400, not a 500');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS n FROM drafts').get().n, 0, 'no draft row written');
});

test('edit path: spam regex in an edited TITLE collapses the post + writes audit row', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-edit-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  assert.equal(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at, null);

  const res = await jfetch(jar, `${baseUrl}/sub/lobby/post/${postId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: 'GUARANTEED RETURNS', body: 'clean body' }),
  });
  assert.equal(res.status, 302);
  assert.ok(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at != null,
    'spam edited into the title auto-collapses the post');
  const audit = db.prepare('SELECT mod_handle, reason FROM mod_actions WHERE target_id = ?').get(postId);
  assert.equal(audit.mod_handle, SYSTEM_HANDLE);
  assert.match(audit.reason, /pattern: guaranteed returns/);
});

test('edit path: URLhaus host edited into the BODY collapses the post', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-urlhaus-edit-'));
  const cacheFile = join(dir, 'urlhaus.txt');
  writeFileSync(cacheFile, 'http://malware.example/payload\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const ctx = await spinUp({ urlhausCacheFile: cacheFile });
  t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);

  const res = await jfetch(jar, `${baseUrl}/sub/lobby/post/${postId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: 'clean title', body: 'now see https://malware.example/here' }),
  });
  assert.equal(res.status, 302);
  assert.ok(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at != null,
    'a blocked host edited into the body auto-collapses the post');
});

async function editAndDismissCycle(ctx, jar, postId, { bodyA, bodyB, titleA = 'clean title', titleB = 'clean title' }) {
  const { db, baseUrl } = ctx;
  const form = { 'Content-Type': 'application/x-www-form-urlencoded' };
  let res = await jfetch(jar, `${baseUrl}/sub/lobby/post/${postId}/edit`, {
    method: 'POST', headers: form, body: new URLSearchParams({ title: titleA, body: bodyA }),
  });
  assert.equal(res.status, 302);
  assert.ok(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at != null, 'first edit collapses');
  res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST', headers: form,
    body: new URLSearchParams({ target_type: 'post', target_id: postId, sub_name: 'lobby', decision: 'dismiss' }),
  });
  assert.equal(res.status, 302);
  assert.equal(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at, null, 'dismiss uncollapses');
  res = await jfetch(jar, `${baseUrl}/sub/lobby/post/${postId}/edit`, {
    method: 'POST', headers: form, body: new URLSearchParams({ title: titleB, body: bodyB }),
  });
  assert.equal(res.status, 302);
  assert.ok(db.prepare('SELECT collapsed_at FROM posts WHERE id = ?').get(postId).collapsed_at != null, 're-edit re-collapses');
  const pending = db.prepare(
    `SELECT note, resolution, resolver_handle, resolved_at FROM flags
      WHERE target_id = ? AND flagger_handle = ? AND resolution = 'pending'`
  ).all(postId, SYSTEM_HANDLE);
  assert.equal(pending.length, 1, 're-collapse puts the system flag back in the review queue');
  assert.equal(pending[0].resolver_handle, null);
  assert.equal(pending[0].resolved_at, null);
  assert.equal(pendingFlagsAcrossSubs(db, ['lobby']).filter((f) => f.target_id === postId).length, 1,
    'item is visible in the flag review queue');
  return pending[0];
}

test('re-collapse after a mod dismissal is pending again: URLhaus path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-urlhaus-recollapse-'));
  const cacheFile = join(dir, 'urlhaus.txt');
  writeFileSync(cacheFile, 'http://malware.example/payload\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ urlhausCacheFile: cacheFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const flag = await editAndDismissCycle(ctx, jar, postId, {
    bodyA: 'see https://malware.example/a', bodyB: 'again https://malware.example/b',
  });
  assert.match(flag.note, /^blocked-url: malware\.example/);
});

test('re-collapse after a mod dismissal is pending again: spam-pattern path', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-recollapse-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const flag = await editAndDismissCycle(ctx, jar, postId, {
    titleA: 'GUARANTEED RETURNS', titleB: 'guaranteed returns again', bodyA: 'clean body', bodyB: 'clean body 2',
  });
  assert.match(flag.note, /^pattern: guaranteed returns/);
});

async function seedCleanComment(ctx, jar, postId, body = 'clean comment') {
  const res = await jfetch(jar, `${ctx.baseUrl}/sub/lobby/post/${postId}/comment`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ body }),
  });
  assert.equal(res.status, 302);
  return ctx.db.prepare('SELECT id FROM comments WHERE post_id = ?').get(postId).id;
}

async function editComment(ctx, jar, postId, commentId, body) {
  const res = await jfetch(jar, `${ctx.baseUrl}/sub/lobby/post/${postId}/comment/${commentId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ body }),
  });
  assert.equal(res.status, 302);
}

function commentState(db, commentId) {
  return {
    collapsed_at: db.prepare('SELECT collapsed_at FROM comments WHERE id = ?').get(commentId).collapsed_at,
    flags: db.prepare(`SELECT note FROM flags WHERE target_id = ? AND flagger_handle = ? AND resolution = 'pending'`)
      .all(commentId, SYSTEM_HANDLE),
  };
}

test('comment edit path: spam pattern edited in collapses the comment + pending system flag', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-cedit-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const commentId = await seedCleanComment(ctx, jar, postId);
  assert.equal(commentState(ctx.db, commentId).collapsed_at, null);

  await editComment(ctx, jar, postId, commentId, 'now with GUARANTEED RETURNS');
  const st = commentState(ctx.db, commentId);
  assert.ok(st.collapsed_at != null, 'collapsed');
  assert.equal(st.flags.length, 1);
  assert.match(st.flags[0].note, /^pattern: guaranteed returns/);
});

test('comment edit path: URLhaus host edited in collapses the comment + pending system flag', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-urlhaus-cedit-'));
  const cacheFile = join(dir, 'urlhaus.txt');
  writeFileSync(cacheFile, 'http://malware.example/payload\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ urlhausCacheFile: cacheFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const commentId = await seedCleanComment(ctx, jar, postId);

  await editComment(ctx, jar, postId, commentId, 'see https://malware.example/here');
  const st = commentState(ctx.db, commentId);
  assert.ok(st.collapsed_at != null, 'collapsed');
  assert.equal(st.flags.length, 1);
  assert.match(st.flags[0].note, /^blocked-url: malware\.example/);
});

test('comment edit path: a URL postId that is not the comment\'s post is a 404 with no write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-cedit-wrongpost-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const commentId = await seedCleanComment(ctx, jar, postId);

  const bogusPostId = '0123456789abcdef';
  const res = await jfetch(jar, `${ctx.baseUrl}/sub/lobby/post/${bogusPostId}/comment/${commentId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ body: 'now with GUARANTEED RETURNS' }),
  });
  assert.equal(res.status, 404);
  assert.equal(ctx.db.prepare('SELECT body FROM comments WHERE id = ?').get(commentId).body, 'clean comment');
  assert.equal(commentState(ctx.db, commentId).collapsed_at, null);
  assert.equal(ctx.db.prepare('SELECT count(*) AS n FROM mod_actions WHERE target_id = ?').get(commentId).n, 0);
});

test('POST under /sub/<sub>/post/<id>/: a URL whose sub, post or comment do not match is a 404 with no write', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-spam-wrongsub-'));
  const patternsFile = join(dir, 'patterns.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ spamPatternsFile: patternsFile });
  t.after(() => teardown(ctx));
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const commentId = await seedCleanComment(ctx, jar, postId);
  const { db, baseUrl } = ctx;
  db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run('other', ownerHandle, Date.now());
  const state = () => ['posts', 'comments', 'mod_actions', 'flags', 'notifications']
    .map((table) => db.prepare(`SELECT * FROM ${table}`).all());
  const post = (path, accept) => jfetch(jar, `${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(accept ? { Accept: accept } : {}) },
    body: new URLSearchParams({ title: 'guaranteed returns', body: 'now with GUARANTEED RETURNS' }),
  });
  const before = state();
  const missing = '0123456789abcdef';
  for (const path of [
    `/sub/other/post/${postId}/comment`,
    `/sub/nosuch/post/${postId}/comment`,
    `/sub/lobby/post/${missing}/comment`,
    `/sub/other/post/${postId}/edit`,
    `/sub/lobby/post/${missing}/edit`,
    `/sub/other/post/${postId}/comment/${commentId}/edit`,
    `/sub/lobby/post/${postId}/comment/${missing}/edit`,
  ]) {
    assert.equal((await post(path)).status, 404, path);
    assert.deepEqual(state(), before, path);
  }
  const res = await post(`/sub/other/post/${postId}/comment`, 'application/json');
  assert.equal(res.status, 404);
  assert.deepEqual(await res.json(), { error: 'not found' });
  assert.deepEqual(state(), before);
});

test('comment edit path: a clean edit stays uncollapsed and unflagged', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'plato-clean-cedit-'));
  const patternsFile = join(dir, 'patterns.txt');
  const cacheFile = join(dir, 'urlhaus.txt');
  writeFileSync(patternsFile, 'guaranteed returns\n', 'utf8');
  writeFileSync(cacheFile, 'http://malware.example/payload\n', 'utf8');
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ctx = await spinUp({ spamPatternsFile: patternsFile, urlhausCacheFile: cacheFile });
  t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx);
  const postId = await seedCleanPost(ctx, jar);
  const commentId = await seedCleanComment(ctx, jar, postId);

  await editComment(ctx, jar, postId, commentId, 'still fine, see https://ok.example/');
  const st = commentState(ctx.db, commentId);
  assert.equal(st.collapsed_at, null);
  assert.equal(st.flags.length, 0);
});

test('edit path: link cap rejects an edit that exceeds the tier cap, and the post is untouched', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar } = await bootstrapMod(ctx); // aged to established → cap 5
  const postId = await seedCleanPost(ctx, jar);

  const sixLinks = Array.from({ length: 6 }, (_, i) => `https://e${i}.test/x`).join(' ');
  const res = await jfetch(jar, `${baseUrl}/sub/lobby/post/${postId}/edit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ title: 'clean title', body: sixLinks }),
  });
  assert.equal(res.status, 400);
  assert.match(await res.text(), /too many links/);
  const row = db.prepare('SELECT edited_at FROM posts WHERE id = ?').get(postId);
  assert.equal(row.edited_at, null, 'link-cap rejection happens before the write');
});

test('defenses fire end-to-end: link cap blocks new account 2-link post', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, mailer, baseUrl } = ctx;
  db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run('seed', Date.now());
  // Fresh account (no aging) — new tier, link cap = 1.
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      email: 'fresh@x.test', sub_name: 'seed',
      title: 't', body: 'see https://a.test and https://b.test',
    }),
  });
  // Magic-link flow goes through /draft → mail → click → finalize.
  // Link-cap fires at finalize.
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());
  assert.equal(res.status, 400);
  assert.match(await res.text(), /too many links|link cap|links/i);
});

test('errorPage: banned-from-sub error renders site chrome + back link', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, mailer, baseUrl } = ctx;
  const { ownerHandle } = await bootstrapMod(ctx);

  // Login a second user fully so we can identify their handle from their
  // first published post in 'lobby'. Then ban them and try a fresh draft.
  const jar = newJar();
  let res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ email: 'banned@x.test', sub_name: 'lobby', title: 'first', body: 'b' }),
  });
  assert.equal(res.status, 200);
  res = await jfetch(jar, magicLinkFrom(mailer.sent.at(-1)));
  assert.equal(res.status, 302);
  res = await jfetch(jar, new URL(res.headers.get('location'), baseUrl).toString());
  assert.equal(res.status, 302);
  ageHandles(db);

  const targetHandle = db.prepare(
    `SELECT handle FROM posts WHERE sub_name = 'lobby' AND title = 'first'`
  ).get().handle;
  assert.notEqual(targetHandle, ownerHandle);
  db.prepare('INSERT INTO bans (sub_name, handle, banned_by, reason, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('lobby', targetHandle, ownerHandle, 'test ban', Date.now());

  // New draft from the (now banned) session: bootstraps a draft, finalizes,
  // and finalizeDraft throws "banned from lobby".
  res = await jfetch(jar, baseUrl + '/draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ sub_name: 'lobby', title: 'second', body: 'b' }),
  });
  assert.equal(res.status, 400);
  const body = await res.text();
  assert.match(body, /<header/);
  assert.match(body, /plato/);
  assert.match(body, /href="\/sub\/lobby"/);
});

test('safeLocalRedirect: //evil.com falls back to default', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'k'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_or', sub: 'lobby', handle: author });
  seedFlag(db, { id: 'f_or', targetType: 'post', targetId: 'p_or', flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_or', sub_name: 'lobby', decision: 'dismiss',
      return_to: '//evil.com/path',
    }),
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/modlog', 'fell back to /modlog');
});

test('safeLocalRedirect: /\\evil falls back to default', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'l'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_or2', sub: 'lobby', handle: author });
  seedFlag(db, { id: 'f_or2', targetType: 'post', targetId: 'p_or2', flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_or2', sub_name: 'lobby', decision: 'dismiss',
      return_to: '/\\evil.com',
    }),
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/modlog');
});

test('safeLocalRedirect: legitimate /sub/x is preserved', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { jar, ownerHandle } = await bootstrapMod(ctx);
  const author = 'm'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 90 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_or3', sub: 'lobby', handle: author });
  seedFlag(db, { id: 'f_or3', targetType: 'post', targetId: 'p_or3', flagger: ownerHandle });

  const res = await jfetch(jar, baseUrl + '/modlog/resolve', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      target_type: 'post', target_id: 'p_or3', sub_name: 'lobby', decision: 'dismiss',
      return_to: '/sub/lobby',
    }),
  });
  assert.equal(res.status, 302);
  assert.equal(res.headers.get('location'), '/sub/lobby');
});

test('GET /subs: lists subs with sort + filter', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  await bootstrapMod(ctx, { sub: 'alpha-room' });
  await bootstrapMod(ctx, { sub: 'beta-zone' });
  const res = await fetch(baseUrl + '/subs');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /\/sub\/alpha-room/);
  assert.match(body, /\/sub\/beta-zone/);
  assert.match(body, /community-filter/, 'has the client-side filter input');
  assert.match(body, /most recent|most posts|a-z/, 'has sort chips');
});

test('GET /?tab=comments: renders the comments feed', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  const { ownerHandle } = await bootstrapMod(ctx);
  // Seed a post + a comment.
  const author = 'n'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 30 * 24 * 60 * 60 * 1000);
  seedPost(db, { id: 'p_cf', sub: 'lobby', handle: author, title: 'COMMENT-FEED-MARK' });
  db.prepare(`INSERT INTO comments (id, post_id, handle, body, created_at) VALUES (?, ?, ?, ?, ?)`)
    .run('c_cf', 'p_cf', author, 'a witty reply', Date.now());
  const res = await fetch(baseUrl + '/?tab=comments');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /COMMENT-FEED-MARK/, 'parent post title shown as context');
  assert.match(body, /a witty reply/, 'comment body excerpt rendered');
});

test('GET /modlog: ≤MODLOG_SUB_CHIP_LIMIT subs renders chip strip (sub-toggle links)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  for (let i = 0; i < 10; i++) {
    db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run(`sub${i}`, Date.now());
  }
  const res = await fetch(baseUrl + '/modlog');
  const body = await res.text();
  assert.match(body, /class="sub-toggle"/);
  assert.doesNotMatch(body, /<select name="sub"/);
});

test('GET /modlog: >MODLOG_SUB_CHIP_LIMIT subs renders <select> (default "all" selected)', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  for (let i = 0; i < 20; i++) {
    db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run(`s${i}`, Date.now());
  }
  const res = await fetch(baseUrl + '/modlog');
  const body = await res.text();
  assert.match(body, /<select name="sub"/);
  assert.match(body, /<option value="" selected>all \(\d+\)<\/option>/);
  assert.doesNotMatch(body, /class="sub-toggle"/);
});

test('GET /modlog: anonymous viewers see "my decisions" disabled', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const res = await fetch(ctx.baseUrl + '/modlog');
  const body = await res.text();
  // Disabled span (not a clickable <a>), with reason in the title attr
  assert.match(body, /<span class="filter-btn filter-btn-disabled"[^>]*>my decisions<\/span>/);
  assert.doesNotMatch(body, /<a[^>]*>my decisions<\/a>/);
});

test('GET /modlog: >20 subs renders <select> INSIDE the filter bar', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  for (let i = 0; i < 25; i++) {
    db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run(`s${i}`, Date.now());
  }
  const res = await fetch(baseUrl + '/modlog');
  const body = await res.text();
  // The filter bar wrapper should contain the sub-filter form — i.e. the
  // form is inline with date/type/my-decisions chips, not on its own row.
  const filterBarMatch = body.match(/<div class="modlog-filters muted">[\s\S]*?<\/div>/);
  assert.ok(filterBarMatch, 'modlog-filters div present');
  assert.match(filterBarMatch[0], /<form class="mod-subs-form"/, 'sub-filter form sits inside the filter bar');
  assert.match(filterBarMatch[0], /<select name="sub"/);
});

test('GET /modlog?sub=s3 with >20 subs preselects that sub in dropdown', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  for (let i = 0; i < 25; i++) {
    db.prepare('INSERT OR IGNORE INTO subs (name, created_at) VALUES (?, ?)').run(`s${i}`, Date.now());
  }
  const res = await fetch(baseUrl + '/modlog?sub=s3');
  const body = await res.text();
  assert.match(body, /<option value="s3" selected>s3<\/option>/);
  // "all" is no longer the selected option when ?sub= is set
  assert.match(body, /<option value="">all \(\d+\)<\/option>/);
});

test('GET /?sort=top&date=24h: cross-sub posts feed honors filter', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { db, baseUrl } = ctx;
  await bootstrapMod(ctx);
  const author = 'o'.repeat(64);
  db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(author, 'au', Date.now() - 30 * 24 * 60 * 60 * 1000);
  // One recent (24h), one old.
  db.prepare(`INSERT INTO posts (id, sub_name, handle, title, file_path, score, created_at) VALUES (?, 'lobby', ?, ?, ?, ?, ?)`)
    .run('p_recent', author, 'RECENT-POST', 'posts/p_recent.md', 5, Date.now() - 60 * 60 * 1000);
  db.prepare(`INSERT INTO posts (id, sub_name, handle, title, file_path, score, created_at) VALUES (?, 'lobby', ?, ?, ?, ?, ?)`)
    .run('p_old', author, 'OLD-POST', 'posts/p_old.md', 99, Date.now() - 7 * 24 * 60 * 60 * 1000);
  const res = await fetch(baseUrl + '/?sort=top&date=24h');
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.match(body, /RECENT-POST/);
  assert.doesNotMatch(body, /OLD-POST/, 'date=24h excludes old post');
});

// The mod action strip (collapse · remove · ban) is one exclusive accordion:
// every <details> shares a single `name`, so the browser closes whichever
// form was open when the mod opens another, and re-clicking the open one
// collapses it. `ban` targets the author handle while collapse/remove target
// the post, so the group name must key on the strip's content target — not on
// each action's own target, which would put ban in a group of its own.
test('post page: mod action strip shares one <details name> accordion group', async (t) => {
  const ctx = await spinUp(); t.after(() => teardown(ctx));
  const { jar } = await bootstrapMod(ctx, { sub: 'lobby' });

  // Author is someone other than the mod, so the ban control renders too
  // (self-ban is deliberately hidden).
  const AUTHOR = 'e'.repeat(64);
  ctx.db.prepare('INSERT INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)')
    .run(AUTHOR, 'other-author', Date.now());
  const postId = 'a1b2c3d4e5f60789';
  seedPost(ctx.db, { id: postId, sub: 'lobby', handle: AUTHOR, title: 'a post' });
  writeFileSync(
    join(ctx.postsDir, `${postId}.md`),
    `---\ntitle: "a post"\nhandle: ${AUTHOR}\nsub_name: lobby\ncreated_at: ${Date.now()}\n---\n\nbody\n`,
  );

  const res = await jfetch(jar, `${ctx.baseUrl}/sub/lobby/post/${postId}`);
  assert.equal(res.status, 200);
  const body = await res.text();
  const names = [...body.matchAll(/<details class="mod-confirm" name="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(names.length, 3, 'collapse + remove + ban each render as a <details>');
  assert.equal(new Set(names).size, 1, 'all three sit in one accordion group');
  assert.equal(names[0], `mod-post-${postId}`, 'group keys on the content target, not the action target');
});
