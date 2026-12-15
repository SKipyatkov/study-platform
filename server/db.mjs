import { DatabaseSync } from 'node:sqlite';
import { backfillRewards } from './rewards.mjs';
import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const DEMO_PASSWORD = randomBytes(18).toString('base64url');
export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  return `${salt}:${scryptSync(password, salt, 64).toString('hex')}`;
}
export function checkPassword(password, hash) {
  const [salt, key] = (hash || '').split(':');
  if (!salt || !key) return false;
  const actual = scryptSync(password, salt, 64);
  const expected = Buffer.from(key, 'hex');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}
export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const result = fn(); db.exec('COMMIT'); return result; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
export function openDatabase(path = ':memory:') {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.function('school_now',()=>new Date().toISOString());
  db.exec(`PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000;
  CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY,login TEXT UNIQUE NOT NULL,password_hash TEXT NOT NULL,name TEXT NOT NULL,role TEXT NOT NULL CHECK(role IN ('student','parent','teacher','admin')),timezone TEXT NOT NULL DEFAULT 'Asia/Omsk',family_id TEXT,blocked INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),expires_at INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS courses (id TEXT PRIMARY KEY,title TEXT NOT NULL,description TEXT NOT NULL,color TEXT NOT NULL,icon TEXT NOT NULL,language TEXT NOT NULL,age TEXT NOT NULL,total_lessons INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS enrollments (student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),teacher_id TEXT NOT NULL REFERENCES users(id),group_name TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'active',PRIMARY KEY(student_id,course_id));
  CREATE TABLE IF NOT EXISTS lessons (id TEXT PRIMARY KEY,course_id TEXT NOT NULL REFERENCES courses(id),teacher_id TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,starts_at TEXT NOT NULL,duration INTEGER NOT NULL DEFAULT 60,status TEXT NOT NULL DEFAULT 'scheduled',group_name TEXT NOT NULL,content TEXT NOT NULL,teacher_notes TEXT NOT NULL DEFAULT '',started_at TEXT,completed_at TEXT);
  CREATE TABLE IF NOT EXISTS lesson_students (lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),PRIMARY KEY(lesson_id,student_id));
  CREATE TABLE IF NOT EXISTS attendance (lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),status TEXT NOT NULL CHECK(status IN ('present','absent')),PRIMARY KEY(lesson_id,student_id));
  CREATE TABLE IF NOT EXISTS assignment_templates (id TEXT PRIMARY KEY,course_id TEXT NOT NULL REFERENCES courses(id),lesson_id TEXT REFERENCES lessons(id),title TEXT NOT NULL,description TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 1,hidden_tests TEXT NOT NULL DEFAULT '[]',teacher_answer TEXT NOT NULL DEFAULT '',max_attempts INTEGER NOT NULL DEFAULT 3);
  CREATE TABLE IF NOT EXISTS assignments (id TEXT PRIMARY KEY,template_id TEXT NOT NULL REFERENCES assignment_templates(id),student_id TEXT NOT NULL REFERENCES users(id),due_at TEXT NOT NULL,extra_attempts INTEGER NOT NULL DEFAULT 0,UNIQUE(template_id,student_id));
  CREATE TABLE IF NOT EXISTS submissions (id TEXT PRIMARY KEY,assignment_id TEXT NOT NULL REFERENCES assignments(id),student_id TEXT NOT NULL REFERENCES users(id),answer TEXT NOT NULL,snapshot TEXT NOT NULL,created_at TEXT NOT NULL,idempotency_key TEXT NOT NULL,UNIQUE(student_id,idempotency_key));
  CREATE TABLE IF NOT EXISTS reviews (id TEXT PRIMARY KEY,submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),teacher_id TEXT NOT NULL REFERENCES users(id),grade INTEGER NOT NULL CHECK(grade BETWEEN 2 AND 5),comment TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY,title TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('group','student_teacher','parent_teacher')),course_id TEXT REFERENCES courses(id),archived INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS conversation_members (conversation_id TEXT NOT NULL REFERENCES conversations(id),user_id TEXT NOT NULL REFERENCES users(id),read_at TEXT,PRIMARY KEY(conversation_id,user_id));
  CREATE TABLE IF NOT EXISTS messages (id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL REFERENCES conversations(id),author_id TEXT NOT NULL REFERENCES users(id),text TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS ledger (id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),type TEXT NOT NULL,lessons INTEGER NOT NULL,amount INTEGER NOT NULL DEFAULT 0,author_id TEXT NOT NULL REFERENCES users(id),reason TEXT NOT NULL,lesson_id TEXT REFERENCES lessons(id),reverses_id TEXT UNIQUE REFERENCES ledger(id),event_key TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS idempotency (scope TEXT NOT NULL,key TEXT NOT NULL,fingerprint TEXT NOT NULL,response TEXT NOT NULL,PRIMARY KEY(scope,key));
  CREATE TABLE IF NOT EXISTS teacher_rates (teacher_id TEXT PRIMARY KEY REFERENCES users(id),amount INTEGER NOT NULL);
  CREATE TABLE IF NOT EXISTS payroll (id TEXT PRIMARY KEY,lesson_id TEXT NOT NULL REFERENCES lessons(id),teacher_id TEXT NOT NULL REFERENCES users(id),amount INTEGER NOT NULL,event_key TEXT UNIQUE NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS projects (id TEXT PRIMARY KEY,user_id TEXT NOT NULL REFERENCES users(id),title TEXT NOT NULL,language TEXT NOT NULL,code TEXT NOT NULL,updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS project_versions (id TEXT PRIMARY KEY,project_id TEXT NOT NULL REFERENCES projects(id),code TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS audit (id TEXT PRIMARY KEY,actor_id TEXT REFERENCES users(id),action TEXT NOT NULL,object_id TEXT NOT NULL,details TEXT NOT NULL,created_at TEXT NOT NULL);
  CREATE TRIGGER IF NOT EXISTS ledger_no_update BEFORE UPDATE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS ledger_no_delete BEFORE DELETE ON ledger BEGIN SELECT RAISE(ABORT,'ledger is append-only'); END;
  CREATE TRIGGER IF NOT EXISTS submission_no_update BEFORE UPDATE ON submissions BEGIN SELECT RAISE(ABORT,'submission is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS submission_no_delete BEFORE DELETE ON submissions BEGIN SELECT RAISE(ABORT,'submission is immutable'); END;
  CREATE TRIGGER IF NOT EXISTS review_no_update BEFORE UPDATE ON reviews BEGIN SELECT RAISE(ABORT,'review is immutable'); END;
  `);
  migrateV2(db);
  migrateV3(db);
  migrateV4(db);
  migrateV5(db);
  migrateV6(db);
  migrateV7(db);
  migrateV8(db);
  migrateV9(db);
  migrateV10(db);
  migrateV11(db);
  migrateV12(db);
  return db;
}
export function migrateV2(db) {
  const version = db.prepare('PRAGMA user_version').get().user_version;
  if (version >= 2) return;
  transaction(db, () => {
    // v1 rows retain explicit legacy group semantics, never infer format from size.
    const columns = new Set(db.prepare('PRAGMA table_info(lessons)').all().map(c => c.name));
    if (!columns.has('format')) db.exec("ALTER TABLE lessons ADD COLUMN format TEXT NOT NULL DEFAULT 'group' CHECK(format IN ('individual','group'))");
    if (!columns.has('is_makeup')) db.exec('ALTER TABLE lessons ADD COLUMN is_makeup INTEGER NOT NULL DEFAULT 0');
    if (!columns.has('entitlement_id')) db.exec('ALTER TABLE lessons ADD COLUMN entitlement_id TEXT');
    if (!columns.has('rate_snapshot')) db.exec('ALTER TABLE lessons ADD COLUMN rate_snapshot INTEGER');
    const payrollColumns = new Set(db.prepare('PRAGMA table_info(payroll)').all().map(c=>c.name));
    if (!payrollColumns.has('reverses_id')) db.exec('ALTER TABLE payroll ADD COLUMN reverses_id TEXT REFERENCES payroll(id)');
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS payroll_reversal_once ON payroll(reverses_id) WHERE reverses_id IS NOT NULL');
    db.exec(`
      CREATE TABLE IF NOT EXISTS cancellation_requests (
        id TEXT PRIMARY KEY,lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),
        submitted_by TEXT NOT NULL REFERENCES users(id),submitted_at TEXT NOT NULL,original_start_at TEXT NOT NULL,
        timely INTEGER NOT NULL,reason TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
        decision_reason TEXT,decided_by TEXT REFERENCES users(id),decided_at TEXT,UNIQUE(lesson_id,student_id)
      );
      CREATE TABLE IF NOT EXISTS makeups (
        id TEXT PRIMARY KEY,source_lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),
        course_id TEXT NOT NULL REFERENCES courses(id),request_id TEXT UNIQUE REFERENCES cancellation_requests(id),
        status TEXT NOT NULL DEFAULT 'available' CHECK(status IN ('available','scheduled','completed')),
        lesson_id TEXT REFERENCES lessons(id),created_at TEXT NOT NULL,UNIQUE(source_lesson_id,student_id)
      );
      CREATE TABLE IF NOT EXISTS lesson_journal (
        lesson_id TEXT NOT NULL REFERENCES lessons(id),student_id TEXT NOT NULL REFERENCES users(id),
        grade INTEGER CHECK(grade BETWEEN 2 AND 5),comment TEXT NOT NULL DEFAULT '',private_note TEXT NOT NULL DEFAULT '',
        author_id TEXT NOT NULL REFERENCES users(id),updated_at TEXT NOT NULL,PRIMARY KEY(lesson_id,student_id)
      );
      CREATE TABLE IF NOT EXISTS attendance_corrections (
        id TEXT PRIMARY KEY,lesson_id TEXT NOT NULL REFERENCES lessons(id),actor_id TEXT NOT NULL REFERENCES users(id),
        reason TEXT NOT NULL,before_json TEXT NOT NULL,after_json TEXT NOT NULL,created_at TEXT NOT NULL
      );
      UPDATE lessons SET rate_snapshot=COALESCE((SELECT p.amount FROM payroll p WHERE p.lesson_id=lessons.id AND p.amount>=0 ORDER BY p.rowid LIMIT 1),(SELECT r.amount FROM teacher_rates r WHERE r.teacher_id=lessons.teacher_id),0) WHERE status='completed' AND rate_snapshot IS NULL;
      CREATE INDEX IF NOT EXISTS cancellation_lesson ON cancellation_requests(lesson_id,student_id,status);
      CREATE INDEX IF NOT EXISTS makeup_student ON makeups(student_id,status);
      PRAGMA user_version=2;
    `);
  });
}
export function migrateV3(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 3) return;
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS course_completions (
        id TEXT PRIMARY KEY,student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),
        student_name TEXT NOT NULL,course_title TEXT NOT NULL,grade INTEGER NOT NULL CHECK(grade BETWEEN 2 AND 5),
        comment TEXT NOT NULL,completed_at TEXT NOT NULL,completed_by TEXT NOT NULL REFERENCES users(id),
        UNIQUE(student_id,course_id)
      );
      CREATE TABLE IF NOT EXISTS certificate_sequences (year INTEGER PRIMARY KEY,last_number INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS certificates (
        id TEXT PRIMARY KEY,completion_id TEXT NOT NULL REFERENCES course_completions(id),
        student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),
        student_name TEXT NOT NULL,course_title TEXT NOT NULL,completed_at TEXT NOT NULL,grade INTEGER NOT NULL CHECK(grade BETWEEN 2 AND 5),
        status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','issued','revoked')),
        number TEXT UNIQUE,issued_at TEXT,issued_by TEXT REFERENCES users(id),revoked_at TEXT,revoked_by TEXT REFERENCES users(id),
        revocation_reason TEXT,replaces_id TEXT UNIQUE REFERENCES certificates(id),reissue_reason TEXT,created_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS certificate_initial_once ON certificates(completion_id) WHERE replaces_id IS NULL;
      CREATE TRIGGER IF NOT EXISTS completion_no_update BEFORE UPDATE ON course_completions BEGIN SELECT RAISE(ABORT,'completion is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS completion_no_delete BEFORE DELETE ON course_completions BEGIN SELECT RAISE(ABORT,'completion is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS certificate_no_delete BEFORE DELETE ON certificates BEGIN SELECT RAISE(ABORT,'certificate history is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS certificate_snapshot_immutable BEFORE UPDATE ON certificates WHEN
        NEW.completion_id IS NOT OLD.completion_id OR NEW.student_id IS NOT OLD.student_id OR NEW.course_id IS NOT OLD.course_id OR
        NEW.student_name IS NOT OLD.student_name OR NEW.course_title IS NOT OLD.course_title OR NEW.completed_at IS NOT OLD.completed_at OR
        NEW.grade IS NOT OLD.grade OR NEW.replaces_id IS NOT OLD.replaces_id OR NEW.reissue_reason IS NOT OLD.reissue_reason OR NEW.created_at IS NOT OLD.created_at
        BEGIN SELECT RAISE(ABORT,'certificate snapshot is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS certificate_issued_immutable BEFORE UPDATE ON certificates WHEN OLD.number IS NOT NULL AND
        (NEW.number IS NOT OLD.number OR NEW.issued_at IS NOT OLD.issued_at OR NEW.issued_by IS NOT OLD.issued_by)
        BEGIN SELECT RAISE(ABORT,'issued certificate is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS certificate_state_forward BEFORE UPDATE ON certificates WHEN
        (OLD.status='revoked' AND NEW.status<>'revoked') OR (OLD.status='issued' AND NEW.status='pending')
        BEGIN SELECT RAISE(ABORT,'certificate status cannot be restored'); END;
      PRAGMA user_version=3;
    `);
  });
}
export function migrateV4(db) {
  if(db.prepare('PRAGMA user_version').get().user_version>=4)return;
  transaction(db,()=>db.exec(`
    CREATE TABLE IF NOT EXISTS video_room_versions (
      lesson_id TEXT PRIMARY KEY REFERENCES lessons(id),version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0)
    );
    PRAGMA user_version=4;
  `));
}
export function migrateV5(db) {
  if(db.prepare('PRAGMA user_version').get().user_version>=5)return;
  transaction(db,()=>db.exec(`
    CREATE TABLE IF NOT EXISTS project_teams (project_id TEXT PRIMARY KEY REFERENCES projects(id),lesson_id TEXT NOT NULL REFERENCES lessons(id),course_id TEXT NOT NULL REFERENCES courses(id),group_name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS project_members (project_id TEXT NOT NULL REFERENCES projects(id),student_id TEXT NOT NULL REFERENCES users(id),active INTEGER NOT NULL DEFAULT 1 CHECK(active IN (0,1)),PRIMARY KEY(project_id,student_id));
    CREATE TABLE IF NOT EXISTS project_context (project_id TEXT PRIMARY KEY REFERENCES projects(id),lesson_id TEXT NOT NULL REFERENCES lessons(id),course_id TEXT NOT NULL REFERENCES courses(id));
    CREATE TABLE IF NOT EXISTS project_documents (project_id TEXT PRIMARY KEY REFERENCES projects(id),state BLOB NOT NULL,revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0));
    PRAGMA user_version=5;
  `));
}
export function migrateV6(db) {
  if(db.prepare('PRAGMA user_version').get().user_version>=6)return;
  transaction(db,()=>db.exec(`
    CREATE TABLE IF NOT EXISTS lesson_whiteboards (lesson_id TEXT PRIMARY KEY REFERENCES lessons(id),scene TEXT NOT NULL DEFAULT '[]',revision INTEGER NOT NULL DEFAULT 0 CHECK(revision>=0),students_can_draw INTEGER NOT NULL DEFAULT 0 CHECK(students_can_draw IN (0,1)));
    CREATE TABLE IF NOT EXISTS whiteboard_operations (id TEXT PRIMARY KEY,lesson_id TEXT NOT NULL REFERENCES lessons(id),actor_id TEXT NOT NULL REFERENCES users(id),operation_id TEXT NOT NULL,fingerprint TEXT NOT NULL,type TEXT NOT NULL CHECK(type IN ('add','erase','undo','clear','policy')),revision INTEGER NOT NULL,payload TEXT NOT NULL,undone INTEGER NOT NULL DEFAULT 0 CHECK(undone IN (0,1)),created_at TEXT NOT NULL,UNIQUE(lesson_id,actor_id,operation_id),UNIQUE(lesson_id,revision));
    CREATE INDEX IF NOT EXISTS whiteboard_actor_operations ON whiteboard_operations(lesson_id,actor_id,revision DESC);
    PRAGMA user_version=6;
  `));
}
export function migrateV7(db) {
  if(db.prepare('PRAGMA user_version').get().user_version>=7)return;
  transaction(db,()=>{
    if(!db.prepare('PRAGMA table_info(assignments)').all().some(c=>c.name==='settings_revision'))db.exec('ALTER TABLE assignments ADD COLUMN settings_revision INTEGER NOT NULL DEFAULT 0');
    db.exec(`
    CREATE TABLE IF NOT EXISTS review_history (
      id TEXT PRIMARY KEY,submission_id TEXT NOT NULL REFERENCES submissions(id),teacher_id TEXT NOT NULL REFERENCES users(id),
      grade INTEGER NOT NULL CHECK(grade BETWEEN 2 AND 5),comment TEXT NOT NULL,created_at TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK(outcome IN ('accepted','needs_revision')),replaces_review_id TEXT UNIQUE REFERENCES review_history(id),reason TEXT NOT NULL DEFAULT ''
    );
    INSERT OR IGNORE INTO review_history(id,submission_id,teacher_id,grade,comment,created_at,outcome) SELECT id,submission_id,teacher_id,grade,comment,created_at,'accepted' FROM reviews;
    CREATE UNIQUE INDEX IF NOT EXISTS review_initial_once ON review_history(submission_id) WHERE replaces_review_id IS NULL;
    CREATE INDEX IF NOT EXISTS review_submission_history ON review_history(submission_id,created_at);
    CREATE TRIGGER IF NOT EXISTS review_history_no_update BEFORE UPDATE ON review_history BEGIN SELECT RAISE(ABORT,'review history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS review_history_no_delete BEFORE DELETE ON review_history BEGIN SELECT RAISE(ABORT,'review history is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS review_no_delete BEFORE DELETE ON reviews BEGIN SELECT RAISE(ABORT,'review is immutable'); END;
    PRAGMA user_version=7;
  `);});
}
export function migrateV8(db) {
  if(db.prepare('PRAGMA user_version').get().user_version>=8)return;
  transaction(db,()=>db.exec(`
    CREATE TABLE IF NOT EXISTS team_assignments (id TEXT PRIMARY KEY,project_id TEXT NOT NULL UNIQUE REFERENCES projects(id),template_id TEXT NOT NULL REFERENCES assignment_templates(id),teacher_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),group_name TEXT NOT NULL,due_at TEXT NOT NULL,max_attempts INTEGER NOT NULL,extra_attempts INTEGER NOT NULL DEFAULT 0,settings_revision INTEGER NOT NULL DEFAULT 0,created_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS team_assignment_members (team_id TEXT NOT NULL REFERENCES team_assignments(id),assignment_id TEXT NOT NULL UNIQUE REFERENCES assignments(id),student_id TEXT NOT NULL REFERENCES users(id),student_name TEXT NOT NULL,PRIMARY KEY(team_id,student_id));
    CREATE TABLE IF NOT EXISTS team_attempts (team_id TEXT NOT NULL REFERENCES team_assignments(id),attempt INTEGER NOT NULL,submission_id TEXT NOT NULL UNIQUE REFERENCES submissions(id),project_revision INTEGER NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(team_id,attempt));
    CREATE TRIGGER IF NOT EXISTS team_member_no_update BEFORE UPDATE ON team_assignment_members BEGIN SELECT RAISE(ABORT,'team membership is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS team_member_no_delete BEFORE DELETE ON team_assignment_members BEGIN SELECT RAISE(ABORT,'team membership is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS team_attempt_no_update BEFORE UPDATE ON team_attempts BEGIN SELECT RAISE(ABORT,'team attempt is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS team_attempt_no_delete BEFORE DELETE ON team_attempts BEGIN SELECT RAISE(ABORT,'team attempt is immutable'); END;
    PRAGMA user_version=8;
  `));
}
export function migrateV9(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 9) return;
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS module_completions(
        student_id TEXT NOT NULL REFERENCES users(id),course_id TEXT NOT NULL REFERENCES courses(id),
        module_number INTEGER NOT NULL CHECK(module_number>0),grade INTEGER NOT NULL CHECK(grade BETWEEN 2 AND 5),
        teacher_id TEXT NOT NULL REFERENCES users(id),completed_at TEXT NOT NULL,PRIMARY KEY(student_id,course_id,module_number));
      CREATE TABLE IF NOT EXISTS reward_events(
        id TEXT PRIMARY KEY,event_key TEXT NOT NULL UNIQUE,student_id TEXT NOT NULL REFERENCES users(id),
        course_id TEXT NOT NULL REFERENCES courses(id),group_name TEXT NOT NULL,
        kind TEXT NOT NULL CHECK(kind IN ('homework','attendance','achievement','course','manual','module')),
        source_id TEXT NOT NULL,title TEXT NOT NULL,xp INTEGER NOT NULL,coins INTEGER NOT NULL,
        reason TEXT NOT NULL,author_id TEXT REFERENCES users(id),created_at TEXT NOT NULL,effective_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS rewards_student_course ON reward_events(student_id,course_id,group_name);
      CREATE INDEX IF NOT EXISTS rewards_source ON reward_events(kind,student_id,source_id);
      CREATE TRIGGER IF NOT EXISTS reward_no_update BEFORE UPDATE ON reward_events BEGIN SELECT RAISE(ABORT,'reward is immutable'); END;
      CREATE TRIGGER IF NOT EXISTS reward_no_delete BEFORE DELETE ON reward_events BEGIN SELECT RAISE(ABORT,'reward is immutable'); END;
    `);
    backfillRewards(db);
    db.exec('PRAGMA user_version=9');
  });
}
export function seedDemo(db, now = new Date(), password = DEMO_PASSWORD) {
  if (db.prepare('SELECT count(*) AS n FROM users').get().n) return false;
  transaction(db, () => {
    const hash = hashPassword(password), created = now.toISOString();
    const addUser = db.prepare('INSERT INTO users(id,login,password_hash,name,role,family_id,created_at) VALUES(?,?,?,?,?,?,?)');
    for (const [id, login, name, role, family] of [
      ['student-1','student','Саша Морозов','student','family-1'],['parent-1','parent','Елена Морозова','parent','family-1'],
      ['teacher-1','teacher','Анна Соколова','teacher',null],['admin-1','admin','Администратор школы','admin',null],
      ['student-2','student2','Миша Волков','student','family-2'],['parent-2','parent2','Ольга Волкова','parent','family-2'],
      ['teacher-2','teacher2','Иван Петров','teacher',null],
    ]) addUser.run(id, login, hash, name, role, family, created);
    const courses = [
      ['python','Python: от идеи к программе','Пишем первые программы, создаём игры и учимся решать задачи.','#6366f1','🐍','python','10–14 лет',32],
      ['web','Веб-разработка','Создаём собственные сайты с HTML, CSS и JavaScript.','#ec4899','🌐','javascript','11–16 лет',32],
      ['cpp','Основы C++','Изучаем алгоритмы, типы данных и создаём быстрые программы.','#f59e0b','⚡','cpp','13–17 лет',32],
      ['computer','Компьютерная грамотность','Уверенно работаем с компьютером и изучаем цифровой мир.','#10b981','💻','text','6–9 лет',16],
    ];
    for (const c of courses) db.prepare('INSERT INTO courses VALUES(?,?,?,?,?,?,?,?)').run(...c);
    for (const [student,course,teacher,group] of [['student-1','python','teacher-1','Python · ПТ-17'],['student-1','web','teacher-1','Веб · СБ-12'],['student-2','python','teacher-2','Python · СР-18']]) {
      db.prepare('INSERT INTO enrollments(student_id,course_id,teacher_id,group_name) VALUES(?,?,?,?)').run(student,course,teacher,group);
      db.prepare('INSERT INTO ledger VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(`seed-${student}-${course}`,student,course,'payment',8,960000,'admin-1','Демонстрационная оплата абонемента',null,null,`seed:${student}:${course}`,created);
    }
    const offset = (hours) => new Date(now.getTime()+hours*3600000).toISOString();
    for (const [id,course,teacher,title,date,group,student] of [
      ['lesson-python','python','teacher-1','Условия: учим программу принимать решения',offset(2),'Python · ПТ-17','student-1'],
      ['lesson-web','web','teacher-1','Мой первый сайт: структура HTML',offset(26),'Веб · СБ-12','student-1'],
      ['lesson-python-next','python','teacher-1','Циклы: повторяем с умом',offset(170),'Python · ПТ-17','student-1'],
      ['lesson-private','python','teacher-2','Личная программа второй семьи',offset(3),'Python · СР-18','student-2'],
    ]) {
      db.prepare('INSERT INTO lessons(id,course_id,teacher_id,title,starts_at,group_name,content,teacher_notes) VALUES(?,?,?,?,?,?,?,?)').run(id,course,teacher,title,date,group,'Разберём задачу по шагам. Сначала составим алгоритм, затем напишем программу и проверим результат.','Скрытые методические заметки преподавателя');
      db.prepare('INSERT INTO lesson_students VALUES(?,?)').run(id,student);
    }
    for (const [id,course,title,description,student] of [
      ['assignment-python','python','Космический калькулятор','Напиши программу, которая спрашивает возраст и выводит, сколько лет тебе будет через 5 лет.','student-1'],
      ['assignment-web','web','Страница обо мне','Создай HTML-страницу с заголовком, абзацем и списком своих увлечений.','student-1'],
      ['assignment-private','python','Задание другой семьи','Приватное задание ученика второй семьи.','student-2'],
    ]) {
      db.prepare('INSERT INTO assignment_templates(id,course_id,title,description,hidden_tests,teacher_answer) VALUES(?,?,?,?,?,?)').run(`template-${id}`,course,title,description,'[{"input":"10","expected":"15"}]','Преподавательский ответ');
      db.prepare('INSERT INTO assignments(id,template_id,student_id,due_at) VALUES(?,?,?,?)').run(id,`template-${id}`,student,offset(168));
    }
    for (const [id,title,type,members] of [
      ['chat-group','Python · ПТ-17','group',['student-1','teacher-1']],
      ['chat-student','Анна Соколова','student_teacher',['student-1','teacher-1']],
      ['chat-parent','Анна Соколова · родители','parent_teacher',['parent-1','teacher-1']],
      ['chat-private','Чат второй семьи','student_teacher',['student-2','teacher-2']],
    ]) {
      db.prepare('INSERT INTO conversations(id,title,type,course_id) VALUES(?,?,?,?)').run(id,title,type,'python');
      for (const member of members) db.prepare('INSERT INTO conversation_members(conversation_id,user_id) VALUES(?,?)').run(id,member);
      db.prepare('INSERT INTO messages VALUES(?,?,?,?,?)').run(`message-${id}`,id,members[1],'Привет! Здесь можно задать вопрос по занятиям. Буду рада помочь.',created);
    }
    db.prepare('INSERT INTO teacher_rates VALUES(?,?)').run('teacher-1',120000);
    db.prepare('INSERT INTO teacher_rates VALUES(?,?)').run('teacher-2',100000);
    db.prepare('INSERT INTO projects VALUES(?,?,?,?,?,?)').run('project-1','student-1','Космическое приветствие','python','name = input("Как тебя зовут? ")\nprint(f"Привет, {name}! До встречи на орбите 🚀")',created);
  });
  return true;
}

export function migrateV10(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 10) return;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS message_replies(message_id TEXT PRIMARY KEY REFERENCES messages(id),reply_to_id TEXT NOT NULL REFERENCES messages(id));
    CREATE TABLE IF NOT EXISTS notification_settings (
      user_id TEXT PRIMARY KEY REFERENCES users(id), settings TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS notifications (
      id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id),
      event_key TEXT NOT NULL, type TEXT NOT NULL, title TEXT NOT NULL, text TEXT NOT NULL,
      subject TEXT NOT NULL, student_id TEXT, created_at TEXT NOT NULL,
      read_at TEXT, suppressed INTEGER NOT NULL DEFAULT 0,
      UNIQUE(user_id,event_key));
    CREATE INDEX IF NOT EXISTS notification_source ON notifications(user_id,type,subject);
    CREATE INDEX IF NOT EXISTS notification_inbox ON notifications(user_id,suppressed,created_at);
    CREATE TABLE IF NOT EXISTS assignment_times (
      assignment_id TEXT PRIMARY KEY REFERENCES assignments(id) ON DELETE CASCADE, assigned_at TEXT NOT NULL);
    CREATE TRIGGER IF NOT EXISTS assignment_time_insert AFTER INSERT ON assignments
      BEGIN INSERT INTO assignment_times VALUES(NEW.id,school_now()); END;
    PRAGMA user_version=10;
  `));
}

export function migrateV11(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 11) return;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS chat_files (
      message_id TEXT PRIMARY KEY REFERENCES messages(id),
      name TEXT NOT NULL, type TEXT NOT NULL, content BLOB NOT NULL CHECK(length(content) BETWEEN 1 AND 2097152));
    CREATE TABLE IF NOT EXISTS chat_changes (
      message_id TEXT PRIMARY KEY REFERENCES messages(id), edited_at TEXT,
      deleted_at TEXT, deleted_by TEXT REFERENCES users(id), reason TEXT);
    CREATE TABLE IF NOT EXISTS chat_reports (
      id TEXT PRIMARY KEY, message_id TEXT NOT NULL REFERENCES messages(id),
      reporter_id TEXT NOT NULL REFERENCES users(id), snapshot TEXT NOT NULL,
      reason TEXT NOT NULL, created_at TEXT NOT NULL,
      resolved_at TEXT, resolved_by TEXT REFERENCES users(id), resolution TEXT);
    CREATE UNIQUE INDEX IF NOT EXISTS chat_report_open ON chat_reports(message_id,reporter_id) WHERE resolved_at IS NULL;
    CREATE TABLE IF NOT EXISTS chat_mutes (
      user_id TEXT PRIMARY KEY REFERENCES users(id), until_at TEXT NOT NULL,
      moderator_id TEXT NOT NULL REFERENCES users(id), reason TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS chat_timeline ON messages(conversation_id,created_at);
    PRAGMA user_version=11;
  `));
}

export function migrateV12(db) {
  if (db.prepare('PRAGMA user_version').get().user_version >= 12) return;
  transaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS exams (
      id TEXT PRIMARY KEY, course_id TEXT NOT NULL REFERENCES courses(id), title TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('ОГЭ','ЕГЭ')), duration INTEGER NOT NULL,
      opens_at TEXT NOT NULL, closes_at TEXT NOT NULL, questions TEXT NOT NULL, count INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS exam_attempts (
      id TEXT PRIMARY KEY, exam_id TEXT NOT NULL REFERENCES exams(id),
      student_id TEXT NOT NULL REFERENCES users(id), teacher_id TEXT NOT NULL REFERENCES users(id),
      started_at TEXT NOT NULL, ends_at TEXT NOT NULL, submitted_at TEXT, graded_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('active','pending','graded')),
      seed TEXT NOT NULL, questions TEXT NOT NULL, answers TEXT NOT NULL DEFAULT '{}',
      grades TEXT NOT NULL DEFAULT '{}', revision INTEGER NOT NULL DEFAULT 0,
      UNIQUE(exam_id,student_id));
    CREATE UNIQUE INDEX IF NOT EXISTS exam_one_active ON exam_attempts(student_id) WHERE status='active';
    CREATE INDEX IF NOT EXISTS exam_due ON exam_attempts(ends_at) WHERE status='active';
    PRAGMA user_version=12;
  `));
}
