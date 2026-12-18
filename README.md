# Apex Test Runner (Chrome + Firefox)

Click the toolbar button, pick one of your logged-in Salesforce orgs, type test class names, and get the results and coverage. It's the same job as:

```
sf apex run test --class-names MyTestClass --code-coverage --result-format human --target-org my-org
```

## Install

**Chrome / Edge / Brave**
1. Open `chrome://extensions` and turn on Developer mode.
2. Choose Load unpacked and select this folder.

**Firefox**
1. Open `about:debugging#/runtime/this-firefox`.
2. Choose Load Temporary Add-on and select `manifest.json`.
3. Firefox leaves site access off by default. If the popup asks, click "Allow access to Salesforce sites", or go to `about:addons` → the extension → Permissions.

Temporary add-ons in Firefox disappear on restart. For a permanent install, sign it as an unlisted add-on (`npx web-ext sign`) or load it in Firefox Developer Edition.

## Use

1. Log in to your org(s) in the browser as usual.
2. Click the extension. Every active login is listed, and the org in your current tab is marked.
3. Select a session, then enter test classes:
   - `MyTestClass`
   - `MyTestClass, OtherTest` (comma or new line)
   - `MyTestClass.testInsert` runs one method; `ns.MyTestClass.testInsert` for managed-package classes
4. Press Run tests (or Ctrl/Cmd+Enter). The strip shows one cell per test method as results arrive.
5. When it finishes you get the pass/fail summary, failures with message and stack trace, passed tests, and per-class coverage with uncovered line numbers. "Copy report" puts a CLI-style text report on your clipboard, and "Rerun failures" reruns only what failed.

Popups close when you click away. The run keeps going in the org, and reopening the org shows "Last run → View results". "Open in tab" gives a full-size window that stays open.

## How it works

- Session discovery: reads the `sid` cookie for each Salesforce host via the `cookies` API, then validates it with `/services/oauth2/userinfo`. Expired sessions are hidden.
- Running: `POST /services/data/vXX.0/tooling/runTestsAsynchronous/` (what `sf apex run test` calls), then polls `ApexTestQueueItem` and `ApexTestResult`.
- Coverage: `ApexCodeCoverage` finds the classes your tests touched, and `ApexCodeCoverageAggregate` gives their totals. The test classes themselves are left out of the table.
- The version is the newest the org reports.

## Good to know

- A session id is as powerful as your login. This extension keeps it in memory only and sends it only to the org it came from, with no analytics and no other network calls. Keep it that way if you modify it.
- Only the browser profile's default cookie store is read. Firefox container tabs and private windows have separate cookies, so log in from a normal window.
- An org that blocks API access for your profile, or locks sessions to an IP range you've left, will show the session as expired.
- Org-wide coverage is Salesforce's own number and can lag behind until a broader run refreshes it.
- Chrome may warn about the `browser_specific_settings` manifest key. It's for Firefox and harmless.
