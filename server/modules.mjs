import { transaction } from './db.mjs';

export function createModules({ db, one, all, ensure, run, body, send, sessionUser, audit, timestamp, rewards }) {
  function progress(user, studentId, courseId) {
    const row = one(`SELECT e.teacher_id,e.status,c.total_lessons,u.family_id FROM enrollments e
      JOIN courses c ON c.id=e.course_id JOIN users u ON u.id=e.student_id
      WHERE e.student_id=? AND e.course_id=?`, studentId, courseId);
    const staff = user.role === 'admin' || (user.role === 'teacher' && row?.teacher_id === user.id);
    const family = user.role === 'parent' && user.family_id && user.family_id === row?.family_id;
    ensure(row && (staff || family || studentId === user.id), 404, 'Зачисление не найдено');
    // All four pilot curricula have four lessons per module.
    return {
      total: Math.ceil(row.total_lessons / 4),
      canManage: staff && row.status === 'active',
      completed: all(`SELECT module_number AS number,grade,completed_at AS completedAt
        FROM module_completions WHERE student_id=? AND course_id=? ORDER BY module_number`, studentId, courseId),
    };
  }
  return async function route(req, res, user, path, method) {
    const match = path.match(/^\/api\/enrollments\/([^/]+)\/([^/]+)\/modules$/);
    if (!match || !['GET', 'POST'].includes(method)) return false;
    const [, studentId, courseId] = match;
    if (method === 'POST') {
      const { number, grade } = await body(req);
      user = sessionUser(req);
      ensure(user, 401, 'Сессия истекла');
      transaction(db, () => {
        const state = progress(user, studentId, courseId);
        ensure(state.canManage, 403, 'Завершить модуль может основной преподаватель или администратор активного курса');
        ensure(Number.isInteger(number) && number > 0 && number <= state.total, 400, 'Неизвестный модуль');
        ensure(Number.isInteger(grade) && grade >= 2 && grade <= 5, 400, 'Выберите оценку от 2 до 5');
        const prior = state.completed.find(m => m.number === number);
        if (prior) {
          ensure(prior.grade === grade, 409, 'Модуль уже завершён с другой оценкой');
          return;
        }
        run('INSERT INTO module_completions(student_id,course_id,module_number,grade,teacher_id,completed_at) VALUES(?,?,?,?,?,?)',
          studentId, courseId, number, grade, user.id, timestamp());
        rewards.moduleCompleted(studentId, courseId, number);
        audit(user, 'module.complete', studentId, { courseId, number, grade });
      });
    }
    send(res, 200, progress(user, studentId, courseId));
    return true;
  };
}
