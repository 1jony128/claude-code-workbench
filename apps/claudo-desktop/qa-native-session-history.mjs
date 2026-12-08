import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { appendFile, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const [alias, ...rest] = process.argv.slice(2);
const gatewayFile = fileURLToPath(new URL('./ssh-gateway-server.mjs', import.meta.url));

if (rest.length || (alias && !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(alias))) {
  throw new Error('Usage: node qa-native-session-history.mjs [trusted SSH alias]');
}

async function runRemote(alias) {
  // The host runs the same test and production bridge, both inside a disposable directory.
  const programs = await Promise.all([readFile(new URL(import.meta.url), 'utf8'), readFile(gatewayFile, 'utf8')]);
  const bootstrap = [
    "const fs=require('node:fs');",
    "const {join}=require('node:path');",
    "const {spawn}=require('node:child_process');",
    "const {once}=require('node:events');",
    "const {setTimeout:delay}=require('node:timers/promises');",
    '(async()=>{',
    " const dir=fs.mkdtempSync('/tmp/claude-native-qa-');",
    ' try {',
    '  const programs=JSON.parse(fs.readFileSync(0,"utf8"));',
    '  const runner=join(dir,"qa-native-session-history.mjs");',
    '  fs.writeFileSync(runner,programs[0],{mode:0o600});',
    '  fs.writeFileSync(join(dir,"ssh-gateway-server.mjs"),programs[1],{mode:0o600});',
    '  const child=spawn(process.execPath,[runner],{stdio:["ignore","inherit","inherit"],env:{...process.env,QA_HISTORY_PARENT:dir}});',
    '  const timer=setTimeout(()=>child.kill("SIGTERM"),180000);',
    '  try {',
    '   const [code,signal]=await once(child,"close");',
    '   if(signal) await delay(3500);',
    '   process.exitCode=code ?? 1;',
    '  } finally { clearTimeout(timer); }',
    ' } finally { fs.rmSync(dir,{recursive:true,force:true}); }',
    '})().catch(error=>{console.error(error.message);process.exitCode=1;});',
  ].join(' ');
  const command = "node -e '" + bootstrap.replaceAll("'", "'\"'\"'") + "'";
  const child = spawn('ssh', ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes',
    '-o', 'ClearAllForwardings=yes', '-o', 'ConnectTimeout=8', alias, command], { stdio: ['pipe', 'inherit', 'inherit'] });
  child.stdin.on('error', () => {});
  child.stdin.end(JSON.stringify(programs));
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
}

const focus = 'Keep the earlier decision and the later observation';
const summary = 'QA compact summary preserves the later observation.';
const firstReply = 'First reply.';
const prompts = {
  first: 'QA-FIRST: Keep the lavender marker as the original decision.',
  later: 'QA-LATER: This observation must not appear in the earlier branch.',
  branch: 'QA-BRANCH: Continue on this separate branch.',
  rewind: 'QA-REWIND: Continue after restoring the earlier conversation.',
};
function textMessage(request, text) {
  return { id: 'msg_qa_' + randomBytes(8).toString('hex'), type: 'message', role: 'assistant',
    model: request.model, content: [{ type: 'text', text }], stop_reason: 'end_turn', stop_sequence: null,
    usage: { input_tokens: 90, output_tokens: 20 } };
}

function fakeModel(observed, onRequest) {
  return createServer(async (req, res) => {
    try {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages')) { res.writeHead(404).end(); return; }
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks));
      res.setHeader('content-type', 'application/json');
      if (req.url.startsWith('/v1/messages/count_tokens')) { res.end(JSON.stringify({ input_tokens: 90 })); return; }
      const history = JSON.stringify(input.messages);
      const compact = history.includes(focus);
      const branch = history.includes(prompts.branch);
      const firstAnswer = input.messages.some((record) => record.role === 'assistant' && JSON.stringify(record.content).includes(firstReply));
      const hasText = (content, text) => typeof content === 'string' ? content === text
        : Array.isArray(content) && content.some((block) => block.type === 'text' && block.text === text);
      const laterPromptIndex = input.messages.findIndex(({ role, content }) => role === 'user' && hasText(content, prompts.later));
      const laterResponse = laterPromptIndex < 0 ? undefined : input.messages.slice(laterPromptIndex + 1)
        .find(({ role }) => role === 'user' || role === 'assistant');
      const laterPair = Boolean(laterResponse?.role === 'assistant' && hasText(laterResponse.content, 'Later reply.'));
      const resumePrompt = 'QA-AFTER-PARTIAL:';
      const resumeIndex = input.messages.findLastIndex(({ role, content }) => role === 'user' && JSON.stringify(content).includes(resumePrompt));
      const retainedHead = input.messages.findIndex(({ role, content }) => role === 'user' && JSON.stringify(content).includes(prompts.later));
      const preserved = retainedHead >= 0 && resumeIndex > retainedHead
        ? input.messages.slice(retainedHead, resumeIndex).map(({ role, content }) => ({ role, content })) : undefined;
      observed.push({ compact, branch, firstAnswer, laterPair, preserved, rewind: history.includes('QA-REWIND:'), first: history.includes('QA-FIRST:'),
        later: history.includes(prompts.later), summary: history.includes(summary), afterPartial: resumeIndex >= 0 });
      await onRequest?.({ compact, branch });
      const value = textMessage(input, compact ? summary : branch ? 'Branch reply.' :
        history.includes('QA-LATER:') ? 'Later reply.' : firstReply);
      if (!input.stream) { res.end(JSON.stringify(value)); return; }
      res.setHeader('content-type', 'text/event-stream');
      function emit(type, payload) {
        res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...payload }) + '\n\n');
      }
      emit('message_start', { message: { ...value, content: [], stop_reason: null } });
      emit('content_block_start', { index: 0, content_block: { type: 'text', text: '' } });
      emit('content_block_delta', { index: 0, delta: { type: 'text_delta', text: value.content[0].text } });
      emit('content_block_stop', { index: 0 });
      emit('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 20 } });
      emit('message_stop', {});
      res.end();
    } catch { if (!res.headersSent) res.writeHead(400); res.end(); }
  });
}

async function withBridge(environment, config, task) {
  const key = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [gatewayFile], {
    env: { ...environment, CLAUDE_DESKTOP_BRIDGE: JSON.stringify({
      key, keepAlive: true, model: 'claude-sonnet-5-5', effort: 'medium', ...config,
    }) },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  child.stdin.on('error', () => {});
  const heartbeat = setInterval(() => child.stdin.write('\n'), 4000);
  heartbeat.unref();
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  let request;
  try {
    const [ready] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(([code]) => { throw new Error('History bridge exited before readiness: ' + code); }),
    ]);
    const port = /^READY (\d+)$/.exec(ready)?.[1];
    assert.ok(port, 'The bridge did not publish its loopback port');
    request = (path, body, timeout = 25000) => fetch('http://127.0.0.1:' + port + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeout),
    });
    return await task(request);
  } finally {
    clearInterval(heartbeat);
    try {
      if (request) await request('/qa-exit', {}, 1000).then((res) => res.body?.cancel()).catch(() => {});
    } finally {
      child.stdin.end();
      await Promise.race([closed, delay(3500, null, { ref: false })]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      lines.close();
    }
  }
}

async function runHistoryChecks() {
  const binary = process.env.QA_CLAUDE_BINARY || 'claude';
  const root = await realpath(await mkdtemp(join(process.env.QA_HISTORY_PARENT || '/tmp', 'claude-history-qa-')));
  const observed = [];
  let changeDuringCompaction;
  const model = fakeModel(observed, async ({ compact }) => {
    if (!compact || !changeDuringCompaction) return;
    const change = changeDuringCompaction;
    changeDuringCompaction = undefined;
    await change();
  });
  const localModel = once(model, 'listening');
  model.listen(0, '127.0.0.1');
  try {
    await localModel;
    const home = join(root, 'home');
    const config = join(home, '.claude');
    const workspace = join(home, '.local', 'state', 'code-workbench-bridge');
    const projects = join(config, 'projects', workspace.replace(/[^A-Za-z0-9]/g, '-'));
    await mkdir(projects, { recursive: true, mode: 0o700 });
    await mkdir(workspace, { recursive: true, mode: 0o700 });
    await writeFile(join(workspace, 'identity'), randomBytes(32).toString('hex'), { mode: 0o600 });
    const launcher = join(root, 'claude-fixture');
    // Keep offline history operations offline. All model turns use the fixture.
    await writeFile(launcher, [
      '#!/bin/sh',
      'if [ "$ANTHROPIC_BASE_URL" = http://127.0.0.1:0 ]; then exec "$QA_NATIVE_CLI" "$@"; fi',
      'export ANTHROPIC_BASE_URL="$QA_NATIVE_BASE" ANTHROPIC_AUTH_TOKEN=local-history-qa',
      'exec "$QA_NATIVE_CLI" "$@"',
      '',
    ].join('\n'), { mode: 0o700 });
    const env = {
      PATH: process.env.PATH, HOME: home, TMPDIR: root, CODE_WORKBENCH_REMOTE_CLAUDE_CONFIG_DIR: config,
      BRIDGE_QA_CLAUDE: launcher, QA_NATIVE_CLI: binary, QA_NATIVE_BASE: 'http://127.0.0.1:' + model.address().port,
    };
    const version = spawnSync(binary, ['--version'], { env, timeout: 8000, stdio: 'ignore' });
    if (version.status !== 0) throw new Error('Install Claude Code, or set QA_CLAUDE_BINARY to its executable.');
    const source = randomUUID();
    const destination = randomUUID();
    const transcript = (session) => readFile(join(projects, session + '.jsonl'), 'utf8');
    const status = async (request) => (await request('/qa-status')).json();
    const turn = (sessionId, message, expectResume = true) => withBridge(env, { sessionId, expectResume }, async (request) => {
      const response = await request('/v1/messages', {
        model: 'claude-sonnet-5-5', tools: [{ name: 'Read' }], messages: [{ role: 'user', content: message }],
      });
      const current = await status(request);
      assert.equal(response.status, 200, 'A loopback-fixture turn failed: ' + (current.upstreamError ?? 'no status'));
      await response.json();
      assert.equal(current.succeeded, true);
      assert.equal(current.resumeAvailable, true);
      return current.forkPoint;
    });
    const action = (action, input, sessionId = source, expectSuccess = true) => withBridge(env,
      { sessionId, action, expectResume: true }, async (request) => {
      const response = await request('/session-action', input);
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.succeeded, expectSuccess, action + ' did not finish: ' + (result.reason ?? result.upstreamError ?? result.historyWriteError ?? 'no reason reported'));
      return result;
    });

    const planPrefix = (sessionId, checkpoint) => withBridge(env,
      { sessionId, action: 'compact-prefix-plan', expectResume: true }, async (request) => {
        const response = await request('/session-action', { checkpoint });
        assert.equal(response.status, 200);
        return response.json();
      });

    const listPoints = (sessionId, action = 'compact-prefix-points') => withBridge(env,
      { sessionId, action, expectResume: true }, async (request) => {
        const response = await request('/session-action', {});
        assert.equal(response.status, 200);
        return response.json();
      });

    const checkpoint = await turn(source, prompts.first, false);
    assert.ok(checkpoint, 'The native assistant checkpoint was not saved');
    const beforePoints = observed.length;
    assert.deepEqual(await listPoints(source), { checkpoints: [] }, 'The latest answer has no later context to keep');
    assert.deepEqual(await listPoints(source, 'rewind-points'), { checkpoints: [] }, 'A new chat cannot rewind its only answer');
    await turn(source, prompts.later);
    const callsAfterNewTurn = observed.length;
    assert.ok(callsAfterNewTurn > beforePoints);
    assert.deepEqual(await listPoints(source), { checkpoints: [checkpoint] });
    assert.deepEqual(await listPoints(source, 'rewind-points'), { checkpoints: [checkpoint] });
    assert.equal(observed.length, callsAfterNewTurn, 'Checking targets must not call the model');
    const before = await transcript(source);
    const literalId = randomUUID();
    const literalRows = before.trimEnd().split('\n').map((line) => ({ ...JSON.parse(line), sessionId: literalId }));
    const literalUser = literalRows.find((row) => row.type === 'user' && JSON.stringify(row.message?.content)?.includes('QA-LATER:'));
    assert.ok(literalUser);
    for (const text of ['<command-name> — what does this tag mean?',
      '<command-name>/help</command-name><command-message>where is the closing tag?']) {
      literalUser.message.content = text;
      await writeFile(join(projects, literalId + '.jsonl'), literalRows.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
      assert.deepEqual(await listPoints(literalId, 'rewind-points'), { checkpoints: [checkpoint] }, 'A literal tag does not make a prompt a local command');
      assert.deepEqual(await listPoints(literalId), { checkpoints: [checkpoint] });
    }
    const plan = await planPrefix(source, checkpoint);
    const laterPrompt = before.trimEnd().split('\n').map(JSON.parse).find((row) =>
      row.type === 'user' && JSON.stringify(row.message?.content)?.includes('QA-LATER:'));
    assert.ok(laterPrompt?.uuid);
    assert.equal(plan.kept?.[0], laterPrompt.uuid);
    const prefix = Buffer.from(before).subarray(0, plan.prefixEnd).toString('utf8');
    assert.ok(prefix.includes(prompts.first));
    assert.ok(!prefix.includes(prompts.later));
    assert.equal(await transcript(source), before, 'Planning the prefix changed the transcript');
    const compressed = await action('compact', { focus });
    assert.ok(compressed.compactions?.some((compaction) => compaction.trigger === 'manual'));
    const callsAfterFullCompaction = observed.length;
    assert.deepEqual(await listPoints(source, 'rewind-points'), { checkpoints: [] }, 'A local compaction command is not another turn');
    assert.equal(observed.length, callsAfterFullCompaction);
    assert.ok(observed.some((entry) => entry.compact && entry.first && entry.later));
    const compacted = await transcript(source);
    assert.ok(compacted.startsWith(before));
    assert.match(compacted, /"subtype":"compact_boundary"/);
    assert.ok(compacted.includes(summary), 'Claude Code did not persist the fixture summary');
    const boundary = compacted.slice(before.length).trimEnd().split('\n').map(JSON.parse).find((row) =>
      row.type === 'system' && row.subtype === 'compact_boundary');
    assert.ok(boundary?.uuid);
    const callsBeforeSummary = observed.length;
    await withBridge(env, { sessionId: source, action: 'compact-summary', expectResume: true }, async (request) => {
      const shown = await request('/session-action', { boundary: boundary.uuid });
      assert.equal(shown.status, 200);
      assert.deepEqual(await shown.json(), { summary, truncated: false });
    });
    assert.equal(observed.length, callsBeforeSummary, 'Reading the compaction summary called the model');
    assert.equal(await transcript(source), compacted, 'Reading the summary changed the transcript');


    const modelCalls = observed.length;
    await action('fork', { destination, title: 'Earlier history QA branch', checkpoint });
    assert.equal(observed.length, modelCalls, 'Forking called the model');
    const forked = await transcript(destination);
    assert.ok(forked.includes(prompts.first));
    const restoredAnswer = forked.trimEnd().split('\n').map(JSON.parse).find((row) =>
      row.uuid === checkpoint && row.type === 'assistant' && row.sessionId === destination);
    assert.ok(restoredAnswer?.message?.content?.some((part) => part.type === 'text' && part.text === firstReply),
      'The selected assistant reply was not copied into the branch');
    assert.ok(!forked.includes(prompts.later) && !forked.includes(summary));
    assert.equal(await transcript(source), compacted, 'Forking changed the source transcript');
    const branchPoint = await turn(destination, prompts.branch);
    assert.ok(branchPoint);
    const followUps = observed.filter((entry) => entry.branch);
    assert.ok(followUps.length && followUps.every((entry) => entry.first && entry.firstAnswer && !entry.later && !entry.summary));
    assert.equal(await transcript(source), compacted, 'Continuing the branch changed the source transcript');
    const branchBeforeRewind = await transcript(destination);
    const callsBeforeRewind = observed.length;
    const unavailable = await action('rewind', { checkpoint }, source, false);
    assert.equal(unavailable.reason, 'checkpoint_unavailable');
    async function readRewindReceipt(receipt, sessionId = destination) {
      return withBridge(env, { sessionId, action: 'rewind-status', expectResume: true }, async (request) => {
        const response = await request('/session-rewind-status', { receipt });
        assert.equal(response.status, 200);
        return (await response.json()).state;
      });
    }
    const abandoned = await withBridge(env, { sessionId: destination, action: 'rewind', expectResume: true }, async (request) => {
      const prepared = await request('/session-action', { checkpoint }).then((response) => response.json());
      assert.equal(prepared.preparedRewind?.checkpoint, checkpoint);
      assert.equal(await transcript(destination), branchBeforeRewind, 'Preparation changed the destination');
      assert.equal(await readRewindReceipt(prepared.preparedRewind), 'not_seen',
        'A still-live preparing tunnel must not report a terminal failure');
      return prepared.preparedRewind;
    });
    assert.equal(await readRewindReceipt(abandoned), 'unchanged', 'Closing a prepare-only tunnel must leave history unchanged');
    const receipt = await withBridge(env, { sessionId: destination, action: 'rewind', expectResume: true }, async (request) => {
      const prepared = await request('/session-action', { checkpoint }).then((response) => response.json());
      assert.equal(prepared.preparedRewind?.checkpoint, checkpoint);
      assert.equal(await transcript(destination), branchBeforeRewind, 'Preparation changed the destination');
      // Deliberately discard the commit response; no second commit on the next tunnel.
      const response = await request('/session-rewind-commit', { id: prepared.preparedRewind.id });
      assert.equal(response.status, 200);
      await response.body?.cancel();
      const retry = await request('/session-rewind-commit', { id: prepared.preparedRewind.id });
      assert.equal(retry.status, 409);
      await retry.body?.cancel();
      return prepared.preparedRewind;
    });
    assert.equal(await readRewindReceipt(receipt), 'saved', 'A new tunnel did not confirm the native append');
    assert.equal(await readRewindReceipt({ ...receipt, checkpoint: branchPoint }), 'unverified',
      'The saved rewind was incorrectly attributed to another checkpoint');
    assert.equal(await readRewindReceipt(abandoned), 'unverified', 'A different rewind was mistaken for a prepared one');
    assert.equal(observed.length, callsBeforeRewind, 'Rewinding called the model');
    const branchRewound = await transcript(destination);
    assert.ok(branchRewound.startsWith(branchBeforeRewind) && branchRewound.length > branchBeforeRewind.length);
    await turn(destination, prompts.rewind);
    assert.equal(await readRewindReceipt(receipt), 'saved', 'Later appends erased the receipt proof');
    const branchBeforeStaleCheck = await transcript(destination);
    const stale = await action('rewind', { checkpoint: branchPoint }, destination, false);
    assert.equal(stale.reason, 'checkpoint_unavailable');
    assert.deepEqual(await planPrefix(destination, branchPoint), { unavailable: true }, 'An abandoned checkpoint is not a partial compaction target');
    assert.equal(await transcript(destination), branchBeforeStaleCheck, 'An abandoned checkpoint changed the active branch');
    const rewindFollowUps = observed.filter((entry) => entry.rewind);
    assert.ok(rewindFollowUps.length && rewindFollowUps.every((entry) =>
      entry.first && entry.firstAnswer && !entry.branch && !entry.later && !entry.summary));
    assert.equal(await transcript(source), compacted, 'Rewinding the branch changed the source transcript');

    // Exercise the real gateway action against Claude Code and a loopback model.
    const targetedSource = randomUUID();
    const target = await turn(targetedSource, prompts.first, false);
    await turn(targetedSource, prompts.later);
    const last = await turn(targetedSource, prompts.branch);
    const original = await transcript(targetedSource);
    assert.deepEqual(await planPrefix(targetedSource, last), { unavailable: true }, 'There is no suffix after the latest answer');
    const keep = await planPrefix(targetedSource, target);
    assert.ok(keep.prefixEnd && keep.kept.length && keep.visible.length);
    // Compare the entire later payload against a plain resume of the unmodified graph.
    const control = randomUUID();
    const followUpPrompt = 'QA-AFTER-PARTIAL: Continue without rewriting the later prompts.';
    const controlRecords = original.trimEnd().split('\n').map((line) => ({
      ...JSON.parse(line), sessionId: control,
    }));
    await writeFile(join(projects, control + '.jsonl'), controlRecords.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
    await turn(control, followUpPrompt);
    const preservedBefore = observed.at(-1).preserved;
    assert.deepEqual(preservedBefore?.map(({ role }) => role), ['user', 'assistant', 'user', 'assistant']);
    const sourcePath = join(projects, targetedSource + '.jsonl');
    const nativeFiles = async () => (await readdir(projects)).filter((name) => name.endsWith('.jsonl')).sort();
    const beforeFiles = await nativeFiles();
    const concurrent = JSON.stringify({ type: 'qa_concurrent_marker', sessionId: targetedSource }) + '\n';
    changeDuringCompaction = () => appendFile(sourcePath, concurrent);
    const conflict = await action('compact-prefix', { checkpoint: target, focus }, targetedSource, false);
    assert.equal(conflict.reason, 'history_changed');
    assert.equal(await transcript(targetedSource), original + concurrent);
    assert.deepEqual(await nativeFiles(), beforeFiles, 'Refusal left a temporary transcript');

    const beforeSummarize = observed.length;
    const updated = await action('compact-prefix', { checkpoint: target, focus }, targetedSource);
    const calls = observed.slice(beforeSummarize);
    assert.ok(calls.length && calls.every(({ first, later, branch, compact }) => first && !later && !branch && compact));
    const nativeBoundary = (await transcript(targetedSource)).slice(original.length).trimEnd().split('\n').map(JSON.parse)
      .find((record) => record.type === 'system' && record.subtype === 'compact_boundary');
    assert.equal(updated.compactions?.[0]?.boundary, nativeBoundary?.uuid);
    assert.deepEqual(nativeBoundary?.compactMetadata?.preservedMessages?.allUuids, keep.kept);
    assert.ok((await transcript(targetedSource)).startsWith(original + concurrent));
    assert.deepEqual(await nativeFiles(), beforeFiles, 'Success left a temporary transcript');
    await turn(targetedSource, followUpPrompt);
    const continued = observed.at(-1);
    assert.ok(continued.summary && continued.later && continued.branch && !continued.first);
    const [firstPreserved, ...remaining] = continued.preserved;
    const [nativeSummaryBlock, ...originalUserBlocks] = firstPreserved.content;
    assert.equal(nativeSummaryBlock.type, 'text');
    assert.match(nativeSummaryBlock.text, /^This session is being continued/);
    assert.ok(nativeSummaryBlock.text.includes(summary) && nativeSummaryBlock.text.includes(sourcePath));

    // Native resume can merge the new summary into the first user's message and include
    // an empty system boundary after it. Exclude exactly those two structural additions.
    if (remaining[0]?.role === 'system') assert.deepEqual(remaining.shift(), { role: 'system', content: [] });
    assert.deepEqual([{ role: firstPreserved.role, content: originalUserBlocks }, ...remaining], preservedBefore);
    assert.equal(await transcript(source), compacted, 'The independent prefix scenario modified the earlier source');

    // The chosen answer for the second operation is physically before the first
    // boundary. A native resume after the second operation must keep the actual suffix.
    const beforeRepeat = await transcript(targetedSource);
    const forkFromRetained = randomUUID();
    const retainedForkPoint = keep.visible[1];
    const callsBeforeRetainedFork = observed.length;
    const retainedFork = await action('fork', { destination: forkFromRetained, title: 'Retained answer QA', checkpoint: retainedForkPoint }, targetedSource);
    assert.equal(observed.length, callsBeforeRetainedFork, 'Forking called the model');
    assert.equal(retainedFork.forkSummaryBoundary, nativeBoundary.uuid);
    const forkRows = (await transcript(forkFromRetained)).trimEnd().split('\n').map(JSON.parse);
    const retainedForkSummary = forkRows.find((row) => row.isCompactSummary && row.parentUuid === nativeBoundary.uuid);
    assert.ok(retainedForkSummary?.message?.content.includes(join(projects, forkFromRetained + '.jsonl')));
    assert.ok(!retainedForkSummary?.message?.content.includes(sourcePath));
    await withBridge(env, { sessionId: forkFromRetained, action: 'compact-summary', expectResume: true }, async (request) => {
      const response = await request('/session-action', { boundary: nativeBoundary.uuid });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { summary, truncated: false });
    });
    await turn(forkFromRetained, 'QA-FORK-RETAINED: Continue from the kept answer and its summary.');
    const retainedForkInput = observed.at(-1);
    assert.ok(retainedForkInput.summary && retainedForkInput.laterPair && !retainedForkInput.first &&
      !retainedForkInput.branch && !retainedForkInput.afterPartial, 'The fork lost the active summary or revived discarded context');
    assert.equal(await transcript(targetedSource), beforeRepeat, 'Forking a retained checkpoint changed the source');

    for (const interruption of ['turn', 'boundary']) {
      const interruptedId = randomUUID();
      const interruptedPath = join(projects, interruptedId + '.jsonl');
      const interruptedRows = beforeRepeat.trimEnd().split('\n').map((line) => ({ ...JSON.parse(line), sessionId: interruptedId }));
      const interruptedTip = interruptedRows.findLast((row) => row.type === 'last-prompt').leafUuid;
      interruptedRows.push(interruption === 'boundary'
        ? { type: 'system', subtype: 'compact_boundary', uuid: randomUUID(), parentUuid: null, sessionId: interruptedId,
            compactMetadata: { trigger: 'manual' } }
        : { type: 'user', uuid: randomUUID(), parentUuid: interruptedTip, sessionId: interruptedId,
            message: { role: 'user', content: 'This turn was interrupted.' } });
      const interruptedBytes = interruptedRows.map((row) => JSON.stringify(row) + '\n').join('');
      await writeFile(interruptedPath, interruptedBytes, { mode: 0o600 });
      const unavailableFork = randomUUID();
      const interruptedFork = await action('fork', {
        destination: unavailableFork, title: 'Unconfirmed retained answer QA', checkpoint: retainedForkPoint,
      }, interruptedId, false);
      assert.equal(interruptedFork.reason, 'checkpoint_unavailable');
      assert.equal(await transcript(interruptedId), interruptedBytes);
      await assert.rejects(() => transcript(unavailableFork), { code: 'ENOENT' });
    }
    const retainedRewind = randomUUID();
    const retainedRows = beforeRepeat.trimEnd().split('\n').map((line) => ({ ...JSON.parse(line), sessionId: retainedRewind }));
    const retainedPath = join(projects, retainedRewind + '.jsonl');
    const retainedBefore = retainedRows.map((row) => JSON.stringify(row) + '\n').join('');
    await writeFile(retainedPath, retainedBefore, { mode: 0o600 });
    const retainedCheckpoint = keep.visible[1];
    const beforeRetainedRewind = observed.length;
    const retainedReceipt = await withBridge(env, { sessionId: retainedRewind, action: 'rewind', expectResume: true }, async (request) => {
      const prepared = await request('/session-action', { checkpoint: retainedCheckpoint }).then((response) => response.json());
      assert.equal(prepared.preparedRewind?.checkpoint, retainedCheckpoint, prepared.reason || 'A retained answer must remain a rewind target');
      assert.equal(prepared.preparedRewind.retainedSummaryBoundary, nativeBoundary.uuid, 'The receipt identifies the still-active summary');
      assert.equal(await transcript(retainedRewind), retainedBefore);
      const response = await request('/session-rewind-commit', { id: prepared.preparedRewind.id });
      assert.equal(response.status, 200);
      await response.body?.cancel();
      return prepared.preparedRewind;
    });
    assert.equal(await readRewindReceipt(retainedReceipt, retainedRewind), 'saved');
    assert.equal(await readRewindReceipt({ ...retainedReceipt, retainedSummaryBoundary: randomUUID() }, retainedRewind), 'unverified');
    const { retainedSummaryBoundary: omittedBoundary, ...withoutSummary } = retainedReceipt;
    assert.equal(omittedBoundary, nativeBoundary.uuid);
    assert.equal(await readRewindReceipt(withoutSummary, retainedRewind), 'unverified');
    assert.equal(observed.length, beforeRetainedRewind);
    assert.ok((await transcript(retainedRewind)).startsWith(retainedBefore));
    await turn(retainedRewind, 'QA-REWIND-AFTER-COMPACT: Continue from the retained answer.');
    assert.ok(observed.at(-1).summary && observed.at(-1).laterPair &&
      !observed.at(-1).first && !observed.at(-1).branch && !observed.at(-1).afterPartial,
      'Plain native resume must retain the selected answer in order and exclude the abandoned suffix');
    const retainedAfter = await transcript(retainedRewind);
    const rejectedRewind = await action('rewind', { checkpoint: last }, retainedRewind, false);
    assert.equal(rejectedRewind.reason, 'checkpoint_unavailable', 'A retained but abandoned answer cannot be revived by rewind');
    assert.deepEqual(await listPoints(retainedRewind, 'rewind-points'), { checkpoints: [retainedCheckpoint] });
    assert.equal(await transcript(retainedRewind), retainedAfter);
    const callsBeforeChecking = observed.length;
    const listed = await listPoints(targetedSource);
    assert.ok(listed.checkpoints.includes(last), 'The retained answer must be offered');
    assert.ok(!listed.checkpoints.includes(target), 'The summarized answer must not be offered');
    const rewindPoints = await listPoints(targetedSource, 'rewind-points');
    assert.ok(rewindPoints.checkpoints.includes(last), 'A retained answer must remain available for rewind');
    assert.ok(!rewindPoints.checkpoints.includes(target), 'A summarized answer cannot be rewound in the original chat');
    assert.equal(observed.length, callsBeforeChecking);
    assert.equal(await transcript(targetedSource), beforeRepeat, 'Checking targets changed the original transcript');
    const nativeWithoutAttachmentId = randomUUID();
    const nativeWithoutAttachment = beforeRepeat.trimEnd().split('\n').map((line) =>
      ({ ...JSON.parse(line), sessionId: nativeWithoutAttachmentId }));
    const previousAnchor = nativeBoundary.compactMetadata.preservedMessages.anchorUuid;
    const recoveryRoot = nativeWithoutAttachment.find((row) => row.uuid === previousAnchor);
    const postSummary = nativeWithoutAttachment.slice(nativeWithoutAttachment.indexOf(recoveryRoot) + 1)
      .filter((row) => row.uuid && !row.isSidechain);
    const omitted = postSummary.find((row, i) => row.type === 'attachment' && i + 1 < postSummary.length);
    assert.ok(omitted);
    const noAttachment = [...keep.kept, ...postSummary.filter((row) => row !== omitted).map((row) => row.uuid)];
    const byId = new Map(nativeWithoutAttachment.filter((row) => row.uuid).map((row) => [row.uuid, row]));
    const allVisible = noAttachment.filter((id) => byId.get(id)?.type !== 'attachment');
    const overlayBoundary = randomUUID();
    const overlayAnchor = randomUUID();
    nativeWithoutAttachment.push(
      { type: 'system', subtype: 'compact_boundary', uuid: overlayBoundary, parentUuid: null, sessionId: nativeWithoutAttachmentId,
        compactMetadata: { trigger: 'manual', preservedSegment: { anchorUuid: overlayAnchor, headUuid: allVisible[0], tailUuid: allVisible.at(-1) },
          preservedMessages: { anchorUuid: overlayAnchor, allUuids: noAttachment, uuids: allVisible } } },
      { type: 'user', uuid: overlayAnchor, parentUuid: overlayBoundary, isCompactSummary: true, sessionId: nativeWithoutAttachmentId,
        message: { role: 'user', content: summary } },
    );
    await writeFile(join(projects, nativeWithoutAttachmentId + '.jsonl'), nativeWithoutAttachment.map((row) => JSON.stringify(row) + '\n').join(''),
      { mode: 0o600 });
    const withOmission = await planPrefix(nativeWithoutAttachmentId, last);
    assert.ok(withOmission.kept?.includes(postSummary[0].uuid));
    assert.ok(!withOmission.kept?.includes(omitted.uuid));
    const invalidAttachmentId = randomUUID();
    const invalidAttachment = nativeWithoutAttachment.map((row) => ({ ...row, sessionId: invalidAttachmentId }));
    const removed = invalidAttachment.splice(invalidAttachment.findIndex((row) => row.uuid === omitted.uuid), 1)[0];
    const skippedParent = invalidAttachment.findIndex((row) => row.uuid === removed.parentUuid);
    assert.ok(skippedParent >= 0);
    invalidAttachment.splice(skippedParent, 0, removed);
    await writeFile(join(projects, invalidAttachmentId + '.jsonl'), invalidAttachment.map((row) => JSON.stringify(row) + '\n').join(''),
      { mode: 0o600 });
    assert.deepEqual(await planPrefix(invalidAttachmentId, last), { unavailable: true }, 'A skipped attachment cannot refer to a future parent');

    const malformedId = randomUUID();
    const malformedPath = join(projects, malformedId + '.jsonl');
    const malformed = beforeRepeat.trimEnd().split('\n').map((line) => ({ ...JSON.parse(line), sessionId: malformedId }));
    const oldTip = malformed.findLast((row) => row.type === 'last-prompt').leafUuid;
    const future = randomUUID();
    const child = randomUUID();
    const newTip = randomUUID();
    malformed.push(
      { type: 'user', uuid: child, parentUuid: future, message: { role: 'user', content: 'Invalid forward link.' }, sessionId: malformedId },
      { type: 'attachment', uuid: future, parentUuid: oldTip, sessionId: malformedId },
      { type: 'assistant', uuid: newTip, parentUuid: child, sessionId: malformedId },
      { type: 'last-prompt', leafUuid: newTip, sessionId: malformedId },
    );
    const malformedBytes = malformed.map((row) => JSON.stringify(row) + '\n').join('');
    await writeFile(malformedPath, malformedBytes, { mode: 0o600 });
    const callsBeforeMalformed = observed.length;
    const corrupted = await action('compact-prefix', { checkpoint: last, focus }, malformedId, false);
    assert.equal(corrupted.reason, 'checkpoint_unavailable');
    assert.deepEqual(await listPoints(malformedId), { unavailable: true }, 'Corrupt history is not an authoritative empty list');
    assert.equal(observed.length, callsBeforeMalformed);
    assert.equal(await transcript(malformedId), malformedBytes);

    const filesBeforeRepeat = await nativeFiles();
    const callsBeforeRepeat = observed.length;
    const repeated = await action('compact-prefix', { checkpoint: last, focus }, targetedSource);
    const repeatCalls = observed.slice(callsBeforeRepeat);
    assert.ok(repeatCalls.length && repeatCalls.every(({ compact, summary, later, branch, first, afterPartial }) =>
      compact && summary && later && branch && !first && !afterPartial));
    assert.notEqual(repeated.compactions?.[0]?.boundary, nativeBoundary?.uuid);
    assert.ok((await transcript(targetedSource)).startsWith(beforeRepeat));
    assert.deepEqual(await nativeFiles(), filesBeforeRepeat);
    await turn(targetedSource, 'QA-AFTER-SECOND: Continue without restoring the summarized prefix.');
    assert.ok(observed.at(-1).summary && observed.at(-1).afterPartial);
    assert.ok(!observed.at(-1).first && !observed.at(-1).later && !observed.at(-1).branch);
    assert.deepEqual(await planPrefix(targetedSource, last), { unavailable: true }, 'The summarized answer is no longer active');

    const sourceAfterRepeat = await transcript(targetedSource);
    const branchAfterRepeat = randomUUID();
    const callsBeforeFork = observed.length;
    await action('fork', { destination: branchAfterRepeat, title: 'After repeated compaction QA' }, targetedSource);
    assert.equal(observed.length, callsBeforeFork, 'Forking a compacted chat called the model');
    await turn(branchAfterRepeat, 'QA-FORK-AFTER-SECOND: Continue a different conversation.');
    assert.ok(observed.at(-1).summary && observed.at(-1).afterPartial);
    assert.ok(!observed.at(-1).first && !observed.at(-1).later && !observed.at(-1).branch);
    assert.equal(await transcript(targetedSource), sourceAfterRepeat, 'The fork after compaction changed its source');

    // An unexpected staged user message must not reach the model; a concurrent writer
    // must not lose its stage file even after the verified private compaction succeeds.
    for (const phase of ['before-model', 'abandoned-record', 'foreign-session', 'foreign-user', 'before-publication']) {
      const raceId = randomUUID();
      const racePath = join(projects, raceId + '.jsonl');
      const raceRecords = controlRecords.map((row) => ({ ...row, sessionId: raceId }));
      const foreign = 'qa_foreign_stage_write';
      let abandoned;
      if (phase === 'abandoned-record') {
        const leaf = raceRecords.findIndex((row, i) => row.type === 'last-prompt' &&
          raceRecords.slice(0, i).some((entry) => entry.uuid === target));
        assert.ok(leaf >= 0);
        abandoned = { type: 'user', uuid: randomUUID(), sessionId: raceId, parentUuid: raceRecords[leaf].leafUuid,
          message: { role: 'user', content: foreign } };
        raceRecords.splice(leaf, 0, abandoned);
      }
      await writeFile(racePath, raceRecords.map((row) => JSON.stringify(row) + '\n').join(''), { mode: 0o600 });
      const raceHook = join(root, phase + '.cjs');
      const beforeModel = phase === 'before-model' || phase === 'abandoned-record';
      await writeFile(raceHook, `
        const fs = require('node:fs');
        const path = require('node:path');
        const open = fs.openSync;
        const stat = fs.lstatSync;
        let changed = false;
        const project = ${JSON.stringify(projects)};
        function update(candidate) {
          if (changed || typeof candidate !== 'string' || path.dirname(candidate) !== project || !candidate.endsWith('.jsonl')) return;
          let text;
          try { text = fs.readFileSync(candidate, 'utf8'); } catch { return; }
          const id = path.basename(candidate,'.jsonl');
          const beforeModel = ${beforeModel};
          if (!text.includes('Desktop compaction staging: ' + id)) return;
          changed = true;
          if (beforeModel) {
            const rows = text.trimEnd().split('\\n').map(JSON.parse);
            const abandoned = ${JSON.stringify(abandoned ?? null)};
            if (abandoned) {
              const anchor = rows.findIndex((row) => row.rowSource === 'harness' && row.parentUuid === abandoned.parentUuid &&
                typeof row.message?.content === 'string' && row.message.content.startsWith('<local-command-caveat>'));
              if (anchor < 0) throw new Error('Missing native rename chain');
              rows[anchor].parentUuid = abandoned.uuid;
              rows.splice(anchor, 0, { ...abandoned, sessionId: id });
              fs.writeFileSync(candidate, rows.map((row) => JSON.stringify(row) + '\\n').join(''));
              return;
            }
            const parentUuid = rows.findLast((row) => row.type === 'last-prompt')?.leafUuid;
            const uuid = require('node:crypto').randomUUID();
            if (!parentUuid) throw new Error('Missing native staging leaf');
            fs.appendFileSync(candidate, [
              { type: 'user', uuid, parentUuid, sessionId: id, message: { role: 'user', content: ${JSON.stringify(foreign)} } },
              { type: 'last-prompt', leafUuid: uuid, sessionId: id },
            ].map((row) => JSON.stringify(row) + '\\n').join(''));
            return;
          }
          const entry = ${JSON.stringify(phase)} === 'foreign-user'
            ? { type: 'user', uuid: require('node:crypto').randomUUID(), sessionId: id,
                message: { role: 'user', content: ${JSON.stringify(foreign)} } }
            : { type: ${JSON.stringify(foreign)}, sessionId: ${JSON.stringify(raceId)} };
          fs.appendFileSync(candidate, JSON.stringify(entry) + '\\n');
        }
        if (${JSON.stringify(phase)} !== 'before-publication') {
          fs.lstatSync = (filename, ...args) => {
            if (${beforeModel}) update(filename);
            else if (typeof filename === 'string' && path.basename(path.dirname(filename)).startsWith('claude-gateway-session-') &&
                filename.endsWith('.jsonl') && fs.readFileSync(filename, 'utf8').includes('"subtype":"compact_boundary"')) {
              update(path.join(project, path.basename(filename)));
            }
            return stat(filename, ...args);
          };
        } else {
          fs.openSync = (filename, flags, ...rest) => {
            if (!changed && filename === ${JSON.stringify(racePath)} && (flags & fs.constants.O_APPEND)) {
              for (const name of fs.readdirSync(project)) update(path.join(project,name));
            }
            return open(filename, flags, ...rest);
          };
        }
        require('node:module').syncBuiltinESMExports();
      `, { mode: 0o600 });
      const filesBeforeRace = await nativeFiles();
      const callsBeforeRace = observed.length;
      const sourceBeforeRace = await readFile(racePath, 'utf8');
      await withBridge({ ...env, NODE_OPTIONS: '--require=' + raceHook },
        { sessionId: raceId, action: 'compact-prefix', expectResume: true }, async (request) => {
          const response = await request('/session-action', { checkpoint: target, focus });
          assert.equal(response.status, 200);
          const saved = await response.json();
          assert.equal(saved.succeeded, !beforeModel);
          assert.equal(saved.stageCleanupUnconfirmed, true);
        });
      if (beforeModel) {
        assert.equal(observed.length, callsBeforeRace, 'An unexpected staged user message reached the model');
        assert.equal(await readFile(racePath, 'utf8'), sourceBeforeRace, 'The rejected stage changed its source');
      }
      const remainingStage = (await nativeFiles()).filter((name) => !filesBeforeRace.includes(name));
      assert.equal(remainingStage.length, 1);
      const left = join(projects, remainingStage[0]);
      assert.ok((await readFile(left, 'utf8')).includes(foreign));
      await rm(left);
    }
    const afterFull = await turn(source, prompts.first);
    await turn(source, prompts.later);
    const afterFullHistory = await transcript(source);
    const fullBoundary = afterFullHistory.trimEnd().split('\n').map(JSON.parse).findLast((row) => row.subtype === 'compact_boundary');
    if (fullBoundary.compactMetadata.preservedMessages) {
      const callsAfterFull = observed.length;
      await action('compact-prefix', { checkpoint: afterFull, focus }, source);
      assert.ok(observed.length > callsAfterFull && observed.slice(callsAfterFull).every(({ compact, first, later }) => compact && first && !later));
      assert.ok((await transcript(source)).startsWith(afterFullHistory));
    }
    console.log('PASS: native partial compaction keeps the suffix, protects concurrent writes, and refuses unverified chains.');

    console.log('PASS: native compaction, fork from an earlier answer, independent branch continuation, same-session rewind with a lost commit response, and unchanged source transcript.');
  } finally {
    model.closeAllConnections();
    await new Promise((resolve) => model.close(resolve));
    await rm(root, { recursive: true, force: true });
  }
}

if (alias) await runRemote(alias);
else await runHistoryChecks();
