import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApp } from '../server/app.mjs';
import { openDatabase, DEMO_PASSWORD } from '../server/db.mjs';

async function fixture(t) {
  const app = createApp({dbPath: ':memory:', demo: true});
  t.after(() => app.db.close());
  const request = async (path, {method = 'GET', cookie = '', body} = {}) => {
    const req = Readable.from(body === undefined ? [] : [JSON.stringify(body)]);
    Object.assign(req, {url: path, method, socket: {remoteAddress: '127.0.0.1'}, headers: {host: 'localhost', cookie, ...(body === undefined ? {} : {'content-type': 'application/json'})}});
    const headers = {}; let status; const chunks = [];
    const res = {setHeader: (key, value) => {headers[key.toLowerCase()] = value;},
      writeHead: (code, values = {}) => {status = code; for (const [key, value] of Object.entries(values)) headers[key.toLowerCase()] = value;},
      end: value => {if (value !== undefined) chunks.push(Buffer.from(value));}};
    await app.handler(req, res);
    const bytes = Buffer.concat(chunks);
    return {status, headers, bytes, data: String(headers['content-type']).includes('application/json') ? JSON.parse(bytes.toString()) : null};
  };
  const accounts = {};
  for (const login of ['admin', 'teacher', 'teacher2', 'student', 'student2', 'parent', 'parent2']) {
    const r = await request('/api/login', {method: 'POST', body: {login, password: DEMO_PASSWORD}});
    assert.equal(r.status, 200); accounts[login] = r.headers['set-cookie'].split(';')[0];
  }
  const post = (path, account, body) => request(path, {method: 'POST', cookie: accounts[account], body});
  return {...app, request, post, accounts};
}

function ok(result, status = 200) {assert.equal(result.status, status, JSON.stringify(result.data)); return result.data;}
const complete = f => f.post('/api/enrollments/student-1/python/complete', 'teacher', {grade: 5, comment: 'Курс освоен'});

async function pending(f) {
  ok(await complete(f));
  const rows = ok(await f.request('/api/certificates', {cookie: f.accounts.admin})).certificates;
  const result = rows.find(c => c.studentId === 'student-1' && c.courseId === 'python');
  assert.ok(result, 'Завершение создаёт ожидающий сертификат');
  return result;
}

test('only the primary teacher or admin completes enrollment; completion leaves debt, account and other courses intact', async t => {
  const f = await fixture(t);
  // Replacement assignment is scoped to a lesson, not course ownership.
  f.db.prepare("UPDATE lessons SET teacher_id='teacher-2' WHERE id='lesson-python'").run();
  for (const account of ['teacher2', 'student', 'parent']) {
    const r = await f.post('/api/enrollments/student-1/python/complete', account, {grade: 5, comment: 'Курс освоен'});
    assert.ok([403, 404].includes(r.status), account);
  }
  f.db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run('completion-debt', 'student-1', 'python', 'adjustment', -10, 0, 'admin-1', 'Входящий долг', null, null, 'completion-debt', new Date().toISOString());
  const before = f.db.prepare("SELECT sum(lessons) AS balance,count(*) AS entries FROM ledger WHERE student_id='student-1' AND course_id='python'").get();
  assert.equal(before.balance, -2);
  ok(await complete(f)); ok(await complete(f));
  assert.equal((await f.post('/api/enrollments/student-1/python/complete', 'teacher', {grade: 4, comment: 'Другая оценка'})).status, 409);
  assert.deepEqual(f.db.prepare("SELECT sum(lessons) AS balance,count(*) AS entries FROM ledger WHERE student_id='student-1' AND course_id='python'").get(), before);
  assert.equal(f.db.prepare("SELECT status FROM enrollments WHERE student_id='student-1' AND course_id='python'").get().status, 'completed');
  assert.equal(f.db.prepare("SELECT status FROM enrollments WHERE student_id='student-1' AND course_id='web'").get().status, 'active');
  assert.equal(ok(await f.request('/api/me', {cookie: f.accounts.student})).user.blocked, false);
  const completions = ok(await f.request('/api/completions', {cookie: f.accounts.parent})).completions;
  assert.equal(completions.filter(c => c.studentId === 'student-1' && c.courseId === 'python').length, 1);
  assert.equal((await f.request('/api/projects/project-1', {cookie: f.accounts.student})).status, 200);
  const rows = ok(await f.request('/api/courses', {cookie: f.accounts.parent})).courses.find(c => c.id === 'python').perStudent;
  assert.equal(rows.find(s => s.studentId === 'student-1').finalGrade, 5);
});

test('issuance is admin-only, atomically keeps one number on simultaneous retry, and respects family PDF ACL', async t => {
  const f = await fixture(t), certificate = await pending(f), path = `/api/certificates/${certificate.id}`;
  assert.equal(certificate.status, 'pending'); assert.equal(certificate.number, null);
  assert.equal((await f.request(`${path}/pdf`, {cookie: f.accounts.student})).status, 409);
  for (const account of ['teacher', 'student', 'parent']) assert.equal((await f.post(`${path}/issue`, account, {})).status, 403);
  const results = await Promise.all([f.post(`${path}/issue`, 'admin', {}), f.post(`${path}/issue`, 'admin', {})]);
  for (const r of results) ok(r);
  const rows = ok(await f.request('/api/certificates', {cookie: f.accounts.admin})).certificates.filter(c => c.completionId === certificate.completionId);
  assert.equal(rows.length, 1); assert.equal(rows[0].status, 'issued'); assert.match(rows[0].number, /^MK-\d{4}-\d+$/);
  const number = rows[0].number;
  ok(await f.post(`${path}/issue`, 'admin', {}));
  assert.equal(ok(await f.request('/api/certificates', {cookie: f.accounts.parent})).certificates[0].number, number);
  for (const account of ['student', 'parent', 'teacher', 'admin']) {
    const pdf = await f.request(`${path}/pdf`, {cookie: f.accounts[account]});
    assert.equal(pdf.status, 200); assert.match(pdf.headers['content-type'], /application\/pdf/);
    assert.equal(pdf.bytes.subarray(0, 5).toString(), '%PDF-');
  }
  for (const account of ['student2', 'parent2', 'teacher2']) {
    assert.equal((await f.request(`${path}/pdf`, {cookie: f.accounts[account]})).status, 404);
    assert.ok(!ok(await f.request('/api/certificates', {cookie: f.accounts[account]})).certificates.some(c => c.id === certificate.id));
  }
});

test('issued certificate names and course title remain immutable snapshots after profile and curriculum edits', async t => {
  const f = await fixture(t), certificate = await pending(f);
  ok(await f.post(`/api/certificates/${certificate.id}/issue`, 'admin', {}));
  const original = ok(await f.request('/api/certificates', {cookie: f.accounts.admin})).certificates.find(c => c.id === certificate.id);
  // The pilot has no profile-edit endpoint; this is a deliberate trusted admin
  // fixture edit, followed by a supported course PATCH, not a client mutation.
  f.db.prepare("UPDATE users SET name='Изменённое имя ученика' WHERE id='student-1'").run();
  ok(await f.request('/api/courses/python', {method: 'PATCH', cookie: f.accounts.admin, body: {title: 'Новая редакция курса'}}));
  const after = ok(await f.request('/api/certificates', {cookie: f.accounts.parent})).certificates.find(c => c.id === certificate.id);
  for (const key of ['studentName', 'courseTitle', 'number', 'issuedAt', 'completedAt', 'grade']) assert.equal(after[key], original[key], key);
  assert.notEqual(after.studentName, 'Изменённое имя ученика'); assert.notEqual(after.courseTitle, 'Новая редакция курса');
});

test('completing one course makes its group read-only for that student while other students and personal active-course chat can write', async t => {
  const f = await fixture(t);
  // One ongoing member must not be archived globally by another's completion.
  f.db.prepare("INSERT INTO conversation_members(conversation_id,user_id) VALUES('chat-group','student-2')").run();
  await pending(f);
  assert.equal((await f.post('/api/conversations/chat-group/messages', 'student', {text: 'Завершённый курс'})).status, 409);
  assert.equal((await f.post('/api/conversations/chat-group/messages', 'student2', {text: 'Ещё учусь'})).status, 201);
  assert.equal((await f.post('/api/conversations/chat-student/messages', 'student', {text: 'Вопрос по действующему веб-курсу'})).status, 201);
  assert.equal((await f.post('/api/conversations/chat-parent/messages', 'parent', {text: 'У нас остался второй курс'})).status, 201);
  assert.equal((await f.request('/api/conversations/chat-group/messages', {cookie: f.accounts.student})).status, 200);
  assert.equal((await f.request('/api/me', {cookie: f.accounts.student2})).status, 200);
  ok(await f.post('/api/enrollments/student-1/web/complete', 'teacher', {grade: 4, comment: 'Второй курс освоен'}));
  assert.equal((await f.post('/api/conversations/chat-student/messages', 'student', {text: 'Все курсы с преподавателем закончены'})).status, 409);
  assert.equal((await f.post('/api/conversations/chat-parent/messages', 'parent', {text: 'Все курсы семьи закончены'})).status, 409);
});

test('revocation denies the old PDF; explicit idempotent reissue creates a new number and preserves history', async t => {
  const f = await fixture(t), old = await pending(f), oldPath = `/api/certificates/${old.id}`;
  ok(await f.post(`${oldPath}/issue`, 'admin', {}));
  const number = ok(await f.request('/api/certificates', {cookie: f.accounts.admin})).certificates.find(c => c.id === old.id).number;
  const reason = {reason: 'Исправление подтверждённых данных'};
  assert.equal((await f.post(`${oldPath}/revoke`, 'teacher', reason)).status, 403);
  ok(await f.post(`${oldPath}/revoke`, 'admin', reason)); ok(await f.post(`${oldPath}/revoke`, 'admin', reason));
  assert.equal((await f.request(`${oldPath}/pdf`, {cookie: f.accounts.parent})).status, 409);
  assert.equal((await f.post(`${oldPath}/issue`, 'admin', {})).status, 409);
  for (const account of ['teacher', 'parent']) assert.equal((await f.post(`${oldPath}/reissue`, account, reason)).status, 403);
  ok(await f.post(`${oldPath}/reissue`, 'admin', reason)); ok(await f.post(`${oldPath}/reissue`, 'admin', reason));
  let rows = ok(await f.request('/api/certificates', {cookie: f.accounts.admin})).certificates.filter(c => c.completionId === old.completionId);
  assert.equal(rows.length, 2);
  const replacement = rows.find(c => c.id !== old.id);
  assert.equal(replacement.replacesId, old.id); assert.equal(replacement.reissueReason, reason.reason);
  assert.equal(replacement.status, 'pending'); assert.equal(replacement.number, null);
  assert.equal((await f.request(`/api/certificates/${replacement.id}/pdf`, {cookie: f.accounts.student})).status, 409);
  ok(await f.post(`/api/certificates/${replacement.id}/issue`, 'admin', {}));
  rows = ok(await f.request('/api/certificates', {cookie: f.accounts.parent})).certificates.filter(c => c.completionId === old.completionId);
  assert.equal(rows.find(c => c.id === old.id).status, 'revoked');
  assert.notEqual(rows.find(c => c.id === replacement.id).number, number);
  assert.equal((await f.request(`${oldPath}/pdf`, {cookie: f.accounts.student})).status, 409);
});

test('v2 migration preserves enrollments, debt, cancellations and private journal data across repeated opens', t => {
  const directory = mkdtempSync(join(tmpdir(), 'master-koda-cert-v2-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const path = join(directory, 'school.sqlite'), old = new DatabaseSync(path);
  // Genuine v2 input, not a current database with user_version merely relabelled.
  old.exec(`
    CREATE TABLE users(id TEXT PRIMARY KEY,login TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL,timezone TEXT NOT NULL DEFAULT 'Asia/Omsk',family_id TEXT,blocked INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE courses(id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL,color TEXT NOT NULL,icon TEXT NOT NULL,language TEXT NOT NULL,age TEXT NOT NULL,total_lessons INTEGER NOT NULL);
    CREATE TABLE enrollments(student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),teacher_id TEXT NOT NULL REFERENCES users(id),group_name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',PRIMARY KEY(student_id,course_id));
    CREATE TABLE lessons(id TEXT PRIMARY KEY,course_id TEXT NOT NULL REFERENCES courses(id),teacher_id TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,starts_at TEXT NOT NULL,duration INTEGER NOT NULL DEFAULT 60,status TEXT NOT NULL DEFAULT 'scheduled',group_name TEXT NOT NULL,content TEXT NOT NULL,teacher_notes TEXT NOT NULL DEFAULT '',started_at TEXT,completed_at TEXT,format TEXT NOT NULL DEFAULT 'group',is_makeup INTEGER NOT NULL DEFAULT 0,entitlement_id TEXT,rate_snapshot INTEGER);
    CREATE TABLE ledger(id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),type TEXT NOT NULL,lessons INTEGER NOT NULL,amount INTEGER NOT NULL DEFAULT 0,author_id TEXT NOT NULL REFERENCES users(id),reason TEXT NOT NULL,lesson_id TEXT REFERENCES lessons(id),reverses_id TEXT UNIQUE REFERENCES ledger(id),event_key TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL);
    CREATE TABLE cancellation_requests(id TEXT PRIMARY KEY,lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),submitted_by TEXT NOT NULL REFERENCES users(id),submitted_at TEXT NOT NULL,original_start_at TEXT NOT NULL,timely INTEGER NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',decision_reason TEXT,decided_by TEXT REFERENCES users(id),decided_at TEXT,UNIQUE(lesson_id,student_id));
    CREATE TABLE lesson_journal(lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),grade INTEGER,comment TEXT NOT NULL DEFAULT '',private_note TEXT NOT NULL DEFAULT '',author_id TEXT NOT NULL REFERENCES users(id),updated_at TEXT NOT NULL,PRIMARY KEY(lesson_id,student_id));
    INSERT INTO users(id,login,password_hash,name,role,created_at) VALUES('legacy-teacher','oldteacher','hash','Учитель','teacher','2025-01-01'),('legacy-student','oldstudent','hash','Ученик','student','2025-01-01');
    INSERT INTO courses VALUES('legacy-course','Прежний курс','Описание','#fff','x','python','10+',32);
    INSERT INTO enrollments VALUES('legacy-student','legacy-course','legacy-teacher','Прежняя группа','active');
    INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,format) VALUES('legacy-lesson','legacy-course','legacy-teacher','Прежний урок','2032-01-10T09:00:00.000Z','Прежняя группа','Учебный текст','individual');
    INSERT INTO ledger VALUES('legacy-debt','legacy-student','legacy-course','adjustment',-2,0,'legacy-teacher','Исторический долг',NULL,NULL,'legacy-debt','2025-01-01');
    INSERT INTO cancellation_requests(id,lesson_id,student_id,submitted_by,submitted_at,original_start_at,timely,reason) VALUES('legacy-request','legacy-lesson','legacy-student','legacy-student','2032-01-08T09:00:00.000Z','2032-01-10T09:00:00.000Z',1,'Прежнее заявление');
    INSERT INTO lesson_journal VALUES('legacy-lesson','legacy-student',4,'Публичный отзыв','Историческая личная заметка','legacy-teacher','2025-01-01');
    PRAGMA user_version=2;
  `);
  old.close();
  for (let pass = 0; pass < 2; pass++) {
    const db = openDatabase(path);
    try {
      assert.ok(db.prepare('PRAGMA user_version').get().user_version >= 3);
      assert.equal(db.prepare("SELECT status FROM enrollments WHERE student_id='legacy-student'").get().status, 'active');
      assert.equal(db.prepare('SELECT sum(lessons) AS n FROM ledger').get().n, -2);
      assert.equal(db.prepare('SELECT format FROM lessons').get().format, 'individual');
      assert.equal(db.prepare('SELECT reason FROM cancellation_requests').get().reason, 'Прежнее заявление');
      assert.equal(db.prepare('SELECT private_note FROM lesson_journal').get().private_note, 'Историческая личная заметка');
      assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 2);
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), []);
    } finally { db.close(); }
  }
});
