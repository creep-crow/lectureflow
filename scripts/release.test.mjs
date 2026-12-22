import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import {
  extractChangelogNotes,
  isExcludedPath,
  normalizeLineEndings,
  normalizeTag,
  packageRelease,
  resolveTarCommand,
  validateReleaseMetadata,
  verifyChecksums,
} from "./package-release.mjs";

const REPO_ROOT = resolve(import.meta.dirname, "..");

async function pathExists(filePath) {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

test("normalizeTag accepts vX.Y.Z and rejects malformed tags", () => {
  assert.deepEqual(normalizeTag("v1.2.1"), { tag: "v1.2.1", version: "1.2.1" });
  assert.deepEqual(normalizeTag("1.2.1", { requireLeadingV: false }), {
    tag: "v1.2.1",
    version: "1.2.1",
  });
  assert.throws(() => normalizeTag("1.2.1"), /Invalid release tag/);
  assert.throws(() => normalizeTag("v1.2"), /Invalid release tag/);
  assert.throws(() => normalizeTag("v1.2.1-beta.1"), /Invalid release tag/);
  assert.throws(() => normalizeTag(""), /empty/);
});

test("extractChangelogNotes extracts matching Chinese CHANGELOG.md section", async () => {
  const changelog = await readFile(join(REPO_ROOT, "CHANGELOG.md"), "utf8");
  const notes = extractChangelogNotes(changelog, "1.2.1");
  assert.match(notes, /^## 1\.2\.1 · 2026-10-06\n/);
  assert.match(notes, /npmmirror/);
  assert.doesNotMatch(notes, /## 1\.2\.0/);

  assert.throws(
    () => extractChangelogNotes(changelog, "9.9.9"),
    /missing a "## 9\.9\.9" heading/,
  );
  assert.throws(
    () => extractChangelogNotes("# 发布说明\n\n## 2.0.0 · 2026-12-01\n\n## 1.2.1 · 2026-10-06\n- ok\n", "2.0.0"),
    /has no release notes content/,
  );
});

test("validateReleaseMetadata fails clearly on mismatched tag", async () => {
  const pkg = JSON.parse(
    await readFile(join(REPO_ROOT, "package.json"), "utf8"),
  );
  const valid = await validateReleaseMetadata({
    repoRoot: REPO_ROOT,
    tag: `v${pkg.version}`,
  });
  assert.equal(valid.version, pkg.version);
  assert.equal(valid.tag, `v${pkg.version}`);

  await assert.rejects(
    () => validateReleaseMetadata({ repoRoot: REPO_ROOT, tag: "v9.9.9" }),
    /Release version mismatch/,
  );
});

test("normalizeLineEndings enforces CRLF for .cmd/.ps1 and LF for .sh/.conf", () => {
  const cmdBuf = normalizeLineEndings("start.cmd", Buffer.from("echo a\necho b\n"));
  assert.equal(cmdBuf.toString("utf8"), "echo a\r\necho b\r\n");

  const ps1Buf = normalizeLineEndings(
    "scripts/bootstrap.ps1",
    Buffer.from("Write-Host 1\nWrite-Host 2\r\n"),
  );
  assert.equal(ps1Buf.toString("utf8"), "Write-Host 1\r\nWrite-Host 2\r\n");

  const shBuf = normalizeLineEndings("start.sh", Buffer.from("#!/usr/bin/env bash\r\necho ok\r\n"));
  assert.equal(shBuf.toString("utf8"), "#!/usr/bin/env bash\necho ok\n");

  const confBuf = normalizeLineEndings(
    "scripts/download-sources.conf",
    Buffer.from("A=1\r\nB=2\r\n"),
  );
  assert.equal(confBuf.toString("utf8"), "A=1\nB=2\n");
});

test("isExcludedPath excludes forbidden directories and secrets while keeping .env.example", () => {
  assert.equal(isExcludedPath(".git/config"), true);
  assert.equal(isExcludedPath("node_modules/pkg/index.js"), true);
  assert.equal(isExcludedPath(".env"), true);
  assert.equal(isExcludedPath(".env.local"), true);
  assert.equal(isExcludedPath(".dev.vars"), true);
  assert.equal(isExcludedPath(".sites-runtime/backend/config.json"), true);
  assert.equal(isExcludedPath(".wrangler/state/db.sqlite"), true);
  assert.equal(isExcludedPath("dist/server/index.js"), true);
  assert.equal(isExcludedPath(".env.example"), false);
  assert.equal(isExcludedPath("start.cmd"), false);
  assert.equal(isExcludedPath("start.sh"), false);
});

test("packageRelease creates verifiable .zip and .tar.gz archives with expected line endings and exclusions", async () => {
  const tempDir = await mkdtemp(join(tmpdir(), "lectureflow-release-test-"));
  const outDir = join(tempDir, "out");
  const extractZipDir = join(tempDir, "unzip");
  const extractTarDir = join(tempDir, "untar");

  try {
    const result = await packageRelease({
      repoRoot: REPO_ROOT,
      outDir,
    });

    assert.equal(await pathExists(result.zipPath), true);
    assert.equal(await pathExists(result.tarPath), true);
    assert.equal(await pathExists(result.checksumsPath), true);
    assert.equal(await pathExists(result.notesPath), true);
    assert.notEqual(result.zipName, result.tarName);

    const verifiedCount = await verifyChecksums(outDir);
    assert.equal(verifiedCount, 2);

    const checksumsText = await readFile(result.checksumsPath, "utf8");
    assert.match(checksumsText, new RegExp(`^[a-f0-9]{64}  ${result.tarName.replace(/\./g, "\\.")}$`, "m"));
    assert.match(checksumsText, new RegExp(`^[a-f0-9]{64}  ${result.zipName.replace(/\./g, "\\.")}$`, "m"));

    const notesText = await readFile(result.notesPath, "utf8");
    assert.match(notesText, new RegExp(`^## ${result.version.replace(/\./g, "\\.")}`));

    const tarCommand = resolveTarCommand();

    // Extract .tar.gz
    await rm(extractTarDir, { recursive: true, force: true });
    await mkdir(extractTarDir, { recursive: true });
    const untar = spawnSync(tarCommand, ["-xzf", result.tarPath, "-C", extractTarDir], {
      encoding: "utf8",
    });
    assert.equal(untar.status, 0, untar.stderr);

    // Extract .zip
    await mkdir(extractZipDir, { recursive: true });
    const unzip =
      process.platform === "win32"
        ? spawnSync(tarCommand, ["-xf", result.zipPath, "-C", extractZipDir], {
            encoding: "utf8",
          })
        : spawnSync("unzip", ["-q", result.zipPath, "-d", extractZipDir], {
            encoding: "utf8",
          });
    assert.equal(unzip.status, 0, unzip.stderr);

    const rootName = `lectureflow-${result.tag}`;
    for (const extractedBase of [
      join(extractTarDir, rootName),
      join(extractZipDir, rootName),
    ]) {
      const startCmd = await readFile(join(extractedBase, "start.cmd"), "utf8");
      assert.match(startCmd, /\r\n/, "start.cmd must use CRLF");
      assert.doesNotMatch(startCmd.replace(/\r\n/g, ""), /\n/, "start.cmd must not contain bare LF");

      const bootstrapPs1 = await readFile(
        join(extractedBase, "scripts", "bootstrap.ps1"),
        "utf8",
      );
      assert.match(bootstrapPs1, /\r\n/, "bootstrap.ps1 must use CRLF");
      assert.doesNotMatch(bootstrapPs1.replace(/\r\n/g, ""), /\n/, "bootstrap.ps1 must not contain bare LF");

      const startSh = await readFile(join(extractedBase, "start.sh"), "utf8");
      assert.doesNotMatch(startSh, /\r/, "start.sh must use LF");

      const conf = await readFile(
        join(extractedBase, "scripts", "download-sources.conf"),
        "utf8",
      );
      assert.doesNotMatch(conf, /\r/, "download-sources.conf must use LF");

      assert.equal(await pathExists(join(extractedBase, ".env.example")), true);
      assert.equal(await pathExists(join(extractedBase, ".git")), false);
      assert.equal(await pathExists(join(extractedBase, "node_modules")), false);
      assert.equal(await pathExists(join(extractedBase, ".env")), false);
      assert.equal(await pathExists(join(extractedBase, ".sites-runtime")), false);
      assert.equal(await pathExists(join(extractedBase, "dist")), false);
    }
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
});

const PINNED_ACTION_RE =
  /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+$/;

function assertValidReleaseWorkflow(rawContent) {
  const content = String(rawContent).replace(/\r\n/g, "\n");

  // Trigger on vX.Y.Z tags and workflow_dispatch
  assert.match(content, /tags:\s*\n\s*-\s*["']?v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+["']?/);
  assert.match(content, /^\s*workflow_dispatch:/m);

  // Top-level permissions is contents: read only
  const topLevelSection = content.split(/^jobs:/m)[0];
  assert.match(topLevelSection, /^permissions:\n\s+contents:\s+read\n/m);
  assert.doesNotMatch(topLevelSection, /:\s+write\b/);

  // Split jobs
  assert.match(content, /^\s{2}verify-and-package:/m);
  assert.match(content, /^\s{2}publish-release:/m);

  // publish-release requests contents: write, id-token: write, attestations: write
  // and publishes without checkout by passing GH_REPO / --repo explicitly
  const publishSection = content.split(/^\s{2}publish-release:/m)[1];
  assert.ok(publishSection, "publish-release job must exist");
  assert.match(publishSection, /needs:\s+verify-and-package/);
  assert.match(publishSection, /contents:\s+write/);
  assert.match(publishSection, /id-token:\s+write/);
  assert.match(publishSection, /attestations:\s+write/);
  assert.doesNotMatch(publishSection, /actions\/checkout/);
  assert.match(publishSection, /GH_REPO:\s*\$\{\{\s*github\.repository\s*\}\}/);
  assert.match(publishSection, /--repo\s+"\$GH_REPO"/);

  // Every uses: line must be pinned to a 40-char commit SHA with a version comment
  const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)];
  assert.ok(usesMatches.length >= 5, "Expected at least 5 pinned actions");
  for (const [, target] of usesMatches) {
    assert.match(
      target.trim(),
      PINNED_ACTION_RE,
      `Action must be pinned to a 40-char SHA with version comment: ${target}`,
    );
  }

  // No run: block may interpolate ${{ ... }}
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const runMatch = /^(\s*)run:\s*(.*)$/.exec(lines[i]);
    if (!runMatch) continue;
    const [, indent, inlineBody] = runMatch;
    assert.doesNotMatch(
      inlineBody,
      /\$\{\{/,
      `Inline run: on line ${i + 1} must not contain \${{ interpolation`,
    );
    if (inlineBody.trim() === "|" || inlineBody.trim() === "|-" || inlineBody.trim() === ">") {
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() === "") continue;
        const currentIndent = /^(\s*)/.exec(lines[j])[1].length;
        if (currentIndent <= indent.length) break;
        assert.doesNotMatch(
          lines[j],
          /\$\{\{/,
          `Multiline run: on line ${j + 1} must not contain \${{ interpolation`,
        );
      }
    }
  }
}

function assertValidCiWorkflow(rawContent) {
  const content = String(rawContent).replace(/\r\n/g, "\n");

  // Top-level permissions is contents: read only
  const topLevelSection = content.split(/^jobs:/m)[0];
  assert.match(topLevelSection, /^permissions:\n\s+contents:\s+read\n/m);
  assert.doesNotMatch(topLevelSection, /:\s+write\b/);

  // Every uses: line must be pinned to a 40-char commit SHA with a version comment
  const usesMatches = [...content.matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)];
  assert.ok(usesMatches.length >= 8, "Expected at least 8 pinned actions in CI workflow");
  for (const [, target] of usesMatches) {
    assert.match(
      target.trim(),
      PINNED_ACTION_RE,
      `CI action must be pinned to a 40-char SHA with version comment: ${target}`,
    );
  }

  // Every actions/checkout step must disable persisted credentials
  const lines = content.split("\n");
  let checkoutCount = 0;
  for (let i = 0; i < lines.length; i += 1) {
    const checkoutMatch = /^(\s*(?:-\s+)?)uses:\s*actions\/checkout@/.exec(lines[i]);
    if (!checkoutMatch) continue;
    checkoutCount += 1;

    const stepKeyIndent = checkoutMatch[1].length;
    let inWith = false;
    let hasPersistCredentialsFalse = false;

    for (let j = i + 1; j < lines.length; j += 1) {
      const trimmed = lines[j].trim();
      if (trimmed === "" || trimmed.startsWith("#")) continue;
      const lineIndent = /^(\s*)/.exec(lines[j])[1].length;
      if (lineIndent < stepKeyIndent) break;
      if (lineIndent === stepKeyIndent) {
        if (trimmed.startsWith("-")) break;
        inWith = /^with:\s*(?:#.*)?$/.test(trimmed);
        continue;
      }
      if (inWith && /^persist-credentials:\s*false\s*(?:#.*)?$/.test(trimmed)) {
        hasPersistCredentialsFalse = true;
        break;
      }
    }

    assert.equal(
      hasPersistCredentialsFalse,
      true,
      `actions/checkout on line ${i + 1} must set with: persist-credentials: false`,
    );
  }
  assert.ok(checkoutCount >= 4, "Expected at least 4 actions/checkout steps in CI workflow");
}

test("packageRelease refuses repo root, parent dir, and directories with unrelated files without deleting existing files", async () => {
  const fixtureBase = await mkdtemp(join(tmpdir(), "lectureflow-outdir-safety-"));
  const fixtureRepo = join(fixtureBase, "repo");
  const parentKeepFile = join(fixtureBase, "parent-keep.txt");
  const repoSentinelFile = join(fixtureRepo, "sentinel.txt");
  const dirtyOutDir = join(fixtureBase, "dirty-out");
  const dirtyKeepFile = join(dirtyOutDir, "keep.txt");
  const dirtyNestedDir = join(dirtyOutDir, "nested");
  const dirtyNestedFile = join(dirtyNestedDir, "extra.txt");
  const cleanOutDir = join(fixtureBase, "clean-out");

  try {
    await mkdir(fixtureRepo, { recursive: true });
    await mkdir(dirtyNestedDir, { recursive: true });

    await writeFile(parentKeepFile, "parent-file-content\n", "utf8");
    await writeFile(dirtyKeepFile, "dirty-keep-content\n", "utf8");
    await writeFile(dirtyNestedFile, "nested-keep-content\n", "utf8");
    await writeFile(
      join(fixtureRepo, "package.json"),
      JSON.stringify({ name: "lectureflow", version: "1.0.0" }, null, 2),
      "utf8",
    );
    await writeFile(
      join(fixtureRepo, "CHANGELOG.md"),
      "# 发布说明\n\n## 1.0.0 · 2026-12-21\n- Initial test release\n",
      "utf8",
    );
    await writeFile(join(fixtureRepo, "start.cmd"), "echo ok\n", "utf8");
    await writeFile(join(fixtureRepo, "start.sh"), "#!/usr/bin/env bash\necho ok\n", "utf8");
    await writeFile(repoSentinelFile, "repo-sentinel-content\n", "utf8");

    const gitInit = spawnSync("git", ["init"], { cwd: fixtureRepo, encoding: "utf8" });
    assert.equal(gitInit.status, 0, gitInit.stderr);
    const gitAdd = spawnSync("git", ["add", "."], { cwd: fixtureRepo, encoding: "utf8" });
    assert.equal(gitAdd.status, 0, gitAdd.stderr);

    // 1. Refuse repository root
    await assert.rejects(
      () => packageRelease({ repoRoot: fixtureRepo, outDir: "." }),
      /repository root or a parent directory/,
    );
    assert.equal(await readFile(repoSentinelFile, "utf8"), "repo-sentinel-content\n");
    assert.equal(await pathExists(join(fixtureRepo, "SHA256SUMS.txt")), false);

    // 2. Refuse parent directory of repository
    await assert.rejects(
      () => packageRelease({ repoRoot: fixtureRepo, outDir: ".." }),
      /repository root or a parent directory/,
    );
    assert.equal(await readFile(parentKeepFile, "utf8"), "parent-file-content\n");
    assert.equal(await readFile(repoSentinelFile, "utf8"), "repo-sentinel-content\n");
    assert.equal(await pathExists(join(fixtureBase, "SHA256SUMS.txt")), false);

    // 3. Refuse directory containing unrelated files
    await assert.rejects(
      () => packageRelease({ repoRoot: fixtureRepo, outDir: dirtyOutDir }),
      /unrelated file\(s\) or directories/,
    );
    assert.equal(await readFile(dirtyKeepFile, "utf8"), "dirty-keep-content\n");
    assert.equal(await readFile(dirtyNestedFile, "utf8"), "nested-keep-content\n");
    assert.deepEqual(
      (await readdir(dirtyOutDir)).sort((a, b) => a.localeCompare(b)),
      ["keep.txt", "nested"],
    );

    // 4. Succeed on a dedicated output directory and allow idempotent re-run
    const first = await packageRelease({ repoRoot: fixtureRepo, outDir: cleanOutDir });
    assert.equal(await verifyChecksums(cleanOutDir), 2);
    assert.deepEqual(
      (await readdir(cleanOutDir)).sort((a, b) => a.localeCompare(b)),
      [
        "RELEASE_NOTES.md",
        "SHA256SUMS.txt",
        first.tarName,
        first.zipName,
      ].sort((a, b) => a.localeCompare(b)),
    );

    await packageRelease({ repoRoot: fixtureRepo, outDir: cleanOutDir });
    assert.equal(await verifyChecksums(cleanOutDir), 2);
  } finally {
    await rm(fixtureBase, { recursive: true, force: true });
  }
});

test(".github/workflows/release.yml enforces pinned SHAs, least privilege, split jobs, and safe env passing", async () => {
  const workflowPath = join(REPO_ROOT, ".github", "workflows", "release.yml");
  const rawContent = await readFile(workflowPath, "utf8");
  assertValidReleaseWorkflow(rawContent);
  // Explicitly cover both LF and CRLF line endings on every OS
  assertValidReleaseWorkflow(rawContent.replace(/\r?\n/g, "\n"));
  assertValidReleaseWorkflow(rawContent.replace(/\r?\n/g, "\r\n"));
});

test(".github/workflows/ci.yml enforces pinned SHAs, least privilege, and persist-credentials: false", async () => {
  const workflowPath = join(REPO_ROOT, ".github", "workflows", "ci.yml");
  const rawContent = await readFile(workflowPath, "utf8");
  assertValidCiWorkflow(rawContent);
  // Explicitly cover both LF and CRLF line endings on every OS
  assertValidCiWorkflow(rawContent.replace(/\r?\n/g, "\n"));
  assertValidCiWorkflow(rawContent.replace(/\r?\n/g, "\r\n"));

  // Regression guards: unpinned tags and missing persist-credentials must fail
  assert.throws(
    () =>
      assertValidCiWorkflow(
        rawContent.replace(
          /actions\/checkout@[0-9a-f]{40}\s+#\s+v\d+\.\d+\.\d+/,
          "actions/checkout@v4",
        ),
      ),
    /must be pinned to a 40-char SHA/,
  );
  assert.throws(
    () => assertValidCiWorkflow(rawContent.replace(/persist-credentials:\s*false/, "fetch-depth: 1")),
    /must set with: persist-credentials: false/,
  );
});

test(
  "publish-release Create GitHub Release step passes explicit --repo and GH_REPO without a git checkout",
  { skip: process.platform === "win32" },
  async () => {
    const workflowPath = join(REPO_ROOT, ".github", "workflows", "release.yml");
    const content = (await readFile(workflowPath, "utf8")).replace(/\r\n/g, "\n");
    const stepMatch =
      /- name: Create GitHub Release[\s\S]*?run: \|\n((?:[ \t]+.*\n?)+)/.exec(content);
    assert.ok(stepMatch, "Create GitHub Release run block must exist");

    const scriptLines = stepMatch[1].split("\n").map((line) => line.replace(/^\s{10}/, ""));
    const runScript = `${scriptLines.join("\n").trim()}\n`;

    const tempDir = await mkdtemp(join(tmpdir(), "lectureflow-gh-mock-"));
    const binDir = join(tempDir, "bin");
    const workDir = join(tempDir, "no-git-workspace");
    const stagingDir = join(workDir, "release-staging");
    const capturePath = join(tempDir, "gh-capture.json");
    const mockGhPath = join(binDir, "gh");

    try {
      await mkdir(binDir, { recursive: true });
      await mkdir(stagingDir, { recursive: true });
      await writeFile(join(stagingDir, "lectureflow-v1.2.1.zip"), "zip", "utf8");
      await writeFile(join(stagingDir, "lectureflow-v1.2.1.tar.gz"), "tar", "utf8");
      await writeFile(join(stagingDir, "SHA256SUMS.txt"), "sums", "utf8");
      await writeFile(join(stagingDir, "RELEASE_NOTES.md"), "## 1.2.1\n- ok\n", "utf8");

      await writeFile(
        mockGhPath,
        `#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(
  process.env.MOCK_GH_CAPTURE,
  JSON.stringify({
    args: process.argv.slice(2),
    repoEnv: process.env.GH_REPO ?? null,
    hasToken: Boolean(process.env.GH_TOKEN),
  }),
  "utf8",
);
`,
        "utf8",
      );
      await chmod(mockGhPath, 0o755);

      const res = spawnSync("bash", ["-c", runScript], {
        cwd: workDir,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${binDir}:${process.env.PATH ?? ""}`,
          MOCK_GH_CAPTURE: capturePath,
          GH_TOKEN: "mock-token",
          GH_REPO: "creep-crow/lectureflow",
          RELEASE_TAG: "v1.2.1",
          RELEASE_TITLE: "LectureFlow v1.2.1",
          ZIP_FILE: "release-staging/lectureflow-v1.2.1.zip",
          TAR_FILE: "release-staging/lectureflow-v1.2.1.tar.gz",
          CHECKSUMS_FILE: "release-staging/SHA256SUMS.txt",
          NOTES_FILE: "release-staging/RELEASE_NOTES.md",
        },
      });
      assert.equal(res.status, 0, res.stderr || res.stdout);

      const captured = JSON.parse(await readFile(capturePath, "utf8"));
      assert.equal(captured.repoEnv, "creep-crow/lectureflow");
      assert.equal(captured.hasToken, true);
      assert.deepEqual(captured.args, [
        "release",
        "create",
        "v1.2.1",
        "release-staging/lectureflow-v1.2.1.zip",
        "release-staging/lectureflow-v1.2.1.tar.gz",
        "release-staging/SHA256SUMS.txt",
        "--repo",
        "creep-crow/lectureflow",
        "--title",
        "LectureFlow v1.2.1",
        "--notes-file",
        "release-staging/RELEASE_NOTES.md",
        "--verify-tag",
      ]);
    } finally {
      await rm(tempDir, { recursive: true, force: true });
    }
  },
);
