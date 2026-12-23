// What a kiosk's last contact with the server says about it. Contact = any signed request from the kiosk agent: the 60-second
// heartbeat, a scan, a print. The server records it in kiosk_devices.last_seen_at.
//   LOCKED   a manager locked it (wins over everything)
//   INACTIVE not enrolled yet, waiting for a branch, or revoked: there is nothing to be online
//   UNKNOWN  the agent is older than 0.2.0 and sends no heartbeat, so silence proves nothing: it needs an update
//   ONLINE   heard from within 3 minutes
//   STALE    3 to 10 minutes ago
//   OFFLINE  more than 10 minutes ago, or never heard from
// "Online" means the agent on that PC reached the server recently. It does not say the printer or the scanner works.
const ONLINE_MS = 3 * 60e3;
const STALE_MS = 10 * 60e3;

// Agents from 0.2.0 send a heartbeat. An empty or unreadable version counts as older.
function sendsHeartbeat(version) {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version || ''));
  return !!m && (Number(m[1]) > 0 || Number(m[2]) >= 2);
}

function kioskState(device, nowMs = Date.now()) {
  if (device.locked_until && Date.parse(device.locked_until) > nowMs) return 'LOCKED';
  if (device.status !== 'ACTIVE') return 'INACTIVE';
  if (!sendsHeartbeat(device.agent_version)) return 'UNKNOWN';
  const seen = device.last_seen_at ? Date.parse(device.last_seen_at) : NaN;
  if (!Number.isFinite(seen)) return 'OFFLINE';
  const age = nowMs - seen;
  return age <= ONLINE_MS ? 'ONLINE' : age <= STALE_MS ? 'STALE' : 'OFFLINE';
}
const lastContactSeconds = (device, nowMs = Date.now()) => {
  const seen = device.last_seen_at ? Date.parse(device.last_seen_at) : NaN;
  return Number.isFinite(seen) ? Math.max(0, Math.round((nowMs - seen) / 1000)) : null;
};

module.exports = { kioskState, sendsHeartbeat, lastContactSeconds, ONLINE_MS, STALE_MS };
