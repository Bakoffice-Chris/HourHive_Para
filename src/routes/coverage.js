const express = require('express');
const db = require('../db');
const { mondayOf, dowOfISO } = require('../dateUtils');
const { buildFreeWindows, parseTime } = require('../scheduler/generate');
const router = express.Router();

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function overlaps(aS, aE, bS, bE) {
  return aS < bE && bS < aE;
}

// Build the coverage picture for one date: every session belonging to an absent Para,
// with who (if anyone) is covering and which remaining Paras are actually free to cover.
function buildCoverage(orgId, date) {
  const dow = dowOfISO(date);
  const weekStart = mondayOf(date);
  const special = db.prepare('SELECT * FROM special_days WHERE org_id = ? AND date = ?').get(orgId, date) || null;
  const dismissal = special ? parseTime(special.dismissal_time) : null;

  const absences = db
    .prepare(
      `SELECT a.*, p.name AS para_name, p.color AS para_color FROM para_absences a
       JOIN paras p ON p.id = a.para_id WHERE a.org_id = ? AND a.date = ?`
    )
    .all(orgId, date);
  const absentIds = new Set(absences.map((a) => a.para_id));

  const paras = db.prepare('SELECT * FROM paras WHERE org_id = ? AND active = 1').all(orgId);
  const paraById = new Map(paras.map((p) => [p.id, p]));
  const specialtiesByPara = new Map();
  for (const r of db.prepare('SELECT ps.* FROM para_specialties ps JOIN paras p ON p.id = ps.para_id WHERE p.org_id = ?').all(orgId)) {
    if (!specialtiesByPara.has(r.para_id)) specialtiesByPara.set(r.para_id, new Set());
    specialtiesByPara.get(r.para_id).add(r.specialty);
  }

  // Work windows (minus break/lunch, clipped to dismissal) per present Para today.
  const windowsByPara = new Map();
  for (const p of paras) {
    const row = db.prepare('SELECT * FROM para_availability WHERE para_id = ? AND day_of_week = ?').get(p.id, dow);
    if (!row) continue;
    let wins = buildFreeWindows(row).map((w) => ({ start: w.start, end: dismissal == null ? w.end : Math.min(w.end, dismissal) }));
    windowsByPara.set(p.id, wins.filter((w) => w.end > w.start));
  }

  const daySessions = db
    .prepare(
      `SELECT ss.*, s.name AS student_name, s.needs_level, s.medical_risk, s.backup_para_id, s.coverage_notes
       FROM schedule_sessions ss JOIN students s ON s.id = ss.student_id
       WHERE ss.org_id = ? AND ss.week_start_date = ? AND ss.day_of_week = ?
       ORDER BY ss.start_time`
    )
    .all(orgId, weekStart, dow)
    .filter((x) => dismissal == null || parseTime(x.start_time) < dismissal);

  const coverageRows = db.prepare('SELECT * FROM coverage_assignments WHERE org_id = ? AND date = ?').all(orgId, date);

  // Time each present Para is already committed today: own sessions + coverage they've taken on.
  const effStart = (c) => parseTime(c.moved_start || c.start_time);
  const effEnd = (c) => parseTime(c.moved_end || c.end_time);
  const sessKey = (absentId, st, en) => `${absentId}|${st}|${en}`;
  // ignoreKey: coverage rows belonging to the session being (re)placed don't block themselves.
  function busyFor(paraId, ignoreKey) {
    const own = daySessions.filter((x) => x.para_id === paraId).map((x) => [parseTime(x.start_time), parseTime(x.end_time)]);
    const cov = coverageRows
      .filter((c) => c.cover_para_id === paraId && sessKey(c.absent_para_id, c.start_time, c.end_time) !== ignoreKey)
      .map((c) => [effStart(c), effEnd(c)]);
    return own.concat(cov);
  }
  const spedByStudent = new Map();
  for (const b of db.prepare(`SELECT sb.* FROM student_sped_blocks sb JOIN students s ON s.id = sb.student_id WHERE s.org_id = ? AND sb.day_of_week = ?`).all(orgId, dow)) {
    if (!spedByStudent.has(b.student_id)) spedByStudent.set(b.student_id, []);
    spedByStudent.get(b.student_id).push([parseTime(b.start_time), parseTime(b.end_time)]);
  }
  const availByStudent = new Map();
  for (const r of db.prepare(`SELECT sa.* FROM student_availability sa JOIN students s ON s.id = sa.student_id WHERE s.org_id = ? AND sa.day_of_week = ?`).all(orgId, dow)) {
    if (!availByStudent.has(r.student_id)) availByStudent.set(r.student_id, []);
    availByStudent.get(r.student_id).push([parseTime(r.start_time), parseTime(r.end_time)]);
  }
  const studentsWithAnyAvail = new Set(db.prepare(`SELECT DISTINCT sa.student_id FROM student_availability sa JOIN students s ON s.id = sa.student_id WHERE s.org_id = ?`).all(orgId).map((r) => r.student_id));

  // Other times to move this session to: any present Para, any free slot that also fits every
  // student's own availability and doesn't collide with that student's other sessions, Sped time,
  // or other moved coverage. Nearest to the original time first.
  function alternativesFor(x, members, key) {
    const dur = parseTime(x.end_time) - parseTime(x.start_time);
    const origStart = parseTime(x.start_time);
    // windows where every member is available
    let ok = [[0, 24 * 60]];
    const subtract = (list, s0, e0) => {
      const out = [];
      for (const [a, b] of list) {
        if (e0 <= a || s0 >= b) out.push([a, b]);
        else { if (s0 > a) out.push([a, s0]); if (e0 < b) out.push([e0, b]); }
      }
      return out;
    };
    const intersect = (A, B) => {
      const out = [];
      for (const [a, b] of A) for (const [c, d] of B) { const lo = Math.max(a, c), hi = Math.min(b, d); if (hi > lo) out.push([lo, hi]); }
      return out;
    };
    for (const m of members) {
      if (studentsWithAnyAvail.has(m.student_id)) ok = intersect(ok, availByStudent.get(m.student_id) || []);
      for (const [a, b] of spedByStudent.get(m.student_id) || []) ok = subtract(ok, a, b);
      for (const o of daySessions) {
        if (o.student_id === m.student_id && sessKey(o.para_id, o.start_time, o.end_time) !== key) ok = subtract(ok, parseTime(o.start_time), parseTime(o.end_time));
      }
      for (const c of coverageRows) {
        if (c.student_id === m.student_id && sessKey(c.absent_para_id, c.start_time, c.end_time) !== key && (c.moved_start || c.cover_para_id)) ok = subtract(ok, effStart(c), effEnd(c));
      }
    }
    const out = [];
    for (const p of paras) {
      if (absentIds.has(p.id)) continue;
      let free = (windowsByPara.get(p.id) || []).map((w) => [w.start, w.end]);
      for (const [a, b] of busyFor(p.id, key)) free = subtract(free, a, b);
      let best = null;
      for (const [a, b] of intersect(free, ok)) {
        for (let st = Math.ceil(a / 5) * 5; st + dur <= b; st += 5) {
          const dist = Math.abs(st - origStart);
          if (!best || dist < best.dist) best = { st, dist };
        }
      }
      if (best) {
        const hh = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
        out.push({
          para_id: p.id, name: p.name, color: p.color,
          qualified: !!(x.specialty && specialtiesByPara.get(p.id) && specialtiesByPara.get(p.id).has(x.specialty)),
          is_backup: x.backup_para_id === p.id,
          start_time: hh(best.st), end_time: hh(best.st + dur), shift_minutes: best.dist,
        });
      }
    }
    return out.sort((a, b) => (b.is_backup - a.is_backup) || (b.qualified - a.qualified) || a.shift_minutes - b.shift_minutes || a.name.localeCompare(b.name));
  }

  const needs = daySessions
    .filter((x) => absentIds.has(x.para_id))
    .map((x) => {
      const s = parseTime(x.start_time);
      const e = parseTime(x.end_time);
      const cov = coverageRows.find((c) => c.student_id === x.student_id && c.start_time === x.start_time) || null;
      const candidates = [];
      for (const p of paras) {
        if (absentIds.has(p.id)) continue;
        const wins = windowsByPara.get(p.id) || [];
        if (!wins.some((w) => w.start <= s && e <= w.end)) continue;
        // Coverage rows for this same session (e.g. group siblings) don't count against the cover Para.
        const conflicting = busyFor(p.id, sessKey(x.para_id, x.start_time, x.end_time)).filter(([bs, be]) => overlaps(s, e, bs, be));
        if (conflicting.length) continue;
        candidates.push({
          para_id: p.id,
          name: p.name,
          color: p.color,
          qualified: !!(x.specialty && specialtiesByPara.get(p.id) && specialtiesByPara.get(p.id).has(x.specialty)),
          is_backup: x.backup_para_id === p.id,
        });
      }
      candidates.sort((a, b) => (b.is_backup - a.is_backup) || (b.qualified - a.qualified) || a.name.localeCompare(b.name));
      let alternatives = [];
      if (!cov && candidates.length === 0) {
        const isGroup = x.service_type === 'group';
        const members = isGroup
          ? daySessions.filter((o) => o.para_id === x.para_id && o.start_time === x.start_time && o.end_time === x.end_time && o.service_type === 'group')
          : [x];
        alternatives = alternativesFor(x, members, sessKey(x.para_id, x.start_time, x.end_time));
      }
      return {
        student_id: x.student_id,
        student_name: x.student_name,
        needs_level: x.needs_level || 'middle',
        medical_risk: x.medical_risk ? 1 : 0,
        coverage_notes: x.coverage_notes,
        backup_para_id: x.backup_para_id,
        backup_available: x.backup_para_id ? !absentIds.has(x.backup_para_id) : null,
        specialty: x.specialty,
        start_time: x.start_time,
        end_time: x.end_time,
        minutes: x.minutes,
        service_type: x.service_type,
        absent_para_id: x.para_id,
        absent_para_name: paraById.get(x.para_id)?.name,
        cover_assignment_id: cov ? cov.id : null,
        cover_para_id: cov ? cov.cover_para_id : null,
        cover_para_name: cov ? paraById.get(cov.cover_para_id)?.name : null,
        candidates,
        alternatives,
        moved_start: cov ? cov.moved_start : null,
        moved_end: cov ? cov.moved_end : null,
      };
    });

  const rank = (n) => (n.medical_risk ? 0 : { high: 1, middle: 2, low: 3 }[n.needs_level] ?? 2);
  needs.sort((a, b) => rank(a) - rank(b) || a.start_time.localeCompare(b.start_time));

  // Coverage plan: every high-needs / medical student whose assigned Para is out today,
  // whether or not they happen to have a session scheduled.
  const atRiskRows = absentIds.size === 0 ? [] : db
    .prepare(
      `SELECT DISTINCT s.id, s.name, s.needs_level, s.medical_risk, s.backup_para_id, s.coverage_notes, a.para_id AS absent_para_id
       FROM assignments a JOIN students s ON s.id = a.student_id
       WHERE a.org_id = ? AND s.active = 1 AND (s.medical_risk = 1 OR s.needs_level = 'high')
         AND a.para_id IN (${[...absentIds].map(() => '?').join(',')})`
    )
    .all(orgId, ...absentIds);
  const at_risk = atRiskRows
    .map((r) => ({
      student_id: r.id,
      student_name: r.name,
      needs_level: r.needs_level || 'middle',
      medical_risk: r.medical_risk ? 1 : 0,
      coverage_notes: r.coverage_notes,
      absent_para_id: r.absent_para_id,
      absent_para_name: paraById.get(r.absent_para_id)?.name,
      backup_para_id: r.backup_para_id,
      backup_para_name: r.backup_para_id ? paraById.get(r.backup_para_id)?.name || null : null,
      backup_available: r.backup_para_id ? !absentIds.has(r.backup_para_id) : null,
      sessions_total: needs.filter((n) => n.student_id === r.id).length,
      sessions_covered: needs.filter((n) => n.student_id === r.id && n.cover_para_id).length,
    }))
    .sort((a, b) => b.medical_risk - a.medical_risk || a.student_name.localeCompare(b.student_name));

  return {
    date,
    day_of_week: dow,
    week_start_date: weekStart,
    special_day: special,
    absences,
    needs,
    at_risk,
    summary: {
      sessions_needing_cover: needs.length,
      covered: needs.filter((n) => n.cover_para_id).length,
      uncovered_high_or_medical: needs.filter((n) => !n.cover_para_id && (n.medical_risk || n.needs_level === 'high')).length,
    },
  };
}

// Assign one Para to cover a session; group sessions are covered together (same absent Para, same time).
function applyCoverage(orgId, date, cov, need, coverParaId, moved) {
  const siblings = cov.needs.filter(
    (n) => n.absent_para_id === need.absent_para_id && n.start_time === need.start_time && n.end_time === need.end_time && n.service_type === need.service_type &&
      (need.service_type === 'group' || n.student_id === need.student_id)
  );
  const ins = db.prepare(
    `INSERT INTO coverage_assignments (org_id, date, student_id, specialty, start_time, end_time, absent_para_id, cover_para_id, moved_start, moved_end)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(org_id, date, student_id, start_time) DO UPDATE SET cover_para_id = excluded.cover_para_id, moved_start = excluded.moved_start, moved_end = excluded.moved_end`
  );
  db.transaction(() => {
    for (const n of siblings) ins.run(orgId, date, n.student_id, n.specialty, n.start_time, n.end_time, n.absent_para_id, coverParaId, moved ? moved.start_time : null, moved ? moved.end_time : null);
  })();
}

// Minutes each present Para is already working that day (own sessions + coverage taken on), counting
// a group session once. Used to hand cover to whoever has the lightest day.
function dayLoadByPara(orgId, date) {
  const load = {};
  const weekStart = mondayOf(date);
  const dow = dowOfISO(date);
  const own = db.prepare('SELECT DISTINCT para_id, start_time, end_time, minutes FROM schedule_sessions WHERE org_id = ? AND week_start_date = ? AND day_of_week = ?').all(orgId, weekStart, dow);
  for (const r of own) load[r.para_id] = (load[r.para_id] || 0) + r.minutes;
  const cov = db.prepare('SELECT DISTINCT cover_para_id, COALESCE(moved_start, start_time) AS st, COALESCE(moved_end, end_time) AS en FROM coverage_assignments WHERE org_id = ? AND date = ?').all(orgId, date);
  for (const r of cov) load[r.cover_para_id] = (load[r.cover_para_id] || 0) + (parseTime(r.en) - parseTime(r.st));
  return load;
}

router.get('/', (req, res) => {
  const date = DATE_RE.test(req.query.date || '') ? req.query.date : new Date().toISOString().slice(0, 10);
  res.json(buildCoverage(req.user.org_id, date));
});

// Assign a covering Para to a student's session on a date. Group sessions: the whole
// group (same absent Para, same time) is covered together.
// body: { date, student_id, start_time, cover_para_id }
router.post('/', (req, res) => {
  const { date, student_id, start_time, cover_para_id, moved_start } = req.body;
  if (!DATE_RE.test(date || '')) return res.status(400).json({ error: 'A valid date is required' });
  const cov = buildCoverage(req.user.org_id, date);
  const need = cov.needs.find((n) => n.student_id === Number(student_id) && n.start_time === start_time);
  if (!need) return res.status(404).json({ error: 'That session does not need coverage on this date' });
  if (moved_start) {
    const alt = need.alternatives.find((a) => a.para_id === Number(cover_para_id) && a.start_time === moved_start);
    if (!alt) return res.status(400).json({ error: 'That new time is no longer available.' });
    applyCoverage(req.user.org_id, date, cov, need, alt.para_id, alt);
    return res.json(buildCoverage(req.user.org_id, date));
  }
  const cand = need.candidates.find((c) => c.para_id === Number(cover_para_id));
  if (!cand) return res.status(400).json({ error: 'That Para is not free to cover this session (absent, off, on break/lunch, or already booked).' });

  applyCoverage(req.user.org_id, date, cov, need, cand.para_id);
  res.json(buildCoverage(req.user.org_id, date));
});

// Re-run the day: hand every uncovered session to the best free Para. Medical / high-needs
// students go first and prefer their designated backup, then qualified Paras, then whoever has
// the lightest day so one person doesn't absorb everything. body: { date, reset? }
// reset=true clears the day's existing coverage first so the whole day is redistributed.
router.post('/auto', (req, res) => {
  const { date, reset } = req.body;
  if (!DATE_RE.test(date || '')) return res.status(400).json({ error: 'A valid date is required' });
  const orgId = req.user.org_id;
  if (reset) db.prepare('DELETE FROM coverage_assignments WHERE org_id = ? AND date = ?').run(orgId, date);

  let assigned = 0;
  let moved = 0;
  for (let guard = 0; guard < 300; guard++) {
    const cov = buildCoverage(orgId, date);
    const need = cov.needs.find((n) => !n.cover_para_id && (n.candidates.length > 0 || n.alternatives.length > 0));
    if (!need) break;
    const load = dayLoadByPara(orgId, date);
    const urgent = need.medical_risk || need.needs_level === 'high';
    if (need.candidates.length === 0) {
      // Nobody is free at the original time: move the session to the nearest workable slot.
      const alts = need.alternatives.slice().sort(
        (a, b) =>
          (urgent ? (b.is_backup ? 1 : 0) - (a.is_backup ? 1 : 0) : 0) ||
          (b.qualified ? 1 : 0) - (a.qualified ? 1 : 0) ||
          a.shift_minutes - b.shift_minutes ||
          (load[a.para_id] || 0) - (load[b.para_id] || 0)
      );
      applyCoverage(orgId, date, cov, need, alts[0].para_id, alts[0]);
      assigned++;
      moved++;
      continue;
    }
    const ranked = need.candidates.slice().sort(
      (a, b) =>
        (urgent ? (b.is_backup ? 1 : 0) - (a.is_backup ? 1 : 0) : 0) ||
        (b.qualified ? 1 : 0) - (a.qualified ? 1 : 0) ||
        (load[a.para_id] || 0) - (load[b.para_id] || 0) ||
        a.name.localeCompare(b.name)
    );
    applyCoverage(orgId, date, cov, need, ranked[0].para_id);
    assigned++;
  }
  const result = buildCoverage(orgId, date);
  res.json({ ...result, auto: { assigned, moved, unfilled: result.needs.filter((n) => !n.cover_para_id).length } });
});

router.delete('/:id', (req, res) => {
  const row = db.prepare('SELECT * FROM coverage_assignments WHERE id = ? AND org_id = ?').get(req.params.id, req.user.org_id);
  if (!row) return res.status(404).json({ error: 'Not found' });
  db.prepare(
    'DELETE FROM coverage_assignments WHERE org_id = ? AND date = ? AND absent_para_id = ? AND start_time = ? AND end_time = ? AND cover_para_id = ?'
  ).run(row.org_id, row.date, row.absent_para_id, row.start_time, row.end_time, row.cover_para_id);
  res.json(buildCoverage(req.user.org_id, row.date));
});

module.exports = router;
