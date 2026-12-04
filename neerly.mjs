// ─────────────────────────────────────────────────────────────────────────────
// Neerly — "I'm on my way."
// Time-boxed, sender-initiated live location sharing.
// v0.6: two share modes — 'way' (On my way: live trail) and 'now' (Right now: a status,
// optionally with a pin, never a trail) — plus a weather look for the buddy.
// v0.7a: the Watching map (every live share sent to you, in one place) and email confirmation,
// which the Watching map needs: shares are matched to accounts by email address.
// v0.7b: push notifications (Web Push), reactions from watchers, quick starts (presets),
// and adding friends by @username (their email address stays private).
// v0.8: destinations (a dropped pin or a saved place, with a name), ETA and arrival, "Let them know if I'm late",
// link previews that name the sender, and the in-app notifications list.
//
// Mounted on the existing nearish-relay HTTP server. Every route lives under
// /neerly/... and every table is prefixed neerly_ so nothing collides with
// Orbyt. See server.mjs for the two-line hook.
//
// Privacy rule (Strategy §1.3 #5): location exists only inside an active share.
// When a share stops or expires, its coordinates are wiped from the database.
// ─────────────────────────────────────────────────────────────────────────────
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import webpush from 'web-push';
import { previewSvg, previewText, renderPng } from './neerly-preview.mjs';
import { sendApns, sendFcm, apnsConfigured, fcmConfigured } from './neerly-native-push.mjs'; // v1.0
import { DASHBOARD_HTML } from './neerly-dashboard.mjs'; // v1.0: Joy's private usage dashboard
import { BUDDIES, AVATARS, catalogue as buddyCatalogue } from './neerly-buddies.mjs';

const SESSION_MS       = 30 * 24 * 60 * 60 * 1000; // 30 days
const RESET_MS          = 15 * 60 * 1000;            // 15 minutes
const WATCHING_MS       = 40 * 1000;                 // "watching" = pinged recently (recipients poll every 17s)
const DURATIONS         = [15, 30, 60, 120, 240];    // v1.1: one list for every share. Was [15,30,60] for
                                                     // On my way and [30,60,120,240] for Right now; the union
                                                     // is a superset of both, so no older client is refused.
const MAX_SHARE_MS      = 4 * 60 * 60 * 1000;        // free cap: 4h total incl. extensions
const MAX_RECIPIENTS    = 20;
const REQUEST_COOLDOWN  = 10 * 60 * 1000;            // one "request an update" per person per share per 10 min
const MAX_BODY          = 32 * 1024;
// v1.2 §29.4 — photos. The client re-encodes to JPEG at <=1600px before upload, which strips EXIF
// and GPS for free and converts an iPhone's HEIC on the way; these are the server's own ceilings,
// because a client is never the thing that enforces a limit.
const PHOTO_MAX_BYTES   = 600 * 1024;             // one photo, after the client's re-encode
const PHOTOS_PER_SHARE  = 5;
const PHOTOS_PER_MEETUP = 20;
const REQUEST_ANSWER_MS = 24 * 60 * 60 * 1000;       // a share within 24h of a request counts as answering it
const WEEK_MS           = 7 * 24 * 60 * 60 * 1000;
// Buddy avatars. v1.1: the pickable buddies are derived from the catalogue in neerly-buddies.mjs,
// so the list this validates against can never drift from the catalogue itself.
const RESERVED_USERNAMES = new Set(['neerly','admin','administrator','support','help','root','me','api','system','official','staff','team','moderator','null','undefined']);
// Trail: skip fuzzy fixes and GPS jumps so the line and the mileage stay honest.
const TRAIL_MAX_ACCURACY = 60;    // m — fixes fuzzier than this still move the dot, but don't draw trail or add distance
const TRAIL_MIN_STEP     = 12;    // m — ignore jitter smaller than this (or the fix's accuracy, up to 40 m)
const TRAIL_MAX_SPEED    = 90;    // m/s (~320 km/h) — anything faster is a GPS glitch
const TRAIL_MAX_POINTS   = 3000;
// v0.5 — badges and the rewards they unlock. Rewards only dress up your own buddy; they never change what's shared.
// kind: 'head' | 'face' | 'neck' (buddy outfit slots), 'trail' (trail style), 'icon' (alternate app icon)
const BADGES = [
  { id: 'first_steps',    test: s => s.shares >= 1,              reward: { kind: 'trail', id: 'footprints' } },
  { id: 'out_and_about',  test: s => s.shares >= 10,             reward: { kind: 'head',  id: 'beanie' } },
  { id: 'trailblazer',    test: s => s.distanceM >= 10000,       reward: { kind: 'trail', id: 'paws' } },
  { id: 'marathon',       test: s => s.distanceM >= 42195,       reward: { kind: 'face',  id: 'sunglasses' } },
  { id: 'coast_to_coast', test: s => s.distanceM >= 4500000,     reward: { kind: 'head',  id: 'wizard' } },
  { id: 'on_call',        test: s => s.requestsAnswered >= 5,    reward: { kind: 'neck',  id: 'bowtie' } },
  { id: 'popular',        test: s => s.timesWatched >= 25,       reward: { kind: 'head',  id: 'crown' } },
  { id: 'my_people',      test: s => s.people >= 5,              reward: { kind: 'neck',  id: 'scarf' } },
  { id: 'regular',        test: s => s.bestStreak >= 4,          reward: { kind: 'trail', id: 'sparkles' } },
  { id: 'night_owl',      test: s => s.nightShares >= 1,         reward: { kind: 'icon',  id: 'night' } },
  { id: 'early_bird',     test: s => s.earlyShares >= 1,         reward: { kind: 'head',  id: 'flowers' } },
  { id: 'mutual',         test: s => s.shareBacks >= 5,          reward: { kind: 'head',  id: 'partyhat' } },
  { id: 'connector',      test: s => s.friendsJoined >= 3,       reward: { kind: 'trail', id: 'rainbow' } },
];
const OUTFIT_SLOTS = ['head', 'face', 'neck'];
const DEFAULT_TRAIL = 'dots';
const SHARE_BACK_WINDOW = 24 * 60 * 60 * 1000;   // you can share back up to a day after their share
const SHARE_BACK_COOLDOWN = 10 * 60 * 1000;      // and not more than once per 10 minutes per share
// v0.7a — email confirmation (the Watching map lists shares sent to your address, so it has to be yours)
const VERIFY_MS          = 24 * 60 * 60 * 1000;  // a confirmation link works for a day
const VERIFY_COOLDOWN    = 2 * 60 * 1000;        // one confirmation email per 2 minutes
// v0.6 — share modes. 'way' = On my way (live trail). 'now' = Right now (status text, location optional, no trail).
const MODES = ['way', 'now'];
const NOTE_MAX = 60;                             // "Heading to…" / status text
// v0.6 — weather for the buddy's look. Coordinates are rounded (~1 km) before asking; the result lives
// on the share row and is wiped with the location when the share ends.
const WEATHER_TTL = 15 * 60 * 1000;
const WEATHER_API = process.env.WEATHER_API || 'https://api.open-meteo.com/v1/forecast';
// v0.7b — reactions from watchers, push notifications, quick starts
const REACTIONS          = ['❤️', '👋', '👍', '😂'];
const REACT_GAP_MS       = 1500;                 // one reaction per viewer every 1.5 s
const REACT_MAX          = 60;                   // and at most 60 per viewer per share
const PUSH_REACT_GAP_MS  = 20 * 1000;            // reactions buzz the sender at most every 20 s per share
const MAX_PUSH_SUBS      = 10;                   // devices per account
const MAX_PRESETS        = 8;
const PRESET_NAME_MAX    = 30;
// v0.8 — arrival and ETA
const ARRIVE_M           = 60;                   // within 60 m of the pin counts as arrived…
const ARRIVE_MAX_M       = 150;                  // …or within the fix's accuracy, up to 150 m
const ARRIVE_ARM_M       = 50;                   // v1.0.2: …but only once you've been this far past that radius
const MOVING_MPS         = 0.4;                  // slower than this, the ETA isn't shown (standing still)
const SPEED_STALE_MS     = 3 * 60 * 1000;        // a speed older than this isn't used
const NEAR_S             = 5 * 60;               // "Ana is about 5 min away"
const NEAR_MIN_AGE_MS    = 2 * 60 * 1000;        // …not in the first 2 minutes of a share
const LATE_BY            = [10, 15, 20, 30, 45, 60, 90, 120]; // "I should be there in…" (minutes)
const LATE_GRACE         = [5, 10, 15, 30];      // how long to wait before nudging the watchers
const LATE_EXTEND        = [10, 15, 30];
const ETA_MAX_MIN        = 600;                  // a typed ETA can be up to 10 hours
const PLACE_NAME_MAX     = 40;
const INBOX_KEEP_MS      = 7 * 24 * 60 * 60 * 1000; // the in-app notifications list keeps a week
const INBOX_MAX          = 100;
// v0.9 — Meetups (free limits; Plus raises them later)
const MEETUP_DURATIONS   = [30, 60, 90, 120];     // minutes from the start time (free: up to 2 hours)
const MEETUP_MAX_MEMBERS = 8;
const MEETUP_MAX_HOSTED  = 10;                    // open meetups one person can host at a time
const MEETUP_OPEN_BEFORE_MS = 60 * 60 * 1000;     // "I'm on my way" opens an hour before the start
const MEETUP_REMIND_MS   = 15 * 60 * 1000;        // reminder 15 min before the start
const MEETUP_AHEAD_MS    = 14 * 24 * 60 * 60 * 1000; // plan up to 2 weeks ahead
const MEETUP_KEEP_MS     = 24 * 60 * 60 * 1000;   // a meetup and its member list are deleted a day after it ends
const MEETUP_NAME_MAX    = 40;
const MEETUP_MSGS        = ['On my way 🏃', 'Running 10 min late', 'Parking now 🚗', 'Here! 👋', 'Save me a seat'];
const MEETUP_MSG_GAP_MS  = 5000;
const MEETUP_MSG_KEEP_MS = 30 * 60 * 1000;        // a quick message shows next to the name for 30 min

export function createNeerly({ db, resend, appUrl, fromEmail }) {
  // NEERLY_URL is where emailed links point: the page itself (…/neerly.html) or, from v0.7a, the
  // site root (https://neerly.net/). Without it, links fall back to APP_URL + /neerly.html.
  const PAGE_URL = process.env.NEERLY_URL || `${appUrl.replace(/\/$/, '')}/neerly.html`;
  // v0.6: Right now shares link to neerly-now.html, a tiny page with its own link preview
  // ("What I'm up to") that forwards straight to the app with the same query string.
  const NOW_PAGE_URL = /\/$/.test(PAGE_URL) ? PAGE_URL + 'neerly-now.html' : PAGE_URL.replace(/neerly\.html$/, 'neerly-now.html');
  const shareBase = (share) => (share.mode === 'now' && NOW_PAGE_URL !== PAGE_URL ? NOW_PAGE_URL : PAGE_URL);
  // v0.8: with NEERLY_LINK_BASE set (e.g. https://go.neerly.net, pointing at this server), share links go through
  // /neerly/p/<token>, which gives Messages a preview naming the sender, then forwards to the page.
  const LINK_BASE = (process.env.NEERLY_LINK_BASE || '').replace(/\/$/, '');
  const shareLink = (share, r) => LINK_BASE
    ? `${LINK_BASE}/neerly/p/${share.token}${r ? `?r=${r.view_token}` : ''}`
    : `${shareBase(share)}?share=${share.token}${r ? `&r=${r.view_token}` : ''}`;
  // v1.0.2 — who the app-link files vouch for. The Android fingerprint is the *upload* key, which
  // is what locally installed builds are signed with. Once Play App Signing has re-signed the
  // first upload, Google's own app-signing SHA-256 (Play Console → Test and release → App
  // integrity) has to be added here too, or App Links will not verify for anyone who installs
  // from the Play Store. Set NEERLY_ANDROID_CERTS to a comma-separated list to add it without
  // a code change.
  const IOS_TEAM_ID = process.env.NEERLY_IOS_TEAM_ID || '4KG3KMPA26';
  const IOS_BUNDLE_ID = process.env.NEERLY_IOS_BUNDLE_ID || 'net.neerly.ios';
  const ANDROID_PACKAGE = process.env.NEERLY_ANDROID_PACKAGE || 'net.neerly.app';
  const ANDROID_FINGERPRINTS = (process.env.NEERLY_ANDROID_CERTS
    || 'BF:90:FB:81:67:E7:57:60:1E:4D:8F:94:09:2A:73:E9:FB:F0:AF:6A:A4:41:74:97:54:B1:69:E2:A0:8A:17:47')
    .split(',').map((x) => x.trim().toUpperCase()).filter(Boolean);
  const FROM = process.env.NEERLY_FROM_EMAIL || fromEmail || 'Neerly <onboarding@resend.dev>';
  const PEPPER = process.env.PASSWORD_SALT || '';
  if (!PEPPER) console.warn('[neerly] PASSWORD_SALT not set — add it in Render before real users sign up');

  // ── Schema ────────────────────────────────────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS neerly_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      pw_hash TEXT NOT NULL,
      pw_salt TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen INTEGER
    );
    CREATE TABLE IF NOT EXISTS neerly_sessions (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS neerly_reset_tokens (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      used INTEGER DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS neerly_contacts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner_email TEXT NOT NULL,
      email TEXT NOT NULL,
      nickname TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE(owner_email, email)
    );
    CREATE TABLE IF NOT EXISTS neerly_shares (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT UNIQUE NOT NULL,
      sender_email TEXT NOT NULL,
      sender_name TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      ended_at INTEGER,
      lat REAL, lng REAL, accuracy REAL,
      loc_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS neerly_share_recipients (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      nickname TEXT,
      view_token TEXT UNIQUE NOT NULL,
      emailed INTEGER DEFAULT 0,
      opened_at INTEGER,
      last_ping_at INTEGER,
      UNIQUE(share_id, email)
    );
    CREATE TABLE IF NOT EXISTS neerly_update_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_id INTEGER NOT NULL,
      requester_email TEXT NOT NULL,
      requester_name TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_sessions_email ON neerly_sessions(email);
    CREATE INDEX IF NOT EXISTS idx_neerly_contacts_owner ON neerly_contacts(owner_email);
    CREATE INDEX IF NOT EXISTS idx_neerly_shares_sender ON neerly_shares(sender_email, ended_at);
    CREATE INDEX IF NOT EXISTS idx_neerly_recipients_share ON neerly_share_recipients(share_id);
    -- v0.4: trail points exist only while a share is live (deleted when it ends)
    CREATE TABLE IF NOT EXISTS neerly_share_points (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_id INTEGER NOT NULL,
      lat REAL NOT NULL, lng REAL NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_points_share ON neerly_share_points(share_id, id);
    -- v1.2 §29.4: photos on a share or a meetup. The bytes live on the persistent disk beside the
    -- database, not in it: they are deleted the moment the share or meetup ends, so an unlink is the
    -- whole of it and the database stays small enough to back up.
    CREATE TABLE IF NOT EXISTS neerly_photos (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file TEXT NOT NULL UNIQUE,
      share_id INTEGER, meetup_id INTEGER,
      by_email TEXT NOT NULL,
      by_name TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      reported INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_photos_share ON neerly_photos(share_id, id);
    CREATE INDEX IF NOT EXISTS idx_neerly_photos_meetup ON neerly_photos(meetup_id, id);
    -- v0.4: lifetime totals per user. Numbers only, never coordinates.
    CREATE TABLE IF NOT EXISTS neerly_stats (
      email TEXT PRIMARY KEY,
      shares_sent INTEGER NOT NULL DEFAULT 0,
      minutes_shared REAL NOT NULL DEFAULT 0,
      distance_m REAL NOT NULL DEFAULT 0,
      times_watched INTEGER NOT NULL DEFAULT 0,
      requests_answered INTEGER NOT NULL DEFAULT 0,
      streak_weeks INTEGER NOT NULL DEFAULT 0,
      best_streak INTEGER NOT NULL DEFAULT 0,
      last_week INTEGER
    );
    -- v0.5
    CREATE TABLE IF NOT EXISTS neerly_badges (
      email TEXT NOT NULL,
      badge TEXT NOT NULL,
      earned_at INTEGER NOT NULL,
      seen_at INTEGER,
      PRIMARY KEY (email, badge)
    );
    CREATE TABLE IF NOT EXISTS neerly_share_backs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_share_id INTEGER NOT NULL,
      from_email TEXT NOT NULL,
      new_share_id INTEGER NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_sharebacks ON neerly_share_backs(original_share_id, from_email);
    -- v0.7a: email confirmation links
    CREATE TABLE IF NOT EXISTS neerly_verify_tokens (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_recipients_email ON neerly_share_recipients(email);
    -- v0.7b: one row per device that turned on notifications
    CREATE TABLE IF NOT EXISTS neerly_push_subs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      endpoint TEXT UNIQUE NOT NULL,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_ok_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_push_email ON neerly_push_subs(email);
    -- v0.7b: reactions live only while a share runs (the counts stay on the share for the summary)
    CREATE TABLE IF NOT EXISTS neerly_reactions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      share_id INTEGER NOT NULL,
      emoji TEXT NOT NULL,
      from_name TEXT,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_reactions_share ON neerly_reactions(share_id, id);
    -- v0.7b: quick starts, built by the user. people = the recipients list as the page sends it.
    CREATE TABLE IF NOT EXISTS neerly_presets (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pid TEXT UNIQUE NOT NULL,
      email TEXT NOT NULL,
      name TEXT NOT NULL,
      mode TEXT NOT NULL,
      minutes INTEGER NOT NULL,
      note TEXT,
      show_loc INTEGER NOT NULL DEFAULT 1,
      people TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_presets_email ON neerly_presets(email);
    -- v0.8: the in-app notifications list (what was sent as notifications), kept 7 days
    CREATE TABLE IF NOT EXISTS neerly_inbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      kind TEXT,
      title TEXT NOT NULL,
      body TEXT,
      url TEXT,
      created_at INTEGER NOT NULL,
      read_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_inbox_email ON neerly_inbox(email, id);
    -- v0.7b: small server settings (the push keys)
    CREATE TABLE IF NOT EXISTS neerly_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);
  // v0.4 columns on existing tables (added in place; existing data is kept)
  const addCol = (table, col, def) => {
    if (!db.prepare(`PRAGMA table_info(${table})`).all().some(c => c.name === col)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
  };
  addCol('neerly_users', 'username', 'TEXT');
  addCol('neerly_users', 'avatar', 'TEXT');
  addCol('neerly_shares', 'distance_m', 'REAL NOT NULL DEFAULT 0');
  addCol('neerly_shares', 'link_views', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_update_requests', 'answered_at', 'INTEGER');
  addCol('neerly_users', 'outfit', 'TEXT');          // v0.5: JSON {head, face, neck}
  addCol('neerly_users', 'trail_style', 'TEXT');     // v0.5
  addCol('neerly_users', 'app_icon', 'TEXT');        // v0.5: 'classic' | 'night'
  addCol('neerly_users', 'referred_by', 'TEXT');     // v0.5: sender whose link brought them in
  addCol('neerly_stats', 'share_backs', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_stats', 'night_shares', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_stats', 'early_shares', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_share_recipients', 'hidden', 'INTEGER NOT NULL DEFAULT 0'); // share-back: the address stays private
  addCol('neerly_shares', 'mode', "TEXT NOT NULL DEFAULT 'way'");   // v0.6: 'way' | 'now'
  addCol('neerly_shares', 'note', 'TEXT');                           // v0.6: "Heading to…" or the status
  addCol('neerly_shares', 'show_loc', 'INTEGER NOT NULL DEFAULT 1');  // v0.6: Right now can hide the location
  addCol('neerly_shares', 'weather', 'TEXT');                        // v0.6: JSON, wiped with the location
  addCol('neerly_shares', 'weather_at', 'INTEGER');
  addCol('neerly_users', 'email_verified_at', 'INTEGER');            // v0.7a: set by a confirmation link or a password reset
  addCol('neerly_contacts', 'email_known', 'INTEGER NOT NULL DEFAULT 1'); // v0.7b: 0 = added by @username, address stays private
  addCol('neerly_share_recipients', 'handle', 'TEXT');               // v0.7b: picked by @username: show that, not the address
  addCol('neerly_shares', 'reactions', 'TEXT');                      // v0.7b: JSON counts, e.g. {"❤️":3}
  addCol('neerly_reactions', 'recipient_id', 'INTEGER');            // v0.7b.1: which invited watcher reacted (null: a link viewer)
  // v0.8: destination (wiped with the location), speed for the ETA, arrival, and the late check
  addCol('neerly_shares', 'dest_lat', 'REAL');
  addCol('neerly_shares', 'dest_lng', 'REAL');
  addCol('neerly_shares', 'speed_mps', 'REAL');
  addCol('neerly_shares', 'speed_at', 'INTEGER');
  addCol('neerly_shares', 'battery', 'REAL');
  addCol('neerly_shares', 'near_pushed', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_shares', 'arrived_at', 'INTEGER');
  // v1.1: how the arrival was established -- 'geo' (we watched them reach the pin) or 'self' (they
  // said so). Both end the share and both tell the watchers, but only one of them is something we
  // observed, and a watcher is owed the difference. Older rows have NULL and read as 'geo'.
  addCol('neerly_shares', 'arrived_by', 'TEXT');
  // v1.0.2: when the sender was first seen clearly away from their destination. Arrival only counts
  // once this is set, so a share that starts at its own destination ("I'm at home", with home as the
  // pin) runs the time the sender picked instead of ending on its very first location fix.
  addCol('neerly_shares', 'away_at', 'INTEGER');
  addCol('neerly_shares', 'late_on', 'INTEGER NOT NULL DEFAULT 0');
  addCol('neerly_shares', 'late_due', 'INTEGER');
  addCol('neerly_shares', 'late_grace', 'INTEGER');
  addCol('neerly_shares', 'late_warned_at', 'INTEGER');
  addCol('neerly_shares', 'late_nudged_at', 'INTEGER');
  addCol('neerly_shares', 'eta_at', 'INTEGER');                      // v0.8: the sender's own ETA ("I'll be there in 18 min"), as a time
  // v0.9: meetups, their members, and usage counts (numbers per day only)
  db.exec(`
    CREATE TABLE IF NOT EXISTS neerly_meetups (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      token TEXT NOT NULL UNIQUE,
      host_email TEXT NOT NULL,
      name TEXT NOT NULL,
      place_lat REAL, place_lng REAL, place_name TEXT,
      starts_at INTEGER NOT NULL,
      ends_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      ended_at INTEGER,
      reminded INTEGER NOT NULL DEFAULT 0,
      all_here_at INTEGER,
      tz_offset INTEGER
    );
    CREATE TABLE IF NOT EXISTS neerly_meetup_members (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      meetup_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      joined_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'going',
      share_id INTEGER,
      arrived_at INTEGER,
      msg TEXT, msg_at INTEGER,
      UNIQUE (meetup_id, email)
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_mm_email ON neerly_meetup_members(email);
    -- v0.9.1: invitations (by @username, or a signed-in person who opened the invite link) until they join or decline
    CREATE TABLE IF NOT EXISTS neerly_meetup_invites (
      meetup_id INTEGER NOT NULL,
      email TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (meetup_id, email)
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_mi_email ON neerly_meetup_invites(email);
    CREATE TABLE IF NOT EXISTS neerly_counters (
      day TEXT NOT NULL,
      key TEXT NOT NULL,
      n INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, key)
    );
  `);
  addCol('neerly_shares', 'meetup_id', 'INTEGER');
  addCol('neerly_users', 'map_consent_at', 'INTEGER');               // v1.0: said yes to being shown on a map (asked once; can be taken back)
  // v1.0: the native apps' notification tokens (APNs on iPhone, FCM on Android)
  db.exec(`CREATE TABLE IF NOT EXISTS neerly_native_push (
      token TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      platform TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_ok_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_native_email ON neerly_native_push(email);`);                   // v0.9: a member's share in a meetup
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_neerly_users_username ON neerly_users(username)');
  // v1.0: blocks. Either side of a block can't reach the other: no shares, invites, reactions or meetup views.
  // label is what the blocker saw when they blocked (a name and @username, or an address they already knew).
  db.exec(`CREATE TABLE IF NOT EXISTS neerly_blocks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      blocker_email TEXT NOT NULL,
      blocked_email TEXT NOT NULL,
      label TEXT,
      created_at INTEGER NOT NULL,
      UNIQUE (blocker_email, blocked_email)
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_blocks_blocked ON neerly_blocks(blocked_email);`);
  // v1.0.2: reports. Google Play expects a way to report people or what they write (statuses,
  // place and meetup names, quick messages). Kept quiet in Profile → Privacy & safety, and offered
  // when someone blocks. A report is a message to us; the person reported is never told.
  db.exec(`CREATE TABLE IF NOT EXISTS neerly_reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter_email TEXT NOT NULL,
      target_email TEXT,
      target_label TEXT,
      reason TEXT NOT NULL,
      note TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_reports_at ON neerly_reports(created_at);`);
  // v1.1 — buddy store. A heart from a signed-in person is a real reservation: one row, their own,
  // which they can take back. A heart from a visitor who is not signed in is only a number, counted
  // through count('heart:<buddy>') like every other usage figure, because there is nobody to tie it to.
  db.exec(`CREATE TABLE IF NOT EXISTS neerly_buddy_hearts (
      buddy TEXT NOT NULL,
      email TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (buddy, email)
    );
    CREATE INDEX IF NOT EXISTS idx_neerly_hearts_buddy ON neerly_buddy_hearts(buddy);`);
  console.log('[neerly] tables ready');

  // ── v0.7b Push keys ─────────────────────────────────────────────────────────
  // VAPID keys identify this server to the push services. They're made once and kept in the database,
  // so there's nothing to set up on Render. VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY env vars override them.
  const metaGet = (k) => db.prepare('SELECT value FROM neerly_meta WHERE key = ?').get(k)?.value;
  const metaSet = (k, v) => db.prepare('INSERT INTO neerly_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(k, v);
  let VAPID = process.env.VAPID_PUBLIC_KEY && process.env.VAPID_PRIVATE_KEY
    ? { publicKey: process.env.VAPID_PUBLIC_KEY, privateKey: process.env.VAPID_PRIVATE_KEY } : null;
  if (!VAPID) {
    const saved = metaGet('vapid');
    if (saved) { try { VAPID = JSON.parse(saved); } catch {} }
    if (!VAPID) { VAPID = webpush.generateVAPIDKeys(); metaSet('vapid', JSON.stringify(VAPID)); console.log('[neerly:push] made new push keys'); }
  }
  webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:hello@neerly.net', VAPID.publicKey, VAPID.privateKey);
  const PUSH_LOG = process.env.NEERLY_PUSH_LOG || ''; // tests: every push is also written here, one JSON line each

  // Anonymous viewers (opened the generic link from WhatsApp etc.). In-memory:
  // shareId -> Map(viewerId -> lastPingMs). Losing this on restart is harmless.
  const anonViewers = new Map();
  // shareId -> Set(viewerId) of every link viewer seen during the share (for "times watched").
  const anonSeen = new Map();
  // v0.7b: shareId -> Map(viewerKey -> { last, n }) so one watcher can't flood the sender with reactions.
  const reactLimits = new Map();
  // v0.7b: shareId -> when the sender was last buzzed about a reaction.
  const reactPushedAt = new Map();

  // ── Helpers ───────────────────────────────────────────────────────────────
  const now = () => Date.now();
  const norm = (e) => (e || '').toLowerCase().trim();
  const isEmail = (e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e || '');
  const randToken = (bytes = 24) => crypto.randomBytes(bytes).toString('base64url');
  const clean = (s, max = 60) => String(s ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, max);
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // scrypt with a per-user salt, plus the server-wide PASSWORD_SALT as a pepper.
  // (Stronger than the plain SHA-256 in spec v0.1; same env var, no new dependency.)
  function hashPassword(password, salt) {
    return crypto.scryptSync(password + PEPPER, salt, 64).toString('hex');
  }
  function checkPassword(password, user) {
    const a = Buffer.from(hashPassword(password, user.pw_salt), 'hex');
    const b = Buffer.from(user.pw_hash, 'hex');
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  function json(res, status, obj) {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...obj, serverNow: now() }));
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      let body = '';
      req.on('data', d => {
        body += d;
        if (body.length > MAX_BODY) { reject(new HttpError(413, 'Request too large')); req.destroy(); }
      });
      req.on('end', () => {
        if (!body) return resolve({});
        try { resolve(JSON.parse(body)); } catch { reject(new HttpError(400, 'Invalid JSON')); }
      });
      req.on('error', reject);
    });
  }

  // v1.2 §29.4: photo upload sends the JPEG as the body, so it cannot go through readBody (which
  // parses JSON and caps at MAX_BODY = 32 KB). Its own cap is PHOTO_MAX_BYTES.
  function readRaw(req, max) {
    return new Promise((resolve, reject) => {
      const tooBig = () => {
        // Drain rather than destroy. Destroying the request kills the socket before the 413 can be
        // written, so the client sees a connection reset instead of being told the photo is too
        // large -- which is the difference between a message a person can act on and a mystery.
        req.resume();
        reject(new HttpError(413, 'That photo is too large'));
      };
      const declared = Number(req.headers['content-length'] || 0);
      if (declared > max) return tooBig();   // refuse before reading a byte, when we are told the size
      const chunks = [];
      let n = 0, over = false;
      req.on('data', (d) => {
        if (over) return;                    // already refused; keep draining, keep nothing
        n += d.length;
        if (n > max) {
          over = true;
          tooBig();
          return;
        }
        chunks.push(d);
      });
      req.on('end', () => { if (!over) resolve(Buffer.concat(chunks)); });
      req.on('error', reject);
    });
  }

  class HttpError extends Error {
    constructor(status, message) { super(message); this.status = status; }
  }

  // ── Auth ──────────────────────────────────────────────────────────────────
  const q = {
    // v1.1 buddy store hearts
    heartAdd:    db.prepare('INSERT OR IGNORE INTO neerly_buddy_hearts (buddy, email, created_at) VALUES (?, ?, ?)'),
    heartDrop:   db.prepare('DELETE FROM neerly_buddy_hearts WHERE buddy = ? AND email = ?'),
    heartMine:   db.prepare('SELECT buddy FROM neerly_buddy_hearts WHERE email = ?'),
    heartTotals: db.prepare('SELECT buddy, COUNT(*) AS n FROM neerly_buddy_hearts GROUP BY buddy'),
    userByEmail:   db.prepare('SELECT * FROM neerly_users WHERE email = ?'),
    insertUser:    db.prepare('INSERT INTO neerly_users (email, name, pw_hash, pw_salt, created_at, last_seen, username, avatar, referred_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    setLook:       db.prepare('UPDATE neerly_users SET outfit = ?, trail_style = ?, app_icon = ? WHERE email = ?'),
    friendsJoined: db.prepare('SELECT COUNT(*) n FROM neerly_users WHERE referred_by = ?'),
    badges:        db.prepare('SELECT badge, earned_at, seen_at FROM neerly_badges WHERE email = ? ORDER BY earned_at, rowid'),
    insertBadge:   db.prepare('INSERT OR IGNORE INTO neerly_badges (email, badge, earned_at) VALUES (?, ?, ?)'),
    seeBadges:     db.prepare('UPDATE neerly_badges SET seen_at = ? WHERE email = ? AND seen_at IS NULL'),
    statsNight:    db.prepare('UPDATE neerly_stats SET night_shares = night_shares + 1 WHERE email = ?'),
    statsEarly:    db.prepare('UPDATE neerly_stats SET early_shares = early_shares + 1 WHERE email = ?'),
    statsShareBack:db.prepare('UPDATE neerly_stats SET share_backs = share_backs + 1 WHERE email = ?'),
    lastShareBack: db.prepare('SELECT created_at FROM neerly_share_backs WHERE original_share_id = ? AND from_email = ? ORDER BY created_at DESC LIMIT 1'),
    insertShareBack: db.prepare('INSERT INTO neerly_share_backs (original_share_id, from_email, new_share_id, created_at) VALUES (?, ?, ?, ?)'),
    userByUsername:db.prepare('SELECT email FROM neerly_users WHERE username = ?'),
    usersNoUsername: db.prepare('SELECT email FROM neerly_users WHERE username IS NULL'),
    setUsername:   db.prepare('UPDATE neerly_users SET username = ? WHERE email = ?'),
    setProfile:    db.prepare('UPDATE neerly_users SET name = ?, username = ?, avatar = ? WHERE email = ?'),
    delOtherSessions: db.prepare('DELETE FROM neerly_sessions WHERE email = ? AND token != ?'),
    setPassword:   db.prepare('UPDATE neerly_users SET pw_hash = ?, pw_salt = ? WHERE email = ?'),
    touchUser:     db.prepare('UPDATE neerly_users SET last_seen = ? WHERE email = ?'),
    insertSession: db.prepare('INSERT INTO neerly_sessions (token, email, expires_at) VALUES (?, ?, ?)'),
    session:       db.prepare('SELECT * FROM neerly_sessions WHERE token = ? AND expires_at > ?'),
    delSession:    db.prepare('DELETE FROM neerly_sessions WHERE token = ?'),
    delSessionsFor:db.prepare('DELETE FROM neerly_sessions WHERE email = ?'),
    insertReset:   db.prepare('INSERT INTO neerly_reset_tokens (token, email, expires_at) VALUES (?, ?, ?)'),
    reset:         db.prepare('SELECT * FROM neerly_reset_tokens WHERE token = ? AND used = 0 AND expires_at > ?'),
    useReset:      db.prepare('UPDATE neerly_reset_tokens SET used = 1 WHERE token = ?'),

    // v0.7b: a contact added by @username keeps their address private (email_known = 0); its handle is read live,
    // so a renamed friend shows their new @username.
    contacts:      db.prepare(`SELECT c.id, c.email, c.nickname, c.email_known, u.username AS uname
                               FROM neerly_contacts c LEFT JOIN neerly_users u ON u.email = c.email
                               WHERE c.owner_email = ? ORDER BY COALESCE(c.nickname, CASE WHEN c.email_known THEN c.email ELSE u.username END) COLLATE NOCASE`),
    upsertContact: db.prepare(`INSERT INTO neerly_contacts (owner_email, email, nickname, created_at, email_known) VALUES (?, ?, ?, ?, ?)
                               ON CONFLICT(owner_email, email) DO UPDATE SET nickname = COALESCE(excluded.nickname, nickname), email_known = MAX(email_known, excluded.email_known)`),
    contactByEmail:db.prepare(`SELECT c.id, c.email, c.nickname, c.email_known, u.username AS uname
                               FROM neerly_contacts c LEFT JOIN neerly_users u ON u.email = c.email WHERE c.owner_email = ? AND c.email = ?`),
    contactById:   db.prepare(`SELECT c.id, c.email, c.nickname, c.email_known, u.username AS uname
                               FROM neerly_contacts c LEFT JOIN neerly_users u ON u.email = c.email WHERE c.owner_email = ? AND c.id = ?`),
    delContact:    db.prepare('DELETE FROM neerly_contacts WHERE owner_email = ? AND id = ?'),

    insertShare:   db.prepare('INSERT INTO neerly_shares (token, sender_email, sender_name, started_at, expires_at, lat, lng, accuracy, loc_at, mode, note, show_loc) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    setNote:       db.prepare('UPDATE neerly_shares SET note = ? WHERE id = ?'),
    setWeather:    db.prepare('UPDATE neerly_shares SET weather = ?, weather_at = ? WHERE id = ? AND ended_at IS NULL'),
    shareByToken:  db.prepare('SELECT * FROM neerly_shares WHERE token = ?'),
    activeShareFor:db.prepare('SELECT * FROM neerly_shares WHERE sender_email = ? AND ended_at IS NULL AND expires_at > ? ORDER BY started_at DESC LIMIT 1'),
    endShare:      db.prepare('UPDATE neerly_shares SET ended_at = ?, lat = NULL, lng = NULL, accuracy = NULL, weather = NULL, weather_at = NULL WHERE id = ? AND ended_at IS NULL'),
    // v0.8: the destination pin, speed and battery go with the location; the place's name (the note) stays for the summary
    wipeShareLoc:  db.prepare('UPDATE neerly_shares SET lat = NULL, lng = NULL, accuracy = NULL, weather = NULL, weather_at = NULL, dest_lat = NULL, dest_lng = NULL, speed_mps = NULL, speed_at = NULL, battery = NULL, away_at = NULL WHERE id = ?'),
    setDest:       db.prepare('UPDATE neerly_shares SET dest_lat = ?, dest_lng = ?, note = ?, near_pushed = 0 WHERE id = ?'),
    setEtaAt:      db.prepare('UPDATE neerly_shares SET eta_at = ?, near_pushed = 0 WHERE id = ?'),
    lateDueToEta:  db.prepare('UPDATE neerly_shares SET late_due = ?, late_warned_at = NULL, late_nudged_at = NULL WHERE id = ? AND late_on = 1'),
    nearByEta:     db.prepare('SELECT * FROM neerly_shares WHERE eta_at IS NOT NULL AND ended_at IS NULL AND near_pushed = 0 AND eta_at <= ? AND started_at <= ?'),
    setSpeed:      db.prepare('UPDATE neerly_shares SET speed_mps = ?, speed_at = ? WHERE id = ?'),
    setBattery:    db.prepare('UPDATE neerly_shares SET battery = ? WHERE id = ?'),
    setNearPushed: db.prepare('UPDATE neerly_shares SET near_pushed = 1 WHERE id = ?'),
    setArrived:    db.prepare('UPDATE neerly_shares SET arrived_at = ?, arrived_by = ? WHERE id = ?'),
    setAway:       db.prepare('UPDATE neerly_shares SET away_at = ? WHERE id = ?'),  // v1.0.2: arms arrival
    setLate:       db.prepare('UPDATE neerly_shares SET late_on = ?, late_due = ?, late_grace = ?, late_warned_at = NULL, late_nudged_at = NULL WHERE id = ?'),
    extendLate:    db.prepare('UPDATE neerly_shares SET late_due = ?, late_warned_at = NULL, late_nudged_at = NULL WHERE id = ?'),
    lateOpen:      db.prepare('SELECT * FROM neerly_shares WHERE late_on = 1 AND ended_at IS NULL AND late_nudged_at IS NULL AND late_due <= ?'),
    setLateWarned: db.prepare('UPDATE neerly_shares SET late_warned_at = ? WHERE id = ?'),
    setLateNudged: db.prepare('UPDATE neerly_shares SET late_nudged_at = ? WHERE id = ?'),
    inboxAdd:      db.prepare('INSERT INTO neerly_inbox (email, kind, title, body, url, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    inbox:         db.prepare(`SELECT * FROM neerly_inbox WHERE email = ? ORDER BY id DESC LIMIT ${INBOX_MAX}`),
    inboxUnread:   db.prepare('SELECT COUNT(*) n FROM neerly_inbox WHERE email = ? AND read_at IS NULL'),
    inboxRead:     db.prepare('UPDATE neerly_inbox SET read_at = ? WHERE email = ? AND read_at IS NULL'),
    inboxClear:    db.prepare('DELETE FROM neerly_inbox WHERE email = ?'),
    inboxPurge:    db.prepare('DELETE FROM neerly_inbox WHERE created_at < ?'),
    openSharesFor: db.prepare('SELECT * FROM neerly_shares WHERE sender_email = ? AND ended_at IS NULL'),
    expiredOpen:   db.prepare('SELECT * FROM neerly_shares WHERE ended_at IS NULL AND expires_at <= ?'),
    shareById:     db.prepare('SELECT * FROM neerly_shares WHERE id = ?'),
    addShareDist:  db.prepare('UPDATE neerly_shares SET distance_m = distance_m + ? WHERE id = ?'),
    incLinkViews:  db.prepare('UPDATE neerly_shares SET link_views = link_views + 1 WHERE id = ?'),

    insertPoint:   db.prepare('INSERT INTO neerly_share_points (share_id, lat, lng, at) VALUES (?, ?, ?, ?)'),
    lastPoint:     db.prepare('SELECT lat, lng, at FROM neerly_share_points WHERE share_id = ? ORDER BY id DESC LIMIT 1'),
    countPoints:   db.prepare('SELECT COUNT(*) n FROM neerly_share_points WHERE share_id = ?'),
    pointsFrom:    db.prepare('SELECT lat, lng FROM neerly_share_points WHERE share_id = ? ORDER BY id LIMIT -1 OFFSET ?'),
    delPoints:     db.prepare('DELETE FROM neerly_share_points WHERE share_id = ?'),

    ensureStats:   db.prepare('INSERT OR IGNORE INTO neerly_stats (email) VALUES (?)'),
    stats:         db.prepare('SELECT * FROM neerly_stats WHERE email = ?'),
    statsEnd:      db.prepare('UPDATE neerly_stats SET minutes_shared = minutes_shared + ?, distance_m = distance_m + ? WHERE email = ?'),
    statsShare:    db.prepare('UPDATE neerly_stats SET shares_sent = shares_sent + 1, streak_weeks = ?, best_streak = MAX(best_streak, ?), last_week = ? WHERE email = ?'),
    statsWatched:  db.prepare('UPDATE neerly_stats SET times_watched = times_watched + 1 WHERE email = ?'),
    statsWatchedN: db.prepare('SELECT times_watched n FROM neerly_stats WHERE email = ?'),
    // v1.2 §29.4
    photoAdd:      db.prepare('INSERT INTO neerly_photos (file, share_id, meetup_id, by_email, by_name, bytes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    photoById:     db.prepare('SELECT * FROM neerly_photos WHERE id = ?'),
    photosOfShare: db.prepare('SELECT * FROM neerly_photos WHERE share_id = ? ORDER BY id'),
    photosOfMeet:  db.prepare('SELECT * FROM neerly_photos WHERE meetup_id = ? ORDER BY id'),
    photoNShare:   db.prepare('SELECT COUNT(*) n FROM neerly_photos WHERE share_id = ?'),
    photoNMeet:    db.prepare('SELECT COUNT(*) n FROM neerly_photos WHERE meetup_id = ?'),
    photoDel:      db.prepare('DELETE FROM neerly_photos WHERE id = ?'),
    photoReport:   db.prepare('UPDATE neerly_photos SET reported = reported + 1 WHERE id = ?'),
    photoFilesSh:  db.prepare('SELECT file FROM neerly_photos WHERE share_id = ?'),
    photoFilesMt:  db.prepare('SELECT file FROM neerly_photos WHERE meetup_id = ?'),
    photoDelShare: db.prepare('DELETE FROM neerly_photos WHERE share_id = ?'),
    photoDelMeet:  db.prepare('DELETE FROM neerly_photos WHERE meetup_id = ?'),
    statsAnswered: db.prepare('UPDATE neerly_stats SET requests_answered = requests_answered + ? WHERE email = ?'),
    peopleCount:   db.prepare('SELECT COUNT(DISTINCT r.email) n FROM neerly_share_recipients r JOIN neerly_shares s ON s.id = r.share_id WHERE s.sender_email = ?'),
    answerRequests:db.prepare(`UPDATE neerly_update_requests SET answered_at = ? WHERE answered_at IS NULL AND created_at > ?
                               AND share_id IN (SELECT id FROM neerly_shares WHERE sender_email = ?)`),
    setLocation:   db.prepare('UPDATE neerly_shares SET lat = ?, lng = ?, accuracy = ?, loc_at = ? WHERE id = ?'),
    extendShare:   db.prepare('UPDATE neerly_shares SET expires_at = ? WHERE id = ?'),

    insertRecipient: db.prepare('INSERT OR IGNORE INTO neerly_share_recipients (share_id, email, nickname, view_token, hidden, handle) VALUES (?, ?, ?, ?, ?, ?)'),
    recipients:    db.prepare('SELECT * FROM neerly_share_recipients WHERE share_id = ? ORDER BY id'),
    recipientByView: db.prepare('SELECT * FROM neerly_share_recipients WHERE share_id = ? AND view_token = ?'),
    recipientByEmail: db.prepare('SELECT * FROM neerly_share_recipients WHERE share_id = ? AND email = ?'),
    markEmailed:   db.prepare('UPDATE neerly_share_recipients SET emailed = 1 WHERE id = ?'),
    pingRecipient: db.prepare('UPDATE neerly_share_recipients SET opened_at = COALESCE(opened_at, ?), last_ping_at = ? WHERE id = ?'),

    lastRequest:   db.prepare('SELECT created_at FROM neerly_update_requests WHERE share_id = ? AND requester_email = ? ORDER BY created_at DESC LIMIT 1'),
    insertRequest: db.prepare('INSERT INTO neerly_update_requests (share_id, requester_email, requester_name, created_at) VALUES (?, ?, ?, ?)'),

    // v0.7a — Watching: live shares sent to this address (one per sender: a sender has one live share at a time)
    watchingFor:   db.prepare(`SELECT s.*, r.id AS rid, r.view_token AS r_view, r.opened_at AS r_opened, r.email AS r_email, r.nickname AS r_nick, r.handle AS r_handle, r.hidden AS r_hidden
                               FROM neerly_share_recipients r JOIN neerly_shares s ON s.id = r.share_id
                               WHERE r.email = ? AND s.ended_at IS NULL AND s.expires_at > ? AND s.sender_email != ?
                               ORDER BY s.started_at DESC`),
    setVerified:   db.prepare('UPDATE neerly_users SET email_verified_at = COALESCE(email_verified_at, ?) WHERE email = ?'),
    insertVerify:  db.prepare('INSERT INTO neerly_verify_tokens (token, email, created_at, expires_at) VALUES (?, ?, ?, ?)'),
    lastVerify:    db.prepare('SELECT created_at FROM neerly_verify_tokens WHERE email = ? ORDER BY created_at DESC LIMIT 1'),
    verifyToken:   db.prepare('SELECT * FROM neerly_verify_tokens WHERE token = ? AND expires_at > ?'),
    delVerifyFor:  db.prepare('DELETE FROM neerly_verify_tokens WHERE email = ?'),
    purgeVerify:   db.prepare('DELETE FROM neerly_verify_tokens WHERE expires_at < ?'),

    // v0.7b — push, reactions, quick starts
    pushSubsFor:   db.prepare('SELECT * FROM neerly_push_subs WHERE email = ? ORDER BY id'),
    upsertPushSub: db.prepare(`INSERT INTO neerly_push_subs (email, endpoint, p256dh, auth, created_at) VALUES (?, ?, ?, ?, ?)
                               ON CONFLICT(endpoint) DO UPDATE SET email = excluded.email, p256dh = excluded.p256dh, auth = excluded.auth, created_at = excluded.created_at`),
    delPushSub:    db.prepare('DELETE FROM neerly_push_subs WHERE endpoint = ?'),
    delPushSubMine:db.prepare('DELETE FROM neerly_push_subs WHERE endpoint = ? AND email = ?'),
    pushOk:        db.prepare('UPDATE neerly_push_subs SET last_ok_at = ? WHERE endpoint = ?'),
    insertReaction:db.prepare('INSERT INTO neerly_reactions (share_id, emoji, from_name, at, recipient_id) VALUES (?, ?, ?, ?, ?)'),
    reactionsByWho:db.prepare('SELECT recipient_id, from_name, emoji, COUNT(*) n FROM neerly_reactions WHERE share_id = ? GROUP BY recipient_id, from_name, emoji'),
    reactionsSince:db.prepare('SELECT id, emoji, from_name, at FROM neerly_reactions WHERE share_id = ? AND id > ? ORDER BY id DESC LIMIT 20'),
    lastReactionId:db.prepare('SELECT MAX(id) n FROM neerly_reactions WHERE share_id = ?'),
    delReactions:  db.prepare('DELETE FROM neerly_reactions WHERE share_id = ?'),
    setReactions:  db.prepare('UPDATE neerly_shares SET reactions = ? WHERE id = ?'),
    presets:       db.prepare('SELECT * FROM neerly_presets WHERE email = ? ORDER BY id'),
    presetByPid:   db.prepare('SELECT * FROM neerly_presets WHERE pid = ? AND email = ?'),
    insertPreset:  db.prepare('INSERT INTO neerly_presets (pid, email, name, mode, minutes, note, show_loc, people, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    updatePreset:  db.prepare('UPDATE neerly_presets SET name = ?, mode = ?, minutes = ?, note = ?, show_loc = ?, people = ? WHERE pid = ? AND email = ?'),
    delPreset:     db.prepare('DELETE FROM neerly_presets WHERE pid = ? AND email = ?'),

    purgeSessions: db.prepare('DELETE FROM neerly_sessions WHERE expires_at < ?'),
    purgeResets:   db.prepare('DELETE FROM neerly_reset_tokens WHERE expires_at < ? OR used = 1'),
  };

  // v1.0: native app notification tokens
  const nativeFor = db.prepare('SELECT * FROM neerly_native_push WHERE email = ? ORDER BY created_at');
  const nativeUpsert = db.prepare('INSERT INTO neerly_native_push (token, email, platform, created_at) VALUES (?, ?, ?, ?) ON CONFLICT(token) DO UPDATE SET email = excluded.email, platform = excluded.platform, created_at = excluded.created_at');
  const nativeDel = db.prepare('DELETE FROM neerly_native_push WHERE token = ?');
  const nativeDelMine = db.prepare('DELETE FROM neerly_native_push WHERE token = ? AND email = ?');
  const nativeOk = db.prepare('UPDATE neerly_native_push SET last_ok_at = ? WHERE token = ?');

  // Account deletion: everything tied to the user goes.
  const deleteAccount = db.transaction((email) => {
    const ids = db.prepare('SELECT id FROM neerly_shares WHERE sender_email = ?').all(email).map(r => r.id);
    for (const id of ids) {
      db.prepare('DELETE FROM neerly_share_points WHERE share_id = ?').run(id);
      db.prepare('DELETE FROM neerly_share_recipients WHERE share_id = ?').run(id);
      db.prepare('DELETE FROM neerly_update_requests WHERE share_id = ?').run(id);
      q.delReactions.run(id);
      anonViewers.delete(id); anonSeen.delete(id); reactLimits.delete(id);
    }
    db.prepare('DELETE FROM neerly_push_subs WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_native_push WHERE email = ?').run(email); // v1.0
    db.prepare('DELETE FROM neerly_presets WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_inbox WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_shares WHERE sender_email = ?').run(email);
    db.prepare('DELETE FROM neerly_update_requests WHERE requester_email = ?').run(email);
    db.prepare('DELETE FROM neerly_contacts WHERE owner_email = ?').run(email);
    db.prepare('DELETE FROM neerly_sessions WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_reset_tokens WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_verify_tokens WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_stats WHERE email = ?').run(email);
    db.prepare('DELETE FROM neerly_badges WHERE email = ?').run(email);
    deleteMeetupsOf(email);                                              // v0.9
    db.prepare('DELETE FROM neerly_blocks WHERE blocker_email = ? OR blocked_email = ?').run(email, email); // v1.0
    db.prepare('DELETE FROM neerly_share_backs WHERE from_email = ?').run(email);
    db.prepare('UPDATE neerly_users SET referred_by = NULL WHERE referred_by = ?').run(email);
    db.prepare('DELETE FROM neerly_users WHERE email = ?').run(email);
  });

  // ── Usernames ───────────────────────────────────────────────────────────────
  // 3–20 chars: a–z, 0–9, dot, underscore. Stored lowercase; unique regardless of case.
  const normUsername = (u) => String(u ?? '').trim().replace(/^@/, '').toLowerCase();
  function usernameProblem(u) {
    if (!u) return 'Pick a username';
    if (u.length < 3) return 'Usernames need at least 3 characters';
    if (u.length > 20) return 'Usernames can be up to 20 characters';
    if (!/^[a-z0-9._]+$/.test(u)) return 'Use letters, numbers, dots or underscores';
    if (/^[._]|[._]$/.test(u)) return 'Can’t start or end with a dot or underscore';
    if (/[._]{2}/.test(u)) return 'No two dots or underscores in a row';
    if (RESERVED_USERNAMES.has(u)) return 'That one’s reserved';
    return null;
  }
  function usernameTaken(u, exceptEmail) {
    const row = q.userByUsername.get(u);
    return !!row && row.email !== exceptEmail;
  }
  function usernameBase(s) {
    let b = String(s || '').toLowerCase().replace(/\+.*$/, '').replace(/[^a-z0-9._]/g, '')
      .replace(/[._]{2,}/g, '.').replace(/^[._]+|[._]+$/g, '').slice(0, 16).replace(/[._]+$/, '');
    if (b.length < 3) b = b + crypto.randomInt(100, 1000); // short names get digits (not "buddy", which is the map character)
    if (RESERVED_USERNAMES.has(b)) b += '1';
    return b;
  }
  // First free name built from `seed` (an email or a wanted username): joy → joy, joy2, joy3…
  function suggestUsername(seed, exceptEmail) {
    const base = usernameBase(String(seed).includes('@') ? String(seed).split('@')[0] : seed);
    for (let i = 1; i < 60; i++) {
      const cand = i === 1 ? base : i < 20 ? `${base}${i}` : `${base.slice(0, 14)}${crypto.randomInt(100, 1000)}`;
      if (!usernameProblem(cand) && !usernameTaken(cand, exceptEmail)) return cand;
    }
    return `neerly${crypto.randomInt(100000, 1000000)}`;
  }
  // Accounts from before v0.4 get a username from their email.
  for (const { email } of q.usersNoUsername.all()) q.setUsername.run(suggestUsername(email, email), email);

  // ── Stats ───────────────────────────────────────────────────────────────────
  const weekIndex = (t) => Math.floor((t - 4 * 86400000) / WEEK_MS); // weeks start Monday 00:00 UTC
  function statsFor(email) {
    q.ensureStats.run(email);
    const s = q.stats.get(email);
    const w = weekIndex(now());
    const alive = s.last_week != null && s.last_week >= w - 1; // streak survives until a full week is missed
    return {
      shares: s.shares_sent,
      minutesShared: Math.round(s.minutes_shared),
      distanceM: Math.round(s.distance_m),
      people: q.peopleCount.get(email).n,
      timesWatched: s.times_watched,
      requestsAnswered: s.requests_answered,
      streakWeeks: alive ? s.streak_weeks : 0,
      bestStreak: s.best_streak,
      shareBacks: s.share_backs,
      friendsJoined: q.friendsJoined.get(email).n,
      nightShares: s.night_shares,
      earlyShares: s.early_shares,
    };
  }

  // ── Badges + rewards ────────────────────────────────────────────────────────
  // Awards any badge whose test now passes. Returns the ids newly earned.
  function checkBadges(email) {
    if (!q.userByEmail.get(email)) return [];
    const st = statsFor(email);
    const have = new Set(q.badges.all(email).map(b => b.badge));
    const fresh = [];
    const t = now();
    for (const b of BADGES) if (!have.has(b.id) && b.test(st)) { q.insertBadge.run(email, b.id, t); fresh.push(b.id); }
    if (fresh.length) console.log(`[neerly:badge] ${email} earned ${fresh.join(', ')}`);
    return fresh;
  }
  function unlockedFor(email) {
    const out = { head: [], face: [], neck: [], trail: [DEFAULT_TRAIL], icon: ['classic'] };
    const earned = new Set(q.badges.all(email).map(b => b.badge));
    for (const b of BADGES) if (earned.has(b.id)) out[b.reward.kind].push(b.reward.id);
    return out;
  }
  function badgeView(email) {
    return {
      earned: q.badges.all(email).map(b => ({ id: b.badge, earnedAt: b.earned_at, seen: !!b.seen_at, reward: BADGES.find(x => x.id === b.badge)?.reward || null })),
      total: BADGES.length, // the rest stay a surprise: the client shows only how many are left
    };
  }
  function parseOutfit(json) { try { const o = JSON.parse(json || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } }
  // The look other people see: only items the user has actually unlocked.
  function lookFor(u) {
    if (!u) return { outfit: {}, trail: DEFAULT_TRAIL };
    const un = unlockedFor(u.email);
    const o = parseOutfit(u.outfit), outfit = {};
    for (const slot of OUTFIT_SLOTS) if (o[slot] && un[slot].includes(o[slot])) outfit[slot] = o[slot];
    return { outfit, trail: un.trail.includes(u.trail_style) ? u.trail_style : DEFAULT_TRAIL };
  }
  // The funnel's 'opened' step. The watcher's own client is not the sender's, so this step is
  // deliberately counted without one: it says a link was opened, not what opened it.
  function firstOpen(email) {
    try { if ((q.statsWatchedN.get(email)?.n || 0) === 0) funnel('opened'); } catch {}
  }
  function countShareStart(email, t, tzOffsetMin, shareClient) {
    q.ensureStats.run(email);
    // Night Owl / Early Bird use the sender's own clock (the browser sends its UTC offset in minutes).
    if (Number.isFinite(tzOffsetMin) && Math.abs(tzOffsetMin) <= 14 * 60) {
      const hour = new Date(t - tzOffsetMin * 60000).getUTCHours();
      if (hour >= 22 || hour < 4) q.statsNight.run(email);
      else if (hour >= 5 && hour < 7) q.statsEarly.run(email);
    }
    const s = q.stats.get(email);
    // The funnel's two share steps, taken from the database rather than the page: a first share,
    // and a second one. "Came back and did it again" is the step that says whether Neerly stuck.
    if (s.shares_sent === 0) funnel('share', shareClient);
    else if (s.shares_sent === 1) funnel('again', shareClient);
    const w = weekIndex(t);
    let streak = s.streak_weeks;
    if (s.last_week === w) { /* already counted this week */ }
    else if (s.last_week === w - 1) streak += 1;
    else streak = 1;
    q.statsShare.run(streak, streak, w, email);
    const answered = q.answerRequests.run(t, t - REQUEST_ANSWER_MS, email).changes;
    if (answered) q.statsAnswered.run(answered, email);
  }

  // Ends a share once: wipes its location and trail, adds its minutes and distance to the lifetime totals.
  // ── Photos (v1.2 §29.4) ──────────────────────────────────────────────────
  // Beside the database on the persistent disk (Render: DB_PATH=/var/data/orbyt.db -> /var/data/photos).
  const PHOTO_DIR = process.env.NEERLY_PHOTO_DIR
    || path.join(path.dirname(process.env.DB_PATH || 'orbyt.db'), 'photos');
  try { fs.mkdirSync(PHOTO_DIR, { recursive: true }); }
  catch (e) { console.warn('[neerly:photos] cannot create', PHOTO_DIR, e.message); }
  const photoFile = (f) => path.join(PHOTO_DIR, path.basename(f)); // basename: never trust a stored name

  // The spec says GPS and EXIF are stripped. The client re-encodes through a canvas, which drops all
  // metadata on its own — but a client is not a guarantee, so the bytes are stripped again here.
  // Everything between the markers is kept; APP1..APP15 (EXIF, XMP, IPTC, the GPS block) and the
  // comment marker are dropped. Returns null for anything that is not a JPEG, which is a rejection.
  function stripJpegMeta(buf) {
    if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
    const out = [buf.subarray(0, 2)];
    let i = 2;
    while (i < buf.length - 1) {
      if (buf[i] !== 0xFF) return null;                       // not where a marker should be
      const m = buf[i + 1];
      if (m === 0xFF) { i++; continue; }                      // fill byte
      if (m >= 0xD0 && m <= 0xD9) { i += 2; continue; }        // standalone markers carry no length
      if (m === 0xDA) { out.push(buf.subarray(i)); break; }    // start of scan: the rest is image data
      if (i + 4 > buf.length) return null;
      const len = buf.readUInt16BE(i + 2);
      if (len < 2 || i + 2 + len > buf.length) return null;
      if (!((m >= 0xE1 && m <= 0xEF) || m === 0xFE)) out.push(buf.subarray(i, i + 2 + len));
      i += 2 + len;
    }
    return Buffer.concat(out);
  }

  function dropPhotoFiles(rows) {
    for (const r of rows) { try { fs.unlinkSync(photoFile(r.file)); } catch {} }
  }
  // Photos are part of the moment, so they end with it.
  function deleteSharePhotos(shareId) {
    const rows = q.photoFilesSh.all(shareId);
    if (!rows.length) return 0;
    dropPhotoFiles(rows);
    q.photoDelShare.run(shareId);
    return rows.length;
  }
  function deleteMeetupPhotos(meetupId) {
    const rows = q.photoFilesMt.all(meetupId);
    if (!rows.length) return 0;
    dropPhotoFiles(rows);
    q.photoDelMeet.run(meetupId);
    return rows.length;
  }

  // What a client is told about a photo. Never the email, never the file name on disk.
  const photoView = (r) => ({ id: r.id, by: r.by_name, at: r.created_at, bytes: r.bytes });
  const photoList = (rows) => rows.map(photoView);

  function finalizeShare(share, endedAt) {
    db.transaction(() => {
      const changed = q.endShare.run(endedAt, share.id).changes;
      q.wipeShareLoc.run(share.id);
      q.delPoints.run(share.id);
      q.delReactions.run(share.id); // v0.7b: who reacted goes; the counts stay for the summary card
      if (changed) {
        const fresh = q.shareById.get(share.id);
        q.ensureStats.run(fresh.sender_email);
        q.statsEnd.run(Math.max(0, endedAt - fresh.started_at) / 60000, fresh.distance_m || 0, fresh.sender_email);
      }
    })();
    checkBadges(share.sender_email);
    const gone = deleteSharePhotos(share.id); // v1.2 §29.4: the photos end with the share
    if (gone) console.log(`[neerly:photos] deleted ${gone} photo(s) with share ${share.token}`);
    anonViewers.delete(share.id);
    anonSeen.delete(share.id);
    reactLimits.delete(share.id);
    reactPushedAt.delete(share.id);
  }

  // ── Trail ───────────────────────────────────────────────────────────────────
  function meters(a, b) {
    const R = 6371000, rad = Math.PI / 180;
    const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.asin(Math.sqrt(h));
  }
  function addTrailPoint(shareId, lat, lng, accuracy, t) {
    if (accuracy != null && accuracy > TRAIL_MAX_ACCURACY) return;
    const last = q.lastPoint.get(shareId);
    if (!last) { q.insertPoint.run(shareId, lat, lng, t); return; }
    const d = meters(last, { lat, lng });
    if (d < Math.max(TRAIL_MIN_STEP, Math.min(accuracy ?? 20, 40))) return;
    const secs = (t - last.at) / 1000;
    if (secs > 0 && d / secs > TRAIL_MAX_SPEED) return;
    if (q.countPoints.get(shareId).n >= TRAIL_MAX_POINTS) return;
    q.insertPoint.run(shareId, lat, lng, t);
    q.addShareDist.run(d, shareId);
  }
  const r6 = (n) => Math.round(n * 1e6) / 1e6;
  function trailSlice(shareId, from) {
    const off = Math.max(0, Math.floor(Number(from) || 0));
    const pts = q.pointsFrom.all(shareId, off).map(p => [r6(p.lat), r6(p.lng)]);
    return { trail: pts, trailFrom: off, trailCount: off + pts.length };
  }
  function shareSummary(share) {
    const rs = q.recipients.all(share.id);
    return {
      minutes: Math.max(0, Math.round(((share.ended_at || now()) - share.started_at) / 60000)),
      distanceM: Math.round(share.distance_m || 0),
      watchedBy: rs.filter(r => r.opened_at).map(recipLabel),
      linkViewers: share.link_views || 0,
      reactions: reactionCounts(share),
    };
  }
  function reactionCounts(share) { try { const o = JSON.parse(share.reactions || '{}'); return o && typeof o === 'object' ? o : {}; } catch { return {}; } }

  // ── v0.6 Weather ────────────────────────────────────────────────────────────
  // WMO weather codes → a few conditions the buddy can dress for.
  function weatherKind(code) {
    if ([95, 96, 99].includes(code)) return 'storm';
    if ((code >= 71 && code <= 77) || code === 85 || code === 86) return 'snow';
    if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return 'rain';
    if (code === 45 || code === 48) return 'fog';
    if (code === 2 || code === 3) return 'cloud';
    return 'clear';
  }
  const weatherInFlight = new Set();
  // Fire-and-forget: refreshes the share's weather if it's stale. Never blocks a response.
  function refreshWeather(share) {
    if (!share || share.lat == null || !isActive(share) || weatherInFlight.has(share.id)) return;
    const lat = Math.round(share.lat * 100) / 100, lng = Math.round(share.lng * 100) / 100;
    if (share.weather_at && now() - share.weather_at < WEATHER_TTL) {
      // Fresh enough, unless they've moved a few km since (a train or a drive).
      let at = null; try { at = JSON.parse(share.weather || 'null'); } catch {}
      if (!at || at.lat == null || Math.abs(at.lat - lat) + Math.abs(at.lng - lng) < 0.05) return;
    }
    weatherInFlight.add(share.id);
    const url = `${WEATHER_API}?latitude=${lat}&longitude=${lng}&current=temperature_2m,weather_code,is_day&timezone=auto`;
    const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 6000);
    fetch(url, { signal: ctl.signal })
      .then(r => r.ok ? r.json() : null)
      .then(d => {
        const c = d?.current; if (!c || !Number.isFinite(c.temperature_2m)) return;
        const w = { kind: weatherKind(Number(c.weather_code)), tempC: Math.round(c.temperature_2m), isDay: c.is_day !== 0, lat, lng };
        q.setWeather.run(JSON.stringify(w), now(), share.id);
      })
      .catch(() => {})
      .finally(() => { clearTimeout(to); weatherInFlight.delete(share.id); });
  }
  function weatherOf(share) {
    if (!isActive(share) || share.lat == null || !share.weather) return null;
    try { const w = JSON.parse(share.weather); return { kind: w.kind, tempC: w.tempC, isDay: w.isDay }; } catch { return null; }
  }

  function newSession(email) {
    const token = randToken(32);
    q.insertSession.run(token, email, now() + SESSION_MS);
    return token;
  }

  function publicUser(u) {
    const look = lookFor(u);
    return { email: u.email, name: u.name, username: u.username, avatar: u.avatar || null, outfit: look.outfit, trailStyle: look.trail, appIcon: u.app_icon === 'night' && unlockedFor(u.email).icon.includes('night') ? 'night' : 'classic',
      emailVerified: !!u.email_verified_at, mapConsent: !!u.map_consent_at };
  }

  // Returns the signed-in user or null. Bearer token in Authorization header.
  function authUser(req) {
    const h = req.headers['authorization'] || '';
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    const s = q.session.get(m[1].trim(), now());
    if (!s) return null;
    const u = q.userByEmail.get(s.email);
    if (u) q.touchUser.run(now(), u.email);
    return u || null;
  }
  function requireUser(req) {
    const u = authUser(req);
    if (!u) throw new HttpError(401, 'Please sign in again');
    return u;
  }

  // ── Email ─────────────────────────────────────────────────────────────────
  async function sendEmail(to, subject, html, logLine) {
    console.log(`[neerly:email] → ${to} | ${subject}${logLine ? ' | ' + logLine : ''}`);
    if (!resend) return false;
    try {
      const { data, error } = await resend.emails.send({ from: FROM, to, subject, html });
      if (error) { console.error(`[neerly:email] Resend rejected send to ${to}:`, error.name, '-', error.message); return false; }
      console.log(`[neerly:email] sent to ${to} (id: ${data?.id})`);
      return true;
    } catch (e) {
      console.error('[neerly:email] send threw:', e.message);
      return false;
    }
  }

  function emailShell(inner) {
    return `<div style="font-family:system-ui,-apple-system,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;color:#2a1a12">
      <div style="font-size:22px;font-weight:700;color:#e85d26;margin-bottom:24px">Neerly</div>
      ${inner}
      <p style="color:#9a8a80;font-size:12px;margin-top:32px">Neerly only shares a location while a share is running. When it ends, it's gone.</p>
    </div>`;
  }
  function button(href, label) {
    return `<a href="${href}" style="display:inline-block;background:#e85d26;color:#fff;font-weight:600;font-size:16px;padding:14px 28px;border-radius:999px;text-decoration:none">${label}</a>`;
  }
  const durationLabel = (ms) => {
    const m = Math.round(ms / 60000);
    return m >= 60 && m % 60 === 0 ? `${m / 60} hour${m === 60 ? '' : 's'}` : m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m} min`;
  };

  // v1.0: "the little fox": each buddy says its own name (same phrases as the page; a few get a fuller one)
  const BUDDY_PHRASE = { suitm: 'exec in the suit', suitf: 'boss in the blazer' };
  const buddyKind = (email) => { const id = q.userByEmail.get(email)?.avatar; return BUDDY_PHRASE[id] || (BUDDIES[id]?.name || 'buddy').toLowerCase(); };
  function shareEmail(share, recipient, isShareBack) {
    const link = shareLink(share, recipient);
    const t = shareTitle(share, isShareBack);
    const html = emailShell(`
      <p style="font-size:20px;font-weight:600;margin:0 0 8px">${esc(t)} 🧡</p>
      <p style="color:#6b5a50;margin:0 0 24px">${share.mode === 'now'
        ? `Live for the next ${durationLabel(share.expires_at - share.started_at)} — tap to see${share.show_loc ? ' where they are' : ''}. No app or account needed.`
        : `Sharing live for the next ${durationLabel(share.expires_at - share.started_at)} — tap to watch. No app or account needed.`}</p>
      ${share.show_loc ? `<p style="color:#6b5a50;margin:-12px 0 24px">On the map, ${esc(share.sender_name)} is the little ${esc(buddyKind(share.sender_email))}: their Neerly buddy, a character that stands for them and walks their route.</p>` : ''}
      ${button(link, share.mode === 'now' ? 'See it live →' : 'Watch live →')}`);
    const subject = t;
    return sendEmail(recipient.email, subject, html, link);
  }

  // One line that says what this share is: used for email subjects and headlines.
  function shareTitle(share, isShareBack) {
    const n = share.sender_name;
    if (share.mode === 'now') {
      if (isShareBack) return share.note ? `${n} shared back: ${share.note}` : `${n} shared back where they are`;
      return share.note ? `${n}: ${share.note}` : share.show_loc ? `${n} shared where they are` : `${n} shared what they're up to`;
    }
    if (isShareBack) return `${n} shared their location back`;
    return share.note ? `${n} is on the way to ${share.note}` : `${n} is on the way`;
  }

  function requestEmail(share, requesterName) {
    const html = emailShell(`
      <p style="font-size:20px;font-weight:600;margin:0 0 8px">${esc(requesterName)} wants to know where you are</p>
      <p style="color:#6b5a50;margin:0 0 24px">Your last share has ended. Open Neerly if you'd like to share again — it's entirely up to you.</p>
      ${button(PAGE_URL, 'Open Neerly →')}`);
    return sendEmail(share.sender_email, `${requesterName} wants to know where you are`, html, PAGE_URL);
  }

  function resetEmail(email, token) {
    const link = `${PAGE_URL}?reset=${token}`;
    const html = emailShell(`
      <p style="font-size:20px;font-weight:600;margin:0 0 8px">Reset your password</p>
      <p style="color:#6b5a50;margin:0 0 24px">Tap below to choose a new password. This link works once and expires in 15 minutes.</p>
      ${button(link, 'Set a new password →')}
      <p style="color:#9a8a80;font-size:13px;margin-top:24px">Didn't ask for this? You can ignore it.</p>`);
    return sendEmail(email, 'Reset your Neerly password', html, link);
  }

  // v0.7a — "confirm your email": the Watching map only lists shares for a confirmed address.
  function verifyEmail(email, token) {
    const link = `${PAGE_URL}?verify=${token}`;
    const html = emailShell(`
      <p style="font-size:20px;font-weight:600;margin:0 0 8px">Confirm your email</p>
      <p style="color:#6b5a50;margin:0 0 24px">Tap below so Neerly can show you the friends who share their location with this address. The link works for 24 hours.</p>
      ${button(link, 'Confirm my email →')}
      <p style="color:#9a8a80;font-size:13px;margin-top:24px">Didn't ask for this? You can ignore it.</p>`);
    return sendEmail(email, 'Confirm your email for Neerly', html, link);
  }

  // ── v0.7b Push notifications ────────────────────────────────────────────────
  // Sends to every device this account turned notifications on for. Devices the push service says are
  // gone (404/410) are forgotten. Never throws, never blocks a response. Returns how many devices it reached.
  async function pushTo(email, msg) {
    // v0.8: everything sent as a notification also goes in the in-app list (not the "Send me a test" one).
    if (msg.tag !== 'test') { try { q.inboxAdd.run(email, String(msg.tag || '').split('-')[0] || null, msg.title, msg.body || '', msg.url || '', now()); } catch {} }
    const subs = q.pushSubsFor.all(email);
    const natives = nativeFor.all(email); // v1.0: the iPhone and Android apps
    if (PUSH_LOG) { try { fs.appendFileSync(PUSH_LOG, JSON.stringify({ to: email, devices: subs.length + natives.length, native: natives.length, ...msg }) + '\n'); } catch {} }
    if (!subs.length && !natives.length) return 0;
    const payload = JSON.stringify({ title: msg.title, body: msg.body || '', url: msg.url || PAGE_URL, tag: msg.tag || undefined });
    let ok = 0;
    await Promise.all(natives.map(async (d) => {
      const send = d.platform === 'ios' ? (apnsConfigured() ? sendApns : null) : (fcmConfigured() ? sendFcm : null);
      if (!send) return;
      const r = await send(d.token, { ...msg, url: msg.url || PAGE_URL });
      if (r.ok) { nativeOk.run(now(), d.token); ok++; }
      else if (r.gone) { nativeDel.run(d.token); console.log(`[neerly:push] forgot a ${d.platform} app of ${email} (${r.reason || r.status})`); }
      else console.warn(`[neerly:push] ${d.platform} send to ${email} failed:`, r.status || '', r.reason || '');
    }));
    await Promise.all(subs.map(async (s) => {
      try {
        await webpush.sendNotification({ endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } }, payload, { TTL: msg.ttl ?? 3600, urgency: 'high' });
        q.pushOk.run(now(), s.endpoint); ok++;
      } catch (e) {
        if (e.statusCode === 404 || e.statusCode === 410) { q.delPushSub.run(s.endpoint); console.log(`[neerly:push] forgot a device of ${email} (${e.statusCode})`); }
        else console.warn(`[neerly:push] send to ${email} failed:`, e.statusCode || '', e.body || e.message);
      }
    }));
    if (ok) console.log(`[neerly:push] → ${email} | ${msg.title} (${ok} device${ok === 1 ? '' : 's'})`);
    return ok;
  }
  const hasPush = (email) => q.pushSubsFor.all(email).length > 0 || nativeFor.all(email).length > 0;
  // The live link a recipient gets, for notifications that open a share.
  const viewLink = (share, r) => shareLink(share, r);
  // What the sender sees as a watcher's name: their own nickname for them, or the @username they picked.
  const recipLabel = (r) => r.nickname || (r.handle ? '@' + r.handle : r.hidden ? 'Someone' : r.email.split('@')[0]);
  // One line about the sender's own share, for the notifications they get about it.
  const yourShare = (share) => share.mode === 'now'
    ? (share.note ? `Your status: ${share.note}` : 'Your spot right now')
    : (share.note ? `Your share: on the way to ${share.note}` : 'Your share: on the way');
  function pushWatching(share, who) {
    pushTo(share.sender_email, { title: `👀 ${who} ${who === 'Someone' ? 'opened your link' : 'is watching'}`, body: yourShare(share), tag: `watch-${share.token}` });
  }
  // Tells a recipient with a Neerly account that someone is sharing with them. Their address must be
  // confirmed (as for the Watching map) unless the sender picked them by @username, which names the account,
  // or it's a share back, which goes to the account that made the original share.
  function pushShareTo(share, r, isShareBack) {
    const u = q.userByEmail.get(r.email);
    if (!u || (!u.email_verified_at && !r.handle && !r.hidden)) return Promise.resolve(0);
    const icon = isShareBack ? '🔁' : share.mode === 'now' ? '📍' : '👣';
    return pushTo(r.email, { title: `${icon} ${shareTitle(share, isShareBack)}`, body: share.mode === 'now' ? 'Tap to see it live' : 'Tap to watch live', url: viewLink(share, r), tag: `share-${share.token}` });
  }

  // ── v0.8 Arrival, ETA, "Let them know if I'm late" ────────────────────────────
  // The destination is a pin the sender dropped (or a saved place on their phone) plus the name they typed.
  // It lives on the share only while it runs, like the location. ETA = straight-line distance ÷ recent speed.
  function arriveRadius(accuracy) { return Math.max(ARRIVE_M, Math.min(Number(accuracy) || 0, ARRIVE_MAX_M)); }

  // v1.0.2 — arming arrival. You can only arrive somewhere you have first been away from.
  // Called wherever a destination is set, with the position the sender was at in that moment: if that
  // is already well outside the pin, the share is armed straight away (the ordinary case, someone
  // setting off), and if it is inside, away_at stays null and nothing can end the share early.
  // The extra ARRIVE_ARM_M beyond the radius is so one jittery fix can't arm and arrive at once.
  function armArrival(shareId, here, dest, t, accuracy) {
    if (!dest || !validCoord(here && here.lat, here && here.lng)) return;
    const away = meters(here, dest) > arriveRadius(accuracy) + ARRIVE_ARM_M;
    q.setAway.run(away ? t : null, shareId);
  }
  function destOf(share) {
    return share.dest_lat != null ? { lat: share.dest_lat, lng: share.dest_lng, name: share.note || '' } : null;
  }
  // Seconds to arrive, or null when it can't be told (no destination, no location, or not moving).
  // The sender can type their own ETA ("18 min"); it counts down and wins over the estimate until they clear it.
  function etaOf(share) {
    const manual = share.eta_at ? Math.max(0, Math.round((share.eta_at - now()) / 1000)) : null;
    let distanceM = null, auto = null;
    if (share.dest_lat != null && share.lat != null) {
      const d = meters({ lat: share.lat, lng: share.lng }, { lat: share.dest_lat, lng: share.dest_lng });
      const fresh = share.speed_at && now() - share.speed_at < SPEED_STALE_MS;
      const v = fresh ? share.speed_mps : null;
      distanceM = Math.round(d);
      auto = v != null && v >= MOVING_MPS ? Math.round(d / v) : null;
    }
    if (manual == null && distanceM == null) return null;
    return { distanceM, seconds: manual ?? auto, manual: manual != null };
  }
  function lateOf(share) {
    if (!share.late_on) return null;
    return { on: true, dueAt: share.late_due, graceMin: share.late_grace, warnedAt: share.late_warned_at || null, nudgedAt: share.late_nudged_at || null };
  }
  // Notifications to everyone on a share who has Neerly (same rule as for "… is on the way to …").
  function pushRecipients(share, msg) {
    for (const r of q.recipients.all(share.id)) {
      const u = q.userByEmail.get(r.email);
      if (!u || (!u.email_verified_at && !r.handle && !r.hidden)) continue;
      pushTo(r.email, { ...msg, url: viewLink(share, r) });
    }
  }
  const minsText = (s) => { const m = Math.max(1, Math.round(s / 60)); return `${m} min`; };
  // Called after each location update: speed, "about 5 min away", and arrival (which ends the share).
  function afterMove(share, prev, t) {
    if (share.dest_lat == null) return share;
    const here = { lat: share.lat, lng: share.lng };
    const d = meters(here, { lat: share.dest_lat, lng: share.dest_lng });
    // v1.0.2: arm on the way out, arrive on the way back in. Until away_at is set there is nothing to
    // arrive at, which is what keeps "I'm at Grandma's" from ending the moment it starts.
    if (share.away_at == null) {
      if (d > arriveRadius(share.accuracy) + ARRIVE_ARM_M) {
        q.setAway.run(t, share.id);
        share = q.shareByToken.get(share.token);
      }
    } else if (d <= arriveRadius(share.accuracy)) {
      q.setArrived.run(t, 'geo', share.id);
      finalizeShare(share, t);
      if (share.meetup_id) meetupArrived(share, t); // v0.9
      const where = share.note ? ` at ${share.note}` : '';
      pushRecipients(share, { title: `🎉 ${share.sender_name} arrived${where}`, body: 'Their share has ended.', tag: `arrived-${share.token}` });
      console.log(`[neerly:arrive] ${share.sender_email} arrived (${Math.round(d)} m) ${share.token}`);
      return q.shareByToken.get(share.token);
    }
    // Speed from the last two fixes (smoothed); jitter under 10 m counts as standing still.
    if (prev && prev.lat != null && prev.loc_at) {
      const dt = (t - prev.loc_at) / 1000;
      if (dt >= 5 && dt <= 600 && (share.accuracy == null || share.accuracy <= 100)) {
        const step = meters({ lat: prev.lat, lng: prev.lng }, here);
        const v = step < 10 ? 0 : step / dt;
        if (v <= TRAIL_MAX_SPEED) {
          const speed = prev.speed_mps != null && prev.speed_at && t - prev.speed_at < SPEED_STALE_MS ? prev.speed_mps * 0.6 + v * 0.4 : v;
          q.setSpeed.run(speed, t, share.id);
          share = q.shareByToken.get(share.token);
        }
      }
    }
    const eta = etaOf(share);
    if (!share.near_pushed && eta?.seconds != null && eta.seconds <= NEAR_S && t - share.started_at > NEAR_MIN_AGE_MS) {
      q.setNearPushed.run(share.id);
      const where = share.note ? ` from ${share.note}` : '';
      pushRecipients(share, { title: `⏱ ${share.sender_name} is about ${minsText(eta.seconds)} away${where}`, body: 'Tap to watch them arrive.', tag: `near-${share.token}` });
    }
    return share;
  }
  // Runs every 30 s: the sender's heads-up at the expected time, then the watchers' nudge after the grace period.
  // A typed ETA counts down on its own, so "about 5 min away" for it is checked here rather than on movement.
  function checkNearByEta(t) {
    for (const s of q.nearByEta.all(t + NEAR_S * 1000, t - NEAR_MIN_AGE_MS)) {
      q.setNearPushed.run(s.id);
      const left = Math.max(60, s.eta_at - t) / 1000;
      const where = s.note ? ` from ${s.note}` : '';
      pushRecipients(s, { title: `⏱ ${s.sender_name} is about ${minsText(left)} away${where}`, body: 'Tap to watch them arrive.', tag: `near-${s.token}` });
    }
  }
  function checkLate(t) {
    for (const s of q.lateOpen.all(t)) {
      if (!s.late_warned_at && t >= s.late_due) {
        q.setLateWarned.run(t, s.id);
        pushTo(s.sender_email, { title: '⏰ Running late?', body: `Your watchers get a gentle nudge in ${s.late_grace} min unless you arrive. Open Neerly to add time or turn it off.`, tag: `late-${s.token}` });
      } else if (s.late_warned_at && !s.late_nudged_at && t >= s.late_due + s.late_grace * 60000) {
        q.setLateNudged.run(t, s.id);
        const where = s.note ? ` at ${s.note}` : '';
        const seen = s.loc_at ? Math.max(0, Math.round((t - s.loc_at) / 60000)) : null;
        const bits = [seen != null ? (seen < 1 ? 'Last update just now' : `Last update ${seen} min ago`) : 'No location yet'];
        if (s.battery != null) bits.push(`battery ${Math.round(s.battery * 100)}%`);
        pushRecipients(s, { title: `⏰ ${s.sender_name} hasn’t arrived${where} yet`, body: bits.join(' · ') + '. Tap to see where they are.', tag: `late-${s.token}` });
        console.log(`[neerly:late] nudged watchers of ${s.token}`);
      }
    }
  }

  function parseDest(b) {
    const x = b?.dest ?? b;
    if (!x || !validCoord(x.lat, x.lng)) return null;
    return { lat: Number(x.lat), lng: Number(x.lng), name: cleanNote(String(x.name ?? '').slice(0, PLACE_NAME_MAX)) || null };
  }
  function parseLate(b) {
    const x = b?.late ?? b;
    const byMin = Number(x?.byMin), graceMin = Number(x?.graceMin);
    return LATE_BY.includes(byMin) && LATE_GRACE.includes(graceMin) ? { byMin, graceMin } : null;
  }
  const previewCache = new Map(); // token -> { key, png }

  // v0.7b: contacts as the page sees them. Someone added by @username has no address here, only the handle.
  function contactOut(c) {
    if (!c) return null;
    return { id: c.id, email: c.email_known ? c.email : null, username: c.email_known ? null : (c.uname || null), nickname: c.nickname || null };
  }
  const contactsFor = (email) => q.contacts.all(email).map(contactOut);

  // ── v1.0 Blocks ─────────────────────────────────────────────────────────────
  // A block works both ways and is silent: the blocked person isn't told, their shares and invites just don't arrive.
  const bq = {
    either:     db.prepare('SELECT 1 FROM neerly_blocks WHERE (blocker_email = ? AND blocked_email = ?) OR (blocker_email = ? AND blocked_email = ?) LIMIT 1'),
    add:        db.prepare('INSERT OR IGNORE INTO neerly_blocks (blocker_email, blocked_email, label, created_at) VALUES (?, ?, ?, ?)'),
    list:       db.prepare('SELECT id, label, created_at FROM neerly_blocks WHERE blocker_email = ? ORDER BY created_at DESC, id DESC'),
    del:        db.prepare('DELETE FROM neerly_blocks WHERE blocker_email = ? AND id = ?'),
    dropRecips: db.prepare('DELETE FROM neerly_share_recipients WHERE email = ? AND share_id IN (SELECT id FROM neerly_shares WHERE sender_email = ? AND ended_at IS NULL)'),
    delContact: db.prepare('DELETE FROM neerly_contacts WHERE owner_email = ? AND email = ?'),
  };
  const blocked = (a, b) => !!a && !!b && a !== b && !!bq.either.get(a, b, b, a);
  // v1.0.2 Reports
  const REPORT_EMAIL = process.env.NEERLY_REPORT_EMAIL || 'hello@neerly.net';
  const REPORT_REASONS = {
    bug: 'Something isn’t working in the app',
    harassment: 'Harassment or bullying',
    stalking: 'Someone is tracking or following me',
    impersonation: 'Pretending to be someone else',
    content: 'Offensive name or message',
    spam: 'Spam or scam',
    child: 'Concern about a child’s safety',
    other: 'Something else',
  };
  const rq = {
    add:    db.prepare('INSERT INTO neerly_reports (reporter_email, target_email, target_label, reason, note, created_at) VALUES (?, ?, ?, ?, ?, ?)'),
    recent: db.prepare('SELECT id, reporter_email, target_email, target_label, reason, note, created_at FROM neerly_reports ORDER BY created_at DESC, id DESC LIMIT 200'),
    sinceBy: db.prepare('SELECT COUNT(*) n FROM neerly_reports WHERE reporter_email = ? AND created_at > ?'),
  };
  const blocksFor = (email) => bq.list.all(email).map(r => ({ id: r.id, label: r.label || 'Someone', at: r.created_at }));
  // What the blocker sees in their list: name and @username for people on Neerly (never an address they didn't have).
  function blockLabel(email, fallback) {
    const v = q.userByEmail.get(email);
    return v ? (v.username ? `${v.name} · @${v.username}` : v.name) : fallback;
  }
  function removeFromMeetup(mid, email) {
    const r = mq.member.get(mid, email);
    if (r) { const s = memberShare(r); if (s && isActive(s)) finalizeShare(s, now()); mq.leave.run(mid, email); }
    mq.uninvite.run(mid, email);
  }
  // Cuts every live link between the two: running shares, the saved contact, and meetups one of them hosts.
  function applyBlock(blocker, target) {
    bq.dropRecips.run(target, blocker);
    bq.dropRecips.run(blocker, target);
    bq.delContact.run(blocker, target);
    for (const { id } of mq.hostedBy.all(blocker)) removeFromMeetup(id, target);
    for (const { id } of mq.hostedBy.all(target)) removeFromMeetup(id, blocker);
  }
  // The people a share goes to, as the page sends them: { email, nickname } or (v0.7b) { contact: id }, a saved
  // friend added by @username, so the page never had their address. Skips yourself, duplicates and bad entries.
  function collectRecipients(u, list, seen = new Set()) {
    const rs = [];
    for (const r of Array.isArray(list) ? list : []) {
      if (r?.contact != null) {
        const c = q.contactById.get(u.email, Number(r.contact));
        if (!c || c.email === u.email || seen.has(c.email) || blocked(u.email, c.email)) continue;
        seen.add(c.email);
        rs.push({ email: c.email, nickname: c.nickname || null, hidden: 0, handle: c.email_known ? null : (c.uname || null), known: !!c.email_known });
        continue;
      }
      const e = norm(r?.email);
      if (!isEmail(e) || e === u.email || seen.has(e) || blocked(u.email, e)) continue;
      seen.add(e);
      rs.push({ email: e, nickname: clean(r?.nickname, 40) || null, hidden: 0, handle: null, known: true });
    }
    return rs;
  }
  // Emails (or, for someone picked by @username with notifications on, notifies) one recipient of a live share.
  function deliverShare(share, r, isShareBack) {
    const pushed = pushShareTo(share, r, isShareBack);
    if (r.handle) pushed.then(n => n ? q.markEmailed.run(r.id) : shareEmail(share, r, isShareBack).then(ok => { if (ok) q.markEmailed.run(r.id); }));
    else shareEmail(share, r, isShareBack).then(ok => { if (ok) q.markEmailed.run(r.id); });
  }
  function presetOut(r) {
    let people = []; try { people = JSON.parse(r.people || '[]'); } catch {}
    return { pid: r.pid, name: r.name, mode: r.mode, minutes: r.minutes, note: r.note || '', showLocation: !!r.show_loc, people, link: `${PAGE_URL}?preset=${r.pid}` };
  }

  // ── Share views ───────────────────────────────────────────────────────────
  function isActive(share) { return !share.ended_at && share.expires_at > now(); }

  function endIfExpired(share) {
    if (!share.ended_at && share.expires_at <= now()) {
      finalizeShare(share, share.expires_at);
      return q.shareByToken.get(share.token);
    }
    return share;
  }

  function maskEmail(e) { const [a, d] = String(e).split('@'); return `${a.slice(0, 1)}•••@${d || ''}`; }

  function recipientStatus(r) {
    if (r.last_ping_at && now() - r.last_ping_at < WATCHING_MS) return 'watching';
    if (r.opened_at) return 'viewed';
    return 'sent';
  }

  // rxFrom (v0.7b): send reactions newer than this id, so the sender's screen can pop them above the buddy.
  function senderView(share, trailFrom = 0, rxFrom = null) {
    const t = now();
    const rxAfter = rxFrom == null || rxFrom === '' ? null : Number(rxFrom);
    const live = isActive(share);
    // v0.7b.1: reactions per person while the share runs, so the sender can see who sent what.
    // Invited watchers are matched by their row; link viewers and others are listed by name ("Someone").
    const byRecipient = new Map(), byOther = new Map();
    if (live) for (const x of q.reactionsByWho.all(share.id)) {
      const m = x.recipient_id != null ? byRecipient : byOther, k = x.recipient_id ?? (x.from_name || 'Someone');
      if (!m.has(k)) m.set(k, {});
      m.get(k)[x.emoji] = (m.get(k)[x.emoji] || 0) + x.n;
    }
    const anon = anonViewers.get(share.id);
    let anonWatching = 0;
    if (anon) for (const [, ts] of anon) if (t - ts < WATCHING_MS) anonWatching++;
    return {
      token: share.token,
      link: shareLink(share),
      active: isActive(share),
      startedAt: share.started_at,
      expiresAt: share.expires_at,
      endedAt: share.ended_at,
      maxExpiresAt: share.started_at + MAX_SHARE_MS,
      mode: share.mode || 'way',
      note: share.note || '',
      showLocation: !!share.show_loc,
      weather: weatherOf(share),
      dest: destOf(share), eta: live ? etaOf(share) : null, arrivedAt: share.arrived_at || null,
      arrivedBy: share.arrived_at ? (share.arrived_by || 'geo') : null, late: live ? lateOf(share) : null, // v0.8, v1.1
      location: share.lat != null ? { lat: share.lat, lng: share.lng, accuracy: share.accuracy, at: share.loc_at } : null,
      recipients: q.recipients.all(share.id).map(r => ({
        id: r.id, // v1.0: lets the sender block this watcher
        // v0.7b: someone picked by @username shows as that; their address stays private.
        email: r.hidden || r.handle ? (r.handle ? '@' + r.handle : maskEmail(r.email)) : r.email,
        nickname: r.nickname || (r.handle ? '@' + r.handle : null), hidden: !!r.hidden || !!r.handle, status: recipientStatus(r), emailed: !!r.emailed,
        openedAt: r.opened_at, lastPingAt: r.last_ping_at,
        reactions: byRecipient.get(r.id) || {},
      })),
      otherReactions: [...byOther].map(([name, counts]) => ({ name, counts })),
      linkViewersWatching: anonWatching,
      distanceM: Math.round(share.distance_m || 0),
      reactionCounts: reactionCounts(share),
      reactionsLastId: live ? (q.lastReactionId.get(share.id).n || 0) : 0,
      reactions: live && Number.isFinite(rxAfter) ? q.reactionsSince.all(share.id, rxAfter).reverse().map(x => ({ id: x.id, emoji: x.emoji, name: x.from_name || 'Someone', at: x.at })) : [],
      ...(live ? trailSlice(share.id, trailFrom) : { trail: [], trailFrom: 0, trailCount: 0 }),
      summary: live ? null : shareSummary(share),
      meetup: share.meetup_id ? meetupRef(share.meetup_id) : null, // v0.9
    };
  }
  function meetupRef(id) { const mt = mq.byId.get(id); return mt ? { token: mt.token, name: mt.name, placeName: mt.place_name || '' } : null; }
  // v1.1: the two lists collapsed into one, so this no longer branches on the mode. Kept as
  // functions because the call sites read better, and because the mode may yet matter again.
  function durationsFor() { return DURATIONS; }
  function durationError() { return 'Pick 15 min, 30 min, 1 hour, 2 hours or 4 hours'; }
  function cleanNote(v) { return String(v ?? '').replace(/[\u0000-\u001f<>]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, NOTE_MAX);
  }

  function loadOwnedShare(token, user) {
    let share = q.shareByToken.get(token);
    if (!share || share.sender_email !== user.email) throw new HttpError(404, 'Share not found');
    return endIfExpired(share);
  }

  // ── v0.9 Meetups ────────────────────────────────────────────────────────────
  // A meetup is a named get-together with an optional place, a start time and a hard end. Members join with an
  // account. Nobody shares automatically: each member taps "I'm on my way", which starts an ordinary On my way share
  // (meetup_id set, no recipients) that ends at the meetup's end, on arrival, or when they stop. Everyone in the
  // meetup sees everyone's buddy on one map. A meetup and its member list are deleted a day after it ends.
  const mq = {
    insert:      db.prepare('INSERT INTO neerly_meetups (token, host_email, name, place_lat, place_lng, place_name, starts_at, ends_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    byToken:     db.prepare('SELECT * FROM neerly_meetups WHERE token = ?'),
    byId:        db.prepare('SELECT * FROM neerly_meetups WHERE id = ?'),
    hostedOpen:  db.prepare('SELECT COUNT(*) n FROM neerly_meetups WHERE host_email = ? AND ended_at IS NULL AND ends_at > ?'),
    mine:        db.prepare(`SELECT m.*, mm.status my_status FROM neerly_meetup_members mm JOIN neerly_meetups m ON m.id = mm.meetup_id
                             WHERE mm.email = ? ORDER BY (m.ended_at IS NOT NULL OR m.ends_at <= ?), m.starts_at`),
    members:     db.prepare('SELECT * FROM neerly_meetup_members WHERE meetup_id = ? ORDER BY joined_at'),
    member:      db.prepare('SELECT * FROM neerly_meetup_members WHERE meetup_id = ? AND email = ?'),
    count:       db.prepare('SELECT COUNT(*) n FROM neerly_meetup_members WHERE meetup_id = ?'),
    join:        db.prepare("INSERT OR IGNORE INTO neerly_meetup_members (meetup_id, email, joined_at, status) VALUES (?, ?, ?, 'going')"),
    leave:       db.prepare('DELETE FROM neerly_meetup_members WHERE meetup_id = ? AND email = ?'),
    setStatus:   db.prepare('UPDATE neerly_meetup_members SET status = ? WHERE id = ?'),
    setShare:    db.prepare("UPDATE neerly_meetup_members SET share_id = ?, status = 'going' WHERE id = ?"),
    setArrived:  db.prepare('UPDATE neerly_meetup_members SET arrived_at = ? WHERE meetup_id = ? AND email = ? AND arrived_at IS NULL'),
    setMsg:      db.prepare('UPDATE neerly_meetup_members SET msg = ?, msg_at = ? WHERE id = ?'),
    end:         db.prepare('UPDATE neerly_meetups SET ended_at = ? WHERE id = ? AND ended_at IS NULL'),
    allHere:     db.prepare('UPDATE neerly_meetups SET all_here_at = ? WHERE id = ? AND all_here_at IS NULL'),
    toRemind:    db.prepare('SELECT * FROM neerly_meetups WHERE reminded = 0 AND ended_at IS NULL AND starts_at - ? <= ? AND ends_at > ?'),
    reminded:    db.prepare('UPDATE neerly_meetups SET reminded = 1 WHERE id = ?'),
    toEnd:       db.prepare('SELECT * FROM neerly_meetups WHERE ended_at IS NULL AND ends_at <= ?'),
    old:         db.prepare('SELECT id FROM neerly_meetups WHERE COALESCE(ended_at, ends_at) < ?'),
    delMembers:  db.prepare('DELETE FROM neerly_meetup_members WHERE meetup_id = ?'),
    del:         db.prepare('DELETE FROM neerly_meetups WHERE id = ?'),
    openShares:  db.prepare('SELECT * FROM neerly_shares WHERE meetup_id = ? AND ended_at IS NULL'),
    setMeetup:   db.prepare('UPDATE neerly_shares SET meetup_id = ? WHERE id = ?'),
    membershipsOf: db.prepare('SELECT meetup_id FROM neerly_meetup_members WHERE email = ?'),
    hostedBy:    db.prepare('SELECT id FROM neerly_meetups WHERE host_email = ?'),
    invite:      db.prepare('INSERT OR IGNORE INTO neerly_meetup_invites (meetup_id, email, created_at) VALUES (?, ?, ?)'),
    uninvite:    db.prepare('DELETE FROM neerly_meetup_invites WHERE meetup_id = ? AND email = ?'),
    invitedTo:   db.prepare(`SELECT m.* FROM neerly_meetup_invites i JOIN neerly_meetups m ON m.id = i.meetup_id
                             WHERE i.email = ? AND m.ended_at IS NULL AND m.ends_at > ? ORDER BY m.starts_at`),
    delInvites:  db.prepare('DELETE FROM neerly_meetup_invites WHERE meetup_id = ?'),
    delInvitesOf: db.prepare('DELETE FROM neerly_meetup_invites WHERE email = ?'),
  };
  const meetupLink = (m) => LINK_BASE ? `${LINK_BASE}/neerly/m/${m.token}` : `${PAGE_URL}?meetup=${m.token}`;
  const meetupAppLink = (m) => `${PAGE_URL}?meetup=${m.token}`; // notifications open the page directly (same site as the app)
  const meetupOpenAt = (m) => m.starts_at - MEETUP_OPEN_BEFORE_MS;
  const meetupLive = (m) => !m.ended_at && m.ends_at > now();
  function loadMeetup(token) {
    const m = mq.byToken.get(token);
    if (!m) throw new HttpError(404, 'This meetup doesn’t exist anymore');
    return m;
  }
  function requireMember(m, u) {
    const mm = mq.member.get(m.id, u.email);
    if (!mm) throw new HttpError(403, 'Join this meetup first');
    return mm;
  }
  // A member's share for this meetup (only while it runs).
  function memberShare(mm) {
    if (!mm.share_id) return null;
    const s = q.shareById.get(mm.share_id);
    return s ? endIfExpired(s) : null;
  }
  // Where each member is at: 'out' (can't make it), 'arrived', 'onway' (sharing now), 'going' (not started yet).
  function memberState(mm, s) {
    if (mm.status === 'out') return 'out';
    if (mm.arrived_at) return 'arrived';
    if (s && isActive(s)) return 'onway';
    return 'going';
  }
  function meetupView(m, viewer) {
    const t = now();
    const host = q.userByEmail.get(m.host_email);
    const rows = mq.members.all(m.id);
    const isMember = !!viewer && rows.some(r => r.email === viewer.email);
    const base = {
      token: m.token, name: m.name, link: meetupLink(m),
      place: m.place_lat != null ? { lat: m.place_lat, lng: m.place_lng, name: m.place_name || '' } : (m.place_name ? { name: m.place_name } : null),
      startsAt: m.starts_at, endsAt: m.ends_at, endedAt: m.ended_at || (m.ends_at <= t ? m.ends_at : null),
      openAt: meetupOpenAt(m), live: meetupLive(m), allHereAt: m.all_here_at || null,
      hostName: host?.name || 'Someone', isHost: !!viewer && viewer.email === m.host_email, isMember,
      maxMembers: MEETUP_MAX_MEMBERS, memberCount: rows.length, quickMessages: MEETUP_MSGS,
      // v1.2 §29.4: members see the photos, and only members. A non-member reading a meetup by its
      // invite link gets an empty list rather than a count that tells them what they are missing.
      photos: isMember ? photoList(q.photosOfMeet.all(m.id)) : [],
      photosMax: PHOTOS_PER_MEETUP,
    };
    base.members = rows.filter(r => !viewer || !blocked(viewer.email, r.email)).map(r => {
      const u = q.userByEmail.get(r.email);
      const look = lookFor(u);
      const out = { name: u?.name || 'Someone', username: u?.username || null, avatar: u?.avatar || null, outfit: look.outfit,
        isHost: r.email === m.host_email, isMe: !!viewer && r.email === viewer.email };
      if (!isMember) return out; // people who haven't joined see who's going, never where anyone is
      const s = memberShare(r);
      const live = s && isActive(s);
      Object.assign(out, {
        state: memberState(r, s), arrivedAt: r.arrived_at || null,
        msg: r.msg && t - r.msg_at < MEETUP_MSG_KEEP_MS ? r.msg : null, msgAt: r.msg_at || null,
        location: live && s.lat != null ? { lat: s.lat, lng: s.lng, accuracy: s.accuracy, at: s.loc_at } : null,
        eta: live ? etaOf(s) : null, weather: live ? weatherOf(s) : null, shareToken: out.isMe && live ? s.token : null,
      });
      if (live) refreshWeather(s);
      return out;
    });
    return base;
  }
  function meetupListItem(m, email) {
    const rows = mq.members.all(m.id);
    const me = rows.find(r => r.email === email);
    const s = me ? memberShare(me) : null;
    return { token: m.token, name: m.name, placeName: m.place_name || '', startsAt: m.starts_at, endsAt: m.ends_at,
      endedAt: m.ended_at || (m.ends_at <= now() ? m.ends_at : null), live: meetupLive(m), memberCount: rows.length,
      isHost: m.host_email === email, myState: me ? memberState(me, s) : null,
      buddies: rows.slice(0, 6).map(r => { const u = q.userByEmail.get(r.email); return { avatar: u?.avatar || null, outfit: lookFor(u).outfit }; }) };
  }
  // Notify the other members (or everyone) of a meetup.
  function pushMembers(m, exceptEmail, msg) {
    for (const r of mq.members.all(m.id)) if (r.email !== exceptEmail && r.status !== 'out' && !blocked(exceptEmail, r.email)) pushTo(r.email, { ...msg, url: meetupAppLink(m), tag: msg.tag || `meetup-${m.token}` });
  }
  // Called when a member's meetup share reaches the place.
  function meetupArrived(share, t) {
    const m = mq.byId.get(share.meetup_id); if (!m) return;
    mq.setArrived.run(t, m.id, share.sender_email);
    const where = m.place_name ? ` at ${m.place_name}` : '';
    pushMembers(m, share.sender_email, { title: `🎉 ${share.sender_name} arrived${where}`, body: m.name, tag: `marrive-${m.token}` });
    const coming = mq.members.all(m.id).filter(r => r.status !== 'out');
    if (coming.length > 1 && coming.every(r => r.arrived_at)) {
      if (mq.allHere.run(t, m.id).changes) pushMembers(m, null, { title: '🎉 Everyone’s here!', body: m.name, tag: `mallhere-${m.token}` });
    }
    count('meetup:arrived');
  }
  // Ends the members' shares AND clears the meetup's photos, because a meetup's photos belong to
   // the meetup, not to any one share. Every path that ends a meetup comes through here (the sweep,
   // a stale meetup noticed on read, and the host ending it), so this is the one place to do it.
  function endMeetupShares(m, t) {
    for (const s of mq.openShares.all(m.id)) finalizeShare(s, t);
    const gone = deleteMeetupPhotos(m.id); // v1.2 §29.4
    if (gone) console.log(`[neerly:photos] deleted ${gone} photo(s) with meetup ${m.token}`);
  }
  function deleteMeetup(id) { deleteMeetupPhotos(id); db.transaction(() => { mq.delMembers.run(id); mq.delInvites.run(id); mq.del.run(id); })(); }
  function meetupSweep(t) {
    for (const m of mq.toRemind.all(MEETUP_REMIND_MS, t, t)) {
      mq.reminded.run(m.id);
      for (const r of mq.members.all(m.id)) {
        if (r.status === 'out' || r.arrived_at || (r.share_id && isActive(q.shareById.get(r.share_id) || { ended_at: 1 }))) continue;
        pushTo(r.email, { title: `⏰ ${m.name} starts soon`, body: 'Tap “I’m on my way” when you leave, so everyone can see you coming.', url: meetupAppLink(m), tag: `mremind-${m.token}` });
      }
    }
    for (const m of mq.toEnd.all(t)) { mq.end.run(m.ends_at, m.id); endMeetupShares(m, m.ends_at); }
    for (const { id } of mq.old.all(t - MEETUP_KEEP_MS)) deleteMeetup(id);
  }
  // Account deletion: leave every meetup, and hosted meetups go entirely.
  function deleteMeetupsOf(email) {
    for (const { id } of mq.hostedBy.all(email)) { const m = mq.byId.get(id); if (m) endMeetupShares(m, now()); deleteMeetup(id); }
    for (const { meetup_id } of mq.membershipsOf.all(email)) mq.leave.run(meetup_id, email);
    mq.delInvitesOf.run(email);
  }
  function inviteEmail(m, inviter, to) {
    const when = meetupWhen(m);
    const html = emailShell(`
      <p style="font-size:20px;font-weight:600;margin:0 0 8px">${esc(inviter.name)} invited you to ${esc(m.name)} 🧡</p>
      <p style="color:#6b5a50;margin:0 0 24px">${esc(when)}${m.place_name ? ` · ${esc(m.place_name)}` : ''}. On Neerly, everyone picks a buddy: a little character that stands for them on the map. Join to see everyone’s buddy head over to the meetup. Sharing only starts when you tap “I’m on my way”, and it ends on its own.</p>
      ${button(meetupLink(m), 'See the meetup →')}`);
    return sendEmail(to, `${inviter.name} invited you to ${m.name}`, html, meetupLink(m));
  }
  // A plain date for emails (the server doesn't know the reader's time zone, so it uses UTC offset from the creator).
  function meetupWhen(m) {
    try {
      const d = new Date(m.starts_at - (m.tz_offset || 0) * 60000);
      return d.toUTCString().replace(/:\d\d GMT$/, '').replace(/^(\w+), (\d+) (\w+) \d{4} /, '$1 $3 $2, ');
    } catch { return ''; }
  }

  // ── Usage counts (v0.9): numbers per day, never who or where ───────────────────
  const cq = { inc: db.prepare('INSERT INTO neerly_counters (day, key, n) VALUES (?, ?, 1) ON CONFLICT(day, key) DO UPDATE SET n = n + 1'),
    since: db.prepare('SELECT day, key, n FROM neerly_counters WHERE day >= ? ORDER BY day, key'),
    set: db.prepare('INSERT INTO neerly_counters (day, key, n) VALUES (?, ?, ?) ON CONFLICT(day, key) DO UPDATE SET n = excluded.n'),
    activeSince: db.prepare('SELECT COUNT(*) n FROM neerly_users WHERE last_seen >= ?'),
    users: db.prepare('SELECT COUNT(*) n FROM neerly_users'),
    accounts: db.prepare('SELECT name, username, email, created_at, last_seen, email_verified_at FROM neerly_users ORDER BY created_at DESC, id DESC'),
    growth: db.prepare('SELECT u.email, u.created_at, u.last_seen, u.referred_by, COALESCE(s.shares_sent, 0) shares, COALESCE(s.times_watched, 0) watched FROM neerly_users u LEFT JOIN neerly_stats s ON s.email = u.email'),
    total: db.prepare('SELECT SUM(n) n FROM neerly_counters WHERE key = ?') };
  const today = () => new Date(now()).toISOString().slice(0, 10);
  function count(key) { try { cq.inc.run(today(), String(key).slice(0, 60)); } catch {} }
  // v1.1: every day's rows for one counter, added up — the buddy store shows lifetime hearts.
  function countTotal(key) {
    try { return cq.total.get(String(key).slice(0, 60))?.n || 0; } catch { return 0; }
  }
  const heartLimits = new Map();

  // --- v1.1 funnel (spec 29.3) -------------------------------------------------------------
  // The ordered steps somebody has to get through before Neerly has actually worked for them.
  // Still numbers per day and nothing else: no row is ever written per person, so this cannot
  // become a record of anybody's behaviour. What makes the numbers a FUNNEL rather than a pile
  // of taps is that each step is counted at most once per person -- the page remembers which
  // steps this device has already reported, and the three steps the page cannot honestly know
  // are counted here from the database instead.
  //
  //   land    the first time this device ever opened Neerly          (page)
  //   buddy   a buddy chosen                                         (page)
  //   signup  an account created                                     (server, existing counter)
  //   geo     location granted and a first position actually in hand  (page)
  //   share   a first share started                                   (server)
  //   sent    that link actually passed to somebody                   (page)
  //   opened  somebody opened it -- the first step with any value     (server)
  //   again   a second share: they came back                          (server)
  //
  // Each step also gets a '@client' twin, so an iPhone drop-off can be told from a Safari one.
  const FUNNEL_STEPS = ['land', 'buddy', 'signup', 'geo', 'share', 'sent', 'opened', 'again'];
  const FUNNEL_PAGE  = new Set(['land', 'buddy', 'geo', 'sent']);   // the page may report these
  // v1.1 - what happened when we ASKED for a permission. v1.8 called these the steps that matter
  // most, because they are where a location app loses people and they are invisible otherwise.
  //
  // They are deliberately not members of FUNNEL_STEPS. A refusal is not a stage somebody reached,
  // so "the share of the step before that got through" would be a meaningless number for one.
  // They hang off the step they belong to instead, and the dashboard shows them beside it.
  //
  // One honest limit, recorded here because it would otherwise look like a gap: for LOCATION the
  // browser cannot reliably separate "denied" from "dismissed" -- both arrive as geolocation error
  // code 1 -- so the two are counted together as geo_no. For NOTIFICATIONS they can be separated,
  // because Notification.requestPermission() resolves to 'denied' for a refusal and 'default' for
  // a dismissal, so notif_no and notif_skip are genuinely different numbers.
  const FUNNEL_PERMS = [
    'geo_no',      // location refused or the prompt dismissed (indistinguishable)
    'geo_fail',    // permission was fine, no fix came back: timeout, no signal, hardware off
    'notif_ask',   // we asked for notifications at all
    'notif_on',    // granted
    'notif_no',    // refused outright
    'notif_skip',  // prompt dismissed without answering
  ];
  // 'signup' keeps its original counter name, from before there was a funnel.
  const funnelKey = (step) => (step === 'signup' ? 'signup' : 'funnel:' + step);
  function funnelPerm(outcome, client) {
    if (!FUNNEL_PERMS.includes(outcome)) return;
    count('funnel:' + outcome);
    if (client != null) count('funnel:' + outcome + '@' + clientOf(client));
  }
  function funnel(step, client) {
    if (!FUNNEL_STEPS.includes(step)) return;
    const k = funnelKey(step);
    count(k);
    // 'opened' is counted without a client on purpose: the watcher's phone is not the sender's,
    // so a platform here would be a made-up number. No client, no '@' twin.
    if (client != null) count(k + '@' + clientOf(client));
  }
  // The app's page is frozen at the build that shipped it, so a step added to the website today
  // is not reported by the app until the next store release. Without this a store-version lag
  // reads exactly like an app-only drop-off. The page sends the build it is running; we keep the
  // count per build so the reader can say "that step did not exist in this app yet".
  function countBuild(client, build) {
    const b = String(build || '').slice(0, 12);
    if (/^[0-9a-z.\-]{1,12}$/.test(b)) count(`build:${clientOf(client)}:${b}`);
  }
  // v1.0: where a request comes from (the page says): the website, the Home Screen web app, or the iPhone / Android app.
  const CLIENTS = ['web', 'pwa', 'ios', 'android'];
  const clientOf = (v) => (CLIENTS.includes(String(v)) ? String(v) : 'web');
  // Snapshots (numbers only): active accounts in the last day, week and month, and all accounts. Kept per day ("snap:" keys).
  let lastSnapAt = 0;
  function snapshot(t, force) {
    if (!force && t - lastSnapAt < 10 * 60 * 1000) return; // at most every 10 minutes (and whenever the dashboard asks)
    lastSnapAt = t;
    try {
      const d = today();
      cq.set.run(d, 'snap:active:1d', cq.activeSince.get(t - 86400000).n);
      cq.set.run(d, 'snap:active:7d', cq.activeSince.get(t - 7 * 86400000).n);
      cq.set.run(d, 'snap:active:30d', cq.activeSince.get(t - 30 * 86400000).n);
      cq.set.run(d, 'snap:users', cq.users.get().n);
    } catch {}
  }
  // Retention and the share loop, worked out from each account's dates and lifetime totals (numbers only; App Review's demo accounts left out).
  // "Came back" means still using Neerly at least that many days after signing up. An account counts only once it's old enough to have done so.
  const REVIEW_ACCOUNTS = new Set(['review.a@neerly.net', 'review.b@neerly.net']);
  const RETENTION_DAYS = [1, 7, 30];
  function growthReport(t) {
    const rows = cq.growth.all().filter(u => !REVIEW_ACCOUNTS.has(u.email));
    const blank = (week) => ({ week, signups: 0, back: Object.fromEntries(RETENTION_DAYS.map(d => [d, { n: 0, of: 0 }])) });
    const all = blank(null), weeks = new Map();
    for (const u of rows) {
      const d = new Date(u.created_at); d.setUTCHours(0, 0, 0, 0); d.setUTCDate(d.getUTCDate() - (d.getUTCDay() + 6) % 7); // the Monday of that week
      const week = d.toISOString().slice(0, 10);
      if (!weeks.has(week)) weeks.set(week, blank(week));
      for (const c of [all, weeks.get(week)]) {
        c.signups++;
        for (const days of RETENTION_DAYS) {
          if (t - u.created_at < days * 86400000) continue;
          c.back[days].of++;
          if ((u.last_seen || 0) - u.created_at >= days * 86400000) c.back[days].n++;
        }
      }
    }
    return {
      retention: { all, weeks: [...weeks.values()].sort((a, b) => b.week.localeCompare(a.week)).slice(0, 12) },
      loop: { accounts: rows.length, shared: rows.filter(u => u.shares > 0).length, watched: rows.filter(u => u.watched > 0).length,
        broughtSomeone: new Set(rows.map(u => u.referred_by).filter(Boolean)).size, joinedFromLink: rows.filter(u => u.referred_by).length },
    };
  }
  // Events the page reports itself (only these names; numbers only).
  const PAGE_EVENTS = new Set(['postcard:made', 'postcard:shared', 'quickstart:used', 'repeat:used', 'share:sheet', 'share:copy', 'invite:sheet', 'invite:copy', 'how:view', 'how:getstarted', 'promo:tap', 'appstore:tap']);
  const VISIT_PAGES = new Set(['how', 'privacy', 'terms', 'support', 'delete-account', 'press', 'store']); // the info pages on neerly.net (neerly-assets/visit.js)
  const eventLimits = new Map(); // ip -> { n, at }
  // v1.5 §35.3 — contact matching is an account-enumeration oracle by nature: whatever answers
  // "does this address have an account" lets anybody holding it probe arbitrary addresses. So it is
  // deliberately expensive to use at scale. Signed in, email confirmed, small batches, and a hard
  // ceiling on how many addresses one account can ask about in a day.
  const MATCH_BATCH_MAX    = 50;    // addresses per request
  const MATCH_CALLS_HOUR   = 20;    // requests per account per hour
  const MATCH_ADDRS_DAY    = 500;   // addresses per account per day
  const matchLimits = new Map();    // email -> { calls, callsAt, addrs, addrsAt }
  // v1.0: marketing content that can change without an app update (a promo line on the share screen, etc.).
  const contentGet = () => { try { return JSON.parse(metaGet('content') || '{}'); } catch { return {}; } };

  async function meetupRoute(req, res, url, p, M) {
    // The link preview for an invite ("Joy invited you to Dinner"), like /neerly/p/ for shares.
    const pv = p.match(/^\/neerly\/m\/([A-Za-z0-9_-]{8,64})(\.png)?$/);
    if (pv && M === 'GET') {
      const m = mq.byToken.get(pv[1]);
      if (!m) { res.writeHead(302, { Location: PAGE_URL }); res.end(); return true; }
      const host = q.userByEmail.get(m.host_email);
      const info = { kind: 'meetup', senderName: host?.name || 'A friend', note: m.name, placeName: m.place_name || '', active: meetupLive(m),
        senderAvatar: host?.avatar || null, senderOutfit: lookFor(host).outfit };
      if (pv[2]) {
        const key = JSON.stringify(info);
        let hit = previewCache.get('m:' + m.token);
        if (!hit || hit.key !== key) { hit = { key, png: renderPng(previewSvg(info)) }; previewCache.set('m:' + m.token, hit); }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' });
        res.end(hit.png);
        return true;
      }
      const dest = `${PAGE_URL}?meetup=${m.token}`;
      const { title, sub } = previewText(info);
      const img = `${LINK_BASE || ''}/neerly/m/${m.token}.png`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Neerly</title>
<meta property="og:title" content="${esc(title)}"><meta property="og:description" content="${esc(sub)}">
<meta property="og:image" content="${esc(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:type" content="website"><meta property="og:site_name" content="Neerly"><meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${esc(dest)}"><script>location.replace(${JSON.stringify(dest)});</script>
</head><body><p><a href="${esc(dest)}">Open Neerly</a></p></body></html>`);
      return true;
    }

    // Usage counts for Joy (numbers only). Needs NEERLY_ADMIN_KEY.
    // v1.0: events the page reports (postcards, the share sheet, quick starts, campaign landings), numbers only.
    if (p === '/neerly/event' && M === 'POST') {
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
      const lim = eventLimits.get(ip) || { n: 0, at: now() };
      if (now() - lim.at > 60000) { lim.n = 0; lim.at = now(); }
      lim.n++; eventLimits.set(ip, lim);
      if (eventLimits.size > 5000) eventLimits.clear();
      if (lim.n > 60) return json(res, 429, { error: 'Slow down' }), true;
      const { k, c, client, page, entry, step, build } = await readBody(req);
      const cl = clientOf(client);
      if (PAGE_EVENTS.has(k)) count(k), count(`${k}@${cl}`);
      // v1.1 - a funnel step. Only the four the page can honestly know; the rest are counted from
      // the database, where they cannot be lost, replayed or made up by anybody holding the URL.
      if (k === 'funnel' && FUNNEL_PAGE.has(step)) { funnel(step, cl); countBuild(cl, build); }
      // A permission outcome. Every one of these is something only the page can see, so unlike the
      // four server-counted steps there is no database to check them against.
      if (k === 'funnel' && FUNNEL_PERMS.includes(step)) { funnelPerm(step, cl); countBuild(cl, build); }
      if (k === 'visit' && VISIT_PAGES.has(page)) { count('pageview:' + page); if (entry === true) count('visit'); }
      if (typeof c === 'string' && /^[a-z0-9_-]{1,32}$/i.test(c)) count('landing:' + c.toLowerCase()); // a campaign link (?c=…)
      return json(res, 200, { ok: true }), true;
    }
    // ── v1.1 — the buddy store ────────────────────────────────────────────────
    // Public, cached. The catalogue carries each buddy's drawing, so the store page can
    // show a series that is not in the app's bundle yet. Nothing here is purchasable:
    // a 'paid' tier only means it will cost money one day, and 'soon' means it cannot
    // be picked. Hearts are the demand signal that decides whether paying for payment
    // infrastructure is worth it at all.
    if (p === '/neerly/buddies' && M === 'GET') {
      const cat = buddyCatalogue();
      const totals = Object.fromEntries(q.heartTotals.all().map(r => [r.buddy, r.n]));
      const me = authUser(req);
      const mine = me ? q.heartMine.all(me.email).map(r => r.buddy) : [];
      // Anonymous hearts are kept as plain counters, so they are added in here.
      for (const b of cat.buddies) b.hearts = (totals[b.key] || 0) + countTotal('heart:' + b.key);
      if (!me) res.setHeader('Cache-Control', 'public, max-age=60');
      return json(res, 200, { ...cat, mine, signedIn: !!me }), true;
    }
    // A heart. Signed in, it is a reservation and can be taken back. Signed out, it is a number.
    if (p.startsWith('/neerly/buddies/') && p.endsWith('/heart') && M === 'POST') {
      const key = p.slice('/neerly/buddies/'.length, -'/heart'.length);
      const cat = buddyCatalogue();
      const entry = cat.buddies.find(b => b.key === key);
      if (!entry) throw new HttpError(404, 'No such buddy');
      const me = authUser(req);
      if (me) {
        const { on } = await readBody(req);
        if (on === false) q.heartDrop.run(key, me.email);
        else q.heartAdd.run(key, me.email, now());
        const mine = q.heartMine.all(me.email).map(r => r.buddy);
        const totals = Object.fromEntries(q.heartTotals.all().map(r => [r.buddy, r.n]));
        return json(res, 200, { ok: true, hearts: (totals[key] || 0) + countTotal('heart:' + key), mine }), true;
      }
      // Not signed in: rate-limited by IP, one-way, numbers only. The page keeps its own
      // record so it does not ask twice, but nothing here can identify anybody.
      const ip = String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket?.remoteAddress || '').split(',')[0].trim();
      const lim = heartLimits.get(ip) || { n: 0, at: now() };
      if (now() - lim.at > 60000) { lim.n = 0; lim.at = now(); }
      lim.n++; heartLimits.set(ip, lim);
      if (heartLimits.size > 5000) heartLimits.clear();
      if (lim.n > 20) return json(res, 429, { error: 'Slow down' }), true;
      count('heart:' + key);
      const totals = Object.fromEntries(q.heartTotals.all().map(r => [r.buddy, r.n]));
      return json(res, 200, { ok: true, hearts: (totals[key] || 0) + countTotal('heart:' + key), mine: [] }), true;
    }
    // v1.0: marketing content (public; the page shows it). Edited from the dashboard.
    if (p === '/neerly/content' && M === 'GET') {
      res.setHeader('Cache-Control', 'public, max-age=300');
      return json(res, 200, contentGet()), true;
    }
    if (p === '/neerly/admin/content' && M === 'POST') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      const b = await readBody(req);
      const promo = b.promo && typeof b.promo === 'object' ? {
        text: String(b.promo.text || '').replace(/[<>]/g, '').slice(0, 120),
        link: /^https:\/\//.test(String(b.promo.link || '')) ? String(b.promo.link).slice(0, 300) : '',
        until: Number(b.promo.until) || null,
        where: (Array.isArray(b.promo.where) ? b.promo.where : ['share']).filter(w => ['share', 'watch', 'meetups', 'watcher'].includes(w)),
        id: String(b.promo.id || Date.now()).slice(0, 40),
      } : null;
      const content = { promo: promo && promo.text ? promo : null, updatedAt: now() };
      metaSet('content', JSON.stringify(content));
      return json(res, 200, content), true;
    }
    if (p === '/neerly/admin' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'X-Robots-Tag': 'noindex' });
      res.end(DASHBOARD_HTML);
      return true;
    }
    // The account list on the dashboard: who has signed up, and nothing about where they've been.
    if (p === '/neerly/admin/users' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      res.setHeader('Cache-Control', 'no-store');
      const users = cq.accounts.all().map(u => ({ name: u.name, username: u.username, email: u.email, createdAt: u.created_at, lastSeen: u.last_seen, emailConfirmed: !!u.email_verified_at }));
      return json(res, 200, { users }), true;
    }
    if (p === '/neerly/admin/growth' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      return json(res, 200, growthReport(now())), true;
    }
    // v1.0.2: what people have reported. Emailed when it arrives; listed here so nothing is lost.
    if (p === '/neerly/admin/reports' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      res.setHeader('Cache-Control', 'no-store');
      const reports = rq.recent.all().map(r => ({
        id: r.id, at: r.created_at, reason: r.reason, reasonText: REPORT_REASONS[r.reason] || r.reason,
        from: r.reporter_email, about: r.target_email, aboutLabel: r.target_label, note: r.note,
      }));
      return json(res, 200, { reports }), true;
    }
    // v1.1 - the funnel, read back in order with the drop between each step. One request, so the
    // dashboard does not have to know which counter belongs to which step.
    if (p === '/neerly/admin/funnel' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      res.setHeader('Cache-Control', 'no-store');
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const rows = cq.since.all(new Date(now() - days * 86400000).toISOString().slice(0, 10));
      const tot = {};
      for (const r of rows) tot[r.key] = (tot[r.key] || 0) + r.n;
      const first = tot[funnelKey(FUNNEL_STEPS[0])] || 0;
      let prev = null;
      const steps = FUNNEL_STEPS.map((step) => {
        const n = tot[funnelKey(step)] || 0;
        const byClient = Object.fromEntries(CLIENTS.map(c => [c, tot[funnelKey(step) + '@' + c] || 0]));
        const row = {
          step, n, byClient,
          // Of everyone who reached the step before, the share who reached this one. This is the
          // number worth acting on: 'land -> buddy 20%' says where the work is.
          fromPrev: prev === null ? null : (prev ? Math.round((n / prev) * 1000) / 10 : null),
          ofFirst: first ? Math.round((n / first) * 1000) / 10 : null,
          lost: prev === null ? null : Math.max(0, prev - n),
          source: FUNNEL_PAGE.has(step) ? 'page' : 'server',
        };
        prev = n;
        return row;
      });
      // The permission outcomes, grouped under the step each one belongs to. 'asked' is what the
      // rates are taken against, because a refusal only means something against a request.
      const pv = (k) => tot[funnelKey(k)] || 0;
      const geoOk = pv('geo'), geoNo = pv('geo_no'), geoFail = pv('geo_fail');
      const geoAsked = geoOk + geoNo + geoFail;
      const nAsk = pv('notif_ask'), nOn = pv('notif_on'), nNo = pv('notif_no'), nSkip = pv('notif_skip');
      const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);
      const perms = {
        location: {
          step: 'geo', asked: geoAsked,
          granted: geoOk, refused: geoNo, failed: geoFail,
          grantedPct: pct(geoOk, geoAsked), refusedPct: pct(geoNo, geoAsked),
          note: 'Refused and dismissed cannot be told apart for location: the browser reports both as the same error.',
        },
        notifications: {
          step: 'share', asked: nAsk,
          granted: nOn, refused: nNo, dismissed: nSkip,
          grantedPct: pct(nOn, nAsk), refusedPct: pct(nNo, nAsk), dismissedPct: pct(nSkip, nAsk),
        },
      };
      // Which app builds are reporting at all, so a store-version lag is not read as a drop-off.
      const builds = {};
      for (const k of Object.keys(tot)) {
        const m = k.match(/^build:([a-z]+):(.+)$/);
        if (m) (builds[m[1]] ||= {})[m[2]] = tot[k];
      }
      return json(res, 200, { days, steps, perms, builds }), true;
    }
    if (p === '/neerly/admin/counts' && M === 'GET') {
      const key = process.env.NEERLY_ADMIN_KEY;
      if (!key || url.searchParams.get('key') !== key) throw new HttpError(404, 'Not found');
      const days = Math.min(365, Math.max(1, Number(url.searchParams.get('days')) || 30));
      const rows = cq.since.all(new Date(now() - days * 86400000).toISOString().slice(0, 10));
      const totals = {};
      for (const r of rows) totals[r.key] = (totals[r.key] || 0) + r.n;
      snapshot(now(), true);
      const rows2 = cq.since.all(new Date(now() - days * 86400000).toISOString().slice(0, 10));
      return json(res, 200, { days, totals, rows: rows2, content: contentGet() }), true;
    }

    if (p === '/neerly/meetups' && M === 'GET') {
      const u = requireUser(req);
      const t = now();
      const list = mq.mine.all(u.email, t).filter(m => !m.ended_at || t - m.ended_at < MEETUP_KEEP_MS).map(m => meetupListItem(m, u.email));
      // v0.9.1: invitations not yet answered come first
      const invited = mq.invitedTo.all(u.email, t).filter(m => !mq.member.get(m.id, u.email) && !blocked(u.email, m.host_email)).map(m => ({ ...meetupListItem(m, u.email), myState: 'invited', hostName: q.userByEmail.get(m.host_email)?.name || 'Someone' }));
      list.unshift(...invited);
      return json(res, 200, { meetups: list }), true;
    }

    if (p === '/neerly/meetups' && M === 'POST') {
      const u = requireUser(req);
      const b = await readBody(req);
      const name = cleanNote(b.name).slice(0, MEETUP_NAME_MAX);
      if (!name) throw new HttpError(400, 'Give your meetup a name, like “Dinner” or “Concert”');
      const place = b.place ? parseDest({ dest: b.place }) : null;
      if (b.place && !place) throw new HttpError(400, 'That place pin doesn’t look right');
      const t = now();
      const startsAt = Number(b.startsAt);
      if (!Number.isFinite(startsAt) || startsAt < t - 5 * 60000) throw new HttpError(400, 'Pick a start time that hasn’t passed');
      if (startsAt > t + MEETUP_AHEAD_MS) throw new HttpError(400, 'Meetups can be planned up to 2 weeks ahead');
      const minutes = Number(b.minutes);
      if (!MEETUP_DURATIONS.includes(minutes)) throw new HttpError(400, `Meetups last 30 min to ${MEETUP_DURATIONS.at(-1) / 60} hours`);
      if (mq.hostedOpen.get(u.email, t).n >= MEETUP_MAX_HOSTED) throw new HttpError(400, `You can host up to ${MEETUP_MAX_HOSTED} meetups at a time`);
      const token = randToken(12);
      const start = Math.max(startsAt, t);
      const tz = Number.isFinite(Number(b.tzOffset)) && Math.abs(Number(b.tzOffset)) <= 14 * 60 ? Number(b.tzOffset) : 0;
      db.transaction(() => {
        const info = mq.insert.run(token, u.email, name, place?.lat ?? null, place?.lng ?? null, place?.name || null, start, start + minutes * 60000, t);
        db.prepare('UPDATE neerly_meetups SET tz_offset = ? WHERE id = ?').run(tz, info.lastInsertRowid);
        mq.join.run(info.lastInsertRowid, u.email, t);
        if (start - t <= MEETUP_REMIND_MS) mq.reminded.run(info.lastInsertRowid);
      })();
      count('meetup:created');
      console.log(`[neerly:meetup] ${u.email} created ${token} (${minutes} min)`);
      return json(res, 200, { meetup: meetupView(mq.byToken.get(token), u) }), true;
    }

    const mm = p.match(/^\/neerly\/meetups\/([A-Za-z0-9_-]{8,64})(?:\/([a-z-]+))?$/);
    if (!mm) return false;
    const [, token, action] = mm;
    const m0 = loadMeetup(token);
    if (blocked(authUser(req)?.email, m0.host_email)) throw new HttpError(404, 'This meetup doesn’t exist anymore'); // v1.0
    // Past its end: mark it ended (the sweep does this too) so every view agrees.
    if (!m0.ended_at && m0.ends_at <= now()) { mq.end.run(m0.ends_at, m0.id); endMeetupShares(m0, m0.ends_at); }
    const m = mq.byId.get(m0.id);

    if (!action && M === 'GET') {
      const viewer = authUser(req);
      // v0.9.1: a signed-in person opening the invite keeps it in their Meetups list until they answer
      if (viewer && meetupLive(m) && !mq.member.get(m.id, viewer.email)) mq.invite.run(m.id, viewer.email, now());
      return json(res, 200, { meetup: meetupView(m, viewer) }), true;
    }

    const u = requireUser(req);
    if (action === 'join' && M === 'POST') {
      if (!meetupLive(m)) throw new HttpError(410, 'This meetup has ended');
      if (!mq.member.get(m.id, u.email)) {
        if (mq.count.get(m.id).n >= MEETUP_MAX_MEMBERS) throw new HttpError(400, `This meetup is full (${MEETUP_MAX_MEMBERS} people)`);
        mq.join.run(m.id, u.email, now());
        mq.uninvite.run(m.id, u.email);
        pushTo(m.host_email, { title: `🙌 ${u.name} joined ${m.name}`, body: `${mq.count.get(m.id).n} going`, url: meetupAppLink(m), tag: `mjoin-${m.token}` });
        count('meetup:joined');
      }
      return json(res, 200, { meetup: meetupView(m, u) }), true;
    }
    if (action === 'decline' && M === 'POST') {
      mq.uninvite.run(m.id, u.email);
      return json(res, 200, { ok: true }), true;
    }
    // v1.0: take an ended meetup off your list (the host removes it for everyone; it would go a day later anyway).
    if (action === 'dismiss' && M === 'POST') {
      const host = m.host_email === u.email;
      if (meetupLive(m)) throw new HttpError(400, host ? 'End the meetup first' : 'Leave the meetup first');
      if (host) deleteMeetup(m.id); else { mq.leave.run(m.id, u.email); mq.uninvite.run(m.id, u.email); }
      return json(res, 200, { ok: true }), true;
    }
    const me = requireMember(m, u);

    // v1.2 §29.4 — photos in a meetup. Members only, which requireMember above has already settled:
    // a meetup is a closed group, so unlike a share there is no link-holder to think about.
    if (action === 'photos' && M === 'GET') {
      return json(res, 200, { photos: photoList(q.photosOfMeet.all(m.id)) }), true;
    }
    if (action === 'photos' && M === 'POST') {
      if (!meetupLive(m)) return json(res, 410, { error: 'This meetup has ended' }), true;
      if ((q.photoNMeet.get(m.id)?.n || 0) >= PHOTOS_PER_MEETUP)
        return json(res, 409, { error: `A meetup can hold ${PHOTOS_PER_MEETUP} photos` }), true;
      const raw = await readRaw(req, PHOTO_MAX_BYTES);
      const clean = stripJpegMeta(raw);
      if (!clean) return json(res, 400, { error: 'That photo wasn’t an image we could read' }), true;
      const file = crypto.randomBytes(16).toString('hex') + '.jpg';
      try { fs.writeFileSync(photoFile(file), clean); }
      catch (e) {
        console.warn('[neerly:photos] write failed:', e.message);
        return json(res, 500, { error: 'Couldn’t save that photo' }), true;
      }
      q.photoAdd.run(file, null, m.id, u.email, u.name || 'Someone', clean.length, now());
      count('photo:add:meetup');
      return json(res, 200, { photos: photoList(q.photosOfMeet.all(m.id)) }), true;
    }

    if (action === 'go' && M === 'POST') {
      if (!meetupLive(m)) throw new HttpError(410, 'This meetup has ended');
      const t = now();
      if (t < meetupOpenAt(m)) throw new HttpError(400, 'You can start sharing from an hour before the meetup');
      const { lat, lng, accuracy, tzOffset, client: shareClient } = await readBody(req);
      if (!validCoord(lat, lng)) throw new HttpError(400, 'We couldn’t get your location');
      const cur = memberShare(me);
      if (cur && isActive(cur)) return json(res, 200, { share: senderView(cur), meetup: meetupView(m, u) }), true;
      const stoken = randToken(18);
      const note = m.place_name || m.name;
      for (const old of q.openSharesFor.all(u.email)) finalizeShare(old, t); // one live share at a time
      const created = db.transaction(() => {
        const info = q.insertShare.run(stoken, u.email, u.name, t, m.ends_at, Number(lat), Number(lng), numOrNull(accuracy), t, 'way', note, 1);
        addTrailPoint(info.lastInsertRowid, Number(lat), Number(lng), numOrNull(accuracy), t);
        if (m.place_lat != null) {
          q.setDest.run(m.place_lat, m.place_lng, note, info.lastInsertRowid);
          // v1.0.2: a meetup is armed from the start, unlike a share you set up yourself. The pin is a
          // rendezvous everyone is converging on, so getting there is the whole point and tapping
          // "I'm on my way" while already at the restaurant should read as arrived — see the afterMove
          // call below. A solo share's pin is your own destination, where "I'm already there" is a
          // state worth broadcasting for an hour, which is why that path arms on the way out instead.
          q.setAway.run(t, info.lastInsertRowid);
        }
        mq.setMeetup.run(m.id, info.lastInsertRowid);
        mq.setShare.run(info.lastInsertRowid, me.id);
        countShareStart(u.email, t, Number(tzOffset), shareClient);
        return q.shareByToken.get(stoken);
      })();
      checkBadges(u.email);
      refreshWeather(created);
      pushMembers(m, u.email, { title: `👣 ${u.name} is on the way`, body: `${m.name}${m.place_name ? ' · ' + m.place_name : ''}`, tag: `mgo-${m.token}-${u.username || ''}` });
      count('meetup:go');
      console.log(`[neerly:meetup] ${u.email} is on the way to ${m.token}`);
      // Already there? (They tapped it at the place.)
      const fresh = afterMove(created, null, t);
      return json(res, 200, { share: senderView(fresh), meetup: meetupView(mq.byId.get(m.id), u) }), true;
    }

    if (action === 'status' && M === 'POST') {
      const { status } = await readBody(req);
      if (!['out', 'going'].includes(status)) throw new HttpError(400, 'Unknown status');
      if (status === 'out') {
        const s = memberShare(me); if (s && isActive(s)) finalizeShare(s, now());
        if (me.status !== 'out') pushMembers(m, u.email, { title: `😕 ${u.name} can’t make it`, body: m.name, tag: `mout-${m.token}` });
      }
      mq.setStatus.run(status, me.id);
      return json(res, 200, { meetup: meetupView(mq.byId.get(m.id), u) }), true;
    }

    if (action === 'say' && M === 'POST') {
      const { msg } = await readBody(req);
      if (!MEETUP_MSGS.includes(msg)) throw new HttpError(400, 'Pick one of the quick messages');
      const t = now();
      if (me.msg_at && t - me.msg_at < MEETUP_MSG_GAP_MS) return json(res, 429, { error: 'Give it a few seconds' }), true;
      mq.setMsg.run(msg, t, me.id);
      pushMembers(m, u.email, { title: `💬 ${u.name}: ${msg}`, body: m.name, tag: `msay-${m.token}`, ttl: 1800 });
      count('meetup:say');
      return json(res, 200, { meetup: meetupView(mq.byId.get(m.id), u) }), true;
    }

    if (action === 'invite' && M === 'POST') {
      if (!meetupLive(m)) throw new HttpError(410, 'This meetup has ended');
      // By @username, or (v1.0) by saved contact id: the page may not know a contact's username or address.
      const { usernames, contacts } = await readBody(req);
      const names = [...new Set((Array.isArray(usernames) ? usernames : []).map(normUsername).filter(Boolean))].slice(0, MEETUP_MAX_MEMBERS);
      const ids = [...new Set((Array.isArray(contacts) ? contacts : []).map(Number).filter(Number.isInteger))].slice(0, MEETUP_MAX_MEMBERS);
      if (!names.length && !ids.length) throw new HttpError(400, 'Add someone’s @username');
      const sent = [], missing = [], notOnNeerly = [];
      const invite = (email, label) => {
        sent.push(label);
        if (mq.member.get(m.id, email) || blocked(u.email, email) || blocked(m.host_email, email)) return; // v1.0: blocks stay silent
        if (!mq.invite.run(m.id, email, now()).changes) return;   // already invited: no second buzz
        pushTo(email, { title: `📍 ${u.name} invited you to ${m.name}`, body: `${meetupWhen(m)}${m.place_name ? ' · ' + m.place_name : ''}. Tap to join.`, url: meetupAppLink(m), tag: `minvite-${m.token}` })
          .then(nDev => { if (!nDev) inviteEmail(m, u, email); });
      };
      for (const n of names) {
        const v = q.userByUsername.get(n);
        if (!v || v.email === u.email || blocked(u.email, v.email)) { missing.push(n); continue; }
        invite(v.email, n);
      }
      for (const id of ids) {
        const c = q.contactById.get(u.email, id);
        if (!c || c.email === u.email) continue;
        if (!q.userByEmail.get(c.email)) { notOnNeerly.push(id); continue; }
        invite(c.email, c.nickname || c.uname || (c.email_known ? c.email : 'them'));
      }
      count('meetup:invite');
      return json(res, 200, { sent, missing, notOnNeerly }), true;
    }

    if (action === 'leave' && M === 'POST') {
      if (m.host_email === u.email) throw new HttpError(400, 'You’re the host: end the meetup instead');
      const s = memberShare(me); if (s && isActive(s)) finalizeShare(s, now());
      mq.leave.run(m.id, u.email);
      return json(res, 200, { ok: true }), true;
    }

    if (action === 'end' && M === 'POST') {
      if (m.host_email !== u.email) throw new HttpError(403, 'Only the host can end the meetup');
      const t = now();
      if (mq.end.run(t, m.id).changes) {
        endMeetupShares(m, t);
        pushMembers(m, u.email, { title: `👋 ${m.name} has ended`, body: 'Everyone’s sharing has stopped.', tag: `mend-${m.token}` });
      }
      return json(res, 200, { meetup: meetupView(mq.byId.get(m.id), u) }), true;
    }

    if (action === 'remove' && M === 'POST') {
      if (m.host_email !== u.email) throw new HttpError(403, 'Only the host can remove people');
      const { username } = await readBody(req);
      const v = q.userByUsername.get(normUsername(username));
      if (!v || v.email === u.email) throw new HttpError(400, 'Pick someone in the meetup');
      const r = mq.member.get(m.id, v.email);
      if (r) { const s = memberShare(r); if (s && isActive(s)) finalizeShare(s, now()); mq.leave.run(m.id, v.email); }
      return json(res, 200, { meetup: meetupView(mq.byId.get(m.id), u) }), true;
    }

    throw new HttpError(404, 'Not found');
  }

  // ── Router ────────────────────────────────────────────────────────────────
  async function route(req, res, url) {
    const p = url.pathname;
    const M = req.method;

    // ---- v1.0.2: Universal Links / Android App Links ----
    // Share links carry their preview card from this server, so this host is the one people
    // actually tap. Claiming it here is what lets the app open instead of a browser.
    // Both files must come back as application/json over HTTPS with no redirect.
    // Written with res directly, not json(): that helper adds a serverNow field to every reply,
    // which would turn Android's required top-level array into an object and fail verification.
    if ((p === '/.well-known/apple-app-site-association' || p === '/.well-known/assetlinks.json') && (M === 'GET' || M === 'HEAD')) {
      const body = p.endsWith('assetlinks.json')
        ? ANDROID_FINGERPRINTS.map((fp) => ({
            relation: ['delegate_permission/common.handle_all_urls'],
            target: { namespace: 'android_app', package_name: ANDROID_PACKAGE, sha256_cert_fingerprints: [fp] },
          }))
        : { applinks: { details: [{ appIDs: [`${IOS_TEAM_ID}.${IOS_BUNDLE_ID}`],
            components: [{ '/': '/neerly/p/*' }, { '/': '/neerly/m/*' }] }] } };
      // v1.1: answer HEAD as well as GET. These two files are fetched by other people's
      // verifiers, not by our own client, and a 404 to a HEAD probe looks exactly like a missing
      // file. Nothing is known to verify by HEAD, but the asymmetry is a trap for whoever next
      // checks these URLs by hand, so it is removed rather than explained.
      const payload = JSON.stringify(body);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'public, max-age=3600',
        'Content-Length': Buffer.byteLength(payload) });
      res.end(M === 'HEAD' ? '' : payload);
      return;
    }

    // ---- Auth ----
    if (p === '/neerly/auth/signup' && M === 'POST') {
      const { name, email, password, username, avatar, ref, client, source } = await readBody(req);
      const e = norm(email), n = clean(name, 40);
      if (!n) throw new HttpError(400, 'Please add your name');
      if (!isEmail(e)) throw new HttpError(400, 'That email doesn’t look right');
      if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'Password needs at least 8 characters');
      if (password.length > 200) throw new HttpError(400, 'Password is too long');
      if (q.userByEmail.get(e)) throw new HttpError(409, 'There’s already an account for that email — try signing in');
      let un;
      if (username != null && String(username).trim() !== '') {
        un = normUsername(username);
        const problem = usernameProblem(un);
        if (problem) return json(res, 400, { error: problem, field: 'username' });
        if (usernameTaken(un)) return json(res, 409, { error: `@${un} is taken — how about @${suggestUsername(un)}?`, field: 'username', suggestion: suggestUsername(un) });
      } else un = suggestUsername(e); // recipient sign-up path has no username field
      const av = AVATARS.includes(avatar) ? avatar : null;
      // v0.5: a sign-up that came through someone's share link counts toward their Connector badge.
      const refShare = ref ? q.shareByToken.get(String(ref)) : null;
      const referrer = refShare && refShare.sender_email !== e && q.userByEmail.get(refShare.sender_email) ? refShare.sender_email : null;
      const salt = randToken(16);
      q.insertUser.run(e, n, hashPassword(password, salt), salt, now(), now(), un, av, referrer);
      q.ensureStats.run(e);
      if (referrer) checkBadges(referrer);
      count('signup'); if (av) count('buddy:' + av); if (referrer) count('signup:from-link');
      count('signup@' + clientOf(client)); // v1.0: website, Home Screen app, iPhone app or Android app
      if (typeof source === 'string' && /^[a-z0-9:_-]{1,40}$/i.test(source)) count('source:' + source.toLowerCase());
      console.log(`[neerly:auth] signup ${e} @${un}`);
      return json(res, 200, { token: newSession(e), user: publicUser(q.userByEmail.get(e)) });
    }

    if (p === '/neerly/auth/signin' && M === 'POST') {
      const { email, password } = await readBody(req);
      const u = q.userByEmail.get(norm(email));
      if (!u || typeof password !== 'string' || !checkPassword(password, u)) {
        throw new HttpError(401, 'Email or password isn’t right');
      }
      q.touchUser.run(now(), u.email);
      return json(res, 200, { token: newSession(u.email), user: publicUser(u) });
    }

    if (p === '/neerly/auth/signout' && M === 'POST') {
      const m = (req.headers['authorization'] || '').match(/^Bearer\s+(.+)$/i);
      if (m) q.delSession.run(m[1].trim());
      return json(res, 200, { ok: true });
    }

    if (p === '/neerly/auth/forgot' && M === 'POST') {
      const { email } = await readBody(req);
      const u = q.userByEmail.get(norm(email));
      if (u) {
        const token = randToken(32);
        q.insertReset.run(token, u.email, now() + RESET_MS);
        await resetEmail(u.email, token);
      }
      // Same answer either way so this can't be used to probe for accounts.
      return json(res, 200, { ok: true });
    }

    if (p === '/neerly/auth/reset' && M === 'POST') {
      const { token, password } = await readBody(req);
      const row = q.reset.get(String(token || ''), now());
      if (!row) throw new HttpError(400, 'That reset link has expired or was already used');
      if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'Password needs at least 8 characters');
      const salt = randToken(16);
      q.setPassword.run(hashPassword(password, salt), salt, row.email);
      q.useReset.run(row.token);
      q.setVerified.run(now(), row.email); // v0.7a: the reset link reached their inbox, so the address is theirs
      q.delSessionsFor.run(row.email); // sign out everywhere else
      const u = q.userByEmail.get(row.email);
      return json(res, 200, { token: newSession(u.email), user: publicUser(u) });
    }

    if (p === '/neerly/me' && M === 'GET') {
      const u = requireUser(req);
      const active = q.activeShareFor.get(u.email, now());
      checkBadges(u.email); // catches badges earned while offline (e.g. watched counts, friends joining)
      count('open@' + clientOf(url.searchParams.get('c'))); // v1.0: app opens by platform
      return json(res, 200, { user: publicUser(u), stats: statsFor(u.email), badges: badgeView(u.email), unlocked: unlockedFor(u.email), activeShare: active ? senderView(active) : null });
    }

    // ---- v0.7a: email confirmation ----
    if (p === '/neerly/me/verify-email' && M === 'POST') {
      const u = requireUser(req);
      if (u.email_verified_at) return json(res, 200, { ok: true, alreadyVerified: true });
      const last = q.lastVerify.get(u.email);
      if (last && now() - last.created_at < VERIFY_COOLDOWN) return json(res, 200, { ok: true, recentlySent: true });
      const token = randToken(32);
      q.insertVerify.run(token, u.email, now(), now() + VERIFY_MS);
      await verifyEmail(u.email, token);
      return json(res, 200, { ok: true });
    }
    if (p === '/neerly/auth/verify' && M === 'POST') {
      // No sign-in needed: the link may be opened on another device. It only confirms the address.
      const { token } = await readBody(req);
      const row = q.verifyToken.get(String(token || ''), now());
      if (!row) throw new HttpError(400, 'That confirmation link has expired. Send a new one from the Watching tab.');
      q.setVerified.run(now(), row.email);
      q.delVerifyFor.run(row.email);
      console.log(`[neerly:auth] email confirmed ${row.email}`);
      const me = authUser(req);
      return json(res, 200, { ok: true, email: row.email, user: me && me.email === row.email ? publicUser(q.userByEmail.get(me.email)) : null });
    }

    // ---- v0.7a: Watching — every live share sent to me, for one map ----
    // ?look=1 means the Watching tab is open, so the senders see this person as watching.
    // Without it (the tab badge checking in the background) nothing is marked.
    if (p === '/neerly/watching' && M === 'GET') {
      const u = requireUser(req);
      if (!u.email_verified_at) return json(res, 403, { error: 'Confirm your email to see who’s sharing with you', needsVerify: true });
      const look = url.searchParams.get('look') === '1';
      const t = now();
      const bySender = new Map();
      for (const row of q.watchingFor.all(u.email, t, u.email)) if (!bySender.has(row.sender_email) && !blocked(u.email, row.sender_email)) bySender.set(row.sender_email, row);
      const friends = [];
      for (const share of bySender.values()) {
        if (look) {
          if (!share.r_opened) {
            q.ensureStats.run(share.sender_email); firstOpen(share.sender_email); q.statsWatched.run(share.sender_email); checkBadges(share.sender_email);
            pushWatching(share, recipLabel({ email: share.r_email, nickname: share.r_nick, handle: share.r_handle, hidden: share.r_hidden }));
          }
          q.pingRecipient.run(t, t, share.rid);
          refreshWeather(share);
        }
        const sender = q.userByEmail.get(share.sender_email);
        const look2 = lookFor(sender);
        friends.push({
          token: share.token, r: share.r_view,
          name: share.sender_name, username: sender?.username || null,
          avatar: sender?.avatar || null, outfit: look2.outfit,
          mode: share.mode || 'way', note: share.note || '', showLocation: !!share.show_loc,
          weather: weatherOf(share), dest: share.show_loc ? destOf(share) : null, eta: share.show_loc ? etaOf(share) : null, // v0.8
          location: share.show_loc && share.lat != null ? { lat: share.lat, lng: share.lng, accuracy: share.accuracy, at: share.loc_at } : null,
          startedAt: share.started_at, expiresAt: share.expires_at,
        });
      }
      return json(res, 200, { friends });
    }

    if (p === '/neerly/me/badges/seen' && M === 'POST') {
      const u = requireUser(req);
      q.seeBadges.run(now(), u.email);
      return json(res, 200, { badges: badgeView(u.email) });
    }

    // v0.5: outfit, trail style and app icon — only unlocked items are accepted.
    if (p === '/neerly/me/look' && M === 'POST') {
      const u = requireUser(req);
      const body = await readBody(req);
      const un = unlockedFor(u.email);
      const cur = parseOutfit(u.outfit);
      const outfit = {};
      for (const slot of OUTFIT_SLOTS) {
        const v = body.outfit && slot in body.outfit ? body.outfit[slot] : cur[slot];
        if (v == null || v === '') continue;
        if (!un[slot].includes(v)) throw new HttpError(400, 'That item isn’t unlocked yet');
        outfit[slot] = v;
      }
      const trail = body.trailStyle !== undefined ? body.trailStyle : (u.trail_style || DEFAULT_TRAIL);
      if (!un.trail.includes(trail)) throw new HttpError(400, 'That trail isn’t unlocked yet');
      const icon = body.appIcon !== undefined ? body.appIcon : (u.app_icon || 'classic');
      if (!un.icon.includes(icon)) throw new HttpError(400, 'That icon isn’t unlocked yet');
      for (const slot of OUTFIT_SLOTS) if (outfit[slot] && outfit[slot] !== cur[slot]) count(`outfit:${outfit[slot]}`);
      if (trail !== (u.trail_style || DEFAULT_TRAIL)) count('trail:' + trail);
      q.setLook.run(JSON.stringify(outfit), trail, icon, u.email);
      return json(res, 200, { user: publicUser(q.userByEmail.get(u.email)) });
    }

    // Username check / suggestion. ?u= checks a wanted name; ?email= suggests one from an email.
    if (p === '/neerly/username' && M === 'GET') {
      const me = authUser(req);
      const except = me?.email;
      const wanted = url.searchParams.get('u');
      if (wanted != null && wanted !== '') {
        const un = normUsername(wanted);
        const problem = usernameProblem(un);
        const taken = !problem && usernameTaken(un, except);
        return json(res, 200, {
          username: un, available: !problem && !taken,
          problem: problem || (taken ? `@${un} is taken` : null),
          suggestion: problem || taken ? suggestUsername(problem ? usernameBase(un) : un, except) : un,
        });
      }
      const em = norm(url.searchParams.get('email'));
      return json(res, 200, { suggestion: suggestUsername(em || 'buddy', except) });
    }

    if (p === '/neerly/me/profile' && M === 'POST') {
      const u = requireUser(req);
      const body = await readBody(req);
      const n = body.name !== undefined ? clean(body.name, 40) : u.name;
      if (!n) throw new HttpError(400, 'Please add your name');
      let un = u.username;
      if (body.username !== undefined) {
        un = normUsername(body.username);
        const problem = usernameProblem(un);
        if (problem) return json(res, 400, { error: problem, field: 'username' });
        if (usernameTaken(un, u.email)) return json(res, 409, { error: `@${un} is taken — how about @${suggestUsername(un, u.email)}?`, field: 'username', suggestion: suggestUsername(un, u.email) });
      }
      let av = u.avatar;
      if (body.avatar !== undefined) {
        if (!AVATARS.includes(body.avatar)) throw new HttpError(400, 'Pick one of the buddies');
        av = body.avatar;
      }
      if (av !== u.avatar) count('buddy:' + av);
      q.setProfile.run(n, un, av, u.email);
      return json(res, 200, { user: publicUser(q.userByEmail.get(u.email)) });
    }

    // v1.0: the one-time "Show your location on a map?" answer. Off again means the page asks before the next share.
    if (p === '/neerly/me/consent' && M === 'POST') {
      const u = requireUser(req);
      const { on } = await readBody(req);
      db.prepare('UPDATE neerly_users SET map_consent_at = ? WHERE email = ?').run(on ? now() : null, u.email);
      count(on ? 'consent:yes' : 'consent:off');
      return json(res, 200, { user: publicUser(q.userByEmail.get(u.email)) });
    }

    if (p === '/neerly/me/password' && M === 'POST') {
      const u = requireUser(req);
      const { current, password } = await readBody(req);
      if (typeof current !== 'string' || !checkPassword(current, u)) throw new HttpError(400, 'Your current password isn’t right');
      if (typeof password !== 'string' || password.length < 8) throw new HttpError(400, 'New password needs at least 8 characters');
      if (password.length > 200) throw new HttpError(400, 'Password is too long');
      const salt = randToken(16);
      q.setPassword.run(hashPassword(password, salt), salt, u.email);
      const tok = (req.headers['authorization'] || '').replace(/^Bearer\s+/i, '').trim();
      q.delOtherSessions.run(u.email, tok); // other devices sign out; this one stays in
      return json(res, 200, { ok: true });
    }

    if (p === '/neerly/me/delete' && M === 'POST') {
      const u = requireUser(req);
      const { password } = await readBody(req);
      if (typeof password !== 'string' || !checkPassword(password, u)) throw new HttpError(400, 'Password isn’t right');
      deleteAccount(u.email);
      console.log(`[neerly:auth] deleted account ${u.email}`);
      return json(res, 200, { ok: true });
    }

    // ---- v0.8: the in-app notifications list (kept 7 days; the user can clear it any time) ----
    if (p === '/neerly/inbox' && M === 'GET') {
      const u = requireUser(req);
      const unread = q.inboxUnread.get(u.email).n;
      if (url.searchParams.get('count') === '1') return json(res, 200, { unread });
      return json(res, 200, { unread, items: q.inbox.all(u.email).map(x => ({ id: x.id, kind: x.kind, title: x.title, body: x.body || '', url: x.url || '', at: x.created_at, read: !!x.read_at })) });
    }
    if (p === '/neerly/inbox/read' && M === 'POST') {
      const u = requireUser(req);
      q.inboxRead.run(now(), u.email);
      return json(res, 200, { ok: true, unread: 0 });
    }
    if (p === '/neerly/inbox/clear' && M === 'POST') {
      const u = requireUser(req);
      q.inboxClear.run(u.email);
      return json(res, 200, { ok: true, items: [], unread: 0 });
    }

    // ---- v0.8: link previews that name the sender ----
    // Share links point here (when NEERLY_LINK_BASE is set). Messages and WhatsApp read the tags and the
    // card image; people are sent straight on to the live page with the same share and recipient.
    const pv = p.match(/^\/neerly\/p\/([A-Za-z0-9_-]{8,64})(\.png)?$/);
    if (pv && M === 'GET') {
      const share0 = q.shareByToken.get(pv[1]);
      if (!share0) { res.writeHead(302, { Location: PAGE_URL }); res.end(); return; }
      const share = endIfExpired(share0);
      const sender = q.userByEmail.get(share.sender_email);
      const info = { senderName: share.sender_name, note: share.note || '', mode: share.mode || 'way', showLocation: !!share.show_loc,
        active: isActive(share), expiresAt: share.expires_at, senderAvatar: sender?.avatar || null, senderOutfit: lookFor(sender).outfit };
      if (pv[2]) {
        // The card image. Cached a few minutes per share (it only changes with the text, buddy or end).
        const key = JSON.stringify([info.senderName, info.note, info.mode, info.showLocation, info.active, info.senderAvatar, info.senderOutfit, Math.round((info.expiresAt - now()) / 300000)]);
        let hit = previewCache.get(share.token);
        if (!hit || hit.key !== key) {
          hit = { key, png: renderPng(previewSvg(info)) };
          previewCache.set(share.token, hit);
          if (previewCache.size > 300) previewCache.delete(previewCache.keys().next().value);
        }
        res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'public, max-age=300' });
        res.end(hit.png);
        return;
      }
      const r = url.searchParams.get('r');
      const dest = `${share.mode === 'now' && NOW_PAGE_URL !== PAGE_URL ? NOW_PAGE_URL : PAGE_URL}?share=${share.token}${r && /^[A-Za-z0-9_-]{6,40}$/.test(r) ? `&r=${r}` : ''}`;
      const { title, sub } = previewText(info);
      const img = `${LINK_BASE || ''}/neerly/p/${share.token}.png`;
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      res.end(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · Neerly</title>
<meta name="description" content="${esc(sub)}. Opens in your browser. No app, no sign-up. It ends on its own.">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(sub)}. Opens in your browser. No app, no sign-up. It ends on its own.">
<meta property="og:image" content="${esc(img)}"><meta property="og:image:width" content="1200"><meta property="og:image:height" content="630">
<meta property="og:type" content="website"><meta property="og:site_name" content="Neerly"><meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${esc(dest)}">
<script>location.replace(${JSON.stringify(dest)});</script>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#fffaf6;font-family:system-ui,-apple-system,sans-serif;color:#6b5a50}a{color:#c94a18;font-weight:600}</style>
</head><body><p><a href="${esc(dest)}">Open Neerly</a></p></body></html>`);
      return;
    }

    // ---- v0.7b: push notifications ----
    // The public key the browser needs to subscribe. No sign-in needed (it's public).
    if (p === '/neerly/push/key' && M === 'GET') {
      return json(res, 200, { key: VAPID.publicKey });
    }
    // Turn notifications on for this device. A device belongs to one account at a time.
    if (p === '/neerly/me/push' && M === 'POST') {
      const u = requireUser(req);
      const { subscription, native } = await readBody(req);
      // v1.0: the native app sends its APNs / FCM token instead of a web push subscription.
      if (native) {
        const platform = String(native.platform || ''), token = String(native.token || '');
        if (!['ios', 'android'].includes(platform) || !/^[A-Za-z0-9:_.-]{20,400}$/.test(token)) throw new HttpError(400, 'That notification setup didn’t work. Try again.');
        nativeUpsert.run(token, u.email, platform, now());
        count('push:on@' + platform);
        const mine = nativeFor.all(u.email);
        for (const d of mine.slice(0, Math.max(0, mine.length - MAX_PUSH_SUBS))) nativeDel.run(d.token);
        console.log(`[neerly:push] ${u.email} turned notifications on in the ${platform} app`);
        return json(res, 200, { ok: true, devices: Math.min(mine.length, MAX_PUSH_SUBS) });
      }
      const ep = String(subscription?.endpoint || ''), k = subscription?.keys || {};
      let host = '';
      try { const pu = new URL(ep); host = pu.protocol === 'https:' ? pu.hostname : ''; } catch {}
      if (!host || ep.length > 1000 || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || k.p256dh.length > 200 || k.auth.length > 100) {
        throw new HttpError(400, 'That notification setup didn’t work. Try again.');
      }
      q.upsertPushSub.run(u.email, ep, k.p256dh, k.auth, now());
      count('push:on@web');
      const subs = q.pushSubsFor.all(u.email);
      for (const s of subs.slice(0, Math.max(0, subs.length - MAX_PUSH_SUBS))) q.delPushSub.run(s.endpoint); // oldest devices go first
      console.log(`[neerly:push] ${u.email} turned notifications on (${Math.min(subs.length, MAX_PUSH_SUBS)} device(s))`);
      return json(res, 200, { ok: true, devices: Math.min(subs.length, MAX_PUSH_SUBS) });
    }
    if (p === '/neerly/me/push/delete' && M === 'POST') {
      const u = requireUser(req);
      const { endpoint, native } = await readBody(req);
      if (native) nativeDelMine.run(String(native), u.email); // v1.0
      else q.delPushSubMine.run(String(endpoint || ''), u.email);
      return json(res, 200, { ok: true });
    }
    // A test notification, so people can see it works (from the Profile screen).
    if (p === '/neerly/me/push/test' && M === 'POST') {
      const u = requireUser(req);
      const n = await pushTo(u.email, { title: '🦊 Notifications are on', body: 'You’ll hear from Neerly when someone watches, reacts or shares with you.', tag: 'test', ttl: 300 });
      return json(res, 200, { ok: true, devices: n });
    }

    // ---- v0.7b: quick starts (presets) ----
    // Each one is a share the user set up: name, mode, duration, optional destination or status, people.
    // Its link (?preset=…) opens Neerly ready to go, for an iPhone Shortcut or a home-screen bookmark.
    if (p === '/neerly/presets' && M === 'GET') {
      const u = requireUser(req);
      return json(res, 200, { presets: q.presets.all(u.email).map(presetOut) });
    }
    if (p === '/neerly/presets' && M === 'POST') {
      const u = requireUser(req);
      const body = await readBody(req);
      const name = clean(body.name, PRESET_NAME_MAX);
      if (!name) throw new HttpError(400, 'Give it a name, like “Gym” or “Home from work”');
      const mode = String(body.mode || 'way');
      if (!MODES.includes(mode)) throw new HttpError(400, 'Unknown share mode');
      const minutes = Number(body.minutes);
      if (!durationsFor().includes(minutes)) throw new HttpError(400, durationError());
      const note = cleanNote(body.note) || null;
      const showLoc = mode === 'way' ? 1 : body.showLocation === false ? 0 : 1;
      if (mode === 'now' && !showLoc && !note) throw new HttpError(400, 'Add what you’re up to, or show where you are');
      // People are kept as the page sends them: { email } or { contact: id } (friends added by @username).
      const people = [];
      for (const r of Array.isArray(body.people) ? body.people.slice(0, MAX_RECIPIENTS) : []) {
        if (r?.contact != null && q.contactById.get(u.email, Number(r.contact))) people.push({ contact: Number(r.contact) });
        else if (isEmail(norm(r?.email)) && norm(r.email) !== u.email) people.push({ email: norm(r.email) });
      }
      if (body.pid) {
        const cur = q.presetByPid.get(String(body.pid), u.email);
        if (!cur) throw new HttpError(404, 'That quick start is gone');
        q.updatePreset.run(name, mode, minutes, note, showLoc, JSON.stringify(people), cur.pid, u.email);
        return json(res, 200, { preset: presetOut(q.presetByPid.get(cur.pid, u.email)), presets: q.presets.all(u.email).map(presetOut) });
      }
      if (q.presets.all(u.email).length >= MAX_PRESETS) throw new HttpError(400, `You can keep up to ${MAX_PRESETS} quick starts. Remove one first.`);
      const pid = randToken(9);
      q.insertPreset.run(pid, u.email, name, mode, minutes, note, showLoc, JSON.stringify(people), now());
      return json(res, 200, { preset: presetOut(q.presetByPid.get(pid, u.email)), presets: q.presets.all(u.email).map(presetOut) });
    }
    if (p === '/neerly/presets/delete' && M === 'POST') {
      const u = requireUser(req);
      const { pid } = await readBody(req);
      q.delPreset.run(String(pid || ''), u.email);
      return json(res, 200, { presets: q.presets.all(u.email).map(presetOut) });
    }

    // ---- Contacts ----
    if (p === '/neerly/contacts' && M === 'GET') {
      const u = requireUser(req);
      return json(res, 200, { contacts: contactsFor(u.email) });
    }

    // Add someone by email, or (v0.7b) by @username. A friend added by username keeps their address private.
    if (p === '/neerly/contacts' && M === 'POST') {
      const u = requireUser(req);
      const { email, username, nickname } = await readBody(req);
      const nick = clean(nickname, 40) || null;
      if (username != null && String(username).trim() !== '') {
        const un = normUsername(username);
        const friend = un ? q.userByEmail.get(q.userByUsername.get(un)?.email || '') : null;
        if (!friend || blocked(u.email, friend.email)) throw new HttpError(404, `No one on Neerly is @${un || '…'}. Check the spelling, or add their email instead.`);
        if (friend.email === u.email) throw new HttpError(400, 'That’s you');
        q.upsertContact.run(u.email, friend.email, nick, now(), 0);
        return json(res, 200, { contact: contactOut(q.contactByEmail.get(u.email, friend.email)), contacts: contactsFor(u.email) });
      }
      const e = norm(email);
      if (!isEmail(e)) throw new HttpError(400, 'That email doesn’t look right');
      if (e === u.email) throw new HttpError(400, 'That’s your own email');
      q.upsertContact.run(u.email, e, nick, now(), 1);
      return json(res, 200, { contact: contactOut(q.contactByEmail.get(u.email, e)), contacts: contactsFor(u.email) });
    }

    // v1.5 §35.2 — which of these addresses already have a Neerly account.
    //
    // The page sends ONLY the addresses the user picked, never the address book. Bulk-uploading a
    // contact list to look for matches would be disclosing other people's data on behalf of someone
    // who cannot consent for them, and one extra tap avoids it entirely (§35.3).
    //
    // Expect a low hit rate and do not treat that as a fault: an account is identified by email and
    // username, there is no phone number in the schema, and most address-book cards carry a phone
    // and no email. Phone matching would need verified phone numbers on accounts, which is a larger
    // project than this one and is deliberately not here.
    if (p === '/neerly/contacts/match' && M === 'POST') {
      const u = requireUser(req);
      // Confirming an email costs a round trip, which is most of what makes bulk abuse tedious.
      if (!u.email_verified_at) return json(res, 403, { error: 'Confirm your email to find people you know', needsVerify: true });

      const t0 = now();
      const lim = matchLimits.get(u.email) || { calls: 0, callsAt: t0, addrs: 0, addrsAt: t0 };
      if (t0 - lim.callsAt > 3600000) { lim.calls = 0; lim.callsAt = t0; }
      if (t0 - lim.addrsAt > 86400000) { lim.addrs = 0; lim.addrsAt = t0; }

      const body = await readBody(req);
      const asked = Array.isArray(body?.emails) ? body.emails : [];
      if (asked.length > MATCH_BATCH_MAX) throw new HttpError(400, `Too many at once — ${MATCH_BATCH_MAX} is the most`);

      // De-duplicate and drop anything that is not an address before any counting, so a caller
      // cannot burn somebody else's quota with rubbish or spend their own on repeats.
      const seen = new Set();
      for (const raw of asked) {
        const e = norm(raw);
        if (isEmail(e) && e !== u.email) seen.add(e);
      }
      const emails = [...seen];

      lim.calls++;
      lim.addrs += emails.length;
      matchLimits.set(u.email, lim);
      if (matchLimits.size > 5000) matchLimits.clear();
      if (lim.calls > MATCH_CALLS_HOUR)  return json(res, 429, { error: 'Too many looks for now. Try again later.' }), true;
      if (lim.addrs > MATCH_ADDRS_DAY)   return json(res, 429, { error: 'That is a lot of looking for one day. Try again tomorrow.' }), true;

      // Matches only. Never a per-address yes/no, and never an echo of what was asked: an absent
      // address is simply absent, which is what stops the answer being a clean oracle reading.
      const matches = [];
      for (const e of emails) {
        const f = q.userByEmail.get(e);
        if (!f || f.email === u.email || blocked(u.email, f.email)) continue;
        matches.push({ email: f.email, name: f.name, username: f.username || null, avatar: f.avatar || null });
      }
      count('contacts:match');
      return json(res, 200, { matches, asked: emails.length });
    }

    if (p === '/neerly/contacts/delete' && M === 'POST') {
      const u = requireUser(req);
      const { id } = await readBody(req);
      q.delContact.run(u.email, Number(id));
      return json(res, 200, { contacts: contactsFor(u.email) });
    }

    // ---- v1.0: blocking. The page names who to block the way it knows them: a saved contact, an @username,
    // the sender of a share sent to me, a watcher on my own share, or the host of a meetup. ----
    if (p === '/neerly/blocks' && M === 'GET') {
      const u = requireUser(req);
      return json(res, 200, { blocks: blocksFor(u.email) });
    }
    if (p === '/neerly/blocks' && M === 'POST') {
      const u = requireUser(req);
      const b = await readBody(req);
      let email = null, label = null;
      if (b.contact != null) {
        const c = q.contactById.get(u.email, Number(b.contact));
        if (c) { email = c.email; label = c.nickname || blockLabel(c.email, c.email_known ? c.email : '@' + (c.uname || '…')); }
      } else if (b.username != null) {
        const v = q.userByUsername.get(normUsername(b.username));
        if (v) { email = v.email; label = blockLabel(v.email); }
      } else if (b.share != null && b.recipient != null) {
        const s = loadOwnedShare(String(b.share), u);
        const r = q.recipients.all(s.id).find(x => x.id === Number(b.recipient));
        if (r) { email = r.email; label = blockLabel(r.email, r.handle ? '@' + r.handle : r.hidden ? (r.nickname || 'Someone') : (r.nickname ? `${r.nickname} · ${r.email}` : r.email)); }
      } else if (b.share != null) {
        const s = q.shareByToken.get(String(b.share));
        if (s) { email = s.sender_email; label = blockLabel(s.sender_email, s.sender_name); }
      } else if (b.meetup != null) {
        const mt = mq.byToken.get(String(b.meetup));
        if (mt) { email = mt.host_email; label = blockLabel(mt.host_email); }
      }
      if (!email) throw new HttpError(404, 'We couldn’t find that person');
      if (email === u.email) throw new HttpError(400, 'That’s you');
      bq.add.run(u.email, email, label || 'Someone', now());
      applyBlock(u.email, email);
      count('block');
      console.log(`[neerly:block] ${u.email} blocked someone`);
      return json(res, 200, { ok: true, label: label || 'Someone', blocks: blocksFor(u.email), contacts: contactsFor(u.email) });
    }
    if (p === '/neerly/blocks/delete' && M === 'POST') {
      const u = requireUser(req);
      const { id } = await readBody(req);
      bq.del.run(u.email, Number(id));
      return json(res, 200, { blocks: blocksFor(u.email) });
    }
    // v1.0.2: report a person or something they wrote. Goes to us by email and sits in the
    // dashboard; the person reported is never told. Optionally about nobody in particular.
    if (p === '/neerly/reports' && M === 'POST') {
      const u = requireUser(req);
      const b = await readBody(req);
      const reason = REPORT_REASONS[String(b.reason || '')] ? String(b.reason) : 'other';
      const note = String(b.note || '').trim().slice(0, 2000);
      // A quiet limit so a stuck tap can't flood the inbox.
      if ((rq.sinceBy.get(u.email, now() - 3600e3) || {}).n >= 10) throw new HttpError(429, 'Thanks, we’ve got your reports. Please give us a little time.');
      let target = null, label = null;
      if (b.contact != null) {
        const c = q.contactById.get(u.email, Number(b.contact));
        if (c) { target = c.email; label = c.nickname || blockLabel(c.email, c.email_known ? c.email : '@' + (c.uname || '…')); }
      } else if (b.username != null) {
        const v = q.userByUsername.get(normUsername(String(b.username)));
        if (v) { target = v.email; label = blockLabel(v.email); }
      } else if (b.share != null && b.recipient != null) {
        const s = loadOwnedShare(String(b.share), u);
        const r = q.recipients.all(s.id).find(x => x.id === Number(b.recipient));
        if (r) { target = r.email; label = blockLabel(r.email, r.handle ? '@' + r.handle : (r.nickname || 'Someone')); }
      } else if (b.share != null) {
        const s = q.shareByToken.get(String(b.share));
        if (s) { target = s.sender_email; label = blockLabel(s.sender_email, s.sender_name); }
      } else if (b.meetup != null) {
        const mt = mq.byToken.get(String(b.meetup));
        if (mt) { target = mt.host_email; label = blockLabel(mt.host_email); }
      }
      rq.add.run(u.email, target, label, reason, note || null, now());
      count('report');
      console.log(`[neerly:report] ${reason}${target ? ' about someone' : ''}`);
      const esc = (s) => String(s == null ? '' : s).replace(/[<>&]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;' }[c]));
      const isBug = reason === 'bug';
      sendEmail(REPORT_EMAIL, `${isBug ? 'Neerly feedback' : 'Neerly report'}: ${REPORT_REASONS[reason]}`,
        `<p><b>${esc(REPORT_REASONS[reason])}</b></p>
         <p>From: ${esc(u.email)}${u.username ? ' (@' + esc(u.username) + ')' : ''}${isBug ? '' : `<br>
         About: ${target ? esc(label || target) + ' &lt;' + esc(target) + '&gt;' : 'nobody in particular'}`}</p>
         ${note ? `<p>What they said:<br>${esc(note).replace(/\n/g, '<br>')}</p>` : ''}
         <p style="color:#888;font-size:13px">${isBug ? 'Dashboard → Reports keeps a copy.' : 'Dashboard → Reports. Blocking is separate: this report alone changes nothing for either person.'}</p>`,
        'report').catch(() => {});
      return json(res, 200, { ok: true });
    }

    // ---- Create share ----
    if (p === '/neerly/shares' && M === 'POST') {
      const u = requireUser(req);
      const { minutes, recipients, lat, lng, accuracy, shareBack, tzOffset, mode: rawMode, note: rawNote, showLocation, dest: rawDest, late: rawLate, client: shareClient } = await readBody(req);
      // v0.6: mode defaults to 'way' so older pages keep working.
      const mode = rawMode == null ? 'way' : String(rawMode);
      if (!MODES.includes(mode)) throw new HttpError(400, 'Unknown share mode');
      // v1.1: a destination is accepted whatever the mode. Naming a place is something people do
      // whether they are already there or on their way, and the old guard — which refused a
      // destination outright in 'now' — is what made the same word mean two different things
      // depending on a tab the sender was not thinking about.
      const dest = rawDest ? parseDest({ dest: rawDest }) : null;
      if (rawDest && !dest) throw new HttpError(400, 'That destination pin doesn’t look right');
      const late = dest && rawLate ? parseLate({ late: rawLate }) : null;
      if (rawLate && dest && !late) throw new HttpError(400, 'Pick when you expect to arrive and how long to wait');
      const note = cleanNote(rawNote) || dest?.name || null;
      const showLoc = mode === 'way' ? true : showLocation !== false; // On my way always shows the map
      if (!durationsFor().includes(Number(minutes))) throw new HttpError(400, durationError());
      if (showLoc && !validCoord(lat, lng)) throw new HttpError(400, 'We couldn’t get your location');
      if (mode === 'now' && !showLoc && !note) throw new HttpError(400, 'Add what you’re up to, or show where you are');
      const rs = collectRecipients(u, recipients);
      // v0.5 one-tap share back: the server looks up the original sender, so their
      // address is never shown to whoever holds the link. It isn't saved as a contact either.
      let original = null, countBack = false;
      if (shareBack) {
        original = q.shareByToken.get(String(shareBack));
        if (!original || blocked(u.email, original.sender_email)) throw new HttpError(404, 'That share link doesn’t exist anymore');
        if (original.sender_email === u.email) throw new HttpError(400, 'That’s your own share');
        const refTime = original.ended_at || original.expires_at;
        if (now() - Math.min(refTime, now()) > SHARE_BACK_WINDOW) throw new HttpError(410, 'That share is too old to share back to. Start a new share instead.');
        const last = q.lastShareBack.get(original.id, u.email);
        if (last && now() - last.created_at < SHARE_BACK_COOLDOWN) throw new HttpError(429, `You just shared back with ${original.sender_name}. Give it a few minutes.`);
        countBack = !last; // share-backs count once per original share
        const e = original.sender_email;
        const i = rs.findIndex(r => r.email === e);
        if (i >= 0) rs.splice(i, 1);
        rs.unshift({ email: e, nickname: original.sender_name, hidden: 1, handle: null, known: false });
      }
      if (rs.length > MAX_RECIPIENTS) throw new HttpError(400, `Up to ${MAX_RECIPIENTS} people per share`);
      // Recipients are optional: a link-only share (pasted into WhatsApp) is fine.

      const t = now();
      const token = randToken(18);
      for (const old of q.openSharesFor.all(u.email)) finalizeShare(old, t); // one live share at a time
      const created = db.transaction(() => {
        // A hidden location is never stored, not even for a moment.
        const info = q.insertShare.run(token, u.email, u.name, t, t + Number(minutes) * 60000,
          showLoc ? Number(lat) : null, showLoc ? Number(lng) : null, showLoc ? numOrNull(accuracy) : null, showLoc ? t : null,
          mode, note, showLoc ? 1 : 0);
        if (mode === 'way') addTrailPoint(info.lastInsertRowid, Number(lat), Number(lng), numOrNull(accuracy), t);
        if (dest) {
          q.setDest.run(dest.lat, dest.lng, note, info.lastInsertRowid);
          armArrival(info.lastInsertRowid, { lat: Number(lat), lng: Number(lng) }, dest, t, accuracy); // v1.0.2
        }
        if (late) q.setLate.run(1, t + late.byMin * 60000, late.graceMin, info.lastInsertRowid);
        countShareStart(u.email, t, Number(tzOffset), shareClient);
        for (const r of rs) {
          q.insertRecipient.run(info.lastInsertRowid, r.email, r.nickname, randToken(12), r.hidden, r.handle);
          if (!r.hidden) q.upsertContact.run(u.email, r.email, r.nickname, t, r.known ? 1 : 0); // remember for next time
        }
        if (original) {
          q.insertShareBack.run(original.id, u.email, info.lastInsertRowid, t);
          if (countBack) q.statsShareBack.run(u.email);
        }
        return q.shareByToken.get(token);
      })();
      const newBadges = checkBadges(u.email);
      refreshWeather(created);
      count('share:' + mode); if (dest) count('share:dest'); if (late) count('share:late'); if (original) count('share:back');

      // Email in the background so the sender's screen isn't waiting on Resend.
      // v0.7b: people with Neerly also get a notification. Someone picked by @username gets the
      // notification instead of an email when they have notifications on (otherwise the email).
      for (const r of q.recipients.all(created.id)) deliverShare(created, r, !!r.hidden && !!original);
      console.log(`[neerly:share] ${u.email} started ${minutes}m ${mode}${showLoc ? '' : ' (no location)'} share ${token} → ${rs.length} recipient(s)${original ? ' (share back)' : ''}`);
      return json(res, 200, { share: senderView(created), newBadges, shareBackTo: original ? original.sender_name : null });
    }

    // ---- v0.9: meetups, invite previews, usage counts ----
    if (p.startsWith('/neerly/meetups') || p.startsWith('/neerly/m/') || p.startsWith('/neerly/admin') || p === '/neerly/event' || p === '/neerly/content' || p.startsWith('/neerly/buddies')) {
      if (await meetupRoute(req, res, url, p, M)) return;
    }

    // ---- One photo (v1.2 §29.4) ----
    // The bytes, a delete, and a report. Holding the share link is what authorises seeing a photo,
    // the same thing that authorises seeing the map, so there is nothing new to sign in to.
    const pm = p.match(/^\/neerly\/photos\/(\d+)(?:\/(report|delete))?$/);
    if (pm) {
      const id = Number(pm[1]);
      const sub = pm[2];
      const row = q.photoById.get(id);
      if (!row) throw new HttpError(404, 'That photo is gone');
      const share = row.share_id ? q.shareById.get(row.share_id) : null;
      const meet = row.meetup_id ? mq.byId.get(row.meetup_id) : null;
      // A share photo is authorised by holding the link. A meetup photo is not: a meetup is a closed
      // group, so it takes an account that is actually in it.
      const byLink = () => !!share && url.searchParams.get('t') === share.token;
      const byMembership = () => {
        if (!meet) return false;
        const who = authUser(req);
        return !!(who && mq.member.get(meet.id, who.email));
      };
      const maySee = () => byLink() || byMembership();

      if (!sub && M === 'GET') {
        if (!maySee()) throw new HttpError(404, 'That photo is gone');
        let buf;
        try { buf = fs.readFileSync(photoFile(row.file)); }
        catch { throw new HttpError(404, 'That photo is gone'); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': buf.length,
          'Cache-Control': 'private, max-age=300' });
        res.end(buf);
        return;
      }
      // A POST and not a DELETE, deliberately. The website and this relay are different origins,
      // and the CORS headers here allow GET, POST and OPTIONS — so a cross-origin DELETE is refused
      // by the browser before it is ever sent. Every other ending in this API is a POST action
      // (/stop, /arrived, /report), so this follows them rather than widening what CORS permits.
      if (sub === 'delete' && M === 'POST') {
        // Whoever added it, or whoever owns the share it is on.
        const u = requireUser(req);
        const owner = (share && share.sender_email === u.email) || (meet && meet.host_email === u.email);
        if (u.email !== row.by_email && !owner) throw new HttpError(404, 'That photo is gone');
        try { fs.unlinkSync(photoFile(row.file)); } catch {}
        q.photoDel.run(id);
        count('photo:del');
        return json(res, 200, { photos: share ? photoList(q.photosOfShare.all(share.id)) : meet ? photoList(q.photosOfMeet.all(meet.id)) : [] });
      }
      if (sub === 'report' && M === 'POST') {
        // Anyone holding the link can report, signed in or not: the point is that it is easy.
        if (!maySee()) throw new HttpError(404, 'That photo is gone');
        q.photoReport.run(id);
        count('photo:report');
        console.warn(`[neerly:photos] photo ${id} reported (${share ? 'share ' + share.token : 'meetup ' + (meet && meet.token)})`);
        return json(res, 200, { ok: true });
      }
    }

    // ---- Share sub-routes ----
    const m = p.match(/^\/neerly\/shares\/([A-Za-z0-9_-]{8,64})(?:\/([a-z-]+))?$/);
    if (m) {
      const [, token, action] = m;

      // Public recipient view — also acts as the recipient's "ping".
      if (!action && M === 'GET') {
        let share = q.shareByToken.get(token);
        if (!share || blocked(authUser(req)?.email, share.sender_email)) throw new HttpError(404, 'This link doesn’t match a share');
        share = endIfExpired(share);
        const active = isActive(share);
        const r = url.searchParams.get('r');
        const viewer = url.searchParams.get('v');
        const au = authUser(req);
        let recipient = null;
        if (r) {
          recipient = q.recipientByView.get(share.id, r);
        } else if (au && active && au.email !== share.sender_email) {
          // v1.2 §32.6 — Bug B. Opening a share link while signed in used to leave no trace but a
          // link-view count and an entry in an in-memory map, so the Watch tab — which is built from
          // "shares where I am a recipient" — could never list a sender who had reached you by link
          // rather than by invitation. Navigating away from the link screen then cost you the only
          // view that showed them, and the link in the SMS was the only way back. So: become a
          // recipient of the share, the way opening a live meetup link already makes you a member.
          //
          // hidden = 1, and no nickname or handle, so the sender learns exactly what they learned
          // before and no more — "Someone is watching", with the address masked. Telling them who
          // it is would be friendlier and is deliberately not done here: it is a change to what a
          // link reveals about the person who opens it, not part of this bug.
          q.insertRecipient.run(share.id, au.email, null, randToken(12), 1, null); // OR IGNORE: UNIQUE(share_id, email)
          recipient = q.recipientByEmail.get(share.id, au.email);
          if (recipient) count('share:adopt');
        }
        if (recipient && active) {
          if (!recipient.opened_at) {
            q.ensureStats.run(share.sender_email); firstOpen(share.sender_email); q.statsWatched.run(share.sender_email); checkBadges(share.sender_email);
            pushWatching(share, recipLabel(recipient)); // v0.7b: "👀 Mom is watching", even with the phone locked
          }
          q.pingRecipient.run(now(), now(), recipient.id);
        } else if (!r && viewer && active && /^[A-Za-z0-9_-]{6,40}$/.test(viewer)) {
          if (!anonViewers.has(share.id)) anonViewers.set(share.id, new Map());
          anonViewers.get(share.id).set(viewer, now());
          if (!anonSeen.has(share.id)) anonSeen.set(share.id, new Set());
          const seen = anonSeen.get(share.id);
          if (!seen.has(viewer) && seen.size < 500) {
            if (!seen.size) pushWatching(share, 'Someone'); // the first link viewer only, so a group chat doesn't buzz 20 times
            seen.add(viewer);
            q.incLinkViews.run(share.id);
            q.ensureStats.run(share.sender_email); firstOpen(share.sender_email); q.statsWatched.run(share.sender_email); checkBadges(share.sender_email);
          }
        }
        const sender = q.userByEmail.get(share.sender_email);
        refreshWeather(share);
        return json(res, 200, {
          share: {
            senderName: share.sender_name,
            mode: share.mode || 'way',
            note: share.note || '',
            showLocation: !!share.show_loc,
            weather: weatherOf(share),
            senderAvatar: sender?.avatar || null,
            senderOutfit: lookFor(sender).outfit,
            senderTrail: lookFor(sender).trail,
            canShareBack: now() - Math.min(share.ended_at || share.expires_at, now()) <= SHARE_BACK_WINDOW,
            reactions: REACTIONS, // v0.7b
            dest: active ? destOf(share) : null, eta: active ? etaOf(share) : null, arrivedAt: share.arrived_at || null, arrivedBy: share.arrived_at ? (share.arrived_by || 'geo') : null, // v0.8, v1.1
            active,
            startedAt: share.started_at,
            expiresAt: share.expires_at,
            endedAt: share.ended_at,
            location: active && share.lat != null ? { lat: share.lat, lng: share.lng, accuracy: share.accuracy, at: share.loc_at } : null,
            distanceM: Math.round(share.distance_m || 0),
            ...(active ? trailSlice(share.id, url.searchParams.get('t')) : { trail: [], trailFrom: 0, trailCount: 0 }),
            summary: active ? null : { minutes: shareSummary(share).minutes, distanceM: Math.round(share.distance_m || 0) },
          },
          // Lets the expired screen pre-fill the email of a recipient we already know.
          // v1.2 §29.4: the photos ride along with the poll the watcher already makes, so a photo
          // added mid-share appears without a second request and without anything to refresh.
          photos: photoList(q.photosOfShare.all(share.id)),
          recipient: recipient ? { email: recipient.email, nickname: recipient.nickname } : null,
        });
      }

      if (action === 'status' && M === 'GET') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        refreshWeather(share);
        return json(res, 200, { share: senderView(share, url.searchParams.get('t'), url.searchParams.get('rx')) });
      }

      if (action === 'location' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        const { lat, lng, accuracy, trailFrom, rxFrom, battery } = await readBody(req);
        if (Number.isFinite(Number(battery)) && battery !== null && Number(battery) >= 0 && Number(battery) <= 1) q.setBattery.run(Number(battery), share.id);
        // Right now with the location hidden: nothing is stored, whatever the page sends.
        if (!share.show_loc) return json(res, 200, { share: senderView(share, trailFrom, rxFrom) });
        if (!validCoord(lat, lng)) throw new HttpError(400, 'Invalid location');
        const t = now();
        db.transaction(() => {
          q.setLocation.run(Number(lat), Number(lng), numOrNull(accuracy), t, share.id);
          if ((share.mode || 'way') === 'way') addTrailPoint(share.id, Number(lat), Number(lng), numOrNull(accuracy), t);
        })();
        const fresh = afterMove(q.shareByToken.get(token), share, t); // v0.8: speed, "5 min away", arrival
        refreshWeather(fresh);
        return json(res, 200, { share: senderView(fresh, trailFrom, rxFrom) });
      }

      // v0.6: change the "Heading to…" / status text while the share runs.
      if (action === 'note' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        const note = cleanNote((await readBody(req)).note) || null;
        if (!note && share.mode === 'now' && !share.show_loc) throw new HttpError(400, 'Add what you’re up to');
        q.setNote.run(note, share.id);
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0) });
      }

      // v0.8: set, change or clear the destination while the share runs (On my way only).
      if (action === 'dest' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        // v1.1: removed with the share-screen merge. A destination used to be refused here unless the
        // share was 'way', which meant the same share could be given a place at creation but not a
        // minute later. Creation accepts one in either mode now, so this has to as well.
        const body = await readBody(req);
        if (body.clear) {
          q.setDest.run(null, null, share.note, share.id);
          q.setAway.run(null, share.id); // v1.0.2: no destination, nothing armed
          q.setLate.run(0, null, null, share.id);
        } else {
          const dest = parseDest(body);
          if (!dest) throw new HttpError(400, 'Drop a pin for where you’re going');
          q.setDest.run(dest.lat, dest.lng, dest.name || share.note, share.id);
          // v1.0.2: re-arm against where the sender is now. Adding a pin for the place you are already
          // standing in used to end the share on the next fix.
          armArrival(share.id, { lat: share.lat, lng: share.lng }, dest, now(), share.accuracy);
        }
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0) });
      }

      // v0.8: the sender's own ETA: { minutes } ("I'll be there in 18 min") or { clear: true } (back to the estimate).
      // With the late check on, the typed time becomes the expected arrival time.
      if (action === 'eta' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        if (share.mode !== 'way') throw new HttpError(400, 'ETAs are for On my way shares');
        const body = await readBody(req);
        if (body.clear) q.setEtaAt.run(null, share.id);
        else {
          const m = Number(body.minutes);
          if (!Number.isInteger(m) || m < 1 || m > ETA_MAX_MIN) throw new HttpError(400, 'Type the minutes, from 1 to 600');
          const at = now() + m * 60000;
          q.setEtaAt.run(at, share.id);
          q.lateDueToEta.run(at, share.id);
        }
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0) });
      }

      // v0.8: "Let them know if I'm late": turn on (needs a destination), add time, or turn off.
      if (action === 'late' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        const body = await readBody(req);
        if (body.action === 'off') q.setLate.run(0, null, null, share.id);
        else if (body.action === 'extend') {
          if (!share.late_on) throw new HttpError(400, '“Let them know if I’m late” isn’t on');
          if (!LATE_EXTEND.includes(Number(body.minutes))) throw new HttpError(400, 'Add 10, 15 or 30 minutes');
          q.extendLate.run(Math.max(share.late_due, now()) + Number(body.minutes) * 60000, share.id);
        } else {
          if (share.dest_lat == null && !share.eta_at) throw new HttpError(400, 'Set a destination or your ETA first');
          const late = parseLate(body);
          if (!late) throw new HttpError(400, 'Pick when you expect to arrive and how long to wait');
          q.setLate.run(1, now() + late.byMin * 60000, late.graceMin, share.id);
        }
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0) });
      }

      // v0.7b.1: add people to a share that's already running (they get the same email or notification).
      if (action === 'recipients' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        const existing = q.recipients.all(share.id);
        const rs = collectRecipients(u, (await readBody(req)).recipients, new Set(existing.map(r => r.email)));
        if (!rs.length) throw new HttpError(400, 'Pick someone who isn’t on this share yet');
        if (existing.length + rs.length > MAX_RECIPIENTS) throw new HttpError(400, `Up to ${MAX_RECIPIENTS} people per share`);
        const t = now();
        db.transaction(() => {
          for (const r of rs) {
            q.insertRecipient.run(share.id, r.email, r.nickname, randToken(12), 0, r.handle);
            q.upsertContact.run(u.email, r.email, r.nickname, t, r.known ? 1 : 0);
          }
        })();
        const added = new Set(rs.map(r => r.email));
        for (const r of q.recipients.all(share.id)) if (added.has(r.email)) deliverShare(share, r, false);
        checkBadges(u.email); // "My People" counts everyone you've shared with
        console.log(`[neerly:share] ${u.email} added ${rs.length} to ${token}`);
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0), added: rs.length });
      }

      if (action === 'extend' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended', share: senderView(share) });
        const { minutes } = await readBody(req);
        if (!DURATIONS.includes(Number(minutes))) throw new HttpError(400, durationError());
        const cap = share.started_at + MAX_SHARE_MS;
        const next = Math.min(share.expires_at + Number(minutes) * 60000, cap);
        if (next <= share.expires_at) throw new HttpError(400, 'Shares can run up to 4 hours in total');
        q.extendShare.run(next, share.id);
        return json(res, 200, { share: senderView(q.shareByToken.get(token), 0), capped: next === cap });
      }

      // v1.1 - "I've arrived". People were ending a share by hand because they had got there, and
      // the watchers saw it go quiet with no idea which it was. Arrival already existed and already
      // told them -- but only for a share with a pin, because only then is there something to
      // arrive at. This is the same ending, said by the sender instead of observed.
      //
      // Deliberately NOT merged into /stop. To a watcher the two mean different things: arriving is
      // reassurance, stopping is withdrawal. Somebody ending a share quietly -- which is a thing
      // Neerly must stay safe for -- should never be made to send a celebration they did not mean.
      // v1.2 §29.4 — photos on a share. The sender adds them; anyone holding the link can see them.
      if (action === 'photos' && M === 'GET') {
        const share = q.shareByToken.get(token);
        if (!share) throw new HttpError(404, 'This link doesn’t match a share');
        return json(res, 200, { photos: photoList(q.photosOfShare.all(share.id)) });
      }
      if (action === 'photos' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has already ended' });
        if ((q.photoNShare.get(share.id)?.n || 0) >= PHOTOS_PER_SHARE)
          return json(res, 409, { error: `A share can hold ${PHOTOS_PER_SHARE} photos` });
        const raw = await readRaw(req, PHOTO_MAX_BYTES);
        // The client re-encodes through a canvas, so this should already be a clean JPEG. Strip it
        // again anyway, and refuse anything that is not one: a client is not a guarantee.
        const clean = stripJpegMeta(raw);
        if (!clean) return json(res, 400, { error: 'That photo wasn’t an image we could read' });
        const file = crypto.randomBytes(16).toString('hex') + '.jpg';
        try { fs.writeFileSync(photoFile(file), clean); }
        catch (e) {
          console.warn('[neerly:photos] write failed:', e.message);
          return json(res, 500, { error: 'Couldn’t save that photo' });
        }
        q.photoAdd.run(file, share.id, null, u.email, u.name || 'Someone', clean.length, now());
        count('photo:add');
        return json(res, 200, { photos: photoList(q.photosOfShare.all(share.id)) });
      }

      if (action === 'arrived' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        if (!isActive(share)) return json(res, 410, { error: 'This share has already ended' });
        const t2 = now();
        q.setArrived.run(t2, 'self', share.id);
        finalizeShare(share, t2);
        if (share.meetup_id) meetupArrived(share, t2);
        const where = share.note ? ` at ${share.note}` : '';
        // "says they've arrived", never a bare "arrived": this one is a claim, and a watcher who
        // is told it flatly has been told we checked when we did not.
        pushRecipients(share, { title: `🎉 ${share.sender_name} says they’ve arrived${where}`, body: 'Their share has ended.', tag: `arrived-${share.token}` });
        count('arrived:self');
        console.log(`[neerly:arrive] ${u.email} said they arrived ${token}`);
        return json(res, 200, { share: senderView(q.shareByToken.get(token)) });
      }
      if (action === 'stop' && M === 'POST') {
        const u = requireUser(req);
        const share = loadOwnedShare(token, u);
        finalizeShare(share, now());
        console.log(`[neerly:share] ${u.email} stopped ${token}`);
        return json(res, 200, { share: senderView(q.shareByToken.get(token)) });
      }

      // v0.7b: a reaction from someone watching (❤️ 👋 👍 😂). It pops above the buddy on the sender's
      // screen and buzzes their phone (at most every 20 s). Only the counts outlive the share.
      if (action === 'react' && M === 'POST') {
        let share = q.shareByToken.get(token);
        if (!share) throw new HttpError(404, 'This link doesn’t match a share');
        share = endIfExpired(share);
        if (!isActive(share)) return json(res, 410, { error: 'This share has ended' });
        const { emoji, r, v } = await readBody(req);
        if (!REACTIONS.includes(emoji)) throw new HttpError(400, 'Pick one of the reactions');
        const me = authUser(req);
        if (me && me.email === share.sender_email) throw new HttpError(400, 'That’s your own share');
        if (me && blocked(me.email, share.sender_email)) return json(res, 200, { ok: true }); // v1.0: silently dropped
        const recipient = r ? q.recipientByView.get(share.id, String(r)) : null;
        const viewer = !recipient && v && /^[A-Za-z0-9_-]{6,40}$/.test(String(v)) ? String(v) : null;
        if (!recipient && !me && !viewer) throw new HttpError(400, 'Open the share link first');
        const key = recipient ? 'r:' + recipient.id : me ? 'u:' + me.email : 'v:' + viewer;
        if (!reactLimits.has(share.id)) reactLimits.set(share.id, new Map());
        const lim = reactLimits.get(share.id).get(key) || { last: 0, n: 0 };
        const t = now();
        if (t - lim.last < REACT_GAP_MS || lim.n >= REACT_MAX) return json(res, 429, { error: 'Easy there! Give it a second.' });
        reactLimits.get(share.id).set(key, { last: t, n: lim.n + 1 });
        const name = recipient ? recipLabel(recipient) : me ? me.name : 'Someone';
        const counts = reactionCounts(share);
        counts[emoji] = (counts[emoji] || 0) + 1;
        db.transaction(() => { q.insertReaction.run(share.id, emoji, name, t, recipient ? recipient.id : null); q.setReactions.run(JSON.stringify(counts), share.id); })();
        if (t - (reactPushedAt.get(share.id) || 0) >= PUSH_REACT_GAP_MS) {
          reactPushedAt.set(share.id, t);
          pushTo(share.sender_email, { title: `${emoji} ${name === 'Someone' ? 'Someone reacted' : name}`, body: `${name === 'Someone' ? 'Someone' : 'They'} reacted to your share`, tag: `react-${share.token}`, ttl: 600 });
        }
        return json(res, 200, { ok: true });
      }

      if (action === 'request-update' && M === 'POST') {
        let share = q.shareByToken.get(token);
        if (!share) throw new HttpError(404, 'This link doesn’t match a share');
        share = endIfExpired(share);
        const body = await readBody(req);
        const signedIn = authUser(req);
        let email, name;
        if (signedIn) {
          email = signedIn.email; name = signedIn.name;
        } else {
          email = norm(body.email);
          if (!isEmail(email)) throw new HttpError(400, 'Add your email so they know who’s asking');
          const known = body.r ? q.recipientByView.get(share.id, String(body.r)) : null;
          name = clean(body.name, 40) || known?.nickname || email;
        }
        if (email === share.sender_email) throw new HttpError(400, 'That’s your own share');
        if (blocked(email, share.sender_email)) return json(res, 200, { ok: true, signedIn: !!signedIn }); // v1.0: silently dropped
        const last = q.lastRequest.get(share.id, email);
        if (last && now() - last.created_at < REQUEST_COOLDOWN) {
          return json(res, 200, { ok: true, alreadyAsked: true, signedIn: !!signedIn });
        }
        q.insertRequest.run(share.id, email, name, now());
        pushTo(share.sender_email, { title: `🙋 ${name} wants to know where you are`, body: 'Open Neerly if you’d like to share again. It’s up to you.', tag: `request-${share.token}` });
        await requestEmail(share, name);
        console.log(`[neerly:request] ${email} asked ${share.sender_email} for an update`);
        return json(res, 200, { ok: true, signedIn: !!signedIn });
      }
    }

    throw new HttpError(404, 'Not found');
  }

  function validCoord(lat, lng) {
    const a = Number(lat), b = Number(lng);
    return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a) <= 90 && Math.abs(b) <= 180 && lat !== null && lng !== null;
  }
  function numOrNull(v) { const n = Number(v); return v == null || !Number.isFinite(n) ? null : n; }

  // ── Public entry point ────────────────────────────────────────────────────
  // Returns true if the request was a /neerly route (handled), false otherwise.
  async function handle(req, res, url) {
    // v1.0.2: the two app-link files live at the root, not under /neerly/, because that is the
    // only place Apple and Google will look for them.
    if (!url.pathname.startsWith('/neerly/') && !url.pathname.startsWith('/.well-known/')) return false;
    try {
      await route(req, res, url);
    } catch (e) {
      if (res.headersSent) return true;
      if (e instanceof HttpError) json(res, e.status, { error: e.message });
      else { console.error('[neerly] error:', e); json(res, 500, { error: 'Something went wrong on our side' }); }
    }
    return true;
  }

  // ── Housekeeping: expire shares (and wipe their coordinates), purge tokens ──
  function sweep() {
    const t = now();
    const expired = q.expiredOpen.all(t);
    for (const sh of expired) finalizeShare(sh, sh.expires_at);
    const n = expired.length;
    if (n) console.log(`[neerly:sweep] expired ${n} share(s), location wiped`);
    q.purgeSessions.run(t);
    q.purgeResets.run(t);
    q.purgeVerify.run(t);
    checkLate(t);                             // v0.8
    checkNearByEta(t);
    meetupSweep(t);                           // v0.9
    snapshot(t);                              // v1.0: active accounts (numbers only)
    q.inboxPurge.run(t - INBOX_KEEP_MS);      // v0.8: the notifications list keeps a week
    for (const [shareId] of reactLimits) if (!q.shareById.get(shareId) || q.shareById.get(shareId).ended_at) reactLimits.delete(shareId);
    for (const [shareId, viewers] of anonViewers) {
      for (const [v, ts] of viewers) if (t - ts > WATCHING_MS * 3) viewers.delete(v);
      if (!viewers.size) anonViewers.delete(shareId);
    }
  }
  setInterval(sweep, Number(process.env.NEERLY_SWEEP_MS) || 30 * 1000).unref(); // tests use a shorter interval
  sweep();

  return { handle };
}
