import fs from 'node:fs';
import path from 'node:path';
import { boundaryDenial } from '../../../packages/core/index.js';

const CONTRACT_FILE = '.codex/industrial-development-contract.json';

function readContract(workspaceRoot) {
  try {
    const file = path.join(workspaceRoot, CONTRACT_FILE.replaceAll('/', path.sep));
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function toExecution(input) {
  const toolName = input?.tool_name ?? input?.toolName ?? '';
  const toolInput = input?.tool_input ?? input?.toolInput ?? {};
  const name = toolName === 'Bash' ? 'Bash' : toolName === 'Edit' ? 'edit' : toolName === 'Write' ? 'write' : toolName;
  const args = toolName === 'Bash'
    ? { command: toolInput.command, cwd: toolInput.cwd ?? toolInput.workdir }
    : toolInput;
  return { agent: { id: input?.session_id ?? input?.conversation_id ?? 'codex' }, name, arguments: args };
}

export function evaluateInput(input, workspaceRoot = process.cwd()) {
  const contract = readContract(workspaceRoot);
  const version = Number.isInteger(contract?.version) ? contract.version : 1;
  const state = contract ? {
    mode: contract.mode === 'advisory' || contract.mode === 'off' ? contract.mode : 'enforced',
    draft: contract,
    approved: contract.approved === true,
    draftVersion: version,
    approvedVersion: contract.approved === true ? version : 0,
    approvalFailure: contract.approvalFailure ?? null
  } : { mode: 'enforced', draft: null, approved: false, draftVersion: 0, approvedVersion: 0, approvalFailure: 'required' };
  const denial = boundaryDenial(toExecution(input), state, workspaceRoot);
  return denial ? { decision: 'deny', reason: denial.reason } : { decision: 'allow' };
}

export function formatHookResult(result) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: result.decision,
      ...(result.reason ? { permissionDecisionReason: result.reason } : {})
    }
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}`) {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  let parsed = {};
  try { parsed = JSON.parse(input); } catch { parsed = {}; }
  process.stdout.write(`${JSON.stringify(formatHookResult(evaluateInput(parsed)))}\n`);
}
