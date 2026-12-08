import { lstatSync, realpathSync } from 'node:fs';
import { link, mkdtemp, opendir, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileSnapshotRevision, matchesImageHeader, readStableSnapshot } from './attachment-snapshot.mjs';
import { Worker } from 'node:worker_threads';
import { saveWorkspaceFile, within, workspacePreview } from './workspace-data.mjs';
import { confirmedQuestionAnswers, questionTool, redact, sshDirectoryIdentity, validQuestions } from './cli.mjs';
import { discoverWindowsMcp } from './windows-ssh-mcp.mjs';
import { runWindowsSshCommand, windowsCommandLimit } from './windows-ssh-command.mjs';
import { pdfPageRange, renderWindowsPdfPages } from './windows-pdf.mjs';

const fileSchema = { file_path: { type: 'string' } };
const schema = (properties, required) => ({ type: 'object', properties: { ...fileSchema, ...properties },
  required: ['file_path', ...required], additionalProperties: false });
const text = { type: 'string' };
const searchSchema = (properties = {}) => ({ type: 'object', properties: { pattern: text, path: text, ...properties },
  required: ['pattern'], additionalProperties: false });
const grepContextNames = ['context', '-A', '-B', '-C'];
const maxGrepContext = 20;
const tools = [
  { name: 'Read', input_schema: schema({ offset: { type: 'integer' }, limit: { type: 'integer' }, pages: text }, []) },
  { name: 'Glob', input_schema: searchSchema() },
  { name: 'Grep', input_schema: searchSchema({ glob: text, output_mode: { type: 'string', enum: ['content', 'files_with_matches', 'count'] },
    ...Object.fromEntries(grepContextNames.map((name) => [name, { type: 'integer', minimum: 0, maximum: maxGrepContext }])),
    '-i': { type: 'boolean' }, '-n': { type: 'boolean' }, '-o': { type: 'boolean' }, multiline: { type: 'boolean' },
    head_limit: { type: 'number' }, offset: { type: 'number' } }) },
  { name: 'Edit', input_schema: schema({ old_string: text, new_string: text, replace_all: { type: 'boolean' } }, ['old_string', 'new_string']) },
  { name: 'Write', input_schema: schema({ content: text }, ['content']) },
];
const commandTool = { name: 'Bash', description: 'Run Windows PowerShell on the local PC using PowerShell syntax.',
  input_schema: { type: 'object', properties: { command: text, description: text,
    timeout: { type: 'integer', minimum: 1, maximum: windowsCommandLimit } }, required: ['command'], additionalProperties: false } };
const maximumText = 384 * 1024;
const readTools = new Set(['Read', 'Glob', 'Grep']);
const protectedSegment = /^(?:\.git|\.claude|\.ssh|\.mcp\.json|(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(?:\..*)?)$/iu;

function locateProjectEntry(session, value, kind, canUseWorkspace) {
  if (typeof value !== 'string' || value.length > 8192 || /[\0<>"|?*]/.test(value) || /^[\\/]{2}/.test(value)) throw new Error();
  const path = resolve(session.cwd, value);
  const root = [session.cwd, ...Object.keys(session.sshScopes ?? {})].find((candidate) => within(candidate, path));
  if (!root || !canUseWorkspace()) throw new Error();
  const identity = sshDirectoryIdentity(root);
  if (!identity || (root !== session.cwd && identity !== session.sshScopes[root]) ||
      (root === session.cwd && session.primaryIdentity && session.primaryIdentity !== identity)) throw new Error();
  const local = relative(root, path);
  if (!local && kind === 'file') throw new Error();
  const segments = local ? local.split(sep) : [];
  if (isAbsolute(local) || segments.some((segment) => protectedSegment.test(segment) ||
      /^\.claude-edit-/i.test(segment) || /[:\x00-\x1f]|[ .]$/.test(segment))) throw new Error();
  let current = root;
  let directory = true;
  let size = 0;
  for (const [index, segment] of segments.entries()) {
    current = resolve(current, segment);
    const stat = lstatSync(current, { throwIfNoEntry: false });
    const final = index === segments.length - 1;
    if (!stat && final && kind === 'file') return { root, path, local, exists: false };
    if (!stat || realpathSync(current) !== current) throw new Error();
    directory = stat.isDirectory();
    if (directory ? final && kind === 'file' : !final || kind === 'dir' || !stat.isFile() || stat.nlink !== 1) throw new Error();
    size = stat.size;
  }
  return { root, path, local, exists: true, directory, size };
}

// Run model-provided patterns off the Electron main thread. A pathological JS
// regular expression must not freeze Stop, permission revocation or the UI.
function matchSearch(input, files, options, signal) {
  signal.throwIfAborted();
  const worker = new Worker(`
    const { parentPort, workerData: { input, files, options } } = require('node:worker_threads');
    const { matchesGlob } = require('node:path');
    const showContent = input.output_mode === 'content';
    const onlyMatching = showContent && input['-o'] === true;
    const multiline = input.multiline === true;
    const both = input['-C'] ?? input.context ?? 0;
    const before = !showContent || onlyMatching ? 0 : input['-B'] ?? both;
    const after = !showContent || onlyMatching ? 0 : input['-A'] ?? both;
    const flags = (input['-i'] ? 'iu' : 'u') + (multiline ? 'gms' : onlyMatching ? 'g' : '');
    const matcher = options.grep ? new RegExp(input.pattern, flags) : null;
    const results = [];
    let matches = 0;
    const add = (value) => {
      if (matches++ < options.offset) return;
      if (results.length < options.limit) results.push(value);
    };
    for (const file of files) {
      if (results.length >= options.limit) break;
      const glob = options.grep ? input.glob : input.pattern;
      if (glob && !matchesGlob(glob.includes('/') ? file.local : file.name, glob)) continue;
      if (!matcher) add(file.path);
      else if (typeof file.text === 'string') {
        let count = 0, lastShown = -1, contextEnd = -1;
        const source = multiline ? file.text.replaceAll('\\r\\n', '\\n') : file.text;
        const lines = source.split(/\\r?\\n/);
        if (lines.at(-1) === '') lines.pop(); // A trailing newline does not create another line.
        const line = (n, value, separator) => add(file.path + separator +
          (input['-n'] === false ? '' : (n + 1) + separator) + value.slice(0, 1000));
        let hitLines;
        if (multiline) {
          if (!lines.length) continue;
          if (showContent && !onlyMatching) hitLines = new Uint8Array(lines.length);
          let currentLine = 0, lineOffset = 0, matchedLines = 0, lastCountedLine = -1, crossedLine = false;
          const lineAt = (index) => {
            while (currentLine + 1 < lines.length && lineOffset + lines[currentLine].length < index) {
              lineOffset += lines[currentLine++].length + 1;
            }
            return currentLine;
          };
          for (const match of source.matchAll(matcher)) {
            if (match.index === source.length && source.endsWith('\\n')) break;
            count++;
            if (!showContent) {
              if (input.output_mode !== 'count') { add(file.path); break; }
              const from = lineAt(match.index);
              if (from !== lastCountedLine) { matchedLines++; lastCountedLine = from; }
              if (match[0].includes('\\n')) crossedLine = true;
            } else if (onlyMatching) {
              if (!match[0]) continue;
              const from = lineAt(match.index);
              const segments = match[0].split('\\n');
              if (segments.at(-1) === '') segments.pop();
              for (let i = 0; i < segments.length && results.length < options.limit; i++) line(from + i, segments[i], ':');
              if (results.length >= options.limit) break;
            } else {
              const from = lineAt(match.index);
              const through = lineAt(match.index + Math.max(0, match[0].length - 1));
              hitLines.fill(1, from, through + 1);
            }
          }
          if (!hitLines) {
            if (count && input.output_mode === 'count') add(file.path + ':' + (crossedLine ? count : matchedLines));
            continue;
          }
        }
        for (let n = 0; n < lines.length; n++) {
          if (onlyMatching) {
            for (const match of lines[n].matchAll(matcher)) {
              if (match[0]) line(n, match[0], ':');
              if (results.length >= options.limit) break;
            }
          } else if (hitLines ? hitLines[n] : matcher.test(lines[n])) {
            count++;
            if (showContent) {
              for (let p = Math.max(0, lastShown + 1, n - before); p < n && results.length < options.limit; p++) {
                line(p, lines[p], '-');
              }
              line(n, lines[n], ':');
              lastShown = n;
              contextEnd = n + after;
            }
            if (input.output_mode == null || input.output_mode === 'files_with_matches') { add(file.path); break; }
          } else if (n <= contextEnd) {
            line(n, lines[n], '-');
            lastShown = n;
          }
          if (results.length >= options.limit) break;
        }
        if (count && input.output_mode === 'count') add(file.path + ':' + count);
      }
    }
    parentPort.postMessage(results);
  `, { eval: true, workerData: { input, files, options } });
  return new Promise((resolve, reject) => {
    let settled = false;
    const cancel = () => finish(() => reject(signal.reason));
    const timeout = setTimeout(() => finish(() => reject(new Error('Search exceeded its processing limit. Use a simpler pattern.'))), 2000);
    function finish(callback) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      signal.removeEventListener('abort', cancel);
      void worker.terminate().catch(() => {});
      callback();
    }
    signal.addEventListener('abort', cancel, { once: true });
    worker.once('message', (result) => finish(() => resolve(result)));
    worker.once('error', () => finish(() => reject(new Error('Invalid search pattern.'))));
    worker.once('exit', () => finish(() => reject(new Error('Search ended unexpectedly.'))));
  });
}

async function searchProject(session, name, input, signal, canUseWorkspace) {
  const grep = name === 'Grep';
  if (typeof input?.pattern !== 'string' || !input.pattern || input.pattern.length > 512 ||
      (input.glob !== undefined && (typeof input.glob !== 'string' || input.glob.length > 256))) throw new Error('Invalid search pattern.');
  if (grep && grepContextNames.some((name) => {
    const value = input[name];
    return value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > maxGrepContext);
  })) throw new Error('Choose an integer from 0 to 20 for Grep context.');
  if (grep && input.multiline !== undefined && typeof input.multiline !== 'boolean') throw new Error('Grep multiline must be true or false.');
  const start = locateProjectEntry(session, input.path ?? session.cwd, grep ? 'either' : 'dir', canUseWorkspace);
  const files = [];
  let examined = 0;
  let bytes = 0;
  let incomplete = false, byteLimited = false;
  const byteBudget = 6 * 1024 * 1024;
  const fileLimited = () => examined >= 3000;
  async function visit(path, depth = 0) {
    signal.throwIfAborted();
    if (!canUseWorkspace() || fileLimited()) return;
    let item;
    try { item = locateProjectEntry(session, path, 'either', canUseWorkspace); }
    catch {
      if (depth === 0) throw new Error('The requested search path is no longer available.');
      // Protected files and links are outside the search domain.
      return;
    }
    if (item.directory) {
      if (depth >= 32) { incomplete = true; return; }
      const entries = await opendir(path).catch(() => null);
      if (!entries) {
        if (depth === 0) throw new Error('Cannot open the requested search folder.');
        incomplete = true;
        return;
      }
      for await (const entry of entries) {
        if (fileLimited()) break;
        examined++;
        if (entry.isFile() || entry.isDirectory()) await visit(join(path, entry.name), depth + 1);
      }
      return;
    }
    files.push({ path, local: relative(start.directory ? start.path : dirname(start.path), path).split(sep).join('/'),
      name: path.split(sep).at(-1) });
  }
  await visit(start.path);
  let searchable = files;
  if (grep) {
    // Apply the model-supplied glob in the worker, before excluded files can
    // consume the content-read budget on the main thread.
    const selected = input.glob ? new Set(await matchSearch({ pattern: input.glob }, files,
      { grep: false, limit: files.length + 1, offset: 0 }, signal)) : null;
    searchable = [];
    for (const file of files) {
      if (selected && !selected.has(file.path)) continue;
      signal.throwIfAborted();
      const { path } = file;
      let item;
      try { item = locateProjectEntry(session, path, 'file', canUseWorkspace); }
      catch {
        if (path === start.path) throw new Error('The requested search file is no longer available.');
        incomplete = true;
        continue;
      }
      if (!item.exists) { incomplete = true; continue; }
      if (item.size > maximumText) { incomplete = true; continue; }
      if (bytes + item.size > byteBudget) { byteLimited = true; break; }
      bytes += item.size;
      const preview = await workspacePreview(item.root, item.local, false, item.size).catch(() => null);
      if (!preview) {
        if (path === start.path) throw new Error('Cannot read the requested search file.');
        incomplete = true;
      } else if (preview.tooLarge) incomplete = true;
      if (typeof preview?.text !== 'string') continue;
      const current = locateProjectEntry(session, path, 'file', canUseWorkspace);
      if (current.path !== path || !current.exists) { incomplete = true; continue; }
      searchable.push({ ...file, text: preview.text });
    }
  }
  const limit = grep && Number.isSafeInteger(input.head_limit) ? Math.min(200, Math.max(1, input.head_limit)) : 100;
  const offset = grep && Number.isSafeInteger(input.offset) ? Math.max(input.offset, 0) : 0;
  const matches = await matchSearch(grep ? { ...input, glob: undefined } : input, searchable, { grep, limit, offset }, signal);
  signal.throwIfAborted();
  locateProjectEntry(session, start.path, grep ? 'either' : 'dir', canUseWorkspace);
  const output = matches.join('\n');
  return (output.slice(0, 48000) || 'No matches in the scanned project files.') +
    (fileLimited() || byteLimited || matches.length >= limit || output.length > 48000 ? '\nSearch limit reached. Narrow the folder or pattern.' : '') +
    (incomplete ? '\nSome project files or subfolders could not be scanned.' : '');
}

const imageTypes = new Map([
  ['.png', 'image/png'], ['.jpg', 'image/jpeg'], ['.jpeg', 'image/jpeg'], ['.gif', 'image/gif'], ['.webp', 'image/webp'],
]);

async function readProjectImage(path, mime, canRead) {
  const expected = lstatSync(path, { bigint: true });
  if (expected.nlink !== 1n || !canRead()) throw new Error('The image path changed or access was revoked.');
  const bytes = await readStableSnapshot(path, expected, 5 * 1024 ** 2);
  if (!bytes) throw new Error('The image is larger than 5 MiB. Resize it or attach it to the chat.');
  if (!matchesImageHeader(mime, bytes)) throw new Error('The image contents do not match the file extension.');
  if (!canRead()) throw new Error('The image path changed or access was revoked.');
  return { imageRevision: fileSnapshotRevision(expected), blocks: [
    { type: 'text', text: 'Image from the local project: ' + basename(path) },
    { type: 'image', source: { type: 'base64', media_type: mime, data: bytes.toString('base64') } },
  ] };
}

async function readProjectPdf(path, pages, canRead, signal, workspaceRoots) {
  const range = pdfPageRange(pages);
  const expected = lstatSync(path, { bigint: true });
  if (expected.nlink !== 1n || !canRead()) throw new Error('The PDF path changed or access was revoked.');
  const document = await readStableSnapshot(path, expected, 32 * 1024 ** 2);
  if (!document) throw new Error('PDF exceeds 32 MiB. Use a smaller PDF.');
  if (document.toString('ascii', 0, 5) !== '%PDF-') throw new Error('The contents do not match a PDF document.');
  if (!canRead()) throw new Error('The PDF path changed or access was revoked.');
  const images = await renderWindowsPdfPages(document, range, signal, workspaceRoots);
  if (!canRead()) throw new Error('The PDF path changed or access was revoked.');
  const blocks = [];
  for (const [index, data] of images.entries()) {
    blocks.push({ type: 'text', text: 'Page ' + (range.first + index) + ' of local PDF: ' + basename(path) },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data } });
  }
  return { blocks };
}

export async function executeWindowsSshFileTool(session, name, input, signal, canUseWorkspace = () => true) {
  const available = readTools.has(name) || (session.sshMode !== 'plan' && (name === 'Edit' || name === 'Write'));
  if (!available) throw new Error('This tool is unavailable in this SSH chat.');
  if (name === 'Glob' || name === 'Grep') return searchProject(session, name, input, signal, canUseWorkspace);
  const { root, path, local, exists } = locateProjectEntry(session, input?.file_path, 'file', canUseWorkspace);
  signal.throwIfAborted();
  const canCommit = () => {
    if (signal.aborted) return false;
    try {
      const current = locateProjectEntry(session, input.file_path, 'file', canUseWorkspace);
      return current.path === path && current.exists === exists;
    } catch { return false; }
  };
  if (!exists) {
    if (name !== 'Write' || typeof input.content !== 'string' || Buffer.byteLength(input.content) > maximumText ||
        !canCommit() || realpathSync(dirname(path)) !== dirname(path) || /[\0\uD800-\uDFFF]/u.test(input.content)) throw new Error();
    const scratch = await mkdtemp(join(dirname(path), '.claude-edit-'));
    try {
      const staged = join(scratch, 'file');
      await writeFile(staged, input.content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
      if (!canCommit() || realpathSync(scratch) !== scratch) throw new Error();
      await link(staged, path);
    } finally { await rm(scratch, { recursive: true, force: true }).catch(() => {}); }
    return 'File created.';
  }
  const extension = extname(path).toLowerCase();
  if (name === 'Read' && extension === '.pdf') {
    if (input.offset !== undefined || input.limit !== undefined) throw new Error('Use pages, not text line options, for a PDF.');
    return readProjectPdf(path, input.pages, canCommit, signal, [session.cwd, ...Object.keys(session.sshScopes ?? {})]);
  }
  if (name === 'Read' && input.pages !== undefined) throw new Error('The pages option applies only to PDFs.');
  const mime = name === 'Read' && imageTypes.get(extension);
  if (mime) return readProjectImage(path, mime, canCommit);
  const file = await workspacePreview(root, local, name !== 'Read');
  if (typeof file.text !== 'string' || !canCommit()) throw new Error();
  if (name === 'Read') {
    const lines = file.text.split(/\r?\n/);
    const offset = Number.isSafeInteger(input.offset) ? Math.max(input.offset - 1, 0) : 0;
    const limit = Number.isSafeInteger(input.limit) ? Math.max(1, Math.min(1500, input.limit)) : 300;
    return lines.slice(offset, offset + limit).join('\n').slice(0, 48000) || '(empty)';
  }
  let output = input.content;
  if (name === 'Edit') {
    if (!input.old_string || typeof input.old_string !== 'string' || typeof input.new_string !== 'string') throw new Error();
    const parts = file.text.split(input.old_string);
    if (parts.length === 1 || (parts.length > 2 && input.replace_all !== true)) {
      throw new Error('Exact text is absent or not unique. Read the file and retry with a unique match.');
    }
    output = parts.join(input.new_string);
  }
  const result = await saveWorkspaceFile(root, local, file.revision, output, canCommit);
  if (result.conflict) throw new Error('File changed since it was read.');
  return 'File saved.';
}

async function readBridgeReply(response, onDelta) {
  if (!response.headers.get('content-type')?.startsWith('text/event-stream') || !response.body) {
    await response.body?.cancel();
    throw new Error('Expected the bridge event stream.');
  }
  const parts = [];
  let pending = '';
  let stopReason;
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    pending += chunk;
    for (let end; (end = pending.indexOf('\n\n')) >= 0;) {
      const frame = pending.slice(0, end);
      pending = pending.slice(end + 2);
      const data = frame.split('\n').find((line) => line.startsWith('data: '));
      if (!data) continue;
      const event = JSON.parse(data.slice(6));
      if (event.type === 'error') throw new Error('The bridge ended the request.');
      if (event.type === 'message_delta') stopReason = event.delta?.stop_reason;
      if (event.type === 'message_stop') return { parts, stopReason };
      if (event.type === 'content_block_start') {
        const block = event.content_block;
        if (event.index !== parts.length || (block?.type !== 'tool_use' && block?.type !== 'text')) throw new Error();
        parts.push({ block, input: '' });
      } else if (event.type === 'content_block_delta') {
        const part = parts[event.index];
        if (part?.block.type === 'text' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
          part.block.text += event.delta.text;
          onDelta(event);
        } else if (part?.block.type === 'tool_use' && event.delta?.type === 'input_json_delta' && typeof event.delta.partial_json === 'string') {
          part.input += event.delta.partial_json;
        } else throw new Error('Unexpected bridge event.');
      } else if (event.type === 'content_block_stop') {
        const part = parts[event.index];
        if (part?.block.type === 'tool_use' && part.input) part.block.input = JSON.parse(part.input);
      }
    }
    if (pending.length > 16 * 1024 * 1024) throw new Error('Bridge frame is too large.');
  }
  throw new Error('Bridge reply ended without completion.');
}

export function startWindowsSshTurn({ session, gateway, key, content, onAdmitted, onEvent, onClose,
  canLaunchWorkspace = () => true, fullSshAccess = false, canUseFullSshAccess = () => false,
  mcpServers = {}, canUseConnector = () => false, connectorFetch, connectorStdioStart, authorizeMcp }) {
  const endpoint = new URL(gateway);
  if (endpoint.origin !== gateway || endpoint.protocol !== 'http:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port) {
    throw new Error('Недопустимый адрес локального SSH-шлюза.');
  }
  const controller = new AbortController();
  const { signal } = controller;
  let approval;
  if (!session.sideOf) {
    const primaryIdentity = sshDirectoryIdentity(session.cwd);
    if (!primaryIdentity) throw new Error('Рабочая папка больше недоступна.');
    session = { ...session, primaryIdentity };
  }
  const hasCommandGrant = () => fullSshAccess === true && !session.sideOf && session.sshMode !== 'plan' && canUseFullSshAccess();
  const workspaceTools = session.sideOf ? [] : tools.filter(({ name }) => session.sshMode !== 'plan' || readTools.has(name));
  if (!session.sideOf) workspaceTools.push({ name: questionTool, input_schema: { type: 'object',
    properties: { questions: { type: 'array' } }, required: ['questions'] } });
  if (hasCommandGrant()) workspaceTools.push(commandTool);
  const user = (parts) => ({ role: 'user', content: parts });
  function emit(type, parts, localResult) {
    onEvent({ type, message: { role: type, content: parts }, ...(localResult && { tool_use_result: localResult }) });
  }
  function confirm(id, name, input) {
    return new Promise((resolve) => {
      approval = { id, name, input, resolve };
      onEvent({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: name, input } });
    }).finally(() => { approval = undefined; });
  }
  async function run(connectors) {
    signal.throwIfAborted();
    const available = workspaceTools.concat(Array.from(connectors.values(), ({ definition }) => definition));
    let message = user(content);
    for (let exchange = 0; exchange <= 128; exchange++) {
      const response = await fetch(endpoint.origin + '/v1/messages', {
        method: 'POST', redirect: 'error', signal,
        headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
        body: JSON.stringify({ model: session.model, max_tokens: 8192, stream: true, tools: available, messages: [message] }),
      });
      if (!response.ok) { await response.body?.cancel(); return { result: false, error: 'Сервер не завершил запрос.' }; }
      if (response.headers.get('content-type')?.startsWith('text/event-stream')) onAdmitted?.();
      const { parts: received, stopReason } = await readBridgeReply(response, (event) => onEvent({ type: 'stream_event', event }));
      const parts = received.map(({ block }) => block);
      emit('assistant', parts);
      const uses = parts.filter((part) => part?.type === 'tool_use');
      if (!uses.length) return { result: stopReason === 'end_turn', error: stopReason === 'end_turn' ? '' : 'SSH-ответ не завершён.' };
      if (stopReason !== 'tool_use') return { result: false, error: 'Некорректное завершение вызова инструмента.' };
      if (uses.length !== 1 || typeof uses[0].id !== 'string') return { result: false, error: 'Некорректный вызов инструмента.' };
      const { id, name, input } = uses[0];
      let output, localResult;
      let failed = false;
      try {
        signal.throwIfAborted();
        if (!available.some((tool) => tool.name === name)) throw new Error();
        if (name === commandTool.name) {
          if (!hasCommandGrant() || !canLaunchWorkspace() || sshDirectoryIdentity(session.cwd) !== session.primaryIdentity) throw new Error();
          ({ output, failed } = await runWindowsSshCommand(session.cwd, input, signal, key, Object.keys(session.sshScopes ?? {})));
        } else if (name === questionTool) {
          if (!validQuestions(input) || redact(JSON.stringify(input), key) !== JSON.stringify(input)) throw new Error();
          output = await confirm(id, name, input);
          if (!output) throw new Error();
        } else if (connectors.has(name)) {
          if (!await confirm(id, name, input)) throw new Error();
          signal.throwIfAborted();
          ({ output, failed } = await connectors.get(name).call(input));
        } else {
          if (session.sshMode === 'manual' && !readTools.has(name) && !await confirm(id, name, input)) throw new Error();
          const fileResult = await executeWindowsSshFileTool(session, name, input, signal, canLaunchWorkspace);
          if (typeof fileResult === 'string') output = fileResult;
          else {
            output = fileResult.blocks;
            if (fileResult.imageRevision) localResult = { imageRevision: fileResult.imageRevision };
          }
        }
      } catch (error) {
        failed = true;
        if (name === commandTool.name) output = error.message || 'PowerShell is unavailable without an active Full access grant and trusted project.';
        else if (name === questionTool) output = 'The user did not answer this question, or the question was invalid.';
        else if (name?.startsWith('mcp__')) output = 'The connector call was declined, revoked, or unavailable.';
        else if (name === 'Read') output = error.code ? 'The file is no longer available in the approved project folder.' :
          error.message || 'The file is unavailable or outside an approved project folder.';
        else if (readTools.has(name)) output = error.message || 'Search is unavailable outside an approved project folder.';
        else output = 'The file operation was declined, the path is outside the selected project, or the file is unavailable. Use an ordinary UTF-8 project file.';
      }
      signal.throwIfAborted();
      message = user([{ type: 'tool_result', tool_use_id: id, content: output, is_error: failed }]);
      emit('user', message.content, localResult);
    }
    return { result: false, error: 'Достигнут лимит действий за один ответ.' };
  }
  async function execute() {
    if (session.sideOf || session.sshMode === 'plan' || !Object.keys(mcpServers).length) return run(new Map());
    const connectors = await discoverWindowsMcp(mcpServers, { key, signal, canUse: canUseConnector, fetcher: connectorFetch, stdioStart: connectorStdioStart, authorize: authorizeMcp,
      workspaceRoots: [session.cwd, ...Object.keys(session.sshScopes ?? {})],
      onUnavailable: (id, reason) => onEvent({ type: 'connector_warning', id, reason }) });
    try { return await run(connectors.tools); }
    finally { void connectors.close().catch(() => {}); }
  }
  void execute().then(onClose, () => onClose({ stopped: signal.aborted, result: false, error: signal.aborted ? '' : 'Не удалось получить ответ через SSH-шлюз.' }));
  return {
    stop() { controller.abort(); approval?.resolve(false); },
    permission(id, approved, input) {
      if (!approval || approval.id !== id || signal.aborted) return false;
      let decision = approved === true;
      if (decision && approval.name === questionTool) {
        const answers = confirmedQuestionAnswers(approval.input.questions, input?.answers);
        if (!answers) return false;
        const values = Object.values(answers);
        decision = values.length === 1 ? values[0] : JSON.stringify(answers);
        if (redact(decision, key) !== decision) return false;
      }
      approval.resolve(decision);
      approval = undefined;
      return true;
    },
  };
}
