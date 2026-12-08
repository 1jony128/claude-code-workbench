import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { startSshClaude } from './ssh-provider.mjs';

const settings = JSON.parse(await readFile(join(homedir(), 'Library/Application Support/Claudo Desktop/sessions.json'), 'utf8'));
const connection = settings.sessions.find((entry) => entry.provider === 'ssh' && entry.sshAlias && entry.sshHostId);
assert.ok(connection, 'Configure one SSH chat before running the live test');
const root = await realpath(await mkdtemp(join(tmpdir(), 'claude-ssh-reconnect-')));
const cwd = join(root, 'project');
await mkdir(cwd);
const longSeconds = Number(process.env.QA_SSH_LONG_TOOL ?? 0);
assert.ok(Number.isInteger(longSeconds) && longSeconds >= 0 && longSeconds <= 180);
const duringTool = process.env.QA_RECONNECT_DURING_TOOL === '1' || longSeconds > 0;
const duringText = process.env.QA_RECONNECT_DURING_TEXT === '1';
const written = join(cwd, 'once.txt');
const phases = [];
let admitted = 0;
let interrupted = false;
let output = '';
let toolStartedAt = 0;
const startedAt = Date.now();
const marker = 'SSH_RECONNECT_END';
function severOwnTunnel() {
  const processes = execFileSync('/bin/ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' });
  const receiver = processes.split('\n').map((line) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line))
    .find((match) => Number(match?.[2]) === process.pid && /\/usr\/bin\/ssh\b/.test(match?.[3] ?? '') &&
      (match[3].includes(' -N ') || match[3].includes(' -M ')));
  assert.ok(receiver, 'Only the private SSH child started by this run may be terminated');
  process.kill(Number(receiver[1]), 'SIGKILL');
}
try {
  const outcome = await new Promise((resolve) => {
    const runner = startSshClaude({
      session: { id: randomUUID(), cwd, model: 'claude-sonnet-5-5', mode: 'default', effort: 'medium', sshMode: duringTool ? 'acceptEdits' : 'plan',
        directories: [], resumable: false },
      configDir: join(root, 'profile'), plugins: [], instructionsAccess: false,
      content: [{ type: 'text', text: duringTool
        ? 'Use Bash exactly once in the local working directory to run: ' +
          (longSeconds ? '"printf x >> once.txt; /bin/sleep ' + longSeconds + '" with timeout 7200000 (milliseconds), in the foreground.' : '"printf x >> once.txt".') +
          ' No other tools or commands. After Bash has finished, reply exactly ' + marker + '.'
        : 'Do not call tools. Output exactly one line for each integer from 1 to 50. For each line print the integer and one short, different fact about a planet. Then print ' + marker + ' as the last line. Do not use a code fence.' }],
      onAdmitted() {
        admitted++;
        if (!duringText && !duringTool && !interrupted) {
          interrupted = true;
          severOwnTunnel();
        }
      },
      onEvent(event) {
        if (event.type === 'remote_activity') phases.push(event.phase);
        if (longSeconds && !toolStartedAt && event.type === 'assistant' && event.message?.content?.some((part) => part.type === 'tool_use' && part.name === 'Bash')) {
          toolStartedAt = Date.now();
          setTimeout(() => {
            if (interrupted) return;
            interrupted = true;
            severOwnTunnel();
          }, 3000).unref();
        }
        if (duringTool && !longSeconds && !interrupted && event.type === 'user' && event.message?.content?.some((part) => part.type === 'tool_result' && !part.is_error)) {
          interrupted = true;
          severOwnTunnel();
        }
        if (event.type === 'stream_event' && event.event?.delta?.type === 'text_delta') {
          output += event.event.delta.text;
          if (duringText && !interrupted && output.length > 40) {
            interrupted = true;
            severOwnTunnel();
          }
        }
      },
      onClose(value) { clearTimeout(timeout); resolve(value); },
    }, { alias: connection.sshAlias, hostId: connection.sshHostId, expectResume: false });
    const timeout = setTimeout(() => runner.stop(), (longSeconds + 110) * 1000);
  });
  assert.equal(interrupted, true, 'Test must break a live tunnel');
  assert.equal(admitted, 1, 'The same user message must be accepted exactly once');
  assert.equal(outcome.error, '', 'Interrupted turn failed instead of resuming');
  assert.equal(outcome.result, true);
  assert.ok(phases.includes('reconnecting'), 'The reconnect phase did not reach the UI');
  assert.equal(output.split(marker).length - 1, 1, 'The final marker must arrive once');
  if (longSeconds) assert.ok(toolStartedAt && Date.now() - startedAt >= longSeconds * 1000,
    'The long command did not remain in the foreground until completion');
  if (duringTool) assert.equal(await readFile(written, 'utf8'), 'x', 'The local edit must happen exactly once');
  else {
    const numbers = [...output.matchAll(/^\s*(\d+)[.): -]/gm)].map((match) => Number(match[1]));
    assert.deepEqual(numbers, Array.from({ length: 50 }, (_, index) => index + 1), 'Partial output must not replay or disappear');
  }
  console.log('PASS: live SSH interruption resumed the same turn; no duplicate prompt or output.');
} finally {
  await rm(root, { recursive: true, force: true });
}
