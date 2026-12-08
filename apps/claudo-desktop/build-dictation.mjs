import { execFileSync } from 'node:child_process';
import { readFile, mkdir, mkdtemp, copyFile, appendFile, rename, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { availableParallelism, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { obtainArchive, whisperArchive } from './build-windows-dictation.mjs';

export async function buildDictation() {
  if (process.platform !== 'darwin') return null;
  const source = fileURLToPath(new URL('./native/dictation.cpp', import.meta.url));
  const output = fileURLToPath(new URL('./dist/claudo-dictation', import.meta.url));
  const digest = createHash('sha256');
  for (const file of [source, fileURLToPath(import.meta.url)]) digest.update(await readFile(file));
  const stamp = digest.update(process.arch).update(whisperArchive.sha).digest('hex');
  if (await readFile(output + '.stamp', 'utf8').catch(() => '') === stamp &&
      await readFile(output).then((value) => value.length > 0, () => false)) return output;
  const scratch = await mkdtemp(join(tmpdir(), 'workbench-whisper-'));
  try {
    const archive = await obtainArchive(whisperArchive, scratch);
    execFileSync('/usr/bin/tar', ['-xf', archive, '-C', scratch], { stdio: 'inherit' });
    const native = join(scratch, 'whisper.cpp-b5907');
    await copyFile(source, join(native, 'workbench-dictation.cpp'));
    await appendFile(join(native, 'CMakeLists.txt'), [
      '', 'add_executable(claudo-dictation workbench-dictation.cpp)',
      'target_compile_features(claudo-dictation PRIVATE cxx_std_17)',
      'target_link_libraries(claudo-dictation PRIVATE whisper ggml)', '',
    ].join('\n'));
    const build = join(scratch, 'build');
    execFileSync('cmake', ['-S', native, '-B', build, '-DCMAKE_BUILD_TYPE=Release', '-DCMAKE_DISABLE_FIND_PACKAGE_Git=ON',
      '-DCMAKE_OSX_DEPLOYMENT_TARGET=13.0', '-DCMAKE_OSX_ARCHITECTURES=' + (process.arch === 'arm64' ? 'arm64' : 'x86_64'),
      '-DBUILD_SHARED_LIBS=OFF', '-DGGML_NATIVE=OFF', '-DGGML_OPENMP=OFF', '-DGGML_BACKEND_DL=OFF',
      '-DGGML_METAL=' + (process.arch === 'arm64' ? 'ON' : 'OFF'), '-DGGML_METAL_EMBED_LIBRARY=ON',
      '-DGGML_AVX=OFF', '-DGGML_AVX2=OFF', '-DGGML_FMA=OFF', '-DGGML_BMI2=OFF', '-DGGML_F16C=OFF',
      '-DWHISPER_BUILD_TESTS=OFF', '-DWHISPER_BUILD_EXAMPLES=OFF', '-DWHISPER_BUILD_SERVER=OFF'], { stdio: 'inherit' });
    execFileSync('cmake', ['--build', build, '--target', 'claudo-dictation', '--parallel', String(Math.min(5, availableParallelism()))], { stdio: 'inherit' });
    const worker = join(build, 'bin', 'claudo-dictation');
    const linked = execFileSync('/usr/bin/otool', ['-L', worker], { encoding: 'utf8' }).trimEnd().split('\n').slice(1);
    if (!linked.length || linked.some((line) => !/^\s*(?:\/usr\/lib\/|\/System\/Library\/)/.test(line))) {
      throw new Error('The macOS dictation worker must not link to local or Homebrew libraries.');
    }
    await mkdir(dirname(output), { recursive: true });
    const publish = await mkdtemp(join(dirname(output), '.dictation-stage-'));
    try {
      await copyFile(worker, join(publish, 'worker'));
      await rename(join(publish, 'worker'), output);
      await writeFile(output + '.stamp', stamp);
    } finally { await rm(publish, { recursive: true, force: true }); }
    return output;
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
