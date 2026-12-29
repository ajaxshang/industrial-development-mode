import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  apply,
  boundaryDenial,
  extractPatchPaths,
  extractShellWriteTargets,
  isMutatingCall,
  matchesPattern,
  resolveCandidatePath
} from '../../adapters/harness/index.js';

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

function mount(storagePath, ask, masks = new Map()) {
  let tool, guard, api, prompt;
  const handlers = new Map();
  const sessionEvents = [];
  const injected = [];
  const cleanups = new Set();
  let lookupAvailable = true;
  const liveAgents = new Map([[agent.id, agent], [otherAgent.id, otherAgent]]);
  function attachScope(target) {
    target.ctx = { tools: { restrict({ deny }) {
      assert.equal(masks.has(target.id), false);
      masks.set(target.id, new Set(deny));
      return () => { masks.delete(target.id); };
    } } };
  }
  for (const target of liveAgents.values()) attachScope(target);
  agent.session = {
    id: agent.id,
    seq: 0,
    readEvents: async () => sessionEvents
  };
  agent.inject = (message) => {
    injected.push(message);
  };
  const ctx = {
    effect(fn) {
      const cleanup = fn();
      const dispose = () => { if (cleanups.delete(dispose)) cleanup(); };
      cleanups.add(dispose);
      return dispose;
    },
    systemPrompt: { section: ({ text }) => { prompt = text; return () => { prompt = undefined; }; } },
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
      if (name === 'agents') return {
        get: (id) => lookupAvailable ? liveAgents.get(id) : undefined,
        list: () => [...liveAgents.values()]
      };
      // 默认权限预设是 approval: never，旧实现依赖的 approval.request 会直接拒绝。
      if (name === 'approval') return { request: async () => 'rejected' };
      if (name === 'userQuestions' && ask) return { ask };
    }
  };
  const dispose = apply(ctx, { storagePath });
  return {
    propose: (exec = {}, value = proposal) => tool.execute(value, { agent, callId: 'call-1', ...exec }),
    requestApproval: (exec = {}) => tool.execute({ action: 'request_approval' }, { agent, callId: 'call-2', ...exec }),
    print(text, { type = 'text', interrupted = false, visible = true, turn = 1, reason, content, surfaceOp = 'append' } = {}) {
      sessionEvents.push({
        type: 'assistant/message',
        seq: sessionEvents.length,
        surfaceOp,
        data: {
          turn,
          ...(interrupted ? { interrupted: true } : {}),
          ...(reason ? { stream: [{ type: 'chunk', chunk: { type: 'finish', reason: { kind: reason } } }] } : {}),
          message: { role: 'assistant', content: content ?? [{ type, text }] }
        }
      });
      agent.session.surface ??= { nodes: [] };
      if (visible) agent.session.surface.nodes.push(sessionEvents.length - 1);
      agent.session.seq = sessionEvents.length;
    },
    status: (target = agent) => tool.execute({ action: 'status' }, { agent: target }),
    shell: (command) => guard({ agent, name: 'pwsh', arguments: { command } }),
    deny: (file_path = 'src/queue/A.java', target = agent) => guard({ agent: target, name: 'edit', arguments: { file_path } }),
    prompt: (target = agent) => prompt?.({ session: { id: target.id }, agent: target }),
    hasTool: (target = agent) => Boolean(tool && !masks.get(target.id)?.has(tool.name)),
    setLookupAvailable(value) { lookupAvailable = value; },
    // Cordis 卸载时回收已登记的 effect，不主动调用 apply 的返回值。
    unloadEffects() { for (const cleanup of cleanups) cleanup(); },
    startAgent(target) {
      attachScope(target);
      liveAgents.set(target.id, target);
      handlers.get('agent/created')({ agent: target });
    },
    deferEvents() {
      const read = Promise.withResolvers();
      agent.session.readEvents = () => read.promise;
      return () => {
        agent.session.readEvents = async () => sessionEvents;
        read.resolve(sessionEvents);
      };
    },
    chat: (messages, turn = 1) => handlers.get('agent/pre-step')({ agent, messages, turn }, async () => ({ kind: 'continue' })),
    turnStopping: ({ turn = 1, signal = new AbortController().signal } = {}) => handlers.get('agent/turn-stopping')({ agent, turn, signal }),
    injected,
    disposeAgent(target = agent) {
      liveAgents.delete(target.id);
      handlers.get('agent/disposed')({ agent: target });
    },
    async setMode(mode, target = agent) {
      let response;
      await api((async function* () { yield JSON.stringify({ action: 'set', sessionId: target.id, mode }); })(), {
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

test('纯打包不生成契约或问答，失败后修改项目仍需批准', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  assert.equal(plugin.shell('./gradlew :map:assembleRelease'), undefined);
  assert.match(plugin.prompt(), /do not propose a contract for/i);
  plugin.print('组件打包完成。');
  await plugin.turnStopping();
  assert.equal(questions.length, 0);
  assert.equal((await plugin.status()).status, 'missing');
  assert.ok(plugin.deny('build.gradle'));
  assert.ok(plugin.shell('Set-Content version.txt 2; ./gradlew build'));
  await plugin.propose();
  assert.equal(plugin.shell('./hvigorw assembleHap'), undefined);
  assert.ok(plugin.deny());
  assert.equal((await plugin.status()).approval, 'required');
  plugin.dispose();
});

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

  // 会话里还没有输出契约时，不能发起问答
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
  assert.equal(request.wait, undefined);
  assert.equal(request.timeoutMs, undefined);
  assert.equal(question.intent, undefined);
  assert.equal(question.multiSelect, false);
  assert.deepEqual(question.options.map((option) => option.label), ['拒绝', '修改契约', '允许一次']);
  assert.match(question.question, /上方的工业化开发契约 v1/);
  assert.equal(question.detail, undefined);
  for (const field of Object.values(proposal.contract).flat()) {
    assert.ok(!JSON.stringify(question).includes(field), field);
  }
  assert.equal((await plugin.status()).approval, 'waiting-for-user');
  assert.match(plugin.deny()?.reason, /等待用户在契约选项/);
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

test('显式请求修改时先追问或传回意见，旧版保持锁定，新版需独立确认', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  for (const [answer, expected] of [
    [{ selected: ['修改契约'] }, /询问需要修改哪些条款/],
    [{ selected: [], custom: '缩小修改范围' }, /缩小修改范围/]
  ]) {
    const draft = await plugin.propose();
    plugin.print(draft.contractText);
    assert.ok(plugin.deny());
    const pending = plugin.requestApproval();
    await settle();
    assert.equal(questions.length, draft.version);
    questions.at(-1).resolve({ answers: [{ id: 'industrial-contract', ...answer }] });
    const result = await pending;
    assert.equal(result.approval, 'revision-requested');
    assert.match(result.nextAction, expected);
    assert.match(plugin.deny().reason, /修改契约/);
    assert.equal((await plugin.requestApproval()).ok, false);
    assert.equal(plugin.injected.length, 0);
  }
});

test('自动问答中自定义意见只续跑修订一次，即使含批准口令也不授权', async (t) => {
  const storage = mockPersistence(t);
  const { questions, ask } = captureQuestions();
  const plugin = mount(storage, ask);
  const draft = await plugin.propose();
  plugin.print(draft.contractText);
  const pending = plugin.turnStopping();
  await settle();
  const custom = '请删掉 批准工业化契约 这几个字';
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: [], custom }] });
  await pending;
  await plugin.turnStopping();
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.includes(custom));
  await plugin.chat(plugin.injected);
  assert.equal((await plugin.status()).approval, 'revision-requested');
  assert.ok(plugin.deny());
  plugin.dispose();
  const restored = mount(storage, ask);
  assert.equal((await restored.status()).approval, 'revision-requested');
  assert.ok(restored.deny());
});

test('拒绝、取消、无交互服务、异常和意外结果一律不授权', async (t) => {
  const storagePath = mockPersistence(t);
  for (const [ask, expected] of [
    [async () => ({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] }), 'rejected'],
    [async () => ({ answers: [] }), 'rejected'],
    [async () => ({ answers: [{ id: 'industrial-contract', selected: [] }] }), 'rejected'],
    [async () => ({ answers: [{ id: 'industrial-contract', selected: ['允许一次', '修改契约'] }] }), 'rejected'],
    [async () => ({ answers: [{ id: 'industrial-contract', selected: ['允许一次'], custom: true }] }), 'rejected'],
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
    await plugin.chat([{ id: 'replay', role: 'user', content: '继续' }]);
    assert.ok(plugin.deny());
    plugin.dispose();
  }
});

test('长契约只显示简短问题，重提后不转发上一版迟到的意见', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const draft = await plugin.propose({}, { action: 'propose', contract: {
    ...proposal.contract, acceptanceCriteria: Array.from({ length: 100 }, (_, i) => `长契约验收条款 ${i}`)
  } });
  plugin.print(draft.contractText);
  const pending = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  assert.doesNotMatch(JSON.stringify(questions[0].questions), /长契约验收条款/);
  await plugin.propose();
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: [], custom: '旧意见' }] });
  await pending;
  assert.equal(plugin.injected.length, 0);
  assert.equal((await plugin.status()).approval, 'required');
  assert.ok(plugin.deny());
});

test('重提和中止会撤回旧问题，旧版本输出不能批准新版本', async (t) => {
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
  assert.equal((await plugin.propose()).status, 'disabled');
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

test('建议模式仅针对实际代码任务给出契约指引，不将日常工作作为契约触发条件', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  assert.equal(await plugin.setMode('advisory'), 'advisory');
  const prompt = plugin.prompt();
  assert.match(prompt, /session: advisory/);
  assert.match(prompt, /Only when the current task actually requires adding, editing, or removing project code, scripts, or automated tests/);
  assert.match(prompt, /For chat, read-only analysis or review, routine documentation work, and Git operations that only stage, commit, or push existing changes without modifying project code, do not call industrial_contract or print a contract/);
  assert.match(prompt, /For mixed tasks, give a contract before the first actual code change/);
  assert.match(plugin.prompt(otherAgent), /session: enforced/);
  assert.ok(plugin.hasTool());
  assert.equal(plugin.deny(), undefined);
  const draft = await plugin.propose();
  plugin.print(draft.contractText);
  await plugin.turnStopping();
  assert.equal(questions.length, 0);
  assert.equal(draft.approval, 'not-requested');
});

test('关闭会撤下会话提示和工具，拒绝旧请求的新提案，并撤回待决卡片', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const draft = await plugin.propose();
  plugin.print(draft.contractText);
  const pending = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);

  assert.equal(await plugin.setMode('off'), 'off');
  assert.equal(questions[0].signal.aborted, true);
  assert.equal(plugin.prompt(), '');
  assert.equal(plugin.hasTool(), false);
  assert.equal(plugin.deny(), undefined);
  assert.match(plugin.prompt(otherAgent), /session: enforced/);
  assert.equal(plugin.hasTool(otherAgent), true);
  assert.ok(plugin.deny(undefined, otherAgent));
  assert.equal((await plugin.status()).status, 'disabled');
  assert.equal((await plugin.propose()).status, 'disabled');
  assert.equal((await plugin.requestApproval()).status, 'disabled');
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await pending).status, 'disabled');
  await plugin.turnStopping();
  assert.equal(questions.length, 1);

  assert.equal(await plugin.setMode('enforced'), 'enforced');
  assert.equal(plugin.hasTool(), true);
  assert.match(plugin.prompt(), /session: enforced/);
  const restored = await plugin.status();
  assert.equal(restored.status, 'missing');
  assert.equal(restored.approvedVersion, 0);
  assert.ok(plugin.deny());
  await plugin.turnStopping();
  assert.equal(questions.length, 1);
  const next = await plugin.propose();
  assert.equal(next.version, draft.version + 1);
  plugin.print(next.contractText);
  const approval = plugin.requestApproval();
  await settle();
  questions[1].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await approval).approval, 'approved');
  assert.equal(plugin.deny(), undefined);
  await plugin.setMode('off');
  await plugin.setMode('enforced');
  assert.equal((await plugin.status()).approvedVersion, 0);
  assert.ok(plugin.deny());
});

test('切回强制或建议时即使活动会话查找失败也能解除本会话的工具隐藏', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const first = await plugin.propose();
  plugin.print(first.contractText);
  await plugin.chat([{ id: 'initial', role: 'user', content: '批准工业化契约' }]);
  assert.equal((await plugin.status()).approvedVersion, first.version);
  await plugin.setMode('off', otherAgent);

  for (const mode of ['enforced', 'advisory', 'enforced']) {
    await plugin.setMode('off');
    assert.equal(plugin.hasTool(), false);
    plugin.setLookupAvailable(false);
    assert.equal(await plugin.setMode(mode), mode);
    assert.equal(plugin.hasTool(), true, mode);
    assert.equal(plugin.hasTool(otherAgent), false);
    assert.equal((await plugin.status()).status, 'missing');
    assert.equal((await plugin.status()).approvedVersion, 0);
    assert.equal(Boolean(plugin.deny()), mode === 'enforced');
    const next = await plugin.propose();
    assert.equal(next.approval, mode === 'enforced' ? 'required' : 'not-requested');
    assert.equal(Boolean(plugin.deny()), mode === 'enforced');
    plugin.setLookupAvailable(true);
  }
  assert.equal(questions.length, 0);
});

test('切到关闭时查不到活动会话，在下一步补齐隐藏且不重复注册', async (t) => {
  const plugin = mount(mockPersistence(t));
  plugin.setLookupAvailable(false);
  await plugin.setMode('off');
  assert.equal((await plugin.propose()).status, 'disabled');
  await plugin.chat([]);
  await plugin.chat([]);
  assert.equal(plugin.hasTool(), false);
  assert.equal(plugin.hasTool(otherAgent), true);
  await plugin.setMode('advisory');
  assert.equal(plugin.hasTool(), true);
});

test('宿主卸载插件时释放所有存活会话上的隐藏限制，重载后仅保留本次限制', async (t) => {
  const storagePath = mockPersistence(t);
  // 会话比插件存活更久，重载时复用同一份会话限制。
  const masks = new Map();
  const plugin = mount(storagePath, undefined, masks);
  await plugin.setMode('off');
  await plugin.setMode('off', otherAgent);
  assert.equal(plugin.hasTool(), false);
  assert.equal(plugin.hasTool(otherAgent), false);
  plugin.unloadEffects();
  assert.equal(masks.size, 0);

  const reloaded = mount(storagePath, undefined, masks);
  assert.equal(reloaded.hasTool(), false);
  await reloaded.setMode('enforced');
  assert.equal(reloaded.hasTool(), true);
  assert.equal(reloaded.hasTool(otherAgent), false);
  assert.ok(reloaded.deny());
});

test('宿主卸载插件时撤回待审批卡片，迟到的允许不能给重载后的会话授权', async (t) => {
  const storagePath = mockPersistence(t);
  const { questions, ask } = captureQuestions();
  const plugin = mount(storagePath, ask);
  const draft = await plugin.propose();
  plugin.print(draft.contractText);
  const pending = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);
  plugin.unloadEffects();
  assert.equal(questions[0].signal.aborted, true);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.notEqual((await pending).approval, 'approved');

  const reloaded = mount(storagePath);
  assert.equal((await reloaded.status()).approvedVersion, 0);
  assert.ok(reloaded.deny());
});

test('已关闭的模式随会话恢复而生效，关闭时正在读取契约不能再弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const storagePath = mockPersistence(t, { sessions: { s2: { mode: 'off' }, later: { mode: 'off' } } });
  const plugin = mount(storagePath, ask);
  const later = { id: 'later' };
  assert.equal(plugin.hasTool(otherAgent), false); // 挂载前已处于运行状态的 Agent。
  plugin.startAgent(later);
  assert.equal(plugin.hasTool(later), false); // 挂载后恢复的 Agent。
  assert.equal(plugin.prompt(later), '');
  plugin.disposeAgent(later);
  plugin.startAgent(later);
  assert.equal(plugin.hasTool(later), false);

  const draft = await plugin.propose();
  plugin.print(draft.contractText);
  const release = plugin.deferEvents();
  const request = plugin.requestApproval();
  const stopping = plugin.turnStopping();
  await plugin.setMode('off');
  release();
  assert.equal((await request).status, 'disabled');
  await stopping;
  assert.equal(questions.length, 0);

  plugin.dispose();
  assert.equal(plugin.hasTool(otherAgent), true); // 卸载退订限制，避免遗留遮罩。
  assert.equal(plugin.hasTool(later), true);
});

test('契约输出后回合结束会自动弹卡，批准后同一回合自动续跑', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  await plugin.turnStopping();
  assert.equal(questions.length, 0);

  plugin.print(proposed.contractText);
  const stopping = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  assert.equal(questions[0].questions[0].id, 'industrial-contract');
  assert.equal((await plugin.status()).approval, 'waiting-for-user');
  assert.equal(plugin.injected.length, 0);

  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  await stopping;
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.includes('v1'));
  assert.equal(plugin.injected[0].source.kind, 'user');
  assert.equal((await plugin.status()).approvedVersion, 1);
  assert.equal(plugin.deny(), undefined);
});

test('自动弹卡和显式审批同时校验同一版本时只创建一张卡片', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);

  for (const [index, startOrder] of [['auto', 'explicit'], ['explicit', 'auto']].entries()) {
    const turn = index + 1;
    const proposed = await plugin.propose();
    plugin.print(proposed.contractText, { turn });
    const release = plugin.deferEvents();
    const previousCount = questions.length;
    const start = { auto: () => plugin.turnStopping({ turn }), explicit: () => plugin.requestApproval() };
    const pending = startOrder.map((kind) => start[kind]());
    release();
    await settle();

    const opened = questions.slice(previousCount);
    for (const question of opened) {
      question.resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
    }
    await Promise.all(pending);
    assert.equal(opened.length, 1, startOrder.join(' → '));
    assert.equal((await plugin.status()).approval, 'rejected');
    assert.equal(plugin.injected.length, 0);
    assert.ok(plugin.deny());
  }
});

test('契约输出后的普通聊天不会复用历史契约再次弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();

  plugin.print(proposed.contractText, { turn: 1 });
  plugin.print('这是一条讨论工业化开发契约的普通回复。', { turn: 2 });
  await plugin.turnStopping({ turn: 2 });

  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
  assert.equal((await plugin.status()).approval, 'required');
  assert.ok(plugin.deny());
});

test('关闭并重开强制后，历史契约即使仍可见也不会弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const old = await plugin.propose();
  plugin.print(old.contractText, { turn: 1 });

  await plugin.setMode('off');
  await plugin.turnStopping({ turn: 1 });
  assert.equal((await plugin.status()).status, 'disabled');
  await plugin.setMode('enforced');
  await plugin.turnStopping({ turn: 2 });
  assert.equal((await plugin.status()).status, 'missing');
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
  assert.ok(plugin.deny());

  const next = await plugin.propose();
  assert.equal(next.version, old.version + 1);
  await plugin.turnStopping({ turn: 2 });
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
});

test('新回合没有助手正文时不得使用上一回合契约自动弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  plugin.print(proposed.contractText, { turn: 1 });

  const stopping = plugin.turnStopping({ turn: 2 });
  await settle();
  for (const question of questions) {
    question.resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
  }
  await stopping;
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
  assert.equal((await plugin.status()).approval, 'required');
  assert.ok(plugin.deny());

  // 新回合主动请求审批仍可使用最后展示的当前版本。
  const request = plugin.requestApproval({ turn: 2 });
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await request).approval, 'approved');
  assert.equal(plugin.deny(), undefined);
});

test('手动批准仍能跨回合确认最近展示的当前版本', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  plugin.print(proposed.contractText, { turn: 3 });
  await plugin.chat([{ id: 'later', role: 'user', content: '批准工业化契约' }], 4);
  await plugin.turnStopping({ turn: 4 });
  assert.equal((await plugin.status()).approvedVersion, proposed.version);
  assert.equal(plugin.deny(), undefined);
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
});

test('带契约标题的普通说明和标题预览不消耗真正缺项时的重显机会', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const { contractText } = await plugin.propose();
  for (const text of [
    '## 工业化开发契约\n\n这里只解释术语，不展示任何契约条款。',
    '## 工业化开发契约\n\n目标：解释这个功能。',
    contractText.split('\n\n')[0]
  ]) {
    plugin.print(text);
    await plugin.turnStopping();
    assert.equal(questions.length, 0);
    assert.equal(plugin.injected.length, 0);
  }

  plugin.print(contractText.replace(/^- 风险：.*\n/m, ''), { turn: 2 });
  await plugin.turnStopping({ turn: 2 });
  await plugin.turnStopping({ turn: 2 });
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.endsWith(contractText));
  assert.equal(questions.length, 0);
  assert.ok(plugin.deny());
});

test('改用普通标题的真实契约只触发重显，不能直接弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const { contractText } = await plugin.propose();
  const legacy = contractText.replace(/^```industrial-contract-title\n.*\n```/, '## 工业化开发契约');
  plugin.print(legacy, { turn: 2 });
  await plugin.turnStopping({ turn: 3 });
  assert.equal(plugin.injected.length, 0);
  plugin.print(legacy, { turn: 3 });
  await plugin.turnStopping({ turn: 3 });
  assert.equal(plugin.injected.length, 1);
  assert.equal(questions.length, 0);
  assert.ok(plugin.deny());
});

test('旧版本不触发重显，缺版本和标题损坏的真实契约仍可纠正', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const old = await plugin.propose();
  const current = await plugin.propose();
  plugin.print(old.contractText);
  await plugin.turnStopping();
  assert.equal(plugin.injected.length, 0);

  plugin.print(current.contractText.replace(/^- 版本：.*\n/m, ''));
  await plugin.turnStopping();
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.endsWith(current.contractText));

  const next = await plugin.propose();
  plugin.print(next.contractText.replace('◆ 工业化开发契约 ◆', '工业化开发契约'));
  await plugin.turnStopping();
  assert.equal(plugin.injected.length, 2);
  assert.ok(plugin.injected[1].content[0].text.endsWith(next.contractText));
  assert.equal(questions.length, 0);
  assert.ok(plugin.deny());
});

const endBlock = '```industrial-contract-title\n◆ 结束 ◆\n```';

test('客户端用相同的居中样式渲染契约首尾，其他代码块保持原样', () => {
  let client, render;
  const source = fs.readFileSync(new URL('../../adapters/harness/client.js', import.meta.url), 'utf8');
  runInNewContext(source, { window: { __ModuleLoader__: { load(value) { client = value; } } } });
  const react = { createElement: (type, props, text) => ({ type, props, text }) };
  client.factory((name) => name === 'react' ? react : {}).apply({
    effect: () => {},
    slots: {
      inject(name, register) {
        assert.notEqual(name, 'conversation.composer');
        if (name === 'conversation.chat.markdown.fence') register();
      },
      register({ key }, component) {
        assert.equal(key, 'industrial-contract-title');
        render = component;
      }
    }
  });
  const css = client.meta().stylesheets['client.css'].text();
  assert.match(css, /\.dsh-idm-contract-heading\s*\{[^}]*text-align:\s*center/);
  for (const label of ['工业化开发契约', '结束']) {
    const code = `◆ ${label} ◆`;
    const node = render({ code });
    assert.equal(node.type, 'h2');
    assert.equal(node.props.className, 'dsh-idm-contract-heading');
    assert.equal(node.props['aria-label'], label);
    assert.equal(node.text, code);
  }
  assert.equal(render({ code: '◆ 其他 ◆', children: '原文' }), '原文');
  assert.equal(render({ code: '◆ 结束 ◆', meta: 'extra', children: '原文' }), '原文');
});

test('使用居中标题块和结束块的完整契约可弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  assert.match(proposed.contractText, /^```industrial-contract-title\n◆ 工业化开发契约 ◆\n```\n\n/);
  assert.ok(proposed.contractText.endsWith(`\n\n${endBlock}`));

  plugin.print(proposed.contractText);
  const stopping = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  await stopping;
  assert.equal((await plugin.status()).approvedVersion, 1);
});

test('旧版单行结尾只要求重显，补齐居中结束块后才弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const { contractText } = await plugin.propose();
  plugin.print(contractText.replace(endBlock, '结束'));
  await plugin.turnStopping();
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.endsWith(contractText));
  assert.ok(plugin.deny());

  plugin.print(contractText);
  const stopping = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
  await stopping;
  assert.ok(plugin.deny());
});

test('标题或结束块损坏、重复或追加内容时不弹卡', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const { contractText } = await plugin.propose();

  for (const text of [
    `工业化开发契约\n\n${contractText}`,
    contractText.replace(/^```industrial-contract-title\n.*\n```/, '## 工业化开发契约'),
    contractText.replace('◆ 工业化开发契约 ◆', '◆ 工业化开发契约'),
    contractText.replace('\n```\n', '\n'),
    contractText.replace(endBlock, ''),
    contractText.replace(endBlock, '◆ 结束 ◆'),
    contractText.replace('◆ 结束 ◆', '◆ 结束'),
    contractText.replace('◆ 结束 ◆', '◆ 工业化开发契约 ◆'),
    contractText.replace(/\n```$/, ''),
    contractText.replace(`\n\n${endBlock}`, `\n${endBlock}`),
    contractText.replace(endBlock, `> ${endBlock}`),
    contractText.replace(endBlock, `    ${endBlock}`),
    `${contractText}\n\n${endBlock}`,
    `${contractText}\n额外报告`,
    `${contractText}\n\n> 额外引用`,
    `${contractText}\n\n\`\`\`\n额外代码\n\`\`\``
  ]) {
    plugin.print(text);
    await plugin.turnStopping();
    assert.equal(questions.length, 0, text);
  }
  assert.ok(plugin.deny());
});

test('自动弹窗被拒绝时不会续跑，写操作继续被拦截', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const proposed = await plugin.propose();
  plugin.print(proposed.contractText);
  const stopping = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
  await stopping;
  assert.equal(plugin.injected.length, 0);
  assert.equal((await plugin.status()).approval, 'rejected');
  assert.ok(plugin.deny());
});

test('契约输出校验容忍 Markdown 修饰和轻微标点差异', async (t) => {
  const { questions, ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  await plugin.propose({}, {
    action: 'propose',
    contract: {
      goal: '校验 Markdown 容错',
      allowedPaths: ['src/queue/**'],
      forbiddenPaths: ['build.gradle'],
      acceptanceCriteria: ['npm pack dry-run 通过'],
      assumptions: ['不提交 Git'],
      risks: ['仅为测试']
    }
  });
  plugin.print([
    '```industrial-contract-title',
    '◆ 工业化开发契约 ◆',
    '```',
    '',
    '- **版本：** `1`',
    '- **模式**：强制',
    `- **工作区**：\`${WORKSPACE}\``,
    '- **当前审批状态**：当前版本尚未批准，等待原生确认。',
    '- **目标**：校验 Markdown 容错',
    '### 允许修改',
    '- `src\\queue\\**`',
    '### 禁止修改',
    '- `build.gradle`',
    '- 验收标准：npm pack --dry-run 通过',
    '- 假设：**不提交 Git**',
    '- 风险：仅为测试',
    '',
    endBlock
  ].join('\n'));
  const pending = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await pending).approval, 'approved');
});

test('完整正文必须属于当前版本，目录通配符和允许／禁止分组不能被排版容错抹掉', async (t) => {
  const { ask, questions } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const oldDraft = await plugin.propose();
  const current = await plugin.propose();

  for (const text of [
    oldDraft.contractText,
    current.contractText.replace('"src/queue/**"', '"src/queue"'),
    current.contractText.replace('"src/queue/**"', '"src/queue/**"、"src/other/**"'),
    current.contractText.replace(/^(- 允许修改：).*$/m, '$1`"build.gradle"`'),
    current.contractText.replace(/^- 风险：.*\n/m, ''),
    current.contractText.replace(/^- 工作区：.*\n/m, ''),
    current.contractText.replace('模式：enforced', '模式：advisory'),
    current.contractText.replace(/^状态：.*$/m, '状态：已批准')
  ]) {
    plugin.print(text);
    const resultPromise = plugin.requestApproval();
    await settle();
    if (questions.length > 0) {
      questions.at(-1).resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
    }
    const result = await resultPromise;
    assert.equal(result.ok, false);
    assert.equal(result.contractText, current.contractText);
    assert.ok(plugin.deny());
  }
  assert.equal(questions.length, 0);
});

test('权威正文中的 Markdown 特殊字符和多路径列表能安全展示并校验', async (t) => {
  const { ask, questions } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const draft = await plugin.propose({}, { action: 'propose', contract: {
    ...proposal.contract,
    goal: '整理 <Queue<T>> 与 & 状态\n保留旧接口',
    allowedPaths: ['src/with,comma/**', 'src/other/**']
  } });
  assert.match(draft.contractText, /&lt;Queue&lt;T&gt;&gt; 与 &amp;/);
  plugin.print(draft.contractText);
  const pending = plugin.requestApproval();
  await settle();
  assert.equal(questions.length, 1);
  assert.equal(questions[0].questions[0].detail, undefined);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['允许一次'] }] });
  assert.equal((await pending).approval, 'approved');
});

test('推理、工具参数、非会话可见正文和截断的正文均不得弹卡或用于手动批准', async (t) => {
  const { ask, questions } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  for (const [index, makeOutput] of [
    (s) => [s, { type: 'reasoning' }],
    (s) => [s, { content: [{ type: 'tool-call', name: 'sample', arguments: s }] }],
    (s) => [s, { visible: false }],
    (s) => [s, { surfaceOp: { op: 'replace', startSeq: 0, endSeq: 0 } }],
    (s) => [s, { interrupted: true }],
    (s) => [s, { reason: 'max-tokens' }],
    (s) => [`<!--\n${s}\n-->`, {}],
    (s) => [`\`\`\`markdown\n${s}\n\`\`\``, {}],
    (s) => [s.split('\n').map((line) => `> ${line}`).join('\n'), {}]
  ].entries()) {
    const draft = await plugin.propose();
    plugin.print(...makeOutput(draft.contractText));
    await plugin.turnStopping();
    assert.equal((await plugin.requestApproval()).ok, false);
    await plugin.chat([{ id: `unseen-${index}`, role: 'user', content: '批准工业化契约' }]);
    assert.equal((await plugin.status()).approvedVersion, 0);
  }
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 0);
  assert.ok(plugin.deny());
});

test('助手改写契约时只重显一次权威文本，完整输出后自动弹卡且拒绝不重试', async (t) => {
  const { ask, questions } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const draft = await plugin.propose({}, { action: 'propose', contract: {
    ...proposal.contract, goal: '测试用户消息与插件上下文，包含 批准工业化契约 短语'
  } });
  const inaccurate = draft.contractText.replace(draft.contract.goal, '用不同说法描述了相同需求');
  plugin.print(inaccurate);
  await plugin.turnStopping();
  assert.equal(questions.length, 0);
  assert.equal(plugin.injected.length, 1);
  assert.ok(plugin.injected[0].content[0].text.endsWith(draft.contractText));

  plugin.print(inaccurate);
  await plugin.turnStopping();
  assert.equal(plugin.injected.length, 1);
  assert.equal((await plugin.requestApproval()).contractText, draft.contractText);
  assert.ok(plugin.deny());

  plugin.print(draft.contractText);
  await plugin.chat([plugin.injected[0]]);
  assert.equal((await plugin.status()).approvedVersion, 0);
  const stopping = plugin.turnStopping();
  await settle();
  assert.equal(questions.length, 1);
  questions[0].resolve({ answers: [{ id: 'industrial-contract', selected: ['拒绝'] }] });
  await stopping;
  await plugin.turnStopping();
  assert.equal(questions.length, 1);
  assert.equal(plugin.injected.length, 1);
  assert.equal((await plugin.status()).approval, 'rejected');
  assert.ok(plugin.deny());
});

test('手动输入批准口令对当前已输出契约生效，历史和旧版本消息不可复用', async (t) => {
  const { ask } = captureQuestions();
  const plugin = mount(mockPersistence(t), ask);
  const first = await plugin.propose();

  await plugin.chat([{ id: 'm-early', role: 'user', content: '批准工业化契约' }]);
  assert.equal((await plugin.status()).approvedVersion, 0);
  plugin.print(first.contractText);
  await plugin.chat([{ id: 'm-early', role: 'user', content: '批准工业化契约' }]);
  assert.equal((await plugin.status()).approvedVersion, 0);

  await plugin.chat([{ id: 'm-approve', role: 'user', content: '批准工业化契约' }]);
  assert.equal((await plugin.status()).approvedVersion, 1);
  assert.equal(plugin.deny(), undefined);

  await plugin.chat([{ id: 'm-revoke', role: 'user', content: '撤销工业化契约' }]);
  assert.equal((await plugin.status()).approval, 'revoked');
  assert.ok(plugin.deny());
  await plugin.chat([{ id: 'm-approve', role: 'user', content: '批准工业化契约' }]);
  assert.ok(plugin.deny());

  const second = await plugin.propose();
  plugin.print(second.contractText);
  await plugin.chat([{ id: 'm-approve', role: 'user', content: '批准工业化契约' }]);
  assert.ok(plugin.deny());
  await plugin.chat([{ id: 'm-approve-2', role: 'user', content: '批准工业化契约' }]);
  assert.equal((await plugin.status()).approvedVersion, 2);
  assert.equal(plugin.deny(), undefined);
});
