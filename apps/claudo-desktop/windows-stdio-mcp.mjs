import { isAbsolute } from 'node:path';
import { spawnWindowsJob } from './windows-process-job.mjs';

const launcher = String.raw`
  [Console]::Out.WriteLine('BOOTED')
  [Console]::Out.Flush()
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { exit 1 }
  $config = $encoding.GetString([Convert]::FromBase64String($line)) | ConvertFrom-Json
  $start = New-Object System.Diagnostics.ProcessStartInfo
  $start.FileName = $config.command
  $start.WorkingDirectory = [Environment]::CurrentDirectory
  $start.Arguments = [ClaudeConnectorProcess]::JoinArguments([string[]] $config.args)
  $start.UseShellExecute = $false
  $start.CreateNoWindow = $true
  $start.RedirectStandardInput = $true
  $start.RedirectStandardOutput = $true
  foreach ($setting in $config.env.PSObject.Properties) {
    $start.EnvironmentVariables[$setting.Name] = [string] $setting.Value
  }
  [ClaudeConnectorProcess]::Run($start)
`;

const connectorClass = String.raw`
public static class ClaudeConnectorProcess {
    public static string JoinArguments(string[] arguments) {
        var line = new System.Text.StringBuilder();
        foreach (string value in arguments ?? new string[0]) {
            if (line.Length > 0) line.Append(' ');
            line.Append('"');
            int slashes = 0;
            foreach (char c in value) {
                if (c == '\\') { slashes++; continue; }
                line.Append('\\', c == '"' ? slashes * 2 + 1 : slashes);
                line.Append(c);
                slashes = 0;
            }
            line.Append('\\', slashes * 2).Append('"');
        }
        return line.ToString();
    }
    static async System.Threading.Tasks.Task Pump(Stream input, Stream output) {
        byte[] buffer = new byte[8192];
        int size;
        while ((size = await input.ReadAsync(buffer, 0, buffer.Length)) > 0) {
            await output.WriteAsync(buffer, 0, size);
            await output.FlushAsync();
        }
    }
    public static void Run(System.Diagnostics.ProcessStartInfo start) {
        // The parent waits for this frame before writing the first MCP message.
        Console.Out.WriteLine("READY");
        Console.Out.Flush();
        using (var child = System.Diagnostics.Process.Start(start)) {
            var input = Pump(Console.OpenStandardInput(), child.StandardInput.BaseStream);
            var output = Pump(child.StandardOutput.BaseStream, Console.OpenStandardOutput());
            var exited = new System.Threading.Tasks.TaskCompletionSource<bool>();
            child.Exited += delegate { exited.TrySetResult(true); };
            child.EnableRaisingEvents = true;
            if (child.HasExited) exited.TrySetResult(true);
            // Once the owner closes stdin, exit the wrapper and close the job.
            if (System.Threading.Tasks.Task.WaitAny(input, exited.Task, output) == 1) output.Wait(1000);
        }
    }
}
`;

const maxFrame = 512 * 1024;
export const windowsMcpToolResultFrameLimit = 8 * 1024 ** 2;
const invalid = 'The local connector returned an invalid MCP response.';

function startChild(configuration, workspaceRoots) {
  const { cwd, command, args, env } = configuration;
  if (!isAbsolute(cwd) || !isAbsolute(command) || (process.platform === 'win32' && !/\.exe$/i.test(command))) {
    throw new Error('Invalid local connector executable.');
  }
  const child = spawnWindowsJob(cwd, launcher, { extraTypes: connectorClass, workspaceRoots });
  return { child, hello: Buffer.from(JSON.stringify({ command, args, env }), 'utf8').toString('base64') + '\n' };
}

// The process wrapper keeps stdout reserved for MCP and ties the job to this pipe.
export function openWindowsStdioTransport(configuration, { signal, allowed, start = startChild, workspaceRoots }) {
  signal.throwIfAborted();
  if (!allowed()) throw new Error('Access to this connector was revoked.');
  const { child, hello } = start(configuration, workspaceRoots);
  let frame = [], length = 0, pending, sequence = 0, closed = false, started = false;
  let launchSent = !hello;
  let ready, failReady;
  const startup = new Promise((resolve, reject) => { ready = resolve; failReady = reject; });
  void startup.catch(() => {});
  let markTerminated;
  const terminated = new Promise((resolve) => { markTerminated = resolve; });
  const close = (error = new Error('The local connector closed.')) => {
    if (closed) return terminated;
    closed = true;
    signal.removeEventListener('abort', stop);
    failReady(error);
    pending?.reject(error);
    pending = undefined;
    child.stdin.destroy();
    child.kill();
    return terminated;
  };
  const stop = () => close(signal.reason);
  const write = (value) => child.stdin.write(JSON.stringify(value) + '\n');
  const decoder = new TextDecoder('utf-8', { fatal: true });

  function receive(line) {
    if (!started) {
      if (line === 'BOOTED' && !launchSent) {
        signal.throwIfAborted();
        if (!allowed()) throw new Error('Access to this connector was revoked.');
        child.stdin.write(hello);
        launchSent = true;
        return;
      }
      if (!launchSent || line !== 'READY') throw new Error(invalid);
      started = true;
      ready();
      return;
    }
    const message = JSON.parse(line);
    if (message?.jsonrpc !== '2.0') throw new Error(invalid);
    if (typeof message.method === 'string') {
      if (Object.hasOwn(message, 'id') && allowed()) {
        write({ jsonrpc: '2.0', id: message.id, ...(message.method === 'ping' ? { result: {} } :
          { error: { code: -32601, message: 'Unsupported client request' } }) });
      }
      return;
    }
    if (!pending || message.id !== pending.id) return;
    const { resolve, reject } = pending;
    pending = undefined;
    if (!message.result || message.error) reject(new Error(invalid));
    else resolve(message.result);
  }

  child.stdout.on('data', (data) => {
    if (closed) return;
    try {
      for (let offset = 0; offset < data.length;) {
        const newline = data.indexOf(10, offset);
        const fragment = data.subarray(offset, newline === -1 ? data.length : newline);
        length += fragment.length;
        if (length > (pending?.method === 'tools/call' ? windowsMcpToolResultFrameLimit : maxFrame)) throw new Error(invalid);
        frame.push(fragment);
        if (newline === -1) break;
        receive(decoder.decode(Buffer.concat(frame, length)).replace(/\r$/, ''));
        frame = []; length = 0;
        offset = newline + 1;
      }
    } catch (error) { close(error); }
  });
  child.stderr.resume(); // Diagnostics can contain manifest credentials; never relay them.
  child.stdin.on('error', () => close());
  child.once('error', () => close());
  child.once('close', () => { markTerminated(); close(); });
  signal.addEventListener('abort', stop, { once: true });

  return {
    async send(method, params, timeout) {
      const deadline = setTimeout(() => close(new Error('The local connector did not respond.')), timeout);
      try {
        await startup;
        signal.throwIfAborted();
        if (closed || !allowed() || pending) throw new Error('The local connector is unavailable.');
        if (method.startsWith('notifications/')) {
          write({ jsonrpc: '2.0', method, params });
          return;
        }
        return await new Promise((resolve, reject) => {
          const id = ++sequence;
          pending = { id, method, resolve, reject };
          write({ jsonrpc: '2.0', id, method, params });
        });
      } finally { clearTimeout(deadline); }
    },
    close,
  };
}
