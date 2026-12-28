import test from 'node:test';
import assert from 'node:assert/strict';
import {
  boundaryDenial,
  extractPatchPaths,
  extractShellWriteTargets,
  isMutatingCall,
  matchesPattern,
  resolveCandidatePath
} from '../../packages/core/index.js';

const WORKSPACE = 'D:\\workspace\\industrial-development-mode';

function approvedState(overrides = {}) {
  return {
    mode: 'enforced',
    approved: true,
    draftVersion: 1,
    approvedVersion: 1,
    draft: {
      goal: '拆分基准库',
      allowedPaths: ['packages/**', 'codex-plugin/**'],
      forbiddenPaths: ['.env'],
      acceptanceCriteria: ['测试通过'],
      assumptions: [],
      risks: []
    },
    ...overrides
  };
}

test('共享核心保留路径和写操作识别能力', () => {
  assert.equal(resolveCandidatePath('d:\\workspace\\industrial-development-mode\\packages\\core\\index.js', WORKSPACE), 'packages/core/index.js');
  assert.equal(matchesPattern('packages/core/index.js', 'packages/**', WORKSPACE), true);
  assert.deepEqual(extractPatchPaths('*** Update File: packages/core/index.js\n*** Move to: codex-plugin/core.js'), ['packages/core/index.js', 'codex-plugin/core.js']);
  assert.deepEqual(extractShellWriteTargets('echo x > .env'), ['.env']);
  assert.equal(isMutatingCall({ name: 'Bash', arguments: { command: 'echo x' } }), true);
});

test('共享核心按禁止路径优先执行门禁', () => {
  const state = approvedState();
  assert.equal(boundaryDenial({ agent: { id: 'test' }, name: 'edit', arguments: { file_path: 'packages/core/index.js' } }, state, WORKSPACE), undefined);
  assert.ok(boundaryDenial({ agent: { id: 'test' }, name: 'edit', arguments: { file_path: '.env' } }, state, WORKSPACE)?.reason.includes('禁止路径'));
  assert.ok(boundaryDenial({ agent: { id: 'test' }, name: 'Bash', arguments: { command: 'echo x > outside.txt' } }, state, WORKSPACE)?.reason.includes('范围之外'));
});
