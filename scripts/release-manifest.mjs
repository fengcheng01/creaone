import { createHash, sign } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalUpdateManifestPayload } from '../common/update-signature.ts';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
const { GITHUB_REF_NAME: tag, GITHUB_REPOSITORY: repository } = process.env;
const [directory, notesPath] = process.argv.slice(2);
if (!directory || !notesPath || !repository || tag !== 'v' + version) {
  throw new Error('需要安装包目录、发布说明、GitHub 仓库及与 package.json 版本一致的 v 标签');
}

async function asset(fileName) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(join(directory, fileName))) hash.update(chunk);
  const url = 'https://github.com/' + repository + '/releases/download/' + encodeURIComponent(tag) + '/' + encodeURIComponent(fileName);
  return { fileName, url, sha256: hash.digest('hex') };
}

const macArm64 = await asset('CreaOne-' + version + '-mac-arm64.dmg');
const downloads = {
  win32: await asset('CreaOne-' + version + '-win-x64.exe'),
  'darwin-arm64': macArm64,
  'darwin-x64': await asset('CreaOne-' + version + '-mac-x64.dmg'),
  darwin: macArm64,
};
const notes = (await readFile(notesPath, 'utf8')).trim();
const manifest = { version, publishedAt: new Date().toISOString(), notes, downloads };
const signingPrivateKey = process.env.CREAONE_UPDATE_SIGNING_PRIVATE_KEY?.trim();
if (signingPrivateKey) {
  manifest.signature = sign(
    null,
    Buffer.from(canonicalUpdateManifestPayload(manifest), 'utf8'),
    signingPrivateKey,
  ).toString('base64');
}
await writeFile(join(directory, 'latest.json'), JSON.stringify(manifest, null, 2) + '\n');
