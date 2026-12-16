import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

function resolveFsCache() {
  const explicit = process.env.JITI_FS_CACHE;
  if (explicit === "false" || explicit === "0") return false;
  if (explicit && explicit !== "true" && explicit !== "1") return explicit;
  if (process.env.WASMDBOX_TMP_DIR) {
    return join(process.env.WASMDBOX_TMP_DIR, ".cache/jiti");
  }
  if (process.env.XDG_CACHE_HOME) {
    return join(process.env.XDG_CACHE_HOME, "jiti");
  }
  if (process.env.HOME) {
    return join(process.env.HOME, ".cache/jiti");
  }
  return "/tmp/wasmdbox-jiti";
}

const fsCache = resolveFsCache();
if (typeof fsCache === "string") {
  process.env.JITI_FS_CACHE = fsCache;
}

const command = process.argv[2];
if (command === "--version") {
  const upstream = JSON.parse(
    readFileSync(new URL("./upstream/package.json", import.meta.url), "utf8"),
  );
  console.log(`jiti ${upstream.version}`);
} else if (command === "--help" || command === "-h" || !command) {
  console.log(
    "Usage: jiti <script.ts> [...arguments]\nRun TypeScript in the sandbox guest without type checking.\nUse --version to display the bundled jiti version.",
  );
  if (!command) process.exitCode = 1;
} else {
  const { createJiti } = await import("./upstream/lib/jiti.cjs");
  const script = process.argv.splice(2, 1)[0];
  const cwd = process.cwd();
  const jiti = createJiti(cwd, { fsCache });
  try {
    process.argv[1] = jiti.resolve(resolve(cwd, script));
    await jiti.import(process.argv[1]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
