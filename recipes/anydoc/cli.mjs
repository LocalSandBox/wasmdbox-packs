import { closeSync, openSync, readFileSync, readSync } from "node:fs";
import { extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const INPUT_LIMIT = 32 * 1024 * 1024;
export const OUTPUT_LIMIT = 32 * 1024 * 1024;
export const FORMATS = Object.freeze([
  "doc",
  "docx",
  "odt",
  "pdf",
  "ppt",
  "pptx",
  "rtf",
  "epub",
  "xlsx",
  "ods",
  "odp",
  "csv",
]);
const VERSION = "anydoc 0.2.4 (wasmdbox 0.2.4-wasix.1)";
const HELP =
  "Usage: anydoc <path|-> [--format <format>]\n       anydoc --help | --version\n\nConvert a document to Markdown on stdout. Use - for stdin.\nFormats: " +
  FORMATS.join(", ") +
  "\nOffline conversion only; scanned PDFs require OCR.\n";
const CONVERSION_CODES = new Set([
  "unsupported",
  "needsOcr",
  "malformed",
  "encrypted",
  "resourceLimit",
  "missingPart",
]);

function failure(code, message) {
  return Object.assign(new Error(message), { code });
}

/** Keep the wrapper's interface independent of the upstream Node/native CLI. */
export function parseArguments(args) {
  if (args.length === 1 && args[0] === "--help") return { action: "help" };
  if (args.length === 1 && args[0] === "--version")
    return { action: "version" };
  let input;
  let format;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--format") {
      if (format !== undefined || !FORMATS.includes(args[i + 1]))
        throw failure(
          "invalidArguments",
          "--format requires one supported format and may appear only once",
        );
      format = args[++i];
    } else if (
      (arg !== "-" && arg.startsWith("-")) ||
      input !== undefined ||
      arg.includes("\0")
    ) {
      throw failure(
        "invalidArguments",
        "Expected one input path or - and an optional --format",
      );
    } else input = arg;
  }
  if (!input) throw failure("invalidArguments", "Expected one input path or -");
  return { action: "convert", input, format };
}

/** Limit actual bytes read, including pipes and files growing after open. */
export function readInput(input) {
  const fd = input === "-" ? 0 : openSync(input, "r");
  const chunks = [];
  let size = 0;
  try {
    while (true) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, INPUT_LIMIT - size + 1));
      const length = readSync(fd, chunk, 0, chunk.length, null);
      if (length === 0) break;
      size += length;
      if (size > INPUT_LIMIT)
        throw failure("inputLimit", "Input exceeds 32 MiB");
      chunks.push(chunk.subarray(0, length));
    }
    return Buffer.concat(chunks, size);
  } finally {
    if (input !== "-") closeSync(fd);
  }
}

/** Prefer content detection; CSV is the only extension fallback. */
export function selectFormat(input, bytes, explicit, detect) {
  if (explicit !== undefined) return explicit;
  const detected = detect(bytes);
  if (detected !== undefined) return detected;
  if (input !== "-" && extname(input).toLowerCase() === ".csv") return "csv";
  return undefined;
}

async function main() {
  let options;
  try {
    options = parseArguments(process.argv.slice(2));
  } catch (error) {
    process.stderr.write(
      JSON.stringify({ code: "invalidArguments", message: error.message }) +
        "\n",
    );
    process.exitCode = 2;
    return;
  }
  if (options.action === "help") {
    process.stdout.write(HELP);
    return;
  }
  if (options.action === "version") {
    process.stdout.write(VERSION + "\n");
    return;
  }
  try {
    const input = readInput(options.input);
    const { initSync, formatFromBytes, toMarkdownBytes } = await import(
      "./upstream/anydoc_wasm.js"
    );
    initSync({
      module: readFileSync(
        new URL("./upstream/anydoc_wasm_bg.wasm", import.meta.url),
      ),
    });
    const format = selectFormat(
      options.input,
      input,
      options.format,
      formatFromBytes,
    );
    const markdown = toMarkdownBytes(input, format);
    if (Buffer.byteLength(markdown, "utf8") > OUTPUT_LIMIT)
      throw failure("outputLimit", "Converted Markdown exceeds 32 MiB");
    process.stdout.write(markdown);
  } catch (error) {
    let code = "conversionFailed";
    if (
      CONVERSION_CODES.has(error?.code) ||
      error?.code === "inputLimit" ||
      error?.code === "outputLimit"
    )
      code = error.code;
    else if (typeof error?.code === "string" && /^E[A-Z]+$/.test(error.code))
      code = "io";
    const message =
      typeof error?.message === "string"
        ? error.message.slice(0, 4096)
        : "Document conversion failed";
    process.stderr.write(JSON.stringify({ code, message }) + "\n");
    process.exitCode = 1;
  }
}

// Importing these pure argument/read helpers in tests must not start a command.
if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
)
  await main();
