import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  FORMATS,
  INPUT_LIMIT as ANYDOC_INPUT_LIMIT,
  OUTPUT_LIMIT as ANYDOC_OUTPUT_LIMIT,
  parseArguments as parseAnydocArgs,
  selectFormat,
} from '../recipes/anydoc/cli.mjs';
import {
  countPaintOperators,
  INPUT_LIMIT as PDFDOC_INPUT_LIMIT,
  pageMarkdown,
  parseArguments as parsePdfdocArgs,
  parsePages,
  safeDirectory,
} from '../recipes/pdfdoc/cli.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKS = ['gws', 'jira', 'confluence', 'jiti', 'anydoc', 'pdfdoc'];

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test('repository contains zero legacy WASIX/Wasmer/EdgeJS shims or hardcoded /tmp-files coupling', () => {
  const forbidden = /\b(wasix|wasmer|edgejs|quickjs|webc|__wasmdboxCliIsExit)\b|\/tmp-files\b/i;
  const files = [
    join(root, 'README.md'),
    join(root, 'package.json'),
    ...walkFiles(join(root, 'recipes')),
    ...walkFiles(join(root, 'scripts')),
    ...walkFiles(join(root, '.github/workflows')),
  ];
  for (const file of files) {
    const content = readFileSync(file, 'utf8');
    const match = content.match(forbidden);
    assert.equal(match, null, `Forbidden legacy token "${match?.[0]}" found in ${file}`);
  }
});

test('all 6 pack recipes use clean upstream versions and synchronized 128-char sandbox placeholder guards', () => {
  for (const id of PACKS) {
    const recipe = JSON.parse(readFileSync(join(root, 'recipes', id, 'recipe.json'), 'utf8'));
    assert.equal(recipe.id, id);
    assert.match(recipe.version, /^\d+\.\d+\.\d+$/);
    assert.ok(recipe.license.length > 0);
  }
  for (const id of ['jira', 'confluence']) {
    const patch = readFileSync(join(root, 'recipes', id, 'basic-auth-guard.patch'), 'utf8');
    assert.match(patch, /\^sandbox-\[a-f0-9\]\{120\}\$/);
    assert.equal(patch.split('\n').filter(l => l.startsWith('+') && !l.startsWith('+++')).length, 3);
  }
});

test('anydoc CLI helper unit checks', () => {
  assert.equal(ANYDOC_INPUT_LIMIT, 32 * 1024 * 1024);
  assert.equal(ANYDOC_OUTPUT_LIMIT, 32 * 1024 * 1024);
  assert.ok(FORMATS.includes('docx') && FORMATS.includes('pdf') && FORMATS.includes('csv'));
  assert.deepEqual(parseAnydocArgs(['--help']), { action: 'help' });
  assert.deepEqual(parseAnydocArgs(['--version']), { action: 'version' });
  assert.deepEqual(parseAnydocArgs(['-', '--format', 'csv']), {
    action: 'convert',
    input: '-',
    format: 'csv',
  });
  assert.throws(() => parseAnydocArgs([]), { code: 'invalidArguments' });
  assert.throws(() => parseAnydocArgs(['a.csv', '--format', 'csv', '--format', 'pdf']), {
    code: 'invalidArguments',
  });

  // Content magic-byte detection overrides misleading .csv extension; N-API null falls back to .csv.
  assert.equal(selectFormat('report.csv', Buffer.from('PK\x03\x04'), undefined, () => 'docx'), 'docx');
  assert.equal(selectFormat('report.csv', Buffer.from('a,b\n1,2\n'), undefined, () => undefined), 'csv');
  assert.equal(selectFormat('report.csv', Buffer.from('a,b\n1,2\n'), undefined, () => null), 'csv');
  assert.equal(selectFormat('-', Buffer.from('a,b\n1,2\n'), undefined, () => null), undefined);
});

test('pdfdoc CLI helper unit checks', () => {
  assert.equal(PDFDOC_INPUT_LIMIT, 32 * 1024 * 1024);
  assert.deepEqual(parsePages('1-10'), { start: 1, end: 10, range: '1-10' });
  assert.deepEqual(parsePages('7'), { start: 7, end: 7, range: '7-7' });
  assert.throws(() => parsePages('0'), { code: 'pageRange' });
  assert.throws(() => parsePages('5-3'), { code: 'pageRange' });
  assert.throws(() => parsePages('1-11'), { code: 'pageRange' });

  // Accepts arbitrary writable output directories (not locked to a host-specific prefix).
  const workspaceOut = parsePdfdocArgs(['build', 'doc.pdf', '--pages', '1-3', '--out', '/workspace/pdf-out']);
  assert.equal(workspaceOut.out, '/workspace/pdf-out');
  assert.equal(workspaceOut.sourcePath, 'doc.pdf');

  assert.throws(() => parsePdfdocArgs(['page', 'doc.pdf', '--out', '/workspace/p1.pdf']), {
    code: 'invalidArguments',
  });
  assert.throws(() => parsePdfdocArgs(['build', 'doc.pdf', '--out', '/']), {
    code: 'invalidArguments',
  });

  // PDF operator lexer ignores strings/comments/names and counts paint operators.
  const ops = Buffer.from(
    '% f B S comment\n(string with f B S) /NameWithS <6642> ' + '0 0 10 10 re f\n'.repeat(32),
    'latin1',
  );
  assert.equal(countPaintOperators(ops), 32);
  assert.ok(countPaintOperators(Buffer.from('BI /W 1 /H 1 ID xxx EI', 'latin1')) >= 30);

  const rendered = pageMarkdown('# Title\n\n![Image: chart](image)\n', 2, '/docs/q4.pdf', true, true);
  assert.equal(rendered.images, 1);
  assert.match(rendered.content, /page 2 needs OCR/);
  assert.match(rendered.content, /vector graphics/);
  assert.match(rendered.content, /"\/docs\/q4\.pdf"/);

  const detectedOnly = pageMarkdown('# Chart Page\n', 3, '/docs/q4.pdf', false, false, 2);
  assert.equal(detectedOnly.images, 2);
  assert.match(detectedOnly.content, /2 image\(s\) on page 3/);
  assert.match(detectedOnly.content, /"\/docs\/q4\.pdf"/);

  const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'pdfdoc-safe-dir-')));
  try {
    const target = join(scratch, 'real');
    safeDirectory(join(target, 'nested'));
    assert.ok(statSync(join(target, 'nested')).isDirectory());
    symlinkSync(target, join(scratch, 'link'));
    assert.throws(() => safeDirectory(join(scratch, 'link', 'child')), { code: 'io' });
    writeFileSync(join(scratch, 'file'), 'x');
    assert.throws(() => safeDirectory(join(scratch, 'file', 'child')), { code: 'io' });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});
