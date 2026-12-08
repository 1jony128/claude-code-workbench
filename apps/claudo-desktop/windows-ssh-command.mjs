import { redact } from './cli.mjs';
import { spawnWindowsJob } from './windows-process-job.mjs';

export const windowsCommandLimit = 8 * 60 * 60 * 1000;
const maxOutput = 24 * 1024;
const commandScript = String.raw`
  $owner = [Console]::In
  $line = $owner.ReadLine()
  if ($null -eq $line) { exit 1 }
  [ClaudeCommandJob]::WatchOwner($owner)
  [Console]::SetIn([System.IO.TextReader]::Null)
  $script = [ScriptBlock]::Create($encoding.GetString([Convert]::FromBase64String($line)))
  $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = 0
  & $script
  if (!$? -and $LASTEXITCODE -eq 0) { exit 1 }
  exit $LASTEXITCODE
`;

export function runWindowsSshCommand(cwd, input, signal, key, workspaceRoots) {
  const { command, timeout = windowsCommandLimit } = input ?? {};
  if (typeof command !== 'string' || !command.trim() || command.includes('\0') || command.length > 65536 ||
      !Number.isInteger(timeout) || timeout < 1 || timeout > windowsCommandLimit) {
    throw new Error('Invalid PowerShell command or timeout.');
  }
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = spawnWindowsJob(cwd, commandScript, { workspaceRoots });
    const chunks = [];
    let bytes = 0, truncated = false, expired = false;
    const collect = (chunk) => {
      const remaining = maxOutput - bytes;
      if (remaining > 0) {
        const part = chunk.subarray(0, remaining);
        chunks.push(part);
        bytes += part.length;
      }
      if (chunk.length > remaining) truncated = true;
    };
    const stop = () => child.kill();
    signal.addEventListener('abort', stop, { once: true });
    const deadline = setTimeout(() => { expired = true; stop(); }, timeout);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.stdin.on('error', () => { /* Close reports any interrupted input. */ });
    child.once('error', () => reject(new Error('Windows PowerShell could not be started.')));
    child.once('close', (code) => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) { reject(signal.reason); return; }
      // Drop the final token fragment when capture ended at an arbitrary byte.
      const captured = Buffer.concat(chunks).toString('utf8');
      const output = redact(truncated ? captured.replace(/\S*\s*$/u, '') : captured, key).trimEnd();
      const status = expired ? 'PowerShell reached its time limit.' : code === 0 ? '' : 'PowerShell exited with code ' + (code ?? 'unknown') + '.';
      resolve({ failed: Boolean(status), output: [status, output, truncated && '[Output truncated]'].filter(Boolean).join('\n') || 'Command completed with no output.' });
    });
    // Keep stdin open after the frame. EOF tells the watchdog that Electron exited.
    child.stdin.write(Buffer.from(command, 'utf8').toString('base64') + '\n');
  });
}
