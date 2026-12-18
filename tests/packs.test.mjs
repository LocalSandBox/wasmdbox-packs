import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

import { PDFDocument, rgb, StandardFonts } from 'pdf-lib';
import { LinuxMachine } from 'wasmdbox';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const PACKS = ['gws', 'jira', 'confluence', 'jiti', 'anydoc', 'pdfdoc'];
const packsDir = process.env.WASMDBOX_PACKS_DIR
  ? resolve(process.env.WASMDBOX_PACKS_DIR)
  : join(root, '.artifacts/packs');

async function sha256File(filePath) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(filePath)) {
    bytes += chunk.length;
    hash.update(chunk);
  }
  return { bytes, sha256: hash.digest('hex') };
}

async function ensureBaseImages() {
  const manifest = JSON.parse(
    await readFile(join(root, 'tests/fixtures/wasmdbox-images.json'), 'utf8'),
  );
  const cacheDir = process.env.WASMDBOX_TEST_IMAGES_DIR
    ? resolve(process.env.WASMDBOX_TEST_IMAGES_DIR)
    : join(root, '.cache/wasmdbox-images', manifest.releaseTag);
  await mkdir(cacheDir, { recursive: true });

  const resolved = {};
  for (const [key, entry] of Object.entries(manifest.images)) {
    const target = join(cacheDir, entry.file);
    if (existsSync(target)) {
      const actual = await sha256File(target);
      if (actual.bytes === entry.bytes && actual.sha256 === entry.sha256) {
        resolved[key] = { path: target, sha256: entry.sha256 };
        continue;
      }
    }
    const res = await fetch(entry.url);
    assert.ok(res.ok, `Failed to download ${entry.url}: HTTP ${res.status}`);
    const bytes = Buffer.from(await res.arrayBuffer());
    const tmpPath = `${target}.${process.pid}.tmp`;
    await writeFile(tmpPath, bytes);
    const actual = await sha256File(tmpPath);
    assert.equal(actual.bytes, entry.bytes, `Size mismatch for ${entry.file}`);
    assert.equal(actual.sha256, entry.sha256, `SHA-256 mismatch for ${entry.file}`);
    await rename(tmpPath, target);
    resolved[key] = { path: target, sha256: entry.sha256 };
  }
  return resolved;
}

async function generateSelfSignedServerCert(hosts) {
  const x509 = createRequire(import.meta.resolve('wasmdbox'))('@peculiar/x509');
  const webCrypto = globalThis.crypto;
  const { subtle } = webCrypto;
  const keyAlg = { name: 'ECDSA', namedCurve: 'P-256' };
  const signAlg = { name: 'ECDSA', hash: 'SHA-256' };
  const keys = await subtle.generateKey(keyAlg, true, ['sign', 'verify']);
  const ski = await x509.SubjectKeyIdentifierExtension.create(keys.publicKey, false, webCrypto);
  const aki = await x509.AuthorityKeyIdentifierExtension.create(keys.publicKey, false, webCrypto);
  const certObj = await x509.X509CertificateGenerator.createSelfSigned(
    {
      serialNumber: `01${randomBytes(8).toString('hex')}`,
      name: `CN=${hosts[0]}`,
      notBefore: new Date(Date.now() - 60_000),
      notAfter: new Date(Date.now() + 24 * 60 * 60 * 1000),
      keys,
      signingAlgorithm: signAlg,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(
          x509.KeyUsageFlags.digitalSignature | x509.KeyUsageFlags.keyCertSign,
          true,
        ),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension(hosts.map(value => ({ type: 'dns', value }))),
        ski,
        aki,
      ],
    },
    webCrypto,
  );
  const pkcs8 = Buffer.from(await subtle.exportKey('pkcs8', keys.privateKey)).toString('base64');
  const key = `-----BEGIN PRIVATE KEY-----\n${pkcs8.match(/.{1,64}/g).join('\n')}\n-----END PRIVATE KEY-----\n`;
  return { key, cert: certObj.toString('pem') };
}

function buildStoredZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const [rawName, rawContent] of entries) {
    const name = Buffer.from(rawName, 'utf8');
    const data = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, 'utf8');
    const sum = crc32(data) >>> 0;

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(sum, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, name, data);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(sum, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, name);

    offset += 30 + name.length + data.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildMinimalDocx(heading, paragraph) {
  return buildStoredZip([
    [
      '[Content_Types].xml',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="xml" ContentType="application/xml"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>' +
        '</Types>',
    ],
    [
      '_rels/.rels',
      '<?xml version="1.0" encoding="UTF-8"?>' +
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>' +
        '</Relationships>',
    ],
    [
      'word/document.xml',
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
        '<w:body>' +
        `<w:p><w:r><w:t>${heading}</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>${paragraph}</w:t></w:r></w:p>` +
        '</w:body></w:document>',
    ],
  ]);
}

async function buildSamplePdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);

  const p1 = pdf.addPage([600, 800]);
  p1.drawText('UNIQUE PAGE ONE OVERVIEW', { x: 50, y: 720, size: 18, font });
  p1.drawText('Body paragraph on physical page 1 with enough readable text to avoid OCR.', {
    x: 50,
    y: 680,
    size: 12,
    font,
  });

  const p2 = pdf.addPage([600, 800]);
  p2.drawText('UNIQUE PAGE TWO VECTOR DIAGRAM', { x: 50, y: 720, size: 16, font });
  for (let i = 0; i < 35; i++) {
    p2.drawRectangle({
      x: 40 + (i % 7) * 70,
      y: 300 + Math.floor(i / 7) * 60,
      width: 50,
      height: 40,
      color: rgb(0.2, 0.4, 0.8),
      borderColor: rgb(0.1, 0.1, 0.1),
      borderWidth: 1,
    });
  }

  // Page 3 intentionally contains zero text + one embedded image so mixed-document OCR flagging and image counting are both verified.
  const p3 = pdf.addPage([600, 800]);
  const pixel = await pdf.embedPng(
    Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jH1sAAAAASUVORK5CYII=',
      'base64',
    ),
  );
  p3.drawImage(pixel, { x: 40, y: 40, width: 520, height: 720 });

  const p4 = pdf.addPage([600, 800]);
  p4.drawText('UNIQUE PAGE FOUR APPENDIX', { x: 50, y: 720, size: 18, font });
  p4.drawText('Fourth page content extracted after direct single-page split.', {
    x: 50,
    y: 680,
    size: 12,
    font,
  });

  return Buffer.from(await pdf.save());
}

async function buildTextOnlyPdf() {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const p1 = pdf.addPage([600, 800]);
  p1.drawText('UNIQUE TEXT ONLY PDF OVERVIEW', { x: 50, y: 720, size: 18, font });
  p1.drawText('Readable digital PDF paragraph for offline anydoc conversion.', {
    x: 50,
    y: 680,
    size: 12,
    font,
  });
  return Buffer.from(await pdf.save());
}

function makeDriveDiscovery(rootUrl) {
  return {
    name: 'drive',
    version: 'v3',
    title: 'Synthetic Drive v3',
    rootUrl,
    servicePath: 'drive/v3/',
    schemas: {},
    resources: {
      files: {
        methods: {
          list: {
            id: 'drive.files.list',
            httpMethod: 'GET',
            path: 'files',
            parameters: {},
          },
        },
      },
    },
  };
}

test('live LinuxMachine E2E across all 6 EROFS CLI packs', { timeout: 360_000 }, async t => {
  for (const id of PACKS) {
    const packFile = join(packsDir, `pack-${id}.erofs`);
    assert.ok(
      existsSync(packFile),
      `Missing built pack ${packFile}. Run "npm run build -- all" before E2E tests.`,
    );
  }

  const baseImages = await ensureBaseImages();
  const scratch = await mkdtemp(join(tmpdir(), 'wasmdbox-packs-e2e-'));
  const workspace = join(scratch, 'workspace');
  await mkdir(workspace, { recursive: true });

  const gwsHost = 'gws-fixture.test';
  const googleDiscoveryHost = 'www.googleapis.com';
  const jiraHost = 'jira-fixture.test';
  const confluenceHost = 'confluence-fixture.test';
  const deniedHost = 'denied-fixture.test';
  const allHosts = [gwsHost, googleDiscoveryHost, jiraHost, confluenceHost, deniedHost];

  const gwsSecret = `gws-secret-${randomBytes(24).toString('hex')}`;
  const jiraSecret = `jira-secret-${randomBytes(24).toString('hex')}`;
  const confluenceSecret = `confluence-secret-${randomBytes(24).toString('hex')}`;
  const cookieSecret = `cookie-secret-${randomBytes(24).toString('hex')}`;
  const allSecrets = [gwsSecret, jiraSecret, confluenceSecret, cookieSecret];

  const cert = await generateSelfSignedServerCert(allHosts);
  const requests = [];
  let coldDiscoveryHits = 0;
  let coldFilesHits = 0;

  const createApiHandler = serverTag => async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const hostHeader = (req.headers.host || '').split(':')[0];
    const record = {
      serverTag,
      host: hostHeader,
      method: req.method,
      url: req.url,
      alpn: req.socket.alpnProtocol,
      authorization: req.headers.authorization || '',
      cookie: req.headers.cookie || '',
      body,
    };
    requests.push(record);

    if (req.url === '/discovery/v1/apis/drive/v3/rest') {
      coldDiscoveryHits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(makeDriveDiscovery('https://www.googleapis.com/')));
      return;
    }

    if (req.url?.startsWith('/drive/v3/files')) {
      if (serverTag === 'port443') coldFilesHits++;
      const ok = req.headers.authorization === `Bearer ${gwsSecret}`;
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          ok ? { files: [{ id: `gws-ok-${serverTag}` }] } : { error: { code: 401, message: 'unauthorized' } },
        ),
      );
      return;
    }

    if (req.url?.startsWith('/rest/api/2/project')) {
      const bearerOk =
        req.headers.authorization === `Bearer ${jiraSecret}` &&
        req.headers.cookie === `session=${cookieSecret}`;
      const basicExpected = `Basic ${Buffer.from('plainuser:plainpass').toString('base64')}`;
      const basicOk = req.headers.authorization === basicExpected;
      const ok = bearerOk || basicOk;
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          ok
            ? [{ id: '1', key: basicOk ? 'BASIC' : 'BEARER', name: 'jira-fixture-ok' }]
            : { message: 'jira unauthorized' },
        ),
      );
      return;
    }

    if (req.url?.startsWith('/rest/api/content')) {
      const ok =
        !req.url.endsWith('/fail') &&
        req.headers.authorization === `Bearer ${confluenceSecret}` &&
        req.headers.cookie === `session=${cookieSecret}`;
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          ok ? { id: '123', title: 'confluence-fixture-ok' } : { message: 'confluence unauthorized' },
        ),
      );
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'not found' }));
  };

  const server = https.createServer(
    { key: cert.key, cert: cert.cert, ALPNProtocols: ['http/1.1'] },
    createApiHandler('ephemeral'),
  );
  await new Promise((res, rej) => {
    server.once('error', rej);
    server.listen(0, '127.0.0.1', res);
  });
  const port = server.address().port;

  let server443 = https.createServer(
    { key: cert.key, cert: cert.cert, ALPNProtocols: ['http/1.1'] },
    createApiHandler('port443'),
  );
  const canBind443 = await new Promise(resolveBind => {
    server443.once('error', () => {
      server443 = null;
      resolveBind(false);
    });
    server443.listen(443, '127.0.0.1', () => resolveBind(true));
  });

  let vm;
  try {
    vm = await LinuxMachine.boot({
      image: { distroPath: baseImages.base.path, sha256: baseImages.base.sha256 },
      dataDisk: { path: join(scratch, 'kwdata.img') },
      packs: [
        { name: 'node24', path: baseImages.node24.path, sha256: baseImages.node24.sha256 },
        ...PACKS.map(name => ({
          name,
          path: join(packsDir, `pack-${name}.erofs`),
          overlayTarget: '/opt/wasmdbox',
        })),
      ],
      network: {
        allow: allHosts,
        ports: canBind443 ? [port, 443] : [port],
        dns: Object.fromEntries(allHosts.map(h => [h, ['127.0.0.1']])),
        caCerts: [cert.cert],
      },
      startupTimeoutMs: 180_000,
    });

    const roots = { '/workspace': { hostPath: workspace, readOnly: false } };
    const exec = async (argv, overrides = {}) => {
      const res = await vm.exec(argv, {
        roots,
        cwd: '/workspace',
        timeoutMs: 60_000,
        ...overrides,
      });
      for (const s of allSecrets) {
        assert.ok(
          !res.stdout.includes(s) && !res.stderr.includes(s),
          'Real secret value leaked into guest output',
        );
      }
      return res;
    };

    await t.test('guest ABI, CLI --version/--help, overlay metadata, licenses and read-only enforcement', async () => {
      const uname = await exec(['uname', '-s', '-m'], { check: true });
      assert.equal(uname.stdout.trim(), 'Linux aarch64');

      const nodeVer = await exec(['node', '--version'], { check: true });
      assert.match(nodeVer.stdout.trim(), /^v24\./);

      for (const id of PACKS) {
        const recipe = JSON.parse(await readFile(join(root, 'recipes', id, 'recipe.json'), 'utf8'));
        const ver = await exec([id, '--version'], { check: true });
        assert.ok(
          ver.stdout.includes(recipe.version),
          `Expected ${id} --version ("${ver.stdout.trim()}") to include ${recipe.version}`,
        );
        assert.doesNotMatch(ver.stdout, /wasix/i);

        const help = await exec([id, '--help'], { check: true });
        assert.ok(help.stdout.trim().length > 0, `${id} --help produced empty stdout`);

        const metaRes = await exec(['cat', `/opt/wasmdbox/share/wasmdbox-packs/${id}.json`], {
          check: true,
        });
        const meta = JSON.parse(metaRes.stdout);
        assert.equal(meta.name, id);
        assert.equal(meta.version, recipe.version);

        const licRes = await exec(['test', '-s', `/opt/wasmdbox/share/licenses/${id}/LICENSE`]);
        assert.equal(licRes.exitCode, 0, `Missing LICENSE in overlay for ${id}`);
      }

      const roCheck = await exec(['touch', '/opt/wasmdbox/must-fail']);
      assert.notEqual(roCheck.exitCode, 0, 'Overlay pack directory must be read-only');
    });

    await t.test('standalone pack mount relocation without overlayTarget', async () => {
      await vm.mountPack({
        name: 'jiti-standalone',
        path: join(packsDir, 'pack-jiti.erofs'),
      });
      const direct = await exec(['/opt/packs/jiti-standalone/bin/jiti', '--version'], { check: true });
      assert.match(direct.stdout, /jiti 2\.7\.0/);
    });

    await t.test('gws native SSL_CERT_FILE MITM trust, Bearer lease substitution, auth status & negative CA control', async () => {
      await mkdir(join(workspace, 'gws-config/cache'), { recursive: true });
      await writeFile(
        join(workspace, 'gws-config/cache/drive_v3.json'),
        JSON.stringify(makeDriveDiscovery(`https://${gwsHost}:${port}/`)),
      );

      const gwsEnv = { GOOGLE_WORKSPACE_CLI_CONFIG_DIR: '/workspace/gws-config' };
      const gwsSecrets = {
        GOOGLE_WORKSPACE_CLI_TOKEN: {
          value: gwsSecret,
          hosts: [gwsHost],
          ports: [port],
        },
      };

      const placeholderCheck = await exec(
        ['node', '-e', 'if (!/^sandbox-[a-f0-9]{120}$/.test(process.env.GOOGLE_WORKSPACE_CLI_TOKEN)) process.exit(1)'],
        { env: gwsEnv, secrets: gwsSecrets },
      );
      assert.equal(placeholderCheck.exitCode, 0);

      // Unset NODE_EXTRA_CA_CERTS to prove official upstream gws trusts SSL_CERT_FILE natively.
      const before = requests.length;
      const listRes = await exec(
        ['env', '-u', 'NODE_EXTRA_CA_CERTS', 'gws', 'drive', 'files', 'list'],
        { env: gwsEnv, secrets: gwsSecrets, check: true },
      );
      assert.match(listRes.stdout, /gws-ok-ephemeral/);
      assert.equal(requests.length, before + 1);
      assert.equal(requests.at(-1).alpn, 'http/1.1');
      assert.equal(requests.at(-1).authorization, `Bearer ${gwsSecret}`);

      // Verify gws auth status returns cleanly without hanging on D-Bus/keyring in headless Linux.
      const statusRes = await exec(['gws', 'auth', 'status'], {
        env: gwsEnv,
        secrets: gwsSecrets,
        timeoutMs: 10_000,
        check: true,
      });
      assert.match(statusRes.stdout, /token|environment|auth/i);

      // Negative control: pointing SSL_CERT_FILE to immutable system-only roots rejects self-signed fixture.
      const untrustedRes = await exec(
        [
          'env',
          '-u',
          'NODE_EXTRA_CA_CERTS',
          '-u',
          'SSL_CERT_DIR',
          'SSL_CERT_FILE=/etc/ssl/certs/system-ca-certificates.crt',
          'gws',
          'drive',
          'files',
          'list',
        ],
        { env: gwsEnv, secrets: gwsSecrets },
      );
      assert.notEqual(untrustedRes.exitCode, 0);
      assert.match(`${untrustedRes.stdout}\n${untrustedRes.stderr}`, /UnknownIssuer|certificate/i);
    });

    await t.test('gws cold Discovery fetch over port 443 and persistent ~/.config/gws cache reuse', async sub => {
      if (!canBind443) {
        sub.skip('Binding 127.0.0.1:443 requires ip_unprivileged_port_start<=443 on Linux');
        return;
      }
      await exec(['rm', '-rf', '/home/user/.config/gws'], { check: true });
      const coldSecrets = {
        GOOGLE_WORKSPACE_CLI_TOKEN: {
          value: gwsSecret,
          hosts: [googleDiscoveryHost],
          ports: [443],
        },
      };

      const first = await exec(['gws', 'drive', 'files', 'list'], {
        secrets: coldSecrets,
        check: true,
      });
      assert.match(first.stdout, /gws-ok-port443/);
      assert.equal(coldDiscoveryHits, 1, 'Expected 1 cold Discovery fetch on first call');
      assert.equal(coldFilesHits, 1);

      const second = await exec(['gws', 'drive', 'files', 'list'], {
        secrets: coldSecrets,
        check: true,
      });
      assert.match(second.stdout, /gws-ok-port443/);
      assert.equal(coldDiscoveryHits, 1, 'Second call must reuse persistent ~/.config/gws/cache');
      assert.equal(coldFilesHits, 2);
    });

    await t.test('jira and confluence HTTPS MITM substitution, ordinary Basic vs placeholder Basic guard, stdin and exit codes', async () => {
      const atlassianEnv = {
        CONFLUENCE_DOMAIN: `${confluenceHost}:${port}`,
        CONFLUENCE_PROTOCOL: 'https',
        CONFLUENCE_API_PATH: '/rest/api',
        CONFLUENCE_AUTH_TYPE: 'bearer',
        CONFLUENCE_CLI_ANALYTICS: 'false',
        JIRA_HOST: `https://${jiraHost}:${port}`,
        JIRA_API_VERSION: '2',
        JIRA_MAX_RETRIES: '0',
      };
      const atlassianSecrets = {
        JIRA_API_TOKEN: { value: jiraSecret, hosts: [jiraHost], ports: [port] },
        JIRA_COOKIE: { value: `session=${cookieSecret}`, hosts: [jiraHost], ports: [port] },
        CONFLUENCE_API_TOKEN: { value: confluenceSecret, hosts: [confluenceHost], ports: [port] },
        CONFLUENCE_COOKIE: { value: `session=${cookieSecret}`, hosts: [confluenceHost], ports: [port] },
      };

      // Piped stdin & direct exec stdin (proving upstream Node 24 stdin works without EdgeJS patch).
      const piped = await exec(
        ['bash', '-c', "echo '# Hello Linux' | confluence convert --input-format markdown --output-format storage"],
        { env: atlassianEnv, check: true },
      );
      assert.match(piped.stdout, /<h1>Hello Linux<\/h1>/);

      const directStdin = await exec(
        ['confluence', 'convert', '--input-format', 'markdown', '--output-format', 'storage'],
        { env: atlassianEnv, stdin: '# Direct Stdin\n', check: true },
      );
      assert.match(directStdin.stdout, /<h1>Direct Stdin<\/h1>/);

      // Authenticated Bearer + Cookie API requests through MITM.
      const jiraRes = await exec(['jira', 'project', 'list'], {
        env: atlassianEnv,
        secrets: atlassianSecrets,
        check: true,
      });
      assert.match(jiraRes.stdout, /jira-fixture-ok/);

      const confGet = await exec(['confluence', 'api', 'content/123'], {
        env: atlassianEnv,
        secrets: atlassianSecrets,
        check: true,
      });
      assert.match(confGet.stdout, /confluence-fixture-ok/);

      const confPost = await exec(['confluence', 'api', 'content', '-X', 'POST', '-f', 'title=created'], {
        env: atlassianEnv,
        secrets: atlassianSecrets,
        check: true,
      });
      assert.match(confPost.stdout, /confluence-fixture-ok/);
      assert.deepEqual(JSON.parse(requests.at(-1).body), { title: 'created' });

      // Ordinary (non-placeholder) Basic auth still works for direct user credentials.
      const ordinaryBasic = await exec(['jira', 'project', 'list'], {
        env: {
          ...atlassianEnv,
          JIRA_USERNAME: 'plainuser',
          JIRA_API_TOKEN: 'plainpass',
        },
        check: true,
      });
      assert.match(ordinaryBasic.stdout, /BASIC/);

      // Managed placeholder Basic-auth fast-fail guards + error exit codes (zero network I/O).
      const countBeforeErrors = requests.length;

      const jiraBasicGuard = await exec(['jira', 'project', 'list'], {
        env: { ...atlassianEnv, JIRA_USERNAME: 'testuser' },
        secrets: atlassianSecrets,
      });
      assert.equal(jiraBasicGuard.exitCode, 1);
      assert.match(`${jiraBasicGuard.stdout}\n${jiraBasicGuard.stderr}`, /Basic authentication cannot encode/);

      const confBasicGuard = await exec(['confluence', 'api', 'content'], {
        env: { ...atlassianEnv, CONFLUENCE_AUTH_TYPE: 'basic', CONFLUENCE_EMAIL: 'test@example.com' },
        secrets: atlassianSecrets,
      });
      assert.equal(confBasicGuard.exitCode, 1);
      assert.match(`${confBasicGuard.stdout}\n${confBasicGuard.stderr}`, /Basic authentication cannot encode/);

      const readOnlyBlock = await exec(['confluence', 'api', 'content', '-X', 'POST', '-f', 'title=nope'], {
        env: { ...atlassianEnv, CONFLUENCE_READ_ONLY: 'true' },
        secrets: atlassianSecrets,
      });
      assert.equal(readOnlyBlock.exitCode, 1);
      assert.match(`${readOnlyBlock.stdout}\n${readOnlyBlock.stderr}`, /read-only/i);

      const badField = await exec(['confluence', 'api', 'content', '-f', 'invalid-pair'], {
        env: atlassianEnv,
        secrets: atlassianSecrets,
      });
      assert.equal(badField.exitCode, 1);
      assert.match(`${badField.stdout}\n${badField.stderr}`, /Must be key=value/);

      const badFlag = await exec(['jira', 'issue', 'create', '--nonsense'], {
        env: atlassianEnv,
        secrets: atlassianSecrets,
      });
      assert.equal(badFlag.exitCode, 1);
      assert.match(`${badFlag.stdout}\n${badFlag.stderr}`, /unknown option/i);

      const bareJira = await exec(['jira'], { env: atlassianEnv });
      assert.notEqual(bareJira.exitCode, 0);

      assert.equal(requests.length, countBeforeErrors, 'Rejected commands must not emit HTTP requests');

      // Out-of-scope host receives unreplaced placeholder -> upstream returns 401 -> CLI exits 1.
      const wrongScope = await exec(['jira', 'project', 'list'], {
        env: { ...atlassianEnv, JIRA_HOST: `https://${deniedHost}:${port}` },
        secrets: atlassianSecrets,
      });
      assert.notEqual(wrongScope.exitCode, 0);
    });

    await t.test('jiti TypeScript transpilation, relative assets, persistent cache and exit status', async () => {
      const jitiDir = join(workspace, 'jiti-proj');
      await mkdir(jitiDir, { recursive: true });
      await writeFile(join(jitiDir, 'value.ts'), 'export const base: number = 40;\n');
      await writeFile(join(jitiDir, 'asset.txt'), 'rel-asset-ok');
      await writeFile(
        join(jitiDir, 'main.ts'),
        [
          'import { readFileSync } from "node:fs";',
          'import { base } from "./value.ts";',
          'interface Output { sum: number; asset: string; argv: string[]; cache: string | undefined }',
          'enum Offset { Two = 2 }',
          'const out: Output = {',
          '  sum: base + Offset.Two,',
          '  asset: readFileSync(new URL("./asset.txt", import.meta.url), "utf8"),',
          '  argv: process.argv.slice(2),',
          '  cache: process.env.JITI_FS_CACHE,',
          '};',
          'console.log(JSON.stringify(out));',
        ].join('\n'),
      );
      await writeFile(join(jitiDir, 'exit23.ts'), 'const code: number = 23; process.exit(code);\n');
      await writeFile(join(jitiDir, 'throw.ts'), 'throw new Error("ts-boom");\n');

      // Default cache lands in persistent /home/user/.cache/jiti.
      const defaultRun = await exec(['jiti', '/workspace/jiti-proj/main.ts', 'arg with spaces'], {
        check: true,
      });
      assert.deepEqual(JSON.parse(defaultRun.stdout), {
        sum: 42,
        asset: 'rel-asset-ok',
        argv: ['arg with spaces'],
        cache: '/home/user/.cache/jiti',
      });

      // WASMDBOX_TMP_DIR overrides cache directory and reuses compiled cache entries across runs.
      const sessionTmp = join(workspace, 'session-tmp');
      await mkdir(sessionTmp, { recursive: true });
      const firstTmp = await exec(['jiti', '/workspace/jiti-proj/main.ts', 'one'], {
        env: { WASMDBOX_TMP_DIR: '/workspace/session-tmp' },
        check: true,
      });
      assert.equal(JSON.parse(firstTmp.stdout).cache, '/workspace/session-tmp/.cache/jiti');

      const cacheDirHost = join(sessionTmp, '.cache/jiti');
      const snapshot = async () =>
        Promise.all(
          (await readdir(cacheDirHost))
            .sort()
            .map(async name => [name, (await stat(join(cacheDirHost, name))).mtimeMs]),
        );
      const firstSnap = await snapshot();
      assert.ok(firstSnap.length > 0, 'Expected jiti to populate fsCache');

      await exec(['jiti', '/workspace/jiti-proj/main.ts', 'two'], {
        env: { WASMDBOX_TMP_DIR: '/workspace/session-tmp' },
        check: true,
      });
      assert.deepEqual(await snapshot(), firstSnap, 'Second jiti run should reuse cached files');

      const exit23 = await exec(['jiti', '/workspace/jiti-proj/exit23.ts']);
      assert.equal(exit23.exitCode, 23);

      const thrown = await exec(['jiti', '/workspace/jiti-proj/throw.ts']);
      assert.equal(thrown.exitCode, 1);
      assert.match(thrown.stderr, /ts-boom/);
    });

    await t.test('anydoc DOCX, PDF, CSV, stdin, magic-byte detection and 32 MiB input cap', async () => {
      const docxBytes = buildMinimalDocx('Quarterly Summary', 'DOCX BODY EXTRACTED CLEANLY');
      const textPdfBytes = await buildTextOnlyPdf();
      const mixedPdfBytes = await buildSamplePdf();
      await writeFile(join(workspace, 'sample.docx'), docxBytes);
      await writeFile(join(workspace, 'disguised.csv'), docxBytes);
      await writeFile(join(workspace, 'text-only.pdf'), textPdfBytes);
      await writeFile(join(workspace, 'mixed-scanned.pdf'), mixedPdfBytes);
      await writeFile(join(workspace, 'table.csv'), 'col,val\nalpha,99\n');
      await writeFile(join(workspace, 'broken.docx'), Buffer.from('PK\x03\x04corrupt-payload'));

      const docxRes = await exec(['anydoc', '/workspace/sample.docx'], { check: true });
      assert.match(docxRes.stdout, /DOCX BODY EXTRACTED CLEANLY/);

      // Magic-byte DOCX detection wins over misleading .csv extension.
      const disguisedRes = await exec(['anydoc', '/workspace/disguised.csv'], { check: true });
      assert.match(disguisedRes.stdout, /DOCX BODY EXTRACTED CLEANLY/);

      const pdfRes = await exec(['anydoc', '/workspace/text-only.pdf'], { check: true });
      assert.match(pdfRes.stdout, /UNIQUE TEXT ONLY PDF OVERVIEW/);

      // Mixed scanned PDF accurately surfaces needsOcr instead of silently dropping scanned page 3.
      const scannedPdfRes = await exec(['anydoc', '/workspace/mixed-scanned.pdf']);
      assert.equal(scannedPdfRes.exitCode, 1);
      assert.equal(JSON.parse(scannedPdfRes.stderr).code, 'needsOcr');

      const csvFile = await exec(['anydoc', '/workspace/table.csv'], { check: true });
      assert.match(csvFile.stdout, /\|\s*alpha\s*\|\s*99\s*\|/);

      const csvStdin = await exec(['anydoc', '-', '--format', 'csv'], {
        stdin: 'city,pop\nTokyo,14\n',
        check: true,
      });
      assert.match(csvStdin.stdout, /\|\s*Tokyo\s*\|\s*14\s*\|/);

      const badArgs = await exec(['anydoc', '--unknown-flag']);
      assert.equal(badArgs.exitCode, 2);
      assert.equal(JSON.parse(badArgs.stderr).code, 'invalidArguments');

      const malformed = await exec(['anydoc', '/workspace/broken.docx', '--format', 'docx']);
      assert.equal(malformed.exitCode, 1);
      assert.ok(JSON.parse(malformed.stderr).code);

      const oversized = await exec([
        'bash',
        '-c',
        'head -c 33554433 /dev/zero | anydoc - --format csv',
      ]);
      assert.equal(oversized.exitCode, 1);
      assert.equal(JSON.parse(oversized.stderr).code, 'inputLimit');
    });

    await t.test('pdfdoc multi-page build, cache reuse, --source-path cache invalidation, vector/OCR detection and single-page split', async () => {
      const pdfBytes = await buildSamplePdf();
      await writeFile(join(workspace, 'report.pdf'), pdfBytes);

      const build1 = await exec(
        ['pdfdoc', 'build', '/workspace/report.pdf', '--pages', '1-3', '--out', '/workspace/pdf-out'],
        { check: true },
      );
      assert.deepEqual(JSON.parse(build1.stdout), {
        file: '/workspace/pdf-out/1-3.json',
        range: '1-3',
        pageCount: 4,
        parsed: 3,
      });

      const manifest1 = JSON.parse(await readFile(join(workspace, 'pdf-out/1-3.json'), 'utf8'));
      assert.equal(manifest1.next, '4-4');
      assert.equal(manifest1.pages[1].vectorGraphics, true, 'Page 2 with 35 rectangles must flag vectorGraphics');
      assert.equal(manifest1.pages[2].images, 1, 'Page 3 with embedded PNG must report images=1');
      assert.ok(manifest1.pagesNeedingOcr.includes(3), 'Scanned page 3 must be flagged in pagesNeedingOcr');
      assert.match(
        await readFile(join(workspace, 'pdf-out/pages/003.md'), 'utf8'),
        /1 image\(s\) on page 3/,
      );
      assert.match(
        await readFile(join(workspace, 'pdf-out/pages/001.md'), 'utf8'),
        /UNIQUE PAGE ONE OVERVIEW/,
      );

      // Re-running identical range & sourcePath hits cache (parsed: 0).
      const buildCached = await exec(
        ['pdfdoc', 'build', '/workspace/report.pdf', '--pages', '1-3', '--out', '/workspace/pdf-out'],
        { check: true },
      );
      assert.equal(JSON.parse(buildCached.stdout).parsed, 0);

      // Changing --source-path invalidates cached page Markdown so OCR instructions never point to stale path.
      const buildRenamed = await exec(
        [
          'pdfdoc',
          'build',
          '/workspace/report.pdf',
          '--pages',
          '1-3',
          '--out',
          '/workspace/pdf-out',
          '--source-path',
          '/logical/renamed-report.pdf',
        ],
        { check: true },
      );
      assert.equal(JSON.parse(buildRenamed.stdout).parsed, 3);
      assert.match(
        await readFile(join(workspace, 'pdf-out/pages/002.md'), 'utf8'),
        /\/logical\/renamed-report\.pdf/,
      );

      // Single-page split produces a 1-page PDF with matching .json digest and readable page 4 text.
      const splitRes = await exec(
        ['pdfdoc', 'page', '/workspace/report.pdf', '--pages', '4', '--out', '/workspace/pdf-split/p4.pdf'],
        { check: true },
      );
      const splitSummary = JSON.parse(splitRes.stdout);
      assert.equal(splitSummary.pageCount, 1);

      const splitBytes = await readFile(join(workspace, 'pdf-split/p4.pdf'));
      const splitMeta = JSON.parse(await readFile(join(workspace, 'pdf-split/p4.pdf.json'), 'utf8'));
      assert.equal(splitMeta.sha256, createHash('sha256').update(splitBytes).digest('hex'));
      assert.equal((await PDFDocument.load(splitBytes)).getPageCount(), 1);

      const splitText = await exec(
        ['pdfdoc', 'build', '/workspace/pdf-split/p4.pdf', '--pages', '1', '--out', '/workspace/pdf-split-text'],
        { check: true },
      );
      assert.equal(JSON.parse(splitText.stdout).parsed, 1);
      assert.match(
        await readFile(join(workspace, 'pdf-split-text/pages/001.md'), 'utf8'),
        /UNIQUE PAGE FOUR APPENDIX/,
      );
    });
  } finally {
    await vm?.close();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    if (server443) {
      server443.closeAllConnections();
      await new Promise(r => server443.close(r));
    }
    await rm(scratch, { recursive: true, force: true });
  }
});
