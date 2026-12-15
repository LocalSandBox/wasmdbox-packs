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
    execFileSync('mkfs.erofs', ['-L', label, '-zlz4hc', '-T', '0', '--all-root', outFile, srcDir], {
      stdio: 'inherit',
    });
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
      `set -euo pipefail; DEBIAN_FRONTEND=noninteractive apt-get update -qq >/dev/null; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends erofs-utils >/dev/null; mkfs.erofs -L "$1" -zlz4hc -T 0 --all-root "/out/$2" /src`,
      'mkpack',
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

async function fetchVerifiedTarball(url, expectedIntegrity) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch ${url}: HTTP ${res.status}`);
  const bytes = Buffer.from(await res.arrayBuffer());
  const actual = `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
  if (actual !== expectedIntegrity) {
    throw new Error(`Integrity mismatch for ${url} (expected ${expectedIntegrity}, got ${actual})`);
  }
  return bytes;
}

function verifyExtractedFiles(dir, filesMap) {
  for (const [rel, meta] of Object.entries(filesMap)) {
    const full = join(dir, rel);
    const bytes = readFileSync(full);
    if (bytes.length !== meta.bytes) {
      throw new Error(`Size mismatch for ${rel}: expected ${meta.bytes}, got ${bytes.length}`);
    }
    const digest = createHash('sha256').update(bytes).digest('hex');
    if (digest !== meta.sha256) {
      throw new Error(`SHA-256 mismatch for ${rel}: expected ${meta.sha256}, got ${digest}`);
    }
  }
}

async function buildGws(staging, packRoot) {
  const recipeDir = join(recipesDir, 'gws');
  const meta = JSON.parse(readFileSync(join(recipeDir, 'recipe.json'), 'utf8'));
  const srcDir = join(staging, 'src');
  cloneAtCommit(meta.upstream.repository, meta.upstream.commit, srcDir);
  execFileSync('git', ['apply', '--check', join(recipeDir, 'headless.patch')], { cwd: srcDir, stdio: 'inherit' });
  execFileSync('git', ['apply', join(recipeDir, 'headless.patch')], { cwd: srcDir, stdio: 'inherit' });

  const binDir = join(packRoot, 'bin');
  mkdirSync(binDir, { recursive: true });
  const targetBin = join(binDir, 'gws');

  if (process.platform === 'linux' && process.arch === 'arm64' && spawnSync('which', ['cargo'], { stdio: 'ignore' }).status === 0) {
    execFileSync(
      'cargo',
      ['build', '--release', '-p', 'google-workspace-cli', '--no-default-features', '--features', 'wasix'],
      { cwd: srcDir, stdio: 'inherit' },
    );
    const built = join(srcDir, 'target/release/gws');
    spawnSync('strip', [built], { stdio: 'ignore' });
    copyFileSync(built, targetBin);
  } else {
    execFileSync(
      'docker',
      [
        'run',
        '--rm',
        '--platform',
        'linux/arm64',
        '-v',
        `${srcDir}:/src`,
        '-v',
        `${binDir}:/out`,
        '-w',
        '/src',
        'rust:1.86-slim-bookworm',
        'bash',
        '-c',
        'set -euo pipefail; apt-get update -qq >/dev/null; apt-get install -y -qq --no-install-recommends pkg-config libssl-dev ca-certificates >/dev/null; cargo build --release -p google-workspace-cli --no-default-features --features wasix; strip target/release/gws || true; cp target/release/gws /out/gws',
      ],
      { stdio: 'inherit' },
    );
  }
  chmodSync(targetBin, 0o755);
  return { version: meta.version, commands: ['gws'] };
}

async function buildNodeCli(id, staging, packRoot) {
  const recipeDir = join(recipesDir, id);
  const meta = JSON.parse(readFileSync(join(recipeDir, 'recipe.json'), 'utf8'));
  const srcDir = join(staging, 'src');
  cloneAtCommit(meta.upstream.repository, meta.upstream.commit, srcDir);
  if (!readFileSync(join(srcDir, 'package-lock.json')).equals(readFileSync(join(recipeDir, 'package-lock.json')))) {
    throw new Error(`Upstream package-lock.json differs from reviewed recipe for ${id}`);
  }
  execFileSync('git', ['apply', '--check', join(recipeDir, 'compat.patch')], { cwd: srcDir, stdio: 'inherit' });
  execFileSync('git', ['apply', join(recipeDir, 'compat.patch')], { cwd: srcDir, stdio: 'inherit' });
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
  copyFileSync(join(recipesDir, 'node-cli/runtime.cjs'), join(pkgDst, 'pack-runtime.cjs'));
  copyFileSync(join(recipeDir, 'entry.cjs'), join(pkgDst, 'pack-entry.cjs'));
  writeRelocatableNodeWrapper(binDir, id, `pkgs/${id}/pack-entry.cjs`);
  return { version: meta.version, commands: [id] };
}

async function buildNpmTarballCli(id, staging, packRoot) {
  const recipeDir = join(recipesDir, id);
  const meta = JSON.parse(readFileSync(join(recipeDir, 'recipe.json'), 'utf8'));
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
      const bytes = await fetchVerifiedTarball(dep.tarball, dep.integrity);
      const tgz = join(staging, `${depName}.tgz`);
      writeFileSync(tgz, bytes);
      const files =
        depName === 'inspector'
          ? Object.keys(meta.files)
              .filter(f => !f.startsWith('pdf-lib/'))
              .map(f => [`package/${f}`, f])
          : [
              ['package/dist/pdf-lib.esm.js', 'pdf-lib/pdf-lib.mjs'],
              ['package/LICENSE.md', 'pdf-lib/LICENSE.md'],
            ];
      for (const [entry, target] of files) {
        const content = execFileSync('tar', ['-xOzf', tgz, entry], { maxBuffer: 32 * 1024 * 1024 });
        writeFileSync(join(upstreamDst, target), content);
      }
    }
    verifyExtractedFiles(upstreamDst, meta.files);
  } else {
    const bytes = await fetchVerifiedTarball(meta.upstream.tarball, meta.upstream.integrity);
    const tgz = join(staging, `${id}.tgz`);
    writeFileSync(tgz, bytes);
    const extractDir = join(staging, 'extracted');
    mkdirSync(extractDir, { recursive: true });
    execFileSync('tar', ['-xzf', tgz, '-C', extractDir], { stdio: 'inherit' });
    verifyExtractedFiles(join(extractDir, 'package'), meta.files);
    cpSync(join(extractDir, 'package'), upstreamDst, { recursive: true });
  }

  copyFileSync(join(recipeDir, 'cli.mjs'), join(pkgDst, 'cli.mjs'));
  writeRelocatableNodeWrapper(binDir, id, `pkgs/${id}/cli.mjs`);
  return { version: meta.version, commands: [id] };
}

async function buildPack(id, outDir) {
  console.log(`\n=== Building independent CLI pack "${id}" ===`);
  const staging = mkdtempSync(join(tmpdir(), `wasmdbox-pack-${id}-`));
  try {
    const packRoot = join(staging, 'pack');
    mkdirSync(packRoot, { recursive: true });

    let info;
    if (id === 'gws') info = await buildGws(staging, packRoot);
    else if (id === 'jira' || id === 'confluence') info = await buildNodeCli(id, staging, packRoot);
    else info = await buildNpmTarballCli(id, staging, packRoot);

    writeFileSync(
      join(packRoot, 'pack.json'),
      JSON.stringify({ schemaVersion: 1, name: id, version: info.version, commands: info.commands }) + '\n',
    );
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
