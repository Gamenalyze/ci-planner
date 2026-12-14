/** Local preview and explicit application of one workflow concurrency rule. */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isMap, parseDocument, visit } from "../vendor/yaml/dist/index.js";
import { SHA } from "./validation.mjs";

const MAX_WORKFLOW_BYTES = 256 * 1024;
const WORKFLOW_PATH =
  /^\.github\/workflows\/[A-Za-z0-9_-][A-Za-z0-9_.-]{0,127}\.ya?ml$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RULE = "cancel-superseded-pull-request-runs";
const SOURCE_PR_TYPES = [
  "opened",
  "reopened",
  "synchronize",
  "ready_for_review",
];
const PR_FILTERS = ["branches", "branches-ignore", "paths", "paths-ignore"];
const SUPPORTED_EVENTS = [
  "pull_request",
  "push",
  "schedule",
  "workflow_dispatch",
];

const digest = (value) => createHash("sha256").update(value).digest("hex");

function git(root, args) {
  try {
    return execFileSync(
      "git",
      ["--no-optional-locks", "-c", "core.fsmonitor=false", ...args],
      {
        cwd: root,
        maxBuffer: MAX_WORKFLOW_BYTES,
        timeout: 10000,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
  } catch {
    throw Error("Could not read the committed workflow and Git checkout state");
  }
}

function clean(root) {
  if (
    git(root, [
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ]).length
  )
    throw Error(
      "Applying the optimization requires a clean worktree and index",
    );
}

function workflowFile(root, workflow) {
  const directory = path.join(root, ".github");
  const workflows = path.join(directory, "workflows");
  for (const parent of [directory, workflows]) {
    if (!fs.lstatSync(parent).isDirectory())
      throw Error(
        "Workflow directories must be real directories, without symlinks",
      );
  }
  const file = path.join(root, workflow);
  if (!fs.lstatSync(file).isFile())
    throw Error("Workflow must be a regular file, without symlinks");
  return file;
}

function diskWorkflow(file) {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_WORKFLOW_BYTES)
      throw Error("Expected a regular workflow file up to 256 KiB");
    const content = Buffer.alloc(stat.size + 1);
    let used = 0;
    while (used < content.length) {
      const count = fs.readSync(fd, content, used, content.length - used, null);
      if (!count) break;
      used += count;
    }
    if (used !== stat.size)
      throw Error("Workflow changed while reading its bytes");
    return { stat, bytes: content.subarray(0, used) };
  } finally {
    fs.closeSync(fd);
  }
}

function parseWorkflow(source) {
  const doc = parseDocument(source, {
    version: "1.2",
    uniqueKeys: true,
    strict: true,
    prettyErrors: false,
  });
  if (
    doc.errors.length ||
    doc.warnings.length ||
    doc.directives.yaml.explicit ||
    Object.keys(doc.directives.tags).some((tag) => tag !== "!!") ||
    !isMap(doc.contents) ||
    doc.contents.flow
  )
    throw Error(
      "Expected a single unambiguous YAML workflow with a block mapping",
    );

  visit(doc, (_key, node) => {
    if (node?.anchor || node?.tag)
      throw Error("Workflow YAML with anchors or tags requires manual review");
  });
  const workflow = doc.toJS({ mapAsMap: true, maxAliasCount: 0 });
  if (
    [...workflow.keys()].some((key) => typeof key !== "string") ||
    !(workflow.get("jobs") instanceof Map) ||
    !workflow.get("jobs").size
  )
    throw Error("Expected a workflow with a named jobs mapping");
  return workflow;
}

function requireSourceEvents(events) {
  const eventMap =
    events instanceof Map
      ? events
      : new Map(
          (Array.isArray(events) ? events : [events]).map((event) => [
            event,
            null,
          ]),
        );
  if (eventMap.has("workflow_call") || eventMap.has("pull_request_target"))
    throw Error(
      "Reusable workflows and pull_request_target require manual review",
    );
  if (
    !eventMap.has("pull_request") ||
    [...eventMap.keys()].some((event) => !SUPPORTED_EVENTS.includes(event))
  )
    throw Error(
      "Expected pull_request with optional push, schedule or workflow_dispatch events",
    );

  const pullRequest = eventMap.get("pull_request");
  if (pullRequest === null) return;
  if (
    !(pullRequest instanceof Map) ||
    [...pullRequest.keys()].some(
      (key) => key !== "types" && !PR_FILTERS.includes(key),
    )
  )
    throw Error("Unknown pull_request trigger options require manual review");
  for (const [key, values] of pullRequest) {
    if (
      !Array.isArray(values) ||
      !values.length ||
      values.some((value) => typeof value !== "string" || !value) ||
      (key === "types" &&
        values.some((value) => !SOURCE_PR_TYPES.includes(value)))
    )
      throw Error(
        "Only source pull_request activity types and literal event filters are supported",
      );
  }
}

function requireReadOnly(permissions) {
  if (
    permissions !== "read-all" &&
    (!(permissions instanceof Map) ||
      [...permissions.values()].some(
        (value) => !["read", "none"].includes(value),
      ))
  )
    throw Error(
      "Expected explicit read-only permissions on the workflow and its overrides",
    );
}

const DEPLOY_ACTION =
  /(?:^|\/)(?:actions\/deploy-pages|azure\/(?:webapps|functions)-deploy|aws-actions\/amazon-ecs-deploy-task-definition|google-github-actions\/deploy-cloudrun|peaceiris\/actions-gh-pages|softprops\/action-gh-release)(?:@|$)/i;
const SIDE_EFFECT_COMMANDS = [
  /\b(?:git[ \t]+push|npm[ \t]+publish|gh[ \t]+release[ \t]+(?:create|edit|upload|delete)|docker[ \t]+push|(?:kubectl|terraform|tofu)[ \t]+(?:apply|create|delete|destroy)|helm[ \t]+(?:install|upgrade|uninstall))\b/i,
  /\bgh[ \t]+api\b[^;\n|]*(?:--method(?:[ =]+)|-X[ \t]*)(?:POST|PUT|PATCH|DELETE)\b/i,
  /\bcurl\b[^;\n|]*(?:--request(?:[ =]+)|-X[ \t]*)(?:POST|PUT|PATCH|DELETE)\b/i,
  /\bdocker[ \t]+(?:buildx[ \t]+)?build\b[^;\n|]*--push\b/i,
];

function requireReviewableJobs(workflow) {
  requireReadOnly(workflow.get("permissions"));
  const pending = [workflow];
  while (pending.length) {
    const item = pending.pop();
    if (item instanceof Map) pending.push(...item.values());
    else if (Array.isArray(item)) pending.push(...item);
    else if (
      typeof item === "string" &&
      /\bsecrets\s*(?:\.|\[|\)|,|\}\})/i.test(item)
    )
      throw Error("Workflow references secrets and requires manual review");
  }

  for (const job of workflow.get("jobs").values()) {
    if (
      !(job instanceof Map) ||
      job.has("environment") ||
      job.has("uses") ||
      !Array.isArray(job.get("steps"))
    )
      throw Error(
        "Deployment environments and reusable jobs require manual review",
      );
    if (job.has("concurrency")) throw Error("Existing job concurrency requires manual review");
    if (job.has("permissions")) requireReadOnly(job.get("permissions"));
    for (const step of job.get("steps")) {
      if (!(step instanceof Map))
        throw Error("Expected named workflow step mappings");
      const action = step.get("uses") ?? "";
      const inputs = step.get("with");
      const mayPublishImage = /^docker\/build-push-action@/i.test(action) &&
        inputs instanceof Map &&
        (inputs.has("outputs") ||
          (inputs.has("push") && ![false, "false"].includes(inputs.get("push"))));
      if (
        DEPLOY_ACTION.test(action) ||
        mayPublishImage ||
        SIDE_EFFECT_COMMANDS.some((command) =>
          command.test(step.get("run") ?? ""),
        )
      )
        throw Error(
          "Visible workflow deployment or publication steps require manual review",
        );
    }
  }
}

function propose(source, workflow) {
  const original = parseWorkflow(source);
  if (original.has("concurrency"))
    throw Error("Existing workflow concurrency requires manual review");
  requireSourceEvents(original.get("on"));
  requireReviewableJobs(original);
  const eol = source.match(/\r?\n/)?.[0] ?? "\n";
  const prefix = "ci-planner-pr-" + digest(workflow).slice(0, 16);
  const group =
    prefix +
    "-$" +
    "{{ github.event_name }}-$" +
    "{{ github.event.pull_request.number || github.run_id }}";
  const cancel = "$" + "{{ github.event_name == 'pull_request' }}";
  const proposed =
    source +
    (source.endsWith("\n") ? "" : eol) +
    [
      "concurrency:",
      "  group: " + group,
      "  cancel-in-progress: " + cancel,
      "",
    ].join(eol);
  const changed = parseWorkflow(proposed);
  const concurrency = changed.get("concurrency");
  changed.delete("concurrency");
  if (
    !isDeepStrictEqual(original, changed) ||
    !isDeepStrictEqual(
      concurrency,
      new Map([
        ["group", group],
        ["cancel-in-progress", cancel],
      ]),
    )
  )
    throw Error(
      "The proposal would change more than workflow-level concurrency",
    );
  return proposed;
}

function applyProposal(root, workflow, ref, expected, content) {
  clean(root);
  if (
    git(root, ["rev-parse", "--verify", "HEAD^{commit}"]).toString().trim() !==
    ref
  )
    throw Error("The checkout moved since preview; review a new proposal");
  const file = workflowFile(root, workflow);
  const temporary = path.join(
    path.dirname(file),
    ".ci-planner-" + randomUUID() + ".tmp",
  );
  let created = false;
  try {
    const fd = fs.openSync(temporary, "wx", 0o600);
    created = true;
    try {
      fs.writeFileSync(fd, content);
      fs.fchmodSync(fd, expected.stat.mode & 0o777);
    } finally {
      fs.closeSync(fd);
    }
    const current = diskWorkflow(workflowFile(root, workflow));
    if (
      current.stat.ino !== expected.stat.ino ||
      current.stat.dev !== expected.stat.dev ||
      current.stat.mode !== expected.stat.mode ||
      !current.bytes.equals(expected.bytes)
    )
      throw Error("The workflow changed since preview; review a new proposal");
    fs.renameSync(temporary, file);
    created = false;
  } finally {
    if (created) fs.unlinkSync(temporary);
  }
}

/**
 * Preview or explicitly apply a per-PR cancellation group to one committed workflow.
 * The expected SHA-256 binds the exact source commit, workflow path and proposal.
 * No branch, GitHub setting, required check or workflow other than this file is changed.
 */
export function optimizeOverlap({
  root = ".",
  workflow,
  apply = false,
  expect,
} = {}) {
  if (typeof workflow !== "string" || !WORKFLOW_PATH.test(workflow))
    throw Error("Expected a direct .github/workflows/NAME.yml workflow path");
  if (
    typeof apply !== "boolean" ||
    (apply ? !SHA256.test(expect ?? "") : expect !== undefined)
  )
    throw Error("Use --apply with --expect and the preview SHA-256");
  if (
    apply &&
    (process.env.GITHUB_ACTIONS === "true" || process.env.GITHUB_EVENT_NAME)
  )
    throw Error("Applying the optimization is local-only");

  const checkout = fs.realpathSync(root);
  const top = git(checkout, ["rev-parse", "--show-toplevel"]).toString().trim();
  if (fs.realpathSync(top) !== checkout)
    throw Error("Use the Git checkout root");
  const ref = git(checkout, ["rev-parse", "--verify", "HEAD^{commit}"])
    .toString()
    .trim();
  if (!SHA.test(ref)) throw Error("Expected a committed Git checkout");
  const entry = git(checkout, [
    "ls-tree",
    "-z",
    ref,
    "--",
    workflow,
  ]).toString();
  const tracked =
    /^100(?:644|755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([^\0]+)\0$/.exec(entry);
  if (!tracked || tracked[2] !== workflow)
    throw Error("Expected a committed regular workflow file");
  const committed = git(checkout, ["cat-file", "blob", tracked[1]]);
  const current = diskWorkflow(workflowFile(checkout, workflow));
  if (!current.bytes.equals(committed))
    throw Error("Workflow bytes differ from the committed workflow");

  const workflowSha256 = digest(committed);
  const source = new TextDecoder("utf-8", {
    fatal: true,
    ignoreBOM: true,
  }).decode(committed);
  const content = propose(source, workflow);
  if (Buffer.byteLength(content) > MAX_WORKFLOW_BYTES)
    throw Error("Optimized workflow would exceed 256 KiB");
  const proposalSha256 = digest(content);
  const previewSha256 = digest(
    JSON.stringify({
      schemaVersion: 1,
      rule: RULE,
      ref,
      path: workflow,
      workflowSha256,
      proposalSha256,
    }),
  );
  if (apply && expect !== previewSha256)
    throw Error(
      "The expected SHA-256 does not match the current preview context",
    );
  if (apply) applyProposal(checkout, workflow, ref, current, content);
  return {
    schemaVersion: 1,
    mode: "overlap-optimization",
    status: apply ? "applied" : "preview",
    ref,
    path: workflow,
    workflowSha256,
    proposalSha256,
    previewSha256,
    content,
    rule: RULE,
  };
}
