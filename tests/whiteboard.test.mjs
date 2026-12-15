import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { collaborationFixture } from "../scripts/collaboration-smoke.mjs";
const path = "/lessons/lesson-python/whiteboard";
const shape = {
  kind: "rect",
  x: 20,
  y: 30,
  w: 80,
  h: 40,
  color: "#7c3aed",
  width: 3,
};
async function fixture(t) {
  const f = await collaborationFixture();
  t.after(() => f.close());
  assert.equal(
    (await f.request("/lessons/lesson-python/start", "teacher", {})).status,
    200,
  );
  const op = (account, value) =>
    f.request(path, account, { operationId: randomUUID(), ...value });
  return { ...f, op };
}
test("concurrent adds commute and clear requires reconfirming the latest board revision", async (t) => {
  const f = await fixture(t);
  await f.op("teacher", { type: "policy", studentsCanDraw: true });
  const before = (await f.request(path, "teacher")).data.board;
  const replies = await Promise.all([
    f.op("teacher", { type: "add", element: shape }),
    f.op("student", { type: "add", element: { ...shape, x: 150 } }),
  ]);
  assert.ok(replies.every((r) => r.status === 200));
  assert.equal(
    (await f.request(path, "teacher")).data.board.elements.length,
    2,
  );
  assert.equal(
    (
      await f.op("teacher", {
        type: "clear",
        confirm: true,
        expectedRevision: before.revision,
      })
    ).status,
    409,
  );
  assert.equal(
    (await f.request(path, "teacher")).data.board.elements.length,
    2,
  );
  const current = (await f.request(path, "teacher")).data.board;
  const clear = await f.op("teacher", {
    type: "clear",
    confirm: true,
    expectedRevision: current.revision,
  });
  assert.equal(clear.status, 200);
  assert.equal(clear.data.board.elements.length, 0);
});
test("undo preserves the author of an erased element and clear cannot be undone", async (t) => {
  const f = await fixture(t);
  await f.op("teacher", { type: "policy", studentsCanDraw: true });
  const add = await f.op("student", { type: "add", element: shape });
  const original = add.data.board.elements[0];
  await f.op("teacher", { type: "erase", elementId: original.id });
  const undo = await f.op("teacher", { type: "undo" });
  assert.equal(undo.status, 200);
  assert.deepEqual(undo.data.board.elements, [original]);
  await f.op("teacher", {
    type: "clear",
    confirm: true,
    expectedRevision: undo.data.board.revision,
  });
  assert.equal((await f.op("student", { type: "undo" })).status, 409);
  assert.equal((await f.op("teacher", { type: "undo" })).status, 409);
});
test("rejected shapes cannot change revision and unchanged polling still reflects current permissions", async (t) => {
  const f = await fixture(t),
    first = (await f.request(path, "student")).data.board;
  for (const element of [
    { ...shape, x: -1 },
    { ...shape, w: 1001 },
    { ...shape, width: 0 },
    { ...shape, color: "url(javascript:bad)" },
    {
      kind: "stroke",
      color: "#112233",
      width: 2,
      points: [
        { x: 1, y: 2 },
        { x: Infinity, y: 3 },
      ],
    },
  ])
    assert.equal((await f.op("teacher", { type: "add", element })).status, 400);
  assert.equal(
    (await f.request(path, "teacher")).data.board.revision,
    first.revision,
  );
  const poll = await f.request(
    path + `?sinceRevision=${first.revision}`,
    "student",
  );
  assert.equal(poll.data.unchanged, true);
  assert.equal(poll.data.board.elements, undefined);
  assert.equal(poll.data.board.canDraw, false);
  await f.op("teacher", { type: "policy", studentsCanDraw: true });
  const changed = (
    await f.request(path + `?sinceRevision=${first.revision}`, "student")
  ).data;
  assert.ok(!changed.unchanged);
  assert.equal(changed.board.canDraw, true);
  f.db
    .prepare(
      "UPDATE enrollments SET status='completed' WHERE student_id='student-1' AND course_id='python'",
    )
    .run();
  const unchanged = await f.request(
    path + `?sinceRevision=${changed.board.revision}`,
    "student",
  );
  assert.equal(unchanged.data.unchanged, true);
  assert.equal(unchanged.data.board.canDraw, false);
});
