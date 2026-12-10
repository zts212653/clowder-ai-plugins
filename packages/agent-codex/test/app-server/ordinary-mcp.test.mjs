import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import adapter from '../../src/app-server/index.mjs';

const threadId = '019a643b-2c83-7d82-81fc-b1b6498e2f8a';
const cwd = 'C:/fixture/original-workspace';
const policy = [{ name: 'cat-cafe-collab', approvalMode: 'approve', toolNames: ['get_message', 'list_threads'] }];
const configured = { 'cat-cafe-collab': { enabled: true, default_tools_approval_mode: 'approve' },
  'legacy-blocked': { enabled: false } };
const ready = { name: 'cat-cafe-collab', runtimeStatus: 'connected', tools: { get_message: {}, list_threads: {} } };
const mcpStatus = { type: 'mcp_status', servers: [{ name: ready.name, status: 'connected' }] };

function fixture(t, { config = configured, inventory = [ready], holdInventory = false, items = [], policyConfig, serverRequests = [],
  requestInteraction, waitForResponse, accountReply, authorizeAccount, turnFrames = [],
  initializeUserAgent = 'clowder-ai/0.173.0 (Windows; x86_64)' } = {}) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const exit = new PassThrough({ objectMode: true });
  const requests = [];
  const inventoryRequested = Promise.withResolvers();
  const inventoryResponse = Promise.withResolvers();
  const sends = (envelope) => stdout.write(JSON.stringify(envelope) + '\n');
  const complete = () => sends({ method: 'turn/completed', params: { threadId, turn: { id: 'synthetic-turn', status: 'completed' } } });
  const finish = async () => { stdout.end(); stderr.end(); exit.end({ code: 0, signal: null }); };
  const proc = {
    stdout, stderr, exit, endInput: finish, terminate: finish,
    async write(bytes) {
      const { id, method, params, result, error } = JSON.parse(Buffer.from(bytes).toString());
      requests.push({ method, params, id, result, error });
      if (!method && id === waitForResponse) complete();
      const reply = result => sends({ id, result });
      if (method === 'initialize') reply({ userAgent: initializeUserAgent });
      if (method === 'config/read') reply({ config: { model_provider: 'openai', mcp_servers: config,
        forced_login_method: 'chatgpt', cli_auth_credentials_store: 'file', forced_chatgpt_workspace_id: 'synthetic',
        ...policyConfig } });
      if (method === 'configRequirements/read') reply({ requirements: null });
      if (method === 'account/read') reply(accountReply ?? { account: { type: 'chatgpt' } });
      if (method === 'thread/read' || method === 'thread/resume')
        reply({ thread: { id: threadId, cwd, modelProvider: 'openai' }, model: 'gpt-5.4' });
      if (method === 'mcpServerStatus/list') {
        inventoryRequested.resolve(undefined);
        if (holdInventory) await inventoryResponse.promise;
        reply({ data: inventory, nextCursor: null });
      }
      if (method === 'turn/start') {
        for (const request of serverRequests) sends(request);
        reply({ turn: { id: 'synthetic-turn', status: 'inProgress' } });
        for (const [method, item] of items)
          sends({ method, params: { threadId, turnId: 'synthetic-turn', item } });
        for (const frame of turnFrames) sends(frame);
        if (waitForResponse === undefined) complete();
      }
    },
  };
  const worker = adapter.create().start();
  const opened = [];
  const context = { signal: new AbortController().signal, nativeRuntime: {
    async openProcess(input) { opened.push(input); return proc; },
    requestInteraction,
    authorizeAccount,
  } };
  t.after(() => worker.stop());
  const open = (mcpPolicy = policy, nativePolicy, planMode, nativeMcp) => worker.actions.openSession({
    sessionId: 'host-invocation', cwd, instructions: 'keep the original role', resume: { nativeSessionId: threadId },
    ...(mcpPolicy ? { mcpPolicy } : {}),
    ...(nativePolicy ? { nativePolicy } : {}),
    ...(planMode ? { planMode } : {}),
    ...(nativeMcp ? { nativeMcp } : {}),
  }, context);
  const turn = (options = {}) => Array.fromAsync(worker.actions.startTurn({
    sessionId: 'host-invocation', invocationId: 'host-invocation', prompt: 'synthetic prompt', ...options,
  }, context));
  const cancel = () => worker.actions.cancel({ sessionId: 'host-invocation', invocationId: 'host-invocation' });
  return { requests, opened, open, turn, cancel, inventoryRequested, inventoryResponse };
}

test('same native UUID keeps exactly the Host-admitted MCP tools before the first model turn', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.open(), { ok: true, binding: { state: 'bound', nativeSessionId: threadId } });
  const result = await f.turn();
  assert.deepEqual(result, [{ type: 'native_bound', nativeSessionId: threadId }, mcpStatus, { type: 'done', outcome: 'completed' }]);
  assert.deepEqual(f.opened, [{ hostSessionId: 'host-invocation', args: ['app-server'] }]);
  assert.deepEqual(f.requests.map(r => r.method), ['initialize', 'initialized', 'config/read', 'configRequirements/read',
    'account/read', 'thread/read', 'thread/resume', 'mcpServerStatus/list', 'turn/start']);
  assert.equal(f.requests.find(r => r.method === 'mcpServerStatus/list').params.threadId, threadId);
});

test('the first model turn stays unsent when a required scoped MCP tool is absent', async t => {
  const f = fixture(t);
  assert.equal((await f.open()).ok, true);
  const missing = 'cat-cafe-collab::missing_tool';
  assert.deepEqual(await f.turn({ requiredTools: ['cat-cafe-collab::get_message', missing] }), [
    { type: 'diagnostics', diagnostics: { requiredToolsUnavailable: { code: 'required_tools_unavailable', missingTools: [missing] } } },
    { type: 'done', outcome: 'failed', errorCode: 'required_tools_unavailable' },
  ]);
  assert.equal(f.requests.some(request => request.method === 'turn/start'), false);
});

test('ordinary native auth hands Host only a same-connection account/workspace digest before touching history', async t => {
  const proof = [];
  const accountReply = { userId: 'current-fixture-user', account: { type: 'chatgpt', email: 'not-forwarded@example.invalid' },
    workspaceRouting: { chatgptAccountId: 'current-fixture-workspace' } };
  const native = { sandbox: 'danger-full-access', approvalPolicy: 'on-request' };
  const policyConfig = { sandbox_mode: native.sandbox, approval_policy: native.approvalPolicy, forced_chatgpt_workspace_id: null };
  const f = fixture(t, { accountReply, policyConfig, initializeUserAgent: 'clowder-ai/0.174.1 (Windows; x86_64)',
    authorizeAccount: async value => {
    proof.push(value);
    assert.equal(f.requests.some(r => r.method.startsWith('thread/')), false);
    return true;
  } });
  assert.equal((await f.open(policy, native)).ok, true);
  assert.equal(proof.length, 1);
  assert.match(proof[0], /^[a-f0-9]{64}$/u);
  assert.equal(f.requests.some(r => r.method === 'config/read' || r.method === 'configRequirements/read'), false);
  assert.equal(f.requests.find(r => r.method === 'account/read').params.refreshToken, false);
  const rejected = fixture(t, { accountReply, policyConfig, authorizeAccount: async () => false });
  assert.equal((await rejected.open(policy, native)).ok, false);
  assert.equal(rejected.requests.some(r => r.method.startsWith('thread/')), false);
  const noWorkspace = fixture(t, { accountReply: { account: accountReply.account }, policyConfig, authorizeAccount: async () => {
    assert.fail('incomplete native account proof passed');
  } });
  assert.equal((await noWorkspace.open(policy, native)).ok, false);
  const noExactTools = fixture(t, { accountReply, policyConfig, authorizeAccount: async () => true });
  assert.equal((await noExactTools.open([{ name: 'fixture', toolNames: null }], native)).ok, false);
  assert.deepEqual(noExactTools.opened, []);
});

test('Host-authorized ordinary plan mode uses the native model and role', async t => {
  const accountReply = {
    userId: 'fixture', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'workspace' },
  };
  const f = fixture(t, { accountReply, authorizeAccount: async () => true });
  const nativePolicy = { sandbox: 'danger-full-access', approvalPolicy: 'on-request' };
  assert.equal((await f.open(policy, nativePolicy, true)).ok, true);
  assert.equal((await f.turn()).at(-1).outcome, 'completed');
  assert.deepEqual(f.requests.find(request => request.method === 'turn/start').params.collaborationMode, {
    mode: 'plan',
    settings: { model: 'gpt-5.4', reasoning_effort: null, developer_instructions: 'keep the original role' },
  });
});

test('official native inventories with null runtime status must match the approved full tool set digest', async t => {
  const native = { sandbox: 'danger-full-access', approvalPolicy: 'on-request' };
  const accountReply = { userId: 'fixture', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'workspace' } };
  const digest = createHash('sha256').update(JSON.stringify(['get_message', 'list_threads'])).digest('hex');
  const expected = [{ name: ready.name, toolInventorySha256: digest }];
  const accepted = fixture(t, { accountReply, authorizeAccount: async () => true, inventory: [{ ...ready, runtimeStatus: null }] });
  assert.ok((await accepted.open(expected,native)).ok);
  assert.equal((await accepted.turn()).at(-1).outcome, 'completed');
  const rejected = fixture(t, { accountReply, authorizeAccount: async () => true,
    inventory: [{ ...ready, runtimeStatus: null, tools: { ...ready.tools, extra: {} } }] });
  assert.ok((await rejected.open(expected,native)).ok);
  assert.equal((await rejected.turn()).at(-1).errorCode, 'codex_mcp_inventory_mismatch');
  assert.ok(!rejected.requests.some(request => request.method === 'turn/start'));
});

test('genuine current-turn question awaits the Host answer after the native ACK and never forwards compat approvals', async t => {
  const method = 'item/tool/requestUserInput';
  const question = { id: 'pick', header: 'Choose', question: 'Which private option?',
    options: [{ label: 'One', description: 'Fixture option' }] };
  const envelope = (id, q, turnId = 'synthetic-turn') => ({ id, method,
    params: { threadId, turnId, itemId: 'question', questions: [q] } });
  const observed = [];
  const f = fixture(t, {
    policyConfig: { sandbox_mode: 'danger-full-access', approval_policy: 'on-request' },
    serverRequests: [
      envelope(151, question, 'foreign-turn'),
      envelope(152, { ...question, id: 'mcp_tool_call_approval_untrusted' }),
      envelope(153, question),
    ],
    waitForResponse: 153,
    requestInteraction: async (request) => {
      observed.push(request);
      return { kind: 'answers', answers: { pick: ['One'] } };
    },
  });
  assert.equal((await f.open(policy, { sandbox: 'danger-full-access', approvalPolicy: 'on-request' })).ok, true);
  assert.equal((await f.turn()).at(-1).outcome, 'completed');
  assert.deepEqual(observed, [{
    provider: { providerId: 'openai', method, requestId: 153, threadId, turnId: 'synthetic-turn', itemId: 'question' },
    questions: [question],
  }]);
  assert.equal(f.requests.find(r => r.id === 151).error.code, -32602);
  assert.deepEqual(f.requests.find(r => r.id === 152).result, { answers: { mcp_tool_call_approval_untrusted: {
    answers: ['__codex_mcp_decline__'],
  } } });
  assert.deepEqual(f.requests.find(r => r.id === 153).result, { answers: { pick: { answers: ['One'] } } });
});

test('F306 exact provider-reviewed Computer Use stays on the admitted Worker wire', async t => {
  const coords = { threadId, turnId: 'synthetic-turn' };
  const callId = 'cua-item';
  const reviewId = 'review-id';
  const item = { id: callId, type: 'mcpToolCall', status: 'inProgress', server: 'cua_repl', tool: 'js',
    pluginId: 'unified-computer-use@openai-bundled' };
  const started = { method: 'item/started', params: { ...coords, item } };
  const review = (kind, status, overrides = {}) => ({ method: 'item/autoApprovalReview/' + kind, params: {
    ...coords, targetItemId: callId, reviewId, review: { status },
    action: { type: 'mcpToolCall', server: 'cua_repl', toolName: 'js' }, ...overrides,
  } });
  const began = review('started', 'inProgress');
  const approved = review('completed', 'approved');
  const native = { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  for (const { name, frames, accepted, call = callId, turn = coords.turnId, catalog = true } of [
    { name: 'exact', frames: [started, began, approved], accepted: true },
    { name: 'unadmitted', frames: [started, began, approved], catalog: false },
    { name: 'foreign plugin', frames: [{ ...started, params: { ...coords, item: { ...item, pluginId: 'foreign' } } }, began, approved] },
    { name: 'unreviewed', frames: [started] },
    { name: 'denied', frames: [started, began, review('completed', 'denied')] },
    { name: 'foreign review turn', frames: [started, began, review('completed', 'approved', { turnId: 'foreign-turn' })] },
    { name: 'ordered pair', frames: [started, approved, began] },
    { name: 'duplicate item', frames: [started, began, approved, started] },
    { name: 'duplicate review', frames: [started, began, approved, approved] },
    { name: 'rereview', frames: [started, began, approved, review('started', 'inProgress', { reviewId: 'other' })] },
    { name: 'completed item', frames: [started, began, approved, { ...started, method: 'item/completed' }] },
    { name: 'foreign request binding', frames: [started, began, approved], turn: 'foreign-turn' },
    { name: 'altered item coordinate', frames: [started, began, approved], call: ' cua-item ' },
  ]) await t.test(name, async sub => {
    const inventory = catalog ? [{ name: 'cua_repl', runtimeStatus: 'connected', tools: { js: {} } }] : [];
    const allowed = catalog ? [{ name: 'cua_repl', toolNames: ['js'] }] : [];
    const request = { id: 809, method: 'mcpServer/elicitation/request', params: {
      threadId, turnId: turn, serverName: 'cua_repl', mode: 'form', message: 'Fixture consent',
      requestedSchema: { type: 'object', properties: {}, additionalProperties: false },
      _meta: { callId: call, codex_approval_kind: 'mcp_tool_call', connector_id: 'computer-use',
        tool_name: 'get_app_state', tool_params: { app: 'fixture.app' } },
    } };
    const f = fixture(sub, {
      inventory, config: catalog ? { cua_repl: { enabled: true } } : {},
      policyConfig: { sandbox_mode: native.sandbox, approval_policy: native.approvalPolicy },
      turnFrames: [...frames, request],
      waitForResponse: request.id,
      requestInteraction: async () => assert.fail('Internal consent cannot become a human interaction'),
    });
    assert.equal((await f.open(allowed, native)).ok, true);
    assert.equal((await f.turn()).at(-1).outcome, 'completed');
    const response = f.requests.find(({ id }) => id === request.id)?.result;
    if (accepted) assert.deepEqual(response, {
      action: 'accept', content: { source: 'provider-auto-review', scope: 'session' },
      _meta: { source: 'cat-cafe-capability-lifecycle', persist: 'session' },
    });
    else {
      assert.equal(response?.action, 'decline');
      assert.match(response._meta.reasonCode, /^capability_/);
    }
  });
});

test('F306 genuine forms and URLs use the admitted owner interaction without auto-approving', async t => {
  const method = 'mcpServer/elicitation/request';
  const base = { threadId, turnId: 'synthetic-turn', serverName: ready.name, message: 'Choose an option.' };
  const form = { ...base, mode: 'form', requestedSchema: {
    type: 'object', properties: { pick: { type: 'string', enum: ['One'], format: 'uri', description: null } },
    required: ['pick'],
  } };
  const url = { ...base, mode: 'url', url: 'https://fixture.invalid/finish', elicitationId: 'owner-followup' };
  const observed = [];
  const f = fixture(t, {
    policyConfig: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' },
    turnFrames: [
      { id: 701, method, params: { ...form, serverName: 'unadmitted' } },
      { id: 702, method, params: form },
      { id: 703, method, params: url },
    ],
    waitForResponse: 703,
    requestInteraction: async (request) => {
      observed.push(request);
      return request.elicitation.mode === 'form' ? { kind: 'decision', decisionId: 'accept', content: { pick: 'One' } }
        : { kind: 'decision', decisionId: 'decline' };
    },
  });
  assert.equal((await f.open(policy, { sandbox: 'workspace-write', approvalPolicy: 'on-request' })).ok, true);
  assert.equal((await f.turn()).at(-1).outcome, 'completed');
  assert.deepEqual(observed.map(({ provider }) => provider), [702, 703].map(requestId => ({
    providerId: 'openai', method, requestId, threadId, turnId: 'synthetic-turn',
  })));
  assert.deepEqual(observed[0].elicitation.requestedSchema, {
    type: 'object', properties: { pick: { type: 'string', enum: ['One'] } }, required: ['pick'], additionalProperties: false,
  });
  assert.equal(observed[1].elicitation.url, url.url);
  assert.equal(f.requests.find(r => r.id === 701).error.code, -32602);
  assert.deepEqual(f.requests.find(r => r.id === 702).result, { action: 'accept', content: { pick: 'One' } });
  assert.deepEqual(f.requests.find(r => r.id === 703).result, { action: 'decline' });
});

test('F322 native commentary and revised final text keep distinct item provenance across a tool', async t => {
  const coords = { threadId, turnId: 'synthetic-turn' };
  const delta = (itemId, text) => ({ method: 'item/agentMessage/delta', params: { ...coords, itemId, delta: text } });
  const settle = (id, text, phase) => ({ method: 'item/completed', params: {
    ...coords, item: { id, type: 'agentMessage', text, phase },
  } });
  const shell = { id: 'shell', type: 'commandExecution', command: 'fixture', status: 'inProgress' };
  const f = fixture(t, {
    policyConfig: { sandbox_mode: 'workspace-write', approval_policy: 'on-request' },
    turnFrames: [
      delta('progress', 'Inspecting.'),
      { method: 'item/started', params: { ...coords, item: shell } },
      { method: 'item/completed', params: { ...coords, item: { ...shell, status: 'completed' } } },
      settle('progress', 'Inspected.', 'commentary'),
      delta('answer', 'Draft answer.'),
      settle('answer', 'Final answer.', 'final_answer'),
      delta('answer', 'ignored after completion'),
    ],
  });
  assert.equal((await f.open(policy, { sandbox: 'workspace-write', approvalPolicy: 'on-request' })).ok, true);
  const events = await f.turn();
  assert.deepEqual(events.slice(2, -1).map(({ type, text, message }) => [type, text, message]), [
    ['output', 'Inspecting.', { nativeId: 'progress', nativeTurnId: coords.turnId, channel: 'unknown', complete: false, textMode: 'append' }],
    ['tool_call', undefined, undefined],
    ['tool_result', undefined, undefined],
    ['output', 'Inspected.', { nativeId: 'progress', nativeTurnId: coords.turnId, channel: 'commentary', complete: true, textMode: 'replace' }],
    ['output', '\n\nDraft answer.', { nativeId: 'answer', nativeTurnId: coords.turnId, channel: 'unknown', complete: false,
      textMode: 'append', displayPrefixLength: 2 }],
    ['output', 'Final answer.', { nativeId: 'answer', nativeTurnId: coords.turnId, channel: 'final', complete: true, textMode: 'replace' }],
  ]);
});

test('F322 Worker finalizes an exact own signature once without removing quoted or alternate signatures', async t => {
  const coords = { threadId, turnId: 'synthetic-turn' };
  const own = '[Fixture/GPT-X🐾]';
  const canonical = { roleId: 'member-1', name: 'Fixture', aliases: ['Fixture Display'], model: 'GPT-X' };
  for (const { name, texts, profile = canonical, outcome = 'completed', tail, removed } of [
    { name: 'composed body', texts: [`Progress.\n\n${own}`, `Done.\n\n${own}`], tail: own, removed: [0, 1] },
    { name: 'authorized alias', texts: ['Done.\n\n[Fixture Display/GPT-X🐾@member-1]'], tail: own, removed: [0] },
    { name: 'different cat', texts: ['Done.\n\n[Fixture/GPT-X🐾@foreign]'], tail: own, removed: [] },
    { name: 'different model', texts: ['Done.\n\n[Fixture/other🐾]'], tail: own, removed: [] },
    { name: 'quote', texts: [`Example:\n> ${own}`], tail: own, removed: [] },
    { name: 'fenced example', texts: [`Example:\n\`\`\`text\n${own}`], tail: own, removed: [] },
    { name: 'indented example', texts: [`Example:\n    ${own}`], tail: own, removed: [] },
    { name: 'bare list example', texts: [`Example:\n- ${own}`], tail: own, removed: [] },
    { name: 'closed nested fence', texts: [`- Example:\n  ~~~\n  ${own}\n  ~~~\n\n${own}`], tail: own, removed: [0] },
    { name: 'unsigned content', texts: ['Done.'], tail: own, removed: [] },
    { name: 'only a signature', texts: [own], tail: own, removed: [0] },
    { name: 'inherited bare signature', texts: [`Done.\n\n${own}`], profile: { ...canonical, model: '' }, tail: own, removed: [0] },
    { name: 'inherited no proven model', texts: [`Example: ${own}`], profile: { ...canonical, model: '' }, removed: [] },
    { name: 'failed terminal', texts: [`Draft.\n\n${own}`], outcome: 'failed', removed: [0] },
  ]) await t.test(name, async sub => {
    const turnFrames = texts.flatMap((text, index) => {
      const item = { id: 'message-' + index, type: 'agentMessage', text, phase: index + 1 === texts.length ? 'final_answer' : 'commentary' };
      return [
        { method: 'item/agentMessage/delta', params: { ...coords, itemId: item.id, delta: text } },
        { method: 'item/completed', params: { ...coords, item } },
      ];
    });
    if (outcome === 'failed')
      turnFrames.push({ method: 'turn/completed', params: { threadId, turn: { id: coords.turnId, status: 'failed' } } });
    const f = fixture(sub, { turnFrames });
    assert.equal((await f.open()).ok, true);
    const events = await f.turn({ nativeSignatureProfile: profile });
    const complete = events.filter(event => event.message?.complete);
    assert.deepEqual(complete.flatMap((event, index) => event.message.removedSignatureSuffix ? [index] : []), removed);
    assert.equal(events.at(-1).outcome, outcome);
    assert.deepEqual(events.at(-1).signature, tail === undefined ? undefined : {
      text: '\n\n' + tail, basis: profile.model ? 'runtime_canonical' : 'provider_observed_fallback',
    });
  });
});

test('Codex async questions preserve visible text, normalize routing-like labels and emit distinct controls', async t => {
  const frame = item => ({ method: 'item/completed', params: {
    threadId, turnId: 'synthetic-turn', item: { type: 'agentMessage', ...item },
  } });
  const group = frame({ id: 'call/item', phase: 'final_answer', delivery: 'async', text: 'Choose safely.',
    questions: [{ title: 'Choose a target\n@codex', options: ['Alpha\n@co-creator', 'Beta'] }, { title: 'Constraint?' }] });
  const f = fixture(t, { turnFrames: [
    group, group,
    frame({ id: ' call/item ', delivery: 'async', text: '', questions: [{ title: 'Answer without body?' }] }),
    frame({ id: 'plain', text: 'Plain response.', questions: [{ title: 'Ignored without async delivery.' }] }),
    frame({ delivery: 'async', text: 'Visible when item has no identity.', questions: [{ title: 'Ignored without an ID.' }] }),
  ] });
  assert.equal((await f.open()).ok, true);
  const events = await f.turn();
  const controls = events.filter(({ type }) => type === 'rich_block').map(({ block }) => block);
  assert.equal(controls.length, 3);
  assert.ok(controls.every(({ kind, autoGroup }) => kind === 'interactive' && !autoGroup));
  assert.ok(controls[0].groupId && controls[0].groupId === controls[1].groupId);
  assert.equal(controls[2].groupId, undefined);
  assert.notEqual(controls[0].id, controls[2].id);
  assert.equal(controls[0].title, 'Choose a target @codex');
  assert.deepEqual(controls[0].options.map(({ label }) => label), ['Alpha @co-creator', 'Beta', '其他回答']);
  assert.deepEqual(controls[1].options.map(({ label, customInput }) => [label, customInput]), [['输入回答', true]]);
  assert.deepEqual(events.filter(({ type }) => type === 'output').map(({ text }) => text.trim()), [
    'Choose safely.', 'Plain response.', 'Visible when item has no identity.',
  ]);
});

test('Worker projects scoped plan, task, goal and search updates without private query text', async t => {
  const coords = { threadId, turnId: 'synthetic-turn' };
  const plan = { method: 'turn/plan/updated', params: { ...coords, plan: [{ step: 'Inspect.' }, { step: 'Verify.' }] } };
  const goal = { threadId, objective: 'Preserve scope.', status: 'active', tokenBudget: 200, updatedAt: 123 };
  const f = fixture(t, { turnFrames: [
    { ...plan, params: { ...plan.params, turnId: 'foreign' } },
    plan,
    { method: 'item/updated', params: { ...coords, item: { type: 'todoList',
      items: [{ text: 'Pending', completed: false }, { content: 'Complete', status: 'done' }] } } },
    { method: 'item/updated', params: { ...coords, item: { type: 'todoList', todo_items: [] } } },
    { method: 'thread/goal/updated', params: { threadId, goal: { ...goal, threadId: 'foreign' } } },
    { method: 'thread/goal/updated', params: { threadId, goal } },
    { method: 'thread/goal/cleared', params: { threadId } },
    { method: 'item/completed', params: { ...coords, item: { type: 'webSearch', query: 'private origin' } } },
  ] });
  assert.equal((await f.open()).ok, true);
  const events = await f.turn();
  const plans = events.filter(({ type }) => type === 'semantic');
  assert.equal(plans.length, 1);
  assert.equal(plans[0].event.text, 'Inspect. · Verify.');
  assert.equal(plans[0].event.totalItems, 2);
  assert.deepEqual(events.filter(({ type }) => type === 'task_progress').map(({ tasks }) => tasks), [
    [{ id: 'task-0', subject: 'Pending', status: 'pending' }, { id: 'task-1', subject: 'Complete', status: 'completed' }],
    [],
  ]);
  assert.deepEqual(events.filter(({ type }) => type === 'native_goal_observed').map(({ observation }) => observation), [
    { state: 'updated', objective: goal.objective, status: goal.status, tokenBudget: goal.tokenBudget,
      runtimeSessionId: threadId, providerUpdatedAt: goal.updatedAt, source: 'codex_app_server' },
    { state: 'cleared', runtimeSessionId: threadId, source: 'codex_app_server' },
  ]);
  assert.deepEqual(events.filter(({ type }) => type === 'web_search'), [{ type: 'web_search' }]);
  assert.ok(!JSON.stringify(events).includes('private origin'));
});

test('MCP output keeps scoped image galleries and distinguishes interactive rejection from missing confirmation', async t => {
  const native = { sandbox: 'workspace-write', approvalPolicy: 'on-request' };
  const apps = { server: 'codex_apps', type: 'mcpToolCall', tool: 'github.update' };
  const withImage = { ...apps, id: 'gallery', status: 'inProgress' };
  const rejected = { ...apps, id: 'rejected', status: 'inProgress' };
  const unrelated = { ...apps, id: 'unrelated', tool: 'other.update' };
  const unknown = { ...apps, id: 'unknown' };
  const failure = 'user rejected MCP tool call';
  for (const interactive of [false, true]) await t.test(interactive ? 'interactive' : 'unavailable', async sub => {
    const f = fixture(sub, {
      config: { codex_apps: { enabled: true } },
      inventory: [{ name: 'codex_apps', runtimeStatus: 'connected', tools: { 'github.update': {}, 'other.update': {} } }],
      policyConfig: { sandbox_mode: native.sandbox, approval_policy: native.approvalPolicy },
      ...(interactive ? { requestInteraction: async () => assert.fail('No native owner request') } : {}),
      items: [
        ['item/started', withImage],
        ['item/completed', { ...withImage, status: 'completed', result: { content: [
          { type: 'text', text: 'preview' }, { type: 'image', mimeType: 'image/png', data: 'ZmFrZQ==' },
          { type: 'image', mimeType: 'application/octet-stream', data: 'discarded' }, { type: 'image', mimeType: 'image/png' },
        ] } }],
        ['item/started', rejected],
        ['item/completed', { ...rejected, status: 'failed', result: { Err: failure } }],
        ['item/started', unrelated],
        ['item/completed', { ...unrelated, status: 'failed', result: { Err: failure } }],
        ['item/started', unknown],
        ['item/completed', { ...unknown, status: 'pending' }],
      ],
    });
    assert.equal((await f.open([{ name: 'codex_apps', toolNames: ['github.update', 'other.update'] }], native)).ok, true);
    const events = await f.turn();
    const results = events.filter(({ type }) => type === 'tool_result');
    assert.equal(results[0].output, 'preview');
    assert.equal(results[1].errorCode, interactive ? 'user_rejected' : 'confirmation_unavailable');
    assert.equal(results[2].errorCode, undefined);
    assert.equal(results[2].output, failure);
    assert.equal(results[3].status, 'unknown');
    const gallery = events.find(({ type }) => type === 'rich_block').block;
    assert.equal(gallery.kind, 'media_gallery');
    assert.deepEqual(gallery.items.map(({ url }) => url), ['data:image/png;base64,ZmFrZQ==']);
  });
});

test('an authorized ordinary thread preserves native shell, write and upstream approval policy', async t => {
  const shell = { id: 'shell-id', type: 'commandExecution', command: 'Write-Output fixture', cwd, status: 'inProgress' };
  const edit = { id: 'edit-id', type: 'fileChange', changes: [{ path: 'fixture.txt', kind: { type: 'add' } }], status: 'inProgress' };
  const approval = { id: 71, method: 'item/commandExecution/requestApproval', params: { threadId, turnId: 'synthetic-turn' } };
  const f = fixture(t, {
    policyConfig: { sandbox_mode: 'danger-full-access', approval_policy: 'on-request' },
    items: [['item/started', shell], ['item/completed', { ...shell, status: 'completed', aggregatedOutput: 'fixture' }],
      ['item/started', edit], ['item/completed', { ...edit, status: 'completed' }]],
    serverRequests: [approval],
  });
  assert.equal((await f.open(policy, { sandbox: 'danger-full-access', approvalPolicy: 'on-request' })).ok, true);
  assert.deepEqual(f.requests.find(r => r.method === 'thread/resume').params.approvalsReviewer, 'auto_review');
  assert.deepEqual(f.requests.find(r => r.method === 'thread/resume').params.sandbox, 'danger-full-access');
  assert.deepEqual(f.requests.find(r => r.method === 'thread/resume').params.approvalPolicy, 'on-request');
  assert.deepEqual(await f.turn(), [
    { type: 'native_bound', nativeSessionId: threadId },
    mcpStatus,
    { type: 'tool_call', callId: shell.id, name: 'Bash', input: { command: shell.command, cwd } },
    { type: 'tool_result', callId: shell.id, status: 'ok', output: 'fixture' },
    { type: 'tool_call', callId: edit.id, name: 'Edit', input: { paths: ['fixture.txt'] } },
    { type: 'tool_result', callId: edit.id, status: 'ok' },
    { type: 'done', outcome: 'completed' },
  ]);
  assert.deepEqual(f.requests.find(r => r.id === approval.id).result, { decision: 'decline' });
});

test('ordinary launch rejects a mismatch before thread start or resume', async t => {
  const f = fixture(t, { policyConfig: { sandbox_mode: 'read-only', approval_policy: 'never' } });
  assert.equal((await f.open(policy, { sandbox: 'danger-full-access', approvalPolicy: 'on-request' })).ok, false);
  assert.equal(f.requests.some(request => request.method.startsWith('thread/')), false);
});

for (const [name, inventory] of [
  ['missing original tool', [{ ...ready, tools: { list_threads: {} } }]],
  ['extra tool', [{ ...ready, tools: { ...ready.tools, unapproved: {} } }]],
  ['unlisted active namespace', [ready, { name: 'unapproved', runtimeStatus: 'connected', tools: {} }]],
  ['unproven startup', [{ ...ready, runtimeStatus: 'starting' }]],
]) test('does not send a model prompt or open a replacement on ' + name, async t => {
  const f = fixture(t, { inventory });
  assert.equal((await f.open()).ok, true);
  assert.deepEqual(await f.turn(), [{ type: 'done', outcome: 'failed', errorCode: 'codex_mcp_inventory_mismatch' }]);
  assert.equal(f.requests.some(r => r.method === 'turn/start' || r.method === 'thread/start'), false);
});

for (const [name, config, mcpPolicy] of [
  ['foreign enabled server', { ...configured, foreign: { enabled: true } }, policy],
  ['permission drift', { ...configured, 'cat-cafe-collab': { enabled: true, default_tools_approval_mode: 'auto' } }, policy],
  ['no explicit Host plan', configured, null],
]) test('rejects configuration before any thread RPC: ' + name, async t => {
  const f = fixture(t, { config });
  assert.equal((await f.open(mcpPolicy)).ok, false);
  assert.equal(f.requests.some(r => r.method.startsWith('thread/')), false);
});

test('malformed plan fails before using the process grant', async t => {
  const f = fixture(t);
  assert.equal((await f.open([policy[0], policy[0]])).ok, false);
  assert.deepEqual(f.opened, []);
});

test('an empty MCP configuration and no policy preserve the existing path', async t => {
  const f = fixture(t, { config: {} });
  assert.equal((await f.open(null)).ok, true);
  assert.equal((await f.turn()).at(-1).outcome, 'completed');
  assert.equal(f.requests.some(r => r.method === 'mcpServerStatus/list'), false);
});

test('a Stop while checking MCP does not send a model turn once inventory returns', async t => {
  const f = fixture(t, { holdInventory: true });
  assert.equal((await f.open()).ok, true);
  const response = f.turn();
  await f.inventoryRequested.promise;
  assert.deepEqual(await f.cancel(), { ok: true });
  f.inventoryResponse.resolve(undefined);
  assert.deepEqual(await response, [{ type: 'done', outcome: 'cancelled' }]);
  assert.equal(f.requests.some(r => r.method === 'turn/start'), false);
});

test('surfaces the admitted MCP call and its exact completion, without forwarding unrelated events', async t => {
  const item = { id: 'call-visible', type: 'mcpToolCall', status: 'inProgress',
    server: 'cat-cafe-collab', tool: 'get_message', arguments: { id: 'private-message' } };
  const complete = { ...item, status: 'completed', result: { content: [{ type: 'text', text: 'private read' }] } };
  const f = fixture(t, { items: [
    ['item/started', { ...item, server: 'foreign' }],
    ['item/started', item], ['item/started', item],
    ['item/completed', complete], ['item/completed', complete],
  ] });
  assert.equal((await f.open()).ok, true);
  assert.deepEqual(await f.turn(), [
    { type: 'native_bound', nativeSessionId: threadId },
    mcpStatus,
    { type: 'tool_call', callId: item.id, name: 'mcp:cat-cafe-collab/get_message', input: item.arguments },
    { type: 'tool_result', callId: item.id, status: 'ok', output: 'private read' },
    { type: 'done', outcome: 'completed' },
  ]);
});

test('an admitted empty native metadata namespace may be absent or disabled without skipping required MCP', async t => {
  const native = { sandbox: 'danger-full-access', approvalPolicy: 'on-request' };
  const accountReply = { userId: 'fixture', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'workspace' } };
  const stub = {
    name: 'codex_app',
    toolInventorySha256: createHash('sha256').update('[]').digest('hex'),
    optionalEmpty: true,
  };
  for (const inventory of [
    [ready],
    [ready, { name: stub.name, runtimeStatus: 'disabled', tools: {} }],
    [ready, { name: stub.name, runtimeStatus: null, tools: {} }],
  ]) {
    const f = fixture(t, { accountReply, authorizeAccount: async () => true, inventory });
    assert.ok((await f.open([...policy,stub],native)).ok);
    assert.equal((await f.turn()).at(-1).outcome,'completed');
  }
  for (const inventory of [
    [{ ...ready, runtimeStatus: 'failed', tools: {} }],
    [ready, { name: stub.name, runtimeStatus: 'connected', tools: { unapproved: {} } }],
  ]) {
    const f = fixture(t, { accountReply, authorizeAccount: async () => true, inventory });
    assert.ok((await f.open([...policy,stub],native)).ok);
    assert.equal((await f.turn()).at(-1).errorCode,'codex_mcp_inventory_mismatch');
    assert.ok(!f.requests.some(request => request.method === 'turn/start'));
  }
});
test('native Apps caching permits a cold turn only with the same complete approved inventory', async t => {
  const native = { sandbox: 'danger-full-access', approvalPolicy: 'on-request' };
  const accountReply = { userId: 'fixture', account: { type: 'chatgpt' }, workspaceRouting: { chatgptAccountId: 'workspace' } };
  const apps = { name:'codex_apps',runtimeStatus:'starting',tools:{read_provider_data:{}} };
  const declaration = {
    name:apps.name,
    toolInventorySha256:createHash('sha256').update(JSON.stringify(['read_provider_data'])).digest('hex'),
    allowStartingCached:true,
  };
  const withInventory = inventory => fixture(t,{accountReply,authorizeAccount:async()=>true,inventory});
  const accepted = withInventory([ready,apps]);
  assert.ok((await accepted.open([...policy,declaration],native)).ok);
  assert.equal((await accepted.turn()).at(-1).outcome,'completed');
  for (const inventory of [
    [{ ...ready,runtimeStatus:'starting' },apps],
    [ready,{ ...apps,tools:{ ...apps.tools,extra:{} } }],
    [ready,{ ...apps,toolsError:'official cached source failed' }],
    [ready,{ ...apps,runtimeStatus:'failed' }],
  ]) {
    const denied = withInventory(inventory);
    assert.ok((await denied.open([...policy,declaration],native)).ok);
    assert.equal((await denied.turn()).at(-1).errorCode,'codex_mcp_inventory_mismatch');
    assert.ok(!denied.requests.some(request=>request.method==='turn/start'));
  }
});
test('ordinary empty MCP authority must be explicit and observed before any model turn', async t => {
  const native = { sandbox:'danger-full-access', approvalPolicy:'on-request' };
  const accountReply = { userId:'fixture',account:{type:'chatgpt'},workspaceRouting:{chatgptAccountId:'workspace'} };
  const scoped = inventory => fixture(t,{accountReply,authorizeAccount:async()=>true,inventory});
  const empty = scoped([{name:'disabled-fixture',runtimeStatus:'disabled',tools:{}}]);
  assert.equal((await empty.open([],native)).ok,true);
  assert.equal((await empty.turn()).at(-1).outcome,'completed');
  assert.ok(empty.requests.some(request=>request.method==='mcpServerStatus/list'&&request.params.threadId===threadId));

  const foreign = scoped([{name:'unapproved',runtimeStatus:'connected',tools:{}}]);
  assert.equal((await foreign.open([],native)).ok,true);
  assert.equal((await foreign.turn()).at(-1).errorCode,'codex_mcp_inventory_mismatch');
  assert.ok(!foreign.requests.some(request=>request.method==='turn/start'));

  const incomplete = scoped(null);
  assert.equal((await incomplete.open([],native)).ok,true);
  assert.equal((await incomplete.turn()).at(-1).errorCode,'codex_mcp_inventory_mismatch');
  assert.ok(!incomplete.requests.some(request=>request.method==='turn/start'));

  const missing = scoped([]);
  assert.equal((await missing.open(null,native)).ok,false);
  assert.deepEqual(missing.opened,[]);
});

test('ordinary Worker binds only the signed legacy Node REPL inventory before sending a turn', async t => {
  const definition = { name: 'node_repl', commandAndArgsOnly: false, verifiedDesktopNodeRepl: true };
  const nativeMcp = { legacy: true, definitions: [definition] };
  const config = { ...configured, node_repl: { enabled: true } };
  const tools = { js: {}, js_add_node_module_dir: {}, js_reset: {}, turn_ended: {} };
  const repl = { name: 'node_repl', runtimeStatus: 'connected', tools };
  const accepted = fixture(t, { config, inventory: [ready, repl] });
  assert.equal((await accepted.open(policy, undefined, undefined, nativeMcp)).ok, true);
  assert.equal((await accepted.turn()).at(-1).outcome, 'completed');
  const extra = fixture(t, { config, inventory: [ready, { ...repl, tools: { ...tools, unknown: {} } }] });
  assert.equal((await extra.open(policy, undefined, undefined, nativeMcp)).ok, true);
  assert.equal((await extra.turn()).at(-1).outcome, 'failed');
  assert.equal(extra.requests.some(({ method }) => method === 'turn/start'), false);
  const spoof = fixture(t, { config });
  assert.equal((await spoof.open(policy, undefined, undefined, {
    legacy: true, definitions: [{ ...definition, verifiedDesktopNodeRepl: false }],
  })).ok, false);
  assert.deepEqual(spoof.opened, []);
});
