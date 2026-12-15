# wasmdbox-packs

Independent, relocatable read-only EROFS CLI tool packs built via GitHub Actions (`ubuntu-24.04-arm`) for [`wasmdbox`](https://github.com/LocalSandBox/wasmdbox) v2 resident Linux machines.

## Packs

Each CLI is built in its own parallel CI job and released as an independent `.erofs` asset with pinned SHA-256 in `packs-manifest.json`:

- `pack-gws.erofs` — Google Workspace CLI (`googleworkspace/cli` v0.22.5, headless token-only patch, native arm64 ELF)
- `pack-jira.erofs` — Jira CLI (`pchuri/jira-cli` v2.12.0, compat patch)
- `pack-confluence.erofs` — Confluence CLI (`pchuri/confluence-cli` v2.25.3, compat patch)
- `pack-jiti.erofs` — `jiti` v2.7.0 TypeScript runner
- `pack-anydoc.erofs` — `@firecrawl/anydoc-wasm` v0.2.4 document-to-Markdown CLI
- `pack-pdfdoc.erofs` — `@firecrawl/pdf-inspector-wasm` v1.25.2 + `pdf-lib` v1.17.1 PDF CLI

## Consumption in `wasmdbox` v2

Mount packs independently or logically merge all CLI packs into a single read-only `/opt/wasmdbox` tree via `overlayfs` (zero host recompression, no 16-disk limit):

```ts
import { LinuxMachine } from 'wasmdbox';

const vm = await LinuxMachine.boot({
  image: { distroPath: '/path/to/base-debian.erofs' },
  dataDisk: { path: '/path/to/kwdata.img' },
  packs: [
    { name: 'node24', path: '/path/to/pack-node24.erofs' },
    { name: 'gws', path: '/path/to/pack-gws.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'jira', path: '/path/to/pack-jira.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'confluence', path: '/path/to/pack-confluence.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'jiti', path: '/path/to/pack-jiti.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'anydoc', path: '/path/to/pack-anydoc.erofs', overlayTarget: '/opt/wasmdbox' },
    { name: 'pdfdoc', path: '/path/to/pack-pdfdoc.erofs', overlayTarget: '/opt/wasmdbox' },
  ],
});
```

## Build Locally

```bash
node scripts/build-pack.mjs jiti anydoc pdfdoc
node scripts/build-pack.mjs all
```
