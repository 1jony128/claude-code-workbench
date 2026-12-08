import { spawnWindowsJob } from './windows-process-job.mjs';
import { tmpdir } from 'node:os';

export const pdfPageBudget = 5 * 1024 ** 2;
const png = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

export function pdfPageRange(value) {
  const match = typeof value === 'string' && /^([1-9][0-9]{0,8})(?:-([1-9][0-9]{0,8}))?$/.exec(value);
  const first = Number(match?.[1]), last = Number(match?.[2] ?? match?.[1]);
  if (!match || match[0] !== value || last < first || last - first >= 20) {
    throw new Error('Specify one PDF page or up to 20 consecutive pages, for example "2" or "2-4".');
  }
  return { first, last };
}

// All model-controlled data is passed as one JSON frame, never as PowerShell code or a file path.
const script = String.raw`
  $owner = [Console]::In
  $line = $owner.ReadLine()
  if ($null -eq $line) { exit 1 }
  [ClaudeCommandJob]::WatchOwner($owner)
  $inputFrame = ConvertFrom-Json -InputObject $line
  $bytes = [Convert]::FromBase64String($inputFrame.document)
  Add-Type -AssemblyName System.Runtime.WindowsRuntime
  $pdfType = [Windows.Data.Pdf.PdfDocument, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $optionsType = [Windows.Data.Pdf.PdfPageRenderOptions, Windows.Data.Pdf, ContentType = WindowsRuntime]
  $memoryType = [Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
  $encoder = [Windows.Graphics.Imaging.BitmapEncoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
  $asTask = [System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
    $_.Name -eq 'AsTask' -and $_.IsGenericMethodDefinition -and
      $_.GetGenericArguments().Length -eq 1 -and $_.GetParameters().Length -eq 1 -and
      $_.GetParameters()[0].ParameterType.Name -eq ('IAsyncOperation' + [char]96 + '1')
  } | Select-Object -First 1
  $actionType = [Windows.Foundation.IAsyncAction, Windows.Foundation, ContentType = WindowsRuntime]
  $asActionTask = [System.WindowsRuntimeSystemExtensions].GetMethod('AsTask', [type[]] @($actionType))
  $source = [IO.MemoryStream]::new($bytes, $false)
  $randomAccess = [System.IO.WindowsRuntimeStreamExtensions]::AsRandomAccessStream($source)
  try {
    $operation = $pdfType::LoadFromStreamAsync($randomAccess)
    $task = $asTask.MakeGenericMethod($pdfType).Invoke($null, @($operation))
    $document = $task.GetAwaiter().GetResult()
    if ($inputFrame.last -gt $document.PageCount) { exit 21 }
    $remaining = $inputFrame.budget
    for ($index = $inputFrame.first; $index -le $inputFrame.last; $index++) {
      $page = $document.GetPage($index - 1)
      try {
        $options = $optionsType::new()
        $options.BitmapEncoderId = $encoder::PngEncoderId
        $options.IsIgnoringHighContrast = $true
        $width = $page.Size.Width
        $height = $page.Size.Height
        if ($width -le 0 -or $height -le 0) { exit 1 }
        $scale = 1600 / [Math]::Max($width, $height)
        $options.DestinationWidth = [Math]::Max(1, [Math]::Floor($width * $scale))
        $options.DestinationHeight = [Math]::Max(1, [Math]::Floor($height * $scale))
        $frame = $memoryType::new()
        try {
          $renderOperation = $page.RenderToStreamAsync($frame, $options)
          [void]($asActionTask.Invoke($null, @($renderOperation)).GetAwaiter().GetResult())
          if ($frame.Size -gt $remaining) { exit 22 }
          $remaining -= $frame.Size
          $frame.Seek(0)
          $reader = [System.IO.WindowsRuntimeStreamExtensions]::AsStreamForRead($frame)
          try {
            $bitmap = [byte[]]::new([int]$frame.Size)
            $offset = 0
            while ($offset -lt $bitmap.Length) {
              $read = $reader.Read($bitmap, $offset, $bitmap.Length - $offset)
              if (!$read) { exit 1 }
              $offset += $read
            }
            [Console]::WriteLine([Convert]::ToBase64String($bitmap))
          } finally { $reader.Dispose() }
        } finally { $frame.Dispose() }
      } finally { $page.Dispose() }
    }
  } finally { $randomAccess.Dispose(); $source.Dispose() }
`;

export function renderWindowsPdfPages(document, { first, last }, signal, workspaceRoots) {
  signal.throwIfAborted();
  if (process.platform !== 'win32') throw new Error('Windows PDF rendering requires Windows.');
  return new Promise((resolve, reject) => {
    const child = spawnWindowsJob(tmpdir(), script, { workspaceRoots });
    const chunks = [];
    let length = 0, exceeded = false, expired = false;
    const stop = () => child.kill();
    const deadline = setTimeout(() => { expired = true; stop(); }, 60000);
    signal.addEventListener('abort', stop, { once: true });
    child.stdout.on('data', (chunk) => {
      length += chunk.length;
      if (length > Math.ceil(pdfPageBudget * 4 / 3) + 128) { exceeded = true; stop(); return; }
      chunks.push(chunk);
    });
    child.stderr.resume(); // Diagnostics can include local paths; never return them to the model.
    child.stdin.on('error', () => { /* Close reports incomplete input. */ });
    child.on('error', () => {});
    child.once('close', (code) => {
      clearTimeout(deadline);
      signal.removeEventListener('abort', stop);
      if (signal.aborted) { reject(signal.reason); return; }
      if (exceeded || code === 22) { reject(new Error('Rendered PDF pages exceed 5 MiB. Request a smaller range.')); return; }
      if (code === 21) { reject(new Error('The requested range exceeds the document’s page count.')); return; }
      if (code !== 0 || expired) { reject(new Error('Windows could not render these PDF pages. The PDF may be damaged or protected.')); return; }
      const pages = Buffer.concat(chunks).toString('ascii').trim().split(/\r?\n/);
      let total = 0;
      if (pages.length !== last - first + 1 || pages.some((page) => {
        const bytes = Buffer.from(page, 'base64');
        total += bytes.length;
        return !bytes.subarray(0, 8).equals(png) || bytes.toString('base64') !== page || total > pdfPageBudget;
      })) { reject(new Error('Windows returned an invalid PDF page image.')); return; }
      resolve(pages);
    });
    child.stdin.write(JSON.stringify({ document: document.toString('base64'), first, last, budget: pdfPageBudget }) + '\n');
  });
}
