import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Keep transpiled Skill code off read-only sources and reuse it within a session.
const cacheDir = process.env.WASMDBOX_TMP_DIR
  ? join(process.env.WASMDBOX_TMP_DIR, ".cache/jiti")
  : "/tmp/wasmdbox-jiti";
process.env.JITI_FS_CACHE = cacheDir;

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
  // v2.7.0 parses JITI_FS_CACHE as a boolean. Its public API accepts the path.
  // Match the official CLI's argv handling; module loading stays inside jiti.
  const { createJiti } = await import("./upstream/lib/jiti.cjs");
  const script = process.argv.splice(2, 1)[0];
  const cwd = process.cwd();
  const jiti = createJiti(cwd, { fsCache: cacheDir });
  try {
    process.argv[1] = jiti.resolve(resolve(cwd, script));
    await jiti.import(process.argv[1]);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  }
}
