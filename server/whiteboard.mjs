import { createHash, randomUUID } from "node:crypto";
import { transaction } from "./db.mjs";
const uuid =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const canonical = (value) =>
  value === null || typeof value !== "object"
    ? JSON.stringify(value)
    : Array.isArray(value)
      ? "[" + value.map(canonical).join(",") + "]"
      : "{" +
        Object.keys(value)
          .sort()
          .map((k) => JSON.stringify(k) + ":" + canonical(value[k]))
          .join(",") +
        "}";
export function createWhiteboard(d) {
  const {
    db,
    one,
    all,
    run,
    ensure,
    body,
    send,
    refreshUser,
    timestamp,
    nowMs,
  } = d;
  function access(user, id) {
    ensure(user, 401, "Сессия завершена");
    const lesson = one("SELECT * FROM lessons WHERE id=?", id);
    ensure(lesson && user.role !== "parent", 404, "Доска не найдена");
    const staff =
      user.role === "admin" ||
      (user.role === "teacher" && lesson.teacher_id === user.id);
    if (!staff) {
      ensure(
        user.role === "student" &&
          one(
            "SELECT 1 FROM lesson_students ls JOIN enrollments e ON e.student_id=ls.student_id AND e.course_id=? WHERE ls.lesson_id=? AND ls.student_id=?",
            lesson.course_id,
            id,
            user.id,
          ),
        404,
        "Доска не найдена",
      );
      ensure(
        lesson.started_at || lesson.status === "completed",
        403,
        "Доска откроется после начала занятия",
      );
    }
    return { lesson, staff };
  }
  function studentWritable(user, lesson) {
    return (
      user.role === "student" &&
      !!one(
        "SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",
        user.id,
        lesson.course_id,
      ) &&
      (!!lesson.is_makeup ||
        !one(
          "SELECT 1 FROM cancellation_requests WHERE lesson_id=? AND student_id=? AND status='approved' AND timely=1",
          lesson.id,
          user.id,
        ))
    );
  }
  function load(id) {
    run("INSERT OR IGNORE INTO lesson_whiteboards(lesson_id) VALUES(?)", id);
    const r = one("SELECT * FROM lesson_whiteboards WHERE lesson_id=?", id);
    return { ...r, elements: JSON.parse(r.scene) };
  }
  function undoable(user, state) {
    for (const op of db
      .prepare(
        "SELECT * FROM whiteboard_operations WHERE lesson_id=? AND actor_id=? AND undone=0 AND type IN ('add','erase') ORDER BY revision DESC",
      )
      .iterate(state.lesson_id, user.id)) {
      const payload = JSON.parse(op.payload),
        exists = state.elements.some((e) => e.id === payload.element.id);
      if (op.type === "add" ? exists : !exists) return { ...op, data: payload };
    }
    return null;
  }
  function dto(user, acl, state) {
    const canDraw =
      acl.lesson.status === "in_progress" &&
      (acl.staff ||
        (!!state.students_can_draw && studentWritable(user, acl.lesson)));
    return {
      width: 1000,
      height: 600,
      revision: state.revision,
      studentsCanDraw: !!state.students_can_draw,
      elements: state.elements,
      canDraw,
      canModerate: acl.staff,
      canUndo: canDraw && !!undoable(user, state),
      readOnly: !canDraw,
    };
  }
  function element(input, user) {
    ensure(
      input && typeof input === "object" && !Array.isArray(input),
      400,
      "Некорректный элемент",
    );
    const { kind } = input;
    ensure(
      ["stroke", "rect", "ellipse", "text"].includes(kind),
      400,
      "Неизвестный инструмент",
    );
    ensure(
      typeof input.color === "string" && /^#[a-f0-9]{6}$/i.test(input.color),
      400,
      "Некорректный цвет",
    );
    const finite = (n, min, max) =>
      typeof n === "number" && Number.isFinite(n) && n >= min && n <= max;
    ensure(finite(input.width, 1, 20), 400, "Некорректная толщина");
    const e = {
      id: randomUUID(),
      authorId: user.id,
      kind,
      color: input.color.toLowerCase(),
      width: input.width,
    };
    if (kind === "stroke") {
      ensure(
        Array.isArray(input.points) &&
          input.points.length >= 2 &&
          input.points.length <= 2000,
        400,
        "Линия должна содержать от 2 до 2000 точек",
      );
      e.points = input.points.map((p) => {
        ensure(
          p && finite(p.x, 0, 1000) && finite(p.y, 0, 600),
          400,
          "Точка за пределами доски",
        );
        return { x: p.x, y: p.y };
      });
    } else {
      ensure(
        finite(input.x, 0, 1000) && finite(input.y, 0, 600),
        400,
        "Элемент за пределами доски",
      );
      e.x = input.x;
      e.y = input.y;
      if (kind === "text") {
        ensure(
          typeof input.text === "string" &&
            input.text.trim().length > 0 &&
            input.text.length <= 1000,
          400,
          "Текст должен содержать от 1 до 1000 символов",
        );
        ensure(
          !/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input.text),
          400,
          "Недопустимый текст",
        );
        e.text = input.text;
        ensure(
          finite(input.fontSize ?? 24, 12, 48),
          400,
          "Некорректный размер текста",
        );
        e.fontSize = input.fontSize ?? 24;
      } else {
        ensure(
          finite(input.w, 1, 1000) &&
            finite(input.h, 1, 600) &&
            input.x + input.w <= 1000 &&
            input.y + input.h <= 600,
          400,
          "Фигура за пределами доски",
        );
        e.w = input.w;
        e.h = input.h;
      }
    }
    return e;
  }
  function boundScene(elements) {
    ensure(elements.length <= 500, 413, "На доске уже 500 элементов");
    ensure(
      elements.reduce((n, e) => n + (e.points?.length || 0), 0) <= 25000,
      413,
      "Слишком много точек на доске",
    );
    ensure(
      Buffer.byteLength(JSON.stringify(elements)) <= 1000000,
      413,
      "Доска слишком большая",
    );
  }
  async function route(req, res, user, path, method) {
    const match = path.match(/^\/api\/lessons\/([^/]+)\/whiteboard$/);
    if (!match) return false;
    ensure(["GET", "POST"].includes(method), 405, "Метод не поддерживается");
    let fresh = refreshUser(req),
      acl = access(fresh, match[1]);
    if (method === "GET") {
      const board = dto(fresh, acl, load(match[1]));
      const since = new URL(req.url, "http://localhost").searchParams.get(
        "sinceRevision",
      );
      const unchanged = since !== null && String(board.revision) === since;
      if (unchanged) delete board.elements;
      send(res, 200, { board, ...(unchanged ? { unchanged: true } : {}) });
      return true;
    }
    const b = await body(req);
    fresh = refreshUser(req);
    acl = access(fresh, match[1]);
    ensure(
      acl.lesson.status === "in_progress",
      409,
      "Доска изменяется только во время занятия",
    );
    ensure(
      b && typeof b.operationId === "string" && uuid.test(b.operationId),
      400,
      "Нужен UUID операции",
    );
    ensure(
      ["add", "erase", "undo", "clear", "policy"].includes(b.type),
      400,
      "Неизвестная операция",
    );
    const fingerprint = createHash("sha256").update(canonical(b)).digest("hex");
    const result = transaction(db, () => {
      const state = load(match[1]);
      const existing = one(
        "SELECT * FROM whiteboard_operations WHERE lesson_id=? AND actor_id=? AND operation_id=?",
        match[1],
        fresh.id,
        b.operationId,
      );
      if (existing) {
        ensure(
          existing.fingerprint === fingerprint,
          409,
          "Операция уже использована для других данных",
        );
        return {
          board: dto(fresh, acl, state),
          operation: {
            id: existing.id,
            revision: existing.revision,
            type: existing.type,
          },
        };
      }
      const canDraw = dto(fresh, acl, state).canDraw;
      let payload = {};
      if (b.type === "policy") {
        ensure(acl.staff, 403, "Разрешение меняет преподаватель");
        ensure(
          typeof b.studentsCanDraw === "boolean",
          400,
          "Укажите разрешение рисования",
        );
        state.students_can_draw = b.studentsCanDraw ? 1 : 0;
        payload = { studentsCanDraw: b.studentsCanDraw };
      } else if (b.type === "clear") {
        ensure(acl.staff, 403, "Доску очищает преподаватель");
        ensure(b.confirm === true, 400, "Подтвердите очистку");
        ensure(
          Number.isSafeInteger(b.expectedRevision) &&
            b.expectedRevision === state.revision,
          409,
          "Доска изменилась. Подтвердите очистку заново",
        );
        state.elements = [];
        run(
          "UPDATE whiteboard_operations SET undone=1 WHERE lesson_id=? AND undone=0",
          match[1],
        );
        payload = {};
      } else {
        ensure(canDraw, 403, "Рисование сейчас недоступно");
        if (b.type === "add") {
          const e = element(b.element, fresh);
          state.elements.push(e);
          payload = { element: e };
        } else if (b.type === "erase") {
          ensure(typeof b.elementId === "string", 400, "Укажите элемент");
          const e = state.elements.find((e) => e.id === b.elementId);
          ensure(e, 404, "Элемент не найден");
          ensure(
            acl.staff || e.authorId === fresh.id,
            403,
            "Можно стирать только свои элементы",
          );
          state.elements = state.elements.filter((x) => x.id !== e.id);
          payload = { element: e };
        } else {
          const op = undoable(fresh, state);
          ensure(op, 409, "Нет своих действий для отмены");
          if (op.type === "add")
            state.elements = state.elements.filter(
              (e) => e.id !== op.data.element.id,
            );
          else state.elements.push(op.data.element);
          run("UPDATE whiteboard_operations SET undone=1 WHERE id=?", op.id);
          payload = { undoneOperationId: op.id };
        }
      }
      boundScene(state.elements);
      ensure(
        one(
          "SELECT COUNT(*) AS n FROM whiteboard_operations WHERE lesson_id=?",
          match[1],
        ).n < 4000,
        429,
        "Достигнут лимит операций занятия",
      );
      ensure(
        one(
          "SELECT COUNT(*) AS n FROM whiteboard_operations WHERE lesson_id=? AND actor_id=? AND created_at>?",
          match[1],
          fresh.id,
          new Date(nowMs() - 60000).toISOString(),
        ).n < 120,
        429,
        "Слишком частые действия",
      );
      const id = randomUUID(),
        revision = state.revision + 1;
      run(
        "UPDATE lesson_whiteboards SET scene=?,revision=?,students_can_draw=? WHERE lesson_id=?",
        JSON.stringify(state.elements),
        revision,
        state.students_can_draw,
        match[1],
      );
      run(
        "INSERT INTO whiteboard_operations(id,lesson_id,actor_id,operation_id,fingerprint,type,revision,payload,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        id,
        match[1],
        fresh.id,
        b.operationId,
        fingerprint,
        b.type,
        revision,
        JSON.stringify(payload),
        timestamp(),
      );
      state.revision = revision;
      return {
        board: dto(fresh, acl, state),
        operation: { id, revision, type: b.type },
      };
    });
    send(res, 200, result);
    return true;
  }
  return { route };
}
