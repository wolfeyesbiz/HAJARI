import { Router } from 'express';
import { z } from 'zod';
import { one, q, tx } from '../db/index.js';
import { ah, badRequest, conflict, forbidden, notFound } from '../lib/errors.js';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { audit } from '../lib/audit.js';

export const academicRouter = Router();
academicRouter.use(requireAuth);

function scopedDepartment(requested: number, user: Express.Request['user']) {
  if (user!.role !== 'admin' && requested !== user!.department_id) throw forbidden('You may only manage your own department.');
}

academicRouter.get('/timetable', ah(async (req, res) => {
  const classId = Number(req.query.class_id);
  if (!Number.isInteger(classId) || classId <= 0) throw badRequest('Choose a class.');
  const cls = await one<{ department_id: number; academic_year: string }>('SELECT department_id, academic_year FROM classes WHERE id=$1', [classId]);
  if (!cls) throw notFound('Class not found.');
  scopedDepartment(Number(cls.department_id), req.user);
  const rows = await q(`SELECT t.id, t.weekday, t.period_no, t.academic_year, s.code AS subject_code, s.name AS subject_name,
                                u.full_name AS teacher_name, t.subject_id, t.teacher_user_id
                           FROM timetable_entries t JOIN subjects s ON s.id=t.subject_id
                           LEFT JOIN users u ON u.id=t.teacher_user_id
                          WHERE t.class_id=$1 AND t.academic_year=$2 ORDER BY t.weekday, t.period_no`, [classId, cls.academic_year]);
  res.json({ entries: rows, academic_year: cls.academic_year });
}));

academicRouter.post('/timetable', requireRole('admin', 'hod'), ah(async (req, res) => {
  const parsed = z.object({ class_id: z.number().int().positive(), subject_id: z.number().int().positive(), teacher_user_id: z.number().int().positive().nullable().optional(), weekday: z.number().int().min(1).max(6), period_no: z.number().int().min(1).max(20) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('Choose class, subject, day and period.');
  const d = parsed.data;
  const cls = await one<{ department_id: number; academic_year: string }>('SELECT department_id, academic_year FROM classes WHERE id=$1', [d.class_id]);
  if (!cls) throw notFound('Class not found.');
  scopedDepartment(Number(cls.department_id), req.user);
  const subject = await one<{ id: number }>('SELECT id FROM subjects WHERE id=$1 AND department_id=$2 AND active', [d.subject_id, cls.department_id]);
  if (!subject) throw badRequest('Subject must belong to the selected department.');
  if (d.teacher_user_id) {
    const teacher = await one<{ id: number }>("SELECT id FROM users WHERE id=$1 AND role='teacher' AND department_id=$2 AND status='active'", [d.teacher_user_id, cls.department_id]);
    if (!teacher) throw badRequest('Teacher must be active in this department.');
  }
  try {
    const row = await one<{ id: number }>(`INSERT INTO timetable_entries (department_id,class_id,subject_id,teacher_user_id,weekday,period_no,academic_year)
      VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`, [cls.department_id, d.class_id, d.subject_id, d.teacher_user_id ?? null, d.weekday, d.period_no, cls.academic_year]);
    await audit({ actorUserId: req.user!.id, action: 'timetable.create', entity: 'timetable_entries', entityId: row!.id, after: d, req });
    res.status(201).json({ id: Number(row!.id) });
  } catch { throw conflict('This class already has a subject in that day and period.'); }
}));

academicRouter.delete('/timetable/:id', requireRole('admin', 'hod'), ah(async (req, res) => {
  const entry = await one<{ department_id: number }>('SELECT department_id FROM timetable_entries WHERE id=$1', [Number(req.params.id)]);
  if (!entry) throw notFound('Timetable entry not found.');
  scopedDepartment(Number(entry.department_id), req.user);
  await q('DELETE FROM timetable_entries WHERE id=$1', [Number(req.params.id)]);
  await audit({ actorUserId: req.user!.id, action: 'timetable.delete', entity: 'timetable_entries', entityId: req.params.id, req });
  res.json({ ok: true });
}));

academicRouter.post('/promote', requireRole('admin', 'hod'), ah(async (req, res) => {
  const parsed = z.object({ department_id: z.number().int().positive(), next_academic_year: z.string().trim().regex(/^\d{4}-\d{2}$/) }).safeParse(req.body);
  if (!parsed.success) throw badRequest('Provide a department and academic year in YYYY-YY format.');
  const d = parsed.data;
  scopedDepartment(d.department_id, req.user);
  const active = await q<{ id: number; semester: number; section: string }>('SELECT id, semester, section FROM classes WHERE department_id=$1 AND active ORDER BY semester DESC', [d.department_id]);
  if (!active.length) throw badRequest('No active classes to promote.');
  const destinations = active.filter(c => Number(c.semester) < 7);
  const collision = await q<{ id: number }>(`SELECT c.id FROM classes c JOIN (SELECT semester + 2 AS semester, section FROM classes WHERE department_id=$1 AND active AND semester < 7) n
      ON c.department_id=$1 AND c.semester=n.semester AND c.section=n.section AND c.academic_year=$2 AND c.active LIMIT 1`, [d.department_id, d.next_academic_year]);
  if (collision.length) throw conflict('A promoted class already exists for that academic year.');
  await tx(async t => {
    for (const cls of active) {
      if (Number(cls.semester) >= 7) {
        await t.q('UPDATE classes SET active=FALSE WHERE id=$1', [cls.id]);
        await t.q('UPDATE students SET active=FALSE WHERE class_id=$1', [cls.id]);
      } else {
        const nextSem = Number(cls.semester) + 2;
        await t.q(`UPDATE classes SET semester=$2, name=(SELECT code || ' Sem ' || $2 FROM departments WHERE id=$3), academic_year=$4 WHERE id=$1`, [cls.id, nextSem, d.department_id, d.next_academic_year]);
        await t.q('UPDATE students SET semester=$2 WHERE class_id=$1', [cls.id, nextSem]);
      }
    }
  });
  await audit({ actorUserId: req.user!.id, action: 'academic.promote', entity: 'departments', entityId: d.department_id, after: { next_academic_year: d.next_academic_year, graduated_classes: active.length - destinations.length }, req });
  res.json({ promoted_classes: destinations.length, graduated_classes: active.length - destinations.length });
}));
