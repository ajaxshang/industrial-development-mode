import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const inject = ['systemPrompt', 'tools'];

const FILE_MUTATING_TOOLS = new Set([
  'apply_patch',
  'edit',
  'write',
  'str_replace_editor'
]);

const SHELL_MUTATING_TOOLS = new Set([
  'pwsh',
  'bash',
  'terminal_send',
  'cua_run_code'
]);

const CONTRACT_TOOL = 'industrial_contract';
const CONTRACT_QUESTION_ID = 'industrial-contract';
const CONTRACT_APPROVE = '允许一次';
const CONTRACT_REJECT = '拒绝';
const PROMPT_SECTION = 'industrial-development-mode';
const DEFAULT_MODE = 'enforced';
const MODES = new Set(['enforced', 'advisory', 'off']);
const REQUEST_FAILURES = new Set(['rejected', 'cancelled', 'unavailable']);
const APPROVAL_FAILURES = new Set([...REQUEST_FAILURES, 'revoked']);
const APPROVAL_TEXT = {
  approved: '已批准本版本。',
  'waiting-for-user': '等待用户在原生确认卡片上选择允许或拒绝。',
  'not-requested': '当前模式不要求批准。',
  rejected: '审批未通过（用户拒绝或关闭了确认卡片），写操作仍被拦截。如需重审，请重新提出契约。',
  cancelled: '审批已取消，写操作仍被拦截。',
  unavailable: '原生确认卡片或交互界面不可用，写操作仍被拦截。请在已打开且可交互的会话中重新提出契约。',
  revoked: '本版本的审批已撤销，写操作仍被拦截。',
  superseded: '此版本已被新契约替代，原审批失效。',
  required: '当前版本尚未批准。请先在会话中输出契约，再由用户点击「允许一次」确认。'
};
const MAX_PERSISTED_SESSIONS = 200;
const IS_WINDOWS = process.platform === 'win32';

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
    consumedRevocations: [...state.consumedRevocations].slice(-50)
  };
}

function createRuntimeState(saved, fallbackMode) {
  const mode = MODES.has(saved?.mode) ? saved.mode : (MODES.has(fallbackMode) ? fallbackMode : DEFAULT_MODE);
  const draftVersion = Number.isInteger(saved?.draftVersion) ? saved.draftVersion : (saved?.draft ? 1 : 0);
  const approved = Boolean(saved?.approved && saved?.draft && saved.approvedVersion === draftVersion);
  const consumedRevocations = saved?.consumedRevocations ?? saved?.consumedApprovals;
  return {
    draft: saved?.draft ?? null,
    approved,
    mode,
    draftVersion,
    approvedVersion: approved ? draftVersion : 0,
    approvalFailure: APPROVAL_FAILURES.has(saved?.approvalFailure) ? saved.approvalFailure : null,
    draftBaselineSeq: Number.isInteger(saved?.draftBaselineSeq) ? saved.draftBaselineSeq : 0,
    pendingApproval: null,
    seenMessageKeys: new Set(),
    proposalBaselineKeys: new Set(),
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

export function textOf(message) {
  if (!message) return '';
  if (typeof message.content === 'string') return message.content;
  if (Array.isArray(message.content)) {
    return message.content
      .map((part) => (typeof part === 'string' ? part : (part?.text ?? '')))
      .join(' ');
  }
  return '';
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

function messageKey(message, turn, step, index) {
  if (typeof message?.id === 'string' && message.id) return `id:${message.id}`;
  const content = textOf(message);
  return `t${turn ?? 0}:s${step ?? 0}:i${index}:${content}`;
}

export function isMutatingCall(exec) {
  if (!exec || typeof exec.name !== 'string') return false;
  if (exec.name === 'str_replace_editor') {
    const command = exec.arguments?.command;
    if (command === 'view') return false;
    return true;
  }
  return FILE_MUTATING_TOOLS.has(exec.name) || SHELL_MUTATING_TOOLS.has(exec.name);
}

export function normalizeRawPath(value) {
  let cleaned = String(value ?? '')
    .trim()
    .replace(/^['"`]+|['"`]+$/g, '')
    .replace(/\\/g, '/');
  if (!cleaned) return '';
  if (/^[a-zA-Z]:\//.test(cleaned)) {
    const drive = cleaned.slice(0, 2);
    const rest = path.posix.normalize(cleaned.slice(2));
    return `${IS_WINDOWS ? drive.toLowerCase() : drive}${rest.startsWith('/') ? rest : `/${rest}`}`;
  }
  cleaned = path.posix.normalize(cleaned);
  if (cleaned === '.') return '.';
  return cleaned.replace(/^\.\//, '');
}

function isAbsoluteAny(p) {
  return p.startsWith('/') || /^[a-zA-Z]:\//.test(p);
}

function canonicalForCompare(value) {
  return IS_WINDOWS ? value.toLowerCase() : value;
}

export function resolveCandidatePath(rawPath, workspaceRoot) {
  const normalized = normalizeRawPath(rawPath);
  if (!normalized) return '';
  if (!workspaceRoot) return normalized;

  const normRoot = normalizeRawPath(workspaceRoot).replace(/\/+$/, '');
  if (!normRoot) return normalized;

  let resolvedAbs;
  if (isAbsoluteAny(normalized)) {
    resolvedAbs = normalized;
  } else {
    resolvedAbs = normalizeRawPath(`${normRoot}/${normalized}`);
  }

  const cmpRoot = canonicalForCompare(normRoot);
  const cmpAbs = canonicalForCompare(resolvedAbs);

  if (cmpAbs === cmpRoot) return '.';
  if (cmpAbs.startsWith(`${cmpRoot}/`)) {
    return resolvedAbs.slice(normRoot.length + 1);
  }
  return resolvedAbs;
}

function globToRegExp(pattern) {
  let regex = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        // 处理 /**/ 或末尾 /** 或开头 **/
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 3;
          continue;
        }
        regex += '.*';
        i += 2;
        continue;
      }
      regex += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      regex += '[^/]';
      i += 1;
      continue;
    }
    regex += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    i += 1;
  }
  regex += '$';
  return new RegExp(regex, IS_WINDOWS ? 'i' : '');
}

export function matchesPattern(candidateRaw, patternRaw, workspaceRoot) {
  const candidate = resolveCandidatePath(candidateRaw, workspaceRoot);
  if (!candidate) return false;

  const trimmedPattern = String(patternRaw ?? '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
  if (!trimmedPattern) return false;

  const isDirSlash = trimmedPattern.endsWith('/') && !trimmedPattern.endsWith('**/');
  const effectiveRaw = isDirSlash ? `${trimmedPattern}**` : trimmedPattern;
  const pattern = resolveCandidatePath(effectiveRaw, workspaceRoot);

  // 防止工作区外的绝对路径被相对模式匹配
  if (isAbsoluteAny(candidate) !== isAbsoluteAny(pattern)) return false;

  if (!/[*?]/.test(pattern)) {
    const cmpCand = canonicalForCompare(candidate);
    const cmpPat = canonicalForCompare(pattern);
    return cmpCand === cmpPat;
  }

  // 支持 `dir/**` 同时匹配 `dir` 本身及其下所有文件（包括直接子文件）
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    const cmpCand = canonicalForCompare(candidate);
    const cmpPrefix = canonicalForCompare(prefix);
    if (cmpCand === cmpPrefix || cmpCand.startsWith(`${cmpPrefix}/`)) return true;
  }

  return globToRegExp(pattern).test(candidate);
}

export function matchesAnyPattern(candidate, patterns, workspaceRoot) {
  return Array.isArray(patterns) && patterns.some((pat) => matchesPattern(candidate, pat, workspaceRoot));
}

export function extractPatchPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const cleaned = normalizeRawPath(raw);
    if (!cleaned || cleaned === '/dev/null' || cleaned === 'dev/null') return;
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      found.push(cleaned);
    }
  };

  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const dshMatch = line.match(/^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/i);
    if (dshMatch) {
      push(dshMatch[1]);
      continue;
    }
    const diffMatch = line.match(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t]+?)(?:\t.*)?$/);
    if (diffMatch) {
      const target = diffMatch[1].trim();
      if (target && target !== '/dev/null') push(target);
    }
  }
  return found;
}

function looksLikePath(value) {
  const normalized = normalizeRawPath(value);
  if (!normalized || normalized === '.' || normalized === '..') return false;
  return normalized.includes('/') || /\.[a-z0-9]{1,10}$/i.test(normalized);
}

function extractDirectFilePaths(args) {
  const paths = [];
  function walk(value, key = '') {
    if (typeof value === 'string' && ['path', 'file_path', 'filePath', 'target', 'target_file', 'destination', 'old_path', 'new_path'].includes(key)) {
      const norm = normalizeRawPath(value);
      if (norm) paths.push(norm);
      return;
    }
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, key));
      return;
    }
    if (value && typeof value === 'object') {
      Object.entries(value).forEach(([childKey, child]) => walk(child, childKey));
    }
  }
  walk(args);
  return paths;
}

function extractShellCwd(args) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of ['cwd', 'directory', 'workdir', 'workingDirectory']) {
    if (typeof args[key] === 'string' && args[key].trim()) {
      return args[key].trim();
    }
  }
  return undefined;
}

export function extractShellWriteTargets(commandText) {
  if (typeof commandText !== 'string' || !commandText.trim()) return [];
  const targets = [];
  const seen = new Set();
  const add = (raw) => {
    const cleaned = String(raw ?? '').trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('$') || cleaned.startsWith('&') || /^\/dev\/null$/i.test(cleaned)) {
      return;
    }
    if (!looksLikePath(cleaned)) return;
    const norm = normalizeRawPath(cleaned);
    if (norm && !seen.has(norm)) {
      seen.add(norm);
      targets.push(norm);
    }
  };

  // 重定向目标：> file, >> file, 1> file
  for (const m of commandText.matchAll(/(?:^|[\s;])(?:\d?>>?)\s*(['"`][^'"`]+['"`]|[^\s;|&<>]+)/g)) {
    add(m[1]);
  }
  // PowerShell 写文件 cmdlet：Set-Content / Add-Content / Out-File / sc / ac
  for (const m of commandText.matchAll(/\b(?:Set-Content|Add-Content|Out-File)\b[^\r\n;|&]*?(?:-(?:LiteralPath|Path|FilePath)\s+)?(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)/gi)) {
    add(m[1]);
  }
  // tee 目标
  for (const m of commandText.matchAll(/\btee\b(?:\s+-[a-zA-Z]+)*\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)/gi)) {
    add(m[1]);
  }
  // 显式删除/移动/复制目标：rm / Remove-Item / del / mv / Move-Item / cp / Copy-Item
  for (const m of commandText.matchAll(/\b(?:rm|Remove-Item|del|mv|Move-Item|cp|Copy-Item)\b(?:\s+-[a-zA-Z]+(?:\s+[^\s;|&]+)?)*\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)(?:\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*))?/gi)) {
    add(m[1]);
    if (m[2]) add(m[2]);
  }
  return targets;
}

function resolveWorkspaceRoot(ctx, exec) {
  try {
    const wd = ctx?.get?.('workingDirectory');
    if (wd && exec?.agent?.session) {
      const dir = wd.get(exec.agent.session);
      if (typeof dir === 'string' && dir.trim()) return dir.trim();
    }
  } catch {
    // 无 workingDirectory 服务或 session 未初始化时降级
  }
  return undefined;
}

export function boundaryDenial(exec, state, workspaceRoot) {
  if (!exec?.agent || !isMutatingCall(exec)) return undefined;
  if (state.mode === 'off' || state.mode === 'advisory') return undefined;

  if (!state.draft) {
    return {
      reason: '工业化开发模式要求先生成开发契约。只读检查请使用 read、glob、grep；执行 shell/终端或写文件前先调用 industrial_contract(action="propose", contract=...)。'
    };
  }
  if (!state.approved || state.approvedVersion !== state.draftVersion) {
    return {
      reason: `开发契约尚未获得用户批准。${APPROVAL_TEXT[approvalStatus(state)]}`
    };
  }

  const allowedPaths = Array.isArray(state.draft.allowedPaths) ? state.draft.allowedPaths : [];
  const forbiddenPaths = Array.isArray(state.draft.forbiddenPaths) ? state.draft.forbiddenPaths : [];
  if (allowedPaths.length === 0) {
    return { reason: '开发契约没有允许修改路径，工业化开发模式拒绝写操作。' };
  }

  // 1. 直接文件写入工具：必须解析出明确目标路径，且全部满足“不命中禁止路径 + 命中允许路径”
  if (FILE_MUTATING_TOOLS.has(exec.name)) {
    let paths = [];
    if (exec.name === 'apply_patch') {
      const patchText = exec.arguments?.input ?? exec.arguments?.patch ?? '';
      paths = extractPatchPaths(patchText);
      if (paths.length === 0) {
        return { reason: '工具 apply_patch 未能解析出任何目标文件路径，工业化开发模式拒绝执行。' };
      }
    } else {
      paths = extractDirectFilePaths(exec.arguments);
      if (paths.length === 0) {
        return { reason: `工具 ${exec.name} 未提供明确的目标文件路径，工业化开发模式拒绝执行。` };
      }
    }

    const forbiddenHit = paths.filter((p) => matchesAnyPattern(p, forbiddenPaths, workspaceRoot));
    if (forbiddenHit.length > 0) {
      return {
        reason: `工具 ${exec.name} 试图修改契约禁止路径：${forbiddenHit.slice(0, 5).join(', ')}`
      };
    }

    const outside = paths.filter((p) => !matchesAnyPattern(p, allowedPaths, workspaceRoot));
    if (outside.length > 0) {
      return {
        reason: `工具 ${exec.name} 试图访问契约允许范围之外的路径：${outside.slice(0, 5).join(', ')}`
      };
    }
    return undefined;
  }

  // 2. Shell / 终端类工具：
  //    - 允许在工作区根目录（'.'）运行构建/测试命令，避免误杀；
  //    - 若指定了工作区外的 cwd 或禁止目录 cwd，则拒绝；
  //    - 同时检查命令中可识别的显式写/删/移目标路径，防止绕过文件边界。
  if (SHELL_MUTATING_TOOLS.has(exec.name)) {
    const rawCwd = extractShellCwd(exec.arguments);
    if (rawCwd) {
      const resolvedCwd = resolveCandidatePath(rawCwd, workspaceRoot);
      if (resolvedCwd !== '.') {
        if (matchesAnyPattern(resolvedCwd, forbiddenPaths, workspaceRoot)) {
          return {
            reason: `工具 ${exec.name} 的工作目录命中契约禁止路径：${rawCwd}`
          };
        }
        if (isAbsoluteAny(resolvedCwd) && !matchesAnyPattern(resolvedCwd, allowedPaths, workspaceRoot)) {
          return {
            reason: `工具 ${exec.name} 试图在工作区外目录执行：${rawCwd}`
          };
        }
      }
    }

    const commandText = [
      exec.arguments?.command,
      exec.arguments?.input,
      exec.arguments?.code,
      exec.arguments?.script
    ].filter((s) => typeof s === 'string' && s.trim()).join('\n');

    const commandBase = rawCwd ? resolveCandidatePath(rawCwd, workspaceRoot) : '.';
    const basePrefix = commandBase && commandBase !== '.' && !isAbsoluteAny(commandBase) ? `${commandBase}/` : '';
    const shellTargets = extractShellWriteTargets(commandText).map((target) => (
      !isAbsoluteAny(target) && basePrefix ? `${basePrefix}${target}` : target
    ));

    if (shellTargets.length > 0) {
      const forbiddenHit = shellTargets.filter((p) => matchesAnyPattern(p, forbiddenPaths, workspaceRoot));
      if (forbiddenHit.length > 0) {
        return {
          reason: `工具 ${exec.name} 的命令试图修改契约禁止路径：${forbiddenHit.slice(0, 5).join(', ')}`
        };
      }
      const outside = shellTargets.filter((p) => !matchesAnyPattern(p, allowedPaths, workspaceRoot));
      if (outside.length > 0) {
        return {
          reason: `工具 ${exec.name} 的命令试图修改契约允许范围之外的路径：${outside.slice(0, 5).join(', ')}`
        };
      }
    }
  }

  return undefined;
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

function processPreStepRevocation(state, payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const turn = payload?.turn ?? 0;
  const step = payload?.step ?? 0;
  let changed = false;

  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (!isUserMessage(msg)) continue;
    const key = messageKey(msg, turn, step, i);
    state.seenMessageKeys.add(key);

    if (!state.draft) continue;
    // 聊天消息仅能撤销，不能授予写权限；历史撤销也不能影响后续提案。
    if (state.proposalBaselineKeys.has(key) || state.consumedRevocations.has(key) || !isRevokeMessage(msg)) continue;

    state.consumedRevocations.add(key);
    if (state.approved || state.pendingApproval) resetApproval(state, 'revoked');
    changed = true;
  }
  return changed;
}

function contractLines(draft, version, mode, workspaceRoot) {
  return [
    `版本：v${version}`,
    `模式：${mode}`,
    `工作区：${workspaceRoot || '（未识别）'}`,
    `目标：${draft.goal}`,
    `允许修改：${draft.allowedPaths.map((value) => JSON.stringify(value)).join('、') || '（未设置）'}`,
    `禁止修改：${draft.forbiddenPaths.map((value) => JSON.stringify(value)).join('、') || '（未设置）'}`,
    `验收标准：${draft.acceptanceCriteria.join('；') || '（未设置）'}`,
    `假设：${draft.assumptions.join('；') || '（无）'}`,
    `风险：${draft.risks.join('；') || '（无）'}`
  ];
}

function contractQuestionDetail(lines) {
  return ['工业化开发契约', ...lines.map((line) => `- ${line}`), '', '状态：等待用户确认'].join('\n');
}

function approvalOutcomeFromAnswer(answer) {
  if (!answer || answer.id !== CONTRACT_QUESTION_ID) return 'rejected';
  if (typeof answer.custom === 'string' && answer.custom.trim()) return 'rejected';
  const selected = Array.isArray(answer.selected) ? answer.selected : [];
  return selected.length === 1 && selected[0] === CONTRACT_APPROVE ? 'allowed-once' : 'rejected';
}

function failureOutcomeFromError(error, signal) {
  if (signal.aborted) return 'cancelled';
  const code = error?.code;
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') return 'cancelled';
  return 'unavailable';
}

async function requestContractApproval(ctx, exec, lines, controller) {
  const signal = exec.signal ? AbortSignal.any([controller.signal, exec.signal]) : controller.signal;
  if (signal.aborted) return 'cancelled';
  try {
    // 与 CUA 的系统输入确认相同：走 userQuestions 的 approval 意图，不受会话 approval 策略的 never 自动拒绝影响。
    const service = ctx.get?.('userQuestions');
    if (!exec.agent?.id || !service || typeof service.ask !== 'function') return 'unavailable';
    const result = await service.ask({
      agent: exec.agent,
      signal,
      questions: [{
        id: CONTRACT_QUESTION_ID,
        question: '是否批准上方已输出的工业化开发契约？',
        detail: contractQuestionDetail(lines),
        options: [{ label: CONTRACT_APPROVE }, { label: CONTRACT_REJECT }],
        intent: {
          kind: 'approval',
          approve: CONTRACT_APPROVE,
          reject: CONTRACT_REJECT,
          subject: { name: '工业化开发模式' },
          display: {
            question: {
              en: 'Approve the industrial development contract shown above?',
              zh: '是否批准上方已输出的工业化开发契约？'
            },
            approve: {
              en: 'Allow once',
              zh: CONTRACT_APPROVE
            }
          }
        }
      }]
    });
    if (signal.aborted) return 'cancelled';
    const answers = Array.isArray(result?.answers) ? result.answers : [];
    if (answers.length !== 1) return 'rejected';
    return approvalOutcomeFromAnswer(answers[0]);
  } catch (error) {
    // 交互失败、界面缺失或用户取消都不授予写权限。
    return failureOutcomeFromError(error, signal);
  }
}

async function readSessionEvents(session) {
  if (!session) return [];
  try {
    if (typeof session.readEvents === 'function') return await session.readEvents();
    if (typeof session.snapshotEvents === 'function') return session.snapshotEvents();
    if (Array.isArray(session.events)) return session.events;
  } catch {
    // 会话事件不可读时按“尚未输出契约”处理，继续拦截授权。
  }
  return [];
}

function contractIsVisible(text, draft) {
  if (typeof text !== 'string' || !text.includes('工业化开发契约')) return false;
  const haystack = text.replace(/\\/g, '');
  if (!haystack.includes(draft.goal.replace(/\\/g, ''))) return false;
  const values = [
    ...draft.allowedPaths,
    ...draft.forbiddenPaths,
    ...draft.acceptanceCriteria,
    ...draft.assumptions,
    ...draft.risks
  ].filter((value) => typeof value === 'string' && value.trim());
  return values.every((value) => haystack.includes(value.replace(/\\/g, '')));
}

async function contractPrintedInSession(session, state) {
  const events = await readSessionEvents(session);
  const baseline = Number.isInteger(state.draftBaselineSeq) ? state.draftBaselineSeq : 0;
  for (let i = events.length - 1; i >= 0; i -= 1) {
    const event = events[i];
    if (!event || event.type !== 'assistant/message') continue;
    if (typeof event.seq === 'number' && event.seq < baseline) break;
    const message = event.data?.message ?? event.data;
    if (contractIsVisible(textOf(message), state.draft)) {
      return true;
    }
  }
  return false;
}

function contractResponse(draft, version, mode, workspaceRoot, approval) {
  const lines = contractLines(draft, version, mode, workspaceRoot);
  return {
    ok: true,
    status: approval === 'approved' ? 'approved' : approval === 'superseded' ? 'superseded' : 'proposed',
    version,
    mode,
    workspaceRoot: workspaceRoot ?? null,
    contract: draft,
    contractText: [
      '## 工业化开发契约',
      ...lines.map((line) => `- ${line}`),
      '',
      `状态：${APPROVAL_TEXT[approval]}`
    ].join('\n'),
    approval
  };
}

function contractTool(ctx, states, sessionModes, store) {
  return {
    name: CONTRACT_TOOL,
    description: '提出、查看或请求确认工业化开发契约。propose 只生成并返回契约文本，不弹窗；必须先在会话中完整输出契约，再调用 action="request_approval" 弹出原生确认卡片。强制模式下只有用户允许当前版本才能写操作。',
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
            ? 'Now visibly print the complete contract in the conversation under the heading “工业化开发契约”. Only after that assistant message is visible, call industrial_contract(action="request_approval") to open the confirmation card; do not write until it returns approved.'
            : 'Visibly print the complete contract in the conversation. No confirmation card is required in this mode.'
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
        if (!(await contractPrintedInSession(exec.agent?.session, state))) {
          return {
            ok: false,
            error: '请先在会话中用普通助手消息完整输出当前版本契约（包含“工业化开发契约”标题、目标和全部路径/验收标准/假设/风险），再调用 industrial_contract(action="request_approval")。',
            status: 'proposed',
            version,
            mode,
            approval: 'required',
            contract: draft
          };
        }

        const controller = new AbortController();
        state.pendingApproval = controller;
        const outcome = await requestContractApproval(ctx, exec, contractLines(draft, version, mode, workspaceRoot), controller);
        if (states.get(key) !== state || state.draft !== draft) {
          return contractResponse(draft, version, mode, workspaceRoot, state.draft !== draft ? 'superseded' : 'cancelled');
        }
        if (state.pendingApproval !== controller || state.mode !== mode) {
          return contractResponse(draft, version, mode, workspaceRoot, state.approvalFailure ?? 'cancelled');
        }
        state.pendingApproval = null;
        let approval;
        if (outcome === 'allowed-once' && resolveWorkspaceRoot(ctx, exec) === workspaceRoot) {
          state.approved = true;
          state.approvedVersion = version;
          approval = 'approved';
        } else {
          approval = outcome === 'allowed-once' ? 'cancelled' : outcome;
          state.approvalFailure = approval;
        }
        persistState(key, state, store);
        return contractResponse(draft, version, mode, workspaceRoot, approval);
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
          if (body.action === 'set' && MODES.has(body.mode)) {
            const prevMode = state.mode;
            state.mode = body.mode;
            sessionModes.set(sessionId, state.mode);
            if (state.mode === 'enforced' && prevMode !== 'enforced') {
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
      text: [
        'Industrial development mode is available with three user-selected modes: enforced, advisory, and off.',
        'In enforced or advisory mode, inspect the repository with read-only tools (read, glob, grep) and call industrial_contract(action="propose", contract=...) before writing.',
        'The contract must state the goal, allowedPaths, forbiddenPaths, acceptanceCriteria, assumptions, and risks.',
        'In enforced mode, do not write until the user approves the complete contract. In advisory mode, show the contract and explain risks, but the user may continue without approval.',
        'Calling industrial_contract(action="propose", ...) only creates the draft and returns its contractText; it does not show the confirmation card or wait for approval.',
        'After propose returns, first visibly print the complete contract in a normal assistant message under the heading “工业化开发契约”, showing goal, allowedPaths, forbiddenPaths, acceptanceCriteria, assumptions, risks, mode, version, and the current approval status; do not replace these fields with a summary.',
        'Only after that contract message is visible, call industrial_contract(action="request_approval") in a later tool call to open the native confirmation card. Never call propose and request_approval in the same assistant message.',
        'In enforced mode request_approval waits for the user to click “允许一次”; only an approved result of the current version authorizes writing.',
        'Before a contract exists or is approved in enforced mode, shell/terminal tools (pwsh, bash, terminal_send, cua_run_code) and file-mutating tools are blocked; use read, glob, grep and other read-only inspection tools for pre-contract checks.',
        'Never ask for a chat approval phrase, automatically retry a rejected or cancelled confirmation, or change the user’s DSH approval policy.',
        'Never expand the approved paths silently. If the contract is insufficient, stop and propose a revised contract.'
      ].join('\n')
    }));

    disposers.push(ctx.tools.register(contractTool(ctx, states, sessionModes, store)));
    disposers.push(ctx.tools.guard((exec) => {
      const state = stateFor(states, exec.agent, sessionModes, store);
      const workspaceRoot = resolveWorkspaceRoot(ctx, exec);
      return boundaryDenial(exec, state, workspaceRoot);
    }));

    disposers.push(ctx.on('agent/pre-step', async (payload, next) => {
      const key = payload.agent?.id ?? 'unscoped';
      const state = stateFor(states, payload.agent, sessionModes, store);
      if (processPreStepRevocation(state, payload)) {
        persistState(key, state, store);
      }
      return next();
    }));
  }

  disposers.push(ctx.on('agent/disposed', ({ agent }) => {
    if (!agent) return;
    const state = states.get(agent.id);
    states.delete(agent.id);
    state?.pendingApproval?.abort();
  }));

  return () => {
    const pending = [...states.values()].map((state) => state.pendingApproval);
    states.clear();
    pending.forEach((controller) => controller?.abort());
    disposers.reverse().forEach((dispose) => dispose?.());
  };
}
