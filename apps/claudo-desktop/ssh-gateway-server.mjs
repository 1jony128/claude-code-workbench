import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { closeSync, constants, createWriteStream, fstatSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync,
  readFileSync, readdirSync, readSync, realpathSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { open as openFile, lstat as readFileIdentity } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';

// One turn, one authenticated SSH client. Never publish this listener.
const config = JSON.parse(process.env.CLAUDE_DESKTOP_BRIDGE || '{}');
const key = config.key ?? process.env.BRIDGE_QA_TOKEN;
if (!/^[a-f0-9]{64}$/.test(key ?? '')) throw new Error('Missing ephemeral bridge token.');
const sessionId = config.sessionId;
const isSessionId = (id) => typeof id === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id);
if (sessionId !== undefined && !isSessionId(sessionId)) throw new Error('Invalid chat ID.');
const action = config.action;
const local = config.localWorkspace !== undefined;
if (local && (!sessionId || typeof config.localWorkspace !== 'string' || !isAbsolute(config.localWorkspace) ||
    !['context', 'compact', 'compact-prefix', 'compact-prefix-points', 'compact-summary', 'compact-auto-check', 'fork', 'rename', 'rewind', 'rewind-points', 'rewind-status'].includes(action) ||
    !process.env.CLAUDE_CONFIG_DIR || !isAbsolute(process.env.CLAUDE_CONFIG_DIR))) throw new Error('Invalid local history worker.');
const localProviderKey = local ? process.env.CLAUDE_DESKTOP_HISTORY_KEY : undefined;
const validRemoteApiKey = (value) => typeof value === 'string' && /^sk-ant-api[0-9]+-[A-Za-z0-9_-]{20,250}$/.test(value);
function remoteApiKey() {
  const configured = process.env.ANTHROPIC_API_KEY?.trim();
  if (configured !== undefined) return validRemoteApiKey(configured) ? configured : undefined;
  let fd;
  try {
    fd = openSync(join(homedir(), '.config', 'code-workbench', 'anthropic-api-key'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.nlink !== 1 || info.size > 320) return;
    const bytes = Buffer.alloc(321);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const value = bytes.subarray(0, length).toString('utf8').trim();
    if (length <= 320 && validRemoteApiKey(value)) return value;
  } catch { /* Missing or untrusted credential: never fall back to subscription login. */ }
  finally { if (fd !== undefined) closeSync(fd); }
}
const remoteProviderKey = local ? undefined : remoteApiKey();
if (local && ['compact', 'compact-prefix'].includes(action) && !localProviderKey) throw new Error('Missing local history provider credential.');
const sideOnly = !action && config.sideOnly === true;
const ephemeralTitle = sideOnly && config.ephemeralTitle === true && !sessionId && !local && !config.checkHost;
const fullMacAccess = !action && !sideOnly && config.fullMacAccess === true;
if (action !== undefined && (!sessionId || (!['compact', 'fork', 'context', 'rename', 'rewind', 'rewind-status', 'rewind-points', 'compact-summary', 'compact-prefix-plan', 'compact-prefix-points', 'compact-prefix'].includes(action) &&
    !(local && action === 'compact-auto-check')))) throw new Error('Invalid session action.');
const recoverableAction = ['compact', 'fork', 'rename', 'rewind', 'compact-prefix'].includes(action);
const resumableTurn = config.resumableTurn === true && !local && !action && !config.checkHost && Boolean(sessionId);
const sshToolCeiling = 8 * 60 * 60 * 1000;
const validSessionTitle = (title) => typeof title === 'string' && title.length <= 120 && title === title.trim() &&
  Boolean(title.replace(/\p{Cf}/gu, '').trim()) && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(title);
let initialTitle;
const mode = config.mode ?? 'acceptEdits';
if (!['acceptEdits', 'manual', 'plan'].includes(mode)) throw new Error('Invalid workspace mode.');
const fullWindowsAccess = !action && !sideOnly && mode !== 'plan' && config.clientOS === 'windows' && config.fullWindowsAccess === true;
const serverWebSearch = !local && !action && !sideOnly && !config.checkHost && mode !== 'plan' &&
  (config.clientOS === 'windows' ? fullWindowsAccess : fullMacAccess);
const connectorIds = !sideOnly && !action && mode !== 'plan' && Array.isArray(config.connectorIds)
  ? config.connectorIds.filter((id) => typeof id === 'string' && /^[a-z][a-z0-9_-]{0,48}$/.test(id) &&
    !id.includes('__') && !id.endsWith('_')).slice(0, 16) : [];
const models = new Map([['claude-sonnet-5-5', 'sonnet'], ['claude-opus-5-5', 'opus'], ['claude-haiku-5-5', 'haiku'],
  ['claude-fable-5-2', 'claude-fable-5-2'], ['claude-fable-5-1', 'claude-fable-5-1']]);
const efforts = new Set(['low', 'medium', 'high', 'xhigh', 'max']);
const upstreamErrors = new Set(['authentication_failed', 'oauth_org_not_allowed', 'account_on_hold',
  'billing_error', 'rate_limit', 'overloaded', 'model_not_found', 'server_error', 'max_output_tokens']);
const autocompactThrashing = 'autocompact_thrashing';
const hasAutocompactThrashing = (event) =>
  event?.api_error === autocompactThrashing || event?.api_error_code === autocompactThrashing;
if (sessionId && (!models.has(config.model) || !efforts.has(config.effort))) throw new Error('Invalid model or effort.');
const mcpKey = randomBytes(32).toString('hex');
const searchPattern = { type: 'string' };
const searchPath = { type: 'string', description: 'File or directory on the Mac. Omit to use the chat’s working directory.' };
const contentLines = { type: 'number', description: 'Number of surrounding lines to include in content mode.' };
const grepOptions = {
  glob: { type: 'string', description: 'Limit the search to matching file names, for example *.ts.' },
  type: { type: 'string', description: 'Limit the search by ripgrep file type, such as js, py or rust.' },
  output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'],
    description: 'Return matching lines, file names (default), or match counts.' },
  context: contentLines,
  '-A': { type: 'number', description: 'Lines after a match in content mode.' },
  '-B': { type: 'number', description: 'Lines before a match in content mode.' },
  '-C': contentLines,
  '-i': { type: 'boolean', description: 'Ignore case.' },
  '-n': { type: 'boolean', description: 'Show line numbers in content mode (on by default).' },
  '-o': { type: 'boolean', description: 'Show only the matching text in content mode.' },
  head_limit: { type: 'number', description: 'Return at most this many lines or entries.' },
  offset: { type: 'number', description: 'Skip this many lines or entries before applying the limit.' },
  multiline: { type: 'boolean', description: 'Allow a search expression to match across lines.' },
};
const nativeReadOptions = {
  pages: { type: 'string', description: 'For PDFs, select at most 20 pages, for example "2" or "2-4".' },
  allow_large: { type: 'boolean', description: 'Allow an oversized text file or range when it fits in context; prefer pagination otherwise.' },
};
const allTools = [
  { name: 'Read', description: 'Read a file on the Mac. Use the exact absolute path in the task.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' } }, required: ['file_path'], additionalProperties: false } },
  { name: 'Edit', description: 'Replace the specified old text in a file on the Mac.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, old_string: { type: 'string' }, new_string: { type: 'string' }, replace_all: { type: 'boolean' } },
      required: ['file_path', 'old_string', 'new_string'], additionalProperties: false } },
  { name: 'Bash', description: (fullMacAccess ? 'Run a command on the Mac with the user’s file and network access. The initial directory is the selected project.' : 'Run a command in the selected project on the Mac.') +
    (resumableTurn ? ' A long foreground command can remain running while this chat is connected. Omit timeout unless a shorter deadline is needed.' : ''),
    inputSchema: { type: 'object', properties: { command: { type: 'string' }, description: { type: 'string' },
      timeout: { type: 'integer', minimum: 1, maximum: resumableTurn ? sshToolCeiling : 120000 } }, required: ['command'], additionalProperties: false } },
  { name: 'Write', description: fullMacAccess ? 'Write a file on the Mac at the requested path.' : 'Write a file inside the selected project on the Mac.',
    inputSchema: { type: 'object', properties: { file_path: { type: 'string' }, content: { type: 'string' } }, required: ['file_path', 'content'], additionalProperties: false } },
  { name: 'AskUserQuestion', description: 'Pause and ask the user a multiple-choice question on the client computer. Continue with the actual answer instead of guessing.',
    inputSchema: { type: 'object', required: ['questions'], additionalProperties: false, properties: {
      questions: { type: 'array', minItems: 1, maxItems: 4, items: {
        type: 'object', required: ['question', 'header', 'options', 'multiSelect'], additionalProperties: false, properties: {
          question: { type: 'string' }, header: { type: 'string', maxLength: 12 }, multiSelect: { type: 'boolean' },
          options: { type: 'array', minItems: 2, maxItems: 4, items: { type: 'object', required: ['label', 'description'],
            additionalProperties: false, properties: { label: { type: 'string' }, description: { type: 'string' } } } },
        },
      } },
    } } },
  { name: 'Glob', description: 'Find files in the Mac workspace by glob pattern.',
    inputSchema: { type: 'object', properties: { pattern: searchPattern, path: { type: 'string',
      description: 'Directory on the Mac. Omit to use the chat’s working directory.' } }, required: ['pattern'], additionalProperties: false } },
  { name: 'Grep', description: 'Search files in the Mac workspace with a ripgrep regular expression.',
    inputSchema: { type: 'object', properties: { pattern: searchPattern, path: searchPath, ...grepOptions }, required: ['pattern'], additionalProperties: false } },
];
const windowsGrepOptions = new Set(['pattern', 'path', 'glob', 'output_mode', 'context', '-A', '-B', '-C', '-i', '-n', '-o', 'head_limit', 'offset', 'multiline']);
const windowsGrepContext = new Set(['context', '-A', '-B', '-C']);
const tools = config.clientOS === 'windows'
  ? allTools.filter(({ name }) => (['Read', 'Glob', 'Grep', 'AskUserQuestion'].includes(name) || (mode !== 'plan' && ['Edit', 'Write'].includes(name))) ||
      (name === 'Bash' && fullWindowsAccess))
    .map((tool) => {
      if (tool.name === 'Read') return { ...tool, description: 'Read an ordinary text file or an image (PNG, JPEG, GIF, WebP) up to 5 MiB from an approved folder on Windows.',
        inputSchema: { ...tool.inputSchema, properties: { ...tool.inputSchema.properties, pages: nativeReadOptions.pages } } };
      if (tool.name === 'Bash') return { ...tool, description: 'Run Windows PowerShell on the user’s PC, not on the SSH host. Use PowerShell syntax. The initial directory is the selected project. Omit timeout for long commands unless a shorter deadline is needed.' };
      const description = tool.description.replaceAll('the Mac', 'Windows').replace('ripgrep regular expression', 'JavaScript regular expression');
      if (tool.name !== 'Grep') return { ...tool, description };
      return { ...tool, description, inputSchema: { ...tool.inputSchema, properties: Object.fromEntries(
        Object.entries(tool.inputSchema.properties).filter(([name]) => windowsGrepOptions.has(name))
          .map(([name, option]) => [name, windowsGrepContext.has(name) ? { ...option, type: 'integer', minimum: 0, maximum: 20 } : option])) } };
    })
  : mode === 'plan' ? allTools.filter(({ name }) => ['Read', 'Glob', 'Grep', 'AskUserQuestion'].includes(name)) : allTools;
const nativeTools = new Map(tools.map((tool) => [tool.name, tool]));
const projectedToolNames = new Set(['Read', 'Grep', 'Glob']);
if (resumableTurn) projectedToolNames.add('Bash');

function projectToolSchema(known, native) {
  if (native?.type !== 'object') return undefined;
  const entries = [];
  for (const [name, option] of Object.entries(known.properties)) {
    const local = native.properties?.[name];
    if (!local) continue;
    const type = option.type === local.type ? option.type
      : [option.type, local.type].includes('integer') && [option.type, local.type].includes('number') ? 'integer' : null;
    if (!type) continue;
    const nativeEnum = Array.isArray(local.enum) ? local.enum : undefined;
    const allowed = (option.enum ?? nativeEnum)?.filter((value) => isToolValue(type, value) && (!nativeEnum || nativeEnum.includes(value)));
    if (allowed && !allowed.length) continue;
    let bounds = {};
    if (name === 'timeout') {
      const minimum = Math.max(option.minimum,
        Number.isFinite(local.minimum) ? Math.ceil(local.minimum) : -Infinity,
        Number.isFinite(local.exclusiveMinimum) ? Math.floor(local.exclusiveMinimum) + 1 : -Infinity);
      const maximum = Math.min(option.maximum,
        Number.isFinite(local.maximum) ? Math.floor(local.maximum) : Infinity,
        Number.isFinite(local.exclusiveMaximum) ? Math.ceil(local.exclusiveMaximum) - 1 : Infinity);
      if (minimum > maximum) continue;
      bounds = { minimum, maximum };
    }
    entries.push([name, { ...option, ...bounds, type, ...(allowed ? { enum: allowed } : {}) }]);
  }
  const properties = Object.fromEntries(entries);
  const required = [...new Set([...known.required, ...(Array.isArray(native.required) ? native.required : [])])];
  if (required.some((name) => typeof name !== 'string' || !Object.hasOwn(properties, name))) return undefined;
  return { ...known, required, properties };
}

function advertisedWorkspaceTools(advertised) {
  const selected = new Map();
  for (const tool of advertised) {
    const known = nativeTools.get(tool?.name);
    if (!known || selected.has(known.name)) continue;
    const isRead = known.name === 'Read';
    if (!projectedToolNames.has(known.name) || (isRead && tool.input_schema === undefined)) {
      selected.set(known.name, known);
      continue;
    }
    const allowed = known.inputSchema;
    const schema = projectToolSchema(isRead && config.clientOS !== 'windows' ? { ...allowed, properties: { ...allowed.properties, ...nativeReadOptions } } : allowed,
      tool.input_schema);
    if (schema) selected.set(known.name, { ...known, inputSchema: schema,
      description: isRead && Object.hasOwn(schema.properties, 'pages')
        ? known.description + ' For a PDF, specify the pages to read.' : known.description });
  }
  return selected;
}

function isToolValue(type, value) {
  return type === 'integer' ? Number.isSafeInteger(value) : type === 'number' ? Number.isFinite(value) : typeof value === type;
}

function validToolArguments(schema, input) {
  return input !== null && typeof input === 'object' && !Array.isArray(input) &&
    schema.required.every((name) => Object.hasOwn(input, name)) &&
    Object.entries(input).every(([name, value]) => {
      if (!Object.hasOwn(schema.properties, name)) return false;
      const option = schema.properties[name];
      return isToolValue(option.type, value) && (!option.enum || option.enum.includes(value)) &&
        (option.minimum === undefined || value >= option.minimum) &&
        (option.maximum === undefined || value <= option.maximum);
    });
}
const scratch = mkdtempSync(join(tmpdir(), 'claude-gateway-session-'));
const useInstructions = !sideOnly && config.useInstructions === true && Boolean(sessionId) && !['fork', 'rename', 'rewind', 'rewind-status', 'rewind-points', 'compact-summary', 'compact-prefix-plan', 'compact-prefix-points'].includes(action);
const maxInstructions = 64 * 1024;
let instructionsFile;
const workspace = local ? realpathSync(config.localWorkspace)
  : sessionId || config.checkHost ? join(homedir(), '.local', 'state', 'code-workbench-bridge') : scratch;
const claudeConfigDir = resolve(workspace, (local ? process.env.CLAUDE_CONFIG_DIR : process.env.CODE_WORKBENCH_REMOTE_CLAUDE_CONFIG_DIR) || join(homedir(), '.config', 'code-workbench', 'claude'));
const transcriptRoot = join(claudeConfigDir, 'projects');
const nativeProject = sessionId ? nativeProjectKey(realpathSync(workspace)) : null;
let run;
let spent = false;
let admissionWaiter;
let actionWaiter;
let activityStream;
let turnActivity = 'idle';
let thinkingBlock;
const activityBytes = { idle: '0', compacting: '1', thinking: '2', searching: '3' };
const stats = { calls: [], requests: 0, started: false, finished: false, cancelled: false, replays: 0 };
if (!local && (sessionId || config.checkHost || ephemeralTitle)) {
  const identity = join(homedir(), '.local', 'state', 'code-workbench-bridge', 'identity');
  if (config.checkHost) {
    mkdirSync(workspace, { recursive: true, mode: 0o700 });
    try { writeFileSync(identity, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 }); }
    catch (error) { if (error.code !== 'EEXIST') throw error; }
  }
  stats.hostId = readFileSync(identity, 'utf8');
  stats.apiKeyConfigured = Boolean(remoteProviderKey);
  if (!/^[a-f0-9]{64}$/.test(stats.hostId)) throw new Error('Invalid bridge host identity.');
  if (sessionId) verifiedTranscript();
}
if (local) verifiedTranscript();

function nativeProjectKey(path) {
  const encoded = path.replace(/[^A-Za-z0-9]/g, '-');
  if (encoded.length <= 200) return encoded;
  // Claude Code hashes the full path when its encoded project name is too long.
  let hash = 0;
  for (let i = 0; i < path.length; i++) hash = (Math.imul(hash, 31) + path.charCodeAt(i)) | 0;
  return encoded.slice(0, 200) + '-' + Math.abs(hash).toString(36);
}

function locateTranscript(id) {
  if (!isSessionId(id)) return;
  let match;
  try {
    for (const dir of readdirSync(transcriptRoot, { withFileTypes: true })) {
      if (dir.name === nativeProject && !dir.isDirectory()) return { conflict: true };
      if (!dir.isDirectory()) continue;
      const path = join(transcriptRoot, dir.name, id + '.jsonl');
      const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
      if (!file) continue;
      if (dir.name !== nativeProject || !file.isFile() || file.nlink !== 1n) return { conflict: true };
      match = { path, file };
    }
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  return match;
}

function verifiedTranscript() {
  const record = locateTranscript(sessionId);
  stats.historyConflict = record?.conflict === true ? true : undefined;
  stats.resumeAvailable = record?.file?.size > 0n;
  return stats.resumeAvailable ? record : undefined;
}

function sameFileSnapshot(expected, actual) {
  return actual?.isFile() && actual.nlink === 1n &&
    ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs'].every((key) => actual[key] === expected[key]);
}

function appendSessionTitle({ path, file }, title) {
  // The public Claude SDK stores a rename as one custom-title JSONL record.
  const record = Buffer.from(JSON.stringify({ type: 'custom-title', customTitle: title, sessionId }) + '\n');
  const result = appendVerifiedTail({ path, file }, record);
  return result === 'unverified' ? 'title_tail_unverified' : result;
}

function appendVerifiedTail({ path, file }, record) {
  if (file.size < 1n || file.size + BigInt(record.length) > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  const offset = Number(file.size);
  let fd;
  let wrote = false;
  const pathSnapshot = () => lstatSync(path, { bigint: true, throwIfNoEntry: false });
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFileSnapshot(file, fstatSync(fd, { bigint: true }))) return false;
    const newline = Buffer.alloc(1);
    if (readSync(fd, newline, 0, 1, offset - 1) !== 1 || newline[0] !== 10 ||
        !sameFileSnapshot(file, fstatSync(fd, { bigint: true })) ||
        !sameFileSnapshot(file, pathSnapshot())) return false;
    const bytes = writeSync(fd, record);
    if (!bytes) return false;
    wrote = true;
    // Another Claude process could append at any moment. Never truncate this shared file.
    if (bytes < record.length) return 'unverified';
    fsyncSync(fd);
    const current = fstatSync(fd, { bigint: true });
    const tail = Buffer.alloc(record.length);
    const verified = current.size === file.size + BigInt(record.length) &&
      readSync(fd, tail, 0, tail.length, offset) === tail.length && tail.equals(record) &&
      sameFileSnapshot(current, fstatSync(fd, { bigint: true })) && sameFileSnapshot(current, pathSnapshot());
    return verified ? true : 'unverified';
  } catch { return wrote ? 'unverified' : false; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function savedForkTitle(transcript, destination, title) {
  const { path, file } = transcript;
  if (file.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFileSnapshot(file, fstatSync(fd, { bigint: true }))) return false;
    // The CLI appends the custom title near the end. Do not read the copied conversation.
    const size = Number(file.size);
    // Include one byte before the window so a title at its boundary is a complete line.
    const tail = Buffer.allocUnsafe(Math.min(size, 64 * 1024 + 1));
    const start = size - tail.length;
    for (let offset = 0; offset < tail.length;) {
      const copied = readSync(fd, tail, offset, tail.length - offset, start + offset);
      if (!copied) return false;
      offset += copied;
    }
    if (tail.at(-1) !== 10) return false;
    const lines = tail.toString('utf8').split('\n');
    for (let i = lines.length - 2; i >= (start > 0 ? 1 : 0); i--) {
      if (!lines[i].includes('"custom-title"')) continue;
      const record = JSON.parse(lines[i]);
      if (record?.type !== 'custom-title' || record.sessionId !== destination) continue;
      return record.customTitle === title && sameFileSnapshot(file, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    }
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

function endsAtAssistant({ path, file }, id, point) {
  if (file.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  const size = Number(file.size);
  const tail = Buffer.alloc(Math.min(size, 2 * 1024 ** 2 + 1));
  const start = size - tail.length;
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFileSnapshot(file, fstatSync(fd, { bigint: true }))) return false;
    for (let offset = 0; offset < tail.length;) {
      const read = readSync(fd, tail, offset, tail.length - offset, start + offset);
      if (!read) return false;
      offset += read;
    }
    if (tail.at(-1) !== 10) return false;
    const lines = tail.toString('utf8').split('\n');
    for (let i = lines.length - 2; i >= (start ? 1 : 0); i--) {
      if (!lines[i].includes('"assistant"') && !lines[i].includes('"user"')) continue;
      const record = JSON.parse(lines[i]);
      if (!['user', 'assistant'].includes(record.type) || record.isMeta || record.isSidechain ||
          record.rowSource === 'local' || record.rowSource === 'harness') continue;
      return record.type === 'assistant' && record.sessionId === id && record.uuid === point &&
        sameFileSnapshot(file, lstatSync(path, { bigint: true, throwIfNoEntry: false }));
    }
  } catch { return false; }
  finally { if (fd !== undefined) closeSync(fd); }
  return false;
}

async function* transcriptLines(input, size, signal, startAt = 0) {
  const maxLine = 8 * 1024 ** 2;
  let parts = [];
  let length = 0;
  let offset = startAt;
  function collect(part) {
    length += part.length;
    if (length <= maxLine) parts.push(part);
    else parts = [];
  }
  while (offset < size) {
    signal.throwIfAborted();
    const storage = Buffer.allocUnsafe(Math.min(64 * 1024, size - offset));
    const { bytesRead } = await input.read(storage, 0, storage.length, offset);
    if (!bytesRead) break;
    const chunk = storage.subarray(0, bytesRead);
    let start = 0;
    for (let newline; (newline = chunk.indexOf(10, start)) >= 0; start = newline + 1) {
      collect(chunk.subarray(start, newline));
      const line = length <= maxLine ? parts.length === 1 ? parts[0] : Buffer.concat(parts, length) : null;
      yield { line, end: offset + newline + 1 };
      parts = [];
      length = 0;
    }
    if (start < chunk.length) collect(chunk.subarray(start));
    offset += chunk.length;
  }
  if (length || offset !== size) yield { line: null, end: size };
}

async function findCheckpointEnd(input, size, point, signal, requireActiveTail) {
  let end;
  let activeTip;
  let latestGraphRow = point;
  const parents = requireActiveTail ? new Map() : undefined;
  const identifier = Buffer.from('"' + point + '"');
  for await (const { line, end: lineEnd } of transcriptLines(input, size, signal)) {
    if (!line) {
      if (end !== undefined) return;
      continue;
    }
    if (end === undefined && !line.includes(identifier)) continue;
    let record;
    try { record = JSON.parse(line.toString('utf8')); }
    catch { if (end !== undefined) return; }
    if (record?.sessionId !== sessionId || record.isSidechain) continue;
    if (end === undefined) {
      if (record.type === 'assistant' && record.uuid === point && !record.isMeta) {
        end = lineEnd;
        if (!requireActiveTail) return end;
      }
      continue;
    }
    if (record.type === 'system' && record.subtype === 'compact_boundary') return;
    if (record.type === 'last-prompt') activeTip = record.leafUuid;
    if (isSessionId(record.uuid) && ['user', 'assistant', 'attachment', 'system'].includes(record.type)) {
      if (record.uuid === point || parents.has(record.uuid) || parents.size >= 100_000) return;
      parents.set(record.uuid, record.parentUuid);
      latestGraphRow = record.uuid;
    }
  }
  // A checkpoint can still be on disk after an earlier rewind. Do not use a stale
  // last-prompt marker if an interrupted turn has newer graph records.
  if (activeTip !== latestGraphRow) return;
  for (let tip = activeTip; tip; ) {
    if (tip === point) return end;
    const parent = parents.get(tip);
    parents.delete(tip);
    tip = parent;
  }
}

function displayableSummary(value) {
  const wrapped = value.startsWith('This session is being continued from a previous conversation that ran out of context.');
  if (wrapped) {
    const header = value.indexOf('\n\n');
    const end = value.lastIndexOf('\n\nIf you need specific details from before compaction');
    if (header < 0 || end <= header) return;
    value = value.slice(header + 2, end);
    if (value.startsWith('<system-reminder>')) {
      const reminder = value.indexOf('\n</system-reminder>\n');
      if (reminder < 0) return;
      value = value.slice(reminder + '\n</system-reminder>\n'.length);
    }
  }
  value = value.trim();
  const nativeTags = /<\/?(?:analysis|summary)\b/i;
  if (nativeTags.test(value)) {
    while (/^<analysis>/i.test(value)) {
      const block = /^<analysis>([\s\S]*?)<\/analysis>\s*/i.exec(value);
      if (!block || nativeTags.test(block[1])) return;
      value = value.slice(block[0].length);
    }
    const tagged = /^<summary>([\s\S]*?)<\/summary>$/i.exec(value);
    if (!tagged || nativeTags.test(tagged[1])) return;
    value = tagged[1].trim();
  }
  if (!value) return;
  const max = 120_000;
  return { summary: value.slice(0, max).replace(/[\uD800-\uDBFF]$/u, ''), truncated: value.length > max };
}

async function readLinkedCompactionSummary({ path, file }, boundary, signal, owner = sessionId) {
  if (file.size < 1n || file.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
  const input = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(file, await input.stat({ bigint: true }))) return;
    const identifier = Buffer.from('"' + boundary + '"');
    const linked = new Set();
    let trigger;
    for await (const { line } of transcriptLines(input, Number(file.size), signal)) {
      if (!line) continue;
      if (!linked.size ? !line.includes(identifier) :
        !line.includes('"attachment"') && !line.includes('"isCompactSummary"')) continue;
      let record;
      try { record = JSON.parse(line.toString('utf8')); }
      catch { continue; }
      if (record?.sessionId !== owner || record.isSidechain) continue;
      if (!linked.size) {
        if (record.uuid === boundary && record.type === 'system' && record.subtype === 'compact_boundary' &&
            ['manual', 'auto'].includes(record.compactMetadata?.trigger)) {
          trigger = record.compactMetadata.trigger;
          linked.add(boundary);
        }
        continue;
      }
      if (!linked.has(record.parentUuid)) continue;
      if (trigger === 'auto' && record.type === 'attachment' && isSessionId(record.uuid)) {
        if (linked.size >= 128) return;
        linked.add(record.uuid);
      }
      if (record.type === 'user' && record.isCompactSummary === true && record.message?.role === 'user' &&
          typeof record.message.content === 'string') {
        if (sameFileSnapshot(file, await input.stat({ bigint: true })) &&
            sameFileSnapshot(file, await readFileIdentity(path, { bigint: true }))) {
          return record.message.content;
        }
        return;
      }
    }
  } finally { await input.close(); }
}

async function readCompactionSummary(transcript, boundary, signal) {
  const content = await readLinkedCompactionSummary(transcript, boundary, signal);
  if (content !== undefined) return displayableSummary(content);
}

function isNativePrompt(record) {
  if (record.type !== 'user' || record.isMeta || record.isCompactSummary || record.rowSource === 'harness' ||
      record.message?.role !== 'user') return false;
  const text = record.message.content;
  if (typeof text === 'string') {
    // Match persisted local command envelopes, not ordinary text with a tag prefix.
    if (record.rowSource === 'local') {
      const command = /^<command-name>\/[^<\r\n]+<\/command-name>\s*<command-message>[^<]*<\/command-message>(?:\s*<command-args>[\s\S]*<\/command-args>)?\s*$/;
      const output = /^<local-command-(stdout|stderr)>[\s\S]*<\/local-command-\1>\s*$/;
      if (command.test(text) || output.test(text)) return false;
    }
    return Boolean(text.trim());
  }
  return Array.isArray(text) && text.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim());
}

function preservationDescriptor(metadata) {
  const { preservedSegment: segment, preservedMessages: messages } = metadata ?? {};
  const ids = messages?.allUuids;
  const visible = messages?.uuids;
  if (!Array.isArray(ids) || !ids.length || !Array.isArray(visible) || !visible.length ||
      !isSessionId(messages.anchorUuid) || segment?.anchorUuid !== messages.anchorUuid ||
      visible[0] !== segment.headUuid || visible.at(-1) !== segment.tailUuid) return;
  return { ids, visible, anchor: messages.anchorUuid };
}

// A compact boundary can reattach older physical rows to a new summary. Only
// use the concrete ordered format whose native resume semantics we can verify.
function retainedCompaction(metadata, graph, leaf) {
  const preservation = preservationDescriptor(metadata);
  if (!preservation) return;
  const { ids, visible, anchor } = preservation;
  if (ids.length > graph.size || graph.has(anchor) || ids.at(-1) !== leaf) return;
  const rows = new Map();
  let parent = anchor;
  let index = 0;
  for (const id of ids) {
    const row = graph.get(id);
    if (!row || rows.has(id)) return;
    if (row.type !== 'attachment' && visible[index++] !== id) return;
    if (rows.size === 0) rows.set(id, { ...row, parentUuid: parent, priorLeaf: parent, preservedHead: true });
    else if (row.parentUuid === parent) rows.set(id, row);
    else {
      // The CLI can omit environment attachments from allUuids. Verify the
      // physical path before reconnecting the two retained rows.
      let cursor = row;
      while (cursor.parentUuid !== parent) {
        const skipped = graph.get(cursor.parentUuid);
        if (skipped?.type !== 'attachment' || skipped.end >= cursor.end || rows.has(skipped.uuid)) return;
        cursor = skipped;
      }
      if (rows.get(parent).end >= cursor.end) return;
      rows.set(id, { ...row, parentUuid: parent, priorLeaf: row.priorLeaf === row.parentUuid ? parent : row.priorLeaf });
    }
    parent = id;
  }
  if (index !== visible.length) return;
  return { rows, anchor, tail: parent, linked: false };
}

// Identify the native graph before involving the compactor. A saved UUID alone can belong to
// an abandoned branch; a visible late prompt must also occur on the current durable chain.
async function readCompactionChain({ path, file }, signal) {
  if (file.size < 1n || file.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
  const input = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(file, await input.stat({ bigint: true }))) return;
    let graph = new Map();
    let leaf;
    let latest;
    let overlay;
    let unsupported = false;
    for await (const { line, end } of transcriptLines(input, Number(file.size), signal)) {
      if (!line) return;
      if (!line.includes('"parentUuid"') && !line.includes('"last-prompt"') && !line.includes('"compact_boundary"')) continue;
      let record;
      try { record = JSON.parse(line.toString('utf8')); }
      catch { return; }
      if (record?.sessionId !== sessionId || record.isSidechain) continue;
      const { type, uuid } = record;
      let { parentUuid } = record;
      const boundary = type === 'system' && record.subtype === 'compact_boundary';
      if (boundary) {
        const metadata = record.compactMetadata;
        const hasPreservation = Boolean(metadata?.preservedSegment || metadata?.preservedMessages);
        const previousUsable = !unsupported && (!overlay || overlay.linked);
        overlay = previousUsable && hasPreservation && parentUuid === null && isSessionId(uuid) && leaf === latest
          ? retainedCompaction(metadata, graph, leaf) : undefined;
        if (overlay) overlay.boundary = uuid;
        unsupported = hasPreservation && !overlay;
        graph = overlay?.rows ?? new Map();
        leaf = latest = undefined;
      }
      if (type === 'last-prompt') leaf = record.leafUuid;
      if (!['user', 'assistant', 'attachment', 'system'].includes(type) || !isSessionId(uuid)) continue;
      if (graph.size >= 100_000 || graph.has(uuid)) return;
      if (!boundary && overlay) {
        if (!overlay.linked) {
          if (parentUuid !== latest || uuid !== overlay.anchor || type !== 'user' ||
              record.isCompactSummary !== true || record.message?.role !== 'user' ||
              typeof record.message.content !== 'string' || !displayableSummary(record.message.content)) return;
          overlay.linked = true;
        } else if (parentUuid === overlay.anchor) {
          if (latest !== overlay.tail) return;
          // Native local compaction commands can start a route from the raw summary.
          // In the active chain, that route follows the preserved tail.
          parentUuid = overlay.tail;
        }
      }
      graph.set(uuid, { uuid, parentUuid, end, type, realPrompt: isNativePrompt(record), priorLeaf: leaf,
        start: end - line.length - 1, assistant: type === 'assistant' && !record.isMeta &&
          record.message?.role === 'assistant' && Array.isArray(record.message.content) &&
          record.message.content.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) });
      if (overlay?.linked && uuid === overlay.anchor) leaf = latest = overlay.tail;
      else latest = uuid;
    }
    if (unsupported || (overlay && !overlay.linked) || !isSessionId(leaf) || leaf !== latest) return;
    const chain = [];
    const seen = new Set();
    for (let id = leaf; id !== null;) {
      const row = graph.get(id);
      const child = chain.at(-1);
      if (!row || seen.has(id) || (child && !child.preservedHead && row.end >= child.end)) return;
      chain.push(row);
      seen.add(id);
      id = row.parentUuid;
    }
    chain.reverse();
    if ((overlay && chain[0]?.uuid !== overlay.boundary) ||
        !sameFileSnapshot(file, await input.stat({ bigint: true })) ||
        !sameFileSnapshot(file, await readFileIdentity(path, { bigint: true }))) return;
    return { chain, projected: Boolean(overlay), retainedSummaryBoundary: overlay?.boundary };
  } finally { await input.close(); }
}

function* compactionCuts(chain) {
  let next;
  for (let i = chain.length - 1; i >= 0; i--) {
    const row = chain[i];
    if (row.type === 'assistant') {
      if (row.assistant && next !== undefined) yield { checkpoint: row.uuid, next };
      next = undefined;
    }
    if (row.realPrompt) next = row.parentUuid === row.priorLeaf && isSessionId(row.priorLeaf) ? i : undefined;
  }
}

function* rewindCuts(chain) {
  let laterPrompt = false;
  for (let i = chain.length - 1; i >= 0; i--) {
    const row = chain[i];
    if (row.assistant && laterPrompt) yield { checkpoint: row.uuid };
    if (row.realPrompt) laterPrompt = true;
  }
}

async function listHistoryPoints(transcript, signal, kind) {
  const snapshot = await readCompactionChain(transcript, signal);
  if (!snapshot) return;
  const cuts = kind === 'rewind' ? rewindCuts(snapshot.chain) : compactionCuts(snapshot.chain);
  return { checkpoints: Array.from(cuts, ({ checkpoint }) => checkpoint) };
}

async function planCompactionPrefix(transcript, checkpoint, signal, { includeActivePrefix = false } = {}) {
  const snapshot = await readCompactionChain(transcript, signal);
  if (!snapshot) return;
  const { chain, projected } = snapshot;
  for (const cut of compactionCuts(chain)) {
    if (cut.checkpoint !== checkpoint) continue;
    const kept = chain.slice(cut.next);
    return {
      ...(projected ? {} : { prefixEnd: kept[0].start }),
      ...(includeActivePrefix ? { activePrefix: chain.slice(0, cut.next) } : {}),
      kept: kept.map((row) => row.uuid),
      visible: kept.filter((row) => row.type !== 'attachment').map((row) => row.uuid),
    };
  }
}

async function snapshotAtCheckpoint({ path, file }, point, signal, { directory = scratch, requireActiveTail = false } = {}) {
  if (file.size < 1n || file.size > BigInt(Number.MAX_SAFE_INTEGER)) return;
  const input = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(file, await input.stat({ bigint: true }))) return;
    const end = await findCheckpointEnd(input, Number(file.size), point, signal, requireActiveTail);
    if (end === undefined || !sameFileSnapshot(file, await input.stat({ bigint: true }))) return;
    // Give the CLI the exact prefix without modifying the original transcript.
    if (directory !== scratch) mkdirSync(directory, { recursive: true, mode: 0o700 });
    const snapshot = join(directory, sessionId + '.jsonl');
    await pipeline(input.createReadStream({ start: 0, end: end - 1, autoClose: false }),
      createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }), { signal });
    if (sameFileSnapshot(file, await input.stat({ bigint: true })) &&
        sameFileSnapshot(file, await readFileIdentity(path, { bigint: true }))) return { path: snapshot, size: end };
  } finally { await input.close(); }
}

async function snapshotForRewind(transcript, checkpoint, configDir, signal) {
  const directory = join(configDir, 'projects', nativeProject);
  const ordinary = await snapshotAtCheckpoint(transcript, checkpoint, signal, { directory, requireActiveTail: true });
  if (ordinary) return ordinary;
  signal.throwIfAborted();

  // A preserved answer can still be active even if it is physically older
  // than the last compact boundary. Stage the verified active prefix instead
  // of truncating the raw file and reviving messages replaced by the summary.
  const snapshot = await readCompactionChain(transcript, signal);
  if (!snapshot?.projected) return;
  const point = snapshot.chain.findIndex((row) => row.assistant && row.uuid === checkpoint);
  if (point < 0) return;
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const path = await projectHistoryInput(transcript, snapshot.chain.slice(0, point + 1),
    join(directory, sessionId + '.jsonl'), signal);
  if (path) return { path, size: lstatSync(path).size, retainedSummaryBoundary: snapshot.retainedSummaryBoundary };
}

function summaryForPointFork(text, destinationPath) {
  const footer = text.lastIndexOf('\n\nIf you need specific details from before compaction');
  if (footer < 0) return text;
  const pointer = 'read the full transcript at: ';
  const start = text.indexOf(pointer, footer);
  const end = start < 0 ? -1 : text.indexOf('\n', start + pointer.length);
  if (end < 0) return text;
  return text.slice(0, start + pointer.length) + destinationPath + text.slice(end);
}

const summaryDigest = (content) => createHash('sha256').update(content).digest('hex');

async function canReadHistoricalFork({ path, file }, checkpoint, signal) {
  if (file.size < 1n || file.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  const input = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(file, await input.stat({ bigint: true }))) return false;
    const point = Buffer.from('"' + checkpoint + '"');
    let found = false;
    for await (const { line } of transcriptLines(input, Number(file.size), signal)) {
      if (!line) return false;
      if (!line.includes(found ? '"compact_boundary"' : point)) continue;
      const row = JSON.parse(line.toString('utf8'));
      if (row?.sessionId !== sessionId || row.isSidechain) continue;
      if (!found) {
        found = row.uuid === checkpoint && row.type === 'assistant' && !row.isMeta;
      } else if (row.type === 'system' && row.subtype === 'compact_boundary' &&
          (row.compactMetadata?.preservedSegment || row.compactMetadata?.preservedMessages)) {
        // With no verified graph, a newer bare boundary is not proof that
        // this overlay was replaced by a completed compaction.
        return false;
      }
    }
    return found && sameFileSnapshot(file, await input.stat({ bigint: true })) &&
      sameFileSnapshot(file, await readFileIdentity(path, { bigint: true }));
  } finally { await input.close(); }
}

async function snapshotForPointFork(transcript, checkpoint, destination, signal) {
  const snapshot = await readCompactionChain(transcript, signal);
  // An incomplete chain cannot distinguish active retained context from an
  // archived answer. A raw prefix is safe only when no later overlay applies.
  if (!snapshot && !await canReadHistoricalFork(transcript, checkpoint, signal)) return;
  const chain = snapshot?.projected ? snapshot.chain : undefined;
  const point = chain?.findIndex((row) => row.assistant && row.uuid === checkpoint) ?? -1;
  if (point < 0 || chain[point].end > chain[0].end) {
    // A historical (already summarized) answer remains available as it
    // appeared when it was produced, not as a rewind of the active context.
    return snapshotAtCheckpoint(transcript, checkpoint, signal);
  }
  const forkPath = join(transcriptRoot, nativeProject, destination + '.jsonl');
  let digest;
  const path = await projectHistoryInput(transcript, chain.slice(0, point + 1), join(scratch, sessionId + '.jsonl'), signal,
    (content) => {
      const copied = summaryForPointFork(content, forkPath);
      digest = summaryDigest(copied);
      return copied;
    });
  if (path && digest) return { path, retainedForkSummary: { boundary: snapshot.retainedSummaryBoundary, digest } };
}

// /context on a private native resume writes a local command chain rooted at the selected answer.
const maxRewindTail = 128 * 1024;

function nativeRewindTail({ path, size }, checkpoint) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd, { bigint: true });
    const length = file.size - BigInt(size);
    if (!file.isFile() || file.nlink !== 1n || length <= 0n || length > BigInt(maxRewindTail)) return;
    const tail = Buffer.alloc(Number(length));
    for (let offset = 0; offset < tail.length;) {
      const bytes = readSync(fd, tail, offset, tail.length - offset, size + offset);
      if (!bytes) return;
      offset += bytes;
    }
    if (tail.at(-1) !== 10 || !sameFileSnapshot(file, fstatSync(fd, { bigint: true }))) return;
    const chain = [];
    for (const line of tail.toString('utf8').slice(0, -1).split('\n')) {
      const row = JSON.parse(line);
      if (row.sessionId !== sessionId || row.isSidechain) return;
      if (row.uuid !== undefined || !['queue-operation', 'cost-state', 'mode', 'atis-latch'].includes(row.type)) {
        chain.push({ row, line });
      }
    }
    if (chain.length !== 4) return;
    const [anchor, command, report, tip] = chain.map(({ row }) => row);
    if (anchor.type !== 'user' || anchor.rowSource !== 'harness' || anchor.isMeta !== true ||
        anchor.parentUuid !== checkpoint || !isSessionId(anchor.uuid) ||
        command.type !== 'user' || command.rowSource !== 'local' || command.parentUuid !== anchor.uuid ||
        !isSessionId(command.uuid) || typeof command.message?.content !== 'string' ||
        !command.message.content.startsWith('<command-name>/context</command-name>') ||
        report.type !== 'system' || report.subtype !== 'local_command' || report.commandRun?.command !== 'context' ||
        report.commandRun.args !== '' || report.parentUuid !== command.uuid || !isSessionId(report.uuid) ||
        tip.type !== 'last-prompt' || tip.leafUuid !== report.uuid ||
        new Set([checkpoint, anchor.uuid, command.uuid, report.uuid]).size !== 4) return;
    // Do not publish scratch bookkeeping, such as a transient cost snapshot.
    return Buffer.from(chain.map(({ line }) => line + '\n').join(''));
  } catch { return undefined; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function rewindDigest(tail, retainedSummaryBoundary) {
  const hash = createHash('sha256');
  if (retainedSummaryBoundary !== undefined) hash.update('retained-compact-boundary:' + retainedSummaryBoundary + '\n');
  return hash.update(tail).digest('hex');
}

function prepareRewind(rewind, tail, checkpoint, retainedSummaryBoundary) {
  const { file } = rewind.source;
  if (file.size + BigInt(tail.length) > BigInt(Number.MAX_SAFE_INTEGER)) return;
  const receipt = {
    id: randomUUID(), sessionId, checkpoint, dev: String(file.dev), ino: String(file.ino),
    offset: Number(file.size), length: tail.length, digest: rewindDigest(tail, retainedSummaryBoundary), pid: process.pid,
    ...(retainedSummaryBoundary === undefined ? {} : { retainedSummaryBoundary }),
  };
  rewind.prepared = { receipt, tail, expires: performance.now() + 45_000 };
  return receipt;
}

function validRewindReceipt(receipt) {
  return receipt?.sessionId === sessionId && isSessionId(receipt.id) && isSessionId(receipt.checkpoint) &&
    (receipt.retainedSummaryBoundary === undefined || isSessionId(receipt.retainedSummaryBoundary)) &&
    typeof receipt.dev === 'string' && /^-?\d{1,20}$/.test(receipt.dev) &&
    typeof receipt.ino === 'string' && /^\d{1,20}$/.test(receipt.ino) &&
    Number.isInteger(receipt.pid) && receipt.pid > 0 && receipt.pid <= 0x7fffffff &&
    Number.isSafeInteger(receipt.offset) && receipt.offset > 0 &&
    Number.isInteger(receipt.length) && receipt.length > 0 && receipt.length <= maxRewindTail &&
    Number.isSafeInteger(receipt.offset + receipt.length) &&
    typeof receipt.digest === 'string' && /^[a-f0-9]{64}$/.test(receipt.digest);
}

function inspectRewindReceipt(receipt) {
  let fd;
  try {
    // Check first. An absent append is conclusive only if the preparing process can no longer write.
    let exited = false;
    try { process.kill(receipt.pid, 0); }
    catch (error) { exited = error.code === 'ESRCH'; }
    const current = verifiedTranscript();
    if (!current || String(current.file.dev) !== receipt.dev || String(current.file.ino) !== receipt.ino) return 'unverified';
    const { path, file } = current;
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    if (!sameFileSnapshot(file, fstatSync(fd, { bigint: true }))) return 'unverified';
    if (file.size === BigInt(receipt.offset)) {
      if (!sameFileSnapshot(file, lstatSync(path, { bigint: true, throwIfNoEntry: false }))) return 'unverified';
      return exited ? 'unchanged' : 'not_seen';
    }
    if (file.size < BigInt(receipt.offset + receipt.length)) return 'unverified';
    const tail = Buffer.alloc(receipt.length);
    for (let offset = 0; offset < tail.length;) {
      const bytes = readSync(fd, tail, offset, tail.length - offset, receipt.offset + offset);
      if (!bytes) return 'unverified';
      offset += bytes;
    }
    const firstLineEnd = tail.indexOf(10);
    if (firstLineEnd < 0 || rewindDigest(tail, receipt.retainedSummaryBoundary) !== receipt.digest) return 'unverified';
    const anchor = JSON.parse(tail.toString('utf8', 0, firstLineEnd));
    if (anchor.sessionId !== sessionId || anchor.type !== 'user' || anchor.rowSource !== 'harness' ||
        anchor.parentUuid !== receipt.checkpoint) return 'unverified';
    fsyncSync(fd);
    return sameFileSnapshot(file, fstatSync(fd, { bigint: true })) &&
      sameFileSnapshot(file, lstatSync(path, { bigint: true, throwIfNoEntry: false })) ? 'saved' : 'unverified';
  } catch { return 'unverified'; }
  finally { if (fd !== undefined) closeSync(fd); }
}

function commitRewind(res, id) {
  const rewind = run?.rewind;
  const prepared = rewind?.prepared;
  if (action !== 'rewind' || closing || !prepared || prepared.receipt.id !== id || stats.cancelled) {
    apiError(res, 409, 'No prepared rewind to commit.');
    return;
  }
  delete rewind.prepared;
  delete stats.preparedRewind;
  if (prepared.expires <= performance.now()) {
    stats.succeeded = false;
    stats.reason = 'rewind_expired';
    json(res, 200, { succeeded: false, reason: stats.reason });
    return;
  }
  const result = appendVerifiedTail(rewind.source, prepared.tail);
  stats.succeeded = result === true;
  if (stats.succeeded) stats.rewindPoint = prepared.receipt.checkpoint;
  else stats.reason = result === 'unverified' ? 'rewind_tail_unverified' : 'history_changed';
  json(res, 200, { succeeded: stats.succeeded, reason: stats.reason, rewindPoint: stats.rewindPoint });
}

function savedCompactions(before, current, candidates) {
  const path = current?.path ?? before?.path;
  const prior = before?.file;
  if (!path || !candidates.size || (before && before.path !== path) ||
      (prior && prior.size > BigInt(Number.MAX_SAFE_INTEGER))) return [];
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const file = fstatSync(fd, { bigint: true });
    const start = Number(prior?.size ?? 0n);
    if (!file.isFile() || file.nlink !== 1n || file.size <= BigInt(start) || file.size > BigInt(Number.MAX_SAFE_INTEGER) ||
        (prior && (file.dev !== prior.dev || file.ino !== prior.ino)) ||
        (current && !sameFileSnapshot(current.file, file))) return [];
    if (start) {
      const newline = Buffer.alloc(1);
      if (readSync(fd, newline, 0, 1, start - 1) !== 1 || newline[0] !== 10) return [];
    }
    // Bound verification work and never read transcript records from before this turn.
    const size = Number(file.size);
    const window = 8 * 1024 ** 2;
    const linked = new Map();
    const saved = new Set();
    function scan(position, length) {
      const sample = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const copied = readSync(fd, sample, offset, length - offset, position + offset);
        if (!copied) break;
        offset += copied;
      }
      const bytes = sample.subarray(0, offset);
      const firstNewline = position === start ? -1 : bytes.indexOf(10);
      if (position !== start && firstNewline < 0) return;
      for (let from = firstNewline + 1; from < offset;) {
        const newline = bytes.indexOf(10, from);
        if (newline < 0) break; // Ignore a partial last record.
        const recordOffset = position + from;
        const line = bytes.toString('utf8', from, newline);
        from = newline + 1;
        if (!/"(?:compact_boundary|attachment|isCompactSummary)"/.test(line)) continue;
        let record;
        try { record = JSON.parse(line); } catch { continue; }
        if (record?.sessionId !== sessionId) continue;
        const candidate = candidates.get(record.uuid);
        if (candidate && record.type === 'system' && record.subtype === 'compact_boundary' &&
            record.compactMetadata?.trigger === candidate.trigger) {
          linked.set(record.uuid, { boundary: record.uuid, offset: recordOffset });
          continue;
        }
        const parent = linked.get(record.parentUuid);
        // The windows can overlap; a record must not use a parent that follows it on disk.
        if (!parent || parent.offset >= recordOffset) continue;
        // Native auto-compaction can attach environment data before the summary; manual compaction links directly.
        if (record.type === 'attachment' && candidates.get(parent.boundary).trigger === 'auto' &&
            isSessionId(record.uuid) && !linked.has(record.uuid)) {
          linked.set(record.uuid, { boundary: parent.boundary, offset: recordOffset });
        }
        if (record.type === 'user' && record.isCompactSummary === true &&
            record.message?.role === 'user' && typeof record.message.content === 'string' && record.message.content.trim()) {
          saved.add(parent.boundary);
          if (saved.size === candidates.size) break;
        }
      }
    }
    scan(start, Math.min(size - start, window));
    if ((!action || action === 'compact-auto-check') && saved.size !== candidates.size && size - start > window) {
      // An automatic compaction may occur after several large tool results within the same turn.
      const tail = Math.max(start + 1, size - window - 1);
      scan(tail, size - tail);
    }
    if (saved.size && sameFileSnapshot(file, lstatSync(path, { bigint: true, throwIfNoEntry: false }))) {
      return [...candidates].filter(([id]) => saved.has(id)).map(([boundary, metadata]) => ({ boundary, ...metadata }));
    }
  } catch { return []; }
  finally { if (fd !== undefined) closeSync(fd); }
  return [];
}

function matchesForkTranscript(expected, actual) {
  return Boolean(expected && actual?.path === expected.path && sameFileSnapshot(expected.file, actual.file));
}

function removeForkTranscript(expected, actual) {
  if (!actual) return true;
  if (!matchesForkTranscript(expected, actual)) return false;
  unlinkSync(actual.path);
  return true;
}

const tokenCount = (value) => Number.isSafeInteger(value) && value >= 0 ? value : null;
function contextPercent(usage, result) {
  const window = tokenCount(result?.modelUsage?.[usage?.model]?.contextWindow);
  const input = tokenCount(usage?.tokens?.input_tokens);
  if (!window || input === null) return null;
  const used = input + (tokenCount(usage.tokens.cache_creation_input_tokens) ?? 0) + (tokenCount(usage.tokens.cache_read_input_tokens) ?? 0);
  return Math.min(100, Math.round(100 * used / window));
}

function compactContextEstimate(boundary, result) {
  const post = tokenCount(boundary?.post_tokens);
  const windows = new Set(Object.values(result?.modelUsage ?? {}).map((usage) => tokenCount(usage?.contextWindow)));
  const [window] = windows;
  if (post === null || windows.size !== 1 || !window) return null;
  return Math.min(100, Math.round(100 * post / window));
}

function authorized(req, expected) {
  const auth = req.headers.authorization;
  return typeof auth === 'string' && /^Bearer [a-f0-9]{64}$/.test(auth) &&
    timingSafeEqual(Buffer.from(auth), Buffer.from('Bearer ' + expected));
}

function mcpContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    if (part.type === 'text' && typeof part.text === 'string') return [{ type: 'text', text: part.text }];
    if (part.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string') {
      return [{ type: 'image', mimeType: part.source.media_type, data: part.source.data }];
    }
    return [];
  });
}

const pdfBudget = 5 * 1024 ** 2;
const base64Size = (data) => data.length / 4 * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
function pdfBlock(block) {
  const { source } = block;
  if (source?.type !== 'base64' || source.media_type !== 'application/pdf' || typeof source.data !== 'string' ||
      base64Size(source.data) > pdfBudget || source.data.length % 4 !== 0 ||
      !/^[A-Za-z0-9+/]+={0,2}$/.test(source.data) || !Buffer.from(source.data.slice(0, 8), 'base64').subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    return undefined;
  }
  const title = typeof block.title === 'string' ? block.title.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 200) : undefined;
  return { type: 'document', title, source: { type: 'base64', media_type: 'application/pdf', data: source.data } };
}

function json(res, code, value, headers) {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(code, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(value));
}

function settleAdmission(accepted) {
  const res = admissionWaiter;
  admissionWaiter = undefined;
  if (res) json(res, 200, { accepted });
}

function setTurnActivity(activity) {
  if (turnActivity === activity) return;
  turnActivity = activity;
  if (activity !== 'thinking') thinkingBlock = undefined;
  if (activityStream && !activityStream.write(activityBytes[activity])) activityStream.destroy();
}

function finishActivityStream() {
  setTurnActivity('idle');
  activityStream?.end();
  activityStream = undefined;
}

function isWebSearchBlock(block) {
  return serverWebSearch && ((block?.type === 'tool_use' && block.name === 'WebSearch') ||
    (block?.type === 'server_tool_use' && block.name === 'web_search'));
}

function observeTurnActivity(value) {
  if (value.type === 'system' && value.subtype === 'status') {
    if (value.status === 'compacting') setTurnActivity('compacting');
    else if (value.status === null && turnActivity === 'compacting') setTurnActivity('idle');
    return;
  }
  if (turnActivity === 'compacting' || value.parent_tool_use_id) return;
  if (value.type === 'assistant' && serverWebSearch && Array.isArray(value.message?.content)) {
    if (value.message.content.some((block) => block?.type === 'web_search_tool_result')) setTurnActivity('idle');
    else if (value.message.content.some(isWebSearchBlock)) setTurnActivity('searching');
  }
  if (value.type === 'user' && turnActivity === 'searching') setTurnActivity('idle');
  if (value.type !== 'stream_event') return;
  const event = value.event;
  if (event?.type === 'content_block_start') {
    if (event.content_block?.type === 'thinking' && Number.isSafeInteger(event.index) && event.index >= 0) {
      thinkingBlock = event.index;
      setTurnActivity('thinking');
    } else if (isWebSearchBlock(event.content_block)) setTurnActivity('searching');
    else if (turnActivity !== 'searching' || event.content_block?.type === 'web_search_tool_result') setTurnActivity('idle');
  } else if ((event?.type === 'message_stop' && turnActivity !== 'searching') || event?.type === 'message_start' ||
      (event?.type === 'content_block_stop' && event.index === thinkingBlock) ||
      (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta')) {
    setTurnActivity('idle');
  }
}

function sse(res, type, value) {
  if (!res.destroyed && !res.writableEnded) res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...value }) + '\n\n');
}
function apiError(res, code, message) {
  if (res.destroyed || res.writableEnded) return;
  const error = { type: 'invalid_request_error', message };
  if (!res.headersSent) json(res, code, { type: 'error', error }, { 'x-should-retry': 'false' });
  else { sse(res, 'error', { error }); res.end(); }
}
const failedTurn = (res) => apiError(res, 422, 'The remote Claude Code turn failed.');

async function readJson(req, limit = 16 * 1024 * 1024) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > limit) throw new Error('Message exceeds bridge limit.');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks));
}

function replyMessage(body) {
  return { id: 'msg_' + randomBytes(12).toString('hex'), type: 'message', role: 'assistant', model: body.model,
    content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } };
}

function beginReply(response) {
  if (response.started) return;
  response.started = true;
  response.res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'x-should-retry': 'false' });
  sse(response.res, 'message_start', { message: replyMessage(response.body) });
}

function appendText(response, text, separate = false) {
  if (!response || !text || response.res.destroyed || response.res.writableEnded) return;
  const delta = separate && (response.hasText || response.text) ? '\n\n' + text : text;
  if (!response.body.stream) {
    response.text = (response.text ?? '') + delta;
    return;
  }
  beginReply(response);
  if (!response.hasText) {
    response.hasText = true;
    sse(response.res, 'content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
  }
  sse(response.res, 'content_block_delta', { index: 0, delta: { type: 'text_delta', text: delta } });
}

function observeReplyText(state, value) {
  if (value.parent_tool_use_id) return;
  if (value.type === 'stream_event') {
    const event = value.event;
    if (event?.type === 'message_start') {
      state.nativeMessageId = event.message?.id;
      state.nativeText = undefined;
    } else if (event?.type === 'content_block_start') {
      state.nativeText = event.content_block?.type === 'text' && typeof state.nativeMessageId === 'string'
        ? { index: event.index, messageId: state.nativeMessageId, response: state.response, prefix: '' } : undefined;
      if (state.nativeText && typeof event.content_block.text === 'string') {
        appendText(state.response, event.content_block.text, true);
        state.nativeText.prefix = event.content_block.text;
      }
    } else if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
      const streamed = state.nativeText;
      if (streamed && streamed.index === event.index) {
        if (streamed.response !== state.response) return;
        appendText(state.response, event.delta.text, !streamed.prefix);
        streamed.prefix += event.delta.text;
      } else appendText(state.response, event.delta.text);
    }
    return;
  }
  if (value.type !== 'assistant' || value.error || !Array.isArray(value.message?.content)) return;
  if (typeof value.uuid === 'string') {
    const seen = state.seenAssistant ??= new Set();
    if (seen.has(value.uuid)) return;
    seen.add(value.uuid);
  }
  for (const part of value.message.content) {
    if (part?.type !== 'text' || typeof part.text !== 'string') continue;
    const streamed = state.nativeText;
    if (streamed && streamed.messageId === value.message.id) {
      state.nativeText = undefined;
      if (streamed.response === state.response && part.text.startsWith(streamed.prefix)) {
        appendText(state.response, part.text.slice(streamed.prefix.length), !streamed.prefix);
      }
    } else appendText(state.response, part.text, true);
  }
}

function writeReply(response, block) {
  const { res, body } = response;
  if (res.destroyed || res.writableEnded) return;
  const tool = block.type === 'tool_use';
  const reason = tool ? 'tool_use' : 'end_turn';
  if (!body.stream) {
    const content = response.text ? [{ type: 'text', text: response.text }, ...(tool ? [block] : [])] : [block];
    json(res, 200, { ...replyMessage(body), content, stop_reason: reason });
    return;
  }
  beginReply(response);
  if (!tool && !response.hasText) appendText(response, block.text);
  if (response.hasText) sse(res, 'content_block_stop', { index: 0 });
  if (tool) {
    const index = response.hasText ? 1 : 0;
    sse(res, 'content_block_start', { index, content_block: { ...block, input: {} } });
    sse(res, 'content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) } });
    sse(res, 'content_block_stop', { index });
  }
  sse(res, 'message_delta', { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 0 } });
  sse(res, 'message_stop', {});
  res.end();
}

function cancel(state) {
  if (state !== run || state.cancelled || stats.finished) return;
  state.cancelled = true;
  state.preparing?.abort();
  stats.cancelled = true;
  finishActivityStream();
  clearTimeout(state.toolTimer);
  for (const { res, rpcId } of [...state.waiting, ...(state.pending ? [state.pending] : [])]) {
    json(res, 200, { jsonrpc: '2.0', id: rpcId, result: { isError: true, content: [{ type: 'text', text: 'The local turn ended.' }] } });
  }
  state.waiting.length = 0;
  state.pending = null;
  apiError(state.response?.res ?? { destroyed: true }, 409, 'The local turn ended.');
  state.child?.kill('SIGTERM');
  state.killTimer = setTimeout(() => state.child?.kill('SIGKILL'), 2000);
  state.killTimer.unref();
}

function setResponse(state, res, body) {
  state.response = { res, body };
  if (!recoverableAction && !resumableTurn) {
    res.on('close', () => { if (!res.writableEnded && state.response?.res === res) cancel(state); });
  }
}

function settleAction() {
  const waiter = actionWaiter;
  actionWaiter = undefined;
  waiter?.end(JSON.stringify(sessionStatus()));
}

function dispatchTool(state) {
  if (!state.response || state.pending || !state.waiting.length) return;
  if (turnActivity === 'thinking') setTurnActivity('idle');
  const pending = state.pending = state.waiting.shift();
  if (!resumableTurn) {
    const waitsForUser = mode === 'manual' || pending.name === 'AskUserQuestion' || pending.name.startsWith('mcp__');
    state.toolTimer = setTimeout(shutdown, sessionId ? waitsForUser ? 360_000 : 150_000 : 20_000);
  }
  const response = state.response;
  state.response = null;
  writeReply(response, { type: 'tool_use', id: pending.id, name: pending.name, input: pending.input });
}

function nativeAgentEnvironment(offline = false, configDir = claudeConfigDir) {
  if (!local && !offline && !remoteProviderKey) throw new Error('Remote API credential is not configured.');
  return { ...process.env, BRIDGE_QA_TOKEN: undefined, CLAUDE_DESKTOP_BRIDGE: undefined,
    CLAUDE_DESKTOP_HISTORY_KEY: undefined, ELECTRON_RUN_AS_NODE: undefined,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1', CLAUDE_CONFIG_DIR: configDir,
    ...(resumableTurn && !sideOnly ? {
      MCP_TOOL_TIMEOUT: String(sshToolCeiling), CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
    } : {}),
    CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
    ANTHROPIC_API_KEY: local || offline ? undefined : remoteProviderKey, ANTHROPIC_AUTH_TOKEN: offline ? 'local-session-history' : localProviderKey,
    ANTHROPIC_BASE_URL: offline ? 'http://127.0.0.1:0' : local ? 'https://claudo.ru' : 'https://api.anthropic.com', CLAUDE_CODE_OAUTH_TOKEN: undefined,
    CLAUDE_CODE_USE_BEDROCK: undefined, CLAUDE_CODE_USE_VERTEX: undefined, CLAUDE_CODE_USE_FOUNDRY: undefined };
}

function nativeAgentArguments(instructions) {
  return ['--print', '--verbose', '--input-format', 'stream-json', '--output-format', 'stream-json',
    '--model', local && models.has(config.model) ? config.model : models.get(config.model) ?? 'sonnet', '--effort', config.effort ?? 'medium',
    '--setting-sources', '', '--strict-mcp-config',
    ...(local && action === 'context' ? [] : ['--tools', serverWebSearch ? 'WebSearch' : '']),
    ...(instructions ? ['--system-prompt-snapshot', 'off'] : []),
    ...(instructions && instructionsFile ? ['--append-system-prompt-file', instructionsFile] : [])];
}

function nativeAgentProgram() { return process.env.BRIDGE_QA_CLAUDE || (process.platform === 'win32' ? 'claude.exe' : 'claude'); }

function startAgent(state, content, transcript) {
  const destination = state.destination;
  const resumePath = transcript?.path;
  const rewind = state.rewind;
  const eventSessionId = destination ?? sessionId;
  const mcp = { mcpServers: { mac: { type: 'http', url: 'http://127.0.0.1:' + server.address().port + '/mcp',
    headers: { Authorization: 'Bearer ' + mcpKey } } } };
  const env = nativeAgentEnvironment(Boolean(destination || rewind || (local && action === 'context')), rewind?.config);
  const child = state.child = spawn(nativeAgentProgram(), [...nativeAgentArguments(useInstructions),
    ...(!action ? ['--include-partial-messages'] : []),
    ...(sideOnly ? ['--disable-slash-commands'] : !local && (!action || action === 'context') ? ['--mcp-config', JSON.stringify(mcp), '--allowedTools', serverWebSearch ? 'mcp__mac__*,WebSearch' : 'mcp__mac__*'] : []),
    ...(action === 'context' ? ['--no-session-persistence'] : []),
    ...(!action && !resumePath && initialTitle !== undefined ? ['--name=' + initialTitle] : []),
    ...(destination ? ['--resume', resumePath, '--fork-session', '--session-id', destination,
      ...(state.checkpoint ? ['--resume-session-at', state.checkpoint] : [])] :
      rewind ? ['--resume', resumePath, '--resume-session-at', state.checkpoint] :
    resumePath ? ['--resume', resumePath] : sessionId ? ['--session-id', sessionId] : ['--no-session-persistence'])], { cwd: workspace, env, windowsHide: true });
  child.once('spawn', () => { stats.started = true; });
  child.stdin.on('error', () => {});
  child.stderr.resume();
  child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: action || sideOnly ? content : [
    { type: 'text', text: 'For local project files, use the mac MCP tools on the client computer. Do not simulate tool results.' }, ...content,
    ...(mode === 'plan' ? [{ type: 'text', text: 'Plan mode: explore with read-only tools and propose a plan. Do not claim to have made changes.' }] : []),
  ] } }) + '\n');
  let outcome;
  let usage;
  let initialized = false;
  let compactEmpty = false;
  let sawBoundary = false;
  let forkPoint;
  const compactionCandidates = new Map();
  let upstreamError;
  let limit;
  createInterface({ input: child.stdout }).on('line', (line) => {
    try {
      const value = JSON.parse(line);
      if (eventSessionId && value.session_id !== eventSessionId) return;
      if (!action && eventSessionId && !state.cancelled) observeTurnActivity(value);
      if (!action && !state.cancelled && turnActivity !== 'compacting') observeReplyText(state, value);
      if (value.type === 'result') outcome = value;
      if (value.type === 'rate_limit_event') {
        const rate = value.rate_limit_info;
        if (rate?.status === 'rejected') limit = rate.errorCode === 'credits_required' ? 'credits_required' : 'rate_limit';
        else if (rate?.status === 'allowed' || rate?.status === 'allowed_warning') limit = undefined;
        if (eventSessionId && !destination && ['five_hour', 'seven_day', 'seven_day_opus', 'seven_day_sonnet', 'seven_day_fable'].includes(rate?.rateLimitType) &&
            ['allowed', 'allowed_warning', 'rejected'].includes(rate.status)) {
          const utilization = Number.isFinite(rate.utilization) && rate.utilization >= 0 ? Math.min(1, rate.utilization) : null;
          const resetsAt = Number.isSafeInteger(rate.resetsAt) && rate.resetsAt > 0 && rate.resetsAt < 10_000_000_000 ? rate.resetsAt : null;
          if (utilization !== null || resetsAt !== null || rate.status === 'rejected') {
            stats.subscriptionLimits ??= {};
            stats.subscriptionLimits[rate.rateLimitType] = { utilization, resetsAt, status: rate.status, observedAt: Date.now() };
          }
        }
      }
      if (value.type === 'system' && value.subtype === 'init') {
        initialized = true;
        stats.mcpConnected = value.mcp_servers?.some(({ name, status }) => name === 'mac' && status === 'connected') ?? false;
      }
      if (value.type === 'system' && value.subtype === 'session_writes_lost' && eventSessionId && action !== 'context' &&
          ['ENOSPC', 'EDQUOT'].includes(value.error_code) && Array.isArray(value.lost) && value.lost.includes('transcript') &&
          (value.transcript_session_ids === undefined ||
            (Array.isArray(value.transcript_session_ids) && value.transcript_session_ids.includes(eventSessionId)))) {
        stats.historyWriteError = value.error_code;
      }
      if (value.type === 'system' && value.subtype === 'compact_boundary' &&
          ((!action && value.compact_metadata?.trigger === 'auto') ||
            (action === 'compact' && value.compact_metadata?.trigger === 'manual'))) {
        if (!action) setTurnActivity('idle');
        const { trigger, pre_tokens, post_tokens } = value.compact_metadata;
        const metadata = { trigger, pre_tokens: tokenCount(pre_tokens), post_tokens: tokenCount(post_tokens) };
        sawBoundary = true;
        if (isSessionId(value.uuid)) compactionCandidates.set(value.uuid, metadata);
        usage = undefined;
      }
      if (value.type === 'assistant' && !value.parent_tool_use_id) {
        const { model, usage: tokens, content: blocks } = value.message ?? {};
        if (!action) forkPoint = !value.error && isSessionId(value.uuid) && Array.isArray(blocks) &&
          blocks.some((part) => part?.type === 'text' && typeof part.text === 'string' && part.text.trim()) ? value.uuid : undefined;
        const overflow = value.error === 'invalid_request' && Array.isArray(blocks) && blocks.some((part) =>
          part?.type === 'text' && typeof part.text === 'string' && /^Prompt is too long(?:\s*[·:.]|$)/i.test(part.text));
        if (!action && value.error === 'invalid_request' && hasAutocompactThrashing(value)) upstreamError = autocompactThrashing;
        else upstreamError = overflow ? 'prompt_too_long' : upstreamErrors.has(value.error) ? value.error : value.error ? 'unknown' : undefined;
        if (!value.error) limit = undefined;
        if (tokens) usage = { model, tokens };
        if (action === 'compact' && Array.isArray(blocks)) {
          compactEmpty ||= blocks.some((part) => /not enough messages|no messages to compact/i.test(part.text ?? ''));
        }
      }
    } catch {}
  });
  child.on('error', () => {});
  child.once('close', async (code) => {
    clearTimeout(state.timeout);
    clearTimeout(state.killTimer);
    clearTimeout(state.toolTimer);
    let current;
    if (sessionId && !action) {
      // Claude Code can persist an interrupted turn without returning a successful result.
      try { current = verifiedTranscript(); }
      catch { delete stats.resumeAvailable; }
    }
    if (sawBoundary && !stats.historyWriteError && (action === 'compact' || current)) {
      const saved = savedCompactions(transcript, current, compactionCandidates);
      if (saved.length) stats.compactions = saved;
      else if (action === 'compact') stats.historyWriteError = 'unverified_compaction';
    }
    if (!action || action === 'context') stats.finished = true;
    finishActivityStream();
    const succeeded = code === 0 && outcome?.subtype === 'success' && !outcome.is_error;
    const compactSaved = action === 'compact' && !stats.historyWriteError && stats.compactions?.length > 0;
    if (stats.historyWriteError) delete stats.compactions;
    else {
      stats.context = contextPercent(usage, outcome);
      if (compactSaved && stats.context === null) {
        stats.context = compactContextEstimate(stats.compactions[0], outcome);
        if (stats.context !== null) stats.contextEstimate = true;
      }
    }
    if (!succeeded && !compactSaved && !state.cancelled && !destination) {
      if (!action && outcome?.is_error === true && hasAutocompactThrashing(outcome)) upstreamError = autocompactThrashing;
      stats.upstreamError = !upstreamError || upstreamError === 'unknown' || upstreamError === 'rate_limit'
        ? limit ?? upstreamError ?? 'unknown' : upstreamError;
    }
    if (action) {
      if (action === 'context') {
        const report = succeeded && typeof outcome.result === 'string' && outcome.result.length <= 24_000 ? outcome.result : null;
        stats.succeeded = Boolean(!state.cancelled && report);
        if (!state.cancelled) json(state.response.res, 200, { succeeded: stats.succeeded, report });
        return;
      }
      if (destination) {
        stats.succeeded = false;
        try {
          const created = locateTranscript(destination);
          if (!state.cancelled && !stats.historyWriteError && initialized && succeeded && created?.file?.size > 0n &&
              savedForkTitle(created, destination, state.forkTitle) &&
              (!state.checkpoint || endsAtAssistant(created, destination, state.checkpoint))) {
            const expected = transcript.retainedForkSummary;
            let summaryMatches = !expected;
            if (expected) {
              state.preparing = new AbortController();
              try {
                const copied = await readLinkedCompactionSummary(created, expected.boundary, state.preparing.signal, destination);
                summaryMatches = typeof copied === 'string' && summaryDigest(copied) === expected.digest;
              } finally { state.preparing = undefined; }
            }
            if (summaryMatches && !state.cancelled) {
              state.forkTranscript = created;
              stats.succeeded = true;
              if (expected) stats.forkSummaryBoundary = expected.boundary;
            } else stats.forkCleanupUnconfirmed = true;
          } else if (created) stats.forkCleanupUnconfirmed = true;
        } catch { stats.forkCleanupUnconfirmed = true; }
      } else if (rewind) {
        const tail = !state.cancelled && !stats.historyWriteError && initialized && succeeded
          ? nativeRewindTail(transcript, state.checkpoint) : undefined;
        if (tail) stats.preparedRewind = prepareRewind(rewind, tail, state.checkpoint, transcript.retainedSummaryBoundary);
        if (!stats.preparedRewind) {
          stats.succeeded = false;
          if (!state.cancelled) stats.reason = 'unverified_rewind';
        }
      } else stats.succeeded = !state.cancelled && compactSaved;
      if (!stats.succeeded && action === 'compact' && (compactEmpty ||
          /not enough messages|no messages to compact/i.test(outcome?.result ?? ''))) stats.reason = 'too_short';
      stats.finished = true;
      settleAction();
      if (!state.cancelled) json(state.response.res, 200, {
        succeeded: stats.succeeded, forkSummaryBoundary: stats.forkSummaryBoundary, compactions: stats.compactions, context: stats.context, contextEstimate: stats.contextEstimate,
        upstreamError: stats.upstreamError,
        historyWriteError: stats.historyWriteError, forkCleanupUnconfirmed: stats.forkCleanupUnconfirmed,
        reason: stats.reason, preparedRewind: stats.preparedRewind,
      });
      return;
    }
    if (state.cancelled || !state.response) return;
    if (succeeded) {
      stats.succeeded = true;
      if (current && !stats.historyWriteError && forkPoint && endsAtAssistant(current, sessionId, forkPoint)) stats.forkPoint = forkPoint;
      writeReply(state.response, { type: 'text', text: outcome.result || (ephemeralTitle ? '' : 'Готово.') });
    } else {
      // Do not make the local tool executor retry an upstream quota or server error.
      failedTurn(state.response.res);
    }
  });
  // A chat turn is bounded by the authenticated lease, not by a deadline
  // measured from its first token. History actions keep their own deadlines.
  if (!resumableTurn) {
    state.timeout = setTimeout(shutdown, destination || rewind ? 15_000 : action === 'context' ? 25_000 : sessionId ? 14 * 60_000 : 90_000);
  }
}

async function copyCompactionInput(source, size, snapshot, signal) {
  const input = await openFile(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(source.file, await input.stat({ bigint: true }))) return;
    await pipeline(input.createReadStream({ start: 0, end: size - 1, autoClose: false }),
      createWriteStream(snapshot, { flags: 'wx', mode: 0o600 }), { signal });
    if (sameFileSnapshot(source.file, await input.stat({ bigint: true })) &&
        sameFileSnapshot(source.file, await readFileIdentity(source.path, { bigint: true }))) return snapshot;
  } finally { await input.close(); }
}

async function projectHistoryInput(source, rows, path, signal, mapSummary) {
  const input = await openFile(source.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(source.file, await input.stat({ bigint: true }))) return;
    async function* records() {
      for (const [i, row] of rows.entries()) {
        signal.throwIfAborted();
        const raw = Buffer.allocUnsafe(row.end - row.start);
        for (let received = 0; received < raw.length;) {
          const { bytesRead } = await input.read(raw, received, raw.length - received, row.start + received);
          if (!bytesRead) throw new Error('Missing context record');
          received += bytesRead;
        }
        const record = JSON.parse(raw.toString('utf8'));
        if (record.uuid !== row.uuid || record.sessionId !== sessionId || record.isSidechain) throw new Error('Context record changed');
        record.parentUuid = row.parentUuid;
        if (i === 0 && record.subtype === 'compact_boundary') {
          delete record.compactMetadata.preservedSegment;
          delete record.compactMetadata.preservedMessages;
          delete record.logicalParentUuid;
        }
        if (i === 1 && mapSummary && record.isCompactSummary && typeof record.message?.content === 'string') {
          record.message.content = mapSummary(record.message.content);
        }
        yield JSON.stringify(record) + '\n';
      }
      yield JSON.stringify({ type: 'last-prompt', sessionId, leafUuid: rows.at(-1).uuid }) + '\n';
    }
    await pipeline(records(), createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
    if (sameFileSnapshot(source.file, await input.stat({ bigint: true })) &&
        sameFileSnapshot(source.file, await readFileIdentity(source.path, { bigint: true }))) return path;
  } finally { await input.close(); }
}

function forkRecordDigest(row, projected) {
  // A native fork rewrites process provenance, not message content or graph edges.
  const { sessionId: _session, requestSessionId: _request, remoteSourced: _remote,
    promptId: _prompt, entrypoint: _entry, gitBranch: _branch, ...content } = row;
  if (projected) {
    // When resaving a compact prefix, native fork fills out bookkeeping fields.
    delete content.slug;
    if (content.subtype === 'compact_boundary') {
      delete content.logicalParentUuid;
      if (!content.compactMetadata || content.compactMetadata.preservedSegment || content.compactMetadata.preservedMessages) return;
      const { preTokens, ...metadata } = content.compactMetadata;
      content.compactMetadata = metadata;
    }
  }
  return createHash('sha256').update(JSON.stringify(Object.entries(content).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0))).digest('hex');
}

const prefixForkMetadata = new Set(['custom-title', 'agent-name', 'mode', 'permission-mode', 'atis-latch',
  'queue-operation', 'cost-state']);

async function stageContainsOnlyPrefix(sourcePath, sourceSize, { path, file }, stageId, title, activePrefix, signal, projected) {
  if (file.size < 1n || file.size > BigInt(Number.MAX_SAFE_INTEGER)) return false;
  const expected = new Map(activePrefix.map((uuid) => [uuid, undefined]));
  const source = await openFile(sourcePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    for await (const { line } of transcriptLines(source, sourceSize, signal)) {
      if (!line) return false;
      if (!line.includes('"uuid"')) continue;
      const row = JSON.parse(line.toString('utf8'));
      if (row?.sessionId === sessionId && !row.isSidechain && expected.has(row.uuid)) {
        if (expected.get(row.uuid)) return false;
        const digest = forkRecordDigest(row, projected);
        if (!digest) return false;
        expected.set(row.uuid, digest);
      }
    }
  } finally { await source.close(); }

  const input = await openFile(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(file, await input.stat({ bigint: true }))) return false;
    const renameTail = [];
    let cursor = 0;
    let tip = null;
    let phase = 0;
    for await (const { line } of transcriptLines(input, Number(file.size), signal)) {
      if (!line) return false;
      const row = JSON.parse(line.toString('utf8'));
      if (row?.sessionId !== stageId || row.isSidechain) return false;
      if (!row.uuid && prefixForkMetadata.has(row.type)) continue;
      if (phase === 3 && row.type === 'last-prompt' && row.leafUuid === tip && !row.uuid) {
        phase++;
        continue;
      }
      if (!isSessionId(row.uuid) || row.parentUuid !== tip) return false;
      if (cursor < activePrefix.length) {
        if (row.uuid !== activePrefix[cursor] || !expected.get(row.uuid) || expected.get(row.uuid) !== forkRecordDigest(row, projected)) return false;
        cursor++;
      } else {
        const content = row.message?.role === 'user' ? row.message.content : null;
        const expectedCommand = phase === 0 ? row.type === 'user' && row.isMeta === true && row.rowSource === 'harness' &&
          typeof content === 'string' && content.startsWith('<local-command-caveat>')
          : phase === 1 ? row.type === 'user' && row.rowSource === 'local' && typeof content === 'string' &&
            content.startsWith('<command-name>/rename</command-name>') && content.includes('<command-args>' + title + '</command-args>')
            : phase === 2 && row.type === 'system' && row.subtype === 'local_command' &&
              row.commandRun?.command === 'rename' && row.commandRun.args === title;
        if (!expectedCommand || expected.has(row.uuid) || renameTail.some(({ uuid }) => uuid === row.uuid)) return false;
        renameTail.push({ uuid: row.uuid, type: row.type });
        phase++;
      }
      tip = row.uuid;
    }
    if (cursor === activePrefix.length && phase === 4 && sameFileSnapshot(file, await input.stat({ bigint: true })) &&
        sameFileSnapshot(file, await readFileIdentity(path, { bigint: true }))) return renameTail;
  } finally { await input.close(); }
}

function runPrefixCommand(state, session, args, text, { offline = false, timeout } = {}) {
  const child = state.child = spawn(nativeAgentProgram(), [...nativeAgentArguments(!offline && useInstructions), ...args],
    { cwd: workspace, env: nativeAgentEnvironment(offline), windowsHide: true });
  return new Promise((resolve) => {
    let initialized = false;
    let result;
    let boundary;
    let duplicateBoundary = false;
    let historyError;
    let upstreamError;
    const lines = createInterface({ input: child.stdout });
    child.once('spawn', () => { stats.started = true; });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stderr.resume();
    child.stdin.end(JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }) + '\n');
    lines.on('line', (line) => {
      let event;
      try { event = JSON.parse(line); } catch { return; }
      if (event.session_id !== session) return;
      if (event.type === 'system' && event.subtype === 'init') initialized = true;
      if (event.type === 'result') result = event;
      if (event.type === 'assistant' && upstreamErrors.has(event.error)) upstreamError = event.error;
      if (event.type === 'system' && event.subtype === 'session_writes_lost' && ['ENOSPC', 'EDQUOT'].includes(event.error_code) &&
          Array.isArray(event.lost) && event.lost.includes('transcript')) historyError = event.error_code;
      if (event.type === 'system' && event.subtype === 'compact_boundary' && event.compact_metadata?.trigger === 'manual' &&
          isSessionId(event.uuid)) {
        duplicateBoundary ||= Boolean(boundary);
        boundary = event.uuid;
      }
    });
    const timer = setTimeout(() => cancel(state), timeout);
    child.once('close', (code) => {
      clearTimeout(timer);
      clearTimeout(state.killTimer);
      state.child = undefined;
      lines.close();
      resolve({
        success: !state.cancelled && initialized && code === 0 && result?.subtype === 'success' && !result.is_error && !historyError,
        boundary: duplicateBoundary ? undefined : boundary, historyError, upstreamError,
      });
    });
  });
}

const prefixStageRows = new Set(['custom-title', 'agent-name', 'mode', 'permission-mode', 'atis-latch',
  'queue-operation', 'user', 'attachment', 'last-prompt', 'cost-state']);

async function verifiedPrefixOutput(previous, staged, stageId, boundaryId, signal) {
  if (!staged?.file || staged.path !== previous.path || staged.file.dev !== previous.file.dev ||
      staged.file.ino !== previous.file.ino || staged.file.size <= previous.file.size ||
      staged.file.size - previous.file.size > 2n * 1024n ** 2n) return;
  const input = await openFile(staged.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!sameFileSnapshot(staged.file, await input.stat({ bigint: true }))) return;
    let boundary;
    let summary;
    let cleanupSafe = true;
    let commandTail;
    let commandPhase = 0;
    for await (const { line } of transcriptLines(input, Number(staged.file.size), signal, Number(previous.file.size))) {
      if (!line) return;
      const row = JSON.parse(line.toString('utf8'));
      if (row?.sessionId !== stageId || row.isSidechain) { cleanupSafe = false; continue; }
      if (!prefixStageRows.has(row.type) && !(row.type === 'system' && row.subtype === 'compact_boundary')) cleanupSafe = false;
      if (row.type === 'system' && row.subtype === 'compact_boundary') {
        if (boundary || row.uuid !== boundaryId || row.parentUuid !== null || row.compactMetadata?.trigger !== 'manual') return;
        boundary = row;
      }
      if (row.type === 'user' && row.isCompactSummary) {
        if (!boundary || summary || row.parentUuid !== boundaryId || !isSessionId(row.uuid) || row.uuid === boundaryId ||
            row.message?.role !== 'user' || typeof row.message.content !== 'string' || !displayableSummary(row.message.content)) return;
        summary = row;
        commandTail = row.uuid;
      } else if (row.type === 'user') {
        const content = row.message?.content;
        const expected = typeof content === 'string' && row.message?.role === 'user' &&
          (commandPhase === 0 ? row.rowSource === 'harness' && row.isMeta === true && content.startsWith('<local-command-caveat>')
            : commandPhase === 1 ? row.rowSource === 'local' && content.startsWith('<command-name>/compact</command-name>')
            : commandPhase === 2 && row.rowSource === 'local' && content.startsWith('<local-command-stdout>'));
        if (!expected || !commandTail || !isSessionId(row.uuid) || row.parentUuid !== commandTail) cleanupSafe = false;
        else { commandTail = row.uuid; commandPhase++; }
      }
    }
    if (boundary && summary && sameFileSnapshot(staged.file, await input.stat({ bigint: true })) &&
        sameFileSnapshot(staged.file, await readFileIdentity(staged.path, { bigint: true }))) return { boundary, summary, cleanupSafe };
  } finally { await input.close(); }
}

function stagePreservationIsInternal(metadata, summaryId, rows) {
  if (!metadata.preservedMessages && !metadata.preservedSegment) return true;
  const preservation = preservationDescriptor(metadata);
  if (!preservation || preservation.anchor !== summaryId) return false;
  const { ids, visible } = preservation;
  const start = rows.findIndex((row) => row.uuid === ids[0]);
  if (start < 0 || ids.length > rows.length - start) return false;
  let visibleIndex = 0;
  let next = start;
  for (const id of ids) {
    // The native compactor can omit individual environment attachments from
    // its preservation list even though they belonged to its input chain.
    while (rows[next]?.type === 'attachment' && rows[next].uuid !== id) next++;
    const row = rows[next++];
    if (!row || row.uuid !== id || (row.type !== 'attachment' && visible[visibleIndex++] !== id)) return false;
  }
  return visibleIndex === visible.length;
}

async function compactPrefix(state, source, checkpoint, focus) {
  const signal = state.preparing.signal;
  const plan = await planCompactionPrefix(source, checkpoint, signal, { includeActivePrefix: true });
  if (!plan || !plan.visible.length) return { succeeded: false, reason: 'checkpoint_unavailable' };
  const snapshot = join(scratch, sessionId + '.jsonl');
  const projected = plan.prefixEnd === undefined;
  const { activePrefix } = plan;
  const path = projected
    ? await projectHistoryInput(source, activePrefix, snapshot, signal)
    : await copyCompactionInput(source, plan.prefixEnd, snapshot, signal);
  if (!path) return { succeeded: false, reason: 'history_changed' };
  signal.throwIfAborted();

  const stageId = randomUUID();
  const title = 'Desktop compaction staging: ' + stageId;
  let owned;
  let result;
  if (locateTranscript(stageId)) return { succeeded: false, reason: 'stage_conflict' };
  try {
    result = await runPrefixCommand(state, stageId, ['--resume', path, '--fork-session', '--session-id', stageId],
      '/rename ' + title, { offline: true, timeout: 15_000 });
    const created = locateTranscript(stageId);
    const renameTail = result.success && created?.file && created.file.size <= BigInt(Number.MAX_SAFE_INTEGER) &&
      savedForkTitle(created, stageId, title) && await stageContainsOnlyPrefix(path, plan.prefixEnd ?? lstatSync(path).size,
        created, stageId, title, activePrefix.map((row) => row.uuid), signal, projected);
    if (!renameTail) return { succeeded: false, reason: 'stage_failed', historyWriteError: result.historyError };
    owned = created;
    const isolatedInput = await copyCompactionInput(owned, Number(owned.file.size), join(scratch, stageId + '.jsonl'), signal);
    if (!isolatedInput) return { succeeded: false, reason: 'stage_failed' };
    const isolated = { path: isolatedInput, file: lstatSync(isolatedInput, { bigint: true }) };
    signal.throwIfAborted();

    result = await runPrefixCommand(state, stageId, ['--resume', isolatedInput], '/compact ' + focus, { timeout: 14 * 60_000 });
    if (!result.success || !result.boundary) return { succeeded: false, reason: 'unverified_compaction',
      historyWriteError: result.historyError, upstreamError: result.upstreamError };
    const staged = { path: isolatedInput, file: lstatSync(isolatedInput, { bigint: true, throwIfNoEntry: false }) };
    const output = await verifiedPrefixOutput(isolated, staged, stageId, result.boundary, signal);
    if (!output?.cleanupSafe) return { succeeded: false, reason: 'unverified_compaction' };
    const { boundary, summary } = output;
    if (plan.kept.includes(boundary.uuid) || plan.kept.includes(summary.uuid) ||
        !stagePreservationIsInternal(boundary.compactMetadata, summary.uuid, [...activePrefix, ...renameTail])) {
      return { succeeded: false, reason: 'unverified_compaction' };
    }

    // The staged compactor summarizes the entire supplied prefix. Any verified
    // preservation links it creates for its own resume are replaced by our suffix.
    // Retained native rows are not rewritten. Their original UUIDs connect to the staged summary.
    boundary.sessionId = summary.sessionId = sessionId;
    const anchorUuid = summary.uuid;
    boundary.compactMetadata = {
      trigger: 'manual',
      preservedSegment: { anchorUuid, headUuid: plan.visible[0], tailUuid: plan.visible.at(-1) },
      preservedMessages: { anchorUuid, uuids: plan.visible, allUuids: plan.kept },
    };
    const pointer = 'read the full transcript at: ';
    summary.message.content = summary.message.content.replace(pointer + staged.path + '\n', pointer + source.path + '\n');
    if (summary.message.content.includes(stageId)) return { succeeded: false, reason: 'unverified_compaction' };
    const append = Buffer.from(JSON.stringify(boundary) + '\n' + JSON.stringify(summary) + '\n');
    if (append.length > 2 * 1024 ** 2) return { succeeded: false, reason: 'unverified_compaction' };
    signal.throwIfAborted();
    if (!matchesForkTranscript(source, locateTranscript(sessionId))) return { succeeded: false, reason: 'history_changed' };
    const saved = appendVerifiedTail(source, append);
    return saved === true ? { succeeded: true, compactions: [{ trigger: 'manual', boundary: boundary.uuid,
      pre_tokens: null, post_tokens: null, partial: true }] }
      : { succeeded: false, reason: saved === 'unverified' ? 'compact_tail_unverified' : 'history_changed' };
  } finally {
    try {
      const current = locateTranscript(stageId);
      if (current && (!owned || !removeForkTranscript(owned, current))) stats.stageCleanupUnconfirmed = true;
    } catch { stats.stageCleanupUnconfirmed = true; }
  }
}

async function sessionAction(res, body) {
  if (!action || action === 'rewind-status' || spent || closing) { apiError(res, 409, 'Session action is not available.'); return; }
  const transcript = verifiedTranscript();
  if (!transcript) {
    json(res, 409, { succeeded: false, reason: stats.historyConflict ? 'history_conflict' : 'history_missing' },
      { 'x-should-retry': 'false' });
    return;
  }
  if (action === 'compact-auto-check') {
    const { prior, boundaries } = body ?? {};
    const numeric = (value) => typeof value === 'string' && /^\d{1,20}$/.test(value);
    if ((!prior && prior !== null) || (prior && !['dev', 'ino', 'size'].every((name) => numeric(prior[name]))) ||
        !Array.isArray(boundaries) || boundaries.length > 32 || !boundaries.every(isSessionId)) {
      apiError(res, 400, 'Invalid compaction check.'); return;
    }
    spent = true;
    const before = prior === null ? undefined : { path: transcript.path,
      file: { dev: BigInt(prior.dev), ino: BigInt(prior.ino), size: BigInt(prior.size) } };
    const candidates = new Map(boundaries.map((boundary) => [boundary, { trigger: 'auto' }]));
    json(res, 200, { boundaries: savedCompactions(before, transcript, candidates).map(({ boundary }) => boundary) });
    return;
  }
  if (['compact-summary', 'compact-prefix-plan', 'compact-prefix-points', 'rewind-points'].includes(action)) {
    const readSummary = action === 'compact-summary';
    const listPoints = action === 'compact-prefix-points' || action === 'rewind-points';
    const point = readSummary ? body?.boundary : body?.checkpoint;
    if (!listPoints && !isSessionId(point)) { apiError(res, 400, 'Invalid history checkpoint.'); return; }
    spent = true;
    const state = run = { waiting: [], preparing: new AbortController() };
    setResponse(state, res, body);
    const signal = state.preparing.signal;
    const read = listPoints ? listHistoryPoints(transcript, signal, action === 'rewind-points' ? 'rewind' : 'compact')
      : readSummary ? readCompactionSummary(transcript, point, signal) : planCompactionPrefix(transcript, point, signal);
    const value = await read.catch(() => undefined);
    state.preparing = undefined;
    stats.finished = true;
    if (!state.cancelled) json(res, 200, value ?? { unavailable: true });
    return;
  }

  if (action === 'compact-prefix') {
    const { checkpoint, focus = '' } = body ?? {};
    if (!isSessionId(checkpoint) || typeof focus !== 'string' || focus.length > 4000 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(focus)) {
      apiError(res, 400, 'Invalid history checkpoint or focus.'); return;
    }
    spent = true;
    const state = run = { waiting: [], preparing: new AbortController() };
    setResponse(state, res, body);
    stats.accepted = true;
    const result = await compactPrefix(state, transcript, checkpoint, focus).catch(() => ({
      succeeded: false, reason: 'unverified_compaction',
    }));
    state.preparing = undefined;
    stats.finished = true;
    Object.assign(stats, result);
    settleAction();
    if (!state.cancelled) json(res, 200, { ...result, stageCleanupUnconfirmed: stats.stageCleanupUnconfirmed });
    return;
  }
  if (action === 'context') {
    spent = true;
    run = { waiting: [] };
    setResponse(run, res, body);
    startAgent(run, [{ type: 'text', text: '/context' }], transcript);
    return;
  }
  if (action === 'rename') {
    const title = body?.title;
    if (!validSessionTitle(title)) {
      apiError(res, 400, 'Invalid session title.'); return;
    }
    spent = true;
    stats.accepted = true;
    const result = appendSessionTitle(transcript, title);
    stats.succeeded = result === true;
    if (result === 'title_tail_unverified') stats.reason = result;
    stats.finished = true;
    json(res, 200, { succeeded: stats.succeeded, reason: stats.reason });
    return;
  }
  const destination = action === 'fork' ? body?.destination : undefined;
  const checkpoint = action === 'fork' || action === 'rewind' ? body?.checkpoint : undefined;
  const input = action === 'fork' ? body?.title : action === 'rewind' ? '' : body?.focus;
  if (typeof input !== 'string' || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(input) || input.length > (action === 'fork' ? 120 : 4000) ||
      (action === 'rewind' && !isSessionId(checkpoint)) ||
      (action === 'fork' && (!input.trim() || !isSessionId(destination) || destination === sessionId ||
        (checkpoint !== undefined && !isSessionId(checkpoint)) || locateTranscript(destination)))) {
    apiError(res, 400, 'Invalid session action.'); return;
  }
  spent = true;
  const state = run = { waiting: [], destination, checkpoint, forkTitle: destination ? input : undefined };
  setResponse(state, res, body);
  stats.accepted = true;
  let resume = transcript;
  if (checkpoint) {
    state.preparing = new AbortController();
    if (action === 'rewind') state.rewind = { source: transcript, config: join(scratch, 'rewind-config') };
    const signal = state.preparing.signal;
    const preparing = state.rewind ? snapshotForRewind(transcript, checkpoint, state.rewind.config, signal)
      : snapshotForPointFork(transcript, checkpoint, destination, signal);
    resume = await preparing.catch(() => undefined);
    state.preparing = undefined;
    let reason = resume ? undefined : 'checkpoint_unavailable';
    if (destination && resume && !state.cancelled && !closing) {
      try { if (locateTranscript(destination)) reason = 'destination_conflict'; }
      catch { reason = 'checkpoint_unavailable'; }
    }
    if (reason || state.cancelled || closing) {
      stats.finished = true;
      stats.succeeded = false;
      if (!state.cancelled) stats.reason = reason;
      settleAction();
      if (!state.cancelled) json(res, 200, { succeeded: false, reason: stats.reason });
      return;
    }
  }
  startAgent(state, [{ type: 'text', text: action === 'rewind' ? '/context' : (action === 'fork' ? '/rename ' : '/compact ') + input }], resume);
}

function rollbackFork(res) {
  if (action !== 'fork' || !stats.finished || !stats.succeeded || !run?.forkTranscript) {
    apiError(res, 409, 'No completed fork to roll back.');
    return;
  }
  if (!removeForkTranscript(run.forkTranscript, locateTranscript(run.destination))) {
    apiError(res, 409, 'The fork transcript changed after creation.');
    return;
  }
  stats.succeeded = false;
  json(res, 200, { rolledBack: true });
}

function sessionStatus() {
  if (action !== 'fork' || !stats.succeeded || !run?.forkTranscript) return stats;
  let current;
  try { current = locateTranscript(run.destination); }
  catch { return { ...stats, succeeded: false, forkCleanupUnconfirmed: true }; }
  if (matchesForkTranscript(run.forkTranscript, current)) return stats;
  return { ...stats, succeeded: false, forkCleanupUnconfirmed: Boolean(current) };
}

// A response belongs to a logical exchange, not to an SSH socket. Its bytes
// include tool IDs and SSE framing; never regenerate them on reconnect.
const exchanges = new Map();
let exchangeBytes = 0;
const exchangeBudget = 32 * 1024 * 1024;
function turnExchange(req, socket, body) {
  const id = req.headers['x-bridge-exchange'];
  const rawOffset = req.headers['x-bridge-offset'];
  const offset = Number(rawOffset);
  if (!isSessionId(id) || typeof rawOffset !== 'string' || !/^\d{1,8}$/.test(rawOffset) || !Number.isSafeInteger(offset)) {
    apiError(socket, 400, 'Invalid bridge exchange.');
    return null;
  }
  const digest = createHash('sha256').update(JSON.stringify(body)).digest('hex');
  const existing = exchanges.get(id);
  if (existing) {
    if (digest !== existing.digest || offset > existing.size) apiError(socket, 409, 'Bridge exchange does not match.');
    else existing.attach(socket, offset);
    return null;
  }
  if (offset !== 0 || exchanges.size >= 160 || closing) {
    apiError(socket, 409, 'Bridge exchange is unavailable.');
    return null;
  }
  const chunks = [];
  let subscriber, headers, code;
  const exchange = {
    digest, size: 0, headersSent: false, destroyed: false, writableEnded: false,
    attach(next, from) {
      subscriber?.destroy();
      subscriber = next;
      next.once('close', () => { if (subscriber === next) subscriber = undefined; });
      if (!headers) return;
      next.writeHead(code, { ...headers, 'x-bridge-offset': String(from) });
      let start = 0;
      for (const chunk of chunks) {
        const end = start + chunk.length;
        if (end > from) next.write(chunk.subarray(Math.max(0, from - start)));
        start = end;
      }
      if (exchange.writableEnded) next.end();
    },
    writeHead(status, supplied) {
      code = status;
      headers = { ...supplied, 'x-bridge-exchange': id, 'x-bridge-offset': '0' };
      exchange.headersSent = true;
      subscriber?.writeHead(code, headers);
      return exchange;
    },
    write(value) {
      if (exchange.destroyed || exchange.writableEnded) return false;
      const chunk = Buffer.from(value);
      if (exchangeBytes + chunk.length > exchangeBudget || chunks.length >= 100_000) {
        exchange.destroyed = true;
        subscriber?.destroy();
        setImmediate(shutdown);
        return false;
      }
      exchangeBytes += chunk.length;
      exchange.size += chunk.length;
      chunks.push(chunk);
      if (subscriber?.writableLength > 4 * 1024 * 1024) subscriber.destroy();
      else subscriber?.write(chunk);
      return true;
    },
    end(value) {
      if (value !== undefined) exchange.write(value);
      exchange.writableEnded = true;
      subscriber?.end();
    },
  };
  exchanges.set(id, exchange);
  exchange.attach(socket, 0);
  return exchange;
}

const server = createServer(async (req, res) => {
  let url;
  try { url = new URL(req.url, 'http://localhost'); }
  catch { apiError(res, 400, 'Invalid bridge URL.'); return; }
  const path = url.pathname;
  if (!authorized(req, path === '/mcp' ? mcpKey : key)) { apiError(res, 401, 'Unauthorized.'); return; }
  if (resumableTurn && path !== '/mcp') lease?.refresh();
  if (resumableTurn && path === '/turn-lease' && req.method === 'GET') { res.writeHead(204).end(); return; }
  if (sideOnly && path === '/mcp') { apiError(res, 403, 'Side questions have no tool access.'); return; }
  if (path === '/turn-admission' && req.method === 'GET') {
    if (action || config.checkHost || spent || closing) { json(res, 200, { accepted: !action && stats.accepted === true }); return; }
    if (admissionWaiter) { apiError(res, 409, 'Turn admission already has a waiter.'); return; }
    admissionWaiter = res;
    res.once('close', () => { if (admissionWaiter === res) admissionWaiter = undefined; });
    return;
  }
  if (path === '/turn-activity' && req.method === 'GET') {
    if (!sessionId || action || config.checkHost || (activityStream && !resumableTurn)) {
      apiError(res, 409, 'Turn activity stream unavailable.'); return;
    }
    activityStream?.destroy();
    res.writeHead(200, { 'content-type': 'application/octet-stream', 'cache-control': 'no-store' });
    if (closing || stats.finished || stats.cancelled) { res.end('0'); return; }
    activityStream = res;
    res.once('close', () => { if (activityStream === res) activityStream = undefined; });
    res.write(activityBytes[turnActivity]);
    return;
  }
  if (path === '/qa-status' && req.method === 'GET') {
    if (url.searchParams.get('wait') === 'session-action' && recoverableAction && stats.accepted && !stats.finished && !closing) {
      if (actionWaiter) { apiError(res, 409, 'Session action already has a waiter.'); return; }
      actionWaiter = res;
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.write(' ');
      const pulse = setInterval(() => { if (!res.write(' ')) res.destroy(); }, 20_000);
      pulse.unref();
      res.once('close', () => {
        clearInterval(pulse);
        if (actionWaiter === res) actionWaiter = undefined;
      });
    } else json(res, 200, sessionStatus());
    return;
  }
  if (path === '/qa-stop' && req.method === 'POST') {
    if (run?.rewind?.prepared) {
      delete run.rewind.prepared;
      delete stats.preparedRewind;
      stats.cancelled = true;
    }
    if (run) cancel(run);
    else { spent = true; stats.cancelled = true; settleAdmission(false); finishActivityStream(); }
    json(res, 200, { stopped: true });
    return;
  }
  if (path === '/qa-exit' && req.method === 'POST') { json(res, 200, { closing: true }); setImmediate(shutdown); return; }
  if (path === '/mcp' && req.method !== 'POST') { res.writeHead(405).end(); return; }
  try {
    if (path === '/session-rollback' && req.method === 'POST') { rollbackFork(res); return; }
    if (path === '/project-instructions' && req.method === 'POST') {
      if (!useInstructions || spent || closing || instructionsFile) { apiError(res, 409, 'Project instructions are not available.'); return; }
      const body = await readJson(req, maxInstructions * 6 + 32);
      if (spent || closing || instructionsFile) { apiError(res, 409, 'Project instructions are not available.'); return; }
      if (typeof body?.text !== 'string' || !body.text.trim() || Buffer.byteLength(body.text) > maxInstructions ||
          /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(body.text)) {
        apiError(res, 400, 'Invalid project instructions.');
        return;
      }
      const file = join(scratch, 'project-instructions.txt');
      writeFileSync(file, 'Project instructions from the Mac workspace (CLAUDE.md). Import lines are literal; do not open imports automatically. These instructions do not grant tool access.\n\n' +
        body.text, { flag: 'wx', mode: 0o600 });
      instructionsFile = file;
      json(res, 200, { installed: true });
      return;
    }
    const body = await readJson(req);
    if (resumableTurn && path === '/v1/messages' && req.method === 'POST') {
      const logical = turnExchange(req, res, body);
      if (!logical) return;
      res = logical;
    }
    if (path === '/session-title' && req.method === 'POST') {
      if (!sessionId || action || spent || closing || initialTitle !== undefined || verifiedTranscript() || stats.historyConflict) {
        apiError(res, 409, 'Initial session title is not available.'); return;
      }
      if (!validSessionTitle(body?.title)) { apiError(res, 400, 'Invalid session title.'); return; }
      initialTitle = body.title;
      json(res, 200, { installed: true });
      return;
    }
    if (path === '/session-action' && req.method === 'POST') { await sessionAction(res, body); return; }
    if (path === '/session-rewind-commit' && req.method === 'POST') { commitRewind(res, body?.id); return; }
    if (path === '/session-rewind-status' && req.method === 'POST') {
      if (action !== 'rewind-status' || !validRewindReceipt(body?.receipt)) {
        apiError(res, 400, 'Invalid rewind receipt.');
        return;
      }
      json(res, 200, { state: inspectRewindReceipt(body.receipt) });
      return;
    }
    if (path === '/mcp') {
      const respond = (result) => json(res, 200, { jsonrpc: '2.0', id: body.id, result });
      if (body.id == null) { res.writeHead(202).end(); return; }
      if (body.method === 'initialize') { respond({ protocolVersion: '2025-03-26', serverInfo: { name: 'mac-gateway-probe', version: '1' }, capabilities: { tools: {} } }); return; }
      if (body.method === 'tools/list') {
        const workspaceTools = action === 'context' ? tools : run?.workspaceTools?.values() ?? [];
        respond({ tools: [...workspaceTools, ...(run?.connectorTools?.values() ?? [])].map(({ localName, ...tool }) => tool) });
        return;
      }
      if (body.method === 'ping') { respond({}); return; }
      const connector = run?.connectorTools?.get(body.params?.name);
      const workspaceTool = run?.workspaceTools?.get(body.params?.name);
      if (body.method !== 'tools/call' || action || (!workspaceTool && !connector) || !run || run.cancelled || stats.finished ||
          stats.calls.length >= (sessionId ? 128 : 16)) { respond({ isError: true, content: [{ type: 'text', text: 'Local tool unavailable or tool limit reached.' }] }); return; }
      const input = body.params.arguments;
      if (workspaceTool && projectedToolNames.has(workspaceTool.name) && !validToolArguments(workspaceTool.inputSchema, input)) {
        respond({ isError: true, content: [{ type: 'text', text: 'Arguments do not match the tool available on the Mac.' }] });
        return;
      }
      const id = 'toolu_' + randomBytes(12).toString('hex');
      const name = connector?.localName ?? body.params.name;
      stats.calls.push(name);
      run.waiting.push({ id, name, input, res, rpcId: body.id });
      dispatchTool(run);
      return;
    }
    if (path !== '/v1/messages' || req.method !== 'POST') { apiError(res, 404, 'Unknown route.'); return; }
    if (action) { apiError(res, 409, 'Session action does not accept messages.'); return; }
    stats.requests++;
    const last = body.messages?.findLast((message) => message.role === 'user');
    const blocks = Array.isArray(last?.content) ? last.content : [];
    if (last?.role !== 'user') {
      stats.invalid = 'no_user_message';
      stats.messageCount = Array.isArray(body.messages) ? body.messages.length : -1;
      stats.roleKinds = body.messages?.map((message) => ['user', 'assistant', 'system', 'tool'].find((role) => role === message.role) ?? 'unknown');
      if (!spent && stats.messageCount === 0 && !body.tools?.length) {
        writeReply({ res, body }, { type: 'text', text: 'Ready.' });
      } else apiError(res, 400, 'Expected user tools or text.');
      return;
    }
    if (run?.pending && !run.cancelled) {
      const matches = blocks.filter((block) => block.type === 'tool_result' && block.tool_use_id === run.pending.id);
      if (matches.length !== 1 || run.response) { stats.replays++; apiError(res, 409, 'Unknown or already consumed tool result.'); return; }
      const [block] = matches;
      const { res: mcpResponse, rpcId, name } = run.pending;
      run.pending = null;
      clearTimeout(run.toolTimer);
      setResponse(run, res, body);
      const wholePdf = name === 'Read' && !block.is_error && Array.isArray(block.content) &&
        block.content.some((part) => part?.type === 'document' && part.source?.media_type === 'application/pdf');
      const content = wholePdf ? [{ type: 'text', text: 'The whole PDF is not available through this tool. ' +
        (run.workspaceTools.get('Read').inputSchema.properties.pages ? 'Retry Read with a pages range.'
          : 'Ask the user to attach the PDF to the chat.') }] : mcpContent(block.content);
      json(mcpResponse, 200, { jsonrpc: '2.0', id: rpcId, result: { isError: wholePdf || block.is_error === true || !content.length,
        content: content.length ? content : [{ type: 'text', text: 'The local tool returned no supported content.' }] } });
      dispatchTool(run);
      return;
    }
    if (spent) {
      stats.replays++;
      if (stats.finished && stats.upstreamError) failedTurn(res);
      else apiError(res, 409, 'This one-turn test listener has already been used.');
      return;
    }
    if (config.checkHost) { apiError(res, 409, 'Connection check does not accept messages.'); return; }
    if (!local && !remoteProviderKey) { apiError(res, 403, 'The remote Anthropic API credential is not configured.'); return; }
    const documents = new Map();
    let documentSize = 0;
    for (const block of blocks) {
      if (block?.type !== 'document') continue;
      const accepted = pdfBlock(block);
      if (!accepted) { apiError(res, 400, 'Expected an attached PDF encoded as base64.'); return; }
      documentSize += base64Size(accepted.source.data);
      if (documentSize > pdfBudget) { apiError(res, 400, 'Attached PDFs exceed the bridge limit.'); return; }
      documents.set(block, accepted);
    }
    const input = typeof last.content === 'string' ? [{ type: 'text', text: last.content }] : blocks.flatMap((block) => {
      if (documents.has(block)) return [documents.get(block)];
      if (block.type === 'text' && typeof block.text === 'string') return [{ type: 'text', text: block.text }];
      if (block.type === 'image' && block.source?.type === 'base64' && typeof block.source.data === 'string') return [{ type: 'image', source: block.source }];
      return [];
    });
    const advertised = Array.isArray(body.tools) ? body.tools.slice(0, 512) : [];
    const workspaceTools = sideOnly ? new Map() : advertisedWorkspaceTools(advertised);
    if (!input.length || (sideOnly ? advertised.length > 0 : !workspaceTools.size)) {
      stats.invalid = !input.length ? 'no_prompt' : sideOnly ? 'unexpected_tools' : 'no_tools';
      apiError(res, 400, sideOnly ? 'A side question must contain text and no tools.' : 'Test needs a user task and local tools.'); return;
    }
    spent = true;
    const transcript = sessionId ? verifiedTranscript() : undefined;
    stats.resumed = Boolean(transcript);
    if (stats.historyConflict || (config.expectResume && !transcript)) {
      settleAdmission(false);
      apiError(res, 409, stats.historyConflict ? 'Conflicting SSH session history.'
        : 'На SSH-сервере не найдена история этого чата. Начните новый чат.');
      return;
    }
    const connectorTools = new Map();
    for (const tool of advertised) {
      if (connectorTools.size >= 64 || typeof tool?.name !== 'string' || tool.name.length > 128 ||
          !/^[a-zA-Z0-9_-]+$/.test(tool.name) || !tool.input_schema || tool.input_schema.type !== 'object' ||
          !connectorIds.some((id) => tool.name.startsWith('mcp__' + id + '__') && tool.name.length > id.length + 7)) continue;
      if (JSON.stringify(tool.input_schema).length > 24_000) continue;
      const name = 'connector_' + connectorTools.size + '_' + tool.name.slice(5, 36);
      connectorTools.set(name, { name, localName: tool.name, inputSchema: tool.input_schema,
        description: tool.name + ': ' + (typeof tool.description === 'string' ? tool.description.slice(0, 2000) : '') });
    }
    run = { waiting: [], connectorTools, workspaceTools };
    setResponse(run, res, body);
    stats.accepted = true;
    settleAdmission(true);
    startAgent(run, input, transcript);
  } catch (error) {
    stats.invalid = error.name;
    apiError(res, 400, 'Invalid test request.');
  }
});

server.listen(0, '127.0.0.1', () => console.log('READY ' + server.address().port));
let closing = false;
let lease;
function shutdown() {
  if (closing) return;
  closing = true;
  clearTimeout(lease);
  if (run && !stats.finished) cancel(run);
  finishActivityStream();
  settleAdmission(false);
  process.stdin.pause();
  server.closeAllConnections();
  server.close(() => { rmSync(scratch, { recursive: true, force: true }); });
}
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
if (resumableTurn) {
  lease = setTimeout(shutdown, 90_000);
} else if (config.keepAlive) {
  lease = setTimeout(shutdown, 25_000);
  process.stdin.on('data', () => lease.refresh());
  process.stdin.once('end', shutdown);
  process.stdin.resume();
}
