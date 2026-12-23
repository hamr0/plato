# Phase 2 Build Plan — Forum v1

**Premise.** POC validated the architecture (knowless library mode, HMAC-only identity, markdown-as-source-of-truth, deterministic pseudonyms+identicons, forum-side disposable-domain seam). Phase 2 builds v1 properly: clean repo, real schema, tests, the full PRD scope.

**Constraint.** Per AGENT_RULES: POC code dies. Phase 2 starts empty. Build incrementally — small independent modules, each works on its own before integrating. Test behavior not implementation. Tests come after design stabilizes per milestone, not during exploration.

**Target.** ~3-4 months of focused work for solo dev, 8 milestones of ~2 weeks each.

---

## Milestone breakdown (high level)

| # | Milestone | Theme | Time |
|---|---|---|---|
| M1 | Foundation | Clean repo, auth, schema, one user posts to one hardcoded sub | ~2 wks |
| M2 | Multi-tenant content | Sub creation, joining, listing, content model, front page | ~2 wks |
| M3 | Discussion | Comments, voting, sorting, post pages | ~2 wks |
| M4 | Moderation | Two-tier mod, flag system, public mod log | ~2 wks |
| M5 | Spam defenses + per-sub structure | Rules 7-16 (rate limits, link caps, URLhaus, regex patterns, velocity dashboard) + per-sub flairs + per-sub sensitive flag | ~2 wks |
| M6 | Subscriptions + notifications | Sub subscribe, my-subs, three-tier RSS (per-sub public, all-subs token-gated, all-subs+notifications token-gated) | ~2 wks |
| M7 | Identity + export/import | Per-sub export, per-user export, archive signing, OpenTimestamps, fork flow | ~2 wks |
| M8 | Production polish | docker-compose, search, dark mode, mobile, deploy docs | ~2 wks |

This document details **M1-M4** (the scaffolding + core forum). M5-M8 get refined as M1-M4 land — defer detail until the foundation is real.

---

## M1: Foundation

**Goal.** A clean Phase 2 repo where one user, with a real magic-link login, can post markdown to one hardcoded sub. Everything POC validated, but built right: typed schema, tests, layered architecture, no shortcuts. Nothing else works yet.

**Why first.** Every later milestone leans on the schema, the auth integration, and the test harness. Getting these wrong cascades. M1 is where the bones are set; M2-M8 add features to a sound skeleton.

### Deliverables

- **Repo at `~/PycharmProjects/plato/`** (sibling to plato, knowless). Empty git history. No POC code copied — read the POC for reference, retype the parts that survive.
- **Layout:**
  ```
  plato/
    src/
      auth/       # knowless wiring, session helpers, handle accessor
      content/    # post model, markdown storage, draft lifecycle
      identity/   # pseudonym + identicon generation, handle→pseudonym cache
      web/        # http server, routing, request helpers, html rendering
      db/         # schema, migrations, transaction helpers
    test/
      integration/   # end-to-end tests against real sqlite + real knowless
      unit/          # pure-function tests (pseudonym derivation, markdown parse)
      conftest.js    # shared fixtures (tmp dirs, in-memory db, magic-link click stub)
    posts/        # markdown source of truth (gitignored)
    bin/
      server.js   # entry point
      migrate.js  # apply schema migrations
    .env.example
    package.json
    README.md
  ```
- **Schema (forum.db):** `handles`, `posts`, `drafts` only. No subs yet — single hardcoded `general` sub identifier on every post. (M2 adds `subs` table; this lets M1 ship without the sub abstraction yet half-built.)
- **Migrations:** numbered SQL files (`001_initial.sql`), `bin/migrate.js` applies them idempotently. No ORM — raw SQL, prepared statements, `node:sqlite`.
- **Routing:** dispatch table in `src/web/router.js` mapping `(method, pattern) → handler`. Replace POC's if-else chain.
- **HTML rendering:** one templating decision needed (see Open Questions below). For M1, vanilla template literals OK if we lock the decision before M2.
- **Tests:**
  - **Integration:** spin up server with `:memory:` SQLite + real knowless (also `:memory:`), simulate a full post-and-publish flow by calling `auth.startLogin()` directly and feeding the resulting magic-link token into `auth.callback`. ~5 tests covering happy path + 2-3 edges (bad email, expired token, double-click).
  - **Unit:** pseudonym determinism, identicon SVG output stability, disposable-domain check, markdown frontmatter parsing.
- **CI:** `package.json` script `npm test` runs `node --test test/`. Set up GitHub Actions later (M8); for M1, local `npm test` is the gate.

### Definition of done

- `npm test` is green
- Manual: `npm start`, post a thing, click the dev-log magic link, see the post — same as POC, but in clean code with tests behind it
- Schema migration runs idempotently (`bin/migrate.js` twice in a row = no errors, no duplicate tables)
- A second developer (or future-you) can read `src/` and understand the architecture in 15 minutes
- POC dir archived: `mv forum-poc forum-poc-archived` so it stops being a temptation to copy from

### What's NOT in M1

- Multiple subs (single hardcoded `general`)
- Sub creation, joining, listing
- Comments, voting, sorting
- Moderation, flag system
- Subscriptions, notifications, RSS
- Rate limits beyond what knowless ships
- Search, dark mode, mobile polish
- Production deploy

---

## M2: Multi-tenant content

**Goal.** Anyone can create a sub. Posts attach to a sub. Front page shows active subs and recent posts (chronological, 2/sub cap, per PRD §Front Page). Sub pages list posts (chronological for now; sort modes come in M3).

**Why second.** "Subs are universes" is the PRD's load-bearing organizing principle. Most v1 features (mod tools, flags, vote tallies, exports) are *per-sub*. Without a real sub model, every later feature gets retrofitted into a single-tenant assumption. Add the multi-tenant abstraction now.

### Deliverables

- **Schema additions:**
  - `subs` (id, name, description, owner_handle, default_sort, created_at)
  - `sub_mods` (sub_id, handle, role) — owner + co-mods, M4 uses
  - `posts` gains `sub_id FK NOT NULL`
  - Migration: backfill existing posts into a `general` sub
- **Routes:**
  - `GET /` — front page: active subs (last 24h post count) + recent posts (chronological, 2/sub cap)
  - `GET /sub/<name>` — sub page, list posts (chronological for now)
  - `POST /sub/create` — form handler: validates name (lowercase, alphanumeric+hyphen, length limits), creates sub, sets caller as owner
  - `GET /sub/create` — form to create a sub (logged-in only)
  - `POST /draft` updated to take a `sub_name` field
- **Sub naming rules:**
  - Locked at creation
  - Lowercase, alphanumeric + hyphen, 3-30 chars
  - Reserved namespace: `admin`, `mod`, `system`, `api`, `auth`, `assets`, `static`, `health`
- **Per-sub URL paths under `/sub/<name>/...`** — keep all sub-scoped routes namespaced so M4-M7 don't have to refactor URL shapes later.
- **Tests:**
  - Integration: sub create → post in sub → front page shows it under right sub → another sub created → 2/sub cap on recent-posts list works
  - Unit: sub-name validator, reserved-name rejection, per-sub dedup logic for recent-posts list

### Definition of done

- `npm test` green
- Manual: create two subs as different users (different magic-link emails → different handles → different pseudonyms), each posts to their own sub, front page shows both correctly capped
- A user can browse without an account; sub create / post require auth

### What's NOT in M2

- Sub-level permissions beyond owner (co-mods come in M4)
- Sub subscriptions / following (M6)
- Sub deletion (out of v1 — phpBB-era forums never had this)
- Custom sub themes (permanently out)

---

## M3: Discussion (comments, voting, sorting)

**Goal.** Posts have hierarchical comments. Posts and comments have upvote/downvote. Sub pages support hot/new/top/old sort orders. The forum becomes useful for actual discussion, not just publishing.

**Why third.** Comments + voting + sorting are what distinguish a forum from a blog. Without them, M2's content model is dead-end. M4's moderation tools need posts and comments to act on.

### Deliverables

- **Schema additions:**
  - `comments` (id, post_id, parent_comment_id NULLABLE, handle, body, created_at)
  - `votes` (target_type ENUM[post,comment], target_id, handle, value INT[-1,+1], created_at), unique(target_type, target_id, handle)
  - Cached score columns on `posts` / `comments` for fast sort, updated transactionally on vote
- **Routes:**
  - `GET /sub/<name>/post/<id>` — post page with full thread, hierarchical comments, vote buttons, reply forms
  - `POST /sub/<name>/post/<id>/comment` — add comment (top-level or reply to comment)
  - `POST /vote` — upvote/downvote endpoint, requires auth
  - `GET /sub/<name>?sort=hot|new|top|old` — sub page with sort
- **Vote weighting (PRD §Voting):**
  - New account (forum-tenure < 7 days from `(handle, first_seen_at)`): vote weight 0.5, only on posts < 24h old
  - 7+ days: full weight, all targets
  - One vote per handle per target (DB unique constraint enforces)
  - Vote velocity limits deferred to v1.1 per PRD
- **Sort algorithms:**
  - **new**: ORDER BY created_at DESC
  - **old**: ORDER BY created_at ASC
  - **top**: ORDER BY score DESC
  - **hot**: hacker-news-shaped formula (score / (age_hours + 2)^1.5) — single SQL expression, no recurring job. Document the constants inline.
- **Comment tree rendering:**
  - Server-side render the full tree, no JS pagination in v1
  - Collapse threshold by score (configurable per sub, default -3) — collapsed comments rendered with "(score -7) [show]" link, expand via plain anchor link
- **Tests:**
  - Integration: post → comment → reply to comment → vote on post → vote on comment → sort order changes correctly → vote weight halved for new account
  - Unit: hot sort formula determinism, vote-tally update transaction (prevents race-y drift), tree-flattening for render

### Definition of done

- `npm test` green
- Manual: post + 5 comments (mixed depths) + votes from 2 accounts → all sort orders show right order → switching sort updates URL and content
- New account (< 7 days) votes are visibly half-weight in score column

### What's NOT in M3

- Vote velocity limits (v1.1)
- Comment editing (out of v1)
- Comment deletion by author (out of v1 — mod removes via M4 instead)
- Live updates (no websockets — PRD explicit)

---

## M4: Moderation [SHIPPED]

**Goal.** Sub owners can collapse, remove, ban. All actions land in a public mod log. Users can flag posts/comments by category. Flag thresholds auto-hide pending review. The forum has the social tools to stay non-toxic without external authority.

**Why fourth.** M2-M3 created the surface (subs, posts, comments, votes); M4 makes that surface defensible against abuse. Ship before public exposure.

**Vocabulary shipped (visible to users):** internal action enum stays `collapse` / `remove` for code/DB stability, but the public modlog displays them as **`soft removal`** and **`hard removal`**. Soft = chip-as-fold (`[+] [collapsed by mod]`, click expands body in place of label, reason optional). Hard = static stub (`[−] [removed by mod]`, body genuinely gone, reason required). Same chip shape, opposite sigil, opposite interactivity — symmetric design, honest about the asymmetric outcomes.

### Deliverables

- **Schema additions:**
  - `mod_actions` (id, sub_id, mod_handle, action ENUM[collapse,remove,ban,unban,promote_mod,demote_mod,transfer_owner], target_type, target_id, reason, created_at)
  - `flags` (id, target_type, target_id, flagger_handle, category ENUM[spam,harassment,illegal,off_topic,other], note, created_at, resolution ENUM[pending,upheld,dismissed], resolver_handle, resolved_at)
  - `bans` (id, sub_id, banned_handle, reason, expires_at NULLABLE, mod_handle, created_at)
  - `posts.collapsed_at`, `posts.removed_at` columns (soft state for tier 1 vs tier 2)
  - Same on `comments`
- **Routes:**
  - `POST /sub/<name>/mod/collapse` — mod action, target = post or comment id, reason required
  - `POST /sub/<name>/mod/remove` — same shape, harder action
  - `POST /sub/<name>/mod/ban` — bans handle from sub
  - `POST /sub/<name>/mod/promote` — owner-only, adds co-mod
  - `POST /flag` — user flags target, requires category + handle
  - `GET /sub/<name>/modlog` — public mod log, paginated, chronological
  - `GET /sub/<name>/modqueue` — mod-only, pending flags + new-account posts surfaced
- **Flag thresholds (PRD §Flag system):**
  - 3 flags from distinct handles AND distinct IP /24 AND each ≥7 days forum-tenure → auto-hide pending mod review
  - Flagger weight reduced after 5 dismissed flags in 30 days → flags become advisory only
- **Two-tier rendering:**
  - Collapsed posts/comments render as `<details>` with one-line reason; click to expand; vote tallies still show
  - Removed posts gone from thread; visible only via mod log link
- **Mod log:**
  - Public, paginated, chronological
  - Shows mod pseudonym, action, target snippet, reason, timestamp
  - Cannot be edited or deleted by mods (immutable insert-only table)
- **Protocol-level blocks (instance-wide):**
  - `protocol_blocks` config file (CSAM hashes, malware URL list refs)
  - Posts checked at submit; failure rejects without entering DB
  - This is *instance admin*, not sub mods (PRD §No instance-level moderation above sub mods, but protocol blocks are the explicit exception)
- **Display additions (PRD §User Display):**
  - On every post/comment hover/profile: mod-confirmed removals last 90 days per-sub, active sub bans
  - Old removals roll off automatically (query is time-windowed)
- **Tests:**
  - Integration: 3 distinct flagger accounts → post auto-hides → mod resolves (upheld or dismissed) → log entry created → user-display shows removal
  - Unit: flag-threshold logic (distinct handles + distinct /24 + tenure check), flagger-weight degradation
  - Authorization: non-mod cannot collapse/remove; non-owner cannot promote; banned user cannot post in sub but can in others

### Definition of done

- `npm test` green
- Manual: as mod, collapse a post → reason shows, can expand. Remove another → gone from thread, visible in modlog. Ban a user → they can't post in this sub, can still post elsewhere. Flag a post 3x from 3 accounts → auto-hides → resolve → behavior consistent.
- Mod log is read-only (no UI to edit)

### What's NOT in M4

- Instance-level mod council (PRD: option 2 — no such authority)
- Sub deletion or mass-removal tools
- Appeals process (informal — fork the sub if you disagree)
- AI-assisted moderation (permanently out)

---

## M5-M8 (sketch, refined as M1-M4 land)

### M5 polish carryover from M4 [SHIPPED]

- **Branding colors + UI polish — SHIPPED M5/B9.** `resolveBrandingColors` validator; vote recolor using branding accent; 24h edit window (`EDIT_WINDOW_MS`) for posts and comments (migration 008); action-pill unification; `BRAND_ICONS` removed.
- **My mod decisions panel — SHIPPED M5/B13.** Folded into the existing `/modlog` audit surface. The "[me]" filter button (now labeled "my decisions") scopes to the current mod's actions. Inline `revoke` buttons render in the audit table for the current mod's own actions whose effect is still in place: `collapse → uncollapse`, `remove → unremove`, `ban → unban`. Buttons POST to the existing `/sub/<sub>/mod` endpoint with the inverse action and return the user to the same audit view. Sub-keys-of-the-kingdom actions (`promote_mod`, `demote_mod`, `transfer_owner`) are intentionally NOT one-click revocable — those changes route through the explicit mod-management surface so they require deliberate action. Surfaces a mod's pattern of decisions to themselves (the "self-watching" dynamic — knowing your record is visible to you discourages capricious moderation).
- **Per-sub flag-threshold override — SHIPPED M5/B12.** Migration 011 added `subs.flag_threshold INTEGER NOT NULL DEFAULT 3`. PRD §Spam 7's "configurable per-sub, default 3 unique flaggers" is now operator-tunable via `/sub/create` and `/sub/<name>/edit` (owner only). `FLAG_THRESHOLD_FLOOR = 3` enforced at the content layer — operators can raise (more permissive for niche subs) but not lower (a single flagger collapsing a target would defeat the "distinct flaggers" defense). `submitFlag` now resolves the threshold per-target via `resolveFlagThreshold(db, targetType, targetId)` — comments inherit their post's sub setting.
- **Auto-uncollapse threshold (per-sub) — SHIPPED in M4 polish.** Migration 006 added `subs.auto_uncollapse_post` (floor 50) and `subs.auto_uncollapse_comment` (floor 20). `createSub` enforces the floors; `/sub/create` exposes both as number inputs. Higher floor on posts because feed exposure means votes accumulate faster — same vote count on a post represents a smaller fraction of the audience that saw it.

### M5: Spam defenses + per-sub structure [SHIPPED]
Rules 7-16 from PRD §Spam & Abuse Defenses. Per-account rate limits with new-account scrutiny, per-sub limits, link cap + URLhaus integration (hourly cron), spam pattern file (regex), velocity alerts dashboard, public mod log already done in M4.

**Per-sub structure adds:**
- **Flairs (per-sub) — SHIPPED M5/B10.** Migration 009 added `subs.flairs` JSON column, `subs.flairs_required`, and nullable `posts.flair_slug`/`drafts.flair_slug`. Owner curates the closed list (max 6 per sub, `MAX_FLAIRS_PER_SUB`) at `/sub/create` or via owner-only `/sub/<name>/edit`; users pick from it at post time. `flairsRequired` enforced in `finalizeDraft`. Display: colored pill in `authorMeta`, filter strip at top of sub page, filter via `?flair=<slug>`. No global flair index, no user-created flairs, no cross-sub flairs. Color is 6-digit hex (`^#[0-9a-f]{6}$`) — what the editor's 8 preset swatches and free-form `<input type="color">` emit; rgb()/named/CSS-keyword forms hard-rejected at validate time (no inline-style XSS surface).
- **Sensitive content per-sub flag — SHIPPED M5/B11.** Migration 010 added `subs.sensitive INTEGER NOT NULL DEFAULT 0`. Toggled at sub creation and via owner-only `/sub/<name>/edit`. Renders as: amber banner on the sub page (`[!] sensitive content — use discretion`) plus a small `[!]` mark next to the sub name in the home active-subs strip and `/subs` directory. Forum does **not** run age verification (operator concern, see PRD §Permanently out). The flag is intentionally generic rather than NSFW because plato's default community rules ban porn — labeling something "NSFW" in a porn-banned forum invites the very content the rules forbid. `sensitive` covers graphic violence, abuse discussions, intense political topics, suicide/eating-disorder threads, etc. — operator/community decides what counts. Ties cleanly into M6 subscription preferences (hide sensitive subs from my-subs by default). A fork that wants to allow porn can rename/repurpose this flag.

### M6: Subscriptions + notifications
Sub subscribe/unsubscribe, my-subs page, three-tier RSS (per-sub public, all-subs token-gated, all-subs+notifications token-gated). Subscription list export (folds into M7's export format).

**Push and email digest both intentionally not shipped.** ntfy was on the original plan but cut: self-hosted ntfy on iOS can't deliver real push (Apple's APNs gate routes only via `ntfy.sh`), so the experience would silently work on Android and feel broken on iOS. Email digest was also on the plan but cut: would have required either plato persisting plaintext addresses (breaks the auth-layer "never stored" lock) or coupling to a knowless email-retention feature, plus scheduler / cadence config / opt-out tokens / footer rendering / bounce handling / operator deliverability burden — for a forum that explicitly rejects urgency engineering. Pull-shape RSS (three tiers) covers the same ground honestly. Both are now PRD-locked under §Permanently out.

- **Sub subscriptions — SHIPPED M6/B2.** Migration 014 added `subscriptions(user_handle, sub_name, created_at)` with composite PK + `idx_subscriptions_sub`. Inline subscribe/unsubscribe button in the sub-page header (logged-in only); POST `/sub/<name>/subscribe` is idempotent (`action=subscribe|unsubscribe`, missing toggles). `/subs?filter=mine` filters the directory to subscribed subs (anonymous silently falls back to `all`); subscribers column in `/subs` now shows live counts. Subscriber identities are never publicly exposed — only aggregate counts. Disallowed in `robots.txt` (`Disallow: /sub/*/subscribe`). PRD §Front Page → Sub subscription mechanics (private, exportable, no notifications by default).

- **Per-sub RSS — SHIPPED M6/B4.** Atom 1.0 feed at `/sub/<name>/rss`. Latest 50 posts in newest-first order, **excluding both hard-removed and soft-collapsed** (RSS bridges plato to readers in feed shape, not in drama shape — feed readers have no "this is collapsed" affordance, so soft-collapsed entries would land too loud). Title + author pseudonym (not raw handle) + body excerpt (≤600 chars, same `getPostPreview` shape as the modlog target preview). Headers: `Content-Type: application/atom+xml; charset=utf-8`, `Cache-Control: public, max-age=300`. The sub HTML page advertises the feed via `<link rel="alternate" type="application/atom+xml">` (autodiscovery for reader extensions) plus a visible `rss` link in the action row. 404s for unknown subs. Plato's role ends at "publish a feed per sub" — cross-source aggregation belongs to whatever reader the user picks (PRD §Per-sub RSS).
- **Subscribe inline on `/subs` directory — SHIPPED M6/B5.** New per-row column rendering an inline `subscribe`/`unsubscribe` text-link button (logged-in only; column header + cell hidden for anonymous). Reuses the same POST `/sub/<name>/subscribe` endpoint and the same `.subscribe-form`/`.subscribe-btn` styling as the sub-page header button. The directory becomes a one-screen subscription manager — no need to click into each sub to follow it.

- **Personal aggregated RSS — SHIPPED M6/B6.** Two token-gated routes sharing one per-user token: `/u/<token>/subs.rss` (latest 50 posts merged across the user's subscribed subs, drama-shape exclusion of removed + collapsed) and `/u/<token>/rss` (the above plus memlog notifications interleaved by time). Migration 015 adds nullable `handles.rss_token TEXT` with a UNIQUE partial index. Token is 32 random bytes hex-encoded (64 chars), generated lazily on first `/memlog` visit, regenerable via POST `/memlog/rss-regenerate` from a button on the memlog page. Rotation invalidates both URLs at once. No handle in URL — token *is* the credential, keeps pseudonym out of reader logs / proxies / screenshots. Headers: `Content-Type: application/atom+xml`, `Cache-Control: private, no-store`. 404 on bad/missing token (hex shape validated before any DB hit). Reuses the per-sub Atom builder; subs feed = `listPostsAcrossSubs({ subNames: subscribedSet })`; combined feed adds memlog rows. Disallowed in `robots.txt` (`Disallow: /u/`). New module `src/content/rss-token.js` (`getOrCreateRssToken / regenerateRssToken / handleByRssToken`). PRD §Outbound channels.

**Home-feed Subscribed/All toggle — SHIPPED M6/B3.** Replaces the placeholder chip pair on the home top-nav. `?feed=subscribed` filters both the posts and comments tabs to authored content from subs the user follows; chip rendered for logged-in users only; anonymous + `?feed=subscribed` is normalized to `all` so chip URLs don't carry sticky filters anonymous can't see. Logged-in user with zero subs sees an empty-state pointing at `/subs`. `listPostsAcrossSubs` and `listRecentCommentsAcrossSubs` accept a `subNames` option (null = no restriction; [] = no rows, query short-circuited).

**Outbound-mail signature + default rules — SHIPPED.** Every plato → user email (now: only the magic-link auth flow, since digest is cut) appends a footer block carrying the instance's community rules. Same source of truth surfaces on `/about`. New `DEFAULT_BRANDING_RULES` (4 lines, lowercase ASCII, ≤240 chars joined) ships baked-in so a fresh instance has rules visible day one; operators override via `config.json: branding.rules`, or suppress entirely with `branding.rules: []`/`null`. Validator already in place (`resolveBrandingRules` in `src/web/app.js`): ≤4 lines, ASCII-only, no URL schemes, no bare domains — phishing-vector defence on the email signature. Default ruleset shipped with plato:

```
be civil, especially when disagreeing. no racism, sexism, ableism, homophobia, or transphobia.
no porn, no illegal content.
no ads, spam, scams, or doxxing.
mods are accountable; the modlog is public, and votes can reverse soft removes.
```

Lowercase + ASCII to fit plato voice and the validator (which rejects non-ASCII as an anti-phishing measure on the email body). Field name in `config.json` is `branding.rules` (not `mailFooter` — earlier doc draft used the wrong key name; the field has been `branding.rules` since M5 era). Rationale: every email is a touchpoint, and surfacing the rules in the medium where users actually read text (vs the forum chrome they skim past) makes them remembered. Same footer rendered as plato's default `/about` content so a fresh instance has the rules visible from day one.

**M6 closeout polish (small):**

- Sub-page action row was wrapping `subscribe` to a new line on narrow widths. Cause: `<form>` inside `<p>` is forbidden by HTML5 (form is flow, not phrasing) so the parser auto-closed the `<p>` at the form boundary. Fix: changed the action row to `<div class="sub-action-row">` with `margin: 1em 0` to match the default paragraph rhythm. `← home · public //modlog · rssvp · subscribe · edit sub` now stays on one line.
- Subscribe / unsubscribe was full POST → 302 → reload, which caused a visible below-the-fold flicker. New `src/web/static/subscribe.js` (~50 LOC, defer-loaded alongside `vote.js` / `comment.js` / `flair.js`) intercepts the submit, fetches the POST in place, flips the button label + hidden action input. No JS path still works (form submit → 302 → reload, same as before).
- `/subs` directory: `subscribers` column renamed `mem` (saves horizontal real estate); `active` and `owner` columns get `white-space: nowrap` so relative-time strings ("3 days ago") and two-word pseudonyms ("lonely-opossum") stay single-line.
- Sub-page action row reordered: `subscribe` now sits immediately after `rssvp` (and before `edit sub` for owners) — the rssvp + subscribe pairing reads as the "follow this sub" cluster, and pushing subscribe up shortens the row when `edit sub` is present.

**M6 functionally complete.** Next: M7 (identity + export/import, archive signing, OpenTimestamps, fork flow).

### M7: Identity + export/import
Per-sub export (folder of markdown + JSON, archive.sig, server-pubkey.pem, archive.ots). Per-user export. Import flow on a fresh instance. Archive signing (one Ed25519 keypair instance-wide). OpenTimestamps daily anchor.

- **B1 — archive manifest format — SHIPPED.** Canonical spec at `docs/02-features/archive-format.md`. Manifest module at `src/archive/manifest.js` provides `buildManifest`, `validateManifest`, `findFile`, `verifyFile`, `sha256Hex`. Two `kind` values (`sub` / `user`); per-file SHA-256s; format_version frozen at 1.
- **B2-a — async export-job queue + per-sub builder — SHIPPED.** Migration 018 added `export_jobs` (state encoded in three timestamps + retry_count; unique partial index on (kind, scope, requested_by) WHERE pending dedupes double-clicks). `src/archive/queue.js` for the state machine (3-attempt retry; 7-day download TTL). `src/archive/tar.js` is a minimal POSIX USTAR writer (no new dep). `src/archive/sub-export.js` builds the full per-sub archive Buffer: posts/<id>.md + posts/<id>.html + posts.json + comments.json + modlog.json + votes.json (tally-only, never per-voter) + subs.json + index.html + archive.css + README.md + manifest.json. `bin/run-export-queue.js` is the off-peak worker (system cron, default window 01:00–06:00 server time, env-overridable). +27 tests. No HTTP routes / UI yet — those land in B2-b.
- **B2-b — HTTP routes, sub + user UX, memlog wiring — SHIPPED.** Adds the eligibility gate (mod or 60d continuous subscriber for sub-export; logged-in for personal-export), per-kind production SLA (sub 7d, user 3d) + worker pre-tick `markStaleAsFailed` sweep, per-kind download TTL (3d both kinds, picked for disk-pressure not policy). Routes: `POST /sub/<name>/export-request` (idempotent, gated, 302 → /memlog?export=queued), `POST /export-request` (personal, no gate beyond auth), `GET /export/<token>.tar.gz` (token-bearer, no auth check — same posture as `/u/<token>/rss`). Sub-page action pill renders 5 visual states (anon/non-sub/<60d/eligible/active-job); personal-export pill on `/memlog`. New `src/archive/user-export.js` builds the per-user archive: cross-sub posts + comments, votes-cast (the user's own only — never other voters' handles), subscriptions, subs moderated, mod actions taken/received. Manifest's `scope.handle_attribution` carries the public pseudonym, never the secret handle. Memlog notification kinds `export_ready` (links through bearer token) and `export_failed` (carries reason in snippet). +56 tests across the chain (623 → 679).
- **B3 — per-user export.** Folded into B2-b's `src/archive/user-export.js`. Standalone item complete.
- **B4 — Ed25519 archive signing — SHIPPED.** Migration 019 adds a single-row `instance_keypair` table; `src/archive/signing.js` exposes `getOrCreateInstanceKeypair`, `signBytes`, `verifyBytes`, `fingerprintFromPublicKey`. Worker signs the gzipped tarball on completion and writes a sibling `<archive>.tar.gz.sig` (raw 64-byte Ed25519). Builders thread `pubkeyFingerprint` into the manifest. New routes: `GET /.well-known/plato-pubkey` (JSON-shaped pubkey advertisement), `GET /export/<token>.tar.gz.sig` (token-bearer detached-sig download), `/about` surfaces the fingerprint with verification recipe. Privkey lives in the DB (respects "one SQLite file" rule); lazy-generated on first need; never rotated in v1. Spec moved out of `archive-format.md`'s "Future layers" into a Signing section. +21 tests (679 → 700).
- **B5 — sub-import — SHIPPED.** URL-fetch import (no uploads, per the no-uploads architectural lock). Migration 020 adds `import_jobs` table mirroring `export_jobs` (pending/in-progress/succeeded/failed via timestamps + retry_count; idempotence index on `(source_scope_sub, source_exported_at)` so the same source archive can only succeed once). New columns: `subs.imported_from_url|fingerprint|at|at_source` for the imported badge; `handles.imported_from_fingerprint` for synthetic non-claimable rows; `mod_actions.imported_from_fingerprint` for the `[imported]` modlog tag. New modules: `src/archive/extract.js` (POSIX USTAR reader, mirror of `tar.js`), `src/archive/import.js` (pure DB inserts under fresh handles, with `pseudonymForImport` appending a numeric suffix on collision), `src/archive/import-queue.js` (state machine + SLA sweep). New worker `bin/run-import-queue.js` (off-peak gating, env `IMPORT_OFFPEAK_*`; size cap `IMPORT_MAX_BYTES` default 500MB; 120s fetch timeout). New routes: `POST /sub/import` (auth-only, URL/rename validation, redirects to `/memlog?import=queued`), `GET /sub/create?mode=import` (second tab on the create page). New memlog notification kinds `import_ready` / `import_failed` plus a new `imports` filter chip. `[imported]` tag prefix on every imported mod action across all three modlog views. Imported-sub banner on `/sub/<name>` showing source host + import date + importer pseudonym. +33 tests (700 → 733).
- **B6 — OpenTimestamps anchor — SHIPPED.** Operator-opt-in via the official `ots` CLI (`apt install opentimestamps-client` or pipx); zero new npm deps (kept the "five runtime deps" posture). Pattern lifted from gitdone (`~/PycharmProjects/gitdone/app/src/ots.js` and `bin/ots-upgrade.js`). `src/archive/timestamp.js` exposes `stampFile` + `upgradeFile`, both ENOENT-tolerant — if the binary is missing, they return `{ error: 'ots not found' }` and exports proceed normally. Export worker calls `stampFile` after writing the .sig (best-effort polish, never blocks the export). New cron `bin/run-ots-upgrade.js` walks `EXPORTS_DIR/*.tar.gz.ots` and runs `ots upgrade` in place; the bytes-changed-after-upgrade signal indicates the proof got Bitcoin-anchored. New token-bearer route `GET /export/<token>.tar.gz.ots` mirrors the .sig route; 404 explicitly says "operator may not have opted in" so importers can distinguish "not stamped" from "stamp failed." `/about` documents the verification recipe with a link to opentimestamps.org. +11 tests (timestamp wrapper unit + .ots route end-to-end). 757/757 green.
- **Followup — sub-archive export surfaces in public modlog — SHIPPED.** Sub-exports are public-facing transparency events; the community deserves to know who has taken a copy. Migration 021 adds `'export'` to the `mod_actions` action CHECK enum. New `recordSubExport(db, ...)` helper in `src/content/mod.js` bypasses the mod-role gate (export eligibility is mod OR 60d-tenured subscriber, not mod-only). `completeJob` writes one row per completed sub-export — parent + each sentinel sibling fan-out + same-day shared-artifact dedupe paths each credit their own requester. Personal exports (`kind='user'`) explicitly do NOT write a modlog row (private). Failed exports do not write a row. `MOD_ACTION_LABELS.export = 'archive exported'` in the renderer. Imported sub-archives carry historical export rows verbatim with the existing `[imported]` tag pattern (M7/B5). +5 tests (757 → 762). Also in this followup: per-row click-to-copy bearer URL on `export_ready` /memlog rows, click-to-copy URL in the personal-archive `<details>` block (mirrors the rssvp-list pattern), `+ import sub` link surfaced from the home active-subs block (discoverability fix), `cursor: pointer` on the `.memlog-export` summary, and two new operator-side smoke scripts: `bin/m7-smoke-real.sh` (full HTTP round-trip across two real `bin/server.js` instances, complementing the existing worker-pipeline smoke) plus `bin/m7-manual-smoke-{up,down}.sh` for staging the dev pair on :8081/:8082.

### M8: Operator surface + UX polish [LOCKED]

Operator-facing: "is it running, is it backed up, will it come back, did anything change this week."
User-facing: light/dark toggle + sticky note per sub.
No clustering, no Docker images, no Prometheus exporter — operator brings their own init system; plato ships shell scripts and a healthz route.

- **B0 — light/dark theme toggle — SHIPPED.** Two-state button as the last item in the header right-cluster (anonymous + logged-in). Default = OS hint via `@media (prefers-color-scheme: light)`; once clicked, the choice is sticky in `localStorage` per browser and the OS hint stops applying. Anti-flash inline `<script>` in `<head>` stamps `data-theme` + `has-js` on `<html>` before first paint. Operator-overridable palettes: `branding.colors` (existing) for dark, new `branding.colorsLight` for light — same `resolveBrandingColors` validator, same `--up`/`--down` shape, both emitted as inline `<style>` blocks under the right scope. `bin/server.js` already forwards the entire `branding` block, so the operator just adds a `colorsLight` key in `config.json`. New `src/web/static/theme.js` (~30 LOC, defer-loaded). Without JS the button hides itself via `html:not(.has-js) .theme-toggle { display: none }` so no-JS users get the media-query behavior with no dead chrome. +3 tests covering the new field-name validation path on the second palette.

- **B1 — sticky note per sub — SHIPPED.** One mod-voice slot above the feed on `/sub/<name>`. Migration `023_sub_sticky_note.sql` adds `subs.sticky_note TEXT` (NULL = no note). New `validateStickyNote` + `setSubStickyNote` in `src/content/sub.js` mirror the description plumbing; empty string normalizes to NULL so the renderer's "is set" check is one branch. Render uses the existing `renderMarkdown` so the security posture (raw HTML escaped, image syntax → link, dangerous URL schemes filtered) is automatic. New `POST /sub/<name>/sticky` route, gated to any mod (owner or co — separate from `/edit`'s owner-only gate so co-mods retain the mod-voice without inheriting the settings surface), 401/404/403/409 (disabled sub) shaped like sibling routes, redirects to `/edit` on success. Sticky-note form added on `/edit` for both roles; owner-only block (description/flairs/threshold) unchanged. CSS adds `.sub-sticky-note` (warm-accent left rule, distinct from posts and from the sensitive/imported banners). +18 tests (5 unit on `validateStickyNote` + 13 integration: persistence, render-above-feed, image-stripping, all auth states, co-mod editability, empty-clears, length-cap, disabled-sub, edit-form prefill). 786 → 804 green. **Locks** (now in code, not just spec): one note per sub, ≤ 200 chars, no history, no algorithmic feed promotion, post-pinning stays permanently out.

- **B2 — `/healthz` endpoint — SHIPPED.** Public, unauthenticated `GET /healthz` returning JSON `{ok, version, uptime_s, db_writable, exports_dir_writable, last_migration}` with `Cache-Control: no-store`. Status `200` when both writability checks pass, `503` otherwise so an external watcher (B4, next) can alarm on it. `db_writable` runs `BEGIN IMMEDIATE; ROLLBACK;` so the probe acquires the same reserved lock real writes do — read-only filesystems and stale handles surface here. `exports_dir_writable` is `accessSync(W_OK)` against the configured `exportsDir`; not configured = `false`. `version` is read from `package.json` once at module load; `uptime_s` from `process.uptime()`; `last_migration` from `schema_migrations` tail (null when the table is absent — useful for fresh installs). +6 tests covering happy path, schema shape, the two failure modes, and last-migration plumbing. Operator-guide gets a `curl` one-liner under recurring operations.

- **B3 — backup script — SHIPPED.** _(Superseded in 0.12.6: `bin/backup.sh` snapshots both DBs via bundled `node:sqlite` `VACUUM INTO`. Retired in 0.12.14: replaced by pulselog's `--backup` mode — see CHANGELOG 0.12.14. The original milestone note follows.)_ `bin/backup.sh` (~90 LOC bash) snapshots an atomic `forum.db` via `sqlite3 .backup` — uses SQLite's online-backup API so concurrent writers don't corrupt the copy and the server stays up — alongside `posts/`, `exports/`, `config.json`, `spam-patterns.txt`, `data/urlhaus.txt`, `disposable-domains.txt`. Output: `$BACKUP_DIR/plato-backup-<YYYY-MM-DD-HHMMSS>.tar.gz`. Rotation keeps newest `$BACKUP_KEEP` (default 7), `set -e` clean, missing optional files (e.g. fresh install with no `config.json`) skipped silently. Off-host copy is a commented `rsync` stanza at the bottom — operator opts in by uncommenting and configuring their own SSH key; plato does not bundle key management. Operator-guide gets a recurring-operations entry with sample crontab + restore procedure. Verified end-to-end against the live :8080 instance: 876K archive, all expected files present, rotation trims to N as designed. No tests — bash-only, syntax-checked via `bash -n`; behavior verified manually.

- **B4 — health watcher cron — SHIPPED.** _(Retired in 0.12.14: `bin/health-watch.sh` replaced by pulselog's health mode — see CHANGELOG 0.12.14. The original milestone note follows.)_ `bin/health-watch.sh` (~140 LOC bash) curls `/healthz`, exits silent on `200` so cron stays quiet. On non-2xx (or curl failure → pseudo-status `000`): one-line stamp to `$BACKUP_DIR/health.log` (`<ISO> host=<h> status=<code> reason=<...>`), and if `$HEALTH_ALERT_EMAIL` is set, an email via `mail` or `sendmail` (whichever is on PATH; alert dropped with a stderr note when neither is installed). Email body sections: failure summary, first 20 lines of the response body (capped to keep HTML 404 pages from drowning out JSON), last 30 lines of `$PLATO_LOG`, last 5 rows of `health.log`, paste-ready GitHub issue template (title with version, project URL, repro placeholder, diagnostic block). The B2 surface is the readiness signal; B4 is the consumer that turns "non-2xx" into "operator wakes up with an issue body already assembled." Verified end-to-end against the live :8080 (which is still pre-B2 and returns 404 for `/healthz`) and against a closed port (curl-timeout path); both produced sane log lines + email bodies.

- **B5 — weekly stats report — SHIPPED.** _(Superseded in 0.12.14: `bin/stats-weekly.js` retired; pulselog's `--digest` mode now owns the history + WoW table + email, consuming `bin/stats.js --metrics-json` — see CHANGELOG 0.12.14. The original milestone note follows.)_ Two-script pipeline already in `bin/`: `bin/stats.js` (daily, ~58 LOC) appends one JSONL line to `data/stats.log` — `{snapshot_at, users, subs, posts, comments, votes}` — append-only, never rewrites history; `bin/stats-weekly.js` (~150 LOC) reads the log, groups by ISO week, picks latest snapshot per week, takes the most recent 4, renders a fixed-width WoW table, sends via `/usr/sbin/sendmail` to `config.json:operator.email` (the same address every other plato cron uses, no `STATS_EMAIL` env split needed). Plain-text email body — no HTML, no charts, no third-party deps. `--dry-run` flag on both for stdout-instead-of-mail. Sample crontab in `cron-jobs.md`: daily snapshot at 04:35, weekly digest Monday 06:00 UTC. This session: added `votes` (`SELECT COUNT(*) FROM votes` — vote toggle-off DELETEs the row, so total-row-count is the right "votes currently in effect" measure) to both the daily snapshot and the weekly table; legacy snapshots (pre-votes-column) render as `0` via `?? 0` fallback rather than `NaN`. Closed M8 by also unifying B4's alert-recipient resolution: `HEALTH_ALERT_EMAIL` env wins (lets you route healthz alerts to a dedicated PagerDuty inbox), falls back to `config.json:operator.email`, then no-email — the log stamp is the artifact either way.

**M8 logs reference (operator-facing).** Documented in operator-guide and cron-jobs.md: which logs plato writes itself (`$BACKUP_DIR/health.log`, `data/stats.log` — both naturally tiny, no rotation needed), which are operator-redirected from cron (`/var/log/plato-*.log` — `logrotate.d` snippet provided, daily/14-day/compressed). The "If something breaks" entry at the top of *When something goes wrong* points operators at the GitHub issue tracker and notes that B4's alert email already contains a paste-ready issue body.

**Out of M8 (deferred or out for v1):** docker-compose for production deploys, full-text search, mobile-responsive layout pass, GitHub Actions CI, multi-instance migration story. Each is a separate milestone or a permanent deferral if PRD §Permanently out applies.

**Post-M8 — evaluation Docker image — SHIPPED.** `Dockerfile` at repo root + `bin/docker-entrypoint.sh` first-boot script + `.dockerignore` + `.github/workflows/publish-eval-image.yml` (push to GHCR on `v*.*.*` tag, `latest` tag always tracks). Image is `node:22-alpine`-based, multi-stage (deps + final), 241 MB built, runs as the `node` user (uid 1000), and exposes 8080. The entrypoint generates a fresh `KNOWLESS_SECRET` on first boot (persisted to `/app/data/knowless-secret` if a volume is mounted there; ephemeral otherwise), runs migrations, then `exec`s `bin/server.js`. `KNOWLESS_DEV_LOG_LINKS=true` is preset so magic-link URLs print to `docker logs` — the eval workflow is "click log in, paste any email, copy the URL out of `docker logs`, click it." `PLATO_EVAL_BANNER=1` flips on a yellow strip at the top of every page that flags this as evaluation-only and links to operator-guide §Why no docker for production. Docker's `HEALTHCHECK` directive wires through `/healthz` (B2) so `docker ps` reports the readiness state plato itself reports. Verified end-to-end locally: image builds, container boots, all 23 migrations apply, `/healthz` returns `{ok:true,version:"0.1.0",...}`, banner renders on `/`, login POST emits a magic link to logs, Docker reports `healthy` after start-period. README gets a two-path "Try it" block — fast (one `docker run` line) and production-shape (`git clone` + `npm` + cross-link to the operator-guide section). +3 tests on the banner toggle (createApp option, off-by-default, on-everywhere when on, before-header positioning). 804 → 807 green.

The production deploy path stays no-docker. Operator-guide §Why no docker for production captures the reasoning: plato is single-process / single-SQLite / single-port; container orchestration adds friction for config, backups, healthz, and migrations without solving anything plato needs. The eval image is marketing/onboarding only.

**Post-M8 — co-tenant deploy mode for `bootstrap.sh` — SHIPPED (0.12.7).** Motivated by the terribic→gitdone consolidation (2026-05-24), where bootstrap had to be skipped entirely and nginx + cert + opendkim (additive-only) + cron + logrotate hand-rolled because gitdone already runs nginx + inbound postfix on the same host. `bootstrap.sh` now takes `--skip-nginx` (operator brings their own vhost + cert), `--skip-mail` (operator runs mail additively — bootstrap stops probing postfix/opendkim and points at the additive recipe instead of the destructive §5), and `--co-tenant` (both). The always-safe shared steps (`plato` user, `/opt/plato`, systemd unit, cron, logrotate, runtime dirs) run regardless; the closing summary adapts to the flags. (Note: the original backlog text claimed bootstrap "runs the deploy-guide mail step" — it never did; bootstrap only ever *warned* if the mail stack was missing. The genuinely destructive `inet_interfaces=loopback-only` step is the **manual** deploy-guide §5, which the new co-tenant appendix tells operators to replace with an additive opendkim key + `SigningTable` append.) Docs: deploy-guide "Appendix: Co-tenant deploy".

**Out of M8 (still permanently out per PRD):** post-pinning, per-sub themes, multiple sticky notes, sticky-note as algorithmic feed promotion, supervisord/systemd opinions baked into plato.

---

## Locked Decisions

These were open questions; locked after the rendering-and-aesthetic discussion. Tweakable later (CSS variables make most adjustments trivial), but these are the M1 baselines.

### Visual baseline — Terminal (sample #1)

`forum-poc/samples/1-terminal.html` is the reference. Inspired by gitdone. Charcoal background, monospace throughout, subtle blue/amber/green accents, 720px column, generous whitespace, bordered post separators.

**Tweak vectors** (CSS-variable level, cheap to adjust later):
- Palette: `--accent` (currently #58a6ff blue), `--amber` (#d29922), `--green` (#56d364) — could shift to all-amber, or pick per-instance variant
- Column width: `max-width: 720px` — wider/narrower per taste
- Font: JetBrains Mono → could swap for IBM Plex Mono / SF Mono / system monospace
- Border style: solid 1px → could go dashed or subtler

What does **not** change:
- Identicons next to authors (32×32 bottts-neutral, deterministic from handle)
- Domain hints next to outbound links: `↗ host.com` text only (favicon image dropped — `s2/favicons` proxy leaks viewer→Google, self-hosting favicons reintroduces the no-uploads exception. Text alone delivers the affordance "I see I'm leaving to youtube.com before I click")
- Account-age + new-account badges
- Vote arrows + score on the left of every post
- Typography hierarchy: title > meta > body
- Server-rendered HTML, no client JS in v1
- **Logo (3-blue-dot mark)** — appears in top wordmark and footer, never replaced or recolored across forks
- **Project quote** in the footer: `— "opinion is the medium between knowledge and ignorance."` — locked, source of plato's name

### Branding (operator-replaceable via `config.json:branding`)

Three values an operator can override at boot:

| Field | Default | Where it appears |
|---|---|---|
| `forumName` | `"plato"` | Top wordmark next to the logo, footer wordmark, page `<title>`, "check your email" page header |
| `tagline` | `"a forum that lives at one URL"` | Subtitle line under the wordmark on the home page |
| `hostedBy` | `null` (line hidden when empty) | Footer line: `a <forumName> instance hosted by <hostedBy>` |

Example `config.json`:

```json
{
  "branding": {
    "forumName": "plato",
    "tagline": "a forum that lives at one URL",
    "hostedBy": "@tedvdb"
  }
}
```

What's **not** replaceable: the logo (the 3-blue-dot mark) and the locked project quote in the footer. Forks can rename the forum and change the tagline; the mark and the quote travel with the project.

### HTML rendering — tagged-template `html\`\`` + `raw()`

Lifted in shape from `~/PycharmProjects/gitdone/app/src/web/templates.js`. ~60 lines, zero deps, vanilla. Three primitives:

```js
escapeHTML(s)   // &<>"' → entities
raw(html)       // opt-out wrapper for trusted HTML (markdown output, inline SVG)
html`...`       // tagged template: escapes by default, passes raw() through
```

POC's manual `escape()` calls are out — too easy to forget. Auto-escape-by-default with explicit opt-out is strictly safer.

### CSS — single stylesheet file

`src/web/static/style.css`. Served by a static-file handler in `src/web/`. No inline `<style>`, no per-page CSS. Light/dark mode via CSS variables in M8.

### Static asset serving — `node:http` handler at `/static/*`

One handler in `src/web/static.js`. Serves `style.css`, favicon, generated identicons, cached external favicons (M5+). No reverse proxy in dev. Production (M8) puts Caddy in front for TLS + caching.

### Test framework — `node:test` (stdlib)

`node --test test/`. Zero deps. AGENT_RULES dependency hierarchy: stdlib first. Revisit only if we hit a missing feature.

### POC fate — archived, not deleted

`mv forum-poc forum-poc-archived` before M1 starts. Reference-only. Phase 2 retypes survivors with proper structure; no copy-paste from POC.

### Themes — instance-wide only, no per-sub themes

CSS variables for an instance-wide palette. Light/dark in M8. Per-sub themes are PRD-permanently-out (§What's explicitly out of v1). Sub mods get content tools, not visual styling.

### Media rendering — domain hints only

Plain markdown rendering (`marked`) for body content. Outbound links surface as plain hostname badges in the post-meta line — no fetched assets, no preview cards, no embeds, no thumbnails. PRD §Permanently out holds. (M5/B9 shipped a brand-icon palette for ~10 popular domains; rolled back in favor of plain hostnames for simplicity and zero network surface.)

---

## Cross-cutting principles for Phase 2

- **No POC code copied.** Read the POC for the shape, retype the survivors with proper structure.
- **Tests come after the design stabilizes per milestone.** Don't TDD M1 — build the working skeleton, then write tests against the public API. Per AGENT_RULES: "After the design stabilizes, not during exploration."
- **Each milestone ships green before the next starts.** No partial M1 + partial M2 in flight. Each milestone has clear DoD.
- **Manual verification per milestone.** Tests catch regressions; manual catches design flaws. Both required for DoD.
- **Defer ruthlessly.** Anything not in v1 (per PRD) doesn't sneak in. Any v1 feature not in this milestone waits its turn.
- **Documentation pass at end of each milestone.** Update the README, the schema doc, and the deploy notes. Don't let docs rot.

---

## Pre-M1 checklist

Before opening the Phase 2 repo:

- [ ] POC archived (`mv forum-poc forum-poc-archived`)
- [ ] Open Questions 1-5 resolved (locks above are leans; confirm or override)
- [ ] Empty git repo at `~/PycharmProjects/plato/`
- [ ] M1 starts with: layout dirs, package.json, .env.example, schema migration 001, knowless wiring in `src/auth/`, simplest possible homepage that lists posts. Build outward from there.

When all checked: M1 starts. ~2 weeks of focused work to first DoD.
