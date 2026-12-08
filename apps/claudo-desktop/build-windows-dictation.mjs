import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { appendFile, cp, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { dictationAssets } from './dictation-engine.mjs';

const version = '20251202';
const toolchainRelease = 'https://github.com/mstorsjo/llvm-mingw/releases/download/' + version + '/';
const toolchains = {
  darwin: ['macos-universal', '11fd52626fc45e5bd2b2771cb7d52d6b2bc282d6e601abc5adb2ad9c0c10f66e'],
  'linux-x64': ['ubuntu-22.04-x86_64', '471d5301c67afda04cc7528bcae1d3142fd797ff9dd611a27c655a1082a55666'],
  'linux-arm64': ['ubuntu-22.04-aarch64', '0cf81f10a9058902c451d4941b7f739408cbbfbbf8bc0ebb82ddf1ae08ece6c6'],
};
export const whisperArchive = {
  url: 'https://codeload.github.com/ggml-org/whisper.cpp/tar.gz/refs/tags/b5907',
  sha: '6896da37782405144d9c26160d51bac9eca265dfe6b15c744b25342aa46fd56b',
  name: 'whisper-b5907.tar.gz',
};
const utf8Manifest = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0">
  <application xmlns="urn:schemas-microsoft-com:asm.v3">
    <windowsSettings>
      <activeCodePage xmlns="http://schemas.microsoft.com/SMI/2019/WindowsSettings">UTF-8</activeCodePage>
    </windowsSettings>
  </application>
</assembly>
`;
const targets = { x64: { processor: 'x86_64', image: 'coff-x86-64' }, arm64: { processor: 'aarch64', image: 'coff-arm64' } };

async function verified(file, { size, sha }) {
  const info = await stat(file).catch(() => null);
  if (!info?.isFile() || (size !== undefined && info.size !== size)) return false;
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex') === sha;
}

const maxArchiveBytes = 192 * 1024 * 1024;

async function copyArchive(source, destination) {
  let count = 0;
  await pipeline(source, async function* (chunks) {
    for await (const chunk of chunks) {
      count += chunk.byteLength;
      if (count > maxArchiveBytes) throw new Error('Unexpected Whisper build archive size.');
      yield chunk;
    }
  }, createWriteStream(destination, { flags: 'wx' }));
}

export async function obtainArchive(asset, staging) {
  const cache = process.env.CLAUDO_WHISPER_WIN_CACHE || join(tmpdir(), 'claudo-whisper-downloads');
  await mkdir(cache, { recursive: true, mode: 0o700 });
  const archived = join(cache, asset.sha + '-' + asset.name);
  const local = join(staging, asset.name);
  const cached = await stat(archived).catch(() => null);
  if (cached?.isFile() && cached.size <= maxArchiveBytes) {
    try {
      await copyArchive(createReadStream(archived), local);
      // The exact file passed to tar must be the one checked, not a mutable cache path.
      if (await verified(local, asset)) return local;
    } catch { /* Treat unavailable or damaged cache data as a miss. */ }
    await rm(local, { force: true });
  }
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(240000) });
  if (!response.ok || !response.body) throw new Error('Cannot download the pinned Whisper build input.');
  try {
    await copyArchive(Readable.fromWeb(response.body), local);
    if (!await verified(local, asset)) throw new Error('Whisper build input checksum mismatch: ' + asset.name);
    const pending = join(staging, asset.name + '.cache');
    await cp(local, pending);
    try { await rename(pending, archived); }
    catch (error) { if (error.code !== 'EXDEV') throw error; }
    return local;
  } catch (error) {
    await rm(local, { force: true });
    throw error;
  }
}

function verifyRuntime(objdump, executable, target) {
  const build = execFileSync(objdump, ['-p', executable], { encoding: 'utf8' });
  if (!build.includes('file format ' + target.image)) throw new Error('The bundled Whisper worker has the wrong Windows architecture.');
  const imports = Array.from(build.matchAll(/DLL Name:\s*(\S+)/g), ([, name]) => name.toLowerCase());
  if (!imports.length || imports.some((name) => !/^(?:kernel32\.dll|advapi32\.dll|ucrtbase\.dll|api-ms-win-crt-[a-z0-9-]+\.dll)$/.test(name))) {
    throw new Error('The bundled Whisper worker imports a DLL outside the Windows system runtime.');
  }
}

async function buildWorker(target, staging, output) {
  const host = process.platform === 'darwin' ? 'darwin' : process.platform + '-' + process.arch;
  const toolchain = toolchains[host];
  if (!toolchain) throw new Error('Build the Windows Whisper worker from macOS or Linux using the pinned LLVM-MinGW toolchain.');
  const [hostName, sha] = toolchain;
  const directory = 'llvm-mingw-' + version + '-ucrt-' + hostName;
  const name = directory + '.tar.xz';
  const archive = await obtainArchive({ name, sha, url: toolchainRelease + name }, staging);
  const sourceArchive = await obtainArchive(whisperArchive, staging);
  for (const input of [archive, sourceArchive]) execFileSync('tar', ['-xf', input, '-C', staging], { stdio: 'inherit' });

  const root = join(staging, directory);
  const native = join(root, 'bin', target.processor + '-w64-mingw32-');
  const source = join(staging, 'whisper.cpp-b5907');
  const build = join(staging, 'whisper-build');
  const cli = join(source, 'examples', 'cli');
  await writeFile(join(cli, 'claude-utf8.manifest'), utf8Manifest);
  await writeFile(join(cli, 'claude-utf8.rc'), '1 24 "claude-utf8.manifest"\n');
  await appendFile(join(cli, 'CMakeLists.txt'), '\nenable_language(RC)\ntarget_sources(whisper-cli PRIVATE claude-utf8.rc)\n');

  execFileSync('cmake', ['-S', source, '-B', build, '-DCMAKE_SYSTEM_NAME=Windows',
    '-DCMAKE_SYSTEM_PROCESSOR=' + target.processor, '-DCMAKE_C_COMPILER=' + native + 'clang',
    '-DCMAKE_CXX_COMPILER=' + native + 'clang++', '-DCMAKE_RC_COMPILER=' + native + 'windres',
    '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_DISABLE_FIND_PACKAGE_Git=ON', '-DCMAKE_EXE_LINKER_FLAGS=-static',
    '-DBUILD_SHARED_LIBS=OFF', '-DGGML_NATIVE=OFF', '-DGGML_OPENMP=OFF', '-DGGML_BACKEND_DL=OFF',
    '-DGGML_AVX=OFF', '-DGGML_AVX2=OFF', '-DGGML_FMA=OFF', '-DGGML_F16C=OFF', '-DGGML_BMI2=OFF', '-DGGML_SSE42=OFF',
    '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_SERVER=OFF'], { stdio: 'inherit' });
  execFileSync('cmake', ['--build', build, '--target', 'whisper-cli', '--parallel', String(Math.min(5, availableParallelism()))], { stdio: 'inherit' });

  const executable = join(build, 'bin', 'whisper-cli.exe');
  verifyRuntime(native + 'objdump', executable, target);
  await cp(executable, join(output, 'whisper-cli.exe'));
  await cp(join(root, 'LICENSE.TXT'), join(output, 'llvm-license.txt'));
  await cp(join(root, target.processor + '-w64-mingw32', 'share', 'mingw32'), join(output, 'mingw-licenses'), { recursive: true });
}

export async function buildWindowsDictation(arch, staging) {
  const target = targets[arch];
  if (!target) throw new Error('Unsupported Whisper architecture.');
  const models = process.env.CLAUDO_DICTATION_MODELS ||
    join(homedir(), 'Library', 'Application Support', 'Studio Local', 'workspace', 'dictation');
  for (const model of dictationAssets) {
    if (!await verified(join(models, model.name), model)) {
      throw new Error('Set CLAUDO_DICTATION_MODELS to a directory with the two verified dictation models: ' + model.name);
    }
  }
  const output = join(staging, 'windows-dictation');
  await mkdir(output);
  await buildWorker(target, staging, output);
  for (const model of dictationAssets) {
    const dest = join(output, model.name);
    await cp(join(models, model.name), dest, { errorOnExist: true, force: false });
    if (!await verified(dest, model)) throw new Error('Bundled dictation model checksum mismatch.');
  }
  await cp(new URL('./native/whisper-licenses/', import.meta.url), output, { recursive: true, filter: (file) => basename(file) !== 'libomp.txt' });
  await writeFile(join(output, 'THIRD-PARTY-NOTICES.txt'), [
    'whisper.cpp and GGML: MIT, https://github.com/ggml-org/whisper.cpp/tree/b5907',
    'Whisper model: MIT, https://github.com/openai/whisper',
    'Silero VAD: MIT, https://github.com/snakers4/silero-vad',
    'LLVM-MinGW runtime: see llvm-license.txt and mingw-licenses/.',
    '',
  ].join('\n'));
  return output;
}
