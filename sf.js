// sf.js: Salesforce session discovery, Tooling API client and result helpers.
// Session IDs live only in memory inside the popup. They are never stored, logged,
// or sent anywhere except to the org they belong to.

export const api = globalThis.browser ?? globalThis.chrome;

export const ORIGINS = [
  "*://*.salesforce.com/*",
  "*://*.force.com/*",
  "*://*.cloudforce.com/*",
  "*://*.salesforce-setup.com/*",
];

const SID_RE = /^00D[A-Za-z0-9]{12,15}!/; // session ids start with the 15/18-char org id + "!"
const API_HOST_RE = /\.(salesforce\.com|cloudforce\.com|salesforce\.mil)$/;
const ID_RE = /^[A-Za-z0-9]{15,18}$/;

export const TERMINAL = new Set(["Completed", "Failed", "Aborted"]);
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function assertId(id) {
  if (!ID_RE.test(id)) throw new Error(`Unexpected record id: ${id}`);
  return id;
}
const quote = (id) => `'${assertId(id)}'`;

function chunks(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

function extractError(data) {
  if (Array.isArray(data) && data[0]) {
    return [data[0].errorCode, data[0].message].filter(Boolean).join(": ");
  }
  if (data && typeof data === "object") return data.error_description || data.message || data.error;
  return typeof data === "string" ? data.slice(0, 300) : null;
}

// ---------------------------------------------------------------- sessions

/** foo.lightning.force.com -> foo.my.salesforce.com (the host the API session cookie belongs to) */
export function toApiHost(host) {
  return host
    .replace(/\.lightning\.force\.com$/, ".my.salesforce.com")
    .replace(/\.my\.salesforce-setup\.com$/, ".my.salesforce.com");
}

/** All `sid` cookies that look like Salesforce API sessions, one per host. */
export async function findSessionCookies() {
  const cookies = await api.cookies.getAll({ name: "sid" });
  const byHost = new Map();
  for (const c of cookies) {
    if (!SID_RE.test(c.value)) continue;
    const host = c.domain.replace(/^\./, "");
    if (!API_HOST_RE.test(host)) continue;
    if (!byHost.has(host)) byHost.set(host, { host, sid: c.value });
  }
  return [...byHost.values()];
}

// ------------------------------------------------------------------ client

export class SfClient {
  constructor(host, sid) {
    this.host = host;
    this.base = `https://${host}`;
    this.sid = sid;
    this.version = null;
  }

  async request(path, { method = "GET", body } = {}) {
    const res = await fetch(this.base + path, {
      method,
      credentials: "omit",
      headers: {
        Authorization: `Bearer ${this.sid}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) {
      const err = new Error(extractError(data) || `HTTP ${res.status}`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  /** Picks the newest API version the org supports. */
  async init() {
    const versions = await this.request("/services/data/");
    this.version = versions[versions.length - 1].version;
    return this;
  }

  get dataPath() {
    return `/services/data/v${this.version}`;
  }

  userInfo() {
    return this.request("/services/oauth2/userinfo");
  }

  async orgInfo() {
    const q = encodeURIComponent("SELECT Name, IsSandbox FROM Organization LIMIT 1");
    const d = await this.request(`${this.dataPath}/query?q=${q}`);
    return d.records[0] ?? null;
  }

  async toolingQuery(soql) {
    let data = await this.request(`${this.dataPath}/tooling/query?q=${encodeURIComponent(soql)}`);
    const records = [...data.records];
    while (!data.done && data.nextRecordsUrl) {
      data = await this.request(data.nextRecordsUrl);
      records.push(...data.records);
    }
    return records;
  }

  // ------------------------------------------------------------ test runs

  /** Same call `sf apex run test` makes. Resolves to the test run id (an AsyncApexJob id). */
  startTests(tests, { coverage = true } = {}) {
    return this.request(`${this.dataPath}/tooling/runTestsAsynchronous/`, {
      method: "POST",
      body: { tests, testLevel: "RunSpecifiedTests", skipCodeCoverage: !coverage },
    });
  }

  getQueueItems(runId) {
    return this.toolingQuery(
      `SELECT Id, Status, ExtendedStatus, ApexClass.Name FROM ApexTestQueueItem WHERE ParentJobId = ${quote(runId)}`
    );
  }

  getResults(runId) {
    return this.toolingQuery(
      `SELECT Id, Outcome, ApexClassId, ApexClass.Name, MethodName, Message, StackTrace, RunTime, TestTimestamp ` +
        `FROM ApexTestResult WHERE AsyncApexJobId = ${quote(runId)}`
    );
  }

  async abortRun(runId) {
    const items = await this.toolingQuery(
      `SELECT Id FROM ApexTestQueueItem WHERE ParentJobId = ${quote(runId)} AND Status IN ('Queued','Preparing','Processing')`
    );
    await Promise.all(
      items.map((i) =>
        this.request(`${this.dataPath}/tooling/sobjects/ApexTestQueueItem/${assertId(i.Id)}`, {
          method: "PATCH",
          body: { Status: "Aborted" },
        })
      )
    );
    return items.length;
  }

  /** Per-class coverage for the classes and triggers the given test classes touched. Worst first. */
  async getCoverage(testClassIds) {
    const testIds = [...new Set(testClassIds)];
    const touched = new Set();
    for (const part of chunks(testIds, 50)) {
      const rows = await this.toolingQuery(
        `SELECT ApexClassOrTriggerId FROM ApexCodeCoverage WHERE ApexTestClassId IN (${part.map(quote).join(",")})`
      );
      rows.forEach((r) => touched.add(r.ApexClassOrTriggerId));
    }
    testIds.forEach((id) => touched.delete(id)); // hide the test classes themselves

    const out = [];
    for (const part of chunks([...touched], 50)) {
      const rows = await this.toolingQuery(
        `SELECT ApexClassOrTriggerId, ApexClassOrTrigger.Name, NumLinesCovered, NumLinesUncovered, Coverage ` +
          `FROM ApexCodeCoverageAggregate WHERE ApexClassOrTriggerId IN (${part.map(quote).join(",")})`
      );
      for (const r of rows) {
        const covered = r.NumLinesCovered ?? 0;
        const uncovered = r.NumLinesUncovered ?? 0;
        const total = covered + uncovered;
        out.push({
          id: r.ApexClassOrTriggerId,
          name: r.ApexClassOrTrigger?.Name ?? r.ApexClassOrTriggerId,
          covered,
          uncovered,
          total,
          pct: total ? Math.floor((covered * 100) / total) : null,
          uncoveredLines: r.Coverage?.uncoveredLines ?? [],
        });
      }
    }
    return out.sort((a, b) => (a.pct ?? 101) - (b.pct ?? 101) || a.name.localeCompare(b.name));
  }

  async getOrgWideCoverage() {
    const rows = await this.toolingQuery("SELECT PercentCovered FROM ApexOrgWideCoverage");
    return rows[0]?.PercentCovered ?? null;
  }
}

// -------------------------------------------------------------- run helpers

/**
 * "MyTest, Other.method, ns.Third.method" -> [{className, testMethods?, namespace?}]
 * A bare class name always runs the whole class, even if one of its methods is also listed.
 */
export function parseTestInput(raw) {
  const map = new Map();
  for (const token of raw.split(/[\s,]+/).filter(Boolean)) {
    const p = token.split(".");
    let namespace, className, method;
    if (p.length === 1) [className] = p;
    else if (p.length === 2) [className, method] = p;
    else if (p.length === 3) [namespace, className, method] = p;
    else throw new Error(`Can't read "${token}". Use ClassName, ClassName.method or namespace.ClassName.method.`);
    if (!/^\w+$/.test(className) || (method && !/^\w+$/.test(method))) {
      throw new Error(`"${token}" isn't a valid Apex name.`);
    }
    const key = `${namespace ?? ""}.${className}`;
    const entry = map.get(key) ?? { className, namespace, methods: new Set(), whole: false };
    if (method) entry.methods.add(method);
    else entry.whole = true;
    map.set(key, entry);
  }
  return [...map.values()].map((e) => {
    const t = { className: e.className };
    if (e.namespace) t.namespace = e.namespace;
    if (!e.whole && e.methods.size) t.testMethods = [...e.methods];
    return t;
  });
}

/** Polls until every queue item for the run has finished. Resolves with the final items and results. */
export async function waitForRun(client, runId, onProgress, signal) {
  const started = Date.now();
  for (;;) {
    if (signal?.aborted) throw new DOMException("Stopped watching", "AbortError");
    const [items, results] = await Promise.all([client.getQueueItems(runId), client.getResults(runId)]);
    onProgress?.({ items, results });
    if (items.length && items.every((i) => TERMINAL.has(i.Status))) {
      await sleep(600); // results can land a moment after the queue items complete
      return { items, results: await client.getResults(runId) };
    }
    const elapsed = Date.now() - started;
    if (!items.length && elapsed > 30_000) {
      throw new Error("This run wasn't found in the org. Its results may have been purged.");
    }
    if (elapsed > 15 * 60_000) {
      throw new Error("Stopped waiting after 15 minutes. The run may still be going in the org.");
    }
    await sleep(1500);
  }
}

// --------------------------------------------------------------- formatting

export const testName = (r) => `${r.ApexClass?.Name ?? "?"}.${r.MethodName}`;

export function sortResults(results) {
  return [...results].sort((a, b) => testName(a).localeCompare(testName(b)));
}

export function summarize(results) {
  const count = (o) => results.filter((r) => r.Outcome === o).length;
  const passing = count("Pass");
  const failing = count("Fail") + count("CompileFail");
  const total = results.length;
  return {
    total,
    passing,
    failing,
    skipped: count("Skip"),
    timeMs: results.reduce((n, r) => n + (r.RunTime ?? 0), 0),
    passRate: total ? Math.round((passing / total) * 100) : 0,
    outcome: failing ? "Failed" : "Passed",
  };
}

export const fmtMs = (ms) => (ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${ms} ms`);

/** [3,4,5,9] -> "3–5, 9" */
export function compressLines(nums) {
  const a = [...new Set(nums)].sort((x, y) => x - y);
  const out = [];
  for (let i = 0; i < a.length; ) {
    let j = i;
    while (j + 1 < a.length && a[j + 1] === a[j] + 1) j++;
    out.push(i === j ? `${a[i]}` : `${a[i]}–${a[j]}`);
    i = j + 1;
  }
  return out.join(", ");
}

/** Plain-text report modelled on `sf apex run test --result-format human`. */
export function toHumanReport({ session, runId, results, coverage, orgWide }) {
  const s = summarize(results);
  const rows = [
    ["Outcome", s.outcome],
    ["Tests Ran", s.total],
    ["Pass Rate", `${s.passRate}%`],
    ["Passing", s.passing],
    ["Failing", s.failing],
    ["Skipped", s.skipped],
    ["Test Run Id", runId],
    ["Test Execution Time", `${s.timeMs} ms`],
    ["Org Id", session.orgId],
    ["Username", session.username],
  ];
  if (orgWide != null) rows.splice(3, 0, ["Org Wide Coverage", `${orgWide}%`]);
  const w = Math.max(...rows.map((r) => r[0].length)) + 2;
  const lines = ["=== Test Summary", ...rows.map(([k, v]) => k.padEnd(w) + v), "", "=== Test Results"];
  for (const r of sortResults(results)) {
    lines.push(`${r.Outcome.padEnd(8)} ${testName(r)}  (${r.RunTime ?? 0} ms)`);
    if (r.Message) lines.push(`         ${r.Message}`);
    if (r.StackTrace) lines.push(...r.StackTrace.split("\n").map((l) => `         ${l}`));
  }
  if (coverage?.length) {
    lines.push("", "=== Apex Code Coverage by Class");
    for (const c of coverage) {
      const unc = c.uncoveredLines.length ? `  uncovered: ${compressLines(c.uncoveredLines)}` : "";
      lines.push(`${String(c.pct ?? "-").padStart(3)}%  ${c.name}${unc}`);
    }
  }
  return lines.join("\n");
}
