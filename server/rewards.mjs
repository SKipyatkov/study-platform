import { randomUUID } from 'node:crypto';

// All writes run inside the transaction that records the corresponding school event.
function eventWriter(db) {
  const insert = db.prepare(`INSERT INTO reward_events
    (id,event_key,student_id,course_id,group_name,kind,source_id,title,xp,coins,reason,author_id,created_at,effective_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_key) DO NOTHING`);
  const enrollment = db.prepare('SELECT group_name FROM enrollments WHERE student_id=? AND course_id=?');
  function add(student, course, kind, source, title, xp, coins, at, options = {}) {
    const id = randomUUID();
    const group = options.group ?? enrollment.get(student, course)?.group_name ?? '';
    const key = JSON.stringify([kind, student, course, source, options.sequence ?? 0]);
    insert.run(id, key, student, course, group, kind, source, title, xp, coins,
      options.reason ?? '', options.author ?? null, at, options.effective ?? at);
    return id;
  }
  const submission = db.prepare(`SELECT s.assignment_id,s.student_id,t.course_id,ta.team_id,s.snapshot
    FROM submissions s JOIN assignments a ON a.id=s.assignment_id
    JOIN assignment_templates t ON t.id=a.template_id LEFT JOIN team_attempts ta ON ta.submission_id=s.id WHERE s.id=?`);
  const members = db.prepare(`SELECT m.assignment_id,m.student_id,t.group_name FROM team_assignment_members m
    JOIN team_assignments t ON t.id=m.team_id WHERE m.team_id=?`);
  function accepted(id, at) {
    const row = submission.get(id);
    const title = JSON.parse(row.snapshot).title;
    for (const recipient of row.team_id ? members.all(row.team_id) : [row]) {
      const options = { group: recipient.group_name };
      add(recipient.student_id, row.course_id, 'homework', recipient.assignment_id,
        'Зачтено задание «' + title + '»', 10, 0, at, options);
      add(recipient.student_id, row.course_id, 'achievement', 'first-accepted',
        'Первое зачтённое задание', 0, 5, at, options);
    }
  }
  const lesson = db.prepare('SELECT course_id,title,completed_at FROM lessons WHERE id=?');
  const previous = db.prepare(`SELECT xp,group_name,effective_at FROM reward_events
    WHERE kind='attendance' AND student_id=? AND source_id=? ORDER BY rowid DESC`);
  function attendance(id, student, present, at) {
    const history = previous.all(student, id);
    if ((history[0]?.xp > 0) === present) return;
    const row = lesson.get(id);
    // Corrections belong to the same month and group as the original visit.
    add(student, row.course_id, 'attendance', id,
      (present ? 'Посещение занятия «' : 'Исправлена посещаемость занятия «') + row.title + '»',
      present ? 5 : -5, 0, at, { sequence: history.length, group: history[0]?.group_name,
        effective: history[0]?.effective_at ?? row.completed_at ?? at });
  }
  function completed(student, course, at) {
    add(student, course, 'course', course, 'Курс завершён', 50, 20, at);
  }
  return { add, accepted, attendance, completed };
}

export function backfillRewards(db) {
  const writer = eventWriter(db);
  for (const r of db.prepare(`SELECT submission_id,min(created_at) AS at FROM review_history
    WHERE outcome='accepted' GROUP BY submission_id ORDER BY at,submission_id`).all())
    writer.accepted(r.submission_id, r.at);
  for (const r of db.prepare(`SELECT a.lesson_id,a.student_id,coalesce(l.completed_at,l.starts_at) AS at FROM attendance a
    JOIN lessons l ON l.id=a.lesson_id WHERE a.status='present' AND l.status='completed'`).all())
    writer.attendance(r.lesson_id, r.student_id, true, r.at);
  for (const r of db.prepare('SELECT * FROM course_completions').all())
    writer.completed(r.student_id, r.course_id, r.completed_at);
}

export function createRewards(d) {
  const { db, one, all, ensure, nowMs, timestamp, audit, isAdmin, body, send, textField, sessionUser, idempotent } = d;
  const writer = eventWriter(db);
  function profiles(user) {
    const scope = isAdmin(user) ? ['1'] : user.role === 'teacher' ? ['e.teacher_id=?', user.id]
      : user.role === 'parent' ? ['u.family_id=? AND u.family_id IS NOT NULL', user.family_id]
      : ['e.student_id=?', user.id];
    const visible = all(`SELECT e.student_id AS studentId,u.name AS studentName,e.course_id AS courseId,
      c.title AS courseTitle,e.group_name AS "group" FROM enrollments e
      JOIN users u ON u.id=e.student_id JOIN courses c ON c.id=e.course_id
      WHERE u.role='student' AND ${scope[0]} ORDER BY u.name,c.title,e.student_id`, ...scope.slice(1));
    const month = new Date(nowMs() + 6 * 3600000).toISOString().slice(0, 7);
    const groups = new Map();
    function ranking(profile, monthly) {
      if (user.role === 'parent') return [];
      const key = JSON.stringify([profile.courseId, profile.group, monthly]);
      if (!groups.has(key)) {
        const rows = all(`SELECT u.name,u.id,coalesce(sum(r.xp),0) AS xp FROM enrollments e
          JOIN users u ON u.id=e.student_id LEFT JOIN reward_events r ON r.student_id=e.student_id
          AND r.course_id=e.course_id AND r.group_name=e.group_name
          ${monthly ? "AND strftime('%Y-%m',r.effective_at,'+6 hours')=?" : ''}
          WHERE e.course_id=? AND e.group_name=? AND u.role='student'
          GROUP BY u.id ORDER BY xp DESC,u.name,u.id`, ...(monthly ? [month] : []), profile.courseId, profile.group);
        groups.set(key, rows);
      }
      let rank = 0;
      return groups.get(key).map(({ name, id, xp }, index, list) => {
        if (!index || list[index - 1].xp !== xp) rank = index + 1;
        return { name, xp, rank, self: id === profile.studentId };
      });
    }
    return visible.map(p => {
      const { xp, coins } = one('SELECT coalesce(sum(xp),0) xp,coalesce(sum(coins),0) coins FROM reward_events WHERE student_id=?', p.studentId);
      const level = Math.floor(xp / 100) + 1;
      const history = all(`SELECT r.id,r.kind,r.title,r.xp,r.coins,r.reason,u.name AS authorName,r.created_at AS createdAt
        FROM reward_events r LEFT JOIN users u ON u.id=r.author_id
        WHERE r.student_id=? AND r.course_id=? ORDER BY r.created_at DESC,r.rowid DESC`, p.studentId, p.courseId);
      const achievements = history.filter(r => r.kind === 'achievement').map(({ title, createdAt }) => ({ title, createdAt }));
      return { ...p, xp, coins, level, nextLevelXp: level * 100, achievements, history,
        monthly: ranking(p, true), overall: ranking(p, false) };
    });
  }
  async function route(req, res, user, path, method) {
    if (path !== '/api/rewards') return false;
    if (method === 'GET') {
      send(res, 200, { profiles: profiles(user) });
      return true;
    }
    if (method !== 'POST') return false;
    ensure(isAdmin(user) || user.role === 'teacher', 403, 'Награду выдаёт преподаватель или администратор');
    const data = await body(req);
    const current = sessionUser(req);
    ensure(current, 401, 'Сессия истекла');
    const student = textField(data.studentId, 100), course = textField(data.courseId, 100);
    const target = one(`SELECT e.teacher_id FROM enrollments e JOIN users u ON u.id=e.student_id
      WHERE u.role='student' AND e.student_id=? AND e.course_id=?`, student, course);
    ensure(target && (isAdmin(current) || current.role === 'teacher' && target.teacher_id === current.id), 404, 'Зачисление не найдено');
    const { xp = 0, coins = 0 } = data;
    const reason = textField(data.reason, 500);
    ensure([xp, coins].every(v => Number.isInteger(v) && v >= 0 && v <= 10000) && xp + coins > 0,
      400, 'Укажите целые суммы от 0 до 10 000. Хотя бы одна должна быть больше нуля');
    const result = idempotent('reward:' + current.id, data.idempotencyKey ?? req.headers['idempotency-key'],
      { student, course, xp, coins, reason }, () => {
        const createdAt = timestamp();
        const id = writer.add(student, course, 'manual', randomUUID(), 'Награда за старание и помощь',
          xp, coins, createdAt, { reason, author: current.id });
        audit(current, 'reward.grant', id, { studentId: student, courseId: course, xp, coins, reason });
        return { reward: { id, studentId: student, courseId: course, xp, coins, reason, authorName: current.name, createdAt } };
      });
    send(res, 200, result);
    return true;
  }
  return {
    route,
    accepted: id => writer.accepted(id, timestamp()),
    attendance: (id, student, present) => writer.attendance(id, student, present, timestamp()),
    completed: (student, course) => writer.completed(student, course, timestamp()),
    moduleCompleted: (student, course, number) => writer.add(student, course, 'module', String(number),
      'Модуль ' + number + ' завершён', 25, 10, timestamp()),
  };
}
