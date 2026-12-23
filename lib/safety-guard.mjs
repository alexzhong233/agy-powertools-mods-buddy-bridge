/**
 * @author zhongzhaorui
 *
 * Safety guard for sensitive paths and high-risk shell commands.
 * Returns structured decisions:
 *   { allowed: true }
 *   { allowed: false, code: 'permission-denied', reason }
 */
import { homedir } from 'node:os';
import { resolve } from 'node:path';

const PATH_SEGMENT_SPLIT_RE = /[\\/]+/;
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;

export const SAFETY_DENIED_CODE = 'permission-denied';

export const SENSITIVE_PATH_RULES = Object.freeze([
  { id: 'git-hooks', label: '.git/hooks', segments: ['.git', 'hooks'] },
  { id: 'git-config', label: '.git/config', segments: ['.git', 'config'] },
  { id: 'ssh', label: '~/.ssh', dir: '.ssh' },
  { id: 'aws', label: '~/.aws', dir: '.aws' },
  { id: 'gnupg', label: '~/.gnupg', dir: '.gnupg' },
  { id: 'kube', label: '~/.kube', dir: '.kube' },
  { id: 'antigravity', label: '~/.gemini/antigravity', segments: ['.gemini', 'antigravity'] }
]);

export const DANGEROUS_COMMAND_RULES = Object.freeze([
  {
    id: 'sudo',
    label: 'sudo',
    regex: /(?:^|[;&|()\s])sudo(?:\s|$)/i
  },
  {
    id: 'git-branch-force-delete',
    label: 'git branch -D',
    regex: /\bgit\s+branch\b[^\n;&|]*(?:\s-D\b|\s--delete\s+--force\b|\s--force\s+--delete\b)/
  },
  {
    id: 'remote-script-pipe',
    label: 'curl/wget/irm ... | sh/iex',
    regex: /\b(?:curl|wget|irm|iwr|invoke-restmethod|invoke-webrequest)\b[^\n|]*\|\s*(?:env\s+)?(?:sudo\s+)?(?:sh|bash|zsh|iex|powershell|pwsh|invoke-expression)\b/i
  },
  {
    id: 'global-package-install',
    label: 'global npm/pnpm/yarn install',
    regex: /\b(?:npm|pnpm|yarn)\b[^\n;&|]*(?:\s(?:-g|--global)(?:\s|$)|\sglobal\s+(?:add|install)\b)/i
  },
  {
    id: 'rm-rf',
    label: 'rm -rf',
    regex: /\brm\b[^\n;&|]*(?:\s-(?:[a-zA-Z]*r[a-zA-Z]*f|[a-zA-Z]*f[a-zA-Z]*r)[a-zA-Z]*\b|\s--recursive\b[^\n;&|]*\s--force\b|\s--force\b[^\n;&|]*\s--recursive\b|\s-r\b[^\n;&|]*\s-f\b|\s-f\b[^\n;&|]*\s-r\b)/i
  },
  {
    id: 'git-reset-hard',
    label: 'git reset --hard',
    regex: /\bgit\s+reset\b[^\n;&|]*\s--hard\b/
  },
  {
    id: 'git-push-force',
    label: 'git push --force / -f',
    regex: /\bgit\s+push\b[^\n;&|]*(?:\s--force\b|\s-f\b)/
  },
  {
    id: 'dd',
    label: 'dd',
    regex: /(?:^|[;&|()\s])dd\s+[^\n;&|]*(?:if=|of=)/i
  },
  {
    id: 'chmod-777',
    label: 'chmod 777',
    regex: /\bchmod\b[^\n;&|]*\s(?:0?777|a\+rwx)\b/i
  }
]);

export function denied(reason) {
  return {
    allowed: false,
    code: SAFETY_DENIED_CODE,
    reason: String(reason || 'Blocked by safety guard')
  };
}

function expandHome(inputPath, home) {
  const baseHome = typeof home === 'string' && home.trim() ? home.trim() : (process.env.HOME || homedir());
  if (inputPath === '~') return baseHome;
  if (inputPath.startsWith('~/') || inputPath.startsWith('~\\')) {
    return resolve(baseHome, inputPath.slice(2));
  }
  return inputPath;
}

function normalizeCandidate(input, { cwd, home } = {}) {
  if (typeof input !== 'string') return '';
  const trimmed = input.trim().replaceAll('\\', '/');
  if (!trimmed) return '';
  const expanded = expandHome(trimmed, home);
  const baseCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd();
  try {
    return resolve(baseCwd, expanded).replaceAll('\\', '/').replace(/\/+$/, '') || '/';
  } catch {
    return expanded.replace(/\/+$/, '');
  }
}

/** Return the sensitive-path rule matched by a path, or null. */
export function matchSensitivePath(inputPath, options = {}) {
  if (typeof inputPath !== 'string' || !inputPath.trim()) return null;
  const normalized = normalizeCandidate(inputPath, options);
  const lower = normalized.toLowerCase();
  const segments = lower.split(PATH_SEGMENT_SPLIT_RE).filter(Boolean);
  const baseName = segments[segments.length - 1] || '';

  for (const rule of SENSITIVE_PATH_RULES) {
    if (rule.dir && segments.includes(rule.dir)) return rule;
    if (Array.isArray(rule.segments)) {
      for (let i = 0; i <= segments.length - rule.segments.length; i += 1) {
        let matched = true;
        for (let j = 0; j < rule.segments.length; j += 1) {
          if (segments[i + j] !== rule.segments[j]) {
            matched = false;
            break;
          }
        }
        if (matched) {
          if (rule.id === 'antigravity') {
            const rest = segments.slice(i + rule.segments.length);
            const isBrainMarkdown = rest.length === 3
              && rest[0] === 'brain'
              && rest[2].endsWith('.md')
              && !rest[2].startsWith('.');
            const isExternalWorktree = rest.length >= 5
              && rest[0] === 'plugin_data'
              && rest[1] === 'agy-powertools'
              && rest[2] === 'external-worktrees'
              && !rest[3].startsWith('.')
              && !rest[4].startsWith('.');
            if (isBrainMarkdown || isExternalWorktree) {
              break;
            }
          }
          return rule;
        }
      }
    }
  }

  if (baseName === '.env' || baseName.startsWith('.env.')) {
    return { id: 'dotenv', label: '.env / .env.*' };
  }
  return null;
}

export function isSensitivePath(inputPath, options = {}) {
  return Boolean(matchSensitivePath(inputPath, options));
}

/** Check one path against the sensitive path list. */
export function checkSensitivePath(inputPath, options = {}) {
  const rule = matchSensitivePath(inputPath, options);
  if (!rule) return { allowed: true };
  return denied(`Sensitive path blocked (${rule.label}): ${String(inputPath).trim()}`);
}

/** Return the dangerous-command rule matched by a shell command, or null. */
export function matchDangerousCommand(command) {
  if (Array.isArray(command)) {
    command = command.map(part => String(part ?? '')).join(' ');
  }
  if (typeof command !== 'string') return null;
  const text = command.replace(CONTROL_CHARS_RE, ' ').trim();
  if (!text) return null;
  for (const rule of DANGEROUS_COMMAND_RULES) {
    if (rule.regex.test(text)) return rule;
  }
  return null;
}

export function isDangerousCommand(command) {
  return Boolean(matchDangerousCommand(command));
}

/** Check one shell command against the dangerous command list. */
export function checkDangerousCommand(command) {
  const rule = matchDangerousCommand(command);
  if (!rule) return { allowed: true };
  const preview = typeof command === 'string' ? command.replace(/\s+/g, ' ').trim().slice(0, 160) : '';
  return denied(`Dangerous command blocked (${rule.label}): ${preview}`);
}

function collectCommandValues(input) {
  const commands = [];
  const push = value => {
    if (typeof value === 'string' && value.trim()) commands.push(value);
    else if (Array.isArray(value)) {
      const joined = value.map(part => String(part ?? '')).join(' ').trim();
      if (joined) commands.push(joined);
    }
  };
  if (typeof input === 'string') {
    push(input);
    return commands;
  }
  if (!input || typeof input !== 'object') return commands;
  push(input.command);
  push(input.commands);
  push(input.cmd);
  push(input.script);
  const toolInput = input.input && typeof input.input === 'object' ? input.input : null;
  if (toolInput) {
    push(toolInput.command);
    push(toolInput.commands);
    push(toolInput.cmd);
    push(toolInput.script);
  }
  return commands;
}

function collectPathValues(input) {
  const paths = [];
  const add = value => {
    if (typeof value === 'string' && value.trim()) paths.push(value);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === 'string' && item.trim()) paths.push(item);
      }
    }
  };
  if (!input || typeof input !== 'object') return paths;
  for (const key of ['path', 'paths', 'filePath', 'filePaths', 'file', 'file_path', 'target_file', 'notebook_path', 'directory', 'target']) {
    add(input[key]);
  }
  const toolInput = input.input && typeof input.input === 'object' ? input.input : null;
  if (toolInput) {
    for (const key of ['path', 'paths', 'filePath', 'filePaths', 'file', 'file_path', 'target_file', 'notebook_path', 'directory', 'target']) {
      add(toolInput[key]);
    }
  }
  return paths;
}

const NEGATED_EN_VERB_PATTERN = '(?:run(?:ning)?|execut(?:e|ing)|us(?:e|ing)|touch(?:ing)?|read(?:ing)?|writ(?:e|ing)|modif(?:y|ying)|edit(?:ing)?|delet(?:e|ing)|remov(?:e|ing)|open(?:ing)?|access(?:ing)?|cat|install(?:ing)?|call(?:ing)?|invok(?:e|ing))';
const NEGATED_TOKEN_PATTERN = '[~./A-Za-z0-9_@:+-]+';
const NEGATED_EN_CONSTRAINT_RE = new RegExp(
  `(?:^|[\\s，。；,;：(（\\[【"'\`])(?:never|do\\s+not|don't|forbid(?:den)?|prohibit(?:ed)?|avoid|must\\s+not|mustn't|should\\s+not|shouldn't)\\s+${NEGATED_EN_VERB_PATTERN}\\s+${NEGATED_TOKEN_PATTERN}(?:\\s+or\\s+${NEGATED_EN_VERB_PATTERN}\\s+${NEGATED_TOKEN_PATTERN})*`,
  'gi'
);
const NEGATED_ZH_CONSTRAINT_RE = /(?:严禁|禁止|不要|不得|切勿|勿|别)\s*(?:使用|运行|执行|修改|编辑|改动|动|删除|删|读取|读|写入|写|打开|访问|查看|触碰|碰|调用|安装)\s*[~./A-Za-z0-9_@:+-]+/g;

function stripNegatedClauses(text) {
  if (typeof text !== 'string' || !text.trim()) return '';
  return text
    .replace(NEGATED_EN_CONSTRAINT_RE, ' ')
    .replace(NEGATED_ZH_CONSTRAINT_RE, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

function findSensitiveTokenInText(text, options) {
  if (typeof text !== 'string' || !text.trim()) return '';
  const tokens = text.match(/[~./A-Za-z0-9_@:+-]+/g) || [];
  for (const token of tokens) {
    if (token.length < 2) continue;
    if (isSensitivePath(token, options)) return token;
  }
  return '';
}

/**
 * Evaluate a combined guard check for paths, commands, tool payloads and prompts.
 * Accepts either a plain command string or an options object.
 */
export function checkSafetyGuard(input = {}, options = {}) {
  const opts = typeof input === 'string' || Array.isArray(input)
    ? { ...options, command: input }
    : (input && typeof input === 'object' ? { ...input, ...options } : { ...options });
  const pathOptions = { cwd: opts.cwd, home: opts.home };

  for (const candidate of collectPathValues(opts)) {
    const result = checkSensitivePath(candidate, pathOptions);
    if (!result.allowed) return result;
  }
  for (const command of collectCommandValues(opts)) {
    const result = checkDangerousCommand(command);
    if (!result.allowed) return result;
    const sensitiveToken = findSensitiveTokenInText(command, pathOptions);
    if (sensitiveToken) {
      const pathResult = checkSensitivePath(sensitiveToken, pathOptions);
      if (!pathResult.allowed) return pathResult;
    }
  }
  if (typeof opts.prompt === 'string' && opts.prompt.trim() && opts.scanPrompt !== false) {
    const scannablePrompt = stripNegatedClauses(opts.prompt);
    if (scannablePrompt) {
      const commandResult = checkDangerousCommand(scannablePrompt);
      if (!commandResult.allowed) return commandResult;
      const sensitiveToken = findSensitiveTokenInText(scannablePrompt, pathOptions);
      if (sensitiveToken) {
        const pathResult = checkSensitivePath(sensitiveToken, pathOptions);
        if (!pathResult.allowed) return pathResult;
      }
    }
  }
  if (typeof opts.text === 'string' && opts.text.trim() && opts.scanText !== false) {
    const scannableText = stripNegatedClauses(opts.text);
    if (scannableText) {
      const commandResult = checkDangerousCommand(scannableText);
      if (!commandResult.allowed) return commandResult;
      const sensitiveToken = findSensitiveTokenInText(scannableText, pathOptions);
      if (sensitiveToken) {
        const pathResult = checkSensitivePath(sensitiveToken, pathOptions);
        if (!pathResult.allowed) return pathResult;
      }
    }
  }
  return { allowed: true };
}

export const evaluateSafetyGuard = checkSafetyGuard;
export const validateSafetyGuard = checkSafetyGuard;
export const checkSafety = checkSafetyGuard;

export function assertSafetyGuard(input = {}, options = {}) {
  const result = checkSafetyGuard(input, options);
  if (result.allowed) return result;
  const error = new Error(result.reason);
  error.code = result.code;
  error.reason = result.reason;
  throw error;
}
