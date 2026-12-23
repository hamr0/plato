// URLhaus blocklist matcher — PRD §Spam Defenses 6 (link cap source list)
// and §6 ("every URL is checked against a maintained malicious-domain
// list before the post is accepted").
//
// URLhaus is a free, community-maintained blocklist of malware URLs at
// urlhaus.abuse.ch. Their text feed at
// https://urlhaus.abuse.ch/downloads/text/ is one URL per line plus a
// few `#` header comments. The feed updates hourly.
//
// Plato pulls the feed via a separate cron script (bin/refresh-urlhaus.js)
// and writes it to a local cache file. This module reads the cache at
// boot, builds a Set of hostnames, and exposes a matcher that the
// post-publish path consults: matched posts get collapsed + flagged
// using the same system-handle pipeline as the spam regex pattern file.
//
// Why match by host (not by exact URL):
// - Malware operators rotate paths under the same host within an hour.
// - URLhaus already has plenty of host coverage; a host hit is a strong
//   signal even if the specific URL isn't listed yet.
//
// Exception: shared/multi-tenant hosting hosts (github.com, drive.google.com,
// pastebin.com, ...). URLhaus lists individual malware files hosted there,
// and a host hit would collapse every legitimate link to the platform. For
// SHARED_HOSTS only the exact listed URL (case-sensitive path+query, scheme,
// leading www., fragment and trailing slash ignored) matches. The loaded Set
// holds bare hostnames for ordinary hosts and "host/path?query" keys for
// shared ones; a key containing "/" is never a bare host.

import { existsSync, readFileSync } from 'node:fs';

// Extract hostname (lowercased, no leading 'www.') from a URL string.
// Returns null if the input isn't a parseable absolute URL.
function hostOf(url) {
  try {
    const u = new URL(url);
    return u.hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return null;
  }
}

export const SHARED_HOSTS = Object.freeze(new Set([
  'github.com', 'raw.githubusercontent.com', 'objects.githubusercontent.com',
  'gist.github.com', 'gist.githubusercontent.com', 'gitlab.com', 'bitbucket.org',
  'codeberg.org', 'drive.google.com', 'docs.google.com', 'storage.googleapis.com',
  'dropbox.com', 'dl.dropboxusercontent.com', 'onedrive.live.com', '1drv.ms',
  'cdn.discordapp.com', 'pastebin.com', 'transfer.sh', 'mediafire.com',
  'codeload.github.com', 'cdn.jsdelivr.net', 'web.archive.org',
  'firebasestorage.googleapis.com', 'img1.wsimg.com', 'pastefy.app',
]));

// Prose punctuation and markdown emphasis/code closers that URL_RE swallows after a link
// ("see <url>.", "\"url\"", "**url**", "_url_", "`url`").
const TRAILING_PROSE_RE = /[.,!?;:"'>*_`]+$/;

function urlKey(url) {
  try {
    const u = new URL(url.replace(TRAILING_PROSE_RE, ''));
    return `${u.hostname.toLowerCase().replace(/^www\./, '')}${u.pathname.replace(/\/+$/, '')}${u.search}`;
  } catch {
    return null;
  }
}

export function loadUrlhausCache(filePath) {
  if (!filePath || !existsSync(filePath)) return new Set();
  const raw = readFileSync(filePath, 'utf8');
  const hosts = new Set();
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const host = hostOf(trimmed);
    if (!host) continue;
    if (SHARED_HOSTS.has(host)) {
      const key = urlKey(trimmed);
      if (key) hosts.add(key);
    } else {
      hosts.add(host);
    }
  }
  return hosts;
}

const URL_RE = /https?:\/\/[^\s)\]]+/gi;

// Same shape as applySpamMatches: collapse, dedup-flag, and (when we
// actually flipped state) write a system-attributed audit row.
import { randomBytes } from 'node:crypto';
import { SYSTEM_HANDLE, upsertSystemFlag } from './spamPatterns.js';

export function applyUrlhausMatches(db, { targetType, targetId, subName, matchedHosts, now = Date.now() }) {
  if (!matchedHosts || matchedHosts.length === 0) return { hidden: false };
  const table = targetType === 'post' ? 'posts' : 'comments';
  const result = db
    .prepare(`UPDATE ${table} SET collapsed_at = ?, score_at_collapse = score WHERE id = ? AND collapsed_at IS NULL`)
    .run(now, targetId);
  const note = `blocked-url: ${matchedHosts.join(', ')}`;
  upsertSystemFlag(db, { targetType, targetId, note, now, reflagged: result.changes > 0 });
  if (result.changes > 0 && subName) {
    db.prepare(
      `INSERT INTO mod_actions
         (id, sub_name, mod_handle, action, target_type, target_id, reason, created_at)
       VALUES (?, ?, ?, 'collapse', ?, ?, ?, ?)`
    ).run(randomBytes(8).toString('hex'), subName, SYSTEM_HANDLE, targetType, targetId, note, now);
  }
  return { hidden: true, matchedHosts };
}

// Pull every absolute URL out of `text` and return the blocklisted ones, deduped:
// the bare hostname for an ordinary host, the matched URL (trailing prose
// punctuation stripped) for a SHARED_HOSTS one. Empty array means clean.
// applyUrlhausMatches takes this array as `matchedHosts`.
export function matchUrlhaus(text, hostSet) {
  if (!text || !hostSet || hostSet.size === 0) return [];
  const urls = text.match(URL_RE) ?? [];
  const matched = new Set();
  for (const raw of urls) {
    const u = raw.replace(TRAILING_PROSE_RE, '');
    const host = hostOf(u);
    if (!host) continue;
    if (SHARED_HOSTS.has(host)) {
      const key = urlKey(u);
      if (key && hostSet.has(key)) matched.add(u);
    } else if (hostSet.has(host)) {
      matched.add(host);
    }
  }
  return [...matched];
}
