import fs from 'node:fs';
import path from 'node:path';
import { resolveCandidatePath } from '../../packages/core/index.js';

// 只识别一个完整的字面量命令，不解释 shell 语法，也不根据工具描述猜测用途。
function words(command, shell) {
  if (typeof command !== 'string' || !/^[\w\p{Script=Han}@.:=/\\+ '"-]+$/u.test(command)) return;
  if (shell === 'bash' && command.includes('\\')) return;
  const tokens = command.trim().replaceAll('\\', '/').split(/ +/);
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!/['"]/.test(token)) continue;
    if (i === 0 || !/^(['"])[^'"]+\1$/.test(token)) return;
    tokens[i] = token.slice(1, -1);
  }
  return tokens;
}

const local = (value) => typeof value === 'string' && value.split('/').every(part =>
  /^[\w\p{Script=Han}][\w\p{Script=Han}.@+-]*$/u.test(part) && !part.endsWith('.'));
const relative = (value) => value?.replace(/^\.\//, '');
const output = (value) => local(value) && /^(?:build|dist|out|release|artifacts)\//i.test(value);
const artifact = (value) => local(value) && /(?:^|\/)(?:build|dist|out|release|artifacts)\/.+\.(?:apk|aab|aar|hap|app|har|hsp|ipa|zip)$/i.test(value);

// 返回显式输出路径；空数组表示由构建工具管理输出，undefined 表示不豁免。
function gradle(args) {
  let task = false;
  for (const arg of args) {
    if (/^--(?:no-daemon|daemon|offline|parallel|stacktrace|info|quiet|build-cache|no-build-cache|console=plain)$/.test(arg)) continue;
    const parts = arg.replace(/^:/, '').split(':');
    const name = parts.pop();
    if (!parts.every(part => /^[\w\p{Script=Han}][\w\p{Script=Han}.-]*$/u.test(part))) return;
    if (!/^(?:build|clean|check|assemble|bundle|test)$/.test(name)
      && !/^(?:assemble|bundle)(?:[A-Z]\w*)?(?:Release|Debug)(?:Aar)?$/.test(name)
      && !/^(?:compile[A-Z]\w*(?:Kotlin|JavaWithJavac)|test[A-Z]\w*UnitTest)$/.test(name)) return;
    task = true;
  }
  if (task) return [];
}

function hvigor(args) {
  let task = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:clean|build|assemble(?:App|Hap|Har|Hsp)|test|testLocal|testUnit)$/.test(arg)) task = true;
    else if (arg === '--mode') {
      if (!['project', 'module'].includes(args[++i])) return;
    } else if (arg === '-p') {
      if (!/^(?:module|product|buildMode|target|ohosTest|requiredDeviceType)=[\w-]+(?:@[\w-]+)?$/.test(args[++i])) return;
    } else if (!/^--(?:no-daemon|daemon|parallel|incremental|stacktrace|analyze=normal)$/.test(arg)) return;
  }
  if (task) return [];
}

const xcodeValues = new Map([
  ['-workspace', /\.xcworkspace$/], ['-project', /\.xcodeproj$/], ['-exportOptionsPlist', /\.plist$/],
  ['-scheme', /^[\w.-]+$/], ['-target', /^[\w.-]+$/], ['-configuration', /^[\w.-]+$/], ['-sdk', /^(?:iphoneos|iphonesimulator|macosx)[\d.]*$/]
]);
function xcode(args) {
  const targets = [];
  let task = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (/^(?:clean|build|test|archive|-exportArchive)$/.test(arg)) task = true;
    else if (arg === '-archivePath' || arg === '-exportPath' || arg === '-derivedDataPath') {
      const value = relative(args[++i]);
      if (!output(value) || (arg === '-archivePath' && !value.endsWith('.xcarchive'))) return;
      targets.push(value);
    } else if (arg === '-destination') {
      if (!/^generic\/platform=(?:iOS|macOS)$/.test(args[++i])) return;
    } else if (xcodeValues.has(arg)) {
      const value = args[++i];
      if (!local(value) || !xcodeValues.get(arg).test(value)) return;
    } else if (arg !== '-quiet') return;
  }
  if (task) return targets;
}

function delivery(tool, args) {
  if (tool === 'zip') {
    const [dest, ...sources] = args;
    if (output(dest) && /\.zip$/i.test(dest) && sources.length && sources.every(artifact)) return [dest];
    return;
  }
  const archive = tool === 'compress-archive';
  if (!archive && tool !== 'copy-item' && tool !== 'cp') return;
  if (tool !== 'cp') {
    if (/^-literalpath$|^-path$/i.test(args[0])) args.shift();
    if (args[1]?.toLowerCase() === (archive ? '-destinationpath' : '-destination')) args.splice(1, 1);
  }
  const [src, dest] = args;
  if (args.length !== 2 || !artifact(src) || !output(dest)) return;
  if (archive ? /\.zip$/i.test(dest) : path.extname(src) === path.extname(dest)) return [dest];
}

function outputs(tool, args) {
  if (/^(?:gradle|(?:\.\/)?gradlew(?:\.bat)?)$/.test(tool)) return gradle(args);
  if (/^(?:hvigor|(?:\.\/)?hvigorw(?:\.bat)?)$/.test(tool)) return hvigor(args);
  if (tool === 'xcodebuild') return xcode(args);
  if (tool === 'node' && args.length === 1 && args[0] === '--test') return [];
  if (/^(?:npm|pnpm|yarn)(?:\.cmd)?$/.test(tool)) {
    if (args[0] === 'run') args.shift();
    if (args.length === 1 && /^(?:build|package|test)(?::(?:debug|release|app|lib|android|ios|harmony|unit))?$/.test(args[0])) return [];
    return;
  }
  return delivery(tool.toLowerCase(), args.map(relative));
}

// 显式路径不能借工作区内的目录链接、联接点跳到外部。
function linked(root, relative) {
  let current = root;
  for (const part of relative.split('/')) {
    current = path.join(current, part);
    try {
      const info = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!info) return false;
      if (info.isSymbolicLink()) return true;
    } catch { return true; }
  }
  return false;
}

export function buildCommand(exec, root) {
  if (!root || !['pwsh', 'bash'].includes(exec.name)) return;
  const args = exec.arguments;
  if (!args || typeof args !== 'object' || ['input', 'code', 'script'].some(key => key in args)) return;
  const tokens = words(args.command, exec.name);
  if (!tokens) return;
  const [tool, ...params] = tokens;
  const targets = outputs(tool, params);
  if (!targets) return;
  const dirs = ['workdir', 'cwd', 'directory', 'workingDirectory'].filter(key => key in args);
  if (dirs.length > 1) return;
  const dir = dirs.length ? args[dirs[0]] : '.';
  if (typeof dir !== 'string' || !dir || dir.trim() !== dir || /['"`]|(?:^|[\\/])\.\.(?:[\\/]|$)/.test(dir)) return;
  const cwd = resolveCandidatePath(dir, root);
  if (cwd !== '.' && (!local(cwd) || linked(root, cwd))) return;
  const fromCwd = file => cwd === '.' ? file : `${cwd}/${file}`;
  for (const arg of tokens) {
    if ((arg.includes('/') || /\.(?:xcodeproj|xcworkspace|plist)$/.test(arg)) && linked(root, fromCwd(arg))) return;
  }
  return { cwd, targets: targets.map(fromCwd) };
}
