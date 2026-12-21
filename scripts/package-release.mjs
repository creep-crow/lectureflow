import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import {
  appendFile,
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const SEMVER_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+$/;
const TAG_PATTERN = /^v([0-9]+\.[0-9]+\.[0-9]+)$/;
const CRLF_EXTENSIONS = new Set([".cmd", ".ps1"]);
const LF_EXTENSIONS = new Set([".sh", ".conf"]);

const EXCLUDED_TOP_DIRS = new Set([
  ".git",
  "node_modules",
  ".sites-runtime",
  ".wrangler",
  "dist",
  ".next",
  ".vinext",
  "out",
  "coverage",
  ".agents",
  ".codex",
  "outputs",
  "work",
  "release-artifacts",
]);

export function normalizeTag(rawInput, { requireLeadingV = true } = {}) {
  const value = String(rawInput ?? "").trim();
  if (!value) {
    throw new Error("Release tag/version is empty.");
  }
  const tagMatch = TAG_PATTERN.exec(value);
  if (tagMatch) {
    return { tag: `v${tagMatch[1]}`, version: tagMatch[1] };
  }
  if (!requireLeadingV && SEMVER_PATTERN.test(value)) {
    return { tag: `v${value}`, version: value };
  }
  throw new Error(
    requireLeadingV
      ? `Invalid release tag "${value}". Expected format "vX.Y.Z" (e.g., v1.2.1).`
      : `Invalid release version "${value}". Expected format "X.Y.Z" or "vX.Y.Z" (e.g., 1.2.1 or v1.2.1).`,
  );
}

export function extractChangelogNotes(changelogText, version) {
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(`Invalid semantic version "${version}".`);
  }
  const lines = String(changelogText).replace(/\r\n/g, "\n").split("\n");
  const headingPrefix = `## ${version}`;
  let startIndex = -1;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trimEnd();
    if (
      line === headingPrefix ||
      line.startsWith(`${headingPrefix} `) ||
      line.startsWith(`${headingPrefix}\t`)
    ) {
      startIndex = i;
      break;
    }
  }

  if (startIndex === -1) {
    throw new Error(
      `CHANGELOG.md is missing a "## ${version}" heading (for example: "## ${version} · YYYY-MM-DD").`,
    );
  }

  let endIndex = lines.length;
  for (let i = startIndex + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i])) {
      endIndex = i;
      break;
    }
  }

  const section = lines.slice(startIndex, endIndex).join("\n").trim();
  const bodyLines = lines
    .slice(startIndex + 1, endIndex)
    .map((line) => line.trim())
    .filter(Boolean);

  if (bodyLines.length === 0) {
    throw new Error(
      `CHANGELOG.md section "## ${version}" has no release notes content.`,
    );
  }

  return `${section}\n`;
}

export function normalizeLineEndings(relPath, buffer) {
  const ext = extname(relPath).toLowerCase();
  if (CRLF_EXTENSIONS.has(ext)) {
    const text = buffer.toString("utf8").replace(/\r?\n/g, "\r\n");
    return Buffer.from(text, "utf8");
  }
  if (LF_EXTENSIONS.has(ext)) {
    const text = buffer.toString("utf8").replace(/\r\n/g, "\n");
    return Buffer.from(text, "utf8");
  }
  return buffer;
}

export function isExcludedPath(relPath, extraExcludedPrefixes = []) {
  const normalized = String(relPath)
    .replace(/\\/g, "/")
    .replace(/^\.\/+/, "");
  if (!normalized || normalized.startsWith("../") || normalized === "..") {
    return true;
  }

  const segments = normalized.split("/");
  const top = segments[0];
  const base = segments[segments.length - 1];

  if (EXCLUDED_TOP_DIRS.has(top)) {
    return true;
  }
  if (segments.some((seg) => seg === ".git" || seg === "node_modules")) {
    return true;
  }
  if (/^\.env($|\.)/.test(base) && base !== ".env.example") {
    return true;
  }
  if (/^\.dev\.vars($|\.)/.test(base)) {
    return true;
  }
  for (const prefix of extraExcludedPrefixes) {
    const cleanPrefix = String(prefix)
      .replace(/\\/g, "/")
      .replace(/^\.\/+/, "")
      .replace(/\/+$/, "");
    if (
      cleanPrefix &&
      (normalized === cleanPrefix || normalized.startsWith(`${cleanPrefix}/`))
    ) {
      return true;
    }
  }
  return false;
}

export async function validateReleaseMetadata({
  repoRoot = process.cwd(),
  tag,
  version,
  requireLeadingV = true,
} = {}) {
  const root = resolve(repoRoot);
  const pkgPath = join(root, "package.json");
  const changelogPath = join(root, "CHANGELOG.md");

  const pkg = JSON.parse(await readFile(pkgPath, "utf8"));
  const pkgVersion = String(pkg.version ?? "").trim();
  if (!SEMVER_PATTERN.test(pkgVersion)) {
    throw new Error(
      `package.json version "${pkgVersion}" is not a valid X.Y.Z semantic version.`,
    );
  }

  let resolvedTag;
  let resolvedVersion;
  if (tag !== undefined && String(tag).trim() !== "") {
    ({ tag: resolvedTag, version: resolvedVersion } = normalizeTag(tag, {
      requireLeadingV,
    }));
  } else if (version !== undefined && String(version).trim() !== "") {
    ({ tag: resolvedTag, version: resolvedVersion } = normalizeTag(version, {
      requireLeadingV: false,
    }));
  } else {
    resolvedTag = `v${pkgVersion}`;
    resolvedVersion = pkgVersion;
  }

  if (resolvedVersion !== pkgVersion) {
    throw new Error(
      `Release version mismatch: tag/input "${resolvedTag}" (${resolvedVersion}) does not match package.json version "${pkgVersion}".`,
    );
  }

  const changelogText = await readFile(changelogPath, "utf8");
  const notes = extractChangelogNotes(changelogText, resolvedVersion);

  return {
    tag: resolvedTag,
    version: resolvedVersion,
    releaseTitle: `LectureFlow ${resolvedTag}`,
    zipName: `lectureflow-${resolvedTag}.zip`,
    tarName: `lectureflow-${resolvedTag}.tar.gz`,
    notes,
  };
}

function runCommandOrThrow(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    ...options,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const details = [result.stdout, result.stderr]
      .filter(Boolean)
      .join("\n")
      .trim();
    throw new Error(
      `Command failed (${command} ${args.join(" ")}), exit code ${result.status}${details ? `:\n${details}` : ""}`,
    );
  }
  return result.stdout ?? "";
}

function listTrackedFiles(repoRoot) {
  const result = spawnSync("git", ["ls-files", "-z"], {
    cwd: repoRoot,
    encoding: "buffer",
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `git ls-files failed with exit code ${result.status}: ${result.stderr?.toString("utf8") ?? ""}`,
    );
  }
  return result.stdout
    .toString("utf8")
    .split("\0")
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

export function resolveTarCommand() {
  if (process.platform === "win32") {
    const systemRoot = process.env.SystemRoot || process.env.WINDIR;
    if (systemRoot) {
      const systemTar = join(systemRoot, "System32", "tar.exe");
      if (existsSync(systemTar)) {
        return systemTar;
      }
    }
  }
  return "tar";
}

function createZipArchive(stagingParent, rootName, destZipPath) {
  const zipAttempt = spawnSync("zip", ["-rq", destZipPath, rootName], {
    cwd: stagingParent,
    encoding: "utf8",
  });
  if (!zipAttempt.error && zipAttempt.status === 0) {
    return;
  }
  if (process.platform === "win32") {
    runCommandOrThrow(resolveTarCommand(), [
      "-a",
      "-cf",
      destZipPath,
      "-C",
      stagingParent,
      rootName,
    ]);
    return;
  }
  if (zipAttempt.error) {
    throw zipAttempt.error;
  }
  throw new Error(
    `zip failed with exit code ${zipAttempt.status}: ${zipAttempt.stderr || zipAttempt.stdout}`,
  );
}

function createTarGzArchive(stagingParent, rootName, destTarPath) {
  runCommandOrThrow(resolveTarCommand(), [
    "-czf",
    destTarPath,
    "-C",
    stagingParent,
    rootName,
  ]);
}

export async function sha256File(filePath) {
  const bytes = await readFile(filePath);
  return createHash("sha256").update(bytes).digest("hex");
}

export async function verifyChecksums(outDir) {
  const dir = resolve(outDir);
  const checksumPath = join(dir, "SHA256SUMS.txt");
  const content = await readFile(checksumPath, "utf8");
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  if (lines.length === 0) {
    throw new Error("SHA256SUMS.txt is empty.");
  }

  for (const line of lines) {
    const match = /^([a-f0-9]{64})\s{2}(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Invalid checksum line in SHA256SUMS.txt: "${line}"`);
    }
    const [, expectedHash, fileName] = match;
    if (fileName.includes("/") || fileName.includes("\\") || fileName.includes("..")) {
      throw new Error(`Unsafe filename in SHA256SUMS.txt: "${fileName}"`);
    }
    const actualHash = await sha256File(join(dir, fileName));
    if (actualHash !== expectedHash) {
      throw new Error(
        `SHA256 mismatch for ${fileName}: expected ${expectedHash}, got ${actualHash}`,
      );
    }
  }
  return lines.length;
}

function isSameOrParentDir(candidateDir, targetDir) {
  const rel = relative(resolve(candidateDir), resolve(targetDir));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function assertSafeOutputDir(repoRoot, resolvedOutDir, expectedFileNames) {
  if (isSameOrParentDir(resolvedOutDir, repoRoot)) {
    throw new Error(
      `Refusing to write release artifacts to "${resolvedOutDir}" because it is the repository root or a parent directory.`,
    );
  }

  let outStat;
  try {
    outStat = await lstat(resolvedOutDir);
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") {
      return;
    }
    throw error;
  }

  if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
    throw new Error(
      `Refusing to write release artifacts to "${resolvedOutDir}" because it exists and is not a regular directory.`,
    );
  }

  const [realRoot, realOutDir] = await Promise.all([
    realpath(repoRoot),
    realpath(resolvedOutDir),
  ]);
  if (isSameOrParentDir(realOutDir, realRoot)) {
    throw new Error(
      `Refusing to write release artifacts to "${resolvedOutDir}" because it resolves to the repository root or a parent directory.`,
    );
  }

  const expectedSet = new Set(expectedFileNames);
  const entries = await readdir(resolvedOutDir, { withFileTypes: true });
  const unexpectedEntries = entries
    .filter((entry) => !expectedSet.has(entry.name) || !entry.isFile())
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b));

  if (unexpectedEntries.length > 0) {
    throw new Error(
      `Refusing to write release artifacts into "${resolvedOutDir}" because it contains unrelated file(s) or directories: ${unexpectedEntries.join(", ")}.`,
    );
  }
}

export async function packageRelease({
  repoRoot = process.cwd(),
  outDir = "release-artifacts",
  tag,
  version,
  requireLeadingV = true,
} = {}) {
  const root = resolve(repoRoot);
  const resolvedOutDir = resolve(root, outDir);
  const metadata = await validateReleaseMetadata({
    repoRoot: root,
    tag,
    version,
    requireLeadingV,
  });

  const expectedFileNames = [
    metadata.zipName,
    metadata.tarName,
    "SHA256SUMS.txt",
    "RELEASE_NOTES.md",
  ];
  await assertSafeOutputDir(root, resolvedOutDir, expectedFileNames);

  const relOutDir = relative(root, resolvedOutDir);
  const extraExcluded =
    relOutDir && !isAbsolute(relOutDir) && !relOutDir.startsWith("..")
      ? [relOutDir]
      : [];

  const trackedFiles = listTrackedFiles(root);
  const includedFiles = trackedFiles.filter(
    (relPath) => !isExcludedPath(relPath, extraExcluded),
  );

  if (includedFiles.length === 0) {
    throw new Error("No files selected for release packaging.");
  }

  const rootFolderName = `lectureflow-${metadata.tag}`;
  const tempBase = await mkdtemp(join(tmpdir(), "lectureflow-release-"));
  const stagingRoot = join(tempBase, rootFolderName);
  const stagedOutDir = join(tempBase, "out");

  try {
    await mkdir(stagingRoot, { recursive: true });
    await mkdir(stagedOutDir, { recursive: true });
    for (const relPath of includedFiles) {
      const srcPath = join(root, relPath);
      const destPath = join(stagingRoot, relPath);
      const srcStat = await stat(srcPath);
      if (!srcStat.isFile()) {
        continue;
      }
      await mkdir(dirname(destPath), { recursive: true });
      const raw = await readFile(srcPath);
      const normalized = normalizeLineEndings(relPath, raw);
      await writeFile(destPath, normalized);
      if (extname(relPath).toLowerCase() === ".sh") {
        await chmod(destPath, 0o755);
      } else {
        await chmod(destPath, srcStat.mode & 0o777);
      }
    }

    const stagedZipPath = join(stagedOutDir, metadata.zipName);
    const stagedTarPath = join(stagedOutDir, metadata.tarName);
    const stagedChecksumsPath = join(stagedOutDir, "SHA256SUMS.txt");
    const stagedNotesPath = join(stagedOutDir, "RELEASE_NOTES.md");

    createZipArchive(tempBase, rootFolderName, stagedZipPath);
    createTarGzArchive(tempBase, rootFolderName, stagedTarPath);

    const archiveNames = [metadata.tarName, metadata.zipName].sort((a, b) =>
      a.localeCompare(b),
    );
    const checksumLines = [];
    for (const fileName of archiveNames) {
      const digest = await sha256File(join(stagedOutDir, fileName));
      checksumLines.push(`${digest}  ${fileName}`);
    }

    await writeFile(stagedChecksumsPath, `${checksumLines.join("\n")}\n`, "utf8");
    await writeFile(stagedNotesPath, metadata.notes, "utf8");

    await verifyChecksums(stagedOutDir);

    await assertSafeOutputDir(root, resolvedOutDir, expectedFileNames);
    await mkdir(resolvedOutDir, { recursive: true });

    for (const fileName of expectedFileNames) {
      await copyFile(join(stagedOutDir, fileName), join(resolvedOutDir, fileName));
    }

    await verifyChecksums(resolvedOutDir);

    const zipPath = join(resolvedOutDir, metadata.zipName);
    const tarPath = join(resolvedOutDir, metadata.tarName);
    const checksumsPath = join(resolvedOutDir, "SHA256SUMS.txt");
    const notesPath = join(resolvedOutDir, "RELEASE_NOTES.md");

    return {
      ...metadata,
      outDir: resolvedOutDir,
      zipPath,
      tarPath,
      checksumsPath,
      notesPath,
      fileCount: includedFiles.length,
    };
  } finally {
    await rm(tempBase, { recursive: true, force: true });
  }
}

function parseCliArgs(argv) {
  const options = {
    outDir: "release-artifacts",
    checkOnly: false,
    verifyOnly: false,
    tag: undefined,
    version: undefined,
    githubOutput: undefined,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--check-only") {
      options.checkOnly = true;
    } else if (arg === "--verify-only") {
      options.verifyOnly = true;
    } else if (arg === "--tag" && i + 1 < argv.length) {
      options.tag = argv[++i];
    } else if (arg === "--version" && i + 1 < argv.length) {
      options.version = argv[++i];
    } else if (arg === "--out-dir" && i + 1 < argv.length) {
      options.outDir = argv[++i];
    } else if (arg === "--github-output" && i + 1 < argv.length) {
      options.githubOutput = argv[++i];
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return options;
}

async function writeGithubOutputs(outputFile, values) {
  const lines = Object.entries(values).map(([key, value]) => {
    const clean = String(value);
    if (clean.includes("\n") || clean.includes("\r")) {
      throw new Error(`Refusing to write multiline GitHub output for "${key}".`);
    }
    return `${key}=${clean}`;
  });
  await appendFile(outputFile, `${lines.join("\n")}\n`, "utf8");
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));

  if (options.verifyOnly) {
    const count = await verifyChecksums(options.outDir);
    console.log(
      `PASS verified ${count} archive checksum(s) in ${resolve(options.outDir)}/SHA256SUMS.txt.`,
    );
    return;
  }

  const eventName = process.env.RELEASE_EVENT_NAME ?? "";
  const refName = process.env.RELEASE_REF_NAME ?? "";
  const inputVersion = process.env.RELEASE_INPUT_VERSION ?? "";
  const runId = process.env.RELEASE_RUN_ID ?? "";

  let tag = options.tag;
  let version = options.version;
  let requireLeadingV = true;

  if (tag === undefined && version === undefined) {
    if (eventName === "push" && refName) {
      tag = refName;
      requireLeadingV = true;
    } else if (inputVersion.trim() !== "") {
      version = inputVersion.trim();
      requireLeadingV = false;
    }
  } else if (version !== undefined) {
    requireLeadingV = false;
  }

  const result = options.checkOnly
    ? await validateReleaseMetadata({ tag, version, requireLeadingV })
    : await packageRelease({
        outDir: options.outDir,
        tag,
        version,
        requireLeadingV,
      });

  const isTagPush = eventName === "push" && TAG_PATTERN.test(refName);
  const artifactName = isTagPush
    ? `release-assets-${result.tag}`
    : `release-assets-dry-run-${result.tag}${runId ? `-${runId}` : ""}`;

  if (options.githubOutput) {
    await writeGithubOutputs(options.githubOutput, {
      tag: result.tag,
      version: result.version,
      release_title: result.releaseTitle,
      zip_name: result.zipName,
      tar_name: result.tarName,
      artifact_name: artifactName,
    });
  }

  if (options.checkOnly) {
    console.log(
      `PASS release metadata validated for ${result.tag} (package.json=${result.version}, CHANGELOG.md matched).`,
    );
  } else {
    console.log(
      `PASS packaged ${result.fileCount} files into ${result.zipName}, ${result.tarName}, SHA256SUMS.txt, and RELEASE_NOTES.md in ${result.outDir}.`,
    );
  }
}

const isEntrypoint =
  process.argv[1] &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  main().catch((error) => {
    console.error(`ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  });
}
