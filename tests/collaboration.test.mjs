import test from "node:test";
import assert from "node:assert/strict";
import { collaborationFixture } from "../scripts/collaboration-smoke.mjs";
import * as Y from "yjs";
async function fixture(t) {
  const f = await collaborationFixture();
  t.after(() => f.close());
  return f;
}
test("substitute access is confined to the personal project bound to their assigned lesson", async (t) => {
  const f = await fixture(t);
  f.db
    .prepare("UPDATE lessons SET teacher_id=? WHERE id=?")
    .run("teacher-2", "lesson-python");
  const created = await f.request("/projects", "student", {
    title: "Lesson workspace",
    language: "python",
    code: "print(1)",
    lessonId: "lesson-python",
  });
  assert.equal(created.status, 201);
  const id = created.data.project.id;
  assert.equal((await f.request(`/projects/${id}`, "teacher2")).status, 404);
  assert.equal(
    (await f.request(`/projects/${id}?lessonId=lesson-python`, "teacher2"))
      .status,
    200,
  );
  assert.equal(
    (await f.request("/projects/project-1?lessonId=lesson-python", "teacher2"))
      .status,
    404,
  );
  const substitute = await f.join("teacher2", id, {
    lessonId: "lesson-python",
  });
  await substitute.update((text) => text.insert(0, "# substitute\n"));
  assert.match(
    (await f.request(`/projects/${id}`, "student")).data.project.code,
    /substitute/,
  );
});
test("new lesson projects lock after their course ends while another active course remains", async (t) => {
  const f = await fixture(t);
  const created = await f.request("/projects", "student", {
    title: "Course-bound",
    language: "python",
    code: "x=1",
    lessonId: "lesson-python",
  });
  assert.equal(created.status, 201);
  const id = created.data.project.id;
  f.db
    .prepare(
      "UPDATE enrollments SET status='completed' WHERE student_id='student-1' AND course_id='python'",
    )
    .run();
  const p = (await f.request(`/projects/${id}`, "student")).data.project;
  assert.equal(p.readOnly, true);
  assert.equal(
    (
      await f.request(
        `/projects/${id}`,
        "teacher",
        { code: "overwrite" },
        "PUT",
      )
    ).status,
    403,
  );
});
test("unsupported Yjs shared types never become durable code and first edit creates recoverable history", async (t) => {
  const f = await fixture(t),
    s = await f.join("student");
  const original = s.text.toString();
  await s.update((text) => text.insert(0, "# save\n"));
  const versions = (await f.request("/projects/project-1/versions", "student"))
    .data.versions;
  assert.ok(versions.some((v) => v.code === original));
  const bad = new Y.Doc();
  bad.getMap("secrets").set("admin", "spoof");
  s.send({
    type: "update",
    id: "bad-type",
    update: Buffer.from(Y.encodeStateAsUpdate(bad)).toString("base64"),
  });
  await s.waitClosed();
  assert.ok(!s.messages.some((m) => m.type === "ack" && m.id === "bad-type"));
  assert.equal(
    (await f.request("/projects/project-1", "student")).data.project.code,
    "# save\n" + original,
  );
  bad.destroy();
});
