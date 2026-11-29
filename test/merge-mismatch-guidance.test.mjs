import test from "node:test";
import assert from "node:assert/strict";
import { fixture } from "./helpers.mjs";
import { planRepository } from "../src/planner.mjs";

// The base branch moving between a PR event and GitHub building its merge ref leaves the event's
// base.sha older than the merge's first parent (Gamenalyze/backend #1898, #1902). The planner
// keeps refusing that pairing, but the refusal must say what differs and how to fix the call.
function movedBase(t) {
  const f = fixture(t, {
    "package.json": '{"type":"module"}',
    "src/a.js": "export const a=1;",
    ".github/workflows/ci.yml":
      "on: pull_request\njobs:\n  test:\n    steps:\n      - run: node --test\n",
  });
  const base = f.sha;
  f.git("checkout", "-b", "feature");
  f.write("src/a.js", "export const a=2;");
  const head = f.commit();
  f.git("checkout", "main");
  f.write("README.md", "main moved");
  const moved = f.commit();
  f.git("merge", "--no-ff", "feature", "-m", "merge");
  return { f, base, head, moved, merge: f.git("rev-parse", "HEAD") };
}
const plan = (f, baseSha, headSha, mergeSha) =>
  planRepository({ root: f.root, baseSha, headSha, mergeSha, repository: "o/r" });

test("a base that moved forward is still refused, with the fix named", (t) => {
  const { f, base, head, moved, merge } = movedBase(t);
  assert.throws(() => plan(f, base, head, merge), (error) => {
    assert.match(error.message, /^Merge commit does not combine the exact base and head: /);
    assert(error.message.includes(`base parent ${moved} is newer than the given base ${base}`));
    assert(error.message.includes(`git rev-parse ${merge}^1`));
    return true;
  });
  // The named fix works: the merge's first parent is the base it was built on.
  const result = plan(f, f.git("rev-parse", merge + "^1"), head, merge);
  assert.equal(result.identity.baseSha, moved);
});

test("a wrong head is refused and named, without the base hint", (t) => {
  const { f, base, moved, merge } = movedBase(t);
  assert.throws(() => plan(f, base, moved, merge), (error) => {
    assert.match(error.message, /its head parent .* is not the given head/);
    assert(!error.message.includes("rev-parse"));
    return true;
  });
});

test("a base the merge does not descend from gets no forward-move hint", (t) => {
  const { f, head, merge } = movedBase(t);
  assert.throws(() => plan(f, head, head, merge), (error) => {
    assert.match(error.message, /its base parent .* is not the given base/);
    assert(!error.message.includes("rev-parse"));
    return true;
  });
});
