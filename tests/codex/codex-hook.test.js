import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateInput, formatHookResult } from '../../adapters/codex/hooks/pre-tool-use.js';

test('Codex hook denies writes without an approved contract', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idm-codex-'));
  const result = evaluateInput({ tool_name: 'Edit', tool_input: { file_path: 'src/index.js' } }, workspace);
  assert.equal(result.decision, 'deny');
  assert.ok(result.reason.includes('契约'));
  fs.rmSync(workspace, { recursive: true, force: true });
});

test('Codex hook delegates approved path checks to the shared core', () => {
  const workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'idm-codex-'));
  const codexDir = path.join(workspace, '.codex');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(path.join(codexDir, 'industrial-development-contract.json'), JSON.stringify({
    version: 1,
    mode: 'enforced',
    approved: true,
    goal: '测试',
    allowedPaths: ['src/**'],
    forbiddenPaths: ['src/secret/**'],
    acceptanceCriteria: [],
    assumptions: [],
    risks: []
  }));
  const allowed = evaluateInput({ tool_name: 'Edit', tool_input: { file_path: 'src/index.js' } }, workspace);
  const denied = evaluateInput({ tool_name: 'Edit', tool_input: { file_path: 'src/secret/key.txt' } }, workspace);
  assert.equal(allowed.decision, 'allow');
  assert.equal(denied.decision, 'deny');
  assert.equal(formatHookResult(denied).hookSpecificOutput.permissionDecision, 'deny');
  fs.rmSync(workspace, { recursive: true, force: true });
});
