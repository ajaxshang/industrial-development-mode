import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  apply,
  boundaryDenial,
  extractPatchPaths,
  extractShellWriteTargets,
  isMutatingCall,
  matchesPattern,
  resolveCandidatePath
} from '../index.js';

const WORKSPACE = 'D:\\workspace\\PieNaviWithZMQ';

function makeApprovedState(overrides = {}) {
  return {
    mode: 'enforced',
    approved: true,
    draftVersion: 1,
    approvedVersion: 1,
    seenMessageKeys: new Set(),
    proposalBaselineKeys: new Set(),
    consumedRevocations: new Set(),
    draft: {
      goal: '队列支持取消',
      allowedPaths: ['src/queue/**', 'src/test/**'],
      forbiddenPaths: ['src/queue/secret/**', 'build.gradle'],
      acceptanceCriteria: ['单测通过'],
      assumptions: [],
      risks: []
    },
    ...overrides
  };
}

test('1. apply_patch 补丁路径解析（含新增、更新、移动、删除与 unified diff）', () => {
  const patch = [
    '*** Begin Patch',
    '*** Add File: src/queue/Cancel.java',
    '+class Cancel {}',
    '*** Update File: src/queue/Queue.java',
    '*** Move to: src/core/QueueMoved.java',
    '@@ -1 +1 @@',
    '-a',
    '+b',
    '*** Delete File: build.gradle',
    '*** End Patch'
  ].join('\n');

  const paths = extractPatchPaths(patch);
  assert.deepEqual(paths, [
    'src/queue/Cancel.java',
    'src/queue/Queue.java',
    'src/core/QueueMoved.java',
    'build.gradle'
  ]);
});

test('2. apply_patch 在 enforced 模式下拦截越界、禁止路径以及空补丁', () => {
  const state = makeApprovedState();
  const agent = { id: 's1' };

  // 合法修改
  assert.equal(
    boundaryDenial({
      agent,
      name: 'apply_patch',
      arguments: { input: '*** Begin Patch\n*** Update File: src/queue/Task.java\n@@ -1 +1 @@\n-a\n+b\n*** End Patch' }
    }, state, WORKSPACE),
    undefined
  );

  // 命中 forbiddenPaths（即使它在 allowedPaths 子目录下）
  const forbiddenDeny = boundaryDenial({
    agent,
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Update File: src/queue/secret/Key.java\n*** End Patch' }
  }, state, WORKSPACE);
  assert.ok(forbiddenDeny?.reason.includes('禁止路径'));

  // Move to 逃出 allowedPaths
  const moveDeny = boundaryDenial({
    agent,
    name: 'apply_patch',
    arguments: { input: '*** Begin Patch\n*** Update File: src/queue/Task.java\n*** Move to: src/other/Task.java\n*** End Patch' }
  }, state, WORKSPACE);
  assert.ok(moveDeny?.reason.includes('范围之外'));

  // 无法解析路径的异常 apply_patch 必须拒绝，不能放行
  const emptyDeny = boundaryDenial({
    agent,
    name: 'apply_patch',
    arguments: { input: 'invalid patch without headers' }
  }, state, WORKSPACE);
  assert.ok(emptyDeny?.reason.includes('未能解析'));
});

test('3. 绝对路径 / 相对路径对齐与 .. 路径穿越防护', () => {
  const state = makeApprovedState();
  const agent = { id: 's1' };

  // 工作区内的绝对路径应正确匹配相对 allowedPaths（含大小写盘符）
  assert.equal(resolveCandidatePath('d:\\workspace\\PieNaviWithZMQ\\src\\queue\\A.java', WORKSPACE), 'src/queue/A.java');
  assert.equal(
    boundaryDenial({
      agent,
      name: 'edit',
      arguments: { file_path: 'd:\\workspace\\PieNaviWithZMQ\\src\\queue\\A.java' }
    }, state, WORKSPACE),
    undefined
  );

  // .. 路径穿越到 build.gradle（命中 forbiddenPaths）
  const traversalForbidden = boundaryDenial({
    agent,
    name: 'write',
    arguments: { file_path: 'src/queue/../../build.gradle' }
  }, state, WORKSPACE);
  assert.ok(traversalForbidden?.reason.includes('禁止路径'));

  // .. 路径穿越到工作区外
  const traversalOutside = boundaryDenial({
    agent,
    name: 'write',
    arguments: { file_path: '../../../Windows/win.ini' }
  }, state, WORKSPACE);
  assert.ok(traversalOutside?.reason.includes('范围之外'));

  // 绝对路径在工作区外
  const externalAbs = boundaryDenial({
    agent,
    name: 'write',
    arguments: { file_path: 'C:\\temp\\evil.txt' }
  }, state, WORKSPACE);
  assert.ok(externalAbs?.reason.includes('范围之外'));

  // 目录尾部斜杠与 glob 匹配
  assert.equal(matchesPattern('src/queue/sub/a.java', 'src/queue/', WORKSPACE), true);
  assert.equal(matchesPattern('src/queue/a.java', 'src/queue/*', WORKSPACE), true);
  assert.equal(matchesPattern('src/queue/sub/a.java', 'src/queue/*', WORKSPACE), false);
});

test('4. str_replace_editor 区分只读 view 与写操作，且覆盖 bash', () => {
  assert.equal(isMutatingCall({ name: 'str_replace_editor', arguments: { command: 'view', path: 'build.gradle' } }), false);
  assert.equal(isMutatingCall({ name: 'str_replace_editor', arguments: { command: 'str_replace', path: 'build.gradle' } }), true);
  assert.equal(isMutatingCall({ name: 'bash', arguments: { command: 'ls' } }), true);

  const state = makeApprovedState();
  const agent = { id: 's1' };
  // view 不拦截
  assert.equal(
    boundaryDenial({ agent, name: 'str_replace_editor', arguments: { command: 'view', path: 'build.gradle' } }, state, WORKSPACE),
    undefined
  );
  // str_replace 改禁止文件被拦截
  const deny = boundaryDenial({
    agent,
    name: 'str_replace_editor',
    arguments: { command: 'str_replace', path: 'build.gradle' }
  }, state, WORKSPACE);
  assert.ok(deny?.reason.includes('禁止路径'));
});

test('5. Shell 命令：仓库根目录跑测试不误杀，但重定向/删除越界文件会被拦截', () => {
  const state = makeApprovedState();
  const agent = { id: 's1' };

  // 仓库根目录执行构建/测试，应放行
  assert.equal(
    boundaryDenial({
      agent,
      name: 'pwsh',
      arguments: { cwd: WORKSPACE, command: './gradlew test' }
    }, state, WORKSPACE),
    undefined
  );

  // 工作目录指向工作区外，拒绝
  const outsideCwd = boundaryDenial({
    agent,
    name: 'pwsh',
    arguments: { cwd: 'C:\\Users\\PC', command: 'dir' }
  }, state, WORKSPACE);
  assert.ok(outsideCwd?.reason.includes('工作区外'));

  // 工作目录指向禁止目录，拒绝
  const forbiddenCwd = boundaryDenial({
    agent,
    name: 'pwsh',
    arguments: { cwd: 'src/queue/secret', command: 'dir' }
  }, state, WORKSPACE);
  assert.ok(forbiddenCwd?.reason.includes('禁止路径'));

  // 命令里显式重定向修改禁止文件，拒绝
  const targets = extractShellWriteTargets('echo "x" > build.gradle');
  assert.deepEqual(targets, ['build.gradle']);
  const redirectDeny = boundaryDenial({
    agent,
    name: 'pwsh',
    arguments: { cwd: WORKSPACE, command: 'echo "x" > build.gradle' }
  }, state, WORKSPACE);
  assert.ok(redirectDeny?.reason.includes('禁止路径'));

  // 命令里显式删除契约外文件，拒绝
  const rmDeny = boundaryDenial({
    agent,
    name: 'bash',
    arguments: { cwd: WORKSPACE, command: 'rm -f src/other/Foo.java' }
  }, state, WORKSPACE);
  assert.ok(rmDeny?.reason.includes('范围之外'));
});

const proposal = {
  action: 'propose',
  contract: {
    goal: '测试原生审批',
    allowedPaths: ['src/queue/**'],
    forbiddenPaths: ['build.gradle'],
    acceptanceCriteria: ['回归通过'],
    assumptions: ['继续使用已有队列'],
    risks: ['取消可能并发']
  }
};
const agent = { id: 's1', session: {} };
const otherAgent = { id: 's2', session: {} };

function mockPersistence(t, initial) {
  // 保留真实的 JSON 编解码与重载行为，不在测试中创建文件。
  const storagePath = path.join(process.cwd(), 'memory', 'unused-test-state.json');
  const tmpPath = `${storagePath}.${process.pid}.tmp`;
  let persisted = initial === undefined ? undefined : JSON.stringify(initial);
  let temporary;
  t.mock.method(fs, 'existsSync', (file) => file === storagePath && persisted !== undefined);
  t.mock.method(fs, 'readFileSync', () => persisted);
  t.mock.method(fs, 'mkdirSync', () => {});
  t.mock.method(fs, 'writeFileSync', (file, value) => { if (file === tmpPath) temporary = value; });
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (from === tmpPath && to === storagePath) persisted = temporary;
  });
  return storagePath;
}

function mount(storagePath, ask) {
  let tool, guard, api;
  const handlers = new Map();
  const sessionEvents = [];
  agent.session = {
    seq: 0,
    readEvents: async () => sessionEvents
  };
  const ctx = {
    systemPrompt: { section: () => () => {} },
    tools: {
      register: (value) => { tool = value; return () => {}; },
      guard: (fn) => { guard = fn; return () => {}; }
    },
    on: (event, fn) => { handlers.set(event, fn); return () => handlers.delete(event); },
    inject: (_deps, cb) => cb({
      effect: (fn) => fn(),
      webServer: { register: (route) => { api = route.handler; return () => {}; } }
    }),
    get: (name) => {
      if (name === 'workingDirectory') return { get: () => WORKSPACE };
      // 默认权限预设是 approval: never，旧实现依赖的 approval.request 会直接拒绝。
      if (name === 'approval') return { request: async () => 'rejected' };
      if (name === 'userQuestions' && ask) return { ask };
    }
  };
  const dispose = apply(ctx, { storagePath });
  return {
    propose: (exec = {}, value = proposal) => tool.execute(value, { agent, callId: 'call-1', ...exec }),
    requestApproval: (exec = {}) => tool.execute({ action: 'request_approval' }, { agent, callId: 'call-2', ...exec }),
    print(text) {
      sessionEvents.push({
        type: 'assistant/message',
        seq: sessionEvents.length,
        data: { message: { role: 'assistant', content: [{ type: 'text', text }] } }
      });
      agent.session.seq = sessionEvents.length;
    },
    status: (target = agent) => tool.execute({ action: 'status' }, { agent: target }),
    deny: (file_path = 'src/queue/A.java', target = agent) => guard({ agent: target, name: 'edit', arguments: { file_path } }),
    chat: (messages) => handlers.get('agent/pre-step')({ agent, messages }, async () => ({ kind: 'continue' })),
    disposeAgent: () => handlers.get('agent/disposed')({ agent }),
    async setMode(mode) {
      let response;
      await api((async function* () { yield JSON.stringify({ action: 'set', sessionId: agent.id, mode }); })(), {
        writeHead: () => {}, end: (value) => { response = JSON.parse(value); }
      });
      return response.mode;
    },
    dispose
  };
}

function captureQuestions() {
  const questions = [];
  const ask = (input) => new Promise((resolve) => questions.push({ ...input, resolve }));
  return { questions, ask };
}

const settle = () => new Promise((resolve) => setImmediate(resolve));

test('先输出完整契约再弹出确认；确认后开放本会话本版本内的路径', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  assert.equal(questions.length, 0);
  assert.equal(proposed.status, 'proposed');
  assert.equal(proposed.approval, 'required');
  assert.ok(proposed.contractText.includes('工业化开发契约'));
  assert.ok(proposed.nextAction.includes('request_approval'));
  assert.equal((await plugin.status()).approval, 'required');
  assert.ok(plugin.deny()?.reason.includes('尚未批准'));

  // 会话里还没有输出契约时，不能弹出确认卡片
  const tooEarly = await plugin.requestApproval();
  assert.equal(tooEarly.ok, false);
  assert.ok(tooEarly.error.includes('先在会话中'));
  assert.equal(questions.length, 0);
  assert.equal((await plugin.status()).approval, 'required');
  assert.ok(plugin.deny());

  plugin.print(proposed.contractText);
  const resultPromise = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);
  const request = questions[0];
  assert.equal(request.agent, agent);
  assert.equal(request.questions.length, 1);
  const question = request.questions[0];
  assert.equal(question.id, 'industrial-contract');
  assert.equal(question.intent.kind, 'approval');
  assert.equal(question.intent.approve, '允许一次');
  assert.equal(question.intent.reject, '拒绝');
  assert.deepEqual(question.options.map((option) => option.label), ['允许一次', '拒绝']);
  assert.equal(question.intent.subject.name, '工业化开发模式');
  assert.ok(question.question.includes('上方已输出'));
  for (const label of ['工业化开发契约', 'v1', 'enforced', '工作区', '测试原生审批', 'src/queue/**', 'build.gradle', '回归通过', '继续使用已有队列', '取消可能并发', '状态：等待用户确认']) {
    assert.ok(question.detail.includes(label), label);
  }
  assert.equal((await plugin.status()).approval, 'waiting-for-user');
  assert.ok(plugin.deny()?.reason.includes('原生确认卡片'));
  await plugin.chat([
    { id: 'm1', role: 'assistant', content: '批准工业化契约' },
    { id: 'm2', role: 'user', content: '批准工业化契约' }
  ]);
  assert.equal((await plugin.status()).approvedVersion, 0);
  request.resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  const result = await resultPromise;
  assert.equal(result.approval, 'approved');
  assert.equal(result.status, 'approved');
  assert.equal((await plugin.status()).approvedVersion, 1);
  assert.equal(plugin.deny(), undefined);
  assert.ok(plugin.deny('build.gradle')?.reason.includes('禁止路径'));
  assert.ok(plugin.deny('src/core/A.java')?.reason.includes('允许范围之外'));
  assert.ok(plugin.deny(undefined, otherAgent)?.reason.includes('先生成开发契约'));
  await plugin.chat([{ id: 'm3', role: 'user', content: '撤销工业化契约' }]);
  assert.equal((await plugin.status()).approval, 'revoked');
  assert.ok(plugin.deny());
  const revokedRetry = await plugin.requestApproval();
  assert.equal(revokedRetry.ok, false);
  assert.equal(questions.length, 1);
});

test('拒绝、取消、无交互服务、异常和意外结果一律不授权', async (t) => {
  const storagePath = mockPersistence(t);
  for (const [ask, expected] of [
    [async () => ({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] }), 'rejected'],
    [async () => ({ answers: [] }), 'rejected'],
    [async () => ({ answers: [{ id: 'industrial-contract', selected: ['允许一次'], custom: '改范围' }] }), 'rejected'],
    [async () => ({ answers: [{ id: 'another-question', selected: ['允许一次'] }] }), 'rejected'],
    [async () => 'approved', 'rejected'],
    [async () => { const error = new Error('问答已取消'); error.code = 'ASK_ABORTED'; throw error; }, 'cancelled'],
    [async () => { const error = new Error('问答已取消'); error.code = 'ASK_CANCELLED'; throw error; }, 'cancelled'],
    [undefined, 'unavailable'],
    [async () => { throw new Error('宿主问答未能完成'); }, 'unavailable'],
    [async () => { const error = new Error('没有交互界面'); error.code = 'NO_PROVIDER'; throw error; }, 'unavailable']
  ]) {
    const plugin = mount(storagePath, ask);
    const proposed = await plugin.propose();
    plugin.print(proposed.contractText);
    const result = await plugin.requestApproval();
    assert.equal(result.approval, expected);
    assert.equal(result.status, 'proposed');
    assert.equal((await plugin.status()).approvedVersion, 0);
    assert.ok(plugin.deny());
    await plugin.chat([{ id: 'replay', role: 'user', content: '批准工业化契约' }]);
    assert.ok(plugin.deny());
    plugin.dispose();
  }
});

test('重提和中止会撤回旧卡，旧版本输出不能批准新版本', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const first = await plugin.propose();
  plugin.print(first.contractText);
  const initial = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);

  const signal = new AbortController();
  const second = await plugin.propose({ callId: 'call-2' }, {
    ...proposal, contract: { ...proposal.contract, goal: '新范围' }
  });
  assert.equal(questions[0].signal.aborted, true);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  const previous = await initial;
  assert.equal(previous.approval, 'superseded');
  assert.equal(previous.contract.goal, '测试原生审批');
  assert.equal((await plugin.status()).version, 2);
  assert.ok(plugin.deny());

  const stale = await plugin.requestApproval();
  assert.equal(stale.ok, false);
  assert.equal(questions.length, 1);

  plugin.print(second.contractText);
  const replacement = plugin.requestApproval({ callId: 'call-3', signal: signal.signal });
  await settle();
  assert.equal(questions.length, 2);
  assert.equal(questions[1].signal.aborted, false);
  signal.abort();
  assert.equal(questions[1].signal.aborted, true);
  questions[1].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await replacement).approval, 'cancelled');
  assert.ok(plugin.deny());
});

test('切换模式或会话释放会撤回旧卡，建议和关闭模式不发起审批', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const first = await plugin.propose();
  plugin.print(first.contractText);
  const pending = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);
  assert.equal(await plugin.setMode('advisory'), 'advisory');
  assert.equal(questions[0].signal.aborted, true);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await pending).approval, 'cancelled');
  const advisory = await plugin.propose();
  assert.equal(advisory.approval, 'not-requested');
  const advisoryRequest = await plugin.requestApproval();
  assert.equal(advisoryRequest.approval, 'not-requested');
  assert.equal(plugin.deny(), undefined);
  assert.equal(await plugin.setMode('off'), 'off');
  assert.equal((await plugin.propose()).approval, 'not-requested');
  assert.equal(questions.length, 1);
  assert.equal(await plugin.setMode('enforced'), 'enforced');
  assert.ok(plugin.deny());
  const nextProposal = await plugin.propose();
  plugin.print(nextProposal.contractText);
  const next = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 2);
  plugin.disposeAgent();
  assert.equal(questions[1].signal.aborted, true);
  questions[1].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await next).approval, 'cancelled');
  assert.ok(plugin.deny());
});

test('持久化只恢复版本匹配的已批准契约，重启后保持会话模式', async (t) => {
  const storagePath = mockPersistence(t, {
    sessions: { s2: { mode: 'enforced', draft: proposal.contract, approved: true, draftVersion: 2, approvedVersion: 1 } }
  });
  const first = mount(storagePath, async () => ({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] }));
  const proposed = await first.propose();
  first.print(proposed.contractText);
  assert.equal((await first.requestApproval()).approval, 'approved');
  first.dispose();

  const second = mount(storagePath);
  assert.equal((await second.status()).approvedVersion, 1);
  assert.equal(second.deny(), undefined);
  assert.ok(second.deny('build.gradle')?.reason.includes('禁止路径'));
  assert.equal((await second.status(otherAgent)).approvedVersion, 0);
  assert.ok(second.deny(undefined, otherAgent));
  assert.equal(await second.setMode('advisory'), 'advisory');
  second.dispose();

  const third = mount(storagePath);
  assert.equal((await third.status()).mode, 'advisory');
  assert.equal(await third.setMode('enforced'), 'enforced');
  assert.ok(third.deny());
});
