// Phase 4 HR-5a: the HR Overview. ONE read-only, derived answer (no table, no migration, nothing stored) for the HR page, the Superadmin HR section and a manager's Staff tab.
//   GET /api/hr/overview        HR, SUPERADMIN (every branch, every part) | MANAGER (own branch; a head manager: every branch; roster tier only)
// Parts (each is null, and named in `unavailable`, when it cannot be read: the screen says "not available", never a fake 0):
//   workforce   current staff by branch / department (+ type, hires, endings, transfers for HR and Superadmin only)
//   onDuty      who is working NOW, from OPEN attendance records (hr/workforceStats.js: one person once, night shifts once, incomplete records apart)
//   attendance  today and the last 7 days by state, planned versus worked minutes (the attendance board's own tally; a shift counts on the day it starts)
//   attention   HR and Superadmin only: accounts needing action, incomplete records, staff without photo / card, branches with no shift tomorrow
//   scanner     HR and Superadmin only: today's scan counts (never who)
// Role and branch are read from the database on every request (scopedRole); the 15 s cache is keyed by tier + branch, so a manager can never be served another branch's answer.
// Counts and branch figures only: no name, phone, photo, card or note is in this answer.
const express = require('express');
const { getDb } = require('../db');
const { auth } = require('../config/auth');
const { ROLES } = require('../config/roles');
const { scopedRole } = require('../utils/managerScope');
const { asyncRouter } = require('../utils/asyncHandler');
const { shopNow } = require('../utils/shopTime');
const { branchesByCinema } = require('../utils/showtimeBranch');
const hr = require('./hr');
const W = require('../hr/workforceStats');

const CACHE_MS = 15_000;
const CACHE_MAX = 50;

module.exports = function createOverviewRouter({ now = () => Date.now(), partTimeoutMs = 4000 } = {}) {
  const router = asyncRouter(express.Router());
  const cache = new Map();
  const inflight = new Map();

  async function build(me, t) {
    const db = getDb();
    const stamp = shopNow(new Date(t)), today = stamp.slice(0, 10);
    const unavailable = [];
    const part = (name, fn) => new Promise((resolve) => {
      const timer = setTimeout(() => { unavailable.push(name); resolve(null); }, partTimeoutMs);
      Promise.resolve().then(fn).then((v) => { clearTimeout(timer); resolve(v); }, () => { clearTimeout(timer); unavailable.push(name); resolve(null); });
    });
    const cinemaId = me.priv ? null : me.cinemaId;
    const branchList = await branchesByCinema(db).then((m) => [...m.entries()].filter(([id]) => cinemaId == null || id === cinemaId).map(([id, b]) => ({ cinemaId: id, name: b.name, nameKm: b.nameKm || null, status: b.status })), () => null);
    if (!branchList) unavailable.push('branches');

    const [workforce, onDuty, attendance] = await Promise.all([
      part('workforce', () => W.workforce(db, { priv: me.priv, cinemaId, today })),
      part('onDuty', () => W.staffOnDuty(db, { cinemaId, now: stamp })),
      part('attendance', () => W.attendanceDays(db, { cinemaId, now: stamp, priv: me.priv })),
    ]);
    let attention, scanner;
    if (me.priv) {
      const subFails = [];
      [attention, scanner] = await Promise.all([
        part('attention', () => W.attention(db, { attentionFrom: hr.BASE, attentionWhere: hr.ATTENTION_SQL, branches: branchList || [], today, incomplete: onDuty ? onDuty.incomplete : null, partFails: subFails })),
        part('scanner', () => W.scannerToday(db, { today })),
      ]);
      for (const f of subFails) unavailable.push(`attention.${f}`);
      if (attention && attention.incompleteRecords === null) unavailable.push('attention.incompleteRecords');
    }
    return {
      generatedAt: new Date(t).toISOString(), day: today, now: stamp, timeZone: 'Asia/Phnom_Penh', scope: { allBranches: cinemaId == null, private: me.priv },
      branches: branchList, workforce, onDuty, attendance, ...(me.priv ? { attention, scanner } : {}),
      unavailable,
    };
  }

  router.get('/overview', auth, scopedRole(ROLES.HR, ROLES.SUPERADMIN, ROLES.MANAGER), hr.readLimit, async (req, res) => {
    const priv = req.userRole === ROLES.HR || req.userRole === ROLES.SUPERADMIN;
    const me = { priv, cinemaId: priv ? null : req.scope.cinemaId };
    const t = now(), started = Date.now();
    const k = priv ? 'PRIVATE' : `MANAGER|${me.cinemaId}`;
    const hit = cache.get(k);
    let value;
    if (hit && t - hit.at < CACHE_MS) value = hit.value;
    else {
      if (!inflight.has(k)) inflight.set(k, build(me, t).then((v) => { if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value); cache.set(k, { at: t, value: v }); return v; }).finally(() => inflight.delete(k)));
      value = await inflight.get(k);
    }
    res.set('Cache-Control', 'no-store').set('Server-Timing', `overview;dur=${Date.now() - started}`).json(value);
  });

  return router;
};
