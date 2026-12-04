// Tests for the built-in checks. Run with: node --test scripts/scan.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = path.join(path.dirname(fileURLToPath(import.meta.url)), 'scan.mjs');
const identity = {
  GIT_AUTHOR_NAME: 'test', GIT_AUTHOR_EMAIL: 'test@example.com',
  GIT_COMMITTER_NAME: 'test', GIT_COMMITTER_EMAIL: 'test@example.com',
};

// A throwaway repo whose first commit holds the given files.
function repo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-scan-'));
  const write = (name, content) => {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), content);
  };
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...identity }, stdio: 'ignore' });
  git('init', '-q');
  for (const [name, content] of Object.entries(files)) write(name, content);
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  const scan = (check) => {
    const r = spawnSync(process.execPath, [script, check], { cwd: dir, encoding: 'utf8' });
    return { code: r.status, out: r.stdout + r.stderr };
  };
  return { dir, write, scan, remove: (name) => fs.rmSync(path.join(dir, name)) };
}

// Built at run time so this file never contains something that looks like a real key.
const fakeAwsKey = 'AKIA' + 'Q'.repeat(16);

test('secrets: flags a key in new code, ignores placeholders and env lookups', () => {
  const { write, scan } = repo({ 'app.js': 'export const one = 1;\n' });
  assert.equal(scan('secrets').code, 0);
  write('config.js', `const apiKey = "your-api-key-goes-here-xxxx";\nconst token = process.env.TOKEN;\n`);
  assert.equal(scan('secrets').code, 0);
  write('leak.js', `const key = "${fakeAwsKey}";\n`);
  const found = scan('secrets');
  assert.equal(found.code, 1);
  assert.match(found.out, /leak\.js:1\s+AWS access key/);
  assert.doesNotMatch(found.out, new RegExp(fakeAwsKey), 'the secret itself is not echoed');
});

test('newdeps: a new dependency needs approval and a lockfile change', () => {
  const pkg = (deps) => JSON.stringify({ name: 'x', dependencies: deps });
  const { write, scan } = repo({ 'package.json': pkg({ zod: '^3.0.0' }), 'package-lock.json': '{}\n' });
  assert.equal(scan('newdeps').code, 0);
  write('package.json', pkg({ zod: '^3.0.0', 'left-pad': '^1.3.0' }));
  const found = scan('newdeps');
  assert.equal(found.code, 1);
  assert.match(found.out, /new dependency "left-pad" is not approved/);
  assert.match(found.out, /no lockfile changed/);
  write('package-lock.json', '{"updated":true}\n');
  write('devflow.config.json', JSON.stringify({ approvedDependencies: ['left-pad'] }));
  assert.equal(scan('newdeps').code, 0);
});

test('integrity: flags weakened tests, skips, snapshots and suppressions', () => {
  const { write, scan, remove } = repo({
    'sum.test.js': "test('adds', () => {\n  expect(sum(1, 2)).toBe(3);\n});\n",
    'old.test.js': "test('old', () => { expect(1).toBe(1); });\n",
    '__snapshots__/page.snap': 'one\n',
    'sum.js': 'export const sum = (a, b) => a + b;\n',
  });
  assert.equal(scan('integrity').code, 0);
  write('new.test.js', "test('new', () => { expect(2).toBe(2); });\n");
  assert.equal(scan('integrity').code, 0, 'adding a test is fine');

  write('sum.test.js', "test.skip('adds', () => {\n  expect(sum(1, 2)).toBe(4);\n});\n");
  remove('old.test.js');
  write('__snapshots__/page.snap', 'two\n');
  write('sum.js', '// @ts-ignore\nexport const sum = (a, b) => a + b;\n');
  const found = scan('integrity');
  assert.equal(found.code, 1);
  assert.match(found.out, /old\.test\.js: test file deleted/);
  assert.match(found.out, /page\.snap: snapshot changed/);
  assert.match(found.out, /sum\.test\.js: 1 assertion line\(s\) removed or changed, 1 added/);
  assert.match(found.out, /sum\.test\.js:1\s+test skipped or focused/);
  assert.match(found.out, /sum\.js:1\s+new suppression/);
});

test('deps: a repo with no lockfile has nothing to audit', () => {
  const { scan } = repo({ 'app.js': 'export const one = 1;\n' });
  const result = scan('deps');
  assert.equal(result.code, 0);
  assert.match(result.out, /no supported lockfile/);
});

// The spec and plan checks read the active task's files, so set one up.
function task(files) {
  const r = repo({ 'app.js': 'export const one = 1;\n' });
  r.write('.devflow/current', 't\n');
  for (const [name, content] of Object.entries(files)) r.write(`.devflow/t/${name}`, content);
  return r;
}

const goodSpec = `# Search
## Problem
Tenants cannot find a listing by street name.
## Requirements
- R1: When a tenant submits a street name, the system shall list every active listing on that street.
  - Example: Given two listings on King Street, when the tenant searches "king", then both appear.
- R2: If the search text is empty, then the system shall show the message "Enter a street name".
  - Example: Given an empty box, when the tenant presses Search, then the message appears.
## Non-goals
- Searching by price.
## Unchanged behaviour
- The listing page itself.
## Provisional tier
Tier 2.
`;

test('spec: accepts checkable requirements, rejects vague or unparseable ones', () => {
  assert.equal(task({ 'spec.md': goodSpec }).scan('spec').code, 0);
  const bad = goodSpec
    .replace('the system shall list every active listing on that street.', 'the search should be fast.')
    .replace('  - Example: Given an empty box, when the tenant presses Search, then the message appears.\n', '')
    .replace('## Non-goals\n- Searching by price.\n', '');
  const found = task({ 'spec.md': bad }).scan('spec');
  assert.equal(found.code, 1);
  assert.match(found.out, /R1: needs exactly one "shall", found 0/);
  assert.match(found.out, /R1: "fast" cannot be checked/);
  assert.match(found.out, /R2: no "Example:" line/);
  assert.match(found.out, /missing section "## Non-goals"/);
  assert.equal(task({ 'spec.md': 'Form: short\nChange: fix a typo\nUnchanged: layout\nCheck: read it\n' }).scan('spec').code, 0);
  assert.equal(task({ 'spec.md': 'Form: short\nChange: fix a typo\n' }).scan('spec').code, 1);
});

const plan = (rows, extra = '') => `# Plan
## Slices
| # | Goal | Class | Files | Est. lines | Requirements | Depends on |
|---|------|-------|-------|-----------|--------------|------------|
${rows}
## Test strategy
Integration tests per requirement, run in CI.
## Data changes
${extra || 'None.'}
## Feature flag
street-search, default off.
## Rollback
Turn the flag off.${extra ? ' The new column stays in the database, unused, until a later migration drops it.' : ''}
## Cost
No new paid resources.
`;

test('plan: every slice is sized and classed, and every requirement is covered', () => {
  const good = plan('| 1 | Search query | behaviour | lib/search.ts | 180 | R1 | none |\n| 2 | Empty state | behaviour | app/search.tsx | 90 | R2 | 1 |');
  const ok = task({ 'spec.md': goodSpec, 'plan.md': good }).scan('plan');
  assert.equal(ok.code, 0, ok.out);
  assert.match(ok.out, /Plan approval at tier 2: not needed/);

  const bad = plan('| 1 | Everything | behaviour and refactor | many | 620 | R1 | none |');
  const found = task({ 'spec.md': goodSpec, 'plan.md': bad }).scan('plan');
  assert.equal(found.code, 1);
  assert.match(found.out, /slice 1: estimated at 620 lines/);
  assert.match(found.out, /R2 from the spec is not covered by any slice/);

  const risky = plan('| 1 | Search query | behaviour | lib/search.ts | 450 | R1, R2 | none |', 'Adds a street_index column.');
  const flagged = task({ 'spec.md': goodSpec, 'plan.md': risky }).scan('plan');
  assert.equal(flagged.code, 0, flagged.out);
  assert.match(flagged.out, /Plan approval at tier 2: needed, because slice 1 is estimated at 450 lines and it changes data or schema/);

  // A plan that reads well can still be uncalibrated, silent on where its tests run, and wrong about rollback.
  const three = '| 1 | Query | behaviour | lib/search.ts | 300 | R1 | none |\n| 2 | Empty state | behaviour | app/search.tsx | 300 | R2 | 1 |';
  const thin = task({ 'spec.md': goodSpec, 'plan.md': plan(three, 'Adds a street_index column.').replace(', run in CI', '').replace(/ The new column stays[^\n]*/, '') }).scan('plan');
  assert.equal(thin.code, 1);
  assert.match(thin.out, /slices total 600 lines, so add "## Calibration"/);
  assert.match(thin.out, /"## Test strategy" does not say where each level runs/);
  assert.match(thin.out, /"## Rollback" does not say what stays in the database after a code revert/);
  const measured = plan(three) + '## Calibration\nSaved filters: 410 lines of code and 520 of tests, ratio 1.3, from git diff --stat a1b2c3d..d4e5f6a.\n';
  assert.equal(task({ 'spec.md': goodSpec, 'plan.md': measured }).scan('plan').code, 0);
});

test('entrypoints: every entry point needs an answer in every column', () => {
  const table = (rows) => ['| Entry point | File and line | Where the caller is identified | Where ownership or role is checked | Input validated by |',
    '|---|---|---|---|---|', ...rows, ''].join(String.fromCharCode(10));
  const good = table(['| POST /api/listings | app/api/listings/route.ts:12 | route.ts:14 getSession | route.ts:19 owner check | listingSchema |']);
  assert.equal(task({ 'evidence/20-entry-points.md': good }).scan('entrypoints').code, 0);
  const bad = table(['| deleteListing action | app/actions.ts:40 | actions.ts:42 getSession | todo | - |']);
  const found = task({ 'evidence/20-entry-points.md': bad }).scan('entrypoints');
  assert.equal(found.code, 1);
  assert.match(found.out, /deleteListing action: no answer for "Where ownership or role is checked"/);
  assert.match(found.out, /deleteListing action: no answer for "Input validated by"/);
  assert.equal(task({ 'evidence/20-entry-points.md': table([]) }).scan('entrypoints').code, 1);
});

test('the base is the remote default branch, not an assumed main', () => {
  const { dir, write, scan } = repo({ 'old.test.js': '// on main' + String.fromCharCode(10) });
  const git = (...args) => execFileSync('git', args, { cwd: dir, env: { ...process.env, ...identity }, encoding: 'utf8' }).trim();
  // main stays at the first commit. dev moves ahead with its own test file.
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');
  write('dev.test.js', '// added on dev' + String.fromCharCode(10));
  git('add', '-A');
  git('commit', '-q', '-m', 'dev work');
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/dev');
  // The feature branch deletes the file that only dev has.
  fs.rmSync(path.join(dir, 'dev.test.js'));
  const found = scan('integrity');
  assert.equal(found.code, 1);
  assert.match(found.out, /dev\.test\.js: test file deleted/);
  // Against main the file would look as if it had never existed, and the deletion would be missed.
  write('devflow.config.json', JSON.stringify({ base: 'origin/main' }));
  assert.equal(scan('integrity').code, 0, 'an explicit base in the config still wins');
});

const goodDesign = `# Saved searches
## Context
Tenants repeat the same search every visit.
## Goals
- A tenant can save a search and run it again.
## Non-goals
- Email alerts.
## Design
One table, saved_search, keyed by tenant. The search page reads it on load.
## Actors and roles
| Actor | Role or identity | Evidence |
|---|---|---|
| Tenant | existing role "tenant" | lib/auth/roles.ts:12 |
## Runtime and operations
None.
## Assumptions about real data
- Every tenant account has a tenant id: verified, the count of rows without one is 0.
## Alternatives
### Do nothing
Tenants keep retyping the search.
Rejected because: it is the most common complaint in support tickets.
### Store searches in the browser
No table and no migration.
Rejected because: a tenant loses them on a second device, which fails R2.
## Drawbacks
One more table to migrate and back up.
## Open questions
### Before coding
- None.
### During
- What the empty state says.
`;

test('design: needs real alternatives with reasons and no question left open before coding', () => {
  const clean = task({ 'design.md': goodDesign }).scan('design');
  assert.equal(clean.code, 0, clean.out);
  assert.equal(task({ 'design.md': goodDesign.replaceAll('\n', '\r\n') }).scan('design').code, 0, 'Windows line endings');

  const bad = goodDesign
    .replace('### Do nothing\nTenants keep retyping the search.\nRejected because: it is the most common complaint in support tickets.\n', '')
    .replace('Rejected because: a tenant loses them on a second device, which fails R2.\n', '')
    .replace('## Drawbacks\nOne more table to migrate and back up.\n', '')
    .replace('## Runtime and operations\nNone.\n', '')
    .replace(': verified, the count of rows without one is 0.', '.')
    .replace('- None.', '- Which table holds the tenant id?');
  const found = task({ 'design.md': bad }).scan('design');
  assert.equal(found.code, 1);
  assert.match(found.out, /missing section "## Drawbacks"/);
  assert.match(found.out, /missing section "## Runtime and operations"/);
  assert.match(found.out, /assumption "Every tenant account has a tenant id\." is neither verified nor given an owner/);
  assert.match(found.out, /at least two alternatives, each under its own "### " heading, found 1/);
  assert.match(found.out, /alternative "Store searches in the browser" has no "Rejected because" line/);
  assert.match(found.out, /one alternative must be "Do nothing" or "Simplest possible"/);
  assert.match(found.out, /a "Before coding" question is still open/);
});
