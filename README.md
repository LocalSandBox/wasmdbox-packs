# wasmdbox-packs

Independent, relocatable read-only EROFS CLI tool packs built and verified on live `LinuxMachine` instances via GitHub Actions (`ubuntu-24.04-arm`) for [`wasmdbox`](https://github.com/LocalSandBox/wasmdbox) v2 resident Linux machines.

## Packs

Each CLI is built in its own parallel CI job, verified end-to-end inside a booted `wasmdbox@2.0.0` Debian 13 arm64 `LinuxMachine`, and released as an independent `.erofs` asset with pinned SHA-256 in `packs-manifest.json`:

- `pack-gws.erofs` — Google Workspace CLI (`googleworkspace/cli` v0.22.5, static `aarch64-unknown-linux-musl` upstream release)
- `pack-jira.erofs` — Jira CLI (`pchuri/jira-cli` v2.12.0, with 3-line Basic-auth placeholder guard)
- `pack-confluence.erofs` — Confluence CLI (`pchuri/confluence-cli` v2.25.3, with 3-line Basic-auth placeholder guard)
- `pack-jiti.erofs` — `jiti` v2.7.0 TypeScript runner
- `pack-anydoc.erofs` — `@firecrawl/anydoc-linux-arm64-gnu` v0.2.5 native arm64 N-API offline document-to-Markdown CLI
- `pack-pdfdoc.erofs` — `@firecrawl/pdf-inspector-linux-arm64-gnu` v1.27.2 native arm64 N-API + `pdf-lib` v1.17.1 offline PDF inspection & page-splitting CLI

## Consumption in `wasmdbox` v2

Mount packs independently or logically merge all CLI packs into a single read-only `/opt/wasmdbox` tree via `overlayfs` (zero host recompression, no block-device slot limit):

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

## Build and Test Locally

```bash
npm install
npm run build -- all
npm test
```
