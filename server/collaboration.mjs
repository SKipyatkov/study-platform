import * as Y from "yjs";
import { WebSocketServer, WebSocket } from "ws";
import { randomUUID } from "node:crypto";
import { transaction } from "./db.mjs";
const MAX_CODE = 100000,
  MAX_STATE = 768000;
export function createCollaboration(d) {
  const {
    db,
    one,
    all,
    run,
    ensure,
    refreshUser,
    timestamp,
    configuredOrigin,
    production,
  } = d;
  const rooms = new Map();
  let timer,
    closing = false;
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 1100000,
    perMessageDeflate: false,
  });
  const team = (p) =>
    one("SELECT * FROM project_teams WHERE project_id=?", p.id);
  function access(u, p, lessonId) {
    if (!u || !p || u.blocked || u.role === "parent" || d.examLocked?.(u)) return false;
    if (u.role === "admin") return true;
    const t = team(p);
    if (t) {
      if (u.role === "student")
        return (
          !!one(
            "SELECT 1 FROM project_members WHERE project_id=? AND student_id=? AND active=1",
            p.id,
            u.id,
          ) &&
          !!one(
            "SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND group_name=?",
            u.id,
            t.course_id,
            t.group_name,
          )
        );
      if (u.role === "teacher")
        return (
          !!one(
            "SELECT 1 FROM enrollments e JOIN project_members m ON m.student_id=e.student_id WHERE m.project_id=? AND m.active=1 AND e.course_id=? AND e.group_name=? AND e.teacher_id=?",
            p.id,
            t.course_id,
            t.group_name,
            u.id,
          ) ||
          !!one(
            "SELECT 1 FROM lessons WHERE id=? AND id=? AND teacher_id=? AND course_id=? AND group_name=?",
            lessonId || "",
            t.lesson_id,
            u.id,
            t.course_id,
            t.group_name,
          )
        );
      return false;
    }
    if (p.user_id === u.id) return true;
    if (u.role !== "teacher") return false;
    return (
      !!one(
        "SELECT 1 FROM enrollments WHERE student_id=? AND teacher_id=?",
        p.user_id,
        u.id,
      ) ||
      !!one(
        "SELECT 1 FROM project_context pc JOIN lessons l ON l.id=pc.lesson_id JOIN lesson_students ls ON ls.lesson_id=l.id WHERE pc.project_id=? AND l.id=? AND l.teacher_id=? AND ls.student_id=?",
        p.id,
        lessonId || "",
        u.id,
        p.user_id,
      )
    );
  }
  function readOnly(u, p) {
    if (!u || !p) return true;
    const t = team(p);
    if (t)
      return (
        !one(
          "SELECT 1 FROM project_members m JOIN enrollments e ON e.student_id=m.student_id WHERE m.project_id=? AND m.active=1 AND e.course_id=? AND e.group_name=? AND e.status='active'",
          p.id,
          t.course_id,
          t.group_name,
        ) ||
        (u.role === "student" &&
          !one(
            "SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",
            u.id,
            t.course_id,
          ))
      );
    const context = one(
      "SELECT * FROM project_context WHERE project_id=?",
      p.id,
    );
    if (context)
      return !one(
        "SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",
        p.user_id,
        context.course_id,
      );
    const owner = one("SELECT role FROM users WHERE id=?", p.user_id);
    return (
      owner?.role === "student" &&
      !!one("SELECT 1 FROM enrollments WHERE student_id=?", p.user_id) &&
      !one(
        "SELECT 1 FROM enrollments WHERE student_id=? AND status='active'",
        p.user_id,
      )
    );
  }
  function dto(u, p) {
    const t = team(p),
      stored = one(
        "SELECT revision FROM project_documents WHERE project_id=?",
        p.id,
      );
    return {
      id: p.id,
      title: p.title,
      language: p.language,
      code: p.code,
      ownerId: p.user_id,
      ownerName: one("SELECT name FROM users WHERE id=?", p.user_id)?.name,
      updatedAt: p.updated_at,
      kind: t ? "team" : "personal",
      lessonId:
        t?.lesson_id ??
        one("SELECT lesson_id FROM project_context WHERE project_id=?", p.id)
          ?.lesson_id ??
        null,
      memberIds: t
        ? all(
            "SELECT student_id FROM project_members WHERE project_id=? AND active=1",
            p.id,
          ).map((x) => x.student_id)
        : [],
      revision: stored?.revision ?? 0,
      readOnly: readOnly(u, p),
    };
  }
  function load(p) {
    const doc = new Y.Doc();
    doc.getText("code");
    const row = one("SELECT * FROM project_documents WHERE project_id=?", p.id);
    if (row) Y.applyUpdate(doc, row.state);
    else {
      doc.getText("code").insert(0, p.code);
      run(
        "INSERT INTO project_documents VALUES(?,?,0)",
        p.id,
        Buffer.from(Y.encodeStateAsUpdate(doc)),
      );
    }
    return { doc, revision: row?.revision ?? 0 };
  }
  function room(p) {
    if (!rooms.has(p.id)) rooms.set(p.id, { ...load(p), clients: new Set() });
    return rooms.get(p.id);
  }
  const send = (ws, m) => {
    if (ws.readyState === WebSocket.OPEN) {
      if (ws.bufferedAmount > 2000000) {
        ws.close(1008, "Slow client");
        return;
      }
      ws.send(JSON.stringify(m));
    }
  };
  function authorized(c, write = false) {
    if (closing) return false;
    const u = refreshUser(c.req),
      p = one("SELECT * FROM projects WHERE id=?", c.projectId);
    if (!u || !access(u, p, c.lessonId) || (write && readOnly(u, p))) {
      c.ws.close(1008, "Access revoked");
      return false;
    }
    c.user = u;
    const readonly = readOnly(u, p);
    if (c.readOnly !== undefined && c.readOnly !== readonly) {
      c.ws.close(1008, "Permissions changed");
      return false;
    }
    c.readOnly = readonly;
    return true;
  }
  function broadcast(r, m, except) {
    for (const c of r.clients) if (c !== except && authorized(c)) send(c.ws, m);
  }
  function presence(r) {
    if (closing) return;
    const peers = [...r.clients]
      .filter((c) => authorized(c))
      .map((c) => ({
        connectionId: c.id,
        user: { id: c.user.id, name: c.user.name, color: c.color },
        cursor: c.cursor,
      }));
    broadcast(r, { type: "presence", peers });
  }
  function validate(doc) {
    ensure(
      doc.share.size === 1 && doc.share.has("code"),
      400,
      "Only code text is allowed",
    );
    const text = doc.getText("code");
    ensure(text.length <= MAX_CODE, 413, "Project too large");
    for (const delta of text.toDelta())
      ensure(
        typeof delta.insert === "string" && !delta.attributes,
        400,
        "Only plain code text is allowed",
      );
    ensure(
      Y.encodeStateAsUpdate(doc).length <= MAX_STATE,
      413,
      "Document too large",
    );
  }
  function commit(p, r, next) {
    validate(next);
    const state = Y.encodeStateAsUpdate(next),
      code = next.getText("code").toString(),
      revision = r.revision + 1;
    transaction(db, () => {
      if (
        code !== p.code &&
        (!r.lastVersion || Date.now() - r.lastVersion >= 30000)
      )
        run(
          "INSERT INTO project_versions VALUES(?,?,?,?)",
          randomUUID(),
          p.id,
          p.code,
          timestamp(),
        );
      run(
        "UPDATE project_documents SET state=?,revision=? WHERE project_id=?",
        Buffer.from(state),
        revision,
        p.id,
      );
      run(
        "UPDATE projects SET code=?,updated_at=? WHERE id=?",
        code,
        timestamp(),
        p.id,
      );
    });
    if (
      code !== p.code &&
      (!r.lastVersion || Date.now() - r.lastVersion >= 30000)
    )
      r.lastVersion = Date.now();
    const old = r.doc;
    r.doc = next;
    r.revision = revision;
    old.destroy();
    return state;
  }
  function replace(p, code, title, language, expectedRevision) {
    const r = room(p);
    ensure(
      Number.isInteger(expectedRevision) && expectedRevision === r.revision,
      409,
      "Проект изменился. Обновите его перед сохранением",
    );
    const next = new Y.Doc();
    Y.applyUpdate(next, Y.encodeStateAsUpdate(r.doc));
    next.transact(() => {
      const t = next.getText("code");
      t.delete(0, t.length);
      t.insert(0, code);
    });
    validate(next);
    const state = Y.encodeStateAsUpdate(next),
      revision = r.revision + 1;
    transaction(db, () => {
      run(
        "INSERT INTO project_versions VALUES(?,?,?,?)",
        randomUUID(),
        p.id,
        p.code,
        timestamp(),
      );
      run(
        "UPDATE project_documents SET state=?,revision=? WHERE project_id=?",
        Buffer.from(state),
        revision,
        p.id,
      );
      run(
        "UPDATE projects SET title=?,language=?,code=?,updated_at=? WHERE id=?",
        title,
        language,
        code,
        timestamp(),
        p.id,
      );
    });
    r.doc.destroy();
    r.doc = next;
    r.revision = revision;
    broadcast(r, {
      type: "update",
      update: Buffer.from(state).toString("base64"),
      revision,
    });
    if (!r.clients.size) {
      r.doc.destroy();
      rooms.delete(p.id);
    }
    return revision;
  }
  function attach(server) {
    server.on("upgrade", (req, socket, head) => {
      try {
        const url = new URL(req.url, "http://localhost"),
          match = url.pathname.match(
            /^\/api\/projects\/([^/]+)\/collaboration$/,
          );
        ensure(match, 404);
        const origin = req.headers.origin,
          expected =
            configuredOrigin ||
            `${production ? "https" : "http"}://${req.headers.host}`;
        ensure(
          origin === expected ||
            (!production &&
              !configuredOrigin &&
              ["http://localhost:5173", "http://127.0.0.1:5173"].includes(
                origin,
              )),
          403,
        );
        const user = refreshUser(req),
          p = one("SELECT * FROM projects WHERE id=?", match[1]),
          lessonId = url.searchParams.get("lessonId");
        ensure(access(user, p, lessonId), 403);
        ensure(
          wss.clients.size < 200 &&
            [...wss.clients].filter((ws) => ws._collabUserId === user.id)
              .length < 8,
          503,
        );
        wss.handleUpgrade(req, socket, head, (ws) => {
          ws._collabUserId = user.id;
          const r = room(p),
            id = randomUUID(),
            color = ["#7c3aed", "#0891b2", "#c2410c", "#15803d"][
              parseInt(user.id.replace(/\D/g, "") || "0", 10) % 4
            ],
            c = {
              ws,
              req,
              user,
              projectId: p.id,
              lessonId,
              id,
              color,
              cursor: null,
              tokens: 120,
              at: Date.now(),
              readOnly: readOnly(user, p),
            };
          r.clients.add(c);
          send(ws, {
            type: "init",
            update: Buffer.from(Y.encodeStateAsUpdate(r.doc)).toString(
              "base64",
            ),
            revision: r.revision,
            readOnly: readOnly(user, p),
            connectionId: id,
            user: { id: user.id, name: user.name, color },
            peers: [],
          });
          presence(r);
          ws.on("error", () => {});
          ws.on("close", () => {
            r.clients.delete(c);
            presence(r);
            if (!r.clients.size) {
              r.doc.destroy();
              rooms.delete(p.id);
            }
          });
          ws.on("message", (data, binary) => {
            let next;
            try {
              ensure(!binary, 400);
              ensure(authorized(c), 403);
              const now = Date.now();
              c.tokens = Math.min(120, c.tokens + (now - c.at) * 0.03);
              c.at = now;
              ensure(c.tokens >= 1, 429);
              c.tokens--;
              const m = JSON.parse(data.toString());
              ensure(m && typeof m === "object", 400);
              if (m.type === "awareness") {
                ensure(
                  m.cursor === null ||
                    (Number.isInteger(m.cursor?.anchor) &&
                      Number.isInteger(m.cursor?.head) &&
                      m.cursor.anchor >= 0 &&
                      m.cursor.head >= 0 &&
                      m.cursor.anchor <= MAX_CODE &&
                      m.cursor.head <= MAX_CODE),
                  400,
                );
                c.cursor = m.cursor;
                presence(r);
                return;
              }
              ensure(m.type === "update" && authorized(c, true), 403);
              ensure(
                typeof m.id === "string" &&
                  m.id.length > 0 &&
                  m.id.length <= 80 &&
                  typeof m.update === "string" &&
                  m.update.length <= 1050000 &&
                  /^[A-Za-z0-9+/]*={0,2}$/.test(m.update),
                400,
              );
              const raw = Buffer.from(m.update, "base64");
              ensure(raw.length > 0 && raw.length <= MAX_STATE, 413);
              next = new Y.Doc();
              Y.applyUpdate(next, Y.encodeStateAsUpdate(r.doc));
              Y.applyUpdate(next, raw);
              validate(next);
              const current = one("SELECT * FROM projects WHERE id=?", p.id);
              const state = commit(current, r, next);
              next = null;
              broadcast(r, {
                type: "update",
                update: Buffer.from(state).toString("base64"),
                revision: r.revision,
              });
              send(ws, { type: "ack", id: m.id, revision: r.revision });
            } catch (error) {
              next?.destroy();
              send(ws, {
                type: "error",
                error: error.status ? error.message : "Некорректное обновление",
              });
              ws.close(1008, "Invalid collaboration message");
            }
          });
        });
      } catch (error) {
        socket.end(
          `HTTP/1.1 ${error.status || 400} Rejected\r\nConnection: close\r\n\r\n`,
        );
      }
    });
    server.on("listening", () => {
      timer = setInterval(() => {
        for (const r of rooms.values())
          for (const c of r.clients) authorized(c);
      }, 1000);
      timer.unref();
    });
    server.on("close", close);
  }
  function close() {
    closing = true;
    clearInterval(timer);
    for (const ws of wss.clients) ws.terminate();
    for (const r of rooms.values()) r.doc.destroy();
    rooms.clear();
  }
  function createTeam(user, p, b) {
    ensure(
      user.role === "teacher" || user.role === "admin",
      403,
      "Команду создаёт преподаватель",
    );
    const l = one("SELECT * FROM lessons WHERE id=?", b.lessonId);
    ensure(
      l && (user.role === "admin" || l.teacher_id === user.id),
      404,
      "Занятие не найдено",
    );
    ensure(
      Array.isArray(b.memberIds) &&
        b.memberIds.length >= 2 &&
        b.memberIds.length <= 12 &&
        new Set(b.memberIds).size === b.memberIds.length,
      400,
      "Выберите от 2 до 12 учеников",
    );
    for (const id of b.memberIds)
      ensure(
        one(
          "SELECT 1 FROM lesson_students ls JOIN enrollments e ON e.student_id=ls.student_id WHERE ls.lesson_id=? AND ls.student_id=? AND e.course_id=? AND e.group_name=? AND e.status='active'",
          l.id,
          id,
          l.course_id,
          l.group_name,
        ),
        400,
        "Участники должны учиться в одной активной группе",
      );
    run(
      "INSERT INTO project_teams VALUES(?,?,?,?)",
      p.id,
      l.id,
      l.course_id,
      l.group_name,
    );
    for (const id of b.memberIds)
      run("INSERT INTO project_members VALUES(?,?,1)", p.id, id);
  }
  function bindPersonal(user, p, b) {
    if (!b.lessonId || user.role !== "student") return;
    const l = one(
      "SELECT l.* FROM lessons l JOIN lesson_students ls ON ls.lesson_id=l.id WHERE l.id=? AND ls.student_id=?",
      b.lessonId,
      user.id,
    );
    ensure(l, 404, "Занятие не найдено");
    ensure(
      one(
        "SELECT 1 FROM enrollments WHERE student_id=? AND course_id=? AND status='active'",
        user.id,
        l.course_id,
      ),
      403,
      "Курс завершён",
    );
    run("INSERT INTO project_context VALUES(?,?,?)", p.id, l.id, l.course_id);
  }
  return {
    disconnectStudent(id) {
      for (const ws of wss.clients) if (ws._collabUserId === id) ws.close(1008, "Exam started");
    },
    bindPersonal,
    access,
    readOnly,
    dto,
    replace,
    attach,
    close,
    createTeam,
    hasDocument: (p) =>
      !!one("SELECT 1 FROM project_documents WHERE project_id=?", p.id),
  };
}
