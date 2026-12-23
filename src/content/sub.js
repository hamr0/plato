// Sub model — see PRD §subs and build-plan.md M2.
//
// Naming rules are intentionally tight: lowercase + alphanumeric + hyphen,
// 3–30 chars, locked at creation. The reserved namespace blocks names that
// collide with current and future top-level routes (`/admin`, `/api`, ...)
// or that look administrative to a user landing on /sub/<name>.

import { parseFlairs, serializeFlairs } from './flair.js';
import { FLAG_THRESHOLD_FLOOR } from './flag.js';

const NAME_RE = /^[a-z0-9](?:[a-z0-9-]{1,28}[a-z0-9])?$/;

// Floors on the per-sub auto-uncollapse thresholds (migration 006). Posts
// surface in feeds and rack up votes faster than comments, so the post
// floor is higher. Both defend against a small brigade overturning a mod
// soft-removal: 20 dedicated voters can flip a comment, 50 a post.
export const AUTO_UNCOLLAPSE_POST_FLOOR = 50;
export const AUTO_UNCOLLAPSE_COMMENT_FLOOR = 20;

export const RESERVED_SUB_NAMES = new Set([
  'admin',
  'mod',
  'system',
  'api',
  'auth',
  'assets',
  'static',
  'health',
]);

export const SUB_DESCRIPTION_MAX = 200;
export const STICKY_NOTE_MAX = 200;

// A single account may run at most this many *active* subs at once. Anti-squat
// / anti-seed-flood bound, not an operator knob — one creator spinning up many
// live communities is the abuse shape (brigading, seed-post flooding). Disabled
// subs (30-day inactivity auto-disable, or any future manual disable) do NOT
// count: ditching a sub is fine and frees a slot, so a genuine "I tried it and
// moved on" never gets penalized. Deliberately not the spam floor-model (no
// operator override): this is structural, not a permissiveness dial.
export const MAX_ACTIVE_SUBS_PER_OWNER = 5;

export function validateSubDescription(description) {
  if (description == null) return '';
  if (typeof description !== 'string') {
    throw new Error('sub description must be a string');
  }
  if (description.length > SUB_DESCRIPTION_MAX) {
    throw new Error(`sub description must be ≤ ${SUB_DESCRIPTION_MAX} characters`);
  }
  return description;
}

export function validateStickyNote(note) {
  if (note == null) return '';
  if (typeof note !== 'string') {
    throw new Error('sticky note must be a string');
  }
  if (note.length > STICKY_NOTE_MAX) {
    throw new Error(`sticky note must be ≤ ${STICKY_NOTE_MAX} characters`);
  }
  return note;
}

export function validateSubNameFormat(name) {
  if (typeof name !== 'string') {
    throw new Error('sub name must be a string');
  }
  if (name.length < 3 || name.length > 30) {
    throw new Error('sub name must be 3–30 characters');
  }
  if (!NAME_RE.test(name)) {
    throw new Error('sub name must be lowercase alphanumeric with hyphens (no leading/trailing hyphen)');
  }
}

export function validateSubName(name) {
  validateSubNameFormat(name);
  if (RESERVED_SUB_NAMES.has(name)) {
    throw new Error(`sub name "${name}" is reserved`);
  }
}

// Anti-squat cap, shared by every path that adds a sub (createSub and the
// sub import). Counts only *active* subs — see MAX_ACTIVE_SUBS_PER_OWNER.
export function assertActiveSubSlot(db, ownerHandle) {
  const { n } = db.prepare(
    'SELECT COUNT(*) AS n FROM subs WHERE owner_handle = ? AND disabled_at IS NULL'
  ).get(ownerHandle);
  if (n >= MAX_ACTIVE_SUBS_PER_OWNER) {
    throw new Error(`you already run ${MAX_ACTIVE_SUBS_PER_OWNER} active subs — hand one off, or let one go inactive, before adding another`);
  }
}

export function createSub(db, {
  name,
  description = '',
  ownerHandle,
  autoUncollapsePost = AUTO_UNCOLLAPSE_POST_FLOOR,
  autoUncollapseComment = AUTO_UNCOLLAPSE_COMMENT_FLOOR,
  flairs = [],
  flairsRequired = false,
  sensitive = false,
  flagThreshold = FLAG_THRESHOLD_FLOOR,
}) {
  validateSubName(name);
  description = validateSubDescription(description);
  if (!ownerHandle) {
    throw new Error('createSub: ownerHandle is required');
  }
  if (!Number.isInteger(autoUncollapsePost) || autoUncollapsePost < AUTO_UNCOLLAPSE_POST_FLOOR) {
    throw new Error(`auto-uncollapse threshold for posts must be an integer ≥ ${AUTO_UNCOLLAPSE_POST_FLOOR}`);
  }
  if (!Number.isInteger(autoUncollapseComment) || autoUncollapseComment < AUTO_UNCOLLAPSE_COMMENT_FLOOR) {
    throw new Error(`auto-uncollapse threshold for comments must be an integer ≥ ${AUTO_UNCOLLAPSE_COMMENT_FLOOR}`);
  }
  if (!Number.isInteger(flagThreshold) || flagThreshold < FLAG_THRESHOLD_FLOOR) {
    throw new Error(`flag threshold must be an integer ≥ ${FLAG_THRESHOLD_FLOOR}`);
  }
  const flairsJson = serializeFlairs(flairs);
  const requiredFlag = flairsRequired ? 1 : 0;
  if (requiredFlag && parseFlairs(flairsJson).length === 0) {
    throw new Error('flairs_required cannot be set when no flairs are defined');
  }

  assertActiveSubSlot(db, ownerHandle);

  db.exec('BEGIN');
  try {
    db.prepare(
      `INSERT INTO subs (name, description, owner_handle, created_at,
                         auto_uncollapse_post, auto_uncollapse_comment,
                         flairs, flairs_required, sensitive, flag_threshold)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(name, description, ownerHandle, Date.now(), autoUncollapsePost, autoUncollapseComment, flairsJson, requiredFlag, sensitive ? 1 : 0, flagThreshold);
    db.prepare(
      `INSERT INTO sub_mods (sub_name, handle, role) VALUES (?, ?, ?)`
    ).run(name, ownerHandle, 'owner');
    // Mod role implies subscribership: auto-subscribe the owner so the sub
    // appears in their subscribed feed without an extra click. The /sub
    // page hides the subscribe toggle for mods (mod role is sticky;
    // unsubscribing while modding would just hide the sub from the feed
    // they need to monitor). UI: see app.js sub-action-row.
    db.prepare(
      `INSERT OR IGNORE INTO subscriptions (user_handle, sub_name, created_at) VALUES (?, ?, ?)`
    ).run(ownerHandle, name, Date.now());
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    if (/UNIQUE|PRIMARY/i.test(err.message)) {
      throw new Error(`sub "${name}" already exists`);
    }
    throw err;
  }

  return { name };
}

// Owner-only edits to flair list and flairs_required. Caller must verify
// the actor's role; this function trusts and just runs the update.
export function setSubFlairs(db, name, { flairs, flairsRequired }) {
  const sub = db.prepare('SELECT name FROM subs WHERE name = ?').get(name);
  if (!sub) throw new Error(`sub "${name}" not found`);
  const flairsJson = serializeFlairs(flairs);
  const requiredFlag = flairsRequired ? 1 : 0;
  if (requiredFlag && parseFlairs(flairsJson).length === 0) {
    throw new Error('flairs_required cannot be set when no flairs are defined');
  }
  db.prepare('UPDATE subs SET flairs = ?, flairs_required = ? WHERE name = ?')
    .run(flairsJson, requiredFlag, name);
}

// Cascade flair-list edits to existing posts and drafts in the sub.
// Caller passes the rename/remove ops produced by computeFlairChanges
// (in src/content/flair.js). Wrapped in the same transaction as
// setSubFlairs by the caller so the JSON definition and the row
// references move atomically. No-op when both arrays are empty.
//
// Semantics — flairs are categorization slots, not content contracts:
//   rename: posts/drafts with the old slug get the new slug
//   remove: posts/drafts with the removed slug get NULL flair_slug
// See PRD §Moderation → "Flair edits cascade" for the design lock.
export function cascadeFlairChanges(db, subName, { renames = [], removes = [] }) {
  if (renames.length === 0 && removes.length === 0) return;
  const updatePosts = db.prepare(
    'UPDATE posts SET flair_slug = ? WHERE sub_name = ? AND flair_slug = ?'
  );
  const updateDrafts = db.prepare(
    'UPDATE drafts SET flair_slug = ? WHERE sub_name = ? AND flair_slug = ?'
  );
  for (const { fromSlug, toSlug } of renames) {
    updatePosts.run(toSlug, subName, fromSlug);
    updateDrafts.run(toSlug, subName, fromSlug);
  }
  const nullPosts = db.prepare(
    'UPDATE posts SET flair_slug = NULL WHERE sub_name = ? AND flair_slug = ?'
  );
  const nullDrafts = db.prepare(
    'UPDATE drafts SET flair_slug = NULL WHERE sub_name = ? AND flair_slug = ?'
  );
  for (const slug of removes) {
    nullPosts.run(subName, slug);
    nullDrafts.run(subName, slug);
  }
}

export function setSubFlagThreshold(db, name, threshold) {
  const sub = db.prepare('SELECT name FROM subs WHERE name = ?').get(name);
  if (!sub) throw new Error(`sub "${name}" not found`);
  if (!Number.isInteger(threshold) || threshold < FLAG_THRESHOLD_FLOOR) {
    throw new Error(`flag threshold must be an integer ≥ ${FLAG_THRESHOLD_FLOOR}`);
  }
  db.prepare('UPDATE subs SET flag_threshold = ? WHERE name = ?').run(threshold, name);
}

export function setSubDescription(db, name, description) {
  const sub = db.prepare('SELECT name FROM subs WHERE name = ?').get(name);
  if (!sub) throw new Error(`sub "${name}" not found`);
  const validated = validateSubDescription(description);
  db.prepare('UPDATE subs SET description = ? WHERE name = ?').run(validated, name);
}

export function setSubStickyNote(db, name, note) {
  const sub = db.prepare('SELECT name FROM subs WHERE name = ?').get(name);
  if (!sub) throw new Error(`sub "${name}" not found`);
  const validated = validateStickyNote(note);
  // Empty string normalizes to NULL — keeps the column tidy and
  // lets the renderer use a single "is null/empty" check.
  db.prepare('UPDATE subs SET sticky_note = ? WHERE name = ?')
    .run(validated || null, name);
}

export function setSubSensitive(db, name, sensitive) {
  const sub = db.prepare('SELECT name FROM subs WHERE name = ?').get(name);
  if (!sub) throw new Error(`sub "${name}" not found`);
  db.prepare('UPDATE subs SET sensitive = ? WHERE name = ?').run(sensitive ? 1 : 0, name);
}

export function getSubFlairs(db, name) {
  const row = db.prepare('SELECT flairs FROM subs WHERE name = ?').get(name);
  if (!row) return [];
  return parseFlairs(row.flairs);
}

export function getSubByName(db, name) {
  return db.prepare('SELECT * FROM subs WHERE name = ?').get(name) ?? null;
}

// Active subs: those with at least one post in the given window. Returns
// rows {name, description, post_count} ordered by post_count DESC then name.
// Used by the front page to show what's lively right now (PRD §Front Page).
export function listActiveSubs(db, { sinceMs = Date.now() - 24 * 60 * 60 * 1000 } = {}) {
  return db.prepare(
    `SELECT s.name, s.description, s.sensitive, COUNT(p.id) AS post_count
     FROM subs s
     JOIN posts p ON p.sub_name = s.name
     WHERE p.created_at >= ?
     GROUP BY s.name
     ORDER BY post_count DESC, s.name ASC`
  ).all(sinceMs);
}

// Full directory listing for /communities. Returns every sub with
// description, owner_handle, total post count, and last-post timestamp.
// Sort modes: 'name' (alpha), 'posts' (post_count DESC), 'active'
// (last_post_at DESC, NULLs last). The page does client-side search by
// prefix, so the query returns all rows.
export function listAllSubs(db, { sort = 'active' } = {}) {
  const order = {
    name:   'ORDER BY s.name ASC',
    posts:  'ORDER BY post_count DESC, s.name ASC',
    active: 'ORDER BY last_post_at IS NULL, last_post_at DESC, s.name ASC',
  }[sort] ?? 'ORDER BY last_post_at IS NULL, last_post_at DESC, s.name ASC';
  return db.prepare(
    `SELECT s.name, s.description, s.owner_handle, s.sensitive, s.disabled_at,
       s.imported_from_url, s.imported_at,
       COUNT(p.id) AS post_count,
       MAX(p.created_at) AS last_post_at
     FROM subs s
     LEFT JOIN posts p ON p.sub_name = s.name
     GROUP BY s.name
     ${order}`
  ).all();
}
