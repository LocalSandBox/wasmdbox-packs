import { createHash } from "node:crypto";
import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";

export const INPUT_LIMIT = 32 * 1024 * 1024;
export const PARSER = Object.freeze({
  pdfInspector: "1.27.2",
  pdfdoc: "0.1.0",
});
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const failure = (code, message, extra = {}) =>
  Object.assign(new Error(message), { code, ...extra });
export const pageName = (page) => String(page).padStart(3, "0");

export function parsePages(value = "1-10") {
  if (!/^\d+(-\d+)?$/.test(value))
    throw failure(
      "pageRange",
      "pages must be N or A-B, one-based, at most 10 pages",
    );
  const [a, b = a] = value.split("-");
  const start = Number(a),
    end = Number(b);
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 1 ||
    end < start ||
    end - start >= 10
  )
    throw failure(
      "pageRange",
      "pages must be one-based, ascending, and contain at most 10 pages",
    );
  return { start, end, range: `${start}-${end}` };
}

export function parseArguments(args) {
  if (args.length === 1 && ["--help", "--version"].includes(args[0]))
    return { action: args[0].slice(2) };
  const [action, input, ...rest] = args;
  if (
    !["build", "page"].includes(action) ||
    !input ||
    input.startsWith("-") ||
    input.includes("\0")
  )
    throw failure(
      "invalidArguments",
      "Usage: pdfdoc build|page <input.pdf> --pages N|A-B --out <output-path>",
    );
  const flags = {};
  for (let i = 0; i < rest.length; i += 2) {
    const flag = rest[i];
    if (
      !["--pages", "--out", "--source-path"].includes(flag) ||
      flags[flag] !== undefined ||
      !rest[i + 1] ||
      rest[i + 1].includes("\0")
    )
      throw failure(
        "invalidArguments",
        "Expected --pages, --out and optional --source-path, each once",
      );
    flags[flag] = rest[i + 1];
  }
  if (!flags["--out"] || (action === "page" && !flags["--pages"]))
    throw failure(
      "invalidArguments",
      "--out is required; page also requires --pages",
    );
  const out = resolve(flags["--out"]);
  if (out === "/")
    throw failure("invalidArguments", "--out must not be the filesystem root");
  return {
    action,
    input,
    out,
    ...parsePages(flags["--pages"]),
    sourcePath: flags["--source-path"] ?? input,
  };
}

export function readInput(input) {
  const fd = openSync(input, "r");
  const parts = [];
  let size = 0;
  try {
    for (;;) {
      const part = Buffer.alloc(Math.min(65536, INPUT_LIMIT + 1 - size));
      const n = readSync(fd, part, 0, part.length, null);
      if (!n) break;
      size += n;
      if (size > INPUT_LIMIT)
        throw failure("inputLimit", "PDF input exceeds 32 MiB");
      parts.push(part.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return Buffer.concat(parts, size);
}

/** Never follow links in writable cached output, including dangling symlinks. */
export function safeDirectory(directory) {
  const absolute = resolve(directory);
  let current = "/";
  for (const part of absolute.split("/").filter(Boolean)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw failure("io", "PDF output directory contains an unsafe entry");
    if (!stat) mkdirSync(current);
  }
}

function regularFile(file) {
  try {
    const stat = lstatSync(file);
    return stat.isFile() && !stat.isSymbolicLink() ? stat : null;
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** Validate only the destination; unrelated temporary files do not affect a write. */
function write(file, content) {
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink())
      throw failure("io", "Unsafe PDF output file");
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temporary = `${file}.${Math.random().toString(16).slice(2)}.tmp`;
  try {
    writeFileSync(temporary, content, { flag: "wx" });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

/** Lex PDF operators, ignoring strings, names, comments and inline-image payloads. */
export function countPaintOperators(bytes) {
  const text = Buffer.from(bytes).toString("latin1");
  const paint = new Set(["f", "F", "f*", "B", "B*", "b", "b*", "S", "s"]);
  let count = 0,
    i = 0;
  while (i < text.length) {
    const c = text[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "%") {
      while (i < text.length && !/[\r\n]/.test(text[i])) i++;
      continue;
    }
    if (c === "(") {
      let depth = 1;
      i++;
      while (i < text.length && depth) {
        if (text[i] === "\\") i += 2;
        else {
          if (text[i] === "(") depth++;
          if (text[i] === ")") depth--;
          i++;
        }
      }
      continue;
    }
    if (c === "<" && text[i + 1] !== "<") {
      i++;
      while (i < text.length && text[i++] !== ">") {}
      continue;
    }
    if (c === "/") {
      i++;
      while (i < text.length && !/[\s()[\]<>/%]/.test(text[i])) i++;
      continue;
    }
    if (/[()[\]<>]/.test(c)) {
      i++;
      continue;
    }
    const start = i;
    while (i < text.length && !/[\s()[\]<>/%]/.test(text[i])) i++;
    const token = text.slice(start, i);
    if (token === "BI") {
      // Inline-image data may contain arbitrary operator-looking bytes. Unknown is conservative.
      return Math.max(count, 30);
    }
    if (token === "sh") return Math.max(count, 30);
    if (paint.has(token)) count++;
  }
  return count;
}

export function pageMarkdown(
  markdown,
  page,
  sourcePath,
  needsOcr,
  vectorGraphics,
  detectedImages = 0,
) {
  const instruction = `read ${JSON.stringify(sourcePath)} with format "ocr", pages: "${page}"`;
  const placeholder = /!\[Image:\s*[^\]]*\]\(image\)|\[Image:\s*[^\]]*\]/g;
  const inlineImages = (markdown.match(placeholder) ?? []).length;
  const images = inlineImages > 0 ? inlineImages : detectedImages;
  let order = 0;
  let content = markdown.replace(
    placeholder,
    () =>
      `<!-- image ${++order} of ${inlineImages} on page ${page}. For its content: ${instruction} -->`,
  );
  if (inlineImages === 0 && detectedImages > 0)
    content = `<!-- ${detectedImages} image(s) on page ${page}. For visual content: ${instruction} -->\n${content}`;
  if (needsOcr)
    content = `<!-- page ${page} needs OCR; local text may be absent or unreliable. ${instruction} -->\n${content}`;
  if (vectorGraphics)
    content = `<!-- page ${page} may contain vector graphics or composite visuals. Text alone does not preserve chart geometry. For visual content: ${instruction} -->\n${content}`;
  return { content, images };
}

export async function runPdfdoc(options, dependencies) {
  const bytes = options.bytes
      ? Buffer.from(options.bytes)
      : readInput(options.input),
    hash = sha256(bytes);
  const { PDFDocument, PDFArray, PDFRawStream, decodePDFRawStream } =
    dependencies.pdfLib;
  const pdf = await PDFDocument.load(bytes, { updateMetadata: false });
  const pageCount = pdf.getPageCount();
  if (options.start > pageCount)
    throw failure(
      "pageRange",
      `Requested page ${options.start} exceeds pageCount ${pageCount}`,
      { pageCount },
    );
  const end = Math.min(options.end, pageCount);
  const indices = Array.from(
    { length: end - options.start + 1 },
    (_, i) => options.start + i,
  );
  if (options.action === "page") {
    safeDirectory(dirname(options.out));
    const output = await PDFDocument.create();
    for (const page of await output.copyPages(
      pdf,
      indices.map((n) => n - 1),
    ))
      output.addPage(page);
    const split = await output.save({ addDefaultPage: false });
    if (split.length > INPUT_LIMIT)
      throw failure(
        "outputLimit",
        "Split PDF exceeds the 32 MiB OCR input limit",
      );
    write(options.out, split);
    write(
      `${options.out}.json`,
      JSON.stringify({
        sourceSha256: hash,
        page: options.start,
        sha256: sha256(split),
      }),
    );
    return {
      file: options.out,
      range: `${options.start}-${end}`,
      pageCount: indices.length,
      sha256: sha256(split),
    };
  }
  safeDirectory(join(options.out, "pages"));
  const manifestFile = join(options.out, `${options.range}.json`);
  const completedFile = `${manifestFile}.complete`;
  // A new overlapping range reuses pages. Deleting a previously completed
  // manifest explicitly asks to regenerate that range, including edited text.
  const rebuild =
    Boolean(regularFile(completedFile)) && !regularFile(manifestFile);
  const inspector = await dependencies.inspector();
  const classification = inspector.classifyPdf(bytes);
  const pages = [];
  let parsed = 0;
  for (const n of indices) {
    const file = `pages/${pageName(n)}.md`,
      metadataFile = join(options.out, `pages/${pageName(n)}.json`);
    let cached;
    if (
      !rebuild &&
      regularFile(metadataFile)?.size < 8192 &&
      regularFile(join(options.out, file))
    ) {
      try {
        cached = JSON.parse(readFileSync(metadataFile, "utf8"));
      } catch {
        /* Rebuild invalid cache metadata. */
      }
    }
    if (
      cached?.sha256 === hash &&
      cached?.sourcePath === options.sourcePath &&
      JSON.stringify(cached.parser) === JSON.stringify(PARSER) &&
      cached.page?.page === n &&
      cached.page?.file === file &&
      [cached.page.chars, cached.page.estTokens, cached.page.images].every(
        (value) => Number.isSafeInteger(value) && value >= 0,
      ) &&
      typeof cached.page.vectorGraphics === "boolean" &&
      typeof cached.page.needsOcr === "boolean" &&
      Array.isArray(cached.page.headings) &&
      cached.page.headings.length <= 2 &&
      cached.page.headings.every(
        (heading) => typeof heading === "string" && heading.length <= 120,
      )
    ) {
      pages.push(cached.page);
      continue;
    }
    // processPdf's whole-document classification can suppress text on mixed PDFs
    // even with pages:[n]. Isolate only the selected page before classification.
    // processPdf is ONE-based; pdf-lib copyPages alone is zero-based.
    const selected = await PDFDocument.create();
    const [selectedPage] = await selected.copyPages(pdf, [n - 1]);
    selected.addPage(selectedPage);
    const selectedBytes = await selected.save({ addDefaultPage: false });
    if (selectedBytes.length > INPUT_LIMIT)
      throw failure("outputLimit", "A selected PDF page exceeds 32 MiB");
    const selectedBuffer = Buffer.from(
      selectedBytes.buffer,
      selectedBytes.byteOffset,
      selectedBytes.byteLength,
    );
    const extracted = inspector.processPdf(selectedBuffer, [1]);
    const needsOcr = extracted.pagesNeedingOcr?.includes(1) ?? false;
    let detectedImages = 0;
    if (typeof inspector.extractTextWithPositions === "function") {
      try {
        detectedImages = inspector
          .extractTextWithPositions(selectedBuffer, [1])
          .filter((item) => item.itemType === "Image").length;
      } catch {
        /* Best-effort embedded image count; vector/OCR flags still protect visual pages. */
      }
    }
    let vectorGraphics = false;
    const stream = pdf.getPage(n - 1).node.Contents();
    const streams =
      stream instanceof PDFArray
        ? stream.asArray().map((ref) => pdf.context.lookup(ref))
        : [stream];
    try {
      let count = 0;
      for (const item of streams)
        if (item instanceof PDFRawStream)
          count += countPaintOperators(decodePDFRawStream(item).decode());
      vectorGraphics = count >= 30;
    } catch {
      vectorGraphics = true;
    }
    const markdown = extracted.markdown ?? "";
    const rendered = pageMarkdown(
      markdown,
      n,
      options.sourcePath,
      needsOcr,
      vectorGraphics,
      detectedImages,
    );
    const entry = {
      page: n,
      file,
      chars: rendered.content.length,
      estTokens: Math.ceil(rendered.content.length / 4),
      headings: [...markdown.matchAll(/^#{1,6}\s+(.+)$/gm)]
        .slice(0, 2)
        .map((match) => Array.from(match[1]).slice(0, 60).join("")),
      images: rendered.images,
      vectorGraphics,
      needsOcr,
    };
    write(join(options.out, file), rendered.content);
    write(
      metadataFile,
      JSON.stringify({
        sha256: hash,
        sourcePath: options.sourcePath,
        parser: PARSER,
        page: entry,
      }),
    );
    pages.push(entry);
    parsed++;
  }
  const width = options.end - options.start + 1;
  const manifest = {
    schemaVersion: 2,
    source: {
      path: options.sourcePath,
      sha256: hash,
      bytes: bytes.length,
      pageCount,
      pdfType: classification.pdfType,
    },
    parser: PARSER,
    sidecar: options.sidecar ?? options.out,
    range: `${options.start}-${end}`,
    next:
      end < pageCount ? `${end + 1}-${Math.min(end + width, pageCount)}` : null,
    pagesNeedingOcr: pages.filter((p) => p.needsOcr).map((p) => p.page),
    pages,
  };
  write(completedFile, "");
  write(manifestFile, JSON.stringify(manifest));
  return {
    file: `${options.out}/${options.range}.json`,
    range: manifest.range,
    pageCount,
    parsed,
  };
}

async function main() {
  try {
    const options = parseArguments(process.argv.slice(2));
    if (options.action === "version") {
      console.log("pdfdoc 0.1.0 (pdf-inspector 1.27.2, pdf-lib 1.17.1)");
      return;
    }
    if (options.action === "help") {
      console.log(
        "pdfdoc build <input.pdf> [--pages 1-10] --out <out-dir>\npdfdoc page <input.pdf> --pages N|A-B --out <out.pdf>\nOne-based inclusive ranges, at most 10 pages. Offline; no OCR. Delete a cached page .md to rebuild it.",
      );
      return;
    }
    const pdfLib = await import("./upstream/pdf-lib/pdf-lib.mjs");
    const inspector = async () =>
      createRequire(import.meta.url)(
        "./upstream/pdf-inspector.linux-arm64-gnu.node",
      );
    console.log(
      JSON.stringify(await runPdfdoc(options, { pdfLib, inspector })),
    );
  } catch (error) {
    const known = new Set([
      "invalidArguments",
      "pageRange",
      "inputLimit",
      "outputLimit",
      "io",
    ]);
    let code = known.has(error.code) ? error.code : "malformed";
    if (/encrypt/i.test(error.message)) code = "encrypted";
    const message = known.has(error.code)
      ? error.message
      : `PDF ${code}; unable to process the document`;
    process.stderr.write(
      `${JSON.stringify({ code, message, ...(error.pageCount === undefined ? {} : { pageCount: error.pageCount }) })}\n`,
    );
    process.exitCode = code === "invalidArguments" ? 2 : 1;
  }
}

if (import.meta.main) await main();
