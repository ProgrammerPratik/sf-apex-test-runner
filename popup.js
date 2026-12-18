import {
  api, ORIGINS, TERMINAL, findSessionCookies, toApiHost, SfClient, parseTestInput,
  summarize, waitForRun, toHumanReport, compressLines, fmtMs, testName, sortResults,
} from "./sf.js";

const app = document.getElementById("app");
const params = new URLSearchParams(location.search);
const isFullTab = params.has("full");
document.body.classList.toggle("full", isFullTab);

let sessions = [];
let autoOpenHost = isFullTab ? params.get("host") : null;

// ------------------------------------------------------------------ helpers

/** Tiny DOM builder. Text is always inserted as text nodes, never as HTML. */
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v == null || v === false) continue;
    if (k === "class") el.className = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

const mount = (...nodes) => app.replaceChildren(...nodes.flat().filter(Boolean));

const notice = (kind, text) =>
  h("div", { class: `notice ${kind}`, role: kind === "error" ? "alert" : null }, text);

function errorNotice(e, session) {
  let msg = e.message || String(e);
  if (e.status === 401) {
    msg = "This session has expired. Log in to the org again, then go back and refresh the session list.";
  } else if (e instanceof TypeError) {
    msg = `Couldn't reach ${session.host}. Check your connection and that the extension has access to Salesforce sites.`;
  }
  return notice("error", msg);
}

function ago(ts) {
  const s = Math.round((Date.now() - ts) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

function openInTab(host) {
  const url = api.runtime.getURL("popup.html") + `?full=1${host ? `&host=${encodeURIComponent(host)}` : ""}`;
  api.tabs.create({ url });
  if (!isFullTab) window.close();
}

const envLabel = (s) => (s.isSandbox === true ? "Sandbox" : s.isSandbox === false ? "Production" : null);

// ------------------------------------------------------------------- start

init();

async function init() {
  renderLoading("Looking for Salesforce sessions…");
  const granted = await api.permissions.contains({ origins: ORIGINS }).catch(() => true);
  if (!granted) return renderPermission();
  await loadSessions();
}

function renderLoading(text) {
  mount(h("div", { class: "center" }, h("span", { class: "spinner", "aria-hidden": "true" }), h("p", {}, text)));
}

function renderPermission() {
  mount(
    h("header", { class: "bar" }, h("h1", {}, "Apex test runner")),
    h("div", { class: "pad stack" },
      h("p", {}, "To read your Salesforce login sessions, this extension needs access to Salesforce sites."),
      h("button", {
        class: "btn primary", type: "button",
        onClick: async () => { if (await api.permissions.request({ origins: ORIGINS })) init(); },
      }, "Allow access to Salesforce sites"),
      h("p", { class: "hint" },
        "Firefox leaves these off by default. You can also turn them on in about:addons, under this extension's Permissions.")
    )
  );
}

// ---------------------------------------------------------------- sessions

async function currentTabHost() {
  if (isFullTab) return params.get("host");
  try {
    const [tab] = await api.tabs.query({ active: true, currentWindow: true });
    return tab?.url ? toApiHost(new URL(tab.url).hostname) : null;
  } catch {
    return null;
  }
}

async function describeSession({ host, sid }) {
  const client = new SfClient(host, sid);
  try {
    await client.init();
    const [info, org] = await Promise.all([client.userInfo(), client.orgInfo().catch(() => null)]);
    return {
      host, client,
      orgId: info.organization_id, userId: info.user_id,
      username: info.preferred_username, name: info.name,
      orgName: org?.Name, isSandbox: org ? !!org.IsSandbox : undefined,
    };
  } catch {
    return null; // expired or unreachable
  }
}

async function loadSessions() {
  renderLoading("Looking for Salesforce sessions…");
  const [cookies, tabHost] = await Promise.all([findSessionCookies(), currentTabHost()]);
  const live = (await Promise.all(cookies.map(describeSession))).filter(Boolean);

  // The same login can show up under several hosts. Keep one per org + user, preferring *.my.salesforce.com.
  const best = new Map();
  for (const s of live) {
    const key = `${s.orgId}:${s.userId}`;
    const prev = best.get(key);
    if (!prev || (s.host.includes(".my.") && !prev.host.includes(".my."))) best.set(key, s);
  }
  sessions = [...best.values()];
  for (const s of sessions) s.isCurrent = tabHost === s.host;
  sessions.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent) ||
    (a.orgName ?? a.host).localeCompare(b.orgName ?? b.host));

  const wanted = autoOpenHost && sessions.find((s) => s.host === autoOpenHost);
  autoOpenHost = null;
  if (wanted) return renderRun(wanted);
  renderSessions(cookies.length);
}

function renderSessions(cookieCount) {
  const body = sessions.length
    ? h("ul", { class: "sessions" }, sessions.map((s) =>
        h("li", {},
          h("button", { class: "session", type: "button", onClick: () => renderRun(s) },
            h("span", { class: "session-top" },
              h("strong", {}, s.orgName ?? s.host),
              envLabel(s) && h("span", { class: `badge ${s.isSandbox ? "sandbox" : "prod"}` }, envLabel(s)),
              s.isCurrent && h("span", { class: "badge current" }, "Current tab")),
            h("span", { class: "session-user" }, s.username ?? s.name),
            h("span", { class: "session-host" }, s.host)))))
    : h("div", { class: "empty pad" },
        h("p", {}, cookieCount
          ? "Found Salesforce login cookies, but none are active."
          : "No Salesforce login found in this browser."),
        h("p", { class: "hint" }, "Log in to an org in this browser, then refresh."));

  mount(
    h("header", { class: "bar" },
      h("h1", {}, "Salesforce sessions"),
      !isFullTab && h("button", { class: "btn ghost", type: "button", onClick: () => openInTab(null) }, "Open in tab"),
      h("button", { class: "btn ghost", type: "button", onClick: loadSessions }, "Refresh")),
    body
  );
}

// --------------------------------------------------------------------- run

async function renderRun(session) {
  const rk = `recent:${session.orgId}`;
  const lk = `last:${session.orgId}`;
  const saved = await api.storage.local.get([rk, lk]);
  let recentList = saved[rk] ?? [];
  const lastRun = saved[lk] ?? null;

  const input = h("textarea", {
    id: "classes", rows: "3", spellcheck: "false", autocomplete: "off",
    placeholder: "MyTestClass, OtherTest.testMethod",
  });
  const cov = h("input", { type: "checkbox", id: "cov", checked: true });
  const runBtn = h("button", { class: "btn primary", type: "button" }, "Run tests");
  const recent = h("div", { class: "chips" });
  const out = h("section", { class: "out", "aria-live": "polite" });

  const setBusy = (b) => { runBtn.disabled = b; input.disabled = b; };

  function drawRecent() {
    recent.replaceChildren(...(recentList.length
      ? [h("span", { class: "muted" }, "Recent"),
         ...recentList.map((r) => h("button", {
           class: "chip", type: "button", title: r,
           onClick: () => { input.value = r; input.focus(); },
         }, r))]
      : []));
  }

  async function remember(raw, runId) {
    const label = raw.split(/[\s,]+/).filter(Boolean).join(", ");
    recentList = [label, ...recentList.filter((r) => r !== label)].slice(0, 8);
    drawRecent();
    await api.storage.local.set({
      [rk]: recentList,
      [lk]: { runId, label, coverage: cov.checked, at: Date.now() },
    });
  }

  async function watch(runId, withCoverage) {
    const ctl = new AbortController();
    const progress = progressView(runId, ctl, session);
    out.replaceChildren(progress.el);
    setBusy(true);
    try {
      const { items, results } = await waitForRun(session.client, runId, progress.update, ctl.signal);
      let coverage = null;
      let orgWide = null;
      if (withCoverage && results.length) {
        progress.setText("Collecting coverage…");
        [coverage, orgWide] = await Promise.all([
          session.client.getCoverage(results.map((r) => r.ApexClassId)).catch(() => null),
          session.client.getOrgWideCoverage().catch(() => null),
        ]);
      }
      out.replaceChildren(resultsView({
        session, runId, items, results, coverage, orgWide, withCoverage,
        onRerun: (raw) => { input.value = raw; start(raw); },
      }));
    } catch (e) {
      out.replaceChildren(e.name === "AbortError"
        ? notice("info", "Stopped watching. The run keeps going in the org; use “View results” on the last run to check it.")
        : errorNotice(e, session));
    } finally {
      setBusy(false);
    }
  }

  async function start(raw) {
    out.replaceChildren();
    let tests;
    try {
      tests = parseTestInput(raw);
    } catch (e) {
      out.append(notice("error", e.message));
      return;
    }
    if (!tests.length) {
      out.append(notice("error", "Enter at least one test class name."));
      return;
    }
    setBusy(true);
    try {
      const runId = await session.client.startTests(tests, { coverage: cov.checked });
      await remember(raw, runId);
      await watch(runId, cov.checked);
    } catch (e) {
      out.replaceChildren(errorNotice(e, session));
    } finally {
      setBusy(false);
    }
  }

  runBtn.addEventListener("click", () => start(input.value));
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) runBtn.click();
  });

  drawRecent();
  const env = envLabel(session);
  mount(
    h("header", { class: "bar" },
      h("button", {
        class: "btn ghost icon", type: "button", "aria-label": "Back to sessions",
        onClick: () => renderSessions(sessions.length),
      }, "←"),
      h("div", { class: "bar-title" },
        h("h1", {}, session.orgName ?? session.host),
        h("p", { class: "sub" }, [session.username, env].filter(Boolean).join(" · "))),
      !isFullTab && h("button", { class: "btn ghost", type: "button", onClick: () => openInTab(session.host) }, "Open in tab")),
    h("div", { class: "pad stack" },
      h("div", { class: "field" },
        h("label", { for: "classes" }, "Test classes"),
        input,
        h("p", { class: "hint" }, "Comma or line separated. Use Class.method to run one method. Ctrl/Cmd+Enter runs.")),
      h("label", { class: "check" }, cov, "Collect code coverage"),
      h("div", { class: "row" }, runBtn),
      recent,
      lastRun && h("div", { class: "last" },
        h("div", {},
          h("strong", {}, "Last run"), " ", h("span", { class: "muted" }, ago(lastRun.at)),
          h("div", { class: "mono small" }, lastRun.label)),
        h("button", { class: "btn", type: "button", onClick: () => watch(lastRun.runId, lastRun.coverage) }, "View results")),
      out)
  );
  input.focus();
}

// ---------------------------------------------------------------- progress

function stripCells(results) {
  return sortResults(results).map((r) => {
    const kind = r.Outcome === "Pass" ? "pass" : r.Outcome === "Skip" ? "skip" : "fail";
    return h("span", { class: `cell ${kind}`, title: `${testName(r)}: ${r.Outcome}` });
  });
}

function progressView(runId, ctl, session) {
  let aborting = false;
  const text = h("span", {}, "Queued…");
  const strip = h("div", { class: "strip", role: "img", "aria-label": "Test results so far" });
  const abort = h("button", {
    class: "btn ghost", type: "button",
    onClick: async () => {
      aborting = true;
      abort.disabled = true;
      text.textContent = "Aborting…";
      try {
        await session.client.abortRun(runId);
      } catch (e) {
        aborting = false;
        text.textContent = `Couldn't abort: ${e.message}`;
      }
    },
  }, "Abort run");
  const stop = h("button", { class: "btn ghost", type: "button", onClick: () => ctl.abort() }, "Stop watching");

  return {
    el: h("div", { class: "progress stack" },
      h("div", { class: "progress-line" }, h("span", { class: "spinner", "aria-hidden": "true" }), text),
      strip,
      h("div", { class: "row" }, abort, stop)),
    setText: (t) => { text.textContent = t; },
    update({ items, results }) {
      if (!aborting) {
        const done = items.filter((i) => TERMINAL.has(i.Status)).length;
        text.textContent = items.length
          ? `${done} of ${items.length} classes finished · ${results.length} tests reported`
          : "Queued…";
      }
      strip.replaceChildren(...stripCells(results));
    },
  };
}

// ----------------------------------------------------------------- results

function facts(pairs) {
  return h("dl", { class: "facts" }, pairs.filter(Boolean).flatMap(([k, v]) => [h("dt", {}, k), h("dd", {}, v)]));
}

function failureItem(r) {
  return h("article", { class: "failure" },
    h("h3", {}, testName(r), h("span", { class: "muted" }, fmtMs(r.RunTime ?? 0))),
    r.Message && h("pre", { class: "msg" }, r.Message),
    r.StackTrace && h("details", {}, h("summary", {}, "Stack trace"), h("pre", {}, r.StackTrace)));
}

function coverageView(rows) {
  return h("section", {},
    h("h2", {}, `Code coverage · ${rows.length} ${rows.length === 1 ? "class" : "classes"}`),
    rows.length ? h("p", { class: "hint" }, "Lowest first. Select a class to see its uncovered lines.") : null,
    rows.map((r) => {
      const head = [
        h("span", { class: "cov-name" }, r.name),
        h("span", { class: "meter" },
          h("span", { class: `fill${r.pct != null && r.pct < 75 ? " low" : ""}`, style: `width:${r.pct ?? 0}%` })),
        h("span", { class: "cov-pct" }, r.pct == null ? "–" : `${r.pct}%`),
      ];
      return r.uncoveredLines.length
        ? h("details", { class: "cov-row" },
            h("summary", {}, head),
            h("p", { class: "uncovered" }, `Uncovered lines: ${compressLines(r.uncoveredLines)}`))
        : h("div", { class: "cov-row" }, h("div", { class: "cov-head" }, head));
    }));
}

function resultsView({ session, runId, items, results, coverage, orgWide, withCoverage, onRerun }) {
  const wrap = h("div", { class: "results stack" });

  for (const i of items.filter((x) => x.Status === "Failed")) {
    wrap.append(notice("warn", `${i.ApexClass?.Name ?? "A class"} didn't run: ${i.ExtendedStatus ?? "no reason given"}`));
  }
  if (!results.length) {
    wrap.append(notice("error",
      "The run finished without any test results. The classes may have no test methods, or the results were purged."));
    return wrap;
  }

  const s = summarize(results);
  const sorted = sortResults(results);
  const failures = sorted.filter((r) => r.Outcome === "Fail" || r.Outcome === "CompileFail");
  const passes = sorted.filter((r) => r.Outcome === "Pass");

  const copy = h("button", {
    class: "btn ghost", type: "button",
    onClick: async () => {
      await navigator.clipboard.writeText(toHumanReport({ session, runId, results, coverage, orgWide }));
      copy.textContent = "Copied";
      setTimeout(() => { copy.textContent = "Copy report"; }, 1500);
    },
  }, "Copy report");

  wrap.append(
    h("div", { class: `verdict ${s.failing ? "fail" : "pass"}` },
      h("strong", {}, s.failing ? `${s.failing} of ${s.total} tests failed` : `All ${s.total} tests passed`),
      h("span", {}, `${fmtMs(s.timeMs)} total`)),
    h("div", { class: "strip", role: "img", "aria-label": `${s.passing} passed, ${s.failing} failed` }, stripCells(sorted)),
    facts([
      ["Pass rate", `${s.passRate}%`],
      ["Passing", s.passing],
      ["Failing", s.failing],
      s.skipped ? ["Skipped", s.skipped] : null,
      orgWide != null ? ["Org-wide coverage", `${orgWide}%`] : null,
      ["Run id", runId],
      ["Org", [session.username, session.orgId].filter(Boolean).join(" · ")],
    ]),
    h("div", { class: "row" },
      failures.length && h("button", {
        class: "btn", type: "button",
        onClick: () => onRerun(failures.map(testName).join(", ")),
      }, "Rerun failures"),
      copy)
  );

  if (failures.length) wrap.append(h("section", {}, h("h2", {}, `Failures (${failures.length})`), failures.map(failureItem)));

  if (passes.length) {
    wrap.append(h("details", { class: "passed" },
      h("summary", {}, `Passed (${passes.length})`),
      h("ul", { class: "plain" }, passes.map((r) =>
        h("li", {}, h("span", {}, testName(r)), h("span", { class: "muted" }, fmtMs(r.RunTime ?? 0)))))));
  }

  if (coverage) wrap.append(coverageView(coverage));
  else if (withCoverage) wrap.append(notice("info", "Coverage wasn't available for this run."));

  return wrap;
}
