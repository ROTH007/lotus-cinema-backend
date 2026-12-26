// Telegram, SEND-ONLY, to ONE private admin chat. No inbound webhook, no commands: nobody can subscribe by messaging the bot.
//   TELEGRAM_BOT_TOKEN      the bot token (Render environment variable, typed by the owner; never in git, logs, answers or the database)
//   TELEGRAM_ADMIN_CHAT_ID  the one authorized recipient (a private chat or private group id)
//   TELEGRAM_ENV_LABEL      TEST by default; every message starts with [TEST]. Only the value PRODUCTION (or LIVE) removes the label.
//   TELEGRAM_API_BASE       tests only: a local stub (http://127.0.0.1:port). Anything else that is not https is ignored.
// Telegram is never part of a business transaction: every send is best effort, has a timeout, never throws and is never awaited by a
// route that sells, refunds or approves. The token is part of Telegram's URL, so the URL and the error object are never logged: a failed
// send logs only the kind of message and an HTTP status or "timeout"/"network".
// Limits (all process-local, so they start again when the server restarts, and a sleeping Render instance forgets them):
//   - one message at a time, at least 1.1 s apart (Telegram allows about 1 message per second per chat), at most 20 waiting
//   - an alert key is claimed BEFORE the send, so two concurrent events for the same thing send once; a failed send releases the key
//   - a claimed key lasts 24 h: after a restart (or 24 h) a still-open item can be sent once more
//   - at most 30 alerts per hour; the rest are dropped and counted
const API_DEFAULT = 'https://api.telegram.org';
const TOKEN_RE = /^\d{6,}:[A-Za-z0-9_-]{30,}$/;
const CHAT_RE = /^-?\d{4,}$/;
const TIMEOUT_MS = 3000;
const QUEUE_MAX = 20;
const KEY_TTL_MS = 24 * 3600e3;
const KEYS_MAX = 500;
const ALERTS_PER_HOUR = 30;

let gapMs = 1100;
let tail = Promise.resolve();
let queued = 0;
let lastSendAt = 0;
const keys = new Map(); // alert key -> expires at
let alertTimes = [];
const state = { last: null, dropped: 0 };

function config() {
  const token = String(process.env.TELEGRAM_BOT_TOKEN || '').trim();
  const chat = String(process.env.TELEGRAM_ADMIN_CHAT_ID || '').trim();
  if (!TOKEN_RE.test(token) || !CHAT_RE.test(chat)) return null;
  let base = String(process.env.TELEGRAM_API_BASE || API_DEFAULT).trim().replace(/\/+$/, '');
  if (!/^https:\/\//.test(base) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base)) base = API_DEFAULT;
  const raw = String(process.env.TELEGRAM_ENV_LABEL || 'TEST').trim().toUpperCase();
  return { token, chat, base, label: raw === 'PRODUCTION' || raw === 'LIVE' ? '' : raw.slice(0, 12) || 'TEST' };
}

// what the screen may show: never the token, never the chat id
function status() {
  const c = config();
  return { configured: !!c, recipients: c ? 1 : 0, environment: c ? (c.label || 'PRODUCTION') : null, last: state.last, dropped: state.dropped };
}

async function post(c, text) {
  try {
    const res = await fetch(`${c.base}/bot${c.token}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS),
      body: JSON.stringify({ chat_id: c.chat, text, disable_web_page_preview: true }),
    });
    await res.arrayBuffer().catch(() => {});
    return res.ok ? { ok: true } : { ok: false, status: res.status };
  } catch (e) {
    return { ok: false, reason: e && e.name === 'TimeoutError' ? 'timeout' : 'network' };
  }
}

// Resolves { ok } and never rejects. Messages go out one after another.
function send(kind, text) {
  const c = config();
  if (!c) return Promise.resolve({ ok: false, reason: 'NOT_CONFIGURED' });
  if (queued >= QUEUE_MAX) { state.dropped += 1; return Promise.resolve({ ok: false, reason: 'QUEUE_FULL' }); }
  queued += 1;
  const run = async () => {
    try {
      const wait = gapMs - (Date.now() - lastSendAt);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const r = await post(c, c.label ? `[${c.label}] ${text}` : text);
      lastSendAt = Date.now();
      state.last = { kind, at: new Date().toISOString(), ok: r.ok };
      if (!r.ok) console.error(`telegram: ${kind} not sent (${r.status || r.reason})`);
      return r;
    } catch { return { ok: false, reason: 'error' }; } finally { queued -= 1; }
  };
  const p = tail.then(run);
  tail = p.then(() => {}, () => {});
  return p;
}

function claim(key) {
  const t = Date.now();
  if (keys.size >= KEYS_MAX) for (const [k, exp] of keys) if (exp <= t) keys.delete(k);
  if (keys.size >= KEYS_MAX) keys.delete(keys.keys().next().value);
  if ((keys.get(key) || 0) > t) return false;
  keys.set(key, t + KEY_TTL_MS);
  return true;
}

// An operational alert for one event `key` (same keys as GET /api/notifications). Sent at most once per key, never throws.
async function alert(key, text) {
  try {
    if (!config()) return { ok: false, reason: 'NOT_CONFIGURED' };
    if (!claim(key)) return { ok: false, reason: 'DUPLICATE' };
    const t = Date.now();
    alertTimes = alertTimes.filter((x) => t - x < 3600e3);
    if (alertTimes.length >= ALERTS_PER_HOUR) { state.dropped += 1; return { ok: false, reason: 'RATE_LIMITED' }; }
    alertTimes.push(t);
    const r = await send('alert', text);
    if (!r.ok) keys.delete(key); // not delivered: a later event may try again
    return r;
  } catch { return { ok: false, reason: 'error' }; }
}

// The system warnings the bell already shows: warning and critical ones only, each once per key.
async function alertWarnings(list) {
  for (const w of list || []) { const m = w && w.severity !== 'info' && text.system(w); if (m) await alert(m.key, m.text); }
}

// For the write paths: run after the answer is on its way, never awaited, never able to fail the caller.
function after(fn) {
  setImmediate(() => { try { Promise.resolve(fn()).catch(() => {}); } catch { /* telegram must never reach the caller */ } });
}

// ---- message text: English first, Khmer under it. Counts, branch names and status only: no customer, receipt, reason, note or amount per sale.
const money = (cents) => `${cents < 0 ? '-' : ''}$${(Math.abs(Number(cents) || 0) / 100).toFixed(2)}`;
const ppStamp = (d = new Date()) => new Date(d.getTime() + 7 * 3600e3).toISOString().slice(0, 16).replace('T', ' ');
const clip = (s) => String(s == null ? '' : s).replace(/[\r\n]+/g, ' ').slice(0, 60);

const text = {
  voidPending: ({ requestId, branch }) => ({
    key: `void-pending:${requestId}`,
    text: `A void request is waiting for approval.\nBranch: ${clip(branch)}\nDecide in the console: POS > Voids.\n\nមានសំណើលុបការលក់កំពុងរង់ចាំការអនុម័ត។\nសាខា៖ ${clip(branch)}`,
  }),
  closurePending: ({ requestId, branch, action }) => ({
    key: `closure-pending:${requestId}`,
    text: `A branch ${action === 'REOPEN' ? 'reopen' : 'temporary closure'} request is waiting for a decision.\nBranch: ${clip(branch)}\nDecide in the console: Branches.\n\nមានសំណើ${action === 'REOPEN' ? 'បើកសាខាឡើងវិញ' : 'បិទសាខាបណ្តោះអាសន្ន'}កំពុងរង់ចាំការសម្រេច។\nសាខា៖ ${clip(branch)}`,
  }),
  system: (w) => {
    const p = w.params || {};
    const en = {
      DB_DOWN: 'The database is not answering.',
      HEALTH_DEGRADED: 'The system health check reports a problem.',
      SECURITY_ATTENTION: `Unusual security activity: ${clip(p.event)} (${Number(p.lastHour) || 0} in the last hour).`,
      KIOSK_OFFLINE: `${Number(p.count) || 0} kiosk(s) offline${Array.isArray(p.labels) && p.labels.length ? `: ${p.labels.map(clip).join(', ')}` : ''}.`,
    }[w.code];
    if (!en) return null;
    return { key: w.key, text: `System warning (${w.severity}): ${en}\nSee the console: System Status.\n\nការព្រមានប្រព័ន្ធ៖ សូមមើល ស្ថានភាពប្រព័ន្ធ។` };
  },
  // HR-5b. Counts and branch names ONLY: never an employee name or number, phone, emergency contact, photo, card, ticket, reason or note. The builders read named
  // fields and turn every number with Number(); anything else a caller passes in is ignored.
  hrAccountOpen: ({ id, branch }) => ({
    key: `hr-account-open:${id}`, // the bell's key for the same event
    text: `An employment has ended but its sign-in account is still active.\nBranch: ${clip(branch || 'Head office')}\nDeactivate the account in the console: Manager Access.\n\nការងារបានបញ្ចប់ ប៉ុន្តែគណនីចូលប្រើនៅតែសកម្ម។\nសាខា៖ ${clip(branch || 'ការិយាល័យកណ្ដាល')}`,
  }),
  hrScanUnknown: ({ key, branch, count }) => ({
    key,
    text: `Cards that are not recognised keep being scanned at the staff scanner.\nBranch: ${clip(branch)}\n${Number(count) || 0} unknown cards in the last 10 minutes.\nCheck the scanner in the console: HR.\n\nកាតដែលមិនស្គាល់ត្រូវបានស្កេនម្ដងហើយម្ដងទៀតនៅម៉ាស៊ីនស្កេនបុគ្គលិក។\nសាខា៖ ${clip(branch)} · ${Number(count) || 0} ក្នុង ១០ នាទីចុងក្រោយ`,
  }),
  // null = could not be read: said so, never shown as 0
  hrSummary: ({ day, at = new Date(), workforce, onDuty, attention, branches = [] }) => {
    const n = (v) => (v == null ? 'not available' : String(Number(v) || 0));
    const km = (v) => (v == null ? 'មិនមាន' : String(Number(v) || 0));
    const w = workforce, d = onDuty, a = attention, l = w && w.lifecycle;
    const rows = branches.map((b) => `- ${clip(b.name)}: ${n(b.current)} staff, ${n(b.onDuty)} on duty, ${n(b.notArrived)} not arrived`);
    return [
      `HR summary so far today, ${day} (Phnom Penh time)`,
      `Report generated: ${ppStamp(at)} (Phnom Penh time). The day is not over; figures can still change.`,
      '',
      `Staff: ${n(w && w.current)} current (${n(w && w.active)} active, ${n(w && w.onLeave)} on leave)`,
      `On duty now: ${n(d && d.onDuty)} · not arrived: ${n(d && d.notArrived)} · late today: ${n(d && d.late)} · incomplete records: ${n(d && d.incomplete)}`,
      `Last 30 days: ${n(l && l.hired)} hired, ${n(l && l.ended)} ended, ${n(l && l.transfers)} transfers`,
      ...(rows.length ? ['', 'By branch:', ...rows] : []),
      '',
      `Needs attention: accounts to check ${n(a && a.accounts)} · without a photo ${n(a && a.withoutPhoto)} · without a card ${n(a && a.withoutCard)} · branches with no shift planned tomorrow ${n(a && Array.isArray(a.branchesWithoutShiftTomorrow) ? a.branchesWithoutShiftTomorrow.length : null)}`,
      'Counts only: no names. Open the console: HR.',
      '',
      `សង្ខេប HR ថ្ងៃនេះ ${day} (ម៉ោងភ្នំពេញ) បង្កើតនៅ ${ppStamp(at).slice(11)}`,
      `បុគ្គលិក ${km(w && w.current)} · កំពុងធ្វើការ ${km(d && d.onDuty)} · មិនទាន់មក ${km(d && d.notArrived)} · យឺត ${km(d && d.late)}`,
    ].join('\n');
  },
  test: (at = new Date()) => `Test message from the Lotus Cinema console.\nSent ${ppStamp(at)} (Phnom Penh time).\nIf you can read this, alerts and reports will arrive in this chat.\n\nសារសាកល្បងពីប្រព័ន្ធ Lotus Cinema។`,
  // POS only, never added to online revenue. `open` is "as of the generated time".
  report: ({ day, report, open, at = new Date() }) => {
    const rows = (report.byCinema || []).map((c) => `- ${clip(c.name)}: net ${money(c.netCents)} (${c.salesCount} sales, ${c.voidCount} refunds)`);
    return [
      `POS report so far today, ${day} (Phnom Penh time)`,
      `Report generated: ${ppStamp(at)} (Phnom Penh time). The day is not over; figures can still change.`,
      '',
      `Gross: ${money(report.grossCents)} (${report.salesCount} sales)`,
      `Refunds: ${money(report.voidCents)} (${report.voidCount} completed)`,
      `Net POS: ${money(report.netCents)}`,
      ...(rows.length ? ['', 'By branch:', ...rows] : []),
      '',
      `Waiting as of ${ppStamp(at).slice(11)}: ${open.pending.count} void request(s); ${open.approvedNotRefunded.count} approved, cash not yet returned.`,
      'POS cash sales only. Online bookings are not included or added.',
      '',
      `របាយការណ៍ POS ថ្ងៃនេះ ${day} (ម៉ោងភ្នំពេញ) បង្កើតនៅ ${ppStamp(at).slice(11)}`,
      `សរុប ${money(report.grossCents)} · សងប្រាក់ ${money(report.voidCents)} · សុទ្ធ ${money(report.netCents)}`,
    ].join('\n');
  },
};

const _test = { reset() { tail = Promise.resolve(); queued = 0; lastSendAt = 0; keys.clear(); alertTimes = []; state.last = null; state.dropped = 0; gapMs = 1100; }, setGap(ms) { gapMs = ms; } };

module.exports = { status, send, alert, alertWarnings, after, text, money, ppStamp, _test };
