// Import-queue state machine + builder + tar reader (M7/B5).

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdtempSync, mkdirSync, rmSync, readFileSync, writeFileSync, readdirSync, existsSync, symlinkSync,
} from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { openDb } from '../../src/db/index.js';
import { applyAllMigrations } from '../_helpers/migrations.js';
import {
  enqueueSubImport, claimNextPendingImport, completeImport,
  failImport, recordSourceMetadata, markStaleImportsAsFailed,
  findCompletedImportBySource, findLatestImportJob,
  countActiveImportsForRequester,
  IMPORT_SLA_MS, MAX_ATTEMPTS,
} from '../../src/archive/import-queue.js';
import { readTar } from '../../src/archive/extract.js';
import { sha256Hex } from '../../src/archive/manifest.js';
import { writeTar } from '../../src/archive/tar.js';
import {
  parseAndVerifyArchive, importSubArchive, pseudonymForImport,
} from '../../src/archive/import.js';
import { buildSubArchiveBytes } from '../../src/archive/sub-export.js';
import {
  generateInstanceKeypair, signBytes, verifyArchiveSignature,
} from '../../src/archive/signing.js';
import { submitDraft, finalizeDraft, editPost, getPost, listPostsAcrossSubs, TITLE_MAX, BODY_MAX } from '../../src/content/post.js';
import { addComment, listRecentCommentsAcrossSubs, COMMENT_BODY_MAX } from '../../src/content/comment.js';
import { recordAction } from '../../src/content/mod.js';
import {
  setSubFlairs, setSubDescription, SUB_DESCRIPTION_MAX, MAX_ACTIVE_SUBS_PER_OWNER,
} from '../../src/content/sub.js';
import { FLAIR_LABEL_MAX } from '../../src/content/flair.js';
import { SYSTEM_HANDLE } from '../../src/content/spamPatterns.js';

const HERE = dirname(fileURLToPath(import.meta.url));

function memDb() {
  const db = openDb(':memory:');
  applyAllMigrations(db);
  return db;
}
function ts(d) { return Date.UTC(2026, 4, 6) + d * 1000; }

const SOURCE_URL = 'https://source.example.com/export/aaaa.tar.gz';
const ALICE = 'a'.repeat(64);
const BOB   = 'b'.repeat(64);

function ensureHandle(db, handle, pseudonym) {
  db.prepare(
    `INSERT OR IGNORE INTO handles (handle, pseudonym, first_seen_at) VALUES (?, ?, ?)`
  ).run(handle, pseudonym, Date.now());
}

// --- queue state machine ---

test('enqueueSubImport: requires handle, valid https url', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  assert.throws(() => enqueueSubImport(db, { sourceUrl: '', requestedBy: ALICE }), /sourceUrl/);
  assert.throws(() => enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: '' }), /requestedBy/);
  assert.throws(() => enqueueSubImport(db, { sourceUrl: 'not-a-url', requestedBy: ALICE }), /valid URL/);
  assert.throws(() => enqueueSubImport(db, { sourceUrl: 'ftp://x/y', requestedBy: ALICE }), /must be https/);
  assert.throws(() => enqueueSubImport(db, { sourceUrl: 'http://source.example.com/a.tar.gz', requestedBy: ALICE }), /must be https/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM import_jobs').get().n, 0);
});

test('enqueueSubImport: dedupes pending requests per (url, handle)', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const a = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  const b = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  assert.equal(a.id, b.id, 'second click while pending → same row');
  // Different user can enqueue same URL independently.
  ensureHandle(db, BOB, 'bob-pseudo');
  const c = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: BOB });
  assert.notEqual(a.id, c.id);
});

test('countActiveImportsForRequester: counts pending + in-progress, frees on terminal', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  assert.equal(countActiveImportsForRequester(db, ALICE), 0);
  const j = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  assert.equal(countActiveImportsForRequester(db, ALICE), 1, 'pending counts toward the cap');
  claimNextPendingImport(db);
  assert.equal(countActiveImportsForRequester(db, ALICE), 1, 'in-progress still counts');
  failImport(db, j.id, { errorMessage: 'x', terminal: true });
  assert.equal(countActiveImportsForRequester(db, ALICE), 0, 'terminal state frees the slot');
  // Scoped per requester: BOB's slot is independent.
  ensureHandle(db, BOB, 'bob-pseudo');
  enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: BOB });
  assert.equal(countActiveImportsForRequester(db, ALICE), 0);
  assert.equal(countActiveImportsForRequester(db, BOB), 1);
});

test('claimNextPendingImport: pops in requested_at order, sets started_at, increments retry_count', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE, now: ts(10) });
  enqueueSubImport(db, { sourceUrl: SOURCE_URL + '2', requestedBy: ALICE, now: ts(20) });
  const first = claimNextPendingImport(db, { now: ts(30) });
  assert.equal(first.requested_at, ts(10));
  assert.equal(first.started_at, ts(30));
  assert.equal(first.retry_count, 1);
  const second = claimNextPendingImport(db, { now: ts(40) });
  assert.equal(second.requested_at, ts(20));
  const third = claimNextPendingImport(db, { now: ts(50) });
  assert.equal(third, null, 'no more pending');
});

test('completeImport: stamps imported_sub_name + completed_at; fingerprints idempotence', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const job = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  recordSourceMetadata(db, job.id, {
    sourceScopeSub: 'lobby', sourceExportedAt: '2026-05-06T00:00:00.000Z',
    sourceFingerprint: 'sha256:xx', sourceBaseUrl: 'https://source.example.com',
    sourceForumName: 'sourceforum', archiveSizeBytes: 12345,
  });
  claimNextPendingImport(db);
  completeImport(db, job.id, { importedSubName: 'lobby', now: ts(100) });

  const row = db.prepare('SELECT * FROM import_jobs WHERE id = ?').get(job.id);
  assert.equal(row.imported_sub_name, 'lobby');
  assert.equal(row.completed_at, ts(100));

  // Idempotence index: another completed row with same (source_scope_sub,
  // source_exported_at) is rejected at the unique index level.
  const job2 = enqueueSubImport(db, { sourceUrl: SOURCE_URL + 'b', requestedBy: ALICE });
  recordSourceMetadata(db, job2.id, {
    sourceScopeSub: 'lobby', sourceExportedAt: '2026-05-06T00:00:00.000Z',
  });
  claimNextPendingImport(db);
  assert.throws(
    () => completeImport(db, job2.id, { importedSubName: 'lobby2', now: ts(200) }),
    /UNIQUE constraint failed/
  );
});

test('failImport: terminal:true short-circuits retry path on attempt 1', () => {
  // Errors guaranteed to recur (dedupe collision: same source archive,
  // same exported_at) shouldn't burn three retry slots. Worker tags
  // the error with err.terminal=true; the queue forces failed_at now.
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const job = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  claimNextPendingImport(db);
  const r = failImport(db, job.id, { errorMessage: 'already imported as //x', terminal: true });
  assert.equal(r, 'failed');
  const row = db.prepare('SELECT failed_at, retry_count, error_message FROM import_jobs WHERE id = ?').get(job.id);
  assert.ok(row.failed_at, 'terminal:true sets failed_at on attempt 1');
  assert.equal(row.retry_count, 1, 'retry_count still reflects this attempt; we just skipped the requeue');
  assert.match(row.error_message, /already imported/);
});

test('failImport: re-queues until MAX_ATTEMPTS, then terminal-fails', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const job = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  for (let attempt = 1; attempt < MAX_ATTEMPTS; attempt++) {
    claimNextPendingImport(db);
    const r = failImport(db, job.id, { errorMessage: `boom ${attempt}` });
    assert.equal(r, 'requeued');
  }
  claimNextPendingImport(db);
  const r = failImport(db, job.id, { errorMessage: `final` });
  assert.equal(r, 'failed');
  const row = db.prepare('SELECT failed_at, error_message FROM import_jobs WHERE id = ?').get(job.id);
  assert.ok(row.failed_at);
  assert.equal(row.error_message, 'final');
});

test('markStaleImportsAsFailed: sweeps rows past SLA, leaves fresh ones', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const fresh = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE, now: ts(0) });
  // Stale: requested at the past, longer than SLA.
  const stale = enqueueSubImport(db, { sourceUrl: SOURCE_URL + 'old', requestedBy: ALICE, now: ts(0) - IMPORT_SLA_MS - 1000 });
  const swept = markStaleImportsAsFailed(db, { now: ts(0) });
  assert.equal(swept.length, 1);
  assert.equal(swept[0].id, stale.id);
  const freshRow = db.prepare('SELECT failed_at FROM import_jobs WHERE id = ?').get(fresh.id);
  assert.equal(freshRow.failed_at, null);
});

test('findCompletedImportBySource: returns row when archive previously imported, null otherwise', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  assert.equal(findCompletedImportBySource(db, { sourceScopeSub: 'x', sourceExportedAt: '2026-01-01' }), null);
  // Seed a completed row.
  const job = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  recordSourceMetadata(db, job.id, {
    sourceScopeSub: 'lobby', sourceExportedAt: '2026-05-06T00:00:00.000Z',
  });
  claimNextPendingImport(db);
  completeImport(db, job.id, { importedSubName: 'lobby' });
  const found = findCompletedImportBySource(db, {
    sourceScopeSub: 'lobby', sourceExportedAt: '2026-05-06T00:00:00.000Z',
  });
  assert.ok(found);
  assert.equal(found.imported_sub_name, 'lobby');
});

test('findLatestImportJob: returns most recent (by requested_at)', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE, now: ts(10) });
  // Move to terminal so we can re-enqueue.
  const j1 = findLatestImportJob(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  claimNextPendingImport(db);
  for (let i = 0; i < MAX_ATTEMPTS + 1; i++) {
    claimNextPendingImport(db);
    failImport(db, j1.id, { errorMessage: 'x' });
  }
  enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE, now: ts(50) });
  const latest = findLatestImportJob(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  assert.equal(latest.requested_at, ts(50));
});

// --- pseudonym collision bracket ---

test('pseudonymForImport: no collision → archived pseudonym verbatim (no suffix)', () => {
  const db = memDb();
  const r = pseudonymForImport(db, 'clever-tiger');
  assert.deepEqual(r, { value: 'clever-tiger', disambiguated: false });
});

test('pseudonymForImport: collision appends -2', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'clever-tiger');
  const r = pseudonymForImport(db, 'clever-tiger');
  assert.deepEqual(r, { value: 'clever-tiger-2', disambiguated: true });
});

test('pseudonymForImport: -2 also collides → -3', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'clever-tiger');
  ensureHandle(db, BOB, 'clever-tiger-2');
  const r = pseudonymForImport(db, 'clever-tiger');
  assert.deepEqual(r, { value: 'clever-tiger-3', disambiguated: true });
});

// --- tar reader symmetry ---

test('readTar/writeTar: round-trips entries verbatim', () => {
  const buf = writeTar([
    { path: 'a.txt', body: 'hello' },
    { path: 'b/c.json', body: '{"x":1}' },
  ], { defaultMtime: 1700000000000 });
  const out = readTar(buf);
  assert.equal(out.size, 2);
  assert.equal(out.get('a.txt').toString(), 'hello');
  assert.equal(out.get('b/c.json').toString(), '{"x":1}');
});

test('readTar: rejects path traversal', () => {
  const buf = writeTar([{ path: 'a.txt', body: 'x' }]);
  // Manually corrupt the name to start with ../
  buf[0] = '.'.charCodeAt(0); buf[1] = '.'.charCodeAt(0); buf[2] = '/'.charCodeAt(0);
  buf[3] = 0;
  // Recompute checksum so the integrity check doesn't catch it first.
  buf.write('        ', 148, 8, 'ascii');
  let sum = 0; for (let i = 0; i < 512; i++) sum += buf[i];
  buf.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  assert.throws(() => readTar(buf), /traversal/);
});

test('readTar: rejects header checksum mismatch', () => {
  const buf = writeTar([{ path: 'a.txt', body: 'x' }]);
  buf[10] = (buf[10] + 1) & 0xff; // flip a bit in the name
  assert.throws(() => readTar(buf), /checksum mismatch/);
});

// --- signature verification on a real exported archive (C1) ---

test('verifyArchiveSignature: accepts a genuine signed export, rejects a forged-origin one', () => {
  const kp = generateInstanceKeypair();
  const sourceDb = memDb();
  const postsDir = mkdtempSync(join(tmpdir(), 'plato-sigtest-'));
  try {
    seedSourceFixture(sourceDb, postsDir, 'lobby');
    const tar = buildSubArchiveBytes(sourceDb, 'lobby', {
      postsDir,
      branding: { forumName: 'sourceforum', baseUrl: 'https://source.example.com' },
      platoVersion: '0.1.0',
      exportedAt: new Date(ts(100)),
      pubkeyFingerprint: kp.fingerprint,
    });
    const gz = gzipSync(tar);                       // what the worker fetches
    const sig = signBytes(kp.privateKey, gz);       // detached .sig the source serves
    const { manifest } = parseAndVerifyArchive(tar);
    assert.equal(manifest.instance.pubkey_fingerprint, kp.fingerprint);

    // Genuine: source publishes kp's key, which signed the gz, and the
    // manifest claims kp's fingerprint.
    assert.deepEqual(
      verifyArchiveSignature({
        gzBytes: gz, sigBytes: sig,
        pubkeyHex: kp.publicKey.toString('hex'),
        manifestFingerprint: manifest.instance.pubkey_fingerprint,
      }),
      { ok: true },
    );

    // Forged: an attacker re-signs the same bytes with their own key, but the
    // manifest still claims the source's fingerprint → refused before import.
    const attacker = generateInstanceKeypair();
    const forged = verifyArchiveSignature({
      gzBytes: gz, sigBytes: signBytes(attacker.privateKey, gz),
      pubkeyHex: attacker.publicKey.toString('hex'),
      manifestFingerprint: manifest.instance.pubkey_fingerprint,
    });
    assert.equal(forged.ok, false);
  } finally {
    rmSync(postsDir, { recursive: true, force: true });
    sourceDb.close();
  }
});

// --- importSubArchive end-to-end ---

function seedSourceFixture(db, postsDir, subName) {
  // Mirror the export-queue.test.js fixture so we exercise the round-trip.
  ensureHandle(db, ALICE, 'alice-pseudo');
  ensureHandle(db, BOB, 'bob-pseudo');
  db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run(subName, ALICE, ts(0));
  db.prepare('INSERT INTO sub_mods (sub_name, handle, role) VALUES (?, ?, ?)').run(subName, ALICE, 'owner');
  db.prepare(
    `INSERT INTO posts (id, sub_name, handle, title, file_path, created_at, score) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('0000000000000a01', subName, ALICE, 'first post', `posts/${subName}-0000000000000a01.md`, ts(10), 1.5);
  // Write the .md file to disk so the source-export builder can read it.
  writeFileSync(
    `${postsDir}/${subName}-0000000000000a01.md`,
    `---\ntitle: "first post"\nhandle: ${ALICE}\nsub_name: ${subName}\ncreated_at: ${ts(10)}\n---\n\nhello world\n`
  );
  db.prepare(
    `INSERT INTO comments (id, post_id, parent_comment_id, handle, body, created_at, score) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('0000000000000c01', '0000000000000a01', null, BOB, 'top reply', ts(20), 0.5);
  db.prepare(
    `INSERT INTO comments (id, post_id, parent_comment_id, handle, body, created_at, score) VALUES (?, ?, ?, ?, ?, ?, ?)`
  ).run('0000000000000c02', '0000000000000a01', '0000000000000c01', ALICE, 'thread', ts(25), 0);
  db.prepare(
    `INSERT INTO mod_actions (id, sub_name, mod_handle, action, target_type, target_id, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run('mod01', subName, ALICE, 'collapse', 'comment', '0000000000000c02', 'noisy', ts(30));
}

// Helper: build a fresh sub archive Buffer from a memDb fixture.
async function buildFixtureArchive(subName, fingerprint = 'sha256:dead' + 'beef'.repeat(15)) {
  const sourceDb = memDb();
  const postsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-src-'));
  seedSourceFixture(sourceDb, postsDir, subName);
  const tar = buildSubArchiveBytes(sourceDb, subName, {
    postsDir,
    branding: { forumName: 'sourceforum', baseUrl: 'https://source.example.com' },
    platoVersion: '0.1.0',
    exportedAt: new Date(ts(100)),
    pubkeyFingerprint: fingerprint,
  });
  return { tar, postsDir, sourceDb };
}

test('parseAndVerifyArchive: roundtrips an export, returns shaped data', async () => {
  const { tar, postsDir, sourceDb } = await buildFixtureArchive('lobby');
  try {
    const parsed = parseAndVerifyArchive(tar);
    assert.equal(parsed.manifest.kind, 'sub');
    assert.equal(parsed.manifest.scope.sub, 'lobby');
    assert.equal(parsed.posts.length, 1);
    assert.equal(parsed.comments.length, 2);
    assert.equal(parsed.modlog.length, 1);
    assert.ok(parsed.bodies.has('0000000000000a01'));
  } finally {
    rmSync(postsDir, { recursive: true, force: true });
    sourceDb.close();
  }
});

test('parseAndVerifyArchive: refuses kind=user', () => {
  // Synthesize a minimal kind=user archive; the verify path should refuse
  // before doing any DB work.
  const fakeManifest = {
    format_version: 1, plato_version: '0.1.0',
    kind: 'user', scope: { handle_attribution: 'alice-pseudo' },
    exported_at: '2026-05-06T00:00:00.000Z',
    instance: { forum_name: 'x', base_url: 'https://x', pubkey_fingerprint: null },
    counts: { posts: 0, comments: 0, mod_actions: 0, subs: 0 }, files: [],
  };
  const tar = writeTar([{ path: 'manifest.json', body: JSON.stringify(fakeManifest) }]);
  assert.throws(() => parseAndVerifyArchive(tar), /only kind=sub archives/);
});

test('parseAndVerifyArchive: refuses sha256 mismatch', async () => {
  const { tar, postsDir, sourceDb } = await buildFixtureArchive('lobby');
  try {
    // Find a post .md byte and flip it. The posts/<id>.md offset is well
    // past the manifest; flip somewhere safe inside its body region.
    // Find "hello world" in the tarball and flip the 'h'.
    const idx = tar.indexOf(Buffer.from('hello world'));
    assert.ok(idx > 0, 'fixture should contain hello world');
    tar[idx] = (tar[idx] + 1) & 0xff;
    assert.throws(() => parseAndVerifyArchive(tar), /sha256 mismatch|checksum/);
  } finally {
    rmSync(postsDir, { recursive: true, force: true });
    sourceDb.close();
  }
});

test('importSubArchive: round-trip — exported sub re-emerges on a fresh instance with all rows', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-dest-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    const result = importSubArchive(destDb, {
      parsed, postsDir: destPostsDir, importerHandle, now: ts(500),
    });
    assert.equal(result.subName, 'lobby');
    assert.equal(result.counts.posts, 1);
    assert.equal(result.counts.comments, 2);
    assert.equal(result.counts.modActions, 1);
    // Sub row exists, owner = importer, imported_* columns set.
    const subRow = destDb.prepare('SELECT * FROM subs WHERE name = ?').get('lobby');
    assert.equal(subRow.owner_handle, importerHandle);
    assert.equal(subRow.imported_from_url, 'https://source.example.com');
    assert.match(subRow.imported_from_fingerprint, /^sha256:/);
    assert.equal(subRow.imported_at, ts(500));
    assert.ok(subRow.imported_at_source > 0);
    // Importer is the sub's mod via sub_mods.
    const modRole = destDb.prepare('SELECT role FROM sub_mods WHERE sub_name = ? AND handle = ?').get('lobby', importerHandle);
    assert.equal(modRole.role, 'owner');
    // Original handles inserted as imported (alice/bob), with their archived
    // pseudonyms verbatim (no collision in this run).
    const aliceRow = destDb.prepare('SELECT * FROM handles WHERE handle = ?').get(ALICE);
    assert.equal(aliceRow.pseudonym, 'alice-pseudo');
    assert.match(aliceRow.imported_from_fingerprint, /^sha256:/);
    // Posts preserved with original ID.
    const postRow = destDb.prepare('SELECT * FROM posts WHERE id = ?').get('0000000000000a01');
    assert.equal(postRow.sub_name, 'lobby');
    assert.equal(postRow.handle, ALICE);
    assert.equal(postRow.score, 0, 'votes do not travel');
    // Post body is on disk under the dest postsDir (file_path follows YYYY-MM-DD shape).
    const onDisk = readFileSync(resolve(destPostsDir, postRow.file_path.replace(/^posts\//, '')), 'utf8');
    assert.match(onDisk, /hello world/);
    // Comments preserved with original IDs and parent thread.
    const c1 = destDb.prepare('SELECT * FROM comments WHERE id = ?').get('0000000000000c01');
    const c2 = destDb.prepare('SELECT * FROM comments WHERE id = ?').get('0000000000000c02');
    assert.equal(c1.post_id, '0000000000000a01');
    assert.equal(c2.parent_comment_id, '0000000000000c01');
    // Mod action preserved + tagged imported.
    const action = destDb.prepare('SELECT * FROM mod_actions WHERE id = ?').get('mod01');
    assert.equal(action.action, 'collapse');
    assert.match(action.imported_from_fingerprint, /^sha256:/);
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: imported authors stay off the all-subs listings, signed or not', async (t) => {
  for (const fingerprint of [undefined, null]) {
    const dest = hostileFixture(t);
    const parsed = await parsedFixture(t, fingerprint);
    importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
    const titles = (options) => listPostsAcrossSubs(dest.db, options).map((p) => p.title).sort();
    const bodies = (options) => listRecentCommentsAcrossSubs(dest.db, options).map((c) => c.body).sort();

    assert.deepEqual(titles(), ['mine']);
    assert.deepEqual(titles({ subNames: ['lobby'] }), ['first post']);
    assert.deepEqual(bodies(), ['local']);
    assert.deepEqual(bodies({ subNames: ['lobby'] }), ['thread', 'top reply']);

    // A local member of the imported sub is listed like anyone else.
    dest.db.prepare('INSERT INTO posts (id, sub_name, handle, title, file_path, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('0000000000000f02', 'lobby', VICTIM, 'native in imported sub', 'posts/n.md', ts(400));
    assert.deepEqual(titles(), ['mine', 'native in imported sub']);
  }
});

test('importSubArchive: rename_to lets you import past a name conflict', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-dest-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    destDb.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run('lobby', importerHandle, Date.now());
    const parsed = parseAndVerifyArchive(tar);
    const result = importSubArchive(destDb, {
      parsed, postsDir: destPostsDir, importerHandle, renameTo: 'lobby-archive',
    });
    assert.equal(result.subName, 'lobby-archive');
    const renamedSub = destDb.prepare('SELECT name, imported_from_url FROM subs WHERE name = ?').get('lobby-archive');
    assert.equal(renamedSub.name, 'lobby-archive');
    assert.match(renamedSub.imported_from_url, /^https:/);
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: writes a native modlog row crediting the importer (M7 followup)', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-mod-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const native = destDb.prepare(
      `SELECT mod_handle, target_type, target_id, imported_from_fingerprint
         FROM mod_actions WHERE action = 'import'`
    ).all();
    assert.equal(native.length, 1, 'expected exactly one native import row');
    assert.equal(native[0].mod_handle, importerHandle);
    assert.equal(native[0].target_type, 'sub');
    assert.equal(native[0].target_id, 'lobby');
    assert.equal(native[0].imported_from_fingerprint, null,
      'native import row must NOT carry the source fingerprint — the act happened on this instance');
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: clamps sub-floor flag_threshold up to FLAG_THRESHOLD_FLOOR', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-floor-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    parsed.sub.flag_threshold = 1; // below floor (3)
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const row = destDb.prepare('SELECT flag_threshold FROM subs WHERE name = ?').get('lobby');
    assert.equal(row.flag_threshold, 3, 'clamped to floor, not stored as 1');
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: clamps sub-floor auto_uncollapse_post up to AUTO_UNCOLLAPSE_POST_FLOOR', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-floor-p-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    parsed.sub.auto_uncollapse_post = 5; // below floor (50)
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const row = destDb.prepare('SELECT auto_uncollapse_post FROM subs WHERE name = ?').get('lobby');
    assert.equal(row.auto_uncollapse_post, 50);
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: clamps sub-floor auto_uncollapse_comment up to AUTO_UNCOLLAPSE_COMMENT_FLOOR', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-floor-c-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    parsed.sub.auto_uncollapse_comment = 2; // below floor (20)
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const row = destDb.prepare('SELECT auto_uncollapse_comment FROM subs WHERE name = ?').get('lobby');
    assert.equal(row.auto_uncollapse_comment, 20);
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: preserves above-floor values verbatim (operator can tighten, never loosen)', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-floor-keep-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    parsed.sub.flag_threshold = 7;
    parsed.sub.auto_uncollapse_post = 200;
    parsed.sub.auto_uncollapse_comment = 100;
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const row = destDb.prepare(
      'SELECT flag_threshold, auto_uncollapse_post, auto_uncollapse_comment FROM subs WHERE name = ?'
    ).get('lobby');
    assert.equal(row.flag_threshold, 7);
    assert.equal(row.auto_uncollapse_post, 200);
    assert.equal(row.auto_uncollapse_comment, 100);
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: auto-subscribes the importer (mirrors createSub lock so mem >= 1)', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-sub-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    importSubArchive(destDb, { parsed, postsDir: destPostsDir, importerHandle });
    const subbed = destDb.prepare(
      'SELECT 1 FROM subscriptions WHERE user_handle = ? AND sub_name = ?'
    ).get(importerHandle, 'lobby');
    assert.ok(subbed, 'importer should be auto-subscribed to the imported sub');
    const memCount = destDb.prepare(
      'SELECT COUNT(*) AS n FROM subscriptions WHERE sub_name = ?'
    ).get('lobby').n;
    assert.equal(memCount, 1, 'newly imported sub renders mem=1, not 0');
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

test('importSubArchive: pseudonym collision disambiguates with -2 at storage time', async () => {
  const { tar, postsDir: srcPostsDir, sourceDb } = await buildFixtureArchive('lobby');
  const destDb = memDb();
  const destPostsDir = mkdtempSync(join(tmpdir(), 'plato-importtest-dest-'));
  const importerHandle = 'c'.repeat(64);
  ensureHandle(destDb, importerHandle, 'importer-pseudo');
  // Pre-seed: a different handle on the destination already has the
  // pseudonym 'alice-pseudo'. The imported alice's pseudonym should
  // disambiguate to alice-pseudo-2 at the DB layer; the suffix is
  // stripped at render time by pseudonymsByHandle.
  ensureHandle(destDb, 'd'.repeat(64), 'alice-pseudo');
  try {
    const parsed = parseAndVerifyArchive(tar);
    const result = importSubArchive(destDb, {
      parsed, postsDir: destPostsDir, importerHandle,
    });
    assert.equal(result.counts.disambiguated, 1);
    const importedAlice = destDb.prepare('SELECT pseudonym FROM handles WHERE handle = ?').get(ALICE);
    assert.equal(importedAlice.pseudonym, 'alice-pseudo-2');
  } finally {
    rmSync(srcPostsDir, { recursive: true, force: true });
    rmSync(destPostsDir, { recursive: true, force: true });
    sourceDb.close();
    destDb.close();
  }
});

// --- archive contents are attacker-controlled ---

const VICTIM = 'e'.repeat(64);
const IMPORTER = 'c'.repeat(64);
const VICTIM_FILE = '2026-05-06-0000000000000f01.md';

// Destination instance with one local post (file on disk) and one comment.
function hostileFixture(t) {
  const db = memDb();
  const dir = mkdtempSync(join(tmpdir(), 'plato-importtest-hostile-'));
  t.after(() => { rmSync(dir, { recursive: true, force: true }); db.close(); });
  ensureHandle(db, VICTIM, 'victim-pseudo');
  ensureHandle(db, IMPORTER, 'importer-pseudo');
  db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run('victim-sub', VICTIM, ts(0));
  db.prepare('INSERT INTO posts (id, sub_name, handle, title, file_path, created_at) VALUES (?, ?, ?, ?, ?, ?)')
    .run('0000000000000f01', 'victim-sub', VICTIM, 'mine', `posts/${VICTIM_FILE}`, ts(1));
  db.prepare('INSERT INTO comments (id, post_id, handle, body, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('0000000000000fc1', '0000000000000f01', VICTIM, 'local', ts(2));
  writeFileSync(join(dir, VICTIM_FILE), 'original victim text\n');
  return { db, dir };
}

function snapshot({ db, dir }) {
  const rows = {};
  for (const table of ['subs', 'sub_mods', 'subscriptions', 'handles', 'posts', 'comments', 'mod_actions']) {
    rows[table] = db.prepare(`SELECT * FROM ${table}`).all();
  }
  return { rows, files: readdirSync(dir).map((f) => [f, readFileSync(join(dir, f), 'utf8')]) };
}

async function parsedFixture(t, fingerprint) {
  const { tar, postsDir, sourceDb } = await buildFixtureArchive('lobby', fingerprint);
  t.after(() => { rmSync(postsDir, { recursive: true, force: true }); sourceDb.close(); });
  return draftOf(tar);
}

// A genuine archive's parts, for a test to edit before they are packed again.
function draftOf(tar) {
  const entries = readTar(tar);
  const json = (path) => JSON.parse(entries.get(path));
  const posts = json('posts.json');
  return {
    manifest: json('manifest.json'), sub: json('subs.json')[0], posts,
    comments: json('comments.json'), modlog: json('modlog.json'),
    postBodies: new Map(posts.map((p) => [p.id, entries.get(`posts/${p.id}.md`)])),
  };
}

function pack({ manifest, sub, posts, comments, modlog, postBodies }) {
  const data = { 'subs.json': [sub], 'posts.json': posts, 'comments.json': comments, 'modlog.json': modlog, 'votes.json': {} };
  const entries = [
    ...Object.entries(data).map(([path, value]) => [path, Buffer.from(JSON.stringify(value))]),
    ...[...postBodies].map(([id, body]) => [`posts/${id}.md`, body]),
  ];
  const files = entries.map(([path, body]) => ({ path, size: body.length, sha256: sha256Hex(body) }));
  const listing = { ...manifest, scope: { sub: sub.name }, files };
  entries.unshift(['manifest.json', Buffer.from(JSON.stringify(listing))]);
  return writeTar(entries.map(([path, body]) => ({ path, body })));
}

// Gate then save, as the worker does.
function importDraft(db, { parsed, ...options }) {
  return importSubArchive(db, { ...options, parsed: parseAndVerifyArchive(pack(parsed)) });
}

// No transaction on purpose: a refusal has to come before the first write.
async function assertRefused(t, mutate, pattern, { renameTo = null, setup = () => {} } = {}) {
  const dest = hostileFixture(t);
  setup(dest);
  const parsed = await parsedFixture(t);
  mutate(parsed);
  const before = snapshot(dest);
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER, renameTo }),
    (err) => {
      assert.match(err.message, pattern);
      assert.equal(err.terminal, true, 'refusal must not be retried');
      assert.doesNotMatch(err.message, /[0-9a-f]{64}/);
      return true;
    },
  );
  assert.deepEqual(snapshot(dest), before);
}

test('importSubArchive: refuses a comment on a post outside the archive', async (t) => {
  await assertRefused(t, (p) => { p.comments[0].post_id = '0000000000000f01'; }, /not in the archive/);
});

test('importSubArchive: refuses a parent comment outside the archive or on another post', async (t) => {
  await assertRefused(t, (p) => { p.comments[1].parent_comment_id = '0000000000000fc1'; }, /same post/);
  await assertRefused(t, (p) => {
    p.posts.push({ ...p.posts[0], id: '0000000000000a02' });
    p.postBodies.set('0000000000000a02', p.postBodies.get('0000000000000a01'));
    p.comments[1].post_id = '0000000000000a02';
  }, /same post/);
});

test('importSubArchive: refuses a local handle in any identity field', async (t) => {
  const taken = /already exists on this instance/;
  await assertRefused(t, (p) => { p.posts[0].handle = VICTIM; }, taken);
  await assertRefused(t, (p) => { p.comments[0].handle = VICTIM; }, taken);
  await assertRefused(t, (p) => { p.modlog[0].mod_handle = VICTIM; }, taken);
  await assertRefused(t, (p) => { p.sub.owner_handle = VICTIM; }, taken);
  await assertRefused(t, (p) => {
    Object.assign(p.modlog[0], { action: 'ban', target_type: 'handle', target_id: VICTIM });
  }, taken);
});

test('importSubArchive: SYSTEM_HANDLE may only be the acting mod of a modlog row', async (t) => {
  const taken = /already exists on this instance/;
  await assertRefused(t, (p) => { p.posts[0].handle = SYSTEM_HANDLE; }, taken);
  await assertRefused(t, (p) => { p.comments[0].handle = SYSTEM_HANDLE; }, taken);
  await assertRefused(t, (p) => { p.sub.owner_handle = SYSTEM_HANDLE; }, taken);
  await assertRefused(t, (p) => {
    p.modlog[0].mod_handle = SYSTEM_HANDLE;
    p.modlog.push({ ...p.modlog[0], id: 'mod02', action: 'ban', target_type: 'handle', target_id: SYSTEM_HANDLE });
  }, taken);
});

test('importSubArchive: refuses titles and bodies the live write paths would reject', async (t) => {
  const wrap = (body) => Buffer.from(`---\ntitle: "x"\n---\n\n${body}\n`);
  await assertRefused(t, (p) => { p.posts[0].title = 'x'.repeat(TITLE_MAX + 1); }, /post title exceeds/);
  await assertRefused(t, (p) => { p.posts[0].title = 7; }, /post title is not text/);
  await assertRefused(t, (p) => { p.postBodies.set('0000000000000a01', wrap('x'.repeat(BODY_MAX + 1))); }, /post body exceeds/);
  // The renderer doesn't treat a CRLF block as frontmatter, so it must count.
  await assertRefused(t, (p) => {
    p.postBodies.set('0000000000000a01', Buffer.from(`---\r\nx: ${'y'.repeat(BODY_MAX)}\r\n---\r\n\r\nhi\r\n`));
  }, /post body exceeds/);
  await assertRefused(t, (p) => { p.comments[0].body = 'x'.repeat(COMMENT_BODY_MAX + 1); }, /comment body exceeds/);
  await assertRefused(t, (p) => { p.comments[0].body = null; }, /comment body is not text/);
});

// The archive's one post, imported with `raw` as its .md: the file left on disk.
async function importedPostFile(t, raw) {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.postBodies.set('0000000000000a01', Buffer.from(raw));
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  return readFileSync(join(dest.dir, '2026-05-06-0000000000000a01.md'), 'utf8');
}

const IMPORTED_HEADER = `---\ntitle: "first post"\nhandle: ${ALICE}\nsub_name: lobby\ncreated_at: ${ts(10)}\n---\n`;

test('importSubArchive: the stored post file is rebuilt, without extra header lines', async (t) => {
  const extra = `extra_key: ${'y'.repeat(100)}\n`.repeat(2000);
  const stored = await importedPostFile(t, `---\ntitle: "other"\nhandle: ${BOB}\n${extra}---\n\nhello world\n`);
  assert.equal(stored, `${IMPORTED_HEADER}\nhello world\n`);
});

test('importSubArchive: a CRLF body keeps its text, stored with LF', async (t) => {
  const stored = await importedPostFile(t, '---\ntitle: "first post"\n---\n\none\r\n\r\ntwo\n');
  assert.equal(stored, `${IMPORTED_HEADER}\none\n\ntwo\n`);
});

test('importSubArchive: refuses impossible timestamps', async (t) => {
  const time = /not a valid past timestamp/;
  await assertRefused(t, (p) => { p.comments[0].created_at = -1; }, time);
  await assertRefused(t, (p) => { p.comments[0].edited_at = 1.5; }, time);
  await assertRefused(t, (p) => { p.posts[0].collapsed_at = -1; }, time);
  await assertRefused(t, (p) => { p.posts[0].removed_at = String(ts(1)); }, time);
  await assertRefused(t, (p) => { p.modlog[0].created_at = '1'; }, time);
  await assertRefused(t, (p) => { p.sub.created_at = -1; }, time);
});

test('importSubArchive: an id that already exists here is a terminal refusal', async (t) => {
  const taken = /already exists on this instance/;
  await assertRefused(t, (p) => {
    // Same id and date as the victim's post → same file_path.
    Object.assign(p.posts[0], { id: '0000000000000f01', created_at: ts(1) });
    p.postBodies.set('0000000000000f01', p.postBodies.get('0000000000000a01'));
    p.comments = [];
    p.modlog = [];
  }, taken);
  await assertRefused(t, (p) => { p.comments = [{ ...p.comments[0], id: '0000000000000fc1' }]; p.modlog = []; }, taken);
  const dest = hostileFixture(t);
  dest.db.prepare(
    `INSERT INTO mod_actions (id, sub_name, mod_handle, action, target_type, target_id, created_at)
     VALUES ('mod01', 'victim-sub', ?, 'collapse', 'post', '0000000000000f01', ?)`
  ).run(VICTIM, ts(3));
  const parsed = await parsedFixture(t);
  const before = snapshot(dest);
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    (err) => err.terminal === true && taken.test(err.message),
  );
  assert.deepEqual(snapshot(dest), before);
});

test('importSubArchive: refuses an archive that repeats an id', async (t) => {
  const repeats = /repeats an id/;
  await assertRefused(t, (p) => { p.posts.push({ ...p.posts[0] }); }, repeats);
  await assertRefused(t, (p) => { p.comments.push({ ...p.comments[0] }); }, repeats);
  await assertRefused(t, (p) => { p.modlog.push({ ...p.modlog[0] }); }, repeats);
});

// An insert that fails after the post rows are in.
test('importSubArchive: a failed insert leaves no post files', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  dest.db.exec(`CREATE TRIGGER no_comments BEFORE INSERT ON comments
    BEGIN SELECT RAISE(ABORT, 'comment insert refused'); END`);
  const before = snapshot(dest);
  dest.db.exec('BEGIN');
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    /comment insert refused/,
  );
  dest.db.exec('ROLLBACK');
  assert.deepEqual(snapshot(dest), before);
});

test('importSubArchive: a reply dated before its parent, or listed first, imports with its own time', async (t) => {
  for (const when of [ts(1), ts(20)]) {
    const dest = hostileFixture(t);
    const parsed = await parsedFixture(t);
    parsed.comments[1].created_at = when;
    parsed.comments.reverse();
    importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
    const reply = dest.db.prepare('SELECT parent_comment_id, created_at FROM comments WHERE id = ?').get('0000000000000c02');
    assert.deepEqual({ ...reply }, { parent_comment_id: '0000000000000c01', created_at: when });
  }
});

test('importSubArchive: refuses a comment that is its own ancestor', async (t) => {
  const loop = /its own ancestor/;
  await assertRefused(t, (p) => { p.comments[0].parent_comment_id = p.comments[0].id; }, loop);
  await assertRefused(t, (p) => { p.comments[0].parent_comment_id = p.comments[1].id; }, loop);
});

test('importSubArchive: a 20000-deep reply chain listed deepest first imports', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  const id = (i) => `d${i.toString(16).padStart(15, '0')}`;
  parsed.comments = Array.from({ length: 20000 }, (_, i) => ({
    ...parsed.comments[0], id: id(i + 1), parent_comment_id: i === 0 ? null : id(i),
  })).reverse();
  parsed.modlog = [];
  const result = importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  assert.equal(result.counts.comments, 20000);
});

test('importSubArchive: a failed file write removes the files already written', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.posts.push({ ...parsed.posts[0], id: '0000000000000a02' });
  parsed.postBodies.set('0000000000000a02', parsed.postBodies.get('0000000000000a01'));
  // A directory where the second post's file belongs.
  mkdirSync(join(dest.dir, '2026-05-06-0000000000000a02.md'));
  dest.db.exec('BEGIN');
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    // The write's own error, not the one from failing to unlink a directory.
    (err) => err.code === 'EISDIR' && err.syscall !== 'unlink',
  );
  dest.db.exec('ROLLBACK');
  assert.deepEqual(readdirSync(dest.dir).sort(), ['2026-05-06-0000000000000a02.md', VICTIM_FILE].sort());
});

// /dev/full stands in for a disk that fills partway through a file.
test('importSubArchive: the file whose write failed is removed too', { skip: !existsSync('/dev/full') }, async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.posts.push({ ...parsed.posts[0], id: '0000000000000a02' });
  parsed.postBodies.set('0000000000000a02', parsed.postBodies.get('0000000000000a01'));
  symlinkSync('/dev/full', join(dest.dir, '2026-05-06-0000000000000a02.md'));
  dest.db.exec('BEGIN');
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    (err) => err.code === 'ENOSPC',
  );
  dest.db.exec('ROLLBACK');
  assert.deepEqual(readdirSync(dest.dir), [VICTIM_FILE]);
});

test('importSubArchive: a destination name already taken is a terminal refusal', async (t) => {
  const taken = /already in use/;
  await assertRefused(t, (p) => { p.sub.name = 'victim-sub'; }, taken);
  await assertRefused(t, () => {}, taken, { renameTo: 'victim-sub' });
});

test('importSubArchive: refuses a sub name the create form would, from the archive or rename_to', async (t) => {
  for (const name of ['admin', 'system', '-bad-', 'bad-']) {
    await assertRefused(t, (p) => { p.sub.name = name; }, /sub name/);
    await assertRefused(t, () => {}, /sub name/, { renameTo: name });
  }
});

test('importSubArchive: a reserved archive name imports under a valid rename_to', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.sub.name = 'admin';
  const result = importDraft(dest.db, {
    parsed, postsDir: dest.dir, importerHandle: IMPORTER, renameTo: 'admin-archive',
  });
  assert.equal(result.subName, 'admin-archive');
});

test('importSubArchive: the active-sub cap applies, and a disabled sub frees a slot', async (t) => {
  const own = ({ db }) => {
    for (let i = 0; i < MAX_ACTIVE_SUBS_PER_OWNER; i++) {
      db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run(`mine-${i}`, IMPORTER, ts(0));
    }
  };
  await assertRefused(t, () => {}, /already run \d+ active subs/, { setup: own });

  const dest = hostileFixture(t);
  own(dest);
  dest.db.prepare("UPDATE subs SET disabled_at = ? WHERE name = 'mine-0'").run(ts(1));
  const parsed = await parsedFixture(t);
  assert.equal(importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }).subName, 'lobby');
});

test('importSubArchive: scores do not travel, and a collapsed row restarts from 0', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  Object.assign(parsed.posts[0], { score: 999999, collapsed_at: ts(30), score_at_collapse: -999999 });
  Object.assign(parsed.comments[0], { score: '999', collapsed_at: ts(30), score_at_collapse: 'x' });
  Object.assign(parsed.comments[1], { score: 999, score_at_collapse: -999 });
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  const row = (table, id) => ({ ...dest.db.prepare(`SELECT score, score_at_collapse FROM ${table} WHERE id = ?`).get(id) });
  assert.deepEqual(row('posts', '0000000000000a01'), { score: 0, score_at_collapse: 0 });
  assert.deepEqual(row('comments', '0000000000000c01'), { score: 0, score_at_collapse: 0 });
  assert.deepEqual(row('comments', '0000000000000c02'), { score: 0, score_at_collapse: null });
});

test('importSubArchive: skips modlog rows whose post or comment is not in the archive', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  const extra = (id, targetType, targetId) => ({
    ...parsed.modlog[0], id, action: 'remove', target_type: targetType, target_id: targetId,
  });
  parsed.modlog.push(extra('mod02', 'post', '0000000000000f01'), extra('mod03', 'comment', '0000000000000fc1'), extra('mod04', 'post', 'gone'));
  // A skipped row's mod must not leave a handle behind.
  parsed.modlog[1].mod_handle = '9'.repeat(64);
  const result = importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  assert.equal(result.counts.modActions, 1);
  assert.deepEqual(
    dest.db.prepare("SELECT id FROM mod_actions WHERE action != 'import'").all().map((r) => r.id), ['mod01'],
  );
  assert.equal(dest.db.prepare('SELECT 1 FROM handles WHERE handle = ?').get('9'.repeat(64)), undefined);
});

test('importSubArchive: refuses flairs the sub editor would not save', async (t) => {
  const ok = { slug: 'news', label: 'news', color: '#3b82f6' };
  const bad = [
    'not json', {}, 7, [null], [{ ...ok, slug: 'Bad Slug' }], [{ ...ok, color: 'red;background:url(//x)' }],
    [{ ...ok, label: 'x'.repeat(25) }], [{ ...ok, label: '   ' }], [ok, ok],
    Array.from({ length: 7 }, (_, i) => ({ ...ok, slug: `f${i}` })),
  ];
  for (const flairs of bad) await assertRefused(t, (p) => { p.sub.flairs = flairs; }, /flair/);
});

test('importSubArchive: a post flair the sub does not define is dropped', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.sub.flairs = [{ slug: 'news', label: 'news', color: '#3b82f6', extra: 'x' }];
  parsed.sub.flairs_required = true;
  parsed.posts.push({ ...parsed.posts[0], id: '0000000000000a02', flair_slug: 'stale' });
  parsed.postBodies.set('0000000000000a02', parsed.postBodies.get('0000000000000a01'));
  parsed.posts[0].flair_slug = 'news';
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  const slug = (id) => dest.db.prepare('SELECT flair_slug FROM posts WHERE id = ?').get(id).flair_slug;
  assert.equal(slug('0000000000000a01'), 'news');
  assert.equal(slug('0000000000000a02'), null);
  assert.equal(
    dest.db.prepare("SELECT flairs FROM subs WHERE name = 'lobby'").get().flairs,
    '[{"slug":"news","label":"news","color":"#3b82f6"}]',
  );
});

test('importSubArchive: refuses a description or default sort no live path writes', async (t) => {
  await assertRefused(t, (p) => { p.sub.description = 'x'.repeat(SUB_DESCRIPTION_MAX + 1); }, /sub description/);
  await assertRefused(t, (p) => { p.sub.description = { a: 1 }; }, /sub description/);
  await assertRefused(t, (p) => { p.sub.default_sort = 'top'; }, /default_sort/);
});

test('importSubArchive: refuses pseudonyms no instance could have stored', async (t) => {
  const bad = /malformed pseudonym/;
  for (const value of ['system', 'two words-here', '<b>-x', 'Clever-Tiger', 7, `${'a'.repeat(60)}-tiger`]) {
    await assertRefused(t, (p) => { p.posts[0].pseudonym = value; }, bad);
  }
  await assertRefused(t, (p) => { p.comments[0].pseudonym = ''; }, bad);
  await assertRefused(t, (p) => { p.modlog[0].mod_pseudonym = 'a b'; }, bad);
  await assertRefused(t, (p) => { p.sub.owner_pseudonym = 'a b'; }, bad);
});

test('importSubArchive: refuses an identity handle that is not 64 hex', async (t) => {
  await assertRefused(t, (p) => { p.posts[0].handle = '../x'; }, /malformed handle/);
  await assertRefused(t, (p) => { p.sub.owner_handle = ''; }, /malformed handle/);
});

test('importSubArchive: refuses ids outside the path-safe set', async (t) => {
  const bad = /id is not a valid id/;
  for (const id of ['a/b', '"><x', 'x'.repeat(65), 7, null]) {
    await assertRefused(t, (p) => { p.modlog[0].id = id; }, bad);
    await assertRefused(t, (p) => { p.comments = [{ ...p.comments[0], id }]; p.modlog = []; }, bad);
  }
});

test('importSubArchive: refuses modlog fields the table or renderer cannot take', async (t) => {
  await assertRefused(t, (p) => { p.modlog[0].action = 'nuke'; }, /action is not supported/);
  await assertRefused(t, (p) => { p.modlog[0].target_type = 'instance'; }, /target_type is not supported/);
  const onSub = (targetId) => (p) => {
    Object.assign(p.modlog[0], { action: 'export', target_type: 'sub', target_id: targetId });
  };
  await assertRefused(t, onSub(7), /target_id is not text/);
  await assertRefused(t, onSub('x'.repeat(65)), /target_id exceeds/);
  await assertRefused(t, (p) => { p.modlog[0].reason = { a: 1 }; }, /reason is not text/);
});

test('importSubArchive: refuses a comment id the routes cannot address', async (t) => {
  for (const id of ['abcd', 'A'.repeat(16), '0'.repeat(17)]) {
    await assertRefused(t, (p) => { p.comments = [{ ...p.comments[0], id }]; p.modlog = []; }, /comment id is not a valid id/);
  }
});

test('importSubArchive: refuses an action on a target type it cannot have', async (t) => {
  const misfit = /target_type is not supported for its action/;
  const pairs = [
    ['ban', 'sub', 'victim-sub'], ['export', 'post', '0000000000000a01'], ['collapse', 'handle', ALICE],
    ['auto_disable_inactivity', 'handle', ALICE], ['auto_uncollapse_community', 'sub', 'lobby'],
  ];
  for (const [action, targetType, targetId] of pairs) {
    await assertRefused(t, (p) => {
      Object.assign(p.modlog[0], { action, target_type: targetType, target_id: targetId });
    }, misfit);
  }
});

test('importSubArchive: a modlog row about the sub names the destination sub', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  const actions = ['auto_disable_inactivity', 'manual_reactivate', 'export', 'import'];
  parsed.modlog = actions.map((action, i) => ({
    ...parsed.modlog[0], id: `sub0${i}`, action, target_type: 'sub', target_id: 'victim-sub',
  }));
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER, renameTo: 'annex' });
  assert.deepEqual(
    dest.db.prepare("SELECT DISTINCT target_id FROM mod_actions WHERE target_type = 'sub'").all().map((r) => r.target_id),
    ['annex'],
  );
});

// An exported fixture with its JSON files rewritten and the manifest re-hashed.
async function rebuiltArchive(t, edit) {
  const { tar, postsDir, sourceDb } = await buildFixtureArchive('lobby');
  t.after(() => { rmSync(postsDir, { recursive: true, force: true }); sourceDb.close(); });
  const entries = readTar(tar);
  const json = (path) => JSON.parse(entries.get(path));
  const files = {};
  for (const path of ['manifest.json', 'subs.json', 'posts.json', 'comments.json', 'modlog.json', 'votes.json']) {
    files[path] = json(path);
  }
  edit(files, entries);
  for (const [path, value] of Object.entries(files)) {
    if (path === 'manifest.json' || !entries.has(path)) continue;
    entries.set(path, Buffer.from(typeof value === 'string' ? value : JSON.stringify(value)));
  }
  const manifest = files['manifest.json'];
  if (Array.isArray(manifest?.files)) {
    for (const f of manifest.files) {
      const body = entries.get(f.path);
      if (body) Object.assign(f, { size: body.length, sha256: sha256Hex(body) });
    }
  }
  entries.set('manifest.json', Buffer.from(typeof manifest === 'string' ? manifest : JSON.stringify(manifest)));
  return writeTar([...entries].map(([path, body]) => ({ path, body })));
}

test('parseAndVerifyArchive: a malformed archive is a terminal refusal with a readable message', async (t) => {
  const unlist = (path) => (f) => { f['manifest.json'].files = f['manifest.json'].files.filter((x) => x.path !== path); };
  const set = (path, value) => (f) => { f[path] = value; };
  const cases = [
    [set('manifest.json', 'not json'), /manifest\.json is not valid JSON/],
    [set('manifest.json', null), /not an object/],
    [set('manifest.json', []), /format_version/],
    [(f) => { f['manifest.json'].format_version = { toString: 1 }; }, /format_version/],
    [(f) => { Object.assign(f['manifest.json'], { kind: 'user', scope: { handle_attribution: 'a' } }); }, /only kind=sub/],
    [(f) => { f['manifest.json'].files.push({ path: 'gone', size: 0, sha256: '0'.repeat(64) }); }, /missing file gone/],
    [set('subs.json', 'not json'), /subs\.json is not valid JSON/],
    [set('subs.json', null), /exactly one entry/],
    [set('subs.json', [null]), /subs\.json entry is not an object/],
    [set('subs.json', [[]]), /subs\.json entry is not an object/],
    [set('subs.json', [{ name: { toString: 1 } }]), /does not match/],
    [set('posts.json', {}), /posts\.json is not a list of objects/],
    [set('posts.json', [null]), /posts\.json is not a list of objects/],
    [set('comments.json', 5), /comments\.json is not a list of objects/],
    [set('modlog.json', [[]]), /modlog\.json is not a list of objects/],
    [set('votes.json', null), /votes\.json is not an object/],
    [(f) => { f['posts.json'][0].id = 'abcd'; }, /post id is not a valid id/],
    [(f, e) => { e.delete('posts/0000000000000a01.md'); }, /missing file posts/],
    [(f, e) => { e.delete('posts/0000000000000a01.md'); unlist('posts/0000000000000a01.md')(f); }, /not listed in the manifest/],
    [unlist('posts/0000000000000a01.md'), /not listed in the manifest/],
    ...['subs.json', 'posts.json', 'comments.json', 'modlog.json', 'votes.json'].map(
      (path) => [unlist(path), new RegExp(`does not list ${path.replace('.', '\\.')}`)],
    ),
  ];
  for (const [edit, pattern] of cases) {
    const tar = await rebuiltArchive(t, edit);
    assert.throws(() => parseAndVerifyArchive(tar), (err) => {
      assert.match(err.message, pattern);
      assert.equal(err.terminal, true, `retried: ${err.message}`);
      return true;
    });
  }
});

test('parseAndVerifyArchive: damage is retried, and is reported before the shape of the damaged file', async (t) => {
  const tar = await rebuiltArchive(t, (f) => { f['posts.json'] = [null]; });
  // Same length, different bytes: the manifest no longer matches posts.json.
  tar[tar.indexOf(Buffer.from('[null]'))] = 0x7b;
  assert.throws(() => parseAndVerifyArchive(tar), (err) => /sha256 mismatch/.test(err.message) && !err.terminal);
});

test('importSubArchive: an over-long modlog reason keeps the action and drops the text', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.modlog[0].reason = 'x'.repeat(COMMENT_BODY_MAX + 1);
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  const row = dest.db.prepare("SELECT action, reason FROM mod_actions WHERE id = 'mod01'").get();
  assert.deepEqual({ ...row }, { action: 'collapse', reason: null });
});

test('importSubArchive: refuses bad manifest fields', async (t) => {
  const i = (field, value) => (p) => { p.manifest.instance[field] = value; };
  await assertRefused(t, (p) => { p.manifest.exported_at = '2026-99-99Tx'; }, /exported_at/);
  await assertRefused(t, i('forum_name', 'x'.repeat(201)), /forum_name exceeds/);
  await assertRefused(t, i('base_url', `https://x/${'y'.repeat(2048)}`), /base_url exceeds/);
  await assertRefused(t, i('pubkey_fingerprint', 'unsigned'), /pubkey_fingerprint is malformed/);
});

test('importSubArchive: a base_url that is not http(s) never becomes the source link', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.manifest.instance.base_url = 'javascript:alert(1)';
  importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  assert.equal(dest.db.prepare("SELECT imported_from_url AS u FROM subs WHERE name = 'lobby'").get().u, null);
});

// A second sub from the same source sharing both authors.
function asSecondSub(parsed) {
  Object.assign(parsed.sub, { name: 'annex' });
  Object.assign(parsed.posts[0], { id: '0000000000000a02' });
  parsed.postBodies.set('0000000000000a02', parsed.postBodies.get('0000000000000a01'));
  parsed.comments = [{ ...parsed.comments[0], id: '0000000000000c03', post_id: '0000000000000a02' }];
  parsed.modlog = [];
  return parsed;
}

test('importSubArchive: unsigned imports mark authors and modlog rows as imported', async (t) => {
  const dest = hostileFixture(t);
  const run = (parsed) => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  run(await parsedFixture(t, null));
  assert.equal(run(asSecondSub(await parsedFixture(t, null))).counts.handles, 0);
  const mark = (sql, key) => dest.db.prepare(sql).get(key).m;
  assert.equal(mark('SELECT imported_from_fingerprint AS m FROM handles WHERE handle = ?', ALICE), 'unsigned');
  assert.equal(mark('SELECT imported_from_fingerprint AS m FROM mod_actions WHERE id = ?', 'mod01'), 'unsigned');
  // A signed source did not introduce these handles.
  const signed = asSecondSub(await parsedFixture(t));
  signed.sub.name = 'third';
  signed.posts[0].id = '0000000000000a03';
  signed.postBodies.set('0000000000000a03', signed.postBodies.get('0000000000000a02'));
  signed.comments = [];
  assert.throws(() => run(signed), /already exists on this instance/);
});

test('importSubArchive: a genuine export with system, community, ban and removal rows and at-cap text imports', async (t) => {
  const src = memDb();
  const srcDir = mkdtempSync(join(tmpdir(), 'plato-importtest-src-'));
  t.after(() => { rmSync(srcDir, { recursive: true, force: true }); src.close(); });
  seedSourceFixture(src, srcDir, 'lobby');
  setSubFlairs(src, 'lobby', {
    flairs: [{ slug: 'news', label: 'x'.repeat(FLAIR_LABEL_MAX), color: '#3B82F6' }], flairsRequired: true,
  });
  setSubDescription(src, 'lobby', 'd'.repeat(SUB_DESCRIPTION_MAX));
  // At-cap content through the live write paths, with browser CRLF line breaks.
  const atCap = (max) => 'x\r\n'.repeat(20) + 'y'.repeat(max - 40);
  const title = 't'.repeat(TITLE_MAX);
  const { draftId } = submitDraft(src, { title, body: atCap(BODY_MAX), subName: 'lobby', flairSlug: 'news' });
  const { postId } = finalizeDraft(src, { draftId, handle: ALICE, postsDir: srcDir });
  const { draftId: d2 } = submitDraft(src, { title: 'edited', body: 'b', subName: 'lobby', flairSlug: 'news' });
  const { postId: edited } = finalizeDraft(src, { draftId: d2, handle: ALICE, postsDir: srcDir });
  editPost(src, { postId: edited, handle: ALICE, body: atCap(BODY_MAX), postsDir: srcDir });
  const { commentId } = addComment(src, { postId, handle: BOB, body: atCap(COMMENT_BODY_MAX) });
  recordAction(src, { subName: 'lobby', modHandle: ALICE, action: 'remove', targetType: 'post', targetId: postId, reason: 'r' });
  ensureHandle(src, 'f'.repeat(64), 'lurker-pseudo'); // banned, never posted here
  recordAction(src, { subName: 'lobby', modHandle: ALICE, action: 'ban', targetType: 'handle', targetId: 'f'.repeat(64) });
  const row = src.prepare(
    `INSERT INTO mod_actions (id, sub_name, mod_handle, action, target_type, target_id, created_at) VALUES (?, 'lobby', ?, ?, ?, ?, ?)`
  );
  row.run('sys01', SYSTEM_HANDLE, 'collapse', 'comment', commentId, ts(40));
  row.run('community01', null, 'auto_uncollapse_community', 'comment', commentId, ts(41));
  row.run('export01', ALICE, 'export', 'sub', 'lobby', ts(42));

  const parsed = parseAndVerifyArchive(buildSubArchiveBytes(src, 'lobby', {
    postsDir: srcDir, branding: { forumName: 'sourceforum', baseUrl: '' }, platoVersion: '0.1.0',
  }));
  const dest = hostileFixture(t);
  const result = importSubArchive(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  assert.equal(result.counts.posts, 3);
  assert.equal(result.counts.comments, 3);
  assert.equal(result.counts.modActions, 6);
  assert.equal(
    dest.db.prepare('SELECT flair_slug FROM posts WHERE id = ?').get(postId).flair_slug, 'news',
  );
  // Submitted and edited bodies at the cap arrive whole.
  for (const id of [postId, edited]) {
    const body = (db, dir) => getPost(db, id, dir).body;
    assert.equal(body(dest.db, dest.dir), body(src, srcDir));
  }

  // The imported sub travels on: suffixed pseudonyms, [imported] rows, the
  // native import row, and one row naming content no export carries.
  const carol = '7'.repeat(64);
  ensureHandle(dest.db, carol, 'alice-pseudo-2');
  addComment(dest.db, { postId: edited, handle: carol, body: 'from the second instance' });
  dest.db.prepare(
    `INSERT INTO mod_actions (id, sub_name, mod_handle, action, target_type, target_id, created_at)
     VALUES ('stray01', 'lobby', ?, 'collapse', 'post', 'gone', ?)`
  ).run(IMPORTER, ts(50));
  const again = parseAndVerifyArchive(buildSubArchiveBytes(dest.db, 'lobby', {
    postsDir: dest.dir, branding: { forumName: 'second', baseUrl: 'https://second.example.com' },
    platoVersion: '0.1.0', pubkeyFingerprint: `sha256:${'3'.repeat(64)}`,
  }));
  // A fresh instance: nothing from the second one is local to it.
  const third = memDb();
  const thirdDir = mkdtempSync(join(tmpdir(), 'plato-importtest-third-'));
  t.after(() => { rmSync(thirdDir, { recursive: true, force: true }); third.close(); });
  ensureHandle(third, '8'.repeat(64), 'third-pseudo');
  const onward = importSubArchive(third, { parsed: again, postsDir: thirdDir, importerHandle: '8'.repeat(64) });
  assert.equal(onward.counts.posts, 3);
  assert.equal(onward.counts.comments, 4);
  assert.equal(onward.counts.modActions, 7);
});

test('importSubArchive: a handle is reusable by the source that introduced it, and by no other', async (t) => {
  const fp = `sha256:${'1'.repeat(64)}`;
  const dest = hostileFixture(t);
  const run = (parsed) => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER });
  run(await parsedFixture(t, fp));
  const other = asSecondSub(await parsedFixture(t, `sha256:${'2'.repeat(64)}`));
  assert.throws(() => run(other), /already exists on this instance/);
  assert.equal(run(asSecondSub(await parsedFixture(t, fp))).counts.handles, 0);
});

// --- the gate ---

const refusal = (pattern, terminal = true) => (err) => {
  assert.match(err.message, pattern);
  assert.equal(err.terminal === true, terminal, err.message);
  return true;
};

test('parseAndVerifyArchive: posts, comments and modlog rows are capped at 50000 together', async (t) => {
  const draft = await parsedFixture(t);
  const id = (i) => i.toString(16).padStart(16, '0');
  draft.comments = [draft.comments[0]];
  const row = draft.modlog[0];
  draft.modlog = Array.from({ length: 50_000 - 2 }, (_, i) => ({ ...row, id: id(i), target_type: 'post', target_id: draft.posts[0].id }));
  assert.equal(parseAndVerifyArchive(pack(draft)).modlog.length, 49_998);
  // Rows the save would drop still count.
  draft.modlog.push({ ...row, id: id(50_000), target_type: 'post', target_id: 'gone' });
  assert.throws(() => parseAndVerifyArchive(pack(draft)), refusal(/more than 50000/));
});

test('parseAndVerifyArchive: a post file over 256 KiB is refused unread', async (t) => {
  const draft = await parsedFixture(t);
  const file = (size) => {
    const head = '---\n';
    const tail = '---\n\nhi\n';
    const pad = size - head.length - tail.length;
    return Buffer.from(`${head}k: ${'y'.repeat(pad - 4)}\n${tail}`);
  };
  draft.postBodies.set(draft.posts[0].id, file(256 * 1024 + 1));
  assert.throws(() => parseAndVerifyArchive(pack(draft)), refusal(/exceeds 262144 bytes/));
  draft.postBodies.set(draft.posts[0].id, file(256 * 1024));
  assert.equal(parseAndVerifyArchive(pack(draft)).bodies.get(draft.posts[0].id), 'hi');
});

test('parseAndVerifyArchive: the largest post the caps allow fits under the file cap', async (t) => {
  const draft = await parsedFixture(t);
  draft.posts[0].title = '\u0001'.repeat(TITLE_MAX); // six bytes each once quoted
  const body = '\u20ac'.repeat(BODY_MAX - 1000) + '\r\n'.repeat(999) + '\u20ac';
  draft.postBodies.set(draft.posts[0].id, Buffer.from(`---\ntitle: ${JSON.stringify(draft.posts[0].title)}\n---\n\n${body}\n`));
  assert.equal(parseAndVerifyArchive(pack(draft)).bodies.get(draft.posts[0].id).length, BODY_MAX);
});

test('parseAndVerifyArchive: a timestamp ahead of our clock is retried, a malformed one is final', async (t) => {
  const now = Date.now();
  const ahead = now + 60_000;
  const fields = [
    (d, v) => { d.manifest.exported_at = new Date(v).toISOString(); },
    (d, v) => { d.sub.created_at = v; },
    (d, v) => { d.posts[0].created_at = v; },
    (d, v) => { d.posts[0].edited_at = v; },
    (d, v) => { d.comments[0].created_at = v; },
    (d, v) => { d.modlog[0].created_at = v; },
  ];
  for (const set of fields) {
    const draft = await parsedFixture(t);
    set(draft, ahead);
    const tar = pack(draft);
    assert.throws(() => parseAndVerifyArchive(tar, { now }), refusal(/not a valid past timestamp/, false));
    parseAndVerifyArchive(tar, { now: ahead });
  }
  for (const set of [
    (d) => { d.manifest.exported_at = '2026-99-99Tx'; },
    (d) => { d.manifest.exported_at = `2026-05-06T00:00:00.${'0'.repeat(100)}Z`; },
    (d) => { d.posts[0].created_at = -1; },
    (d) => { d.posts[0].created_at = 1.5; },
  ]) {
    const draft = await parsedFixture(t);
    set(draft);
    assert.throws(() => parseAndVerifyArchive(pack(draft)), refusal(/exported_at|created_at/));
  }
});

test('parseAndVerifyArchive: no refusal quotes unbounded archive text', async (t) => {
  const big = 'x'.repeat(100_000);
  const listing = (entry) => (f) => { f['manifest.json'].files.push({ path: big, size: 0, sha256: '0'.repeat(64), ...entry }); };
  const cases = [
    (f) => { f['manifest.json'].format_version = big; },
    (f) => { f['manifest.json'].kind = big; },
    (f) => { f['manifest.json'].scope.sub = big; },
    (f) => { f['manifest.json'].exported_at = `2026-05-06T${big}`; },
    (f) => { f['manifest.json'].instance.forum_name = big; },
    (f) => { f['manifest.json'].instance.base_url = big; },
    listing({}),
    listing({ sha256: 'no' }),
    listing({ size: -1 }),
    listing({ path: `/${big}` }),
    (f) => { listing({})(f); listing({})(f); },
  ];
  for (const edit of cases) {
    const tar = await rebuiltArchive(t, edit);
    assert.throws(() => parseAndVerifyArchive(tar), (err) => {
      assert.ok(err.message.length < 500, `${err.message.length} characters`);
      assert.equal(err.terminal, true, err.message.slice(0, 100));
      return true;
    });
  }
});

test('failImport: stores at most 500 characters of the error', () => {
  const db = memDb();
  ensureHandle(db, ALICE, 'alice-pseudo');
  const job = enqueueSubImport(db, { sourceUrl: SOURCE_URL, requestedBy: ALICE });
  claimNextPendingImport(db);
  for (const terminal of [false, true]) {
    failImport(db, job.id, { errorMessage: 'x'.repeat(10_000), terminal });
    assert.equal(db.prepare('SELECT error_message FROM import_jobs').get().error_message.length, 500);
  }
});

test('importSubArchive: pseudonym suffix exhaustion is a terminal refusal', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.comments = Array.from({ length: 101 }, (_, i) => ({
    ...parsed.comments[0], id: i.toString(16).padStart(16, '0'), parent_comment_id: null,
    handle: (i + 1).toString(16).padStart(64, '0'), pseudonym: 'red-fox',
  }));
  parsed.modlog = [];
  // Found while inserting, so it needs the worker's transaction to undo.
  dest.db.exec('BEGIN');
  assert.throws(
    () => importDraft(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    refusal(/disambiguation exhausted/),
  );
  dest.db.exec('ROLLBACK');
});

test('importSubArchive: authors sharing a pseudonym do not rescan taken suffixes', async (t) => {
  const dest = hostileFixture(t);
  const parsed = await parsedFixture(t);
  parsed.comments = Array.from({ length: 99 }, (_, i) => ({
    ...parsed.comments[0], id: i.toString(16).padStart(16, '0'), parent_comment_id: null,
    handle: (i + 1).toString(16).padStart(64, '0'), pseudonym: 'red-fox',
  }));
  parsed.modlog = [];
  const checked = parseAndVerifyArchive(pack(parsed));
  const prepare = dest.db.prepare.bind(dest.db);
  let lookups = 0;
  t.mock.method(dest.db, 'prepare', (sql) => {
    if (sql === 'SELECT 1 FROM handles WHERE pseudonym = ?') lookups++;
    return prepare(sql);
  });
  importSubArchive(dest.db, { parsed: checked, postsDir: dest.dir, importerHandle: IMPORTER });
  const names = prepare("SELECT pseudonym FROM handles WHERE pseudonym LIKE 'red-fox%'").all().map((r) => r.pseudonym);
  assert.deepEqual(names.sort(), ['red-fox', ...Array.from({ length: 98 }, (_, i) => `red-fox-${i + 2}`)].sort());
  assert.ok(lookups < 3 * 99, `${lookups} lookups for 99 authors`);
});

test('importSubArchive: a database error while checking the sub cap stays retryable', async (t) => {
  const dest = hostileFixture(t);
  const parsed = parseAndVerifyArchive(pack(await parsedFixture(t)));
  const prepare = dest.db.prepare.bind(dest.db);
  t.mock.method(dest.db, 'prepare', (sql) => {
    if (!sql.includes('COUNT(*) AS n FROM subs')) return prepare(sql);
    throw Object.assign(new Error('disk I/O error'), { code: 'ERR_SQLITE_ERROR' });
  });
  assert.throws(
    () => importSubArchive(dest.db, { parsed, postsDir: dest.dir, importerHandle: IMPORTER }),
    (err) => err.message === 'disk I/O error' && !err.terminal,
  );
});

// --- the worker ---

// Runs bin/run-import-queue.js against a fresh destination database. The fetch
// is stubbed in the child; the SSRF guard still runs, against a public address
// literal. `edit` changes the archive's parts, `preload` is extra child code.
async function runWorker(t, prepare, { edit, preload = '' } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'plato-importtest-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { tar, postsDir, sourceDb } = await buildFixtureArchive('lobby', null);
  t.after(() => { rmSync(postsDir, { recursive: true, force: true }); sourceDb.close(); });
  const draft = draftOf(tar);
  edit?.(draft);

  const dbPath = join(dir, 'forum.db');
  const db = openDb(dbPath);
  t.after(() => db.close());
  applyAllMigrations(db);
  ensureHandle(db, IMPORTER, 'importer-pseudo');
  prepare(db);
  const job = enqueueSubImport(db, { sourceUrl: 'https://93.184.216.34/a.tar.gz', requestedBy: IMPORTER });
  writeFileSync(join(dir, 'a.tar.gz'), gzipSync(edit ? pack(draft) : tar));

  const stub = `import { readFileSync } from 'node:fs';
    globalThis.fetch = async () => new Response(readFileSync(process.env.ARCHIVE_FILE));
    const realNow = Date.now;
    Date.now = () => realNow() + Number(process.env.CLOCK_AHEAD_MS ?? 0);
    ${preload}`;
  const run = (env = {}) => spawnSync(process.execPath, [
    '--import', `data:text/javascript,${encodeURIComponent(stub)}`,
    resolve(HERE, '../../bin/run-import-queue.js'),
  ], {
    env: {
      ...process.env,
      DB_PATH: dbPath, POSTS_DIR: join(dir, 'posts'), ARCHIVE_FILE: join(dir, 'a.tar.gz'),
      PLATO_FLIGHTLOG_FILE: join(dir, 'errors.jsonl'),
      IMPORT_OFFPEAK_DISABLE: '1', IMPORT_ALLOW_UNSIGNED: '1',
      ...env,
    },
    encoding: 'utf8',
  });
  const readRow = () => db.prepare('SELECT * FROM import_jobs WHERE id = ?').get(job.id);
  const res = run();
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.equal(db.prepare("SELECT 1 FROM subs WHERE name = 'lobby'").get(), undefined);
  return { db, dir, res, run, readRow, row: readRow() };
}

test('run-import-queue: a refused archive fails the job on the first attempt and writes nothing', async (t) => {
  const { dir, row } = await runWorker(t, (db) => {
    // The archive's post id is already taken here.
    ensureHandle(db, VICTIM, 'victim-pseudo');
    db.prepare('INSERT INTO subs (name, owner_handle, created_at) VALUES (?, ?, ?)').run('victim-sub', VICTIM, ts(0));
    db.prepare('INSERT INTO posts (id, sub_name, handle, title, file_path, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run('0000000000000a01', 'victim-sub', VICTIM, 'mine', 'posts/mine.md', ts(1));
  });
  assert.ok(row.failed_at, 'terminal on attempt 1');
  assert.equal(row.retry_count, 1);
  assert.match(row.error_message, /already exists on this instance/);
  assert.ok(!readdirSync(dir).includes('posts'), 'no post files');
});

test('run-import-queue: an https URL that redirects to http is not followed', async (t) => {
  const { row } = await runWorker(t, () => {}, {
    preload: `globalThis.fetch = async (url) => url === 'https://93.184.216.34/a.tar.gz'
      ? new Response(null, { status: 302, headers: { location: 'http://93.184.216.34/a.tar.gz' } })
      : new Response(readFileSync(process.env.ARCHIVE_FILE));`,
  });
  assert.match(row.error_message, /must be https/);
  assert.equal(row.completed_at, null);
});

test('run-import-queue: a failed COMMIT leaves no post files', async (t) => {
  // A deferred foreign key is only checked at COMMIT, after the files are written.
  const { dir, row } = await runWorker(t, (db) => {
    db.exec(`
      CREATE TABLE commit_blocker (x TEXT REFERENCES subs(name) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER block_commit AFTER INSERT ON mod_actions WHEN NEW.action = 'import'
      BEGIN INSERT INTO commit_blocker VALUES ('no-such-sub'); END;
    `);
  });
  assert.match(row.error_message, /FOREIGN KEY/);
  assert.equal(row.failed_at, null, 'retried');
  assert.deepEqual(readdirSync(join(dir, 'posts')), []);
});

test('run-import-queue: a source clock ahead of ours is retried until it passes', async (t) => {
  const hour = 3_600_000;
  const { db, run, readRow, row } = await runWorker(t, () => {}, {
    edit: (d) => { d.manifest.exported_at = new Date(Date.now() + hour).toISOString(); },
  });
  assert.equal(row.failed_at, null, 'requeued');
  assert.equal(row.started_at, null);
  const res = run({ CLOCK_AHEAD_MS: String(2 * hour) });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.ok(readRow().completed_at);
  assert.ok(db.prepare("SELECT 1 FROM subs WHERE name = 'lobby'").get());
});

test('run-import-queue: a refused manifest stamps nothing on the job and stores a short error', async (t) => {
  const big = 'x'.repeat(1_000_000);
  const { dir, res, row } = await runWorker(t, () => {}, {
    edit: (d) => { d.manifest.instance.forum_name = big; },
  });
  assert.ok(row.failed_at, 'terminal on attempt 1');
  for (const column of ['source_scope_sub', 'source_exported_at', 'source_base_url', 'source_forum_name', 'archive_size_bytes']) {
    assert.equal(row[column], null, column);
  }
  assert.ok(row.error_message.length < 500);
  assert.ok(res.stderr.length < 2000);
  assert.ok(readFileSync(join(dir, 'errors.jsonl')).length < 5000);
});

test('run-import-queue: an unexpected error while checking the archive is final', async (t) => {
  const { row } = await runWorker(t, () => {}, {
    preload: "Map.groupBy = () => { throw new TypeError('boom'); };",
  });
  assert.equal(row.error_message, 'boom');
  assert.ok(row.failed_at, 'terminal on attempt 1');
  assert.equal(row.source_scope_sub, null, 'thrown before the job was stamped or a transaction opened');
});

test('run-import-queue: when SQLite has already rolled back, the original error is reported', async (t) => {
  const { dir, row } = await runWorker(t, (db) => {
    // RAISE(ROLLBACK) ends the transaction, as a full disk does.
    db.exec(`CREATE TRIGGER fill_disk BEFORE INSERT ON comments
      BEGIN SELECT RAISE(ROLLBACK, 'database or disk is full'); END`);
  });
  assert.equal(row.error_message, 'database or disk is full');
  assert.equal(row.failed_at, null, 'retried');
  assert.ok(!readdirSync(dir).includes('posts'), 'no post files');
});
