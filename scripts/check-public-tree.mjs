import { execFileSync } from 'node:child_process';
import { lstatSync } from 'node:fs';
import { basename } from 'node:path';

const files = execFileSync('git', ['ls-files', '-z'], { encoding: 'utf8' }).split('\0').filter(Boolean);
const ignoredNames = /(?:^|\/)(?:dist|release|node_modules|\.ssh|\.claude|history|\.env[^/]*)(?:\/|$)/;
const patterns = {
  privateKey: /-----BEGIN (?:OPENSSH |RSA |EC |DSA |ENCRYPTED )?PRIVATE KEY-----/,
  authentication: /(?:sk-ant-(?:api\d+|oat\d+)-|sk-claudo-|gh[pousr]_|github_pat_)[a-zA-Z0-9._-]{20,}/g,
  privateWorkspace: /\/(?:Users|home)\/(?!runner\/|test\/|fixture\/|demo\/)[a-zA-Z0-9._-]+\/(?:\.ssh|Documents|Downloads|Desktop|\.config)\//,
};
let unsafe = false;
for (const path of files) {
  function issue(reason) {
    console.error(`${path}: ${reason}`);
    unsafe = true;
  }
  if (ignoredNames.test(path) || /\.(?:p12|pfx|pem|key|mobileprovision|zip|dmg|exe|log)$/i.test(path) ||
      /^id_(?:rsa|ed25519|ecdsa)(?:\.pub)?$/.test(basename(path)) || !lstatSync(path).isFile()) {
    issue('unexpected public path');
    continue;
  }
  const bytes = execFileSync('git', ['show', ':' + path], { maxBuffer: 8 * 1024 ** 2 });
  const contents = bytes.toString('utf8');
  if (patterns.privateKey.test(contents) || patterns.privateWorkspace.test(contents)) issue('possible private data');
  for (const [candidate] of contents.matchAll(patterns.authentication)) {
    if (!/^(?:sk-claudo-fake-test-credential)$/.test(candidate)) issue('possible credential; value withheld');
  }
}
if (!files.length || unsafe) process.exitCode = 1;
else console.log(`Public source index checked: ${files.length} files, no flagged credentials or private paths.`);
