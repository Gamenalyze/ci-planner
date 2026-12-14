import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { parse } from "../vendor/yaml/dist/index.js";
import { optimizeOverlap } from "../src/optimization.mjs";

const workflow = ".github/workflows/verify.yml";
const trailer = [
  "permissions:",
  "  contents: read",
  "jobs:",
  "  verify:",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo verify",
  "  success-dependent:",
  "    if: success()",
  "    needs: [verify]",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo check success",
  "  required-gate:",
  "    if: always()",
  "    needs: [verify]",
  "    runs-on: ubuntu-latest",
  "    steps:",
  "      - run: echo require verification",
].join("\n");
const repositoryWorkflow = (on) => "name: Verify\non: " + on + "\n" + trailer;
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function git(root, args) {
  return execFileSync("git", args, {
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function repository(t, source) {
  const root = fs.mkdtempSync(
    path.join(os.tmpdir(), "ci-planner-overlap-test-"),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, ["init", "--quiet", "--initial-branch=main"]);
  git(root, ["config", "user.name", "CI Planner Test"]);
  git(root, ["config", "user.email", "test@example.invalid"]);
  git(root, ["config", "core.autocrlf", "false"]);
  const file = path.join(root, workflow);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  git(root, ["add", "--", workflow]);
  git(root, [
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--quiet",
    "-m",
    "Fixture",
  ]);
  return { root: fs.realpathSync(root), file };
}

test("preview preserves exact original bytes, jobs and all source/non-PR event definitions", (t) => {
  const source = repositoryWorkflow(
    [
      "",
      "  pull_request:",
      "    types: [opened, synchronize, reopened, ready_for_review]",
      "    branches: [main, 'release/**']",
      "  push:",
      "    branches: [main]",
      "  schedule:",
      "    - cron: '0 3 * * *'",
      "  workflow_dispatch: {}",
    ].join("\n"),
  ).replaceAll("\n", "\r\n");
  const { root, file } = repository(t, source);
  const report = optimizeOverlap({ root, workflow });
  assert.equal(report.status, "preview");
  assert.equal(report.ref, git(root, ["rev-parse", "HEAD"]).trim());
  assert.equal(report.workflowSha256, sha256(source));
  assert.equal(report.proposalSha256, sha256(report.content));
  assert.match(report.previewSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(report.previewSha256, report.workflowSha256);
  assert.equal(fs.readFileSync(file, "utf8"), source);
  assert.equal(git(root, ["status", "--porcelain"]), "");
  assert(report.content.startsWith(source + "\r\nconcurrency:\r\n"));
  const changed = parse(report.content);
  const concurrency = changed.concurrency;
  delete changed.concurrency;
  assert.deepEqual(changed, parse(source));
  assert.match(
    concurrency.group,
    /^ci-planner-pr-[0-9a-f]{16}-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.run_id \}\}$/,
  );
  assert.equal(
    concurrency["cancel-in-progress"],
    "$" + "{{ github.event_name == 'pull_request' }}",
  );
});

function githubEnvironment(t, overrides) {
  for (const [key, value] of Object.entries(overrides)) {
    const previous = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
}

test("refuses local workflow changes inside GitHub Actions", (t) => {
  githubEnvironment(t, { GITHUB_ACTIONS: "true" });
  assert.throws(
    () => optimizeOverlap({ workflow, apply: true, expect: "0".repeat(64) }),
    /local-only/,
  );
});

test("a clean local apply requires the exact digest and changes only the committed workflow", (t) => {
  githubEnvironment(t, { GITHUB_ACTIONS: undefined, GITHUB_EVENT_NAME: undefined });
  const { root, file } = repository(
    t,
    repositoryWorkflow("[pull_request, push]"),
  );
  let preview = optimizeOverlap({ root, workflow });
  assert.throws(
    () =>
      optimizeOverlap({ root, workflow, apply: true, expect: "0".repeat(64) }),
    /does not match/,
  );
  assert.throws(
    () => optimizeOverlap({ root, workflow, apply: true }),
    /--expect/,
  );
  assert.throws(
    () => optimizeOverlap({ root, workflow, expect: preview.previewSha256 }),
    /--apply/,
  );
  assert.equal(git(root, ["status", "--porcelain"]), "");

  const extraFile = path.join(root, "extra.txt");
  fs.writeFileSync(extraFile, "untracked");
  assert.throws(
    () =>
      optimizeOverlap({
        root,
        workflow,
        apply: true,
        expect: preview.previewSha256,
      }),
    /clean worktree/,
  );
  git(root, ["add", "--", "extra.txt"]);
  git(root, [
    "-c",
    "commit.gpgSign=false",
    "commit",
    "--quiet",
    "-m",
    "Unrelated",
  ]);
  assert.throws(
    () =>
      optimizeOverlap({
        root,
        workflow,
        apply: true,
        expect: preview.previewSha256,
      }),
    /preview context/,
  );
  const prior = preview;
  preview = optimizeOverlap({ root, workflow });
  assert.equal(prior.workflowSha256, preview.workflowSha256);
  assert.equal(prior.proposalSha256, preview.proposalSha256);
  assert.notEqual(prior.previewSha256, preview.previewSha256);
  const report = optimizeOverlap({
    root,
    workflow,
    apply: true,
    expect: preview.previewSha256,
  });
  assert.equal(report.status, "applied");
  assert.equal(fs.readFileSync(file, "utf8"), preview.content);
  assert.equal(git(root, ["status", "--porcelain"]).trim(), "M " + workflow);
  assert.throws(
    () =>
      optimizeOverlap({
        root,
        workflow,
        apply: true,
        expect: preview.previewSha256,
      }),
    /bytes differ/,
  );

  const changedSource =
    repositoryWorkflow("pull_request") + "\n# changed since preview\n";
  fs.writeFileSync(file, changedSource);
  git(root, ["add", "--", workflow]);
  git(root, ["-c", "commit.gpgSign=false", "commit", "--quiet", "-m", "Edit"]);
  assert.throws(
    () =>
      optimizeOverlap({
        root,
        workflow,
        apply: true,
        expect: preview.previewSha256,
      }),
    /does not match/,
  );
  assert.equal(fs.readFileSync(file, "utf8"), changedSource);
});

test("does not trust an edited, symlinked, untracked or nested workflow path", (t) => {
  const source = repositoryWorkflow("pull_request");
  const { root, file } = repository(t, source);
  fs.writeFileSync(file, source + "\n# dirty\n");
  assert.throws(() => optimizeOverlap({ root, workflow }), /bytes differ/);
  fs.unlinkSync(file);
  const untracked = path.join(root, "symlink-target");
  fs.writeFileSync(untracked, source);
  fs.symlinkSync(untracked, file);
  assert.throws(() => optimizeOverlap({ root, workflow }), /regular file/);
  fs.unlinkSync(file);
  fs.writeFileSync(file, source);
  const directory = path.dirname(file);
  const relocated = path.join(root, "workflows-copy");
  fs.renameSync(directory, relocated);
  fs.symlinkSync(relocated, directory);
  assert.throws(() => optimizeOverlap({ root, workflow }), /real directories/);
  assert.throws(
    () =>
      optimizeOverlap({ root, workflow: ".github/workflows/untracked.yml" }),
    /committed regular/,
  );
  assert.throws(
    () =>
      optimizeOverlap({ root, workflow: ".github/workflows/../verify.yml" }),
    /direct .github\/workflows/,
  );
});

test("refuses ambiguous YAML, existing concurrency and unsupported event modes", async (t) => {
  const cases = [
    [
      repositoryWorkflow("pull_request") + "\nconcurrency: null\n",
      /Existing workflow concurrency/,
    ],
    [repositoryWorkflow("[pull_request, workflow_call]"), /Reusable workflows/],
    [
      repositoryWorkflow("[pull_request, pull_request_target]"),
      /pull_request_target/,
    ],
    [repositoryWorkflow("push"), /Expected pull_request/],
    [
      repositoryWorkflow("\n  pull_request:\n    types: [synchronize, edited]"),
      /source pull_request/,
    ],
    [
      repositoryWorkflow("\n  pull_request:\n    types: [labeled]"),
      /source pull_request/,
    ],
    [
      repositoryWorkflow("\n  pull_request:\n    arbitrary: true"),
      /Unknown pull_request/,
    ],
    [repositoryWorkflow("pull_request") + "\non: push\n", /unambiguous YAML/],
    [
      repositoryWorkflow("pull_request").replace(
        "permissions:",
        "permissions: &perms",
      ),
      /anchors or tags/,
    ],
    [
      repositoryWorkflow("pull_request") + "\n---\nname: extra\n",
      /unambiguous YAML/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "contents: read",
        "contents: write",
      ),
      /read-only permissions/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "permissions:\n  contents: read\n",
        "",
      ),
      /read-only permissions/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "    runs-on:",
        "    permissions: write-all\n    runs-on:",
      ),
      /read-only permissions/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "    runs-on:",
        "    environment: production\n    runs-on:",
      ),
      /Deployment environments/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "    runs-on:",
        "    uses: ./.github/workflows/other.yml\n    runs-on:",
      ),
      /reusable jobs/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "echo verify",
        "git push origin HEAD",
      ),
      /deployment or publication/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "run: echo verify",
        "uses: actions/deploy-pages@v4",
      ),
      /deployment or publication/,
    ],
    [
      repositoryWorkflow("pull_request").replace(
        "echo verify",
        "echo $" + "{{ secrets.DEPLOY_TOKEN }}",
      ),
      /references secrets/,
    ],
  ];
  for (const [source, error] of cases) {
    await t.test(String(error), (subtest) => {
      const { root, file } = repository(subtest, source);
      assert.throws(() => optimizeOverlap({ root, workflow }), error);
      assert.equal(fs.readFileSync(file, "utf8"), source);
    });
  }
});

test("CLI renders the preview and applies only the exact sealed proposal", (t) => {
  const { root, file } = repository(t, repositoryWorkflow("pull_request"));
  const cli = (...args) => execFileSync(process.execPath, [
    "bin/ci-planner.mjs", "optimize-overlap", "--root", root, "--workflow", workflow, ...args,
  ], { encoding: "utf8", env: {
    ...process.env, GITHUB_ACTIONS: "", GITHUB_EVENT_NAME: "",
  } });
  const preview = JSON.parse(cli());
  assert.equal(preview.status, "preview");
  assert.ok(cli("--format", "markdown").includes(preview.previewSha256));
  assert.equal(fs.readFileSync(file, "utf8"), repositoryWorkflow("pull_request"));
  const applied = JSON.parse(cli("--apply", "--expect", preview.previewSha256));
  assert.equal(applied.status, "applied");
  assert.equal(fs.readFileSync(file, "utf8"), preview.content);
});

test("refuses inherited workflow secrets and configured image publication", (t) => {
  const base = repositoryWorkflow("pull_request");
  const { root: inherited } = repository(t, "env:\n  TOKEN: $" +
    "{{ secrets.PUBLISH_TOKEN }}\n" + base);
  assert.throws(() => optimizeOverlap({ root: inherited, workflow }), /references secrets/);
  const imageStep = "      - uses: docker/build-push-action@v6\n        with:\n          push: ";
  for (const value of ["true", "$" + "{{ vars.PUBLISH }}"]) {
    const { root } = repository(t, base.replace("      - run: echo verify", imageStep + value));
    assert.throws(() => optimizeOverlap({ root, workflow }), /publication/);
  }
  const exporterStep = imageStep.replace("push: ", "outputs: ");
  const { root: exporter } = repository(t,
    base.replace("      - run: echo verify", exporterStep + "type=registry"));
  assert.throws(() => optimizeOverlap({ root: exporter, workflow }), /publication/);
  const { root: buildOnly } = repository(t,
    base.replace("      - run: echo verify", imageStep + "false"));
  assert.equal(optimizeOverlap({ root: buildOnly, workflow }).status, "preview");
});

test("leaves workflows with existing job concurrency to manual review", (t) => {
  const source = repositoryWorkflow("pull_request").replace("  verify:\n",
    "  verify:\n    concurrency: existing\n");
  const { root } = repository(t, source);
  assert.throws(() => optimizeOverlap({ root, workflow }), /job concurrency/);
});
