import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { APPROVAL_TEXT, boundaryDenial as coreDenial, matchesAnyPattern, textOf } from '../../packages/core/index.js';
import { buildCommand } from './build-commands.js';
export { extractPatchPaths, extractShellWriteTargets, isMutatingCall, matchesAnyPattern, matchesPattern, normalizeRawPath, resolveCandidatePath, textOf } from '../../packages/core/index.js';

export const inject = ['systemPrompt', 'tools'];

const CONTRACT_TOOL = 'industrial_contract';
const CONTRACT_QUESTION_ID = 'industrial-contract';
const CONTRACT_APPROVE = '允许一次';
const CONTRACT_REJECT = '拒绝';
const CONTRACT_REVISE = '修改契约';
const REVISION_ID_PREFIX = 'industrial-contract-revision:';
const DISPLAY_REPAIR_ID_PREFIX = 'industrial-contract-display-repair:';
const PROMPT_SECTION = 'industrial-development-mode';
const DEFAULT_MODE = 'enforced';
const MODES = new Set(['enforced', 'advisory', 'off']);
const ADVISORY_PROMPT = [
  'Industrial development mode for this session: advisory. A contract is a recommendation, not an approval requirement or write gate.',
  'Only when the current task actually requires adding, editing, or removing project code, scripts, or automated tests: inspect the relevant files read-only, call industrial_contract(action="propose", contract=...), and show the contract before the code change. Include goal, allowedPaths, forbiddenPaths, acceptanceCriteria, assumptions, risks, mode, version, and status. Do not request approval.',
  'For chat, read-only analysis or review, routine documentation work, and Git operations that only stage, commit, or push existing changes without modifying project code, do not call industrial_contract or print a contract. Do not treat Git, shell use, or a mention of code as evidence that the task changes code.',
  'For mixed tasks, give a contract before the first actual code change, not for the unrelated steps. Do not propose another contract just for staging, committing, or pushing those changes.'
].join('\n');
const ENFORCED_PROMPT = [
  'Industrial development mode for this session: enforced.',
  'Do not propose a contract for recognized standalone app or component builds, packaging, build-tool clean, tests or artifact delivery. Run these directly via pwsh or bash, one literal command per call, using workdir inside the workspace. Examples: ./gradlew :app:assembleRelease, ./hvigorw assembleHar, xcodebuild -scheme App build, npm run build, cp build/map.aar dist/map.aar, zip dist/app.zip build/app.apk.',
  'Use this exception only for trusted existing tasks that do not edit project files. If a build needs a fix, version bump, configuration or script change, stop before that change and get a contract. Do not chain commands or wrap them in another interpreter.',
  'For pure builds prefer the standard wrapper in workdir and literal relative paths. Variables, redirects, wildcards, paths with spaces, custom scripts and unknown flags are not exempt. If the command is not recognized, use a supported standalone form only if equivalent; otherwise explain the limitation and follow the contract workflow.',
  'For other writes, inspect the repository with read-only tools (read, glob, grep) and call industrial_contract(action="propose", contract=...) before writing.',
  'The contract must state the goal, allowedPaths, forbiddenPaths, acceptanceCriteria, assumptions, and risks.',
  'Do not perform contract-controlled writes until the user approves the complete contract.',
  'Calling industrial_contract(action="propose", ...) only creates the draft and returns its contractText; it does not ask for approval.',
  'After propose returns, copy its complete contractText into a normal, visible assistant message. Preserve both industrial-contract-title blocks exactly, including the opening title and the final “◆ 结束 ◆” block. Preserve all field values, mode and status, including empty fields. Do not paraphrase it, wrap the entire contract in a code block, or put it only in reasoning or a tool call.',
  'Once that contract message is complete, the plugin automatically shows a single-choice question when you end the turn without another tool call; you may also call industrial_contract(action="request_approval") in a later tool call. Never call propose and request_approval in the same assistant message.',
  'Only an explicit “允许一次” selection approves the current version in this question. Do not ask a separate approval question. A revision request is not approval: clarify missing details or propose a revised contract for fresh approval.',
  'If the user explicitly types “批准工业化契约” after the contract is visible, treat it as approval of the current version. Never ask the user to type an approval phrase.',
  'Except for the recognized commands above, pwsh, bash, terminal_send, cua_run_code and file-mutating tools require approval. Use read, glob, grep for pre-contract checks.',
  'Never ask for a chat approval phrase, automatically retry a rejected or cancelled confirmation, or change the user’s DSH approval policy.',
  'Never expand the approved paths silently. If the contract is insufficient, stop and propose a revised contract.'
].join('\n');
const APPROVAL_FAILURES = new Set(['rejected', 'cancelled', 'unavailable', 'revoked', 'revision-requested']);
const MAX_PERSISTED_SESSIONS = 200;

function defaultStoragePath(ctx, config) {
  if (typeof config?.storagePath === 'string' && config.storagePath.trim()) {
    return config.storagePath.trim();
  }
  if (typeof ctx?.dshPath === 'function') {
    try {
      return ctx.dshPath('storages', 'industrial-development-mode.json');
    } catch {
      // 回退到默认用户目录
    }
  }
  return path.join(os.homedir(), '.dsh', 'storages', 'industrial-development-mode.json');
}

function createPersistedStore(filePath) {
  const data = { sessions: {} };
  if (filePath) {
    try {
      if (fs.existsSync(filePath)) {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (raw && typeof raw === 'object' && raw.sessions && typeof raw.sessions === 'object') {
          data.sessions = raw.sessions;
        }
      }
    } catch {
      // 存储损坏时从空状态启动，避免阻塞插件加载
    }
  }

  function save() {
    if (!filePath) return;
    try {
      const entries = Object.entries(data.sessions);
      if (entries.length > MAX_PERSISTED_SESSIONS) {
        entries.sort((a, b) => (b[1]?.updatedAt ?? 0) - (a[1]?.updatedAt ?? 0));
        data.sessions = Object.fromEntries(entries.slice(0, MAX_PERSISTED_SESSIONS));
      }
      const dir = path.dirname(filePath);
      fs.mkdirSync(dir, { recursive: true });
      const tmpPath = `${filePath}.${process.pid}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmpPath, filePath);
    } catch {
      // 忽略持久化 IO 异常，保证内存态门禁继续生效
    }
  }

  function getSession(sessionId) {
    return data.sessions[sessionId];
  }

  function setSession(sessionId, snapshot) {
    if (!sessionId || sessionId === 'unscoped') return;
    data.sessions[sessionId] = {
      ...snapshot,
      updatedAt: Date.now()
    };
    save();
  }

  return { getSession, setSession };
}

function serializeState(state) {
  return {
    mode: state.mode,
    draft: state.draft,
    approved: state.approved,
    draftVersion: state.draftVersion,
    approvedVersion: state.approvedVersion,
    approvalFailure: state.approvalFailure,
    draftBaselineSeq: state.draftBaselineSeq,
    displayRepairVersion: state.displayRepairVersion,
    consumedApprovals: [...state.consumedApprovals].slice(-50),
    consumedRevocations: [...state.consumedRevocations].slice(-50)
  };
}

function createRuntimeState(saved, fallbackMode) {
  const mode = MODES.has(saved?.mode) ? saved.mode : (MODES.has(fallbackMode) ? fallbackMode : DEFAULT_MODE);
  const draftVersion = Number.isInteger(saved?.draftVersion) ? saved.draftVersion : (saved?.draft ? 1 : 0);
  const approved = Boolean(saved?.approved && saved?.draft && saved.approvedVersion === draftVersion);
  const consumedRevocations = saved?.consumedRevocations ?? saved?.consumedApprovals;
  const consumedApprovals = Array.isArray(saved?.consumedApprovals) ? saved.consumedApprovals : [];
  return {
    draft: mode === 'off' ? null : (saved?.draft ?? null),
    approved: mode !== 'off' && approved,
    mode,
    draftVersion,
    approvedVersion: mode !== 'off' && approved ? draftVersion : 0,
    approvalFailure: APPROVAL_FAILURES.has(saved?.approvalFailure) ? saved.approvalFailure : null,
    draftBaselineSeq: Number.isInteger(saved?.draftBaselineSeq) ? saved.draftBaselineSeq : 0,
    displayRepairVersion: Number.isInteger(saved?.displayRepairVersion) ? saved.displayRepairVersion : 0,
    pendingApproval: null,
    seenMessageKeys: new Set(),
    proposalBaselineKeys: new Set(),
    consumedApprovals: new Set(consumedApprovals),
    consumedRevocations: new Set(Array.isArray(consumedRevocations) ? consumedRevocations : [])
  };
}

function stateFor(states, agentOrId, sessionModes, store) {
  const key = typeof agentOrId === 'string' ? agentOrId : (agentOrId?.id ?? 'unscoped');
  let state = states.get(key);
  if (!state) {
    const saved = key !== 'unscoped' ? store?.getSession(key) : undefined;
    state = createRuntimeState(saved, sessionModes.get(key));
    states.set(key, state);
    if (!sessionModes.has(key)) sessionModes.set(key, state.mode);
  }
  return state;
}

function persistState(key, state, store) {
  if (!key || key === 'unscoped' || !store) return;
  store.setSession(key, serializeState(state));
}

// 仅 Harness 豁免明确的构建调用；不创建草稿、不改变批准状态，也不替代已批准的路径检查。
export function boundaryDenial(exec, state, workspaceRoot) {
  const build = exec?.agent && state.mode === 'enforced' && buildCommand(exec, workspaceRoot);
  if (!build) return coreDenial(exec, state, workspaceRoot);
  const { cwd, targets } = build;
  if (state.draft && state.approved && state.approvedVersion === state.draftVersion) {
    const denial = coreDenial(exec, state, workspaceRoot);
    if (denial) return denial;
    // 归档等工具的输出未必能被共享的 Shell 写入目标提取器识别。
    for (const file_path of targets) {
      const denied = coreDenial({ agent: exec.agent, name: 'write', arguments: { file_path } }, state, workspaceRoot);
      if (denied) return denied;
    }
  } else if ([cwd, ...targets].some(item => matchesAnyPattern(item, state.draft?.forbiddenPaths, workspaceRoot))) {
    return { reason: '构建工作目录或产物目标命中契约禁止路径。' };
  }
}

function resolveWorkspaceRoot(ctx, exec) {
  try {
    const workingDirectory = ctx?.get?.('workingDirectory');
    if (workingDirectory && exec?.agent?.session) {
      const directory = workingDirectory.get(exec.agent.session);
      if (typeof directory === 'string' && directory.trim()) return directory.trim();
    }
  } catch {
    // 无 workingDirectory 服务或 session 未初始化时降级
  }
  return undefined;
}

function isUserMessage(message) {
  if (!message || typeof message !== 'object') return false;
  if (message.role === undefined || message.role === null) return true;
  return message.role === 'user';
}

export function isRevokeMessage(message) {
  if (!isUserMessage(message)) return false;
  const text = textOf(message).trim();
  if (!text) return false;
  return /(?:^|[\s，。！？,.;:：])(撤销工业化契约|取消工业化契约|revoke\s+industrial\s+contract|\/industrial\s+revoke)(?:$|[\s，。！？,.;:：])/i.test(text);
}

export function isApprovalMessage(message) {
  if (!isUserMessage(message)) return false;
  const text = textOf(message).trim();
  if (!text) return false;
  return /(?:^|[\s，。！？,.;:：])(批准工业化契约|批准边界|approve\s+industrial\s+contract|\/industrial\s+approve)(?:$|[\s，。！？,.;:：])/i.test(text);
}

function messageKey(message, turn, step, index) {
  if (typeof message?.id === 'string' && message.id) return `id:${message.id}`;
  const content = textOf(message);
  return `t${turn ?? 0}:s${step ?? 0}:i${index}:${content}`;
}

function approvalStatus(state) {
  if (state.mode !== 'enforced') return 'not-requested';
  if (state.approved && state.approvedVersion === state.draftVersion) return 'approved';
  if (state.pendingApproval) return 'waiting-for-user';
  return state.approvalFailure ?? 'required';
}

function resetApproval(state, failure = null) {
  const pending = state.pendingApproval;
  state.pendingApproval = null;
  state.approved = false;
  state.approvedVersion = 0;
  state.approvalFailure = failure;
  pending?.abort();
}

function disabledContract() {
  return { ok: false, status: 'disabled', mode: 'off', error: '当前会话已关闭工业化开发模式。' };
}

async function processPreStepMessages(state, payload, workspaceRoot) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const turn = payload?.turn ?? 0;
  const step = payload?.step ?? 0;
  let changed = false;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isUserMessage(msg)) continue;
    // Quoted feedback may itself contain the manual approval or revocation phrase.
    if (typeof msg.id === 'string' && (msg.id.startsWith(DISPLAY_REPAIR_ID_PREFIX) || msg.id.startsWith(REVISION_ID_PREFIX))) continue;
    const key = messageKey(msg, turn, step, i);
    state.seenMessageKeys.add(key);

    if (!state.draft) continue;
    if (state.proposalBaselineKeys.has(key)) continue;

    if (isRevokeMessage(msg)) {
      if (state.consumedRevocations.has(key)) continue;
      state.consumedRevocations.add(key);
      if (state.approved || state.pendingApproval) resetApproval(state, 'revoked');
      changed = true;
      continue;
    }

    if (state.mode === 'enforced' && isApprovalMessage(msg) && !state.consumedApprovals.has(key)) {
      state.consumedApprovals.add(key);
      changed = true;
      // 只有当前版本契约确实已在会话中输出，用户的手动批准口令才生效。
      const draft = state.draft;
      const display = await contractDisplayInSession(payload?.agent?.session, state, { workspaceRoot });
      if (display.complete && state.mode === 'enforced' && state.draft === draft && !state.approved && !state.pendingApproval) {
        state.approved = true;
        state.approvedVersion = state.draftVersion;
        state.approvalFailure = null;
      }
    }
  }
  return changed;
}

function contractLines(draft, version, mode, workspaceRoot, markdown = false) {
  const prose = (value) => markdown
    ? value.replace(/\s*\r?\n\s*/g, ' ').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    : value;
  const displayPaths = (paths) => paths.map((value) => {
    const json = JSON.stringify(value);
    return markdown ? `\`${json.replaceAll('`', '\\u0060').replaceAll('<', '\\u003c').replaceAll('>', '\\u003e')}\`` : json;
  }).join('、');
  return [
    `版本：v${version}`,
    `模式：${mode}`,
    `工作区：${workspaceRoot || '（未识别）'}`,
    `目标：${prose(draft.goal)}`,
    `允许修改：${displayPaths(draft.allowedPaths) || '（未设置）'}`,
    `禁止修改：${displayPaths(draft.forbiddenPaths) || '（未设置）'}`,
    `验收标准：${draft.acceptanceCriteria.map(prose).join('；') || '（未设置）'}`,
    `假设：${draft.assumptions.map(prose).join('；') || '（无）'}`,
    `风险：${draft.risks.map(prose).join('；') || '（无）'}`
  ];
}

function approvalOutcomeFromAnswer(answer) {
  if (answer?.id !== CONTRACT_QUESTION_ID || !Array.isArray(answer.selected)) return { outcome: 'rejected' };
  const { selected, custom = '' } = answer;
  if (typeof custom !== 'string' || selected.length > 1) return { outcome: 'rejected' };
  const feedback = custom.trim();
  if (selected[0] === CONTRACT_REVISE || (!selected.length && feedback)) {
    return { outcome: 'revision-requested', feedback };
  }
  return { outcome: selected[0] === CONTRACT_APPROVE && !custom ? 'allowed-once' : 'rejected' };
}

function failureOutcomeFromError(error, signal) {
  if (signal.aborted) return 'cancelled';
  const code = error?.code;
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') return 'cancelled';
  return 'unavailable';
}

async function requestContractApproval(ctx, exec, version, controller) {
  const signal = exec.signal ? AbortSignal.any([controller.signal, exec.signal]) : controller.signal;
  if (signal.aborted) return { outcome: 'cancelled' };
  try {
    // Use the ordinary question composer, but never a timed/continued question for authorization.
    const service = ctx.get?.('userQuestions');
    if (!exec.agent?.id || typeof service?.ask !== 'function') return { outcome: 'unavailable' };
    const result = await service.ask({
      agent: exec.agent,
      signal,
      questions: [{
        id: CONTRACT_QUESTION_ID,
        question: `是否批准上方的工业化开发契约 v${version}？`,
        multiSelect: false,
        options: [
          { label: CONTRACT_REJECT, description: '停止执行，不授权写入。' },
          { label: CONTRACT_REVISE, description: '选此项后再讨论，或直接输入修改意见。' },
          { label: CONTRACT_APPROVE, description: '仅按本版本约定的范围执行。' }
        ]
      }]
    });
    if (signal.aborted) return { outcome: 'cancelled' };
    const answers = Array.isArray(result?.answers) ? result.answers : [];
    if (answers.length !== 1) return { outcome: 'rejected' };
    return approvalOutcomeFromAnswer(answers[0]);
  } catch (error) {
    // 交互失败、界面缺失或用户取消都不授予写权限。
    return { outcome: failureOutcomeFromError(error, signal) };
  }
}

async function readSessionEvents(session, fromSeq) {
  if (!session) return [];
  try {
    if (typeof session.readEvents === 'function') return await session.readEvents(fromSeq);
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents(fromSeq);
    if (Array.isArray(session.events)) return session.events;
  } catch {
    // 会话事件不可读时按“尚未输出契约”处理，继续拦截授权。
  }
  return [];
}

const CONTRACT_HEADING = '工业化开发契约';
const CONTRACT_TITLE_FENCE = '```industrial-contract-title';
const CONTRACT_TITLE_BLOCK = [CONTRACT_TITLE_FENCE, `◆ ${CONTRACT_HEADING} ◆`, '```'];
const CONTRACT_END_BLOCK = [CONTRACT_TITLE_FENCE, '◆ 结束 ◆', '```'];
const FIELD_LABEL = /^(版本|模式|工作区|目标|允许修改|禁止修改|验收标准|假设|风险|当前审批状态|审批状态|当前状态|状态)(?:\s*[：:]\s*(.*))?$/;
const EMPTY_FIELD = /^(?:[（(](?:无|未设置)[）)]|无|未设置)$/;

function stripLabelMarkup(line) {
  // Only strip emphasis around a label/heading; stars inside paths are meaningful.
  return line.replace(/^(\*\*|__)([^：:*_]+?)(?:([：:])\1|\1(?=\s*[：:]|$))/, '$2$3');
}

function stripLineMarkup(line) {
  return stripLabelMarkup(line.trim().replace(/^(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/, ''));
}

function parseVisibleFields(text) {
  // Do not treat raw HTML/hidden markup as proof of what the user saw.
  if (/<!--|-->|<\/?[a-z][\w:-]*(?:\s[^<>]*?)?\s*\/?>/i.test(text)) return null;
  const rows = text.split(/\r?\n/);
  let fence = '';
  let fields;
  let current;
  let ended = false;
  let start = rows.findIndex((row) => row.trim());
  if (start < 0) return null;
  // 只允许首尾两个专用块，契约条款必须在围栏外的可见正文中。
  const matchesBlock = (index, block) => block.every((line, offset) => rows[index + offset] === line);
  const hasTitleBlock = matchesBlock(start, CONTRACT_TITLE_BLOCK);
  if (rows[start].trim() === CONTRACT_TITLE_FENCE) {
    fields = new Map();
    // 标题文字损坏时仍可根据围栏后的条款请求重显，但不能通过完整性校验。
    if (rows[start + 2] !== '```') return { fields, invalid: true };
    start += CONTRACT_TITLE_BLOCK.length;
  }
  for (let index = start; index < rows.length; index++) {
    const raw = rows[index];
    if (ended && raw.trim()) return { fields, invalid: true, ended };
    if (fields?.size && !rows[index - 1]?.trim() && matchesBlock(index, CONTRACT_END_BLOCK)) {
      ended = true;
      index += CONTRACT_END_BLOCK.length - 1;
      continue;
    }
    const opening = raw.trim().match(/^(`{3,}|~{3,})/);
    if (opening) {
      if (fence && opening[1].startsWith(fence)) fence = '';
      else if (!fence) fence = opening[1];
      if (fields) return { fields, invalid: true };
      continue;
    }
    if (fence || /^\s*>/.test(raw)) continue;
    const line = stripLineMarkup(raw);
    if (!line) continue;
    if (line === CONTRACT_HEADING) {
      // Recognize a plain legacy heading for repair, not for approval.
      if (!fields) fields = new Map();
      else return { fields, invalid: true, ended };
      continue;
    }
    if (!fields) continue;
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(line)) break;
    const field = line.match(FIELD_LABEL);
    if (field) {
      current = field[1].endsWith('状态') ? '状态' : field[1];
      if (fields.has(current)) return { fields, invalid: true };
      fields.set(current, field[2] ? [field[2]] : []);
    } else if (current) {
      fields.get(current).push(line);
    }
  }
  return fields ? { fields, invalid: !hasTitleBlock || !ended, ended } : null;
}

function normalizeProse(value) {
  return value.replace(/`([^`\n]+)`/g, '$1')
    .replace(/\*\*([^*\n]+)\*\*|__([^_\n]+)__/g, '$1$2')
    .replace(/\bnpm\s+pack\s+--dry-run\b/g, 'npm pack dry-run')
    .replace(/\s+/g, ' ').trim();
}

function sameProse(rows, expected, separator) {
  if (!rows) return false;
  if (!expected.length) return rows.length === 1 && EMPTY_FIELD.test(rows[0]);
  const entities = { '&amp;': '&', '&lt;': '<', '&gt;': '>' };
  const actual = rows.join(separator).replace(/&(?:amp|lt|gt);/g, (entity) => entities[entity]);
  return normalizeProse(actual) === normalizeProse(expected.join(separator));
}

function displayPath(value) {
  let clean = value.trim();
  if (clean.startsWith('`') && clean.endsWith('`')) clean = clean.slice(1, -1);
  if (clean.startsWith('"') && clean.endsWith('"')) {
    try { clean = JSON.parse(clean); } catch { clean = clean.slice(1, -1); }
  }
  // Do not normalize away trailing separators or wildcard characters.
  clean = clean.replaceAll('\\', '/');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function samePaths(rows, expected) {
  if (!rows) return false;
  if (!expected.length) return rows.length === 1 && EMPTY_FIELD.test(rows[0]);
  // Lists can be rendered as one path per line or use separators outside quotes/backticks.
  const items = rows.flatMap((row) => row.match(/(?:"(?:\\.|[^"\\])*"|`[^`]*`|[^"`、，,；;])+/g) ?? []);
  const actual = items.map(displayPath).sort();
  const wanted = expected.map((p) => displayPath(JSON.stringify(p))).sort();
  return actual.length === wanted.length && actual.every((value, index) => value === wanted[index]);
}

function completeDisplay(fields, draft, version, workspaceRoot) {
  const value = (label) => fields.get(label)?.join('\n') ?? '';
  return displayVersion(value('版本')) === String(version)
    && /^(?:enforced|强制)$/i.test(normalizeProse(value('模式')))
    && /^(?:当前版本)?(?:尚未批准|待审批|待批准|待确认|等待用户确认|等待用户批准|等待原生确认)(?:[，。；：,:;！!]|$)/.test(normalizeProse(value('状态')))
    && displayPath(value('工作区')) === displayPath(workspaceRoot || '（未识别）')
    && sameProse(fields.get('目标'), [draft.goal], '\n')
    && samePaths(fields.get('允许修改'), draft.allowedPaths)
    && samePaths(fields.get('禁止修改'), draft.forbiddenPaths)
    && sameProse(fields.get('验收标准'), draft.acceptanceCriteria, '；')
    && sameProse(fields.get('假设'), draft.assumptions, '；')
    && sameProse(fields.get('风险'), draft.risks, '；');
}

function displayVersion(value) {
  return normalizeProse(value).match(/^(?:v\s*)?([1-9]\d*)$/i)?.[1];
}

function plainAssistantText(event) {
  if (event.data?.interrupted) return '';
  if (Array.isArray(event.data?.stream) && event.data.stream.some((record) => record.type === 'chunk' && record.chunk?.type === 'finish'
    && ['max-tokens', 'aborted', 'error'].includes(record.chunk.reason?.kind))) return '';
  const message = event.data?.message ?? event.data;
  if (message?.role !== 'assistant') return '';
  if (typeof message.content === 'string') return message.content;
  if (!Array.isArray(message.content)) return '';
  return message.content.filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text).join('\n');
}

async function contractDisplayInSession(session, state, { workspaceRoot, turn } = {}) {
  const { draft, draftBaselineSeq: baseline, draftVersion: version } = state;
  const events = await readSessionEvents(session, baseline);
  const nodes = session?.surface?.nodes;
  if (!Array.isArray(nodes)) return { complete: false, repairable: false };
  const surface = new Set(nodes);
  // 只检查提案基线之后最后一条可见助手消息，不能跳过普通回复复用更早的契约。
  const latest = [...events].reverse().find((event) => Number.isInteger(event?.seq)
    && event.seq >= baseline
    && event.type === 'assistant/message'
    && event.surfaceOp === 'append'
    && surface.has(event.seq));
  // 只有回合结束时的自动触发限定回合；显式请求和手动批准可确认上次展示。
  if (!latest || (turn !== undefined && latest.data?.turn !== turn)) {
    return { complete: false, repairable: false };
  }

  const display = parseVisibleFields(plainAssistantText(latest));
  if (!display) return { complete: false, repairable: false };
  const { fields, invalid } = display;
  const presentedVersion = displayVersion(fields.get('版本')?.join(' ') ?? '');
  // 标题预览或普通说明不能消耗当前版本唯一的重显机会。
  const attempted = (fields.has('版本') && fields.has('模式'))
    || (fields.has('目标') && (fields.has('允许修改') || fields.has('禁止修改')));
  return {
    complete: !invalid && display.ended && completeDisplay(fields, draft, version, workspaceRoot),
    repairable: turn !== undefined && attempted && (!presentedVersion || presentedVersion === String(version))
  };
}

function contractResponse(draft, version, mode, workspaceRoot, approval) {
  const lines = contractLines(draft, version, mode, workspaceRoot, mode === 'enforced');
  return {
    ok: true,
    status: approval === 'approved' ? 'approved' : approval === 'superseded' ? 'superseded' : 'proposed',
    version,
    mode,
    workspaceRoot: workspaceRoot ?? null,
    contract: draft,
    contractText: [
      ...CONTRACT_TITLE_BLOCK,
      '',
      ...lines.map((line) => `- ${line}`),
      '',
      `状态：${APPROVAL_TEXT[approval]}`,
      '',
      ...CONTRACT_END_BLOCK
    ].join('\n'),
    approval
  };
}

async function runContractApproval(ctx, exec, state, draft, version, mode, workspaceRoot) {
  const controller = new AbortController();
  state.pendingApproval = controller;
  const { outcome, feedback } = await requestContractApproval(ctx, exec, version, controller);
  if (state.draft !== draft) return { approval: 'superseded' };
  if (state.pendingApproval !== controller || state.mode !== mode) return { approval: state.approvalFailure ?? 'cancelled' };
  state.pendingApproval = null;
  if (resolveWorkspaceRoot(ctx, exec) !== workspaceRoot || exec.signal?.aborted) {
    state.approvalFailure = 'cancelled';
    return { approval: 'cancelled' };
  }
  if (outcome === 'allowed-once') {
    state.approved = true;
    state.approvedVersion = version;
    return { approval: 'approved' };
  }
  state.approvalFailure = outcome;
  return { approval: outcome, feedback };
}

function revisionPrompt(version, feedback) {
  const prefix = `用户要求修改契约 v${version}，未授权写入。`;
  return feedback
    ? `${prefix}请按意见修订并重新提请确认，意见不明确时先追问。修改意见（不是批准）：${JSON.stringify(feedback)}`
    : `${prefix}请先询问需要修改哪些条款，不要重复提交原契约。`;
}

function approvalContinuationMessage(version) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{
      type: 'text',
      text: `工业化开发模式：用户已选择「允许一次」，批准了契约 v${version}。请在已批准的允许路径内继续执行，不要重新提出同一契约。`
    }],
    source: { kind: 'user' }
  };
}

function displayRepairMessage(contractText, version) {
  return {
    id: `${DISPLAY_REPAIR_ID_PREFIX}${randomUUID()}`,
    role: 'user',
    content: [{
      type: 'text',
      text: `工业化开发模式的校验反馈（不是用户批准）：刚才没有在助手正文中完整识别到契约 v${version}，未发起确认。请仅在下一条普通助手消息中原样输出下方完整契约，保留开头的标题块与末尾的「◆ 结束 ◆」块（包括两处围栏），然后结束回合。不要重提、不要改写，不要开始写操作。\n\n${contractText}`
    }],
    source: { kind: 'user' }
  };
}

function contractTool(ctx, states, sessionModes, store) {
  return {
    name: CONTRACT_TOOL,
    description: '按当前会话模式提出、查看或请求确认工业化开发契约。propose 只返回草稿文本。建议模式仅针对实际修改项目代码，不请求审批；强制模式下可识别的纯构建打包、测试和产物交付无需契约。受管控的写操作须先完整输出契约，之后自动显示单选问答（也可调用 action="request_approval" 提前请求），用户允许当前版本后才能执行。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['propose', 'request_approval', 'status'] },
        contract: {
          type: 'object',
          properties: {
            goal: { type: 'string' },
            allowedPaths: { type: 'array', items: { type: 'string' } },
            forbiddenPaths: { type: 'array', items: { type: 'string' } },
            acceptanceCriteria: { type: 'array', items: { type: 'string' } },
            assumptions: { type: 'array', items: { type: 'string' } },
            risks: { type: 'array', items: { type: 'string' } }
          },
          required: ['goal', 'allowedPaths', 'forbiddenPaths', 'acceptanceCriteria']
        }
      },
      required: ['action']
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }];
      }
    },
    async execute(args, exec) {
      const key = exec.agent?.id ?? 'unscoped';
      const state = stateFor(states, exec.agent, sessionModes, store);
      if (state.mode === 'off') return disabledContract();
      const workspaceRoot = resolveWorkspaceRoot(ctx, exec);

      if (args?.action === 'propose') {
        const contract = args.contract && typeof args.contract === 'object' ? args.contract : null;
        if (!contract || typeof contract.goal !== 'string' || !Array.isArray(contract.allowedPaths)) {
          return { ok: false, error: 'contract 必须包含 goal 和 allowedPaths。' };
        }
        const draft = {
          goal: contract.goal,
          allowedPaths: contract.allowedPaths.map(String),
          forbiddenPaths: Array.isArray(contract.forbiddenPaths) ? contract.forbiddenPaths.map(String) : [],
          acceptanceCriteria: Array.isArray(contract.acceptanceCriteria) ? contract.acceptanceCriteria.map(String) : [],
          assumptions: Array.isArray(contract.assumptions) ? contract.assumptions.map(String) : [],
          risks: Array.isArray(contract.risks) ? contract.risks.map(String) : []
        };
        const version = ++state.draftVersion;
        const mode = state.mode;
        resetApproval(state);
        state.draft = draft;
        // 只有提案之后产生的助手消息才算“已输出契约”，防止旧消息批准新版本。
        state.draftBaselineSeq = Number.isInteger(exec.agent?.session?.seq) ? exec.agent.session.seq : 0;
        // 锁定本提案之前的历史消息，避免重复消费用户撤销指令。
        state.proposalBaselineKeys = new Set(state.seenMessageKeys);
        persistState(key, state, store);

        const approval = mode === 'enforced' ? 'required' : 'not-requested';
        return {
          ...contractResponse(draft, version, mode, workspaceRoot, approval),
          nextAction: mode === 'enforced'
            ? 'Copy contractText as-is into a normal visible assistant message, including both fenced blocks: the opening title and final “◆ 结束 ◆”. End the turn to show the choices automatically, or call industrial_contract(action="request_approval") later. Do not write until approved.'
            : 'Copy the complete contractText as-is into a visible assistant message. No approval is required in this mode.'
        };
      }

      if (args?.action === 'request_approval') {
        if (!state.draft) {
          return { ok: false, error: '尚未提出契约，请先调用 industrial_contract(action="propose", contract=...)。' };
        }
        const draft = state.draft;
        const version = state.draftVersion;
        const mode = state.mode;
        if (mode !== 'enforced') {
          return {
            ...contractResponse(draft, version, mode, workspaceRoot, 'not-requested'),
            message: '当前模式不发起授权确认，无需调用 request_approval。'
          };
        }
        if (state.approved && state.approvedVersion === version) {
          return contractResponse(draft, version, mode, workspaceRoot, 'approved');
        }
        if (state.pendingApproval) {
          return contractResponse(draft, version, mode, workspaceRoot, 'waiting-for-user');
        }
        if (state.approvalFailure) {
          return {
            ...contractResponse(draft, version, mode, workspaceRoot, state.approvalFailure),
            ok: false,
            error: `当前版本的确认已结束（${state.approvalFailure}），不会自动重新弹窗；如需重新确认，请重新提出契约并先输出新版本契约。`
          };
        }
        const display = await contractDisplayInSession(exec.agent?.session, state, { workspaceRoot });
        if (state.mode === 'off') return disabledContract();
        if (states.get(key) !== state || state.draft !== draft || state.mode !== mode) {
          return contractResponse(draft, version, mode, workspaceRoot, 'superseded');
        }
        if (state.approved && state.approvedVersion === version) {
          return contractResponse(draft, version, mode, workspaceRoot, 'approved');
        }
        if (state.pendingApproval) {
          return contractResponse(draft, version, mode, workspaceRoot, 'waiting-for-user');
        }
        if (state.approvalFailure) {
          return { ...contractResponse(draft, version, mode, workspaceRoot, state.approvalFailure), ok: false };
        }
        if (!display.complete) {
          return {
            ...contractResponse(draft, version, mode, workspaceRoot, 'required'),
            ok: false,
            error: '请先在会话中用普通助手消息原样输出当前版本的完整 contractText（不能只列摘要、旧版或写在推理中）。',
            nextAction: 'Print the returned contractText verbatim as a visible assistant message, then end the turn or request approval in a later step.'
          };
        }

        const { approval, feedback } = await runContractApproval(ctx, exec, state, draft, version, mode, workspaceRoot);
        if (state.mode === 'off') return disabledContract();
        if (states.get(key) !== state) {
          return contractResponse(draft, version, mode, workspaceRoot, approval === 'approved' ? 'cancelled' : approval);
        }
        persistState(key, state, store);
        const response = contractResponse(draft, version, mode, workspaceRoot, approval);
        if (approval === 'revision-requested') response.nextAction = revisionPrompt(version, feedback);
        return response;
      }

      return {
        ok: true,
        status: state.approved ? 'approved' : state.draft ? 'proposed' : 'missing',
        version: state.draftVersion,
        approvedVersion: state.approved ? state.approvedVersion : 0,
        mode: state.mode,
        workspaceRoot: workspaceRoot ?? null,
        contract: state.draft,
        ...(state.draft ? { approval: approvalStatus(state) } : {})
      };
    }
  };
}

async function readRequestJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(String(chunk));
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(chunks.join(''));
  } catch {
    return {};
  }
}

export function apply(ctx, config = {}) {
  const states = new Map();
  const sessionModes = new Map();
  const store = createPersistedStore(defaultStoragePath(ctx, config));
  const disposers = [];
  const toolMasks = new Map();

  function clearToolMask(sessionId) {
    const mask = toolMasks.get(sessionId);
    toolMasks.delete(sessionId);
    mask?.dispose();
  }

  function syncToolMask(sessionId, mode, agent) {
    // 解除已有的限制只需要会话 ID，不依赖此刻能否查到 Agent。
    if (mode !== 'off') return clearToolMask(sessionId);
    const target = agent ?? ctx.get?.('agents')?.get(sessionId);
    if (!target || toolMasks.get(sessionId)?.agent === target) return;
    clearToolMask(sessionId);
    const dispose = target.ctx.tools.restrict({ deny: [CONTRACT_TOOL] });
    toolMasks.set(sessionId, { agent: target, dispose });
  }

  // restrict 登记在 Agent 作用域；插件单独重载时 Agent 仍可能存活。
  // Cordis 回收插件的 effect，不会调用普通 apply 返回的清理函数。
  const releaseSessionResources = ctx.effect(() => () => {
    const pending = [...states.values()].map((state) => state.pendingApproval);
    states.clear();
    pending.forEach((controller) => controller?.abort());
    for (const sessionId of toolMasks.keys()) clearToolMask(sessionId);
  }, 'industrial-development-mode: session resources');

  if (config.enabled !== false) {
    ctx.inject(['webServer'], (child) => {
      child.effect(() => child.webServer.register({
        kind: 'exact',
        path: '/industrial-development-mode/api',
        handler: async (req, res) => {
          const body = await readRequestJson(req);
          const sessionId = typeof body.sessionId === 'string' ? body.sessionId : '';
          const sendJson = (value, status = 200) => {
            res.writeHead(status, {
              'Content-Type': 'application/json; charset=utf-8',
              'Cache-Control': 'no-store'
            });
            res.end(JSON.stringify(value));
          };
          if (!sessionId) {
            sendJson({ ok: false, error: 'sessionId is required' }, 400);
            return;
          }

          const state = stateFor(states, sessionId, sessionModes, store);
          if (body.action === 'set' && MODES.has(body.mode) && state.mode !== body.mode) {
            const prevMode = state.mode;
            // Update tool declarations for the live Agent before publishing the new mode.
            syncToolMask(sessionId, body.mode);
            state.mode = body.mode;
            sessionModes.set(sessionId, state.mode);
            if (state.mode === 'off') {
              resetApproval(state);
              state.draft = null;
              state.draftBaselineSeq = 0;
              state.proposalBaselineKeys.clear();
            } else if (state.mode === 'enforced' && prevMode !== 'enforced') {
              resetApproval(state);
              state.proposalBaselineKeys = new Set(state.seenMessageKeys);
            } else if (prevMode !== state.mode && state.pendingApproval) {
              resetApproval(state, 'cancelled');
            }
            persistState(sessionId, state, store);
          }
          sendJson({ ok: true, mode: state.mode });
        }
      }), 'industrial-development-mode: session mode api');
    });

    disposers.push(ctx.systemPrompt.section({
      name: PROMPT_SECTION,
      order: 700,
      text({ session, agent } = {}) {
        const id = session?.id ?? agent?.id;
        if (!id) return '';
        const { mode } = stateFor(states, id, sessionModes, store);
        if (mode === 'off') return ''; // Empty section text withdraws prior active instructions.
        return mode === 'advisory' ? ADVISORY_PROMPT : ENFORCED_PROMPT;
      }
    }));

    disposers.push(ctx.tools.register(contractTool(ctx, states, sessionModes, store)));
    function applyAgentMode(agent) {
      if (!agent?.id) return;
      const { mode } = stateFor(states, agent, sessionModes, store);
      syncToolMask(agent.id, mode, agent);
    }
    disposers.push(ctx.on('agent/created', ({ agent }) => applyAgentMode(agent)));
    for (const agent of ctx.get?.('agents')?.list() ?? []) applyAgentMode(agent);

    disposers.push(ctx.tools.guard((exec) => {
      const state = stateFor(states, exec.agent, sessionModes, store);
      const workspaceRoot = resolveWorkspaceRoot(ctx, exec);
      return boundaryDenial(exec, state, workspaceRoot);
    }));

    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      const key = payload.agent?.id ?? 'unscoped';
      const state = stateFor(states, payload.agent, sessionModes, store);
      // 切到关闭时若查不到 Agent，在它的下一步补上限制。
      if (payload.agent?.id && state.mode === 'off') syncToolMask(key, state.mode, payload.agent);
      if (state.mode !== 'off' && await processPreStepMessages(state, payload, resolveWorkspaceRoot(ctx, payload)) && states.get(key) === state) {
        persistState(key, state, store);
      }
      return next();
    }));

    disposers.push(ctx.on('agent/turn-stopping', async (payload) => {
      const agent = payload?.agent;
      if (!agent?.id || !Number.isInteger(payload.turn)) return;
      const state = stateFor(states, agent, sessionModes, store);
      if (state.mode !== 'enforced' || !state.draft) return;
      const draft = state.draft;
      const version = state.draftVersion;
      if (state.approved && state.approvedVersion === version) return;
      if (state.pendingApproval || state.approvalFailure) return;
      const workspaceRoot = resolveWorkspaceRoot(ctx, { agent });
      const display = await contractDisplayInSession(agent.session, state, { workspaceRoot, turn: payload.turn });
      if (states.get(agent.id) !== state || state.mode !== 'enforced' || state.draft !== draft) return;
      if (state.approved || state.pendingApproval || state.approvalFailure || payload.signal?.aborted) return;

      const mode = state.mode;
      if (!display.complete) {
        if (display.repairable && state.displayRepairVersion !== version) {
          state.displayRepairVersion = version;
          persistState(agent.id, state, store);
          try {
            const { contractText } = contractResponse(draft, version, mode, workspaceRoot, 'required');
            agent.inject(displayRepairMessage(contractText, version));
          } catch {
            // 无可用续跑通道时保留待审批；仍可用显式请求取回权威文本。
          }
        }
        return;
      }
      const { approval, feedback } = await runContractApproval(
        ctx,
        { agent, signal: payload.signal },
        state,
        draft,
        version,
        mode,
        workspaceRoot
      );
      if (states.get(agent.id) !== state) return;
      persistState(agent.id, state, store);
      if (state.draft !== draft || state.mode !== 'enforced') return;
      if (approval === 'revision-requested' && state.approvalFailure === approval) {
        try {
          agent.inject({
            id: `${REVISION_ID_PREFIX}${randomUUID()}`,
            role: 'user',
            source: { kind: 'user' },
            content: [{ type: 'text', text: revisionPrompt(version, feedback) }]
          });
        } catch {
          // Without a continuation channel the draft stays unapproved.
        }
      } else if (approval === 'approved' && state.approvedVersion === version) {
        try {
          agent.inject(approvalContinuationMessage(version));
        } catch {
          // 无法续跑时仍保持已批准状态，由用户下一条消息继续。
        }
      }
    }));
  }

  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return;
    if (toolMasks.get(agent.id)?.agent === agent) clearToolMask(agent.id);
    const state = states.get(agent.id);
    states.delete(agent.id);
    state?.pendingApproval?.abort();
  }));

  return () => {
    releaseSessionResources();
    disposers.reverse().forEach((dispose) => dispose?.());
  };
}
