import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { renderMarkdown } from "../src/reports.mjs";
import { collectSpendSnapshot, summarizeSpend } from "../src/spend.mjs";

const request = {
  organization: "Example",
  from: "2025-01-31",
  to: "2025-02-01",
  compareFrom: "2025-02-02",
  now: new Date("2025-02-09T10:00:00Z"),
};

function row(date, quantity, fields = {}) {
  return {
    organizationName: "example",
    repositoryName: "backend",
    product: "Actions",
    sku: "Actions Linux",
    unitType: "Minutes",
    date: date + "T00:00:00Z",
    quantity,
    grossAmount: 0.03,
    netAmount: 0,
    ...fields,
  };
}

async function collect(options = {}, comparisonMinutes = 4) {
  const endpoints = [];
  const snapshot = await collectSpendSnapshot({ ...request, ...options }, (endpoint) => {
    endpoints.push(endpoint);
    return {
      usageItems: endpoint.endsWith("month=1") ? [
        row("2025-01-30", 99),
        row("2025-01-31", 5),
      ] : [
        row("2025-02-01", 4, {
          repositoryName: "",
          sku: "future runner",
          grossAmount: 1.10,
          netAmount: 0.75,
        }),
        row("2025-02-01", 100, { product: "Codespaces" }),
        row("2025-02-01", 100, { unitType: "GB" }),
        row("2025-02-02", comparisonMinutes, { product: "actions", unitType: "minutes" }),
      ],
    };
  });
  return { endpoints, snapshot };
}

test("measures metered Actions minutes across UTC months alongside gross and net USD", async () => {
  const { endpoints, snapshot } = await collect();
  assert.deepEqual(endpoints, [
    "organizations/Example/settings/billing/usage?year=2025&month=1",
    "organizations/Example/settings/billing/usage?year=2025&month=2",
  ]);
  assert.equal(snapshot.items.length, 3);
  const report = summarizeSpend(snapshot);
  assert.deepEqual(report.baseline.totals, { minutes: 9, grossUsd: 1.13, netUsd: 0.75 });
  assert.equal(report.baseline.repositories[1].repository, null);
  assert.equal(report.baseline.skus[1].sku, "future runner");
  assert.deepEqual(report.target, {
    reductionPercent: 50, maximumMinutes: 4, reductionInReportedMinutes: 5,
    reportedReductionPercent: 55.5556,
    metOnReportedMinutes: true,
  });
  assert.equal(summarizeSpend((await collect({}, 5)).snapshot).target.metOnReportedMinutes, false);
});

test("open, empty and future windows cannot establish a reduction", async () => {
  const live = (await collect({ now: new Date("2025-02-02T10:00:00Z") })).snapshot;
  assert.equal(summarizeSpend(live).target.metOnReportedMinutes, null);
  assert.equal(summarizeSpend(live).target.reductionInReportedMinutes, null);
  live.items.pop();
  live.collectedAt = request.now.toISOString();
  assert.equal(summarizeSpend(live).target.metOnReportedMinutes, null);
  const future = (await collect({ compareFrom: "2025-04-01" })).snapshot;
  assert.deepEqual(future.months, ["2025-01", "2025-02"]);
  assert.equal(summarizeSpend(future).target.metOnReportedMinutes, null);
  const partialBaseline = (await collect({ to: "2025-02-09", compareFrom: undefined })).snapshot;
  assert.equal(summarizeSpend(partialBaseline).target.maximumMinutes, null);
});

test("fails closed on invalid intervals and incomplete or mismatched billing evidence", async () => {
  const badCases = [
    [{ from: "2025-02-30" }, /Invalid UTC calendar date/],
    [{ compareFrom: "2025-02-01" }, /start after the baseline/],
    [{ from: "2024-01-01" }, /1 through 93 days/],
    [{ targetPercent: 101 }, /whole percent/],
  ];
  for (const [options, message] of badCases) await assert.rejects(collect(options), message);
  await assert.rejects(collectSpendSnapshot(request, () => { throw Error("redact me"); }),
    /^Error: GitHub organization billing read failed/);
  await assert.rejects(collectSpendSnapshot(request, () => ({ usageItems: [
    row("2025-01-31", 5, { organizationName: "Other" }),
  ] })), /mismatched Actions minute record/);
  await assert.rejects(collectSpendSnapshot(request, () => ({ usageItems: [
    row("2025-01-31", 5, { repositoryName: false }),
  ] })), /mismatched Actions minute record/);
  const { snapshot } = await collect();
  snapshot.months.pop();
  assert.throws(() => summarizeSpend(snapshot), /missing a requested month/);
});

test("renders a safe summary and replays a versioned snapshot via the CLI", async (t) => {
  const { snapshot } = await collect();
  snapshot.items[0].repository = "<script>@everyone|";
  const markdown = renderMarkdown(snapshot);
  assert.doesNotMatch(markdown, /<script>|@everyone\|/);
  assert.match(markdown, /Maximum for a 50% reduction is 4 reported minutes/);
  assert.match(markdown, /Comparison by repository/);
  const folder = mkdtempSync(join(tmpdir(), "ci-planner-spend-"));
  t.after(() => rmSync(folder, { force: true, recursive: true }));
  const path = join(folder, "spend.json");
  writeFileSync(path, JSON.stringify(snapshot));
  const result = JSON.parse(execFileSync(process.execPath, [
    "bin/ci-planner.mjs", "spend", "--input", path,
  ], { encoding: "utf8" }));
  assert.deepEqual(result, summarizeSpend(snapshot));
});

test("renders large billing inventories with bounded breakdowns", async () => {
  const { snapshot } = await collect();
  snapshot.items = Array.from({ length: 20_001 }, (_, index) => ({
    ...snapshot.items[0], repository: "repo-" + index,
  }));
  const markdown = renderMarkdown(snapshot);
  assert.match(markdown, /19951 more rows omitted/);
  assert.ok(Buffer.byteLength(markdown) < 96 * 1024);
});
