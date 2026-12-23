# plato archive format (v1)

This is the canonical specification for plato's export/import archive format. Everything an archive contains, everything it does not, and the file conventions you can rely on.

The audience is both humans and AI assistants. If you are an AI helping a user reconstruct or transform an archive, this document gives you the schema; you do not need to guess.

> **Status:** v1, M7/B1 (shape) + M7/B4 (signing) + M7/B5 (import) + M7/B6 (OpenTimestamps, operator-opt-in).

## Purpose

Plato is forkable, and a user's contribution to a forum is theirs. The archive is the interop affordance — a single artifact that lets you:

- **Migrate** to another plato instance (cross-instance import — M7/B5).
- **Back up** your contribution and read it offline forever, no plato install needed.
- **Audit** what was published and when, with cryptographic verification (M7/B4 onward).

Three audiences. Three affordances. The format below serves all three at once.

## Top-level shape

A plato archive is a directory tree, conventionally distributed as a tarball:

```
plato-export-<scope>-<YYYY-MM-DD>/
├── README.md                # in-archive spec (generated from this doc)
├── manifest.json            # inventory + per-file SHA-256
├── index.html               # static reader entry — open in any browser
├── archive.css              # static reader styling, ~100 lines, no JS
├── posts/
│   ├── <id>.md              # post source (frontmatter + markdown body)
│   ├── <id>.html            # post rendered for the static reader
│   └── ...
├── posts.json               # per-post DB metadata (score, sensitive, flair, edits)
├── comments.json            # flat array of all comments, threaded via parent_comment_id
├── modlog.json              # public moderator actions on the scoped content
├── votes.json               # vote tallies (NOT per-voter — see Privacy posture)
└── subs.json                # sub metadata (one entry per scoped sub)
```

The same shape is produced by per-sub and per-user exports. The difference is *what* the scope filter selects, not the file layout.

## Archive kinds

Two `kind` values are produced by the export endpoints:

- `kind: "sub"` — every published post, comment, mod action, and vote tally for one sub. `subs.json` has exactly one entry.
- `kind: "user"` — every published post and comment authored by one handle, across every sub. `subs.json` has one entry per sub the user posted in (with attribution-only metadata, since the export does not own those subs).

The manifest's `scope` field disambiguates which is which.

## File conventions

### `manifest.json`

The canonical inventory and the entry point for any importer. JSON, UTF-8, no comments.

```jsonc
{
  "format_version": 1,                          // bumps for breaking shape changes
  "plato_version": "0.6.0",                     // string, informational
  "kind": "sub",                                // "sub" | "user"
  "scope": { "sub": "lobby" },                  // {"sub": "<name>"} or {"handle_attribution": "<pseudonym>"}
  "exported_at": "2026-05-05T12:34:56Z",        // ISO 8601 UTC
  "instance": {
    "forum_name": "example forum",              // string, branding.forumName
    "base_url": "https://example.com",          // canonical instance URL
    "pubkey_fingerprint": "sha256:<64-hex>"     // M7/B4 — null on archives built before B4
  },
  "counts": {
    "posts": 142,
    "comments": 891,
    "mod_actions": 17,
    "subs": 1
  },
  "files": [
    { "path": "posts/abc123def4567890.md",   "sha256": "<64-hex>", "size": 1843 },
    { "path": "posts.json",                  "sha256": "<64-hex>", "size":  9217 },
    // ... every non-derived file in the archive
  ]
}
```

**Hashing rule:** `files[].sha256` is the SHA-256 of the file's bytes as written. `index.html`, `archive.css`, and `posts/<id>.html` are derived presentations and are listed in `files[]` for diagnostics but are NOT load-bearing for import — an importer ignores them.

**format_version contract:** v1 archives must remain readable by all future plato versions. Breaking changes to this spec increment the version and ship a new doc.

### `posts/<id>.md`

Source-of-truth post body. The on-disk format used by live plato, preserved verbatim.

```markdown
---
title: "post title with quotes if needed"
handle: <64-hex HMAC-derived handle>
sub_name: <sub-name>
created_at: 1762345678901
---

post body in markdown.

multiple paragraphs are fine.
```

- **Filename:** `<id>.md` where `<id>` is a 16-hex character post ID (URL-safe, lowercase). Stable across instances.
- **Frontmatter:** YAML-ish, four lines, machine-parseable. `title` is JSON-string-quoted (handles internal quotes); `handle`, `sub_name`, `created_at` are bare values.
- **Body:** plato-flavored markdown. Image-markdown was rewritten as a link at post time (plato does not host images; see operator-guide). HTML is escaped at render time, not at storage time — the raw markdown is what's in the file.

> Note: the on-disk frontmatter is intentionally minimal. Extended per-post metadata (score, sensitive flag, flair, edit timestamps, mod state) lives in `posts.json` keyed by `id`.

### `posts.json`

Array of objects, one per post in the archive. The DB row's full shape, minus columns derived elsewhere:

```jsonc
[
  {
    "id": "abc123def4567890",
    "sub_name": "lobby",
    "handle": "<64-hex>",                    // raw handle, for cross-referencing
    "pseudonym": "alice-2x9k",               // attribution label; see Identity model
    "title": "post title",
    "created_at": 1762345678901,             // unix ms
    "edited_at": null,                       // unix ms or null
    "score": 4.5,                            // cached vote sum (real, half-weights)
    "sensitive": false,                      // post-level sensitive flag (NOT sub-level)
    "flair_slug": null,                      // string or null
    "collapsed_at": null,                    // unix ms or null (mod soft-fold)
    "removed_at": null,                      // unix ms or null (mod hard-fold)
    "score_at_collapse": null,               // see auto-uncollapse migration 005
    "comment_count": 12                      // computed at export time, redundant but useful
  }
  // ...
]
```

**Mod state fields are preserved.** A removed post's body is in the archive (the file is still there), but `removed_at` is set so importers and readers can render it correctly. The public modlog (`modlog.json`) carries the *why*. This is consistent with plato's "removals are public, not memory-holed" posture.

### `comments.json`

Flat array of all comments. Threading is reconstructed by the reader via `parent_comment_id`.

```jsonc
[
  {
    "id": "<16-hex>",
    "post_id": "<16-hex>",
    "parent_comment_id": "<16-hex> | null",  // null = top-level reply
    "handle": "<64-hex>",
    "pseudonym": "alice-2x9k",
    "body": "comment text in markdown",
    "created_at": 1762345678901,
    "edited_at": null,
    "score": 1.0,
    "collapsed_at": null,
    "removed_at": null,
    "score_at_collapse": null
  }
  // ...
]
```

Comment bodies are stored inline in JSON (no per-comment file). At plato's hobby scale this is operationally simpler than a folder per post; a 100k-comment archive is still a single ~30MB JSON file.

### `modlog.json`

The public mod-actions log, scoped to the archive's content.

```jsonc
[
  {
    "id": "<16-hex>",
    "sub_name": "lobby",
    "mod_handle": "<64-hex>",                // handle of the moderator who acted
    "mod_pseudonym": "mod-name",
    "action": "remove",                      // see canonical list below
    "target_type": "post",                   // "post" | "comment" | "handle" | "sub"
    "target_id": "<16-hex, 64-hex handle, or sub name>",
    "reason": "off-topic" | null,
    "created_at": 1762345678901
  }
  // ...
]
```

**Canonical actions:** `collapse`, `uncollapse`, `remove`, `unremove`, `ban`, `unban`, `promote_mod`, `demote_mod`, `transfer_owner`. Importers should treat this list as open-ended; plato's importer accepts the values its `mod_actions` table accepts (also `auto_uncollapse_community`, `auto_disable_inactivity`, `manual_reactivate`, `export`, `import`) and refuses an archive carrying any other. Each takes one kind of target: `collapse`, `uncollapse`, `remove`, `unremove` and `auto_uncollapse_community` a `post` or `comment`; `ban`, `unban`, `promote_mod`, `demote_mod` and `transfer_owner` a `handle`; the other four a `sub`.

### `votes.json`

**Tallies only — never per-voter.** Plato does not include the (handle → vote) mapping in archives; revealing it would let a recipient reconstruct who downvoted whom. The export carries enough to render scores and verify integrity, nothing more.

```jsonc
{
  "post:abc123def4567890": { "up": 6, "down": 1, "score": 4.5 },
  "comment:fed987abc6543210": { "up": 1, "down": 0, "score": 1.0 }
  // ...
}
```

Keys are `<target_type>:<target_id>`. `up` and `down` are integer counts; `score` is the cached real (per plato's half-weight rule for new accounts).

### `subs.json`

Array of one or more sub-metadata objects.

```jsonc
[
  {
    "name": "lobby",
    "description": "the general lobby",
    "owner_handle": "<64-hex> | null",
    "owner_pseudonym": "owner-name | null",
    "default_sort": "new",
    "created_at": 1762345678901,
    "sensitive": false,
    "flairs": [
      { "slug": "discussion", "label": "Discussion", "color": "#cccccc" }
    ],
    "flairs_required": false,
    "flag_threshold": 3,
    "auto_uncollapse_post": 50,
    "auto_uncollapse_comment": 20
  }
]
```

For `kind: "user"` exports, each sub the user posted in appears here with attribution-only fields (the operator's settings still belong to that operator, but a reader needs the description and flair definitions to render the user's content correctly).

### `index.html`, `posts/<id>.html`, `archive.css`

Generated at export time from the source `.md`/`.json` files. The static reader.

- **No JavaScript.** No vote widgets, no forms, no interactivity. Read-only.
- **No external assets.** Self-contained; works offline.
- **Single CSS file.** `archive.css` is ~100 lines, monospace-by-default, plato-voice but reduced. Forks rebrand by overwriting it.
- **`index.html`** lists posts (newest-first by default), with title, pseudonym, date, and comment count linking to `posts/<id>.html`.
- **`posts/<id>.html`** renders the full post body (markdown → HTML through plato's allow-list pipeline, identical to the live forum) followed by the threaded comment tree.

The HTML layer is a *presentation* of the source files. An importer or transformer never reads them; only humans do.

### `README.md`

Auto-generated at export time. Contains a condensed version of this spec, written for the user opening the archive *and* for any AI assistant they paste the README into. Sections:

1. What this is, who exported it, when.
2. File tree with cardinality.
3. Schemas (the same JSON shapes documented above, inline).
4. Identity model (pseudonyms are attribution labels, not portable accounts).
5. What is NOT in the archive (privacy posture — see below).
6. How to view: open `index.html`.
7. Reconstruction recipes (paste-ready prompts for "convert to a static blog", "render as PDF", "extract post bodies as plain text", etc.).
8. Verification (how to check signature — populated when M7/B4 ships).

The README is the single document a user or AI needs in order to understand and transform the archive without reading anything else.

## Identity model in archives

Pseudonyms are **deliberately not portable across instances** (see PRD §Permanently out → "Cross-instance identity portability"). A handle in this archive is an HMAC-SHA256 of the source instance's master secret over the user's email. A different instance has a different master secret, so the handle hex string is meaningless on import.

What this means for archives:

- **`handle` fields are preserved** in `posts.json`, `comments.json`, and `modlog.json`. They are *opaque identifiers* on the source instance. An importer treats them as such — they may correlate authorship within the archive but never bridge to handles on a different instance.
- **`pseudonym` fields are preserved** as static attribution labels. "alice-2x9k said: ..." stays in the export. On import, those pseudonyms appear as historical attribution; they cannot be claimed.
- **No email, ever.** Plato never stores email plaintext (PRD §Authentication). The archive cannot reveal one.

A user moving to a new plato instance gets a fresh pseudonym derived under that instance's master secret. Their old archive's pseudonym appears only as historical attribution.

## Privacy posture: what is NOT in this archive

Explicitly missing, by design:

- **Email addresses.** Not stored anywhere in plato; cannot be exported.
- **Per-voter vote map.** `votes.json` carries tallies, not the (voter → target) mapping. Revealing who downvoted what is out of scope.
- **Subscriber lists.** Subscriptions are personal preferences, not part of the public record.
- **Drafts.** Unpublished content is not part of the user's contribution.
- **Flag entries.** Flags are private mod queue state. The `modlog.json` carries *resolved* mod actions only.
- **IP addresses, session tokens, magic-link tokens.** None of these are part of plato's persisted state in any form an export could touch.
- **Operator config.** `config.json`, branding, rate-limit overrides — all instance-operator concerns, not user content.

If a recipient or importer wants any of the above, they will not find it. The archive's silence on these is itself a security property.

## Reconstruction patterns (informative)

These are not required by the format. They illustrate what the schema enables.

- **Static blog.** Walk `posts.json` newest-first; for each post, render `posts/<id>.md` body through any markdown engine; threading the comment tree from `comments.json`. The provided `index.html` already does this; this is the same path adapted to a different theme.
- **PDF / EPUB.** Same walk; emit to a paginated format. AI assistants can do this directly from the README + the source files.
- **SQL re-import.** The four JSON files (`posts.json`, `comments.json`, `modlog.json`, `votes.json`) plus `subs.json` map directly to plato's DB schema. An importer reads them, re-derives handles under its own master secret, and inserts.
- **Plain text.** `cat posts/*.md` after stripping frontmatter gives a plaintext concatenation in filename order.

## Signing (M7/B4)

A plato archive ships with a detached Ed25519 signature alongside the tarball.

```
plato-export-<scope>-<YYYY-MM-DD>.tar.gz       # the archive
plato-export-<scope>-<YYYY-MM-DD>.tar.gz.sig   # the signature, raw 64 bytes
```

**Signed bytes:** the gzipped tarball, byte-for-byte. The signature is over the file as written to disk — not its decompressed contents, not the manifest. A bit-flip anywhere in the archive invalidates the signature.

**Format:** raw 64-byte Ed25519 signature (RFC 8032). No PEM, no armor, no JSON. Verifiable with any standard Ed25519 tool: Node's `crypto.verify('ed25519', ...)`, libsodium, `openssl pkeyutl -verify` after wrapping the pubkey in SPKI, etc.

**Key advertisement:** `GET /.well-known/plato-pubkey` returns JSON:

```json
{
  "algorithm": "ed25519",
  "public_key_hex": "<64-hex>",
  "fingerprint": "sha256:<64-hex>",
  "created_at": "2026-05-06T03:42:00.000Z",
  "instance": {
    "forum_name": "example forum",
    "base_url": "https://example.com"
  }
}
```

The `fingerprint` is `"sha256:" + sha256(raw_32_byte_pubkey).hex()` — the same value that appears in `manifest.json.instance.pubkey_fingerprint`.

**Verification recipe** (enforced by the import worker as of M7/B5 — see Import below):

1. Note `manifest.json`'s `instance.pubkey_fingerprint`.
2. `GET <origin-of-the-import-URL>/.well-known/plato-pubkey` and fetch `<import-URL>.sig`. The key is fetched from the **origin of the URL the importer pasted**, not from anything inside the (attacker-controllable) archive — that origin is the TLS-authenticated host the importer chose to trust.
3. Confirm the fetched key's `fingerprint` equals the manifest's claim. If not, refuse — the archive does not match the key the source host actually publishes.
4. Verify the 64-byte `.sig` against the gzipped archive bytes using `public_key_hex`. Refuse on failure.

> Anchoring step 2 on `manifest.instance.base_url` would be circular: a forged archive can name any `base_url` and any fingerprint and sign with the matching key. Anchoring on the pasted URL's origin is what makes the signature meaningful — it binds the bytes to a host the importer named.

**Key lifecycle:** one Ed25519 keypair per plato instance, generated lazily on first signing or first `/.well-known/plato-pubkey` hit, never rotated in v1. The privkey lives in the instance's SQLite database (single-row `instance_keypair` table); the operator backs it up exactly the way they back up `forum.db`.

**No fingerprint, no signature:** an archive whose `manifest.json.instance.pubkey_fingerprint` is `null` was built before B4 was wired (or by a fork that strips signing). The import worker **refuses these by default**; an operator migrating trusted legacy archives can opt in with `IMPORT_ALLOW_UNSIGNED=1`.

## Import (M7/B5)

Only `kind: "sub"` archives are importable into a destination plato
instance; `kind: "user"` archives are personal-viewing only and ship
with a static `index.html` reader for that purpose.

The import model is **URL-fetch**: a logged-in user on the destination
instance pastes the URL of an exported archive into `/sub/create?mode=import`,
the destination's worker fetches the bytes itself via HTTPS, no upload
path exists. The trust anchor is the URL the importer chose: the worker
fetches that origin's published key and **verifies the archive's Ed25519
signature against it before inserting anything** (Verification recipe,
above). TLS authenticates the host; the signature proves the bytes are
the ones that host signed; the per-file SHA-256s catch in-archive
corruption. A forged or unsigned archive is refused, not imported.

The worker only treats the signature as *absent* (the unsigned path) when
the source genuinely serves no `.sig`/pubkey — a `404`/`410`. A transient
fetch failure (a network error, or a `5xx`/`429`/`403`) re-queues the job
instead, so a momentary outage on the source's well-known endpoint can't
permanently fail a legitimately signed import or silently downgrade it to
"unsigned." Unsigned archives skip the signature fetch entirely.

One import runs per account at a time — the off-peak worker drains one
job per tick, so a single in-flight slot per requester bounds the queue
without a config knob (a second request while one is pending returns 429).

### Identity on import

Pseudonyms travel with the archive but cannot be claimed on the
destination — there is no "log in as the original alice" path because
handles are HMAC-derived under a per-instance master secret and the
destination's secret differs from the source's.

- **Handles** are inserted on the destination as synthetic rows with
  `imported_from_fingerprint = manifest.instance.pubkey_fingerprint`
  (the literal `unsigned` for unsigned archives, so their authors still
  read as imported). These handles have no email
  derivation path on the destination — nobody can ever log in as them.
- **Pseudonyms** are preserved verbatim. On collision with an existing
  native pseudonym, a numeric suffix is appended at storage time so
  the destination's UNIQUE constraint holds (`clever-tiger` →
  `clever-tiger-2` → `clever-tiger-3` …).
- **Rendering**: an author whose handle has a non-null
  `imported_from_fingerprint` is shown by `pseudonymsByHandle` /
  `authorView` as a `<span class="imported-author">` (dim + italic)
  with `aria-label="imported author <name>"`; there are no brackets or
  other added characters. A trailing `-N` is stripped from the displayed
  name (`clever-tiger-2` reads as `clever-tiger`), including one the
  source instance had already stored; the database keeps it. Plain-text
  contexts get the same stripped name without the styling. M7 followup
  lock; see PRD §Cross-instance imports → Identity model.

### Sub on import

- Importer becomes the new sub's mod (transferable later through
  normal mod-management).
- `subs.imported_from_url`, `imported_from_fingerprint`, `imported_at`,
  `imported_at_source` are set so the destination can render an
  imported-sub banner.
- Original `owner_handle` from the archive is preserved as historical
  attribution in `mod_actions` rows (which carry the original mod's
  synthetic handle), but the live `subs.owner_handle` points to the
  importing user.

### Modlog on import

- Every `mod_actions` row from the archive gets
  `imported_from_fingerprint` set on insert; renderers prepend an
  `[imported]` tag to the action label everywhere the modlog appears.
- Native moderation continues normally on the imported sub — new mod
  actions don't carry the imported tag.

### Posts, comments, votes

- Posts insert with original 16-hex IDs, timestamps, flair,
  sensitive flag, and soft/hard mod state. Each `.md` file in the
  destination's `posts/` tree is rebuilt from the post's title, author
  handle, destination sub, creation time and Markdown body (CRLF becomes
  LF); other header lines in the archived file are not kept.
- Comments insert with original IDs and `parent_comment_id` threading.
- Votes are NOT reconstructed (per-voter rows are not in the archive —
  privacy lock from §votes.json above). Scores do not travel either:
  every imported post and comment starts at 0, and a collapsed one's
  auto-uncollapse baseline is 0.

### Idempotence

Same source archive (`manifest.scope.sub` + `manifest.exported_at`)
can only succeed once on a given destination instance, enforced by a
UNIQUE partial index on `import_jobs`. Re-runs surface "already
imported as <name>" without creating duplicates.

### Refusal cases

An import runs in three stages:

1. **Unpack** the download: gunzip, read the tar, and match each file's
   size and SHA-256 to the manifest.
2. **Check** everything that depends on the archive alone. Nothing is
   stored and no database lock is held. The job records the source's
   manifest fields only after this stage passes; the signature and
   already-imported checks follow it.
3. **Save** in one transaction: the checks that depend on the
   destination, then the rows and post files.

Retried (up to 3 attempts, then SLA-sweep at 3 days):

- network failures, oversized archives (default cap 500MB, compressed or
  decompressed), non-200 responses;
- bytes that don't gunzip or read as a tar;
- a file whose size or SHA-256 doesn't match the manifest;
- a well-formed timestamp (including `exported_at`) later than the
  destination's clock, so a source clock slightly ahead passes on a later
  attempt;
- a `5xx`/`429`/`403` or network error on the `.sig` / pubkey fetch;
- a database or disk error while saving.

Refused on the first attempt, with nothing imported. Any other failure
while checking the archive is final too.

- `manifest.json` is missing, isn't JSON, or is malformed, or its `kind`
  is `user`;
- manifest `forum_name` (max 200), `base_url` (max 2048),
  `exported_at` (max 40), `scope.sub` (the sub-name format; reserved
  names are allowed here) or `pubkey_fingerprint` is malformed;
- the manifest doesn't list `subs.json`, `posts.json`, `comments.json`,
  `modlog.json`, `votes.json` or a post's `posts/<id>.md`, or lists a file
  the archive doesn't carry;
- one of those JSON files doesn't parse or has the wrong shape
  (`posts`, `comments` and `modlog` are lists of objects, `subs` a list of
  exactly one object named `manifest.scope.sub`, `votes` an object);
- posts, comments and modlog rows number more than 50,000 combined;
- a `posts/<id>.md` file is larger than 256 KiB;
- a post or comment ID is not 16 lowercase hex, or a mod-action ID has
  characters outside `A-Z a-z 0-9 _ -` (max 64);
- the signature does not verify, or the archive is unsigned (see above);
- the same source archive was already imported;
- the destination sub name (the archive's, or `renameTo` when given) is
  one the create form would refuse (format or reserved) or is already in
  use — a source name that is reserved or taken here imports under a
  `renameTo`;
- the importer already runs the maximum of 5 active subs (disabled subs
  don't count);
- an ID is repeated or already in use on the destination;
- a comment or its parent is not in the archive (or not on that post), or
  a comment is its own ancestor;
- an author, the sub owner or an acting mod has a handle that is not 64
  hex; a modlog row's handle target is not non-empty text of at most 64
  characters (hex is not required there); or any of these handles already
  exists on the destination and was not introduced by the same source;
- no free numeric suffix is left for a colliding pseudonym;
- a title, body, comment or sub description exceeds the live length cap;
- flairs, a pseudonym, `default_sort`, a modlog `action` / `target_type`
  pair or `target_id`, or a timestamp is not something plato writes.

The stored failure reason is at most 500 characters.

Not every live write rule is applied: blank titles and bodies are
accepted.

Some things are changed or dropped instead of refused: a modlog row about
the sub takes the destination sub's name as its `target_id`; a modlog row
naming a post or comment the archive doesn't carry is skipped, as are a
post's `flair_slug` that the sub's flair list doesn't define, a modlog
`reason` over 10,000 characters (the action is kept), and a `base_url`
that isn't `http(s)` (never used as a link).

A comment dated before its parent is kept as is; parents are inserted
first.

Posts and comments by imported authors are left off the listings that span
every sub (the home page's posts and comments, and `/rss`). They show on the
sub page and its feed, the post page, the modlog, and the subscribed home
view and personal feeds.

## OpenTimestamps anchor (M7/B6, operator-opt-in)

A third trust layer, layered on top of B4's signature without
modifying anything in the archive itself. Plato never bundles the
OpenTimestamps client (would push past the project's "five runtime
deps" limit); operators opt in by installing the official Python CLI
once:

```bash
apt install opentimestamps-client    # Debian/Ubuntu
# or
pipx install opentimestamps-client   # anywhere with Python >= 3.7
```

After installation, `bin/run-export-queue.js` automatically calls
`ots stamp <archive>.tar.gz` after writing the `.sig`, producing a
sibling `.tar.gz.ots` file. The proof is initially "calendar-pending"
— the OTS calendar servers attest the archive existed at this hash,
but the Bitcoin block attestation hasn't been merged in yet. A daily
cron (`bin/run-ots-upgrade.js`) refreshes pending proofs in place;
when Bitcoin confirmations land, the proof becomes self-contained.

```
plato-export-<scope>-<YYYY-MM-DD>-<8hex>.tar.gz       # the archive
plato-export-<scope>-<YYYY-MM-DD>-<8hex>.tar.gz.sig   # B4 signature
plato-export-<scope>-<YYYY-MM-DD>-<8hex>.tar.gz.ots   # B6 OTS proof (when operator opts in)
```

**Granularity locked at per-archive.** A single OTS anchor per
archive proves the whole bundle existed before block N's timestamp.
Per-file anchoring would multiply calendar requests and the manifest
already carries per-file SHA-256s for integrity inside the archive
— the OTS layer's job is only "this bundle existed by time T."

**What B6 adds beyond B4:**

- **Source-instance dead?** B4's signature is verifiable offline (the
  embedded fingerprint matches `/.well-known/plato-pubkey` while the
  source is alive), but proves nothing about WHEN. OTS proves "this
  archive existed no later than [Bitcoin block timestamp]" without
  any plato instance being reachable.
- **Operator gone bad and rewriting history?** B4 is happy with a
  fresh signature on rewritten content. OTS's earlier anchor is the
  receipt: hash chain doesn't lie.
- **Third-party verifiability.** Anyone with a Bitcoin node (or
  trusting one via opentimestamps.org's verifier) can verify an
  archive without a plato install:

  ```bash
  ots verify plato-export-foo-2026-05-07-aabbccdd.tar.gz.ots
  # → "Success! Bitcoin block N attests existence as of <date>"
  ```

**Missing .ots is not a verification failure.** Archives without a
`.ots` either predate operator opt-in, were stamped while ots-cli
was missing, or had calendar timeouts at stamp time. Importers /
verifiers should treat .ots-absence as "OTS not enabled here" and
fall back to B4's signature alone.

## Future layers (deferred)

(none currently — M7's planned scope is shipped.)

---

**Format version:** 1
**Spec last updated:** 2026-05-07 (M7/B6 — OpenTimestamps shipped, operator-opt-in)
**Authoritative source:** this file. The in-archive `README.md` is generated from it; if the two ever disagree, this file wins.
