import path from 'node:path';

export const FILE_MUTATING_TOOLS = new Set([
  'apply_patch',
  'edit',
  'write',
  'str_replace_editor'
]);

export const SHELL_MUTATING_TOOLS = new Set([
  'pwsh',
  'bash',
  'terminal_send',
  'cua_run_code',
  'Bash'
]);

const IS_WINDOWS = process.platform === 'win32';

export const APPROVAL_TEXT = Object.freeze({
  approved: '已批准本版本。',
  'waiting-for-user': '等待用户在契约选项中确认。',
  'not-requested': '当前模式不要求批准。',
  rejected: '用户未同意本版本，写操作仍被拦截。',
  'revision-requested': '用户要求修改契约，未批准本版本。请先确认修改内容，再提交新版本。',
  cancelled: '审批已取消，写操作仍被拦截。',
  unavailable: '契约问答不可用，写操作仍被拦截。请在可交互的会话中重新提出契约。',
  revoked: '本版本的审批已撤销，写操作仍被拦截。',
  superseded: '此版本已被新契约替代，原审批失效。',
  required: '当前版本尚未批准。请先在会话中输出契约，再由用户选择「允许一次」确认。'
});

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

export function isMutatingCall(exec) {
  if (!exec || typeof exec.name !== 'string') return false;
  if (exec.name === 'str_replace_editor') {
    return exec.arguments?.command !== 'view';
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

function isAbsoluteAny(value) {
  return value.startsWith('/') || /^[a-zA-Z]:\//.test(value);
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
  const resolvedAbs = isAbsoluteAny(normalized)
    ? normalized
    : normalizeRawPath(`${normRoot}/${normalized}`);
  const cmpRoot = canonicalForCompare(normRoot);
  const cmpAbs = canonicalForCompare(resolvedAbs);
  if (cmpAbs === cmpRoot) return '.';
  if (cmpAbs.startsWith(`${cmpRoot}/`)) return resolvedAbs.slice(normRoot.length + 1);
  return resolvedAbs;
}

function globToRegExp(pattern) {
  let regex = '^';
  let i = 0;
  while (i < pattern.length) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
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
  return new RegExp(`${regex}$`, IS_WINDOWS ? 'i' : '');
}

export function matchesPattern(candidateRaw, patternRaw, workspaceRoot) {
  const candidate = resolveCandidatePath(candidateRaw, workspaceRoot);
  if (!candidate) return false;
  const trimmedPattern = String(patternRaw ?? '').trim().replace(/^['"`]+|['"`]+$/g, '').replace(/\\/g, '/');
  if (!trimmedPattern) return false;
  const isDirSlash = trimmedPattern.endsWith('/') && !trimmedPattern.endsWith('**/');
  const effectiveRaw = isDirSlash ? `${trimmedPattern}**` : trimmedPattern;
  const pattern = resolveCandidatePath(effectiveRaw, workspaceRoot);
  if (isAbsoluteAny(candidate) !== isAbsoluteAny(pattern)) return false;
  if (!/[*?]/.test(pattern)) return canonicalForCompare(candidate) === canonicalForCompare(pattern);
  if (pattern.endsWith('/**')) {
    const prefix = pattern.slice(0, -3);
    const cmpCand = canonicalForCompare(candidate);
    const cmpPrefix = canonicalForCompare(prefix);
    if (cmpCand === cmpPrefix || cmpCand.startsWith(`${cmpPrefix}/`)) return true;
  }
  return globToRegExp(pattern).test(candidate);
}

export function matchesAnyPattern(candidate, patterns, workspaceRoot) {
  return Array.isArray(patterns) && patterns.some((pattern) => matchesPattern(candidate, pattern, workspaceRoot));
}

export function extractPatchPaths(patchText) {
  if (typeof patchText !== 'string' || !patchText.trim()) return [];
  const found = [];
  const seen = new Set();
  const push = (raw) => {
    const cleaned = normalizeRawPath(raw);
    if (!cleaned || cleaned === '/dev/null' || cleaned === 'dev/null' || seen.has(cleaned)) return;
    seen.add(cleaned);
    found.push(cleaned);
  };
  for (const rawLine of patchText.split(/\r?\n/)) {
    const line = rawLine.trim();
    const dshMatch = line.match(/^\*\*\*\s+(?:Add File|Update File|Delete File|Move to):\s*(.+)$/i);
    if (dshMatch) {
      push(dshMatch[1]);
      continue;
    }
    const diffMatch = line.match(/^(?:\+\+\+|---)\s+(?:[ab]\/)?([^\t]+?)(?:\t.*)?$/);
    if (diffMatch && diffMatch[1] !== '/dev/null') push(diffMatch[1].trim());
  }
  return found;
}

function looksLikePath(value) {
  const normalized = normalizeRawPath(value);
  return Boolean(normalized && normalized !== '.' && normalized !== '..' && (normalized.includes('/') || /\.[a-z0-9]{1,10}$/i.test(normalized)));
}

export function extractShellWriteTargets(commandText) {
  if (typeof commandText !== 'string' || !commandText.trim()) return [];
  const targets = [];
  const seen = new Set();
  const add = (raw) => {
    const cleaned = String(raw ?? '').trim().replace(/^['"`]+|['"`]+$/g, '');
    if (!cleaned || cleaned.startsWith('-') || cleaned.startsWith('$') || cleaned.startsWith('&') || /^\/dev\/null$/i.test(cleaned) || !looksLikePath(cleaned)) return;
    const normalized = normalizeRawPath(cleaned);
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      targets.push(normalized);
    }
  };
  for (const match of commandText.matchAll(/(?:^|[\s;])(?:\d?>>?)\s*(['"`][^'"`]+['"`]|[^\s;|&<>]+)/g)) add(match[1]);
  for (const match of commandText.matchAll(/\b(?:Set-Content|Add-Content|Out-File)\b[^\r\n;|&]*?(?:-(?:LiteralPath|Path|FilePath)\s+)?(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)/gi)) add(match[1]);
  for (const match of commandText.matchAll(/\btee\b(?:\s+-[a-zA-Z]+)*\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)/gi)) add(match[1]);
  for (const match of commandText.matchAll(/\b(?:rm|Remove-Item|del|mv|Move-Item|cp|Copy-Item)\b(?:\s+-[a-zA-Z]+(?:\s+[^\s;|&]+)?)*\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*)(?:\s+(['"`][^'"`]+['"`]|[^\s;|&-][^\s;|&]*))?/gi)) {
    add(match[1]);
    add(match[2]);
  }
  return targets;
}

function extractDirectFilePaths(args) {
  const paths = [];
  const walk = (value, key = '') => {
    if (typeof value === 'string' && ['path', 'file_path', 'filePath', 'target', 'target_file', 'destination', 'old_path', 'new_path'].includes(key)) {
      const normalized = normalizeRawPath(value);
      if (normalized) paths.push(normalized);
      return;
    }
    if (Array.isArray(value)) return value.forEach((item) => walk(item, key));
    if (value && typeof value === 'object') Object.entries(value).forEach(([childKey, child]) => walk(child, childKey));
  };
  walk(args);
  return paths;
}

function extractShellCwd(args) {
  if (!args || typeof args !== 'object') return undefined;
  for (const key of ['cwd', 'directory', 'workdir', 'workingDirectory']) {
    if (typeof args[key] === 'string' && args[key].trim()) return args[key].trim();
  }
  return undefined;
}

export function boundaryDenial(exec, state, workspaceRoot) {
  if (!exec?.agent || !isMutatingCall(exec)) return undefined;
  if (state.mode === 'off' || state.mode === 'advisory') return undefined;
  if (!state.draft) return { reason: '工业化开发模式要求先生成开发契约。' };
  if (!state.approved || state.approvedVersion !== state.draftVersion) {
    const approvalStatus = state.pendingApproval ? 'waiting-for-user' : (state.approvalFailure ?? 'required');
    return { reason: `开发契约尚未获得用户批准。${APPROVAL_TEXT[approvalStatus]}` };
  }
  const allowedPaths = Array.isArray(state.draft.allowedPaths) ? state.draft.allowedPaths : [];
  const forbiddenPaths = Array.isArray(state.draft.forbiddenPaths) ? state.draft.forbiddenPaths : [];
  if (allowedPaths.length === 0) return { reason: '开发契约没有允许修改路径，工业化开发模式拒绝写操作。' };

  if (FILE_MUTATING_TOOLS.has(exec.name)) {
    const paths = exec.name === 'apply_patch'
      ? extractPatchPaths(exec.arguments?.input ?? exec.arguments?.patch ?? '')
      : extractDirectFilePaths(exec.arguments);
    if (paths.length === 0) {
      const detail = exec.name === 'apply_patch' ? '未能解析出任何目标文件路径' : '未提供明确的目标文件路径';
      return { reason: `工具 ${exec.name} ${detail}，工业化开发模式拒绝执行。` };
    }
    const forbiddenHit = paths.filter((item) => matchesAnyPattern(item, forbiddenPaths, workspaceRoot));
    if (forbiddenHit.length) return { reason: `工具 ${exec.name} 试图修改契约禁止路径：${forbiddenHit.slice(0, 5).join(', ')}` };
    const outside = paths.filter((item) => !matchesAnyPattern(item, allowedPaths, workspaceRoot));
    if (outside.length) return { reason: `工具 ${exec.name} 试图访问契约允许范围之外的路径：${outside.slice(0, 5).join(', ')}` };
    return undefined;
  }

  const rawCwd = extractShellCwd(exec.arguments);
  const resolvedCwd = rawCwd ? resolveCandidatePath(rawCwd, workspaceRoot) : '.';
  if (resolvedCwd !== '.') {
    if (matchesAnyPattern(resolvedCwd, forbiddenPaths, workspaceRoot)) return { reason: `工具 ${exec.name} 的工作目录命中契约禁止路径：${rawCwd}` };
    if (isAbsoluteAny(resolvedCwd) && !matchesAnyPattern(resolvedCwd, allowedPaths, workspaceRoot)) return { reason: `工具 ${exec.name} 试图在工作区外目录执行：${rawCwd}` };
  }
  const commandText = [exec.arguments?.command, exec.arguments?.input, exec.arguments?.code, exec.arguments?.script]
    .filter((value) => typeof value === 'string' && value.trim()).join('\n');
  const basePrefix = resolvedCwd && resolvedCwd !== '.' && !isAbsoluteAny(resolvedCwd) ? `${resolvedCwd}/` : '';
  const shellTargets = extractShellWriteTargets(commandText).map((target) => !isAbsoluteAny(target) && basePrefix ? `${basePrefix}${target}` : target);
  const forbiddenHit = shellTargets.filter((item) => matchesAnyPattern(item, forbiddenPaths, workspaceRoot));
  if (forbiddenHit.length) return { reason: `工具 ${exec.name} 的命令试图修改契约禁止路径：${forbiddenHit.slice(0, 5).join(', ')}` };
  const outside = shellTargets.filter((item) => !matchesAnyPattern(item, allowedPaths, workspaceRoot));
  if (outside.length) return { reason: `工具 ${exec.name} 的命令试图修改契约允许范围之外的路径：${outside.slice(0, 5).join(', ')}` };
  return undefined;
}
