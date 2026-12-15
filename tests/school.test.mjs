import {randomBytes as testBytes} from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.mjs';
import { openDatabase, DEMO_PASSWORD } from '../server/db.mjs';

// Requests run through the production handler; no network service or external
// dependency is involved. Clock control makes the 24-hour boundary exact.
async function school(t) {
  let clock = Date.parse('2032-04-10T09:00:00.000Z');
  const app = createApp({dbPath: ':memory:', demo: true, now: () => clock});
  t.after(() => app.db.close());
  const request = async (path, {method = 'GET', cookie = '', body} = {}) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    Object.assign(req, {url: path, method, socket: {remoteAddress: '127.0.0.1'},
      headers: {host: 'localhost', cookie, ...(body === undefined ? {} : {'content-type': 'application/json'})}});
    const headers = {}; let status; let raw;
    const res = {setHeader: (name, value) => {headers[name.toLowerCase()] = value;},
      writeHead: (value, values = {}) => {status = value; for (const [key, value] of Object.entries(values)) headers[key.toLowerCase()] = value;},
      end: value => {raw = value;}};
    await app.handler(req, res);
    return {status, data: raw ? JSON.parse(raw) : null, headers};
  };
  const login = async login => {
    const result = await request('/api/login', {method: 'POST', body: {login, password: DEMO_PASSWORD}});
    assert.equal(result.status, 200, JSON.stringify(result.data));
    return result.headers['set-cookie'].split(';')[0];
  };
  const accounts = {};
  for (const loginName of ['admin', 'teacher', 'teacher2', 'student', 'parent', 'parent2']) accounts[loginName] = await login(loginName);
  const post = (path, cookie, body) => request(path, {method: 'POST', cookie, body});
  const balance = (student = 'student-1', course = 'python') => app.db.prepare('SELECT COALESCE(SUM(lessons),0) AS n FROM ledger WHERE student_id=? AND course_id=?').get(student, course).n;
  return {...app, request, post, login, accounts, balance, now: () => clock, setNow: value => {clock = Date.parse(value);}};
}

function ok(result, status = 200) {
  assert.equal(result.status, status, JSON.stringify(result.data));
  return result.data;
}

async function lesson(f, {format = 'group', startAt = '2032-04-11T09:00:00.000Z', courseId = 'python', teacherId = 'teacher-1', studentIds = ['student-1'], title = 'Проверяемое занятие'} = {}) {
  return ok(await f.post('/api/lessons', f.accounts.admin, {courseId, teacherId, studentIds, format, title, groupName: 'Тестовая группа', startAt}), 201).lesson;
}

async function cancellation(f, l, {studentId = 'student-1', cookie = f.accounts.parent} = {}) {
  const result = await f.post(`/api/lessons/${l.id}/cancellation-requests`, cookie, {studentId, reason: 'Семья предупредила о пропуске'});
  assert.ok([200, 201].includes(result.status), JSON.stringify(result));
  const requests = ok(await f.request('/api/cancellation-requests', {cookie: f.accounts.admin})).requests;
  const request = requests.find(r => r.lessonId === l.id && r.studentId === studentId);
  assert.ok(request, 'Запрос должен сохраняться в журнале');
  return request;
}

async function approve(f, request) {
  return f.post(`/api/cancellation-requests/${request.id}/decision`, f.accounts.admin, {decision: 'approved', reason: 'Подтверждённая причина семьи'});
}

async function complete(f, l, status = 'absent', cookie = f.accounts.teacher) {
  ok(await f.post(`/api/lessons/${l.id}/start`, cookie));
  return f.post(`/api/lessons/${l.id}/complete`, cookie, {attendance: [{studentId: 'student-1', status}]});
}

async function entitlement(f, source) {
  const rows = ok(await f.request('/api/makeups', {cookie: f.accounts.admin})).makeups.filter(m => m.sourceLessonId === source.id && m.studentId === 'student-1');
  assert.equal(rows.length, 1, 'Один пропуск порождает ровно одно обязательство');
  return rows[0];
}

async function scheduleMakeup(f, m, startAt = '2032-04-15T09:00:00.000Z') {
  const result = await f.post(`/api/makeups/${m.id}/schedule`, f.accounts.admin, {teacherId: 'teacher-2', startAt});
  assert.ok([200, 201].includes(result.status), JSON.stringify(result));
  const item = (await f.request('/api/makeups', {cookie: f.accounts.admin})).data.makeups.find(row => row.id === m.id);
  assert.equal(item.status, 'scheduled');
  return ok(await f.request(`/api/lessons/${item.lessonId}`, {cookie: f.accounts.admin})).lesson;
}

test('24h is inclusive, submitted time survives delayed approval, and a request itself never changes balance', async t => {
  const f = await school(t), l = await lesson(f), before = f.balance();
  const request = await cancellation(f, l);
  assert.equal(request.timely, true);
  assert.equal(Date.parse(l.startAt) - Date.parse(request.submittedAt), 24 * 3600000);
  assert.equal(request.status, 'pending');
  assert.equal(f.balance(), before);
  assert.equal((await f.request(`/api/lessons/${l.id}`, {cookie: f.accounts.admin})).data.lesson.status, 'scheduled');
  f.setNow('2032-04-12T09:00:00.000Z');
  f.accounts.admin = await f.login('admin');
  ok(await approve(f, request));
  assert.equal((await entitlement(f, l)).status, 'available');
  assert.equal(f.balance(), before);
});

test('late processing of an early request reverses an already-closed absence without duplicating makeup', async t => {
  const f = await school(t), l = await lesson(f), before = f.balance();
  const request = await cancellation(f, l);
  ok(await complete(f, l));
  assert.equal(f.balance(), before - 1, 'Неподтверждённый запрос не отменяет правила неявки');
  f.setNow('2032-04-12T09:00:00.000Z');
  f.accounts.admin = await f.login('admin');
  ok(await approve(f, request));
  assert.equal(f.balance(), before);
  assert.equal((await entitlement(f, l)).status, 'available');
  const retry = await approve(f, request);
  assert.ok([200, 409].includes(retry.status));
  assert.equal(f.balance(), before);
  await entitlement(f, l);
  const history = f.db.prepare('SELECT lessons,type FROM ledger WHERE lesson_id=?').all(l.id);
  assert.ok(history.some(row => row.lessons === -1), 'Исходное списание не удаляется');
  assert.equal(history.reduce((sum, row) => sum + row.lessons, 0), 0);
});

test('23h59m is late, approved cancellation charges only once and cannot mint a makeup', async t => {
  const f = await school(t), l = await lesson(f, {startAt: '2032-04-11T08:59:00.000Z'}), before = f.balance();
  const request = await cancellation(f, l);
  assert.equal(request.timely, false);
  ok(await approve(f, request));
  // A cancellation request is not proof the lesson occurred: closing attendance
  // triggers the agreed debit, regardless of the decision processing time.
  ok(await complete(f, l));
  assert.equal(f.balance(), before - 1);
  ok(await f.post(`/api/lessons/${l.id}/complete`, f.accounts.teacher, {attendance: [{studentId: 'student-1', status: 'absent'}]}));
  assert.equal(f.balance(), before - 1);
  assert.equal((await f.request('/api/makeups', {cookie: f.accounts.admin})).data.makeups.filter(m => m.sourceLessonId === l.id).length, 0);
  assert.equal((await f.request('/api/payroll', {cookie: f.accounts.admin})).data.entries.filter(p => p.lessonId === l.id).length, 0);
});

test('parent cannot cancel another family child, and rejecting a request leaves schedule and balance intact', async t => {
  const f = await school(t), l = await lesson(f), before = f.balance();
  const denied = await f.post(`/api/lessons/${l.id}/cancellation-requests`, f.accounts.parent2, {studentId: 'student-1', reason: 'Чужой ребёнок'});
  assert.ok([403, 404].includes(denied.status));
  assert.equal((await f.request('/api/cancellation-requests', {cookie: f.accounts.parent2})).data.requests.length, 0);
  const request = await cancellation(f, l);
  ok(await f.post(`/api/cancellation-requests/${request.id}/decision`, f.accounts.admin, {decision: 'rejected', reason: 'Запрос отклонён'}));
  assert.equal(f.balance(), before);
  assert.equal((await f.request(`/api/lessons/${l.id}`, {cookie: f.accounts.parent})).data.lesson.status, 'scheduled');
  assert.equal((await f.request('/api/makeups', {cookie: f.accounts.admin})).data.makeups.length, 0);
});

test('early individual cancellation has no debit, payroll or group makeup', async t => {
  const f = await school(t), l = await lesson(f, {format: 'individual'}), before = f.balance();
  ok(await approve(f, await cancellation(f, l)));
  assert.equal(f.balance(), before);
  const current = ok(await f.request(`/api/lessons/${l.id}`, {cookie: f.accounts.admin})).lesson;
  assert.equal(current.status, 'cancelled');
  assert.equal((await f.request('/api/makeups', {cookie: f.accounts.admin})).data.makeups.length, 0);
  assert.equal((await f.request('/api/payroll', {cookie: f.accounts.admin})).data.entries.length, 0);
});

test('early group absence defers one debit to actual makeup; duplicate requests and completion do not duplicate obligations or payroll', async t => {
  const f = await school(t), source = await lesson(f), before = f.balance();
  const request = await cancellation(f, source);
  const duplicate = await f.post(`/api/lessons/${source.id}/cancellation-requests`, f.accounts.parent, {studentId: 'student-1', reason: 'Повторное нажатие'});
  assert.ok([200, 201, 409].includes(duplicate.status));
  ok(await approve(f, request));
  const repeatedDecision = await approve(f, request);
  assert.ok([200, 409].includes(repeatedDecision.status));
  ok(await complete(f, source));
  assert.equal(f.balance(), before);
  const m = await entitlement(f, source), makeup = await scheduleMakeup(f, m);
  assert.equal(makeup.duration, 60);
  assert.equal(makeup.format, 'individual');
  assert.equal(makeup.isMakeup, true);
  assert.equal(f.balance(), before, 'Назначение отработки не является списанием');
  ok(await complete(f, makeup, 'present', f.accounts.teacher2));
  ok(await f.post(`/api/lessons/${makeup.id}/complete`, f.accounts.teacher2, {attendance: [{studentId: 'student-1', status: 'present'}]}));
  assert.equal(f.balance(), before - 1);
  const finished = await entitlement(f, source);
  assert.equal(finished.status, 'completed');
  assert.equal(finished.outcome, 'attended');
  const payroll = (await f.request('/api/payroll', {cookie: f.accounts.admin})).data.entries;
  assert.equal(payroll.filter(p => p.lessonId === source.id).length, 0);
  assert.equal(payroll.filter(p => p.lessonId === makeup.id).length, 1);
  assert.equal(payroll.find(p => p.lessonId === makeup.id).teacherId, 'teacher-2');
});

test('missing a makeup consumes its obligation and one lesson even with early notice, without teacher payroll', async t => {
  const f = await school(t), source = await lesson(f), before = f.balance();
  ok(await approve(f, await cancellation(f, source)));
  ok(await complete(f, source));
  const makeup = await scheduleMakeup(f, await entitlement(f, source));
  ok(await approve(f, await cancellation(f, makeup)));
  ok(await complete(f, makeup, 'absent', f.accounts.teacher2));
  assert.equal(f.balance(), before - 1);
  const missed = await entitlement(f, source);
  assert.equal(missed.status, 'completed');
  assert.equal(missed.outcome, 'missed');
  assert.equal((await f.request('/api/makeups', {cookie: f.accounts.admin})).data.makeups.length, 1);
  assert.equal((await f.request('/api/payroll', {cookie: f.accounts.admin})).data.entries.length, 0);
});

test('school cancellation preserves money and restores the same makeup obligation for rescheduling', async t => {
  const f = await school(t), source = await lesson(f), before = f.balance();
  ok(await approve(f, await cancellation(f, source)));
  ok(await complete(f, source));
  const m = await entitlement(f, source), first = await scheduleMakeup(f, m);
  ok(await f.post(`/api/lessons/${first.id}/school-cancel`, f.accounts.admin, {reason: 'Болезнь преподавателя'}));
  assert.equal(f.balance(), before);
  const restored = await entitlement(f, source);
  assert.equal(restored.id, m.id);
  assert.equal(restored.status, 'available');
  const second = await scheduleMakeup(f, restored, '2032-04-16T09:00:00.000Z');
  assert.notEqual(second.id, first.id);
  ok(await complete(f, second, 'present', f.accounts.teacher2));
  assert.equal(f.balance(), before - 1);
});

test('reschedule rejects teacher and cross-course student conflicts, touching one lesson instance only', async t => {
  const f = await school(t);
  const first = await lesson(f, {startAt: '2032-05-01T09:00:00.000Z'});
  const teacherConflict = await lesson(f, {startAt: '2032-05-02T09:00:00.000Z', studentIds: ['student-2']});
  const studentConflict = await lesson(f, {startAt: '2032-05-03T09:00:00.000Z', courseId: 'web', teacherId: 'teacher-2'});
  for (const target of [teacherConflict, studentConflict]) {
    const r = await f.post(`/api/lessons/${first.id}/reschedule`, f.accounts.admin, {startAt: target.startAt, reason: 'Перенос'});
    assert.equal(r.status, 409, JSON.stringify(r.data));
  }
  assert.equal((await f.post(`/api/lessons/${first.id}/reschedule`, f.accounts.teacher, {startAt: '2032-05-04T09:00:00.000Z', reason: 'Самовольный перенос'})).status, 403);
  ok(await f.post(`/api/lessons/${first.id}/reschedule`, f.accounts.admin, {startAt: '2032-05-04T09:00:00.000Z', reason: 'Согласовано с семьёй'}));
  assert.equal((await f.request(`/api/lessons/${first.id}`, {cookie: f.accounts.admin})).data.lesson.startAt, '2032-05-04T09:00:00.000Z');
  assert.equal((await f.request(`/api/lessons/${teacherConflict.id}`, {cookie: f.accounts.admin})).data.lesson.startAt, teacherConflict.startAt);
  assert.equal((await f.request(`/api/lessons/${studentConflict.id}`, {cookie: f.accounts.admin})).data.lesson.startAt, studentConflict.startAt);
});

test('rescheduling across the next lesson and school cancellation recalculate the actual next homework deadline', async t => {
  const f = await school(t);
  const a = await lesson(f, {startAt: '2032-07-01T09:00:00.000Z'});
  const b = await lesson(f, {startAt: '2032-07-02T09:00:00.000Z'});
  const c = await lesson(f, {startAt: '2032-07-03T09:00:00.000Z'});
  const template = ok(await f.post('/api/assignment-templates', f.accounts.admin, {courseId: 'python', lessonId: a.id, title: 'Задание до следующего урока', description: 'Сдать перед следующим занятием'}), 201).template;
  ok(await complete(f, a, 'present'));
  const assignment = () => f.db.prepare('SELECT due_at FROM assignments WHERE template_id=? AND student_id=?').get(template.id, 'student-1');
  assert.equal(assignment().due_at, b.startAt);
  ok(await f.post(`/api/lessons/${b.id}/reschedule`, f.accounts.admin, {startAt: '2032-07-04T09:00:00.000Z', reason: 'Перенос за промежуточное занятие'}));
  assert.equal(assignment().due_at, c.startAt, 'Срок следует за фактическим следующим уроком, а не за прежней датой');
  ok(await f.post(`/api/lessons/${c.id}/school-cancel`, f.accounts.admin, {reason: 'Урок отменён школой'}));
  assert.equal(assignment().due_at, '2032-07-04T09:00:00.000Z');
});

test('journal shares public feedback with family, hides staff notes, and rejects foreign families and teachers', async t => {
  const f = await school(t), l = await lesson(f);
  const path = `/api/lessons/${l.id}/journal/student-1`;
  const body = {grade: 5, comment: 'Понимает условия', privateNote: 'Внутренняя заметка сотрудника'};
  for (const account of ['student', 'parent', 'teacher2']) {
    const r = await f.request(path, {method: 'PUT', cookie: f.accounts[account], body});
    assert.ok([403, 404].includes(r.status), account);
  }
  ok(await f.request(path, {method: 'PUT', cookie: f.accounts.teacher, body}));
  for (const account of ['student', 'parent']) {
    const rows = ok(await f.request('/api/journal', {cookie: f.accounts[account]})).rows;
    const row = rows.find(r => r.lessonId === l.id && r.studentId === 'student-1');
    assert.ok(row);
    assert.equal(row.grade, 5); assert.equal(row.comment, body.comment);
    assert.ok(!('privateNote' in row));
    assert.ok(!JSON.stringify(rows).includes(body.privateNote));
  }
  for (const account of ['admin', 'teacher']) {
    const rows = ok(await f.request('/api/journal', {cookie: f.accounts[account]})).rows;
    assert.equal(rows.find(r => r.lessonId === l.id && r.studentId === 'student-1').privateNote, body.privateNote);
  }
  for (const account of ['parent2', 'teacher2']) {
    const rows = ok(await f.request('/api/journal', {cookie: f.accounts[account]})).rows;
    assert.ok(!rows.some(r => r.studentId === 'student-1'));
  }
});

test('attendance corrections keep append-only net charges and payroll correct across retries and changing attendance', async t => {
  const f = await school(t), l = await lesson(f), before = f.balance();
  ok(await complete(f, l, 'present'));
  const path = `/api/lessons/${l.id}/attendance-corrections`;
  const absent = {attendance: [{studentId: 'student-1', status: 'absent'}], reason: 'Исправлена ошибочная отметка', idempotencyKey: 'correct-absent'};
  assert.equal((await f.post(path, f.accounts.teacher, absent)).status, 403);
  const first = ok(await f.post(path, f.accounts.admin, absent));
  assert.deepEqual(ok(await f.post(path, f.accounts.admin, absent)), first);
  assert.equal(f.balance(), before - 1, 'Обычная неявка остаётся платной');
  const payroll = async () => (await f.request('/api/payroll', {cookie: f.accounts.admin})).data.entries.filter(row => row.lessonId === l.id).reduce((sum, row) => sum + row.amount, 0);
  assert.equal(await payroll(), 0, 'Полная неявка не оплачивается преподавателю');
  const present = {attendance: [{studentId: 'student-1', status: 'present'}], reason: 'Подтверждено присутствие', idempotencyKey: 'correct-present'};
  ok(await f.post(path, f.accounts.admin, present));
  ok(await f.post(path, f.accounts.admin, present));
  assert.equal(f.balance(), before - 1);
  assert.equal(await payroll(), 120000);
  assert.ok(f.db.prepare('SELECT count(*) AS n FROM ledger WHERE lesson_id=?').get(l.id).n >= 3, 'Корректировки не переписывают исходный ledger');
});

test('siblings in the same course retain separate progress, group, teacher and balance', async t => {
  const f = await school(t);
  const sibling = ok(await f.post('/api/users', f.accounts.admin, {login: 'sibling', password: testBytes(20).toString('hex'), name: 'Второй ребёнок семьи', role: 'student', familyId: 'family-1'}), 201).user;
  ok(await f.post('/api/enrollments', f.accounts.admin, {studentId: sibling.id, courseId: 'python', teacherId: 'teacher-2', groupName: 'Другая группа семьи'}), 201);
  ok(await f.post('/api/payments', f.accounts.admin, {studentId: sibling.id, courseId: 'python', lessons: 3, amount: 300000, idempotencyKey: 'sibling-opening'}));
  const l = await lesson(f, {startAt: '2032-06-01T09:00:00.000Z', teacherId: 'teacher-2', studentIds: [sibling.id]});
  ok(await f.post(`/api/lessons/${l.id}/start`, f.accounts.teacher2));
  ok(await f.post(`/api/lessons/${l.id}/complete`, f.accounts.teacher2, {attendance: [{studentId: sibling.id, status: 'present'}]}));
  const course = ok(await f.request('/api/courses', {cookie: f.accounts.parent})).courses.find(c => c.id === 'python');
  assert.ok(Array.isArray(course.perStudent), 'Семья должна получать отдельные данные каждого ребёнка');
  assert.deepEqual(new Set(course.perStudent.map(row => row.studentId)), new Set(['student-1', sibling.id]));
  const first = course.perStudent.find(row => row.studentId === 'student-1'), second = course.perStudent.find(row => row.studentId === sibling.id);
  assert.equal(first.completedLessons, 0); assert.equal(first.progress, 0); assert.equal(first.balance, 8);
  assert.equal(second.completedLessons, 1); assert.equal(second.balance, 2);
  assert.equal(first.teacherName, 'Анна Соколова'); assert.equal(second.teacherName, 'Иван Петров');
  assert.notEqual(first.group, second.group);
  const own = ok(await f.request('/api/courses', {cookie: f.accounts.student})).courses.find(c => c.id === 'python');
  assert.equal(own.completedLessons, 0); assert.equal(own.balance, 8);
  assert.deepEqual(own.perStudent.map(row => row.studentId), ['student-1']);
});

test('v1 database migrates in place without losing accounts, scheduled lessons or financial history; reopening is safe', t => {
  const directory = mkdtempSync(join(tmpdir(), 'master-koda-v1-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const path = join(directory, 'old.sqlite');
  const old = new DatabaseSync(path);
  // Deliberately construct the documented v1 shape, independently of today's
  // schema creation code: otherwise this would only test opening a new database.
  old.exec(`
    CREATE TABLE users (id TEXT PRIMARY KEY,login TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL,timezone TEXT NOT NULL DEFAULT 'Asia/Omsk',family_id TEXT,blocked INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE courses (id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL,color TEXT NOT NULL,icon TEXT NOT NULL,language TEXT NOT NULL,age TEXT NOT NULL,total_lessons INTEGER NOT NULL);
    CREATE TABLE lessons (id TEXT PRIMARY KEY,course_id TEXT NOT NULL REFERENCES courses(id),teacher_id TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,starts_at TEXT NOT NULL,duration INTEGER NOT NULL DEFAULT 60,status TEXT NOT NULL DEFAULT 'scheduled',group_name TEXT NOT NULL,content TEXT NOT NULL,teacher_notes TEXT NOT NULL DEFAULT '',started_at TEXT,completed_at TEXT);
    CREATE TABLE ledger (id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),type TEXT NOT NULL,lessons INTEGER NOT NULL,amount INTEGER NOT NULL DEFAULT 0,author_id TEXT NOT NULL REFERENCES users(id),reason TEXT NOT NULL,lesson_id TEXT REFERENCES lessons(id),reverses_id TEXT UNIQUE REFERENCES ledger(id),event_key TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL);
    INSERT INTO users(id,login,password_hash,name,role,created_at) VALUES('old-teacher','legacy-teacher','unreadable','Преподаватель','teacher','2025-01-01T00:00:00.000Z'),('old-student','legacy-student','unreadable','Ученик','student','2025-01-01T00:00:00.000Z');
    INSERT INTO courses VALUES('old-course','Архивный курс','Описание','#fff','x','python','10+',32);
    INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes) VALUES('old-lesson','old-course','old-teacher','Сохранённая тема','2032-05-01T09:00:00.000Z','Старая группа','Учебный текст','Секретная заметка');
    INSERT INTO ledger VALUES('old-payment','old-student','old-course','payment',8,960000,'old-teacher','Историческая оплата',NULL,NULL,'old-payment','2025-01-01T00:00:00.000Z');
    PRAGMA user_version=1;
  `);
  old.close();
  for (let pass = 0; pass < 2; pass++) {
    const db = openDatabase(path);
    try {
      assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 2);
      assert.equal(db.prepare("SELECT login FROM users WHERE id='old-student'").get().login, 'legacy-student');
      const l = db.prepare("SELECT * FROM lessons WHERE id='old-lesson'").get();
      assert.equal(l.title, 'Сохранённая тема'); assert.equal(l.teacher_notes, 'Секретная заметка');
      assert.equal(l.starts_at, '2032-05-01T09:00:00.000Z'); assert.equal(l.format, 'group'); assert.equal(l.is_makeup, 0);
      assert.deepEqual({...db.prepare('SELECT lessons,amount,reason FROM ledger').get()}, {lessons: 8, amount: 960000, reason: 'Историческая оплата'});
      assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 2);
      for (const table of ['cancellation_requests', 'makeups', 'lesson_journal']) assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
    } finally { db.close(); }
  }
});
