/* Project-aware GitHub agent tests. These call the real action handlers against a stand-in GitHub API
   (a single mocked fetch), so the request paths, schemas, truncation flags and error mapping are the ones
   that run in production. Nothing here reaches GitHub and no write action is executed. */
import test from 'node:test';
import assert from 'node:assert/strict';
import githubPlugin, { summarizeTree, diffSummary, traceStages, buildTraceQueries, stageOf } from '../plugins/catalog/github.js';
import { validateDefinition, publicDefinition } from '../plugins/registry.js';
import { validate } from '../plugins/schema.js';
import { buildPrompt } from '../plugins/agent.js';

const respond = ({ status = 200, body = null, headers = {} }) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: new Headers(headers),
  json: async () => body
});

/** A fake GitHub. `routes` is a list of [RegExp, reply]; reply is a response description or a function. */
function mockCtx(routes) {
  const calls = [];
  return {
    env: { GITHUB_API_URL: 'https://gh.test', GITHUB_WEB_URL: 'https://gh.test' },
    calls,
    token: async () => 'token-1',
    refresh: async () => 'token-2',
    fetch: async (url, init = {}) => {
      const u = new URL(String(url));
      const path = u.pathname + (u.search || '');
      calls.push({ method: init.method || 'GET', path, body: init.body ? JSON.parse(init.body) : null });
      for (const [pattern, reply] of routes) if (pattern.test(path)) return respond(typeof reply === 'function' ? reply(u, init) : reply);
      return respond({ status: 404, body: { message: 'Not Found' } });
    }
  };
}

const action = id => githubPlugin.actions.find(a => a.id === id);
const run = (ctx, id, input) => action(id).execute(ctx, input);
const repo = { owner: 'acme', repo: 'site' };
const tree = (paths, extra = {}) => ({ status: 200, body: { truncated: false, tree: paths.map(path => ({ path, type: 'blob' })), ...extra } });

test('the new project actions are declared, valid and read-only', () => {
  assert.deepEqual(validateDefinition(githubPlugin), []);
  for (const id of ['repository_overview', 'read_files', 'diff_analysis', 'trace_project']) {
    const a = action(id);
    assert.ok(a, `${id} exists`);
    assert.equal(a.risk, 'read', `${id} cannot write`);
    assert.ok(a.output, `${id} declares an output schema`);
  }
  const shown = JSON.stringify(publicDefinition(githubPlugin));
  assert.doesNotMatch(shown, /execute|\/repos\//, 'handlers and URLs never reach the browser');
  assert.equal(githubPlugin.actions.filter(a => a.risk === 'write').every(a => typeof a.summarize === 'function'), true, 'every write action is summarized before confirmation');
});

test('a tree summary skips build output and binaries and counts languages, tests and manifests', () => {
  const s = summarizeTree([
    { path: 'src/a.js', type: 'blob' }, { path: 'src/b.mjs', type: 'blob' }, { path: 'src/ui.css', type: 'blob' },
    { path: 'node_modules/pkg/index.js', type: 'blob' }, { path: 'dist/app.js', type: 'blob' },
    { path: 'assets/logo.png', type: 'blob' }, { path: 'tests/a.test.mjs', type: 'blob' },
    { path: 'package.json', type: 'blob' }, { path: 'src', type: 'tree' }
  ]);
  assert.equal(s.files, 5);
  assert.equal(s.ignored, 2);
  assert.equal(s.binary, 1);
  assert.equal(s.folder_count, 1);
  assert.equal(s.test_files, 1);
  assert.deepEqual(s.languages[0], { name: 'JavaScript', files: 3, share: 60 });
  assert.deepEqual(s.manifests, ['package.json']);
  assert.deepEqual(s.directories.map(d => d.path), ['src', 'tests', '.']);
  assert.equal(s.truncated, false);
});

test('a very large tree is cut at the entry limit and reported as truncated', () => {
  const s = summarizeTree(Array.from({ length: 50 }, (_, i) => ({ path: `src/f${i}.js`, type: 'blob' })), { maxEntries: 10 });
  assert.equal(s.scanned, 10);
  assert.equal(s.files, 10);
  assert.equal(s.truncated, true);
});

test('repository_overview reads the default branch and the real tree once', async () => {
  const ctx = mockCtx([
    [/^\/repos\/acme\/site$/, { status: 200, body: { default_branch: 'main', full_name: 'acme/site' } }],
    [/^\/repos\/acme\/site\/git\/trees\/main\?recursive=1$/, tree(['app.html', 'src/a.js', 'node_modules/x.js'])]
  ]);
  const out = await run(ctx, 'repository_overview', { ...repo });
  assert.equal(out.ref, 'main');
  assert.equal(out.files, 2);
  assert.equal(out.ignored, 1);
  assert.equal(out.truncated, false);
  assert.match(out.note, /no file contents/i);
  assert.equal(ctx.calls.length, 2);
  assert.match(ctx.calls[1].path, /recursive=1/);
});

test('find_files reports how many matches exist when it returns only some', async () => {
  const paths = Array.from({ length: 420 }, (_, i) => `lib/f${i}.js`);
  const ctx = mockCtx([[/^\/repos\/acme\/site\/git\/trees\/main\?recursive=1$/, tree(paths)]]);
  const out = await run(ctx, 'find_files', { ...repo, ref: 'main', query: 'lib/', limit: 300 });
  assert.equal(out.total, 420);
  assert.equal(out.returned, 300);
  assert.equal(out.paths.length, 300);
  assert.equal(out.truncated, true);
  assert.equal(out.incomplete, true);
  assert.match(out.note, /420/);
});

test('search_code says when GitHub has more matches than it returned', async () => {
  const ctx = mockCtx([[/^\/search\/code\?/, { status: 200, body: { total_count: 240, incomplete_results: false, items: [{ path: 'src/a.js', text_matches: [{ fragment: 'send()' }] }] } }]]);
  const out = await run(ctx, 'search_code', { ...repo, query: 'sendMessage' });
  assert.equal(out.total, 240);
  assert.equal(out.returned, 1);
  assert.equal(out.truncated, true);
  assert.ok(ctx.calls[0].path.includes('repo%3Aacme%2Fsite'), 'the query stays inside this repository');
});

test('read_files keeps the files it could read when one path fails, and caps each file', async () => {
  const ctx = mockCtx([
    [/^\/repos\/acme\/site\/contents\/src\/a\.js$/, { status: 200, body: { type: 'file', encoding: 'base64', size: 905, path: 'src/a.js', html_url: 'u1', content: Buffer.from('line1\n' + 'x'.repeat(900)).toString('base64') } }],
    [/^\/repos\/acme\/site\/contents\/src\/b\.js$/, { status: 200, body: { type: 'file', encoding: 'base64', size: 3, path: 'src/b.js', content: Buffer.from('ok\n').toString('base64') } }]
  ]);
  const out = await run(ctx, 'read_files', { ...repo, paths: ['src/a.js', 'src/b.js', 'missing.js', 'src/a.js'], max_chars: 200 });
  assert.equal(out.files.length, 2, 'the repeated path is read once');
  assert.equal(out.files[0].content.length, 200);
  assert.equal(out.files[0].truncated, true);
  assert.equal(out.files[1].truncated, false);
  assert.equal(out.errors.length, 1);
  assert.equal(out.errors[0].path, 'missing.js');
  assert.equal(out.errors[0].code, 'not_found');
  assert.match(out.errors[0].message, /did not share|could not find/i);
  assert.match(out.note, /could not be read/i);
});

test('read_files rejects an empty list and more than five files', async () => {
  const ctx = mockCtx([]);
  await assert.rejects(run(ctx, 'read_files', { ...repo, paths: [] }), /at least one file/);
  await assert.rejects(run(ctx, 'read_files', { ...repo, paths: ['a', 'b', 'c', 'd', 'e', 'f'] }), /at most 5/);
  assert.equal(validate(action('read_files').input, { ...repo, paths: Array(6).fill('a.js') }).ok, false, 'the schema also refuses six paths');
  const ok = validate(action('read_files').input, { ...repo, paths: ['a.js'] });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.max_chars, 3000, 'the default cap is applied');
});

test('a diff summary totals changes and flags risky paths in order of size', () => {
  const out = diffSummary([
    { filename: 'auth/login.js', status: 'modified', additions: 12, deletions: 3, patch: '@@' },
    { filename: 'package-lock.json', status: 'modified', additions: 900, deletions: 40, patch: '@@' },
    { filename: '.env', status: 'added', additions: 2, deletions: 0, patch: '+SECRET=1' },
    { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0 }
  ]);
  assert.equal(out.changed_files, 4);
  assert.equal(out.additions, 914);
  assert.equal(out.deletions, 43);
  assert.equal(out.binary_files, 1);
  assert.deepEqual(out.by_status, { modified: 2, added: 2 });
  assert.equal(out.risky[0].path, 'package-lock.json');
  assert.deepEqual(out.risky.map(r => r.reasons[0].id), ['dependencies', 'auth', 'secrets']);
  assert.equal(out.truncated, false);
  assert.equal(out.files.length, 4);
});

test('a diff file list over the cap is marked truncated', () => {
  const files = Array.from({ length: 5 }, (_, i) => ({ filename: `src/f${i}.js`, status: 'modified', additions: 1, deletions: 1, patch: '@@' }));
  const out = diffSummary(files, { maxFiles: 2 });
  assert.equal(out.changed_files, 5);
  assert.equal(out.files.length, 2);
  assert.equal(out.truncated, true);
});

test('diff_analysis of a pull request uses GitHub’s file list and real totals', async () => {
  const ctx = mockCtx([
    [/^\/repos\/acme\/site\/pulls\/5$/, { status: 200, body: { number: 5, title: 'Fix login', state: 'open', merged: false, draft: false, additions: 20, deletions: 4, commits: 2, base: { ref: 'main' }, head: { label: 'acme:fix-login' }, html_url: 'pr5' } }],
    [/^\/repos\/acme\/site\/pulls\/5\/files\?per_page=100&page=1$/, { status: 200, body: [
      { filename: 'auth/login.js', status: 'modified', additions: 20, deletions: 4, patch: '@@ -1 +1 @@' },
      { filename: 'README.md', status: 'modified', additions: 0, deletions: 0, patch: '@@' }
    ] }]
  ]);
  const out = await run(ctx, 'diff_analysis', { ...repo, number: 5 });
  assert.equal(out.kind, 'pull_request');
  assert.equal(out.title, 'Fix login');
  assert.equal(out.head, 'acme:fix-login');
  assert.equal(out.additions, 20);
  assert.equal(out.deletions, 4);
  assert.equal(out.changed_files, 2);
  assert.equal(out.risky[0].path, 'auth/login.js');
  assert.equal(ctx.calls.filter(c => c.path.includes('/files')).length, 1);
});

test('diff_analysis compares two branches and refuses to run without a target', async () => {
  let compared = '';
  const ctx = mockCtx([[/^\/repos\/acme\/site\/compare\//, u => {
    compared = decodeURIComponent(u.pathname);
    return { status: 200, body: { status: 'ahead', ahead_by: 3, behind_by: 1, total_commits: 3, html_url: 'cmp', files: [{ filename: 'src/theme.css', status: 'modified', additions: 9, deletions: 1, patch: '@@' }] } };
  }]]);
  const out = await run(ctx, 'diff_analysis', { ...repo, base: 'main', head: 'feat/dark-mode' });
  assert.equal(out.kind, 'compare');
  assert.equal(out.ahead_by, 3);
  assert.equal(out.changed_files, 1);
  assert.equal(out.additions, 9);
  assert.deepEqual(out.risky, []);
  assert.match(compared, /\/compare\/main\.\.\.feat\/dark-mode$/);
  await assert.rejects(run(ctx, 'diff_analysis', { ...repo }), /both "base" and "head"/);
});

test('trace stages keep every layer, including the ones with no match', () => {
  const { stages, missing } = traceStages([
    { path: 'app.html', fragments: ['Send'] },
    { path: 'assets/x/chat.js', fragments: ['sendMessage'] },
    { path: 'auth/server.js', fragments: ['/api/chat'] },
    { path: 'tests/chat.test.mjs', fragments: ['sendMessage'] }
  ]);
  assert.equal(stages.length, 6);
  assert.deepEqual(stages.filter(s => s.found).map(s => s.id), ['ui', 'handler', 'route', 'tests']);
  assert.deepEqual(missing, ['Service or engine', 'Storage']);
  assert.deepEqual(stages[0].files[0], { path: 'app.html', fragments: ['Send'] });
  assert.equal(stageOf('src/payments/service.js'), 'service');
  assert.equal(stageOf('auth/b2.js'), 'storage');
  assert.equal(stageOf('README.md'), null);
});

test('trace queries come from the quoted label and identifiers in a report', () => {
  const q = buildTraceQueries('The "Save draft" button does nothing. saveDraft in editor.js throws TypeError.');
  assert.equal(q[0], 'Save draft');
  assert.ok(q.some(item => /saveDraft|editor\.js|TypeError/.test(item)), q.join(' | '));
  assert.ok(q.length <= 3);
  assert.deepEqual(buildTraceQueries(''), []);
  assert.equal(buildTraceQueries('a  b  c').length, 0, 'nothing usable gives no query');
  assert.equal(buildTraceQueries('The "Save draft" button does nothing and saveDraft throws', { max: 1 }).length, 1);
});

test('trace_project searches the code and reports the layers it found and missed', async () => {
  const ctx = mockCtx([[/^\/search\/code\?/, u => {
    const q = u.searchParams.get('q') || '';
    if (q.includes('Save draft')) return { status: 200, body: { total_count: 2, items: [
      { path: 'app.html', text_matches: [{ fragment: 'Save draft' }] },
      { path: 'tests/editor.test.mjs', text_matches: [{ fragment: 'Save draft' }] }
    ] } };
    return { status: 200, body: { total_count: 0, items: [] } };
  }]]);
  const out = await run(ctx, 'trace_project', { ...repo, report: 'The "Save draft" button does nothing' });
  assert.ok(out.queries_used.length >= 1);
  assert.equal(out.queries_used[0], 'Save draft');
  assert.equal(out.files_considered, 2);
  assert.deepEqual(out.stages.filter(s => s.found).map(s => s.id).sort(), ['tests', 'ui']);
  assert.ok(out.missing.includes('Backend route'));
  assert.equal(out.searches.filter(s => s.error).length, 0);
  assert.match(out.note, /hints, not proof/i);
});

test('trace_project says when a search matched more files than it returned', async () => {
  const ctx = mockCtx([[/^\/search\/code\?/, { status: 200, body: { total_count: 40, items: [{ path: 'app.html', text_matches: [{ fragment: 'Send' }] }] } }]]);
  const out = await run(ctx, 'trace_project', { ...repo, report: 'send', queries: ['send'] });
  assert.equal(out.truncated, true);
  assert.match(out.note, /more files/);
});

test('a GitHub permission error is surfaced, never an empty success', async () => {
  const denied = mockCtx([[/^\/repos\/acme\/site\/contents\/secret\.env$/, { status: 403, body: { message: 'Resource not accessible by integration' } }]]);
  const out = await run(denied, 'read_files', { ...repo, paths: ['secret.env'] });
  assert.equal(out.files.length, 0);
  assert.equal(out.errors[0].code, 'missing_permission');
  assert.match(out.errors[0].message, /permission/i);

  const missingRepo = mockCtx([[/^\/search\/code\?/, { status: 404, body: { message: 'Not Found' } }]]);
  const traced = await run(missingRepo, 'trace_project', { ...repo, report: 'send button fails', queries: ['send'] });
  assert.equal(traced.searches[0].error.length > 0, true);
  assert.equal(traced.files_considered, 0);
  assert.match(traced.note, /Every code search failed/i);

  const broken = mockCtx([
    [/^\/repos\/acme\/site$/, { status: 200, body: { default_branch: 'main' } }],
    [/^\/repos\/acme\/site\/git\/trees\/main\?recursive=1$/, { status: 500, body: { message: 'Server Error' } }]
  ]);
  await assert.rejects(run(broken, 'repository_overview', { ...repo, ref: 'main' }), /GitHub is having trouble/i);
});

test('the working guide and the chat prompt name the new steps', () => {
  for (const part of ['repository_overview', 'trace_project', 'read_files', 'diff_analysis', 'cannot merge']) assert.match(githubPlugin.guide, new RegExp(part), part);
  const prompt = buildPrompt([{ mod: githubPlugin, name: 'GitHub' }]);
  for (const part of ['repository_overview', 'diff_analysis', 'truncated']) assert.ok(prompt.includes(part), part);
});

import { rankRepositories, ASKED_FOR_LIST } from '../plugins/catalog/github.js';
import { runPluginAgent } from '../plugins/agent.js';

const installs = routes => [
  [/^\/user\/installations\?/, { status: 200, body: { installations: [{ id: 1, account: { login: 'acme' } }] } }],
  [/^\/user\/installations\/1\/repositories/, { status: 200, body: { repositories: routes } }],
];
const R = (name, pushed = '2026-01-01') => ({ full_name: `acme/${name}`, name, private: false, pushed_at: pushed, html_url: `https://gh.test/acme/${name}` });

test('find_repository returns a few matches, best first, never the whole list', async () => {
  const ctx = mockCtx(installs(['alpha', 'Viora-Website', 'Viora-auth', 'beta', 'gamma', 'delta', 'eps'].map(n => R(n))));
  const out = await run(ctx, 'find_repository', { name: 'viora website' });
  assert.equal(out.exact, true);
  assert.equal(out.matches[0].full_name, 'acme/Viora-Website');
  const many = await run(ctx, 'find_repository', { name: 'viora' });
  assert.equal(many.exact, false);
  assert.equal(many.total, 2);
  assert.ok(many.matches.length <= 5);
  const none = await run(ctx, 'find_repository', { name: 'nothing-like-it' });
  assert.equal(none.total, 0);
  assert.match(none.note, /do not list/i);
});

test('repository ranking: exact beats prefix beats contains, and ties keep newest push first', () => {
  const repos = [R('site-old'), R('my-site'), R('site')].map((r, i) => ({ ...r, pushed_at: String(3 - i) }));
  assert.deepEqual(rankRepositories(repos, 'site').map(r => r.name), ['site', 'site-old', 'my-site']);
  assert.deepEqual(rankRepositories(repos, 'acme/site').map(r => r.name), ['site']);
});

test('only a message about repositories as a group asks for the list', () => {
  for (const yes of ['show my github repos', 'List my repositories', 'which repositories do I have']) assert.match(yes, ASKED_FOR_LIST, yes);
  for (const no of ['fix the login bug in viora-website', 'add dark mode to my repo', 'open a pull request for the auth fix']) assert.doesNotMatch(no, ASKED_FOR_LIST, no);
});

test('the agent refuses to list repositories nobody asked for and the model then goes straight to the repository', async () => {
  const calls = [];
  const service = { async execute(args) { calls.push(args.actionId); return { ok: true, data: { exact: true, matches: [{ full_name: 'acme/site' }] } }; } };
  const replies = [
    '```viora-plugin\n{"plugin":"github","action":"list_repositories","input":{}}\n```',
    '```viora-plugin\n{"plugin":"github","action":"find_repository","input":{"name":"site"}}\n```',
    'Found acme/site.'
  ];
  const seen = [], events = [];
  const out = await runPluginAgent({ service, user: {}, plugins: [{ mod: githubPlugin, name: 'GitHub', connected: true }], messages: [{ role: 'user', content: 'fix the footer in site on github' }], callModel: async m => { seen.push(m.at(-1)?.content); return replies.shift(); }, emit: e => events.push(e) });
  assert.deepEqual(calls, ['find_repository'], 'list_repositories never reached the service');
  assert.match(seen[1], /did not ask for a list/);
  assert.equal(events.filter(e => e.viora_plugin_call.action === 'list_repositories').length, 0, 'no repository list card is shown');
  assert.match(out.text, /acme\/site/);
});

test('the chat prompt no longer uses a repository list as its example', () => {
  const prompt = buildPrompt([{ mod: githubPlugin, name: 'GitHub' }]);
  assert.doesNotMatch(prompt.split('Available plugins')[0], /list_repositories/);
  assert.match(githubPlugin.guide, /find_repository/);
  assert.match(githubPlugin.guide, /NEVER call list_repositories/);
});

test('an edit that does not match says where its first line is', async () => {
  const file = Buffer.from('a\n  const x = 1;\nb\n').toString('base64');
  const ctx = mockCtx([
    [/\/contents\/app\.js/, { status: 200, body: { type: 'file', encoding: 'base64', content: file, size: 20 } }],
    [/\/repos\/acme\/site$/, { status: 200, body: { default_branch: 'main' } }],
    [/git\/ref\/heads\/fix%2Fx/, { status: 404, body: {} }],
    [/git\/ref\/heads\/main/, { status: 200, body: { object: { sha: 'p1' } } }],
    [/git\/commits\/p1/, { status: 200, body: { tree: { sha: 't0' } } }],
  ]);
  await assert.rejects(run(ctx, 'commit_files', { ...repo, branch: 'fix/x', message: 'change x', files: [{ path: 'app.js', edits: [{ find: 'const x = 1;\n    more();', replace: 'const x = 2;' }] }] }), /first line does appear at line 2/);
});

test('commit_files can start from another base, open a draft pull request, and refuses base = branch', async () => {
  const ctx = mockCtx([
    [/\/contents\/new\.txt/, { status: 404, body: {} }],
    [/\/repos\/acme\/site$/, { status: 200, body: { default_branch: 'main' } }],
    [/git\/ref\/heads\/feat%2Fy/, { status: 404, body: {} }],
    [/git\/ref\/heads\/develop/, { status: 200, body: { object: { sha: 'd1' } } }],
    [/git\/commits\/d1/, { status: 200, body: { tree: { sha: 't0' } } }],
    [/git\/trees/, { status: 201, body: { sha: 't1' } }],
    [/git\/commits$/, { status: 201, body: { sha: 'c1234567', html_url: 'https://gh.test/c' } }],
    [/git\/refs$/, { status: 201, body: {} }],
    [/\/pulls$/, { status: 201, body: { html_url: 'https://gh.test/acme/site/pull/9' } }],
  ]);
  const out = await run(ctx, 'commit_files', { ...repo, branch: 'feat/y', base: 'develop', message: 'add file', pr_title: 'Add file', pr_draft: true, files: [{ path: 'new.txt', content: 'hi' }] });
  assert.equal(out.pull_request_url, 'https://gh.test/acme/site/pull/9');
  const pr = ctx.calls.find(c => c.path.endsWith('/pulls') && c.method === 'POST').body;
  assert.equal(pr.base, 'develop'); assert.equal(pr.draft, true);
  await assert.rejects(run(ctx, 'commit_files', { ...repo, branch: 'develop', base: 'develop', message: 'x', files: [{ path: 'a', content: 'b' }] }), /same branch/);
});

test('the GitHub guide covers read-only questions, existing pull requests, failure recovery and secrets', () => {
  for (const part of [/Questions are read-only/, /Work on an existing pull request/, /not_found/, /missing_permission/, /reauthorization_required/, /Never repeat a call that already failed/, /Never put secrets in a commit/]) assert.match(githubPlugin.guide, part, String(part));
});

test('GitHub is offered for branch, workflow and merge-conflict requests but not for unrelated talk', () => {
  const re = githubPlugin.keywords;
  for (const yes of ['delete the branch fix/login', 'list my branches', 'why did the github actions run fail', 'resolve the merge conflict']) assert.ok(re.test(yes), yes);
  for (const no of ['the bank branch opens at nine', 'write a poem about git', 'how do tree branches grow']) assert.ok(!re.test(no), no);
});

test('an identical call that already failed is not sent to the service a second time', async () => {
  const calls = [];
  const service = { execute: async ({ actionId }) => { calls.push(actionId); return { ok: false, error: { code: 'not_found', message: 'GitHub could not find that.' } }; } };
  const call = '```viora-plugin\n{"plugin":"github","action":"read_file","input":{"owner":"acme","repo":"site","path":"missing.js"}}\n```';
  const replies = [call, call, 'I could not find missing.js.'];
  const seen = [];
  const out = await runPluginAgent({ service, user: {}, plugins: [{ mod: githubPlugin, name: 'GitHub', connected: true }], messages: [{ role: 'user', content: 'read missing.js in acme/site on github' }], callModel: async m => { seen.push(m.at(-1)?.content); return replies.shift(); }, emit: () => {} });
  assert.deepEqual(calls, ['read_file'], 'the service ran the failing call once');
  assert.match(seen[2], /already failed/);
  assert.match(out.text, /could not find missing\.js/);
});
