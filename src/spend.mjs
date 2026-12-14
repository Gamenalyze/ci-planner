/** Read-only enhanced billing measurement, separate from Actions job timing. */
import { githubRead } from "./audit.mjs";
import { readJSONFile } from "./evidence.mjs";
import { parseOptions } from "./validation.mjs";

const DAY = 86_400_000;
const MAX_WINDOW_DAYS = 93;
export const MAX_SPEND_RECORDS = 100_000;
const MAX_BYTES = 32 * 1024 * 1024;
const ORGANIZATION = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/i;
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const SAFE_LABEL = /^[^\x00-\x1f\x7f]{1,160}$/u;

function dayValue(value) {
  if (typeof value !== "string" || !ISO_DAY.test(value))
    throw Error("Expected a UTC date in YYYY-MM-DD form");
  const valueMs = Date.parse(value + "T00:00:00Z");
  if (!Number.isFinite(valueMs) || dayText(valueMs) !== value)
    throw Error("Invalid UTC calendar date");
  return valueMs;
}

const dayText = (value) => new Date(value).toISOString().slice(0, 10);

function periods({ from, to, compareFrom }) {
  const first = dayValue(from);
  const last = dayValue(to);
  const days = (last - first) / DAY + 1;
  if (days < 1 || days > MAX_WINDOW_DAYS)
    throw Error("Expected a forward UTC window of 1 through 93 days");
  let comparison = null;
  if (compareFrom !== undefined) {
    const start = dayValue(compareFrom);
    if (start <= last) throw Error("Comparison must start after the baseline");
    const end = dayText(start + (days - 1) * DAY);
    dayValue(end);
    comparison = { from: compareFrom, to: end };
  }
  return { baseline: { from, to }, comparison, days };
}

function validateOrganization(value) {
  if (typeof value !== "string" || !ORGANIZATION.test(value))
    throw Error("Expected a GitHub organization login");
  return value;
}

function validateTarget(value) {
  if (!Number.isSafeInteger(value) || value < 1 || value > 100)
    throw Error("Expected a whole percent target from 1 through 100");
  return value;
}

function within(date, window) {
  return window !== null && date >= window.from && date <= window.to;
}

function validateCollectionTime(value) {
  const date = new Date(value);
  if (typeof value !== "string" || !Number.isFinite(date.valueOf()) ||
      date.toISOString() !== value)
    throw Error("Invalid billing collection timestamp");
  return value.slice(0, 10);
}

const usd = (value) => typeof value === "number" && Number.isFinite(value) &&
  Math.abs(value) <= 1e9;

function validatedItem(row, organization) {
  if (!row || typeof row !== "object" ||
      !Number.isSafeInteger(row.minutes) || row.minutes < 0 ||
      row.minutes > 1e9 || !usd(row.grossUsd) || !usd(row.netUsd) ||
      typeof row.sku !== "string" || !SAFE_LABEL.test(row.sku) ||
      !(row.repository === null ||
        (typeof row.repository === "string" && SAFE_LABEL.test(row.repository))) ||
      typeof row.organization !== "string" ||
      row.organization.toLowerCase() !== organization.toLowerCase())
    throw Error("Invalid or mismatched Actions minute record");
  dayValue(row.date);
  return row;
}

function requestedMonths(windows, today) {
  const months = new Set();
  for (const window of [windows.baseline, windows.comparison]) {
    if (!window) continue;
    const end = Math.min(dayValue(window.to), dayValue(today));
    for (let date = dayValue(window.from); date <= end; date += DAY)
      months.add(dayText(date).slice(0, 7));
  }
  return [...months].sort();
}

/** Collect bounded organization billing responses without recording unrelated products. */
export async function collectSpendSnapshot({
  organization,
  from,
  to,
  compareFrom,
  targetPercent = 50,
  now = new Date(),
}, read = githubRead) {
  validateOrganization(organization);
  validateTarget(targetPercent);
  const windows = periods({ from, to, compareFrom });
  const collectedAt = now.toISOString();
  const today = validateCollectionTime(collectedAt);
  if (from > today) throw Error("Billing baseline begins in the future");
  const months = requestedMonths(windows, today);
  const items = [];
  let seen = 0;
  for (const month of months) {
    const [year, monthNumber] = month.split("-");
    let payload;
    try {
      payload = await read(
        "organizations/" + encodeURIComponent(organization) +
        "/settings/billing/usage?" + new URLSearchParams({
          year: String(Number(year)),
          month: String(Number(monthNumber)),
        }),
      );
    } catch {
      throw Error("GitHub organization billing read failed; check gh authentication and organization billing access");
    }
    if (!Array.isArray(payload?.usageItems) ||
        (seen += payload.usageItems.length) > MAX_SPEND_RECORDS)
      throw Error("Invalid or oversized GitHub billing response");
    for (const raw of payload.usageItems) {
      if (typeof raw?.product !== "string" || typeof raw.unitType !== "string")
        throw Error("Invalid GitHub billing product or unit");
      if (raw.product.toLowerCase() !== "actions" ||
          raw.unitType.toLowerCase() !== "minutes") continue;
      if (typeof raw.date !== "string" ||
          !(ISO_DAY.test(raw.date) || /^\d{4}-\d{2}-\d{2}T/.test(raw.date)) ||
          raw.date.slice(0, 7) !== month)
        throw Error("GitHub billing row lies outside its requested month");
      const item = validatedItem({
        organization: raw.organizationName,
        date: raw.date.slice(0, 10),
        repository: raw.repositoryName === "" || raw.repositoryName == null
          ? null : raw.repositoryName,
        sku: raw.sku,
        minutes: raw.quantity,
        grossUsd: raw.grossAmount,
        netUsd: raw.netAmount,
      }, organization);
      if (item.date > today)
        throw Error("GitHub reported a billing row after the collection date");
      if (within(item.date, windows.baseline) || within(item.date, windows.comparison))
        items.push(item);
    }
  }
  return {
    schemaVersion: 1,
    mode: "actions-spend-snapshot",
    organization,
    collectedAt,
    targetPercent,
    windows,
    months,
    items,
  };
}

function sumUsage(entries) {
  let minutes = 0, grossUsd = 0, netUsd = 0;
  for (const entry of entries) {
    minutes += entry.minutes;
    grossUsd += entry.grossUsd;
    netUsd += entry.netUsd;
  }
  return {
    minutes,
    grossUsd: Number(grossUsd.toFixed(6)),
    netUsd: Number(netUsd.toFixed(6)),
  };
}

function groups(entries, field) {
  const byValue = new Map();
  for (const entry of entries) {
    const label = entry[field];
    const values = byValue.get(label) ?? [];
    values.push(entry);
    byValue.set(label, values);
  }
  return [...byValue].map(([label, values]) => ({ [field]: label, ...sumUsage(values) }))
    .sort((a, b) => b.minutes - a.minutes || String(a[field]).localeCompare(String(b[field])));
}

/** Summarize collected Actions minutes and compare equal disjoint UTC windows. */
export function summarizeSpend(snapshot) {
  if (snapshot?.schemaVersion !== 1 || snapshot.mode !== "actions-spend-snapshot" ||
      !Array.isArray(snapshot.items) || snapshot.items.length > MAX_SPEND_RECORDS)
    throw Error("Expected a supported billing snapshot");
  const organization = validateOrganization(snapshot.organization);
  const targetPercent = validateTarget(snapshot.targetPercent);
  const today = validateCollectionTime(snapshot.collectedAt);
  const windows = periods({
    from: snapshot.windows?.baseline?.from,
    to: snapshot.windows?.baseline?.to,
    compareFrom: snapshot.windows?.comparison?.from,
  });
  if (snapshot.windows.days !== windows.days ||
      (snapshot.windows.comparison ?? null)?.to !== windows.comparison?.to ||
      windows.baseline.from > today)
    throw Error("Billing snapshot has inconsistent windows");
  const required = requestedMonths(windows, today);
  if (!Array.isArray(snapshot.months) || snapshot.months.length !== required.length ||
      required.some((month, index) => month !== snapshot.months[index]))
    throw Error("Billing snapshot is missing a requested month");
  const buckets = [[], []];
  for (const row of snapshot.items) {
    const entry = validatedItem(row, organization);
    if (entry.date > today) throw Error("Billing snapshot contains future usage");
    if (within(entry.date, windows.baseline)) buckets[0].push(entry);
    else if (within(entry.date, windows.comparison)) buckets[1].push(entry);
    else throw Error("Billing snapshot row lies outside the requested windows");
  }
  const describe = (period, entries) => ({
    ...period,
    days: windows.days,
    closedUtcDays: period.to < today,
    records: entries.length,
    totals: sumUsage(entries),
    repositories: groups(entries, "repository"),
    skus: groups(entries, "sku"),
  });
  const baseline = describe(windows.baseline, buckets[0]);
  const comparison = windows.comparison ? describe(windows.comparison, buckets[1]) : null;
  const canCompare = baseline.closedUtcDays && baseline.totals.minutes > 0 &&
    comparison?.closedUtcDays === true && comparison.records > 0;
  const targetMinutes = Number(BigInt(baseline.totals.minutes) *
    BigInt(100 - targetPercent) / 100n);
  const reduction = canCompare ? baseline.totals.minutes - comparison.totals.minutes : null;
  return {
    schemaVersion: 1,
    mode: "actions-spend",
    organization,
    collectedAt: snapshot.collectedAt,
    baseline,
    comparison,
    target: {
      reductionPercent: targetPercent,
      maximumMinutes: baseline.closedUtcDays && baseline.totals.minutes > 0 ? targetMinutes : null,
      reductionInReportedMinutes: reduction,
      reportedReductionPercent: reduction === null ? null :
        Number((100 * reduction / baseline.totals.minutes).toFixed(4)),
      metOnReportedMinutes: canCompare ? comparison.totals.minutes <= targetMinutes : null,
    },
    limitations: [
      "Counts are metered Actions minute rows from the organization billing report. All observed minute SKUs are included.",
      "Closed UTC days can still receive delayed billing data. Empty or open comparison windows do not establish a reduction.",
      "Equal dates do not establish comparable workload or causality. Use Actions run evidence to verify what changed.",
      "Job-level audit timings and provider costs outside this billing report are separate evidence.",
    ],
  };
}

export const spendHelp =
  "ci-planner spend --organization ORG --from YYYY-MM-DD --to YYYY-MM-DD [--compare-from YYYY-MM-DD] [--target-percent 50] [--snapshot]\n" +
  "ci-planner spend --input snapshot.json\n";

/** Command entry point with a bounded, read-only live transport or offline replay. */
export async function spend(args) {
  const options = parseOptions(
    args,
    ["--organization", "--from", "--to", "--compare-from", "--target-percent", "--input"],
    ["--snapshot"],
  );
  if (options["--input"]) {
    if (Object.keys(options).length !== 1)
      throw Error("--input cannot be combined with live billing options");
    return summarizeSpend(readJSONFile(options["--input"], MAX_BYTES));
  }
  const target = options["--target-percent"];
  if (target !== undefined && !/^[1-9]\d{0,2}$/.test(target))
    throw Error("Expected a whole percent target from 1 through 100");
  const snapshot = await collectSpendSnapshot({
    organization: options["--organization"],
    from: options["--from"],
    to: options["--to"],
    compareFrom: options["--compare-from"],
    targetPercent: target === undefined ? 50 : Number(target),
  });
  return options["--snapshot"] ? snapshot : summarizeSpend(snapshot);
}
