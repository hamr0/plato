// Sub-import builder (M7/B5).
//
// Takes a parsed archive (Map<path, Buffer>) and a destination DB; inserts
// the sub, its handles, posts, comments, mod actions, and writes the
// markdown post bodies to disk under postsDir.
//
// Pure-ish — does talk to the DB and the filesystem, but no HTTP, no
// signature verification, no cron. Worker (bin/run-import-queue.js) wraps
// this with the URL fetch + queue plumbing.
//
// The flow:
//   1. Read and check manifest.json, then verify per-file SHA-256 against it
//      (transit integrity).
//   2. Parse posts.json, comments.json, modlog.json, subs.json and votes.json,
//      each of which the manifest must list, and check their shapes.
//   3. Validate the contents (validateArchiveContents): the archive is wholly
//      attacker-controlled, so any violation refuses it before any write.
//      Modlog rows pointing at a post/comment it doesn't carry are dropped.
//   4. Resolve destination sub name (rename_to or scope.sub); refuse if taken.
//   5. Insert handles for every (handle, pseudonym) pair the archive
//      references — preserving archived pseudonyms verbatim, OR appending
//      a numeric suffix on collision (donkey-tiger → donkey-tiger-2).
//      Imported handles are marked with imported_from_fingerprint so
//      they're permanently unclaimable.
//   6. Insert the sub row with imported_from_url / imported_from_fingerprint
//      / imported_at / imported_at_source set, owner_handle = importer.
//   7. Insert posts with original IDs and timestamps; scores start at 0.
//   8. Insert comments with original IDs, parents first, likewise at score 0.
//   9. Insert mod_actions with imported_from_fingerprint set so the
//      modlog renderer can prepend "[imported]" to the action label.
//  10. Last, copy posts/<id>.md from the archive into postsDir.
//
// Errors abort the whole import — the caller is responsible for wrapping
// in a transaction. We don't BEGIN here so the worker can choose its
// own boundaries.

import { writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { sha256Hex, validateManifest } from './manifest.js';
import { readTar } from './extract.js';
import { recordSubImport, ACTION_TARGET_TYPES } from '../content/mod.js';
import { TITLE_MAX, BODY_MAX, parseFrontmatter } from '../content/post.js';
import { COMMENT_BODY_MAX } from '../content/comment.js';
import { SYSTEM_HANDLE } from '../content/spamPatterns.js';
import { HANDLE_RE } from '../identity/pseudonym.js';
import {
  AUTO_UNCOLLAPSE_POST_FLOOR, AUTO_UNCOLLAPSE_COMMENT_FLOOR, validateSubDescription,
  validateSubName, assertActiveSubSlot,
} from '../content/sub.js';
import { parseFlairs, serializeFlairs } from '../content/flair.js';
import { FLAG_THRESHOLD_FLOOR } from '../content/flag.js';

// Every file the importer reads besides manifest.json and the post bodies.
const DATA_FILES = ['subs.json', 'posts.json', 'comments.json', 'modlog.json', 'votes.json'];
// The only post/comment id format any version writes, and the only one the
// routes match.
const CONTENT_ID_RE = /^[0-9a-f]{16}$/;
// Modlog ids only need to be path-safe: no separator or '.'.
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
// "<adjective>-<animal>", or the handle-prefix fallback, plus any collision
// suffixes (they stack when an imported sub is exported and imported again).
const PSEUDONYM_RE = /^(?:[a-z]+-[a-z]+|[0-9a-f]{8})(?:-\d+)*$/;
const PSEUDONYM_MAX = 64;
const FINGERPRINT_RE = /^sha256:[0-9a-f]{64}$/;
// Stands in for a fingerprint so authors from an unsigned archive still read
// as imported. FINGERPRINT_RE keeps a signed archive from claiming it.
const UNSIGNED_SOURCE = 'unsigned';
const FORUM_NAME_MAX = 200;
const BASE_URL_MAX = 2048;

// Clamp a per-sub spam-defense value from the manifest up to this
// instance's floor. The source instance may have run with looser
// floors (older plato version, or a fork that lowered them); the
// destination always enforces its own. Non-integers and missing
// values fall back to the floor outright.
function clampToFloor(value, floor) {
  if (!Number.isSafeInteger(value)) return floor;
  return value < floor ? floor : value;
}

// Pseudonym format from src/identity/pseudonym.js: "<adjective>-<animal>"
// (two unique-names-generator words separated by a single hyphen). On
// collision with an existing pseudonym on this instance, append a
// numeric suffix at storage time so the UNIQUE handles.pseudonym
// constraint holds: donkey-tiger → donkey-tiger-2 → donkey-tiger-3 …
//
// The render layer (pseudonymsByHandle in src/web/app.js) wraps every
// imported pseudonym in a span with class="imported-author" (dim +
// italic) and aria-label="imported author <name>" so a reader can
// tell at a glance that replies won't reach the archived author.
// The numeric suffix is stripped at display time — it's plumbing for
// the UNIQUE constraint, not user-facing.
//
// PRD §Cross-instance imports — Identity model.
//
// Returns { value, disambiguated: boolean }. Throws only on extreme
// collision exhaustion (>100 attempts), which is operationally
// impossible at hobby scale.
export function pseudonymForImport(db, archivedPseudonym) {
  const existing = db.prepare('SELECT 1 FROM handles WHERE pseudonym = ?').get(archivedPseudonym);
  if (!existing) return { value: archivedPseudonym, disambiguated: false };

  for (let i = 2; i < 100; i++) {
    const candidate = `${archivedPseudonym}-${i}`;
    const collide = db.prepare('SELECT 1 FROM handles WHERE pseudonym = ?').get(candidate);
    if (!collide) return { value: candidate, disambiguated: true };
  }
  throw new Error(`pseudonymForImport: disambiguation exhausted for ${archivedPseudonym}`);
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function parseJson(entries, path) {
  try { return JSON.parse(entries.get(path).toString('utf8')); }
  catch { return refuse(`${path} is not valid JSON`); }
}

// Parse the archive bytes into the canonical structures + verify per-file
// SHA-256s against the manifest. Returns
// { manifest, sub, posts, comments, modlog, votes, postBodies: Map<id, Buffer> }.
// Throws on schema, hash, or shape failure. A tar, size or hash failure can be
// a damaged download, so only those leave err.terminal unset.
export function parseAndVerifyArchive(tarBuf) {
  const entries = readTar(tarBuf);

  if (!entries.has('manifest.json')) refuse('archive has no manifest.json');
  const manifest = parseJson(entries, 'manifest.json');
  try { validateManifest(manifest); }
  catch (err) { refuse(err.message); }
  if (manifest.kind !== 'sub') {
    refuse(`only kind=sub archives are importable (got kind=${manifest.kind})`);
  }

  // Verify hashes for every file the manifest claims.
  for (const f of manifest.files) {
    const e = entries.get(f.path);
    if (!e) refuse(`manifest references missing file ${f.path}`);
    if (e.length !== f.size) {
      throw new Error(`import: ${f.path} size mismatch (manifest=${f.size}, actual=${e.length})`);
    }
    if (sha256Hex(e) !== f.sha256) {
      throw new Error(`import: ${f.path} sha256 mismatch — archive corrupt`);
    }
  }
  // Only a listed file has been hash-checked.
  const listed = new Set(manifest.files.map((f) => f.path));
  for (const path of DATA_FILES) {
    if (!listed.has(path)) refuse(`manifest does not list ${path}`);
  }

  const [subs, posts, comments, modlog, votes] = DATA_FILES.map((path) => parseJson(entries, path));
  if (!Array.isArray(subs) || subs.length !== 1) {
    refuse(`subs.json must have exactly one entry (got ${Array.isArray(subs) ? subs.length : 'non-array'})`);
  }
  const sub = subs[0];
  if (!isObject(sub)) refuse('subs.json entry is not an object');
  if (sub.name !== manifest.scope.sub) {
    refuse(`subs.json[0].name does not match manifest.scope.sub (${manifest.scope.sub})`);
  }
  for (const [path, rows] of [['posts.json', posts], ['comments.json', comments], ['modlog.json', modlog]]) {
    if (!Array.isArray(rows) || !rows.every(isObject)) refuse(`${path} is not a list of objects`);
  }
  if (!isObject(votes)) refuse('votes.json is not an object');

  const postBodies = new Map();
  for (const p of posts) {
    // post.id flows into an on-disk path (postFilePathFor) and a tar-entry
    // lookup, so it is checked before either.
    checkId(p.id, 'post', CONTENT_ID_RE);
    const path = `posts/${p.id}.md`;
    if (!listed.has(path)) refuse(`${path} is referenced in posts.json but not listed in the manifest`);
    postBodies.set(p.id, entries.get(path));
  }

  return { manifest, sub, posts, comments, modlog, votes, postBodies };
}

// Strip the YAML-ish frontmatter from a post body before persisting on
// disk under THIS instance's posts/ tree. The frontmatter from the source
// instance includes its handle (HMAC-derived under a different secret)
// and its sub_name; we'd need to rewrite both. Instead we keep the
// frontmatter as part of the on-disk file — it's the source-of-truth
// snapshot, and live plato reads body via DB columns rather than
// re-parsing the file. The .md is preserved as-is for archive-of-archive
// consistency.
function postFilePathFor(post) {
  // Mirrors the live plato path shape: posts/<YYYY-MM-DD>-<id>.md.
  // This makes posts.file_path UNIQUE constraint hold even if two
  // imported posts share an id (which they shouldn't, but if they do
  // the ID PK collision will fire first).
  const ymd = new Date(post.created_at).toISOString().slice(0, 10);
  return `posts/${ymd}-${post.id}.md`;
}

// Refusals here are a property of the archive's bytes, so a retry can't help.
function refuse(reason) {
  const err = new Error(`import: ${reason}`);
  err.terminal = true;
  throw err;
}

function checkTimestamp(value, now, label) {
  if (!Number.isInteger(value) || value < 0 || value > now) {
    refuse(`${label} is not a valid past timestamp`);
  }
}

// Scores aren't checked: the archive's are never read.
function checkTimes(row, now, label) {
  checkTimestamp(row.created_at, now, `${label} created_at`);
  for (const k of ['edited_at', 'collapsed_at', 'removed_at']) {
    if (row[k] != null) checkTimestamp(row[k], now, `${label} ${k}`);
  }
}

function checkText(value, max, label) {
  if (typeof value !== 'string') refuse(`${label} is not text`);
  if (value.length > max) refuse(`${label} exceeds ${max} characters`);
}

function checkId(value, label, re) {
  if (typeof value !== 'string' || !re.test(value)) refuse(`${label} id is not a valid id`);
}

function checkPseudonym(value, handle) {
  if (value == null || (handle === SYSTEM_HANDLE && value === 'system')) return;
  if (typeof value !== 'string' || value.length > PSEUDONYM_MAX || !PSEUDONYM_RE.test(value)) {
    refuse('archive has a malformed pseudonym');
  }
}

// Run a live write-path validator, turning its error into a refusal.
function accept(label, fn) {
  try { return fn(); } catch (err) { return refuse(`${label}: ${err.message}`); }
}

// The post body as the live path counts it: frontmatter stripped exactly as
// the renderer strips it (so CRLF can't hide text from the count), then the
// two newlines frontmatterFor wraps around the body, with CRLF as LF.
function archivedPostBody(buf) {
  return parseFrontmatter(buf.toString('utf8'))
    .replace(/\r\n/g, '\n')
    .replace(/^\n/, '')
    .replace(/\n$/, '');
}

function checkManifest(manifest, now) {
  const { forum_name: forumName, base_url: baseUrl, pubkey_fingerprint: fp } = manifest.instance;
  checkTimestamp(Date.parse(manifest.exported_at), now, 'manifest exported_at');
  checkText(forumName, FORUM_NAME_MAX, 'manifest forum_name');
  checkText(baseUrl, BASE_URL_MAX, 'manifest base_url');
  if (fp != null && !FINGERPRINT_RE.test(fp)) refuse('manifest pubkey_fingerprint is malformed');
}

// Orders comments so each parent precedes its replies, whatever their
// timestamps say. Ids must already be unique.
function parentsFirst(comments) {
  const replies = Map.groupBy(comments, (c) => c.parent_comment_id ?? null);
  const ordered = [...(replies.get(null) ?? [])];
  // A queue, not recursion: a reply chain can be thousands deep.
  for (let i = 0; i < ordered.length; i++) {
    for (const reply of replies.get(ordered[i].id) ?? []) ordered.push(reply);
  }
  // A comment on a loop is never reached from a root.
  if (ordered.length !== comments.length) refuse('a comment is its own ancestor');
  return ordered;
}

// Everything in an archive is chosen by whoever built it, and a valid
// signature only says which origin served it. A row may refer only to other
// rows in the same archive (a modlog row also to a handle or the sub), must
// not speak for a local identity, and is held to the caps, id formats and
// field values in docs/02-features/archive-format.md → Import. That is not
// every live write rule: blank titles and bodies are accepted.
//
// Returns what the insert should use where that differs from the archive:
// { description, flairs, comments (parents first), modlog }.
function validateArchiveContents(db, parsed, sourceMark, now) {
  const { manifest, sub, posts, comments, modlog, postBodies } = parsed;
  checkManifest(manifest, now);

  // handle → may it be SYSTEM_HANDLE (only as the acting mod of a modlog row)
  const handles = new Map();
  const useHandle = (h, systemOk = false) => {
    if (typeof h !== 'string' || h.length === 0) refuse('archive has a missing or malformed handle');
    handles.set(h, (handles.get(h) ?? true) && systemOk);
  };
  const useAuthor = (h, pseudonym, systemOk = false) => {
    useHandle(h, systemOk);
    if (!HANDLE_RE.test(h)) refuse('archive has a missing or malformed handle');
    checkPseudonym(pseudonym, h);
  };

  if (sub.created_at != null) checkTimestamp(sub.created_at, now, 'sub created_at');
  if (sub.owner_handle != null) useAuthor(sub.owner_handle, sub.owner_pseudonym);
  // No live path writes any other sort.
  if (sub.default_sort != null && sub.default_sort !== 'new') refuse('sub default_sort is not supported');
  const description = accept('sub description', () => validateSubDescription(sub.description));
  // Parse the serialized form too: it's what every page render will read.
  const flairs = accept('sub flairs', () => parseFlairs(serializeFlairs(sub.flairs ?? [])));

  const postIds = new Set();
  for (const p of posts) {
    postIds.add(p.id);
    useAuthor(p.handle, p.pseudonym);
    checkTimes(p, now, 'post');
    checkText(p.title, TITLE_MAX, 'post title');
    checkText(archivedPostBody(postBodies.get(p.id)), BODY_MAX, 'post body');
  }

  const commentPost = new Map(comments.map((c) => [c.id, c.post_id]));
  for (const c of comments) {
    checkId(c.id, 'comment', CONTENT_ID_RE);
    useAuthor(c.handle, c.pseudonym);
    checkTimes(c, now, 'comment');
    checkText(typeof c.body === 'string' ? c.body.replace(/\r\n/g, '\n') : c.body, COMMENT_BODY_MAX, 'comment body');
    if (!postIds.has(c.post_id)) refuse('a comment belongs to a post that is not in the archive');
    if (c.parent_comment_id != null && commentPost.get(c.parent_comment_id) !== c.post_id) {
      refuse('a comment replies to a comment that is not on the same post in the archive');
    }
  }

  // A genuine modlog can name content the export no longer carries. Such a row
  // is dropped, never stored pointing at whatever holds that id here.
  const kept = modlog.filter((a) => (
    (a.target_type !== 'post' || postIds.has(a.target_id))
    && (a.target_type !== 'comment' || commentPost.has(a.target_id))
  )).map((a) => {
    checkId(a.id, 'modlog', ID_RE);
    checkTimestamp(a.created_at, now, 'modlog created_at');
    const targetTypes = ACTION_TARGET_TYPES.get(a.action);
    if (!targetTypes) refuse('modlog action is not supported');
    if (!targetTypes.includes(a.target_type)) refuse('modlog target_type is not supported for its action');
    checkText(a.target_id, 64, 'modlog target_id');
    if (a.mod_handle != null) useAuthor(a.mod_handle, a.mod_pseudonym, true);
    if (a.target_type === 'handle') useHandle(a.target_id);
    if (a.reason != null && typeof a.reason !== 'string') refuse('modlog reason is not text');
    // The live mod routes don't cap reasons, so an over-long one can be
    // genuine: keep the action, drop the text.
    const tooLong = a.reason != null && a.reason.replace(/\r\n/g, '\n').length > COMMENT_BODY_MAX;
    return tooLong ? { ...a, reason: null } : a;
  });

  const local = db.prepare('SELECT imported_from_fingerprint AS fp FROM handles WHERE handle = ?');
  for (const [h, systemOk] of handles) {
    if (h === SYSTEM_HANDLE && systemOk) continue;
    const row = local.get(h);
    // Only a handle this same source introduced may be spoken for again.
    if (row && (row.fp == null || row.fp !== sourceMark)) {
      refuse(`archive uses handle ${h.slice(0, 8)}, which already exists on this instance`);
    }
  }

  for (const [table, rows] of [['posts', posts], ['comments', comments], ['mod_actions', kept]]) {
    const ids = rows.map((r) => r.id);
    if (new Set(ids).size !== ids.length) refuse(`archive repeats an id in ${table}`);
    const taken = db.prepare(`SELECT 1 FROM ${table} WHERE id IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(JSON.stringify(ids));
    if (taken) refuse(`an id in ${table} already exists on this instance`);
  }

  return { description, flairs, comments: parentsFirst(comments), modlog: kept };
}

// Best effort: the failure that led here is the one to report.
export function removePostFiles(paths) {
  for (const path of paths) {
    try { unlinkSync(path); } catch { /* nothing to add */ }
  }
}

// The archive's base_url may be rendered as a link, so only http(s) is kept.
function httpUrlOrNull(value) {
  try {
    return ['http:', 'https:'].includes(new URL(value).protocol) ? value : null;
  } catch {
    return null;
  }
}

// Insert a single sub-archive into `db`. Caller wraps in a transaction.
//
// Returns { subName, postFiles, counts: {handles, posts, comments, modActions,
// disambiguated} }. postFiles is what was written to disk: a caller whose
// COMMIT fails passes it to removePostFiles.
// Throws on:
//   - contents validateArchiveContents refuses, including a post/comment/
//     mod_action ID that already exists here (err.terminal),
//   - a destination sub name (the archive's, or renameTo) that the create
//     form would refuse or that is taken, or an importer already at the
//     active-sub cap (err.terminal),
//   - pseudonym suffix exhaustion (extremely rare).
//
// `sourceUrl` is the URL the worker actually fetched (the chain-of-
// custody record). Stored as subs.imported_from_url so the imported
// banner can display where the bytes came from. Optional — falls back
// to the manifest's instance.base_url when that is an http(s) URL.
export function importSubArchive(db, { parsed, postsDir, importerHandle, renameTo = null, sourceUrl = null, now = Date.now() }) {
  const { manifest, sub, posts, comments, postBodies } = parsed;
  const sourceFp = manifest.instance.pubkey_fingerprint ?? null;
  const sourceMark = sourceFp ?? UNSIGNED_SOURCE;

  const { description, flairs, comments: orderedComments, modlog } = validateArchiveContents(db, parsed, sourceMark, now);

  // 1. Resolve destination name.
  const destName = renameTo ?? sub.name;
  accept('destination sub name', () => validateSubName(destName));
  // Subs are never deleted, so a retry can't free the name.
  const collide = db.prepare('SELECT 1 FROM subs WHERE name = ?').get(destName);
  if (collide) refuse(`destination sub name "${destName}" is already in use on this instance`);
  accept('active sub limit', () => assertActiveSubSlot(db, importerHandle));

  // 2. Insert handles for every author that appears in the archive.
  // Uses pseudonymForImport for collision handling. A handle that already
  // exists here is SYSTEM_HANDLE or came from an earlier import of the same
  // source (validateArchiveContents refuses all others); don't double-insert.
  const handlesNeeded = new Set();
  for (const p of posts) handlesNeeded.add(p.handle);
  for (const c of comments) handlesNeeded.add(c.handle);
  for (const a of modlog) if (a.mod_handle) handlesNeeded.add(a.mod_handle);
  if (sub.owner_handle) handlesNeeded.add(sub.owner_handle);

  const archivedPseudonyms = new Map(); // handle → archived pseudonym
  for (const p of posts) archivedPseudonyms.set(p.handle, p.pseudonym ?? p.handle.slice(0, 8));
  for (const c of comments) archivedPseudonyms.set(c.handle, c.pseudonym ?? c.handle.slice(0, 8));
  for (const a of modlog) {
    if (a.mod_handle && !archivedPseudonyms.has(a.mod_handle)) {
      archivedPseudonyms.set(a.mod_handle, a.mod_pseudonym ?? a.mod_handle.slice(0, 8));
    }
  }
  if (sub.owner_handle && !archivedPseudonyms.has(sub.owner_handle)) {
    archivedPseudonyms.set(sub.owner_handle, sub.owner_pseudonym ?? sub.owner_handle.slice(0, 8));
  }

  let disambiguatedCount = 0;
  let insertedHandles = 0;
  const handleInsert = db.prepare(
    `INSERT INTO handles (handle, pseudonym, first_seen_at, imported_from_fingerprint)
     VALUES (?, ?, ?, ?)`
  );
  for (const h of handlesNeeded) {
    const exists = db.prepare('SELECT 1 FROM handles WHERE handle = ?').get(h);
    if (exists) continue;
    const archivedPs = archivedPseudonyms.get(h) ?? h.slice(0, 8);
    const { value: ps, disambiguated } = pseudonymForImport(db, archivedPs);
    if (disambiguated) disambiguatedCount++;
    handleInsert.run(h, ps, now, sourceMark);
    insertedHandles++;
  }

  // 3. Insert sub row. Owner is the importing user. Imported metadata is
  // recorded so /sub/<name> can render the imported badge.
  const sourceExportedAtMs = Date.parse(manifest.exported_at);
  // Spam-defense floors are this instance's responsibility — clamp
  // every per-sub value the manifest carries up to local floors before
  // the row lands. A source instance running an older plato (or a fork
  // that lowered floors) cannot import a sub whose flag_threshold = 1
  // or auto_uncollapse_post = 5 here. CLAUDE.md "Spam-defense floor
  // model" — operators can tighten, never loosen.
  const flagThreshold = clampToFloor(sub.flag_threshold, FLAG_THRESHOLD_FLOOR);
  const autoUncollapsePost = clampToFloor(sub.auto_uncollapse_post, AUTO_UNCOLLAPSE_POST_FLOOR);
  const autoUncollapseComment = clampToFloor(sub.auto_uncollapse_comment, AUTO_UNCOLLAPSE_COMMENT_FLOOR);
  db.prepare(
    `INSERT INTO subs (
       name, description, owner_handle, default_sort, created_at,
       sensitive, flairs, flairs_required, flag_threshold,
       auto_uncollapse_post, auto_uncollapse_comment, disabled_at,
       imported_from_url, imported_from_fingerprint, imported_at, imported_at_source
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    destName,
    description,
    importerHandle,
    'new',
    sub.created_at ?? now,
    sub.sensitive ? 1 : 0,
    JSON.stringify(flairs),
    sub.flairs_required && flairs.length > 0 ? 1 : 0,
    flagThreshold,
    autoUncollapsePost,
    autoUncollapseComment,
    null, // not disabled — the importer is now the active mod
    sourceUrl ?? httpUrlOrNull(manifest.instance.base_url),
    sourceFp,
    now,
    sourceExportedAtMs,
  );
  // Importer becomes the sub's mod via sub_mods (matching the
  // create-flow shape).
  db.prepare(
    `INSERT INTO sub_mods (sub_name, handle, role) VALUES (?, ?, 'owner')`
  ).run(destName, importerHandle);
  // Mod role implies subscribership (same lock as createSub) — without
  // this row the imported sub would render as 0 mem on the active-subs
  // strip even though its only mod is the active importer.
  db.prepare(
    `INSERT OR IGNORE INTO subscriptions (user_handle, sub_name, created_at) VALUES (?, ?, ?)`
  ).run(importerHandle, destName, now);

  // 4. Posts. Preserve IDs and flags. Votes don't travel, so every score is 0,
  // and a collapsed row's baseline for auto-uncollapse is 0 with it.
  const flairSlugs = new Set(flairs.map((f) => f.slug));
  const files = [];
  const postInsert = db.prepare(
    `INSERT INTO posts (
       id, sub_name, handle, title, file_path, created_at,
       score, edited_at, flair_slug, sensitive,
       collapsed_at, removed_at, score_at_collapse
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const p of posts) {
    const filePath = postFilePathFor(p);
    const bodyBuf = postBodies.get(p.id);
    postInsert.run(
      p.id, destName, p.handle, p.title, filePath, p.created_at,
      0, p.edited_at ?? null,
      // A source can carry a slug its flair list no longer has.
      flairSlugs.has(p.flair_slug) ? p.flair_slug : null,
      p.sensitive ? 1 : 0,
      p.collapsed_at ?? null, p.removed_at ?? null, p.collapsed_at != null ? 0 : null,
    );
    files.push([resolve(postsDir, filePath.replace(/^posts\//, '')), bodyBuf]);
  }

  // 5. Comments, parents first so the parent_comment_id foreign key holds.
  const commentInsert = db.prepare(
    `INSERT INTO comments (
       id, post_id, parent_comment_id, handle, body, created_at,
       score, edited_at, collapsed_at, removed_at, score_at_collapse
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const c of orderedComments) {
    commentInsert.run(
      c.id, c.post_id, c.parent_comment_id ?? null, c.handle, c.body, c.created_at,
      0, c.edited_at ?? null,
      c.collapsed_at ?? null, c.removed_at ?? null, c.collapsed_at != null ? 0 : null,
    );
  }

  // 6. Mod actions. Each row carries imported_from_fingerprint so
  // /modlog can render "[imported]" prefixes. A row about the sub names this
  // sub, whatever the archive says: a renamed source carries an old name.
  const modActionInsert = db.prepare(
    `INSERT INTO mod_actions (
       id, sub_name, mod_handle, action, target_type, target_id, reason, created_at,
       imported_from_fingerprint
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  );
  for (const a of modlog) {
    modActionInsert.run(
      a.id, destName, a.mod_handle ?? null, a.action,
      a.target_type, a.target_type === 'sub' ? destName : a.target_id,
      a.reason ?? null, a.created_at, sourceMark,
    );
  }

  // Native modlog row crediting the importer for the import act
  // itself. Parallel to the export-side row written by recordSubExport
  // on completeJob (M7 followup). imported_from_fingerprint stays NULL
  // because this row was authored on this instance, not in the
  // incoming archive.
  recordSubImport(db, { subName: destName, importedBy: importerHandle, now });

  // Files go last: a rollback undoes the rows, but not what's on disk.
  // A process killed between these writes and COMMIT still leaves them.
  mkdirSync(postsDir, { recursive: true });
  const written = [];
  try {
    for (const [path, buf] of files) {
      // Listed before the write: one that fails midway leaves a partial file.
      written.push(path);
      writeFileSync(path, buf);
    }
  } catch (err) {
    removePostFiles(written);
    throw err;
  }

  return {
    subName: destName,
    postFiles: written,
    counts: {
      handles: insertedHandles,
      posts: posts.length,
      comments: comments.length,
      modActions: modlog.length,
      disambiguated: disambiguatedCount,
    },
  };
}
