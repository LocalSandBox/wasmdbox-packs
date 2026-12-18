import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const recipesDir = join(root, 'recipes');
const ALL_PACKS = ['gws', 'jira', 'confluence', 'jiti', 'anydoc', 'pdfdoc'];
const DETERMINISTIC_EROFS_UUID = '00000000-0000-0000-0000-000000000000';

function parseArgs(argv) {
  let outDir = join(root, '.artifacts/packs');
  const selected = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' && argv[i + 1]) {
      outDir = resolve(argv[++i]);
    } else if (arg === 'all') {
      selected.push(...ALL_PACKS);
    } else if (ALL_PACKS.includes(arg)) {
      selected.push(arg);
    } else {
      throw new Error(`Unknown argument "${arg}". Valid packs: all, ${ALL_PACKS.join(', ')}`);
    }
  }
  return { outDir, packs: [...new Set(selected.length ? selected : ALL_PACKS)] };
}

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

async function sha256File(filePath) {
  return new Promise((resolveHash, rejectHash) => {
    const hash = createHash('sha256');
    const stream = createReadStream(filePath);
    stream.on('data', chunk => hash.update(chunk));
    stream.on('error', rejectHash);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function writeRelocatableNodeWrapper(binDir, name, relEntryPath) {
  const wrapperPath = join(binDir, name);
  const script = [
    '#!/bin/sh',
    'PACK_DIR="$(cd "$(dirname "$(readlink -f "$0")")/.." && pwd)"',
    `exec node "$PACK_DIR/${relEntryPath}" "$@"`,
    '',
  ].join('\n');
  writeFileSync(wrapperPath, script, { mode: 0o755 });
  chmodSync(wrapperPath, 0o755);
}

function hasNativeMkfsErofs() {
  return process.platform === 'linux' && spawnSync('which', ['mkfs.erofs'], { stdio: 'ignore' }).status === 0;
}

function packDirectoryToErofs(srcDir, outFile, label) {
  mkdirSync(dirname(outFile), { recursive: true });
  if (hasNativeMkfsErofs()) {
    execFileSync(
      'mkfs.erofs',
      ['-U', DETERMINISTIC_EROFS_UUID, '-L', label, '-zlz4hc', '-T', '0', '--all-root', outFile, srcDir],
      { stdio: 'inherit' },
    );
    return;
  }
  const outDir = dirname(outFile);
  const outName = outFile.slice(outDir.length + 1);
  execFileSync(
    'docker',
    [
      'run',
      '--rm',
      '--platform',
      'linux/arm64',
      '-v',
      `${srcDir}:/src:ro`,
      '-v',
      `${outDir}:/out`,
      'debian:trixie-slim',
      'bash',
      '-c',
      'set -euo pipefail; DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends erofs-utils >/dev/null; mkfs.erofs -U "$1" -L "$2" -zlz4hc -T 0 --all-root "/out/$3" /src',
      'mkpack',
      DETERMINISTIC_EROFS_UUID,
      label,
      outName,
    ],
    { stdio: 'inherit' },
  );
}

function cloneAtCommit(repoUrl, commit, destDir) {
  mkdirSync(destDir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: destDir, stdio: 'inherit' });
  execFileSync('git', ['remote', 'add', 'origin', repoUrl], { cwd: destDir, stdio: 'inherit' });
  execFileSync('git', ['fetch', '--depth', '1', 'origin', commit], { cwd: destDir, stdio: 'inherit' });
  execFileSync('git', ['checkout', '-q', 'FETCH_HEAD'], { cwd: destDir, stdio: 'inherit' });
  const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: destDir, encoding: 'utf8' }).trim();
  if (head !== commit) throw new Error(`Expected commit ${commit}, got ${head}`);
}

async function fetchVerifiedBytes(url, verifyFn) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  verifyFn(bytes, url);
  return bytes;
}

async function fetchVerifiedSha512Tarball(url, expectedIntegrity) {
  return fetchVerifiedBytes(url, (bytes, src) => {
    const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
    if (actual !== expectedIntegrity) {
      throw new Error(`Integrity mismatch for ${src} (expected ${expectedIntegrity}, got ${actual})`);
    }
  });
}

async function fetchVerifiedSha256Tarball(url, expectedSha256) {
  return fetchVerifiedBytes(url, (bytes, src) => {
    const actual = sha256Buffer(bytes);
    if (actual !== expectedSha256) {
      throw new Error(`SHA-256 mismatch for ${src} (expected ${expectedSha256}, got ${actual})`);
    }
  });
}

function copyLicenseFile(srcFile, packRoot, id, destName = 'LICENSE') {
  if (!existsSync(srcFile)) {
    throw new Error(`Missing upstream license file for ${id}: ${srcFile}`);
  }
  const licenseDir = join(packRoot, 'share/licenses', id);
  mkdirSync(licenseDir, { recursive: true });
  copyFileSync(srcFile, join(licenseDir, destName));
}

async function buildGws(meta, staging, packRoot) {
  const bytes = await fetchVerifiedSha256Tarball(meta.release.url, meta.release.sha256);
  const tgz = join(staging, 'gws.tar.gz');
  const extractDir = join(staging, 'extracted');
  writeFileSync(tgz, bytes);
  mkdirSync(extractDir, { recursive: true });
  execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'inherit' });

  const builtBin = join(extractDir, 'gws');
  const actualBinSha = sha256Buffer(readFileSync(builtBin));
  if (actualBinSha !== meta.release.binarySha256) {
    throw new Error(
      `Extracted gws binary SHA-256 mismatch (expected ${meta.release.binarySha256}, got ${actualBinSha})`,
    );
  }

  const binDir = join(packRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const targetBin = join(binDir, 'gws');
  copyFileSync(builtBin, targetBin);
  chmodSync(targetBin, 0o755);
  copyLicenseFile(join(extractDir, 'LICENSE'), packRoot, 'gws');
  return { version: meta.version, commands: ['gws'] };
}

async function buildNodeCli(id, recipeDir, meta, staging, packRoot) {
  const srcDir = join(staging, 'src');
  cloneAtCommit(meta.upstream.repository, meta.upstream.commit, srcDir);
  const actualLockSha = sha256Buffer(readFileSync(join(srcDir, 'package-lock.json')));
  if (actualLockSha !== meta.upstream.packageLockSha256) {
    throw new Error(
      `Upstream package-lock.json SHA-256 mismatch for ${id} (expected ${meta.upstream.packageLockSha256}, got ${actualLockSha})`,
    );
  }
  const patchPath = join(recipeDir, 'basic-auth-guard.patch');
  execFileSync('git', ['apply', '--check', patchPath], { cwd: srcDir, stdio: 'inherit' });
  execFileSync('git', ['apply', patchPath], { cwd: srcDir, stdio: 'inherit' });
  execFileSync(
    'npm',
    ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund', '--registry=https://registry.npmjs.org'],
    { cwd: srcDir, stdio: 'inherit' },
  );

  const binDir = join(packRoot, 'bin');
  const pkgDst = join(packRoot, 'pkgs', id);
  mkdirSync(binDir, { recursive: true });
  mkdirSync(pkgDst, { recursive: true });
  for (const item of meta.payload) {
    cpSync(join(srcDir, item), join(pkgDst, item), { recursive: true });
  }
  cpSync(join(srcDir, 'node_modules'), join(pkgDst, 'node_modules'), {
    recursive: true,
    filter: p => !p.split(/[\\/]/).includes('.bin'),
  });
  copyLicenseFile(join(srcDir, 'LICENSE'), packRoot, id);
  writeRelocatableNodeWrapper(binDir, id, `pkgs/${id}/${meta.entry}`);
  return { version: meta.version, commands: [id] };
}

async function buildNpmTarballCli(id, recipeDir, meta, staging, packRoot) {
  const pkgDst = join(packRoot, 'pkgs', id);
  const upstreamDst = join(pkgDst, 'upstream');
  const binDir = join(packRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  mkdirSync(upstreamDst, { recursive: true });

  if (id === 'pdfdoc') {
    mkdirSync(join(upstreamDst, 'pdf-lib'), { recursive: true });
    for (const [depName, dep] of [
      ['inspector', meta.upstream],
      ['pdf-lib', meta.pdfLib],
    ]) {
      const bytes = await fetchVerifiedSha512Tarball(dep.tarball, dep.integrity);
      const tgz = join(staging, `${depName}.tgz`);
      writeFileSync(tgz, bytes);
      const files =
        depName === 'inspector'
          ? [
              [`package/${dep.binary}`, dep.binary],
              ['package/package.json', 'package.json'],
            ]
          : [
              ['package/dist/pdf-lib.esm.js', 'pdf-lib/pdf-lib.mjs'],
              ['package/LICENSE.md', 'pdf-lib/LICENSE.md'],
            ];
      for (const [entry, target] of files) {
        const content = execFileSync('tar', ['-xOzf', tgz, entry], { maxBuffer: 32 * 1024 * 1024 });
        writeFileSync(join(upstreamDst, target), content);
      }
    }
    const licenseBytes = await fetchVerifiedSha256Tarball(
      meta.upstream.licenseUrl,
      meta.upstream.licenseSha256,
    );
    const licensePath = join(upstreamDst, 'LICENSE');
    writeFileSync(licensePath, licenseBytes);
    copyLicenseFile(licensePath, packRoot, id);
    copyLicenseFile(join(upstreamDst, 'pdf-lib/LICENSE.md'), packRoot, id, 'pdf-lib-LICENSE.md');
  } else if (id === 'anydoc') {
    const bytes = await fetchVerifiedSha512Tarball(meta.upstream.tarball, meta.upstream.integrity);
    const tgz = join(staging, `${id}.tgz`);
    writeFileSync(tgz, bytes);
    for (const [entry, target] of [
      [`package/${meta.upstream.binary}`, meta.upstream.binary],
      ['package/package.json', 'package.json'],
    ]) {
      const content = execFileSync('tar', ['-xOzf', tgz, entry], { maxBuffer: 32 * 1024 * 1024 });
      writeFileSync(join(upstreamDst, target), content);
    }
    const licenseBytes = await fetchVerifiedSha256Tarball(
      meta.upstream.licenseUrl,
      meta.upstream.licenseSha256,
    );
    const licensePath = join(upstreamDst, 'LICENSE');
    writeFileSync(licensePath, licenseBytes);
    copyLicenseFile(licensePath, packRoot, id);
  } else {
    const bytes = await fetchVerifiedSha512Tarball(meta.upstream.tarball, meta.upstream.integrity);
    const tgz = join(staging, `${id}.tgz`);
    writeFileSync(tgz, bytes);
    const extractDir = join(staging, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'inherit' });
    cpSync(join(extractDir, 'package'), upstreamDst, { recursive: true });
    copyLicenseFile(join(upstreamDst, 'LICENSE'), packRoot, id);
  }

  copyFileSync(join(recipeDir, 'cli.mjs'), join(pkgDst, 'cli.mjs'));
  writeRelocatableNodeWrapper(binDir, id, `pkgs/${id}/cli.mjs`);
  return { version: meta.version, commands: [id] };
}

async function buildPack(id, outDir) {
  console.log(`\n=== Building independent CLI pack "${id}" ===`);
  const recipeDir = join(recipesDir, id);
  const meta = JSON.parse(readFileSync(join(recipeDir, 'recipe.json'), 'utf8'));
  const staging = mkdtempSync(join(tmpdir(), `wasmdbox-pack-${id}-`));
  try {
    const packRoot = join(staging, 'pack');
    mkdirSync(packRoot, { recursive: true });

    let info;
    if (id === 'gws') info = await buildGws(meta, staging, packRoot);
    else if (id === 'jira' || id === 'confluence') info = await buildNodeCli(id, recipeDir, meta, staging, packRoot);
    else info = await buildNpmTarballCli(id, recipeDir, meta, staging, packRoot);

    const metadataJson =
      JSON.stringify({
        schemaVersion: 1,
        name: id,
        version: info.version,
        license: meta.license,
        commands: info.commands,
      }) + '\n';
    writeFileSync(join(packRoot, 'pack.json'), metadataJson);
    const sharedMetaDir = join(packRoot, 'share/wasmdbox-packs');
    mkdirSync(sharedMetaDir, { recursive: true });
    writeFileSync(join(sharedMetaDir, `${id}.json`), metadataJson);

    const label = `pack:${id}`.slice(0, 15);
    const outFile = join(outDir, `pack-${id}.erofs`);
    packDirectoryToErofs(packRoot, outFile, label);
    const bytes = statSync(outFile).size;
    const sha256 = await sha256File(outFile);
    console.log(JSON.stringify({ id, file: `pack-${id}.erofs`, version: info.version, bytes, sha256 }, null, 2));
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

const { outDir, packs } = parseArgs(process.argv.slice(2));
mkdirSync(outDir, { recursive: true });
for (const id of packs) {
  await buildPack(id, outDir);
}
