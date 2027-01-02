import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

async function compileToDataUrl(relativePath, replacements = []) {
  let source = await readFile(new URL(relativePath, import.meta.url), "utf8");
  for (const [pattern, replacement] of replacements) {
    source = source.replace(pattern, replacement);
  }
  const compiled = ts.transpileModule(source, {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
    },
  }).outputText;
  return (
    "data:text/javascript;base64," + Buffer.from(compiled).toString("base64")
  );
}

async function loadModule(relativePath, replacements = []) {
  return await import(await compileToDataUrl(relativePath, replacements));
}

// Inline minimal ApiError shim so lib/notes-autosave.ts loads standalone in Node tests.
const clientStubSource = `
export class ApiError extends Error {
  constructor(status, message, meta) {
    super(message);
    this.status = status;
    this.code = typeof meta === "object" && meta ? meta.code : undefined;
  }
}
export function toRecoveryError(error, fallback = "操作未完成，请重试。") {
  if (error && typeof error === "object") {
    return {
      message: typeof error.message === "string" && error.message ? error.message : fallback,
      status: typeof error.status === "number" ? error.status : undefined,
      code: typeof error.code === "string" && error.code.trim() ? error.code.trim() : undefined,
    };
  }
  return { message: typeof error === "string" && error ? error : fallback };
}
`;
const clientStubUrl =
  "data:text/javascript;base64," +
  Buffer.from(clientStubSource).toString("base64");
const { ApiError } = await import(clientStubUrl);

const { NotesAutosaveController, MAX_NOTES_LENGTH } = await loadModule(
  "../lib/notes-autosave.ts",
  [[/from\s+"\.\/classroom-client"/g, `from ${JSON.stringify(clientStubUrl)}`]],
);
const { handleGuardedNavigation } = await loadModule(
  "../lib/navigation-guard.ts",
);
const idbHelpersUrl = await compileToDataUrl("../lib/idb-helpers.ts");
const { createIndexedDbBackend, LocalJournal } = await loadModule(
  "../lib/local-journal.ts",
  [[/from\s+"\.\/idb-helpers"/g, `from ${JSON.stringify(idbHelpersUrl)}`]],
);

function classroom(overrides = {}) {
  return {
    id: "cls-1",
    title: "Algorithms",
    created_at: "2026-01-01T00:00:00.000Z",
    notes: "Initial note",
    revision: 1,
    ...overrides,
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("Reverting an edit restores synced state without sending a PATCH request", async () => {
  let patchCalls = 0;
  const controller = new NotesAutosaveController({
    debounceMs: 20,
    patchNotes: async () => {
      patchCalls++;
      return classroom();
    },
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ notes: "hello", revision: 2 }));
  assert.equal(controller.getSnapshot().dirty, false);

  controller.setDraft("hello!");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.hasPendingWork(), true);

  controller.setDraft("hello");
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "idle");
  assert.equal(controller.hasPendingWork(), false);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(patchCalls, 0);
  controller.dispose();
});

test("Debounced auto-save fires after typing pauses and updates saved state and revision", async () => {
  const patches = [];
  const savedEvents = [];
  const controller = new NotesAutosaveController({
    debounceMs: 25,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
    onSaved: (saved) => savedEvents.push(saved),
  });

  controller.loadClassroom(classroom({ notes: "v0", revision: 3 }));
  controller.setDraft("v1");
  controller.setDraft("v2");
  assert.equal(patches.length, 0);

  await new Promise((r) => setTimeout(r, 60));

  assert.deepEqual(patches, [{ id: "cls-1", notes: "v2", revision: 3 }]);
  assert.equal(savedEvents.length, 1);
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "saved");
  assert.equal(controller.getSnapshot().revision, 4);
  assert.equal(controller.hasPendingWork(), false);
  controller.dispose();
});

test("Typing during an in-flight PATCH queues exactly one serialized follow-up save with the returned revision", async () => {
  const firstGate = deferred();
  const secondGate = deferred();
  const patches = [];
  const controller = new NotesAutosaveController({
    debounceMs: 1000,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (patches.length === 1) {
        return await firstGate.promise;
      }
      return await secondGate.promise;
    },
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ notes: "start", revision: 5 }));
  controller.setDraft("first edit");
  const savePromise = controller.saveNow();

  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0], {
    id: "cls-1",
    notes: "first edit",
    revision: 5,
  });
  assert.equal(controller.getSnapshot().saveState, "saving");

  // Type multiple times while the first PATCH is still in flight.
  controller.setDraft("first edit + a");
  controller.setDraft("first edit + ab");
  assert.equal(patches.length, 1);

  // Flush awaits the in-flight + follow-up save.
  const flushPromise = controller.flush();

  firstGate.resolve(classroom({ notes: "first edit", revision: 6 }));
  await new Promise((r) => setTimeout(r, 10));

  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1], {
    id: "cls-1",
    notes: "first edit + ab",
    revision: 6,
  });

  secondGate.resolve(classroom({ notes: "first edit + ab", revision: 7 }));
  assert.equal(await savePromise, true);
  assert.equal(await flushPromise, true);
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "saved");
  assert.equal(controller.getSnapshot().revision, 7);
  controller.dispose();
});

test("409 conflict loads latest server notes, appends local draft, and pauses auto-save until review", async () => {
  const patches = [];
  let conflictPayload = null;
  const controller = new NotesAutosaveController({
    debounceMs: 20,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (revision === 1) {
        throw new ApiError(409, "conflict");
      }
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => ({
      classroom: classroom({ notes: "Server note", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
    onConflictLoaded: (latest) => {
      conflictPayload = latest;
    },
  });

  controller.loadClassroom(classroom({ notes: "Old note", revision: 1 }));
  controller.setDraft("My local draft");

  const ok = await controller.flush();
  assert.equal(ok, false);
  assert.ok(conflictPayload);
  const snap = controller.getSnapshot();
  assert.equal(snap.conflict, true);
  assert.equal(snap.saveState, "error");
  assert.equal(snap.revision, 2);
  assert.equal(snap.dirty, true);
  assert.equal(
    snap.draft,
    "Server note\n\n--- 本窗口未保存的草稿 ---\nMy local draft",
  );

  // Waiting past debounceMs must NOT auto-save the unreviewed conflict merge.
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(patches.length, 1);

  // Repeated navigation flush while conflict is unreviewed must NOT silently overwrite server.
  assert.equal(await controller.flush(), false);
  assert.equal(patches.length, 1);
  assert.equal(controller.getSnapshot().conflict, true);

  // Explicit save after review succeeds with the updated revision 2.
  const retryOk = await controller.saveNow();
  assert.equal(retryOk, true);
  assert.equal(patches.length, 2);
  assert.equal(patches[1].revision, 2);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "saved");
  controller.dispose();
});

test("100,000-character limit blocks PATCH, preserves draft, and allows discard", async () => {
  let patchCalls = 0;
  const controller = new NotesAutosaveController({
    debounceMs: 20,
    patchNotes: async () => {
      patchCalls++;
      return classroom();
    },
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ notes: "saved", revision: 1 }));
  const oversized = "x".repeat(MAX_NOTES_LENGTH + 5);
  controller.setDraft(oversized);

  assert.equal(controller.getSnapshot().draft.length, MAX_NOTES_LENGTH + 5);
  assert.equal(controller.getSnapshot().saveState, "error");
  assert.match(controller.getSnapshot().error, /100,000/);

  await new Promise((r) => setTimeout(r, 40));
  assert.equal(await controller.flush(), false);
  assert.equal(patchCalls, 0);

  controller.discard();
  assert.equal(controller.getSnapshot().draft, "saved");
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "idle");
  assert.equal(controller.getSnapshot().error, "");
  controller.dispose();
});

test("6-second polling sync never overwrites local text while dirty or in-flight", async () => {
  const gate = deferred();
  const controller = new NotesAutosaveController({
    debounceMs: 1000,
    patchNotes: async () => await gate.promise,
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ notes: "base", revision: 1 }));
  controller.setDraft("local typing");

  // Dirty state blocks polled overwrite.
  assert.equal(
    controller.syncFromServer(classroom({ notes: "polled", revision: 2 })),
    false,
  );
  assert.equal(controller.getSnapshot().draft, "local typing");

  // In-flight save also blocks polled overwrite.
  const saving = controller.saveNow();
  assert.equal(
    controller.syncFromServer(classroom({ notes: "polled 2", revision: 3 })),
    false,
  );
  assert.equal(controller.getSnapshot().draft, "local typing");

  gate.resolve(classroom({ notes: "local typing", revision: 2 }));
  await saving;

  // Once synced and idle, newer polled server revision applies cleanly.
  assert.equal(
    controller.syncFromServer(classroom({ notes: "polled 3", revision: 3 })),
    true,
  );
  assert.equal(controller.getSnapshot().draft, "polled 3");
  assert.equal(controller.getSnapshot().revision, 3);
  controller.dispose();
});

test("handleGuardedNavigation flushes pending edits before navigating and blocks navigation on failure or 409 conflict", async () => {
  const makeEvent = (overrides = {}) => {
    const event = {
      defaultPrevented: false,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      button: 0,
      preventDefault() {
        event.defaultPrevented = true;
      },
      ...overrides,
    };
    return event;
  };

  // Synchronous fast-path when nothing is pending leaves native link navigation untouched.
  const fastEvent = makeEvent();
  const navigated = [];
  const fastResult = await handleGuardedNavigation(
    fastEvent,
    "/",
    () => true,
    (target) => navigated.push(target),
  );
  assert.equal(fastResult, true);
  assert.equal(fastEvent.defaultPrevented, false);
  assert.deepEqual(navigated, []);

  // Pending edit within 800ms debounce prevents default, awaits flush, then navigates on success.
  const pendingEvent = makeEvent();
  const flushResult = await handleGuardedNavigation(
    pendingEvent,
    "/",
    async () => true,
    (target) => navigated.push(target),
  );
  assert.equal(flushResult, true);
  assert.equal(pendingEvent.defaultPrevented, true);
  assert.deepEqual(navigated, ["/"]);

  // Save failure or 409 conflict prevents default and blocks navigation so draft is not dropped.
  const failEvent = makeEvent();
  const failResult = await handleGuardedNavigation(
    failEvent,
    "/records",
    async () => false,
    (target) => navigated.push(target),
  );
  assert.equal(failResult, false);
  assert.equal(failEvent.defaultPrevented, true);
  assert.deepEqual(navigated, ["/"]);

  // Modifier clicks (e.g. Cmd/Ctrl+click) are not intercepted.
  const modEvent = makeEvent({ metaKey: true });
  let guardCalled = false;
  await handleGuardedNavigation(
    modEvent,
    "/",
    () => {
      guardCalled = true;
      return false;
    },
    (target) => navigated.push(target),
  );
  assert.equal(guardCalled, false);
  assert.equal(modEvent.defaultPrevented, false);
});

test("Editing classroom A during slow load of classroom B flushes A's new draft before switching, and preserves A on flush failure", async () => {
  const patches = [];
  let shouldFailPatch = false;
  const controller = new NotesAutosaveController({
    debounceMs: 800,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (shouldFailPatch) {
        throw new ApiError(500, "save failed");
      }
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async (id) => ({
      classroom: classroom({ id, notes: "server", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  const classroomA = classroom({ id: "cls-a", notes: "A original", revision: 1 });
  const classroomB = classroom({ id: "cls-b", notes: "B original", revision: 1 });

  // 1. Load A, run pre-fetch flush, then edit A while B is loading (< 800ms).
  controller.loadClassroom(classroomA);
  assert.equal(await controller.flush(), true);
  assert.equal(patches.length, 0);

  controller.setDraft("A draft typed during B load");
  assert.equal(controller.hasPendingWork(), true);

  // 2. If saving A's new draft fails when B arrives, switch is aborted and A's draft is preserved.
  shouldFailPatch = true;
  const failedSwitch = await controller.flushAndLoadClassroom(classroomB);
  assert.equal(failedSwitch, false);
  assert.equal(patches.length, 1);
  assert.deepEqual(patches[0], {
    id: "cls-a",
    notes: "A draft typed during B load",
    revision: 1,
  });
  assert.equal(controller.getSnapshot().classroomId, "cls-a");
  assert.equal(controller.getSnapshot().draft, "A draft typed during B load");
  assert.equal(controller.getSnapshot().saveState, "error");
  assert.equal(controller.hasPendingWork(), true);

  // 3. Once saving succeeds, flushAndLoadClassroom saves A's draft and then switches cleanly to B.
  shouldFailPatch = false;
  const succeededSwitch = await controller.flushAndLoadClassroom(classroomB);
  assert.equal(succeededSwitch, true);
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1], {
    id: "cls-a",
    notes: "A draft typed during B load",
    revision: 1,
  });
  assert.equal(controller.getSnapshot().classroomId, "cls-b");
  assert.equal(controller.getSnapshot().draft, "B original");
  assert.equal(controller.hasPendingWork(), false);

  controller.dispose();
});

test("Source wiring verifies dirty is removed from locked, NotesEditor is shared, shell navigation is guarded, switch race is protected, and package test entry keeps all suites", async () => {
  const [
    homeSource,
    hookSource,
    recordSource,
    appShellSource,
    recordsShellSource,
    classroomLinkSource,
    packageJsonSource,
  ] = await Promise.all([
    readFile(new URL("../app/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../hooks/use-classroom.ts", import.meta.url), "utf8"),
    readFile(new URL("../app/records/[id]/page.tsx", import.meta.url), "utf8"),
    readFile(new URL("../components/app-shell.tsx", import.meta.url), "utf8"),
    readFile(
      new URL("../components/records-shell.tsx", import.meta.url),
      "utf8",
    ),
    readFile(
      new URL("../components/classroom-link.tsx", import.meta.url),
      "utf8",
    ),
    readFile(new URL("../package.json", import.meta.url), "utf8"),
  ]);

  const lockedMatch = homeSource.match(/locked\s*=\s*([^;]+);/);
  assert.ok(lockedMatch, "locked expression should exist in app/page.tsx");
  assert.doesNotMatch(lockedMatch[1], /\bc\.dirty\b/);
  assert.match(lockedMatch[1], /\brecording\b/);
  assert.match(lockedMatch[1], /\bblockingUnsaved\b/);
  assert.match(lockedMatch[1], /\bc\.translationPending\b/);

  assert.match(homeSource, /<NotesEditor\b[\s\S]*key=\{c\.current\.id\}[\s\S]*disabled=\{c\.busy\}/);
  assert.match(recordSource, /<NotesEditor\b/);
  assert.match(recordSource, /notes:\s*notes\.draft/);
  assert.match(hookSource, /useNotesAutosave\(/);
  assert.match(hookSource, /!hasPendingNotes\(\)/);
  assert.match(
    hookSource,
    /readFullClassroom\(id,\s*abort\.signal\)[\s\S]*while\s*\(hasPendingNotes\(\)\)\s*\{\s*if\s*\(!\(await flushNotes\(\)\)\)\s*\{\s*return false;/,
  );

  // Shared AppShell / RecordsShell navigation guard wiring & #16 className preservation.
  assert.match(appShellSource, /NavigationGuardProvider/);
  assert.match(appShellSource, /onBeforeNavigate/);
  assert.match(appShellSource, /app-shell \$\{className\}/);
  assert.match(recordsShellSource, /onBeforeNavigate/);
  assert.match(classroomLinkSource, /handleGuardedNavigation/);
  assert.match(homeSource, /<AppShell[\s\S]*onBeforeNavigate=\{beforeNavigate\}/);
  assert.match(
    recordSource,
    /<RecordsShell\s+onBeforeNavigate=\{beforeNavigate\}/,
  );

  // Ensure package.json test script retains store, rendering, a11y, workspace-controls, and notes suites.
  const pkg = JSON.parse(packageJsonSource);
  assert.match(pkg.scripts.test, /scripts\/classroom-store\.test\.mjs/);
  assert.match(pkg.scripts.test, /scripts\/telemetry-memo\.test\.mjs/);
  assert.match(pkg.scripts.test, /scripts\/a11y-components\.test\.mjs/);
  assert.match(pkg.scripts.test, /scripts\/workspace-controls\.test\.mjs/);
  assert.match(pkg.scripts.test, /scripts\/notes-autosave\.test\.mjs/);
});

test("Metadata-only syncFromServer advances base revision during debounce and intentional clear without rejecting pending notes", async () => {
  const patches = [];
  const journalSaves = [];
  const controller = new NotesAutosaveController({
    debounceMs: 30,
    journal: {
      loadDraft: async () => null,
      saveDraft: async (id, draft, baseRevision) => {
        journalSaves.push({ id, draft, baseRevision });
        return true;
      },
      clearDraft: async () => true,
      awaitWrites: async () => {},
    },
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => ({
      classroom: classroom(),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  // 1. Pending non-empty edit during debounce + metadata-only rename bump (rev 1 -> 2, same notes).
  controller.loadClassroom(classroom({ notes: "Base note", revision: 1 }));
  controller.setDraft("Base note + local edit");
  assert.equal(
    controller.syncFromServer(
      classroom({ title: "Renamed", notes: "Base note", revision: 2 }),
    ),
    true,
  );
  assert.equal(controller.getSnapshot().revision, 2);
  assert.equal(controller.getSnapshot().draft, "Base note + local edit");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(journalSaves.at(-1)?.baseRevision, 2);

  // Server update with changed notes is still rejected while dirty.
  assert.equal(
    controller.syncFromServer(
      classroom({ title: "Renamed", notes: "Other tab note", revision: 3 }),
    ),
    false,
  );
  assert.equal(controller.getSnapshot().revision, 2);
  assert.equal(controller.getSnapshot().draft, "Base note + local edit");

  // Debounce fires using the updated revision 2 -> no 409 conflict, no draft duplication.
  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(patches, [
    { id: "cls-1", notes: "Base note + local edit", revision: 2 },
  ]);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().draft, "Base note + local edit");
  assert.equal(controller.getSnapshot().revision, 3);

  // 2. Intentional clear during debounce + metadata-only rename bump (rev 3 -> 4, same notes).
  controller.setDraft("");
  assert.equal(
    controller.syncFromServer(
      classroom({
        title: "Renamed Again",
        notes: "Base note + local edit",
        revision: 4,
      }),
    ),
    true,
  );
  assert.equal(controller.getSnapshot().revision, 4);
  assert.equal(controller.getSnapshot().draft, "");

  await new Promise((r) => setTimeout(r, 60));
  assert.deepEqual(patches[1], { id: "cls-1", notes: "", revision: 4 });
  assert.equal(controller.getSnapshot().draft, "");
  assert.equal(controller.getSnapshot().savedNotes, "");
  assert.equal(controller.getSnapshot().conflict, false);
  controller.dispose();
});

test("Metadata-only 409 conflict retries once without duplicating draft text or undoing an intentional clear", async () => {
  const patches = [];
  let serverNotes = "Original note";
  let serverRevision = 2; // Already bumped by a concurrent rename while client held rev 1.

  const controller = new NotesAutosaveController({
    debounceMs: 500,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (revision !== serverRevision) {
        throw new ApiError(409, "conflict");
      }
      serverNotes = notes;
      serverRevision += 1;
      return classroom({ id, notes: serverNotes, revision: serverRevision });
    },
    fetchLatest: async () => ({
      classroom: classroom({
        title: "Renamed Elsewhere",
        notes: serverNotes,
        revision: serverRevision,
      }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  // 1. Non-empty edit hits metadata-only 409 -> transparently retries with rev 2, no duplication.
  controller.loadClassroom(classroom({ notes: "Original note", revision: 1 }));
  controller.setDraft("Updated note");
  assert.equal(await controller.flush(), true);
  assert.deepEqual(patches, [
    { id: "cls-1", notes: "Updated note", revision: 1 },
    { id: "cls-1", notes: "Updated note", revision: 2 },
  ]);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().draft, "Updated note");
  assert.equal(controller.getSnapshot().revision, 3);

  // 2. Intentional clear hits metadata-only 409 (server rev bumped 3 -> 4 by rename, notes unchanged)
  //    -> transparently retries with rev 4 and preserves the intentional clear.
  serverRevision = 4;
  controller.setDraft("");
  assert.equal(await controller.flush(), true);
  assert.deepEqual(patches.slice(2), [
    { id: "cls-1", notes: "", revision: 3 },
    { id: "cls-1", notes: "", revision: 4 },
  ]);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().draft, "");
  assert.equal(controller.getSnapshot().savedNotes, "");
  assert.equal(controller.getSnapshot().revision, 5);
  controller.dispose();
});

test("Switching classrooms while a prior PATCH is in-flight isolates debounce, explicit saveNow, and late settlement", async () => {
  const c1Gate = deferred();
  const c2Gate = deferred();
  const patches = [];
  const savedEvents = [];
  const controller = new NotesAutosaveController({
    debounceMs: 25,
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (id === "cls-1") {
        return await c1Gate.promise;
      }
      return await c2Gate.promise;
    },
    fetchLatest: async (id) => ({
      classroom: classroom({ id, notes: "server", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
    onSaved: (saved) => savedEvents.push(saved),
  });

  // Start an in-flight PATCH on c1.
  controller.loadClassroom(classroom({ id: "cls-1", notes: "c1 v0", revision: 1 }));
  controller.setDraft("c1 v1");
  const c1Save = controller.saveNow();
  assert.equal(patches.length, 1);
  assert.equal(controller.getSnapshot().saveState, "saving");

  // Switch to c2 while c1 PATCH is still pending.
  controller.loadClassroom(classroom({ id: "cls-2", notes: "c2 v0", revision: 1 }));
  assert.equal(controller.hasPendingWork(), false);
  assert.equal(controller.getSnapshot().classroomId, "cls-2");
  assert.equal(controller.getSnapshot().saveState, "idle");

  // Typing in c2 must schedule debounce and send c2's PATCH independently.
  controller.setDraft("c2 v1");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.equal(controller.hasPendingWork(), true);

  await new Promise((r) => setTimeout(r, 60));
  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1], { id: "cls-2", notes: "c2 v1", revision: 1 });
  assert.equal(controller.getSnapshot().saveState, "saving");

  // Prior c1 PATCH resolves while c2 PATCH is in-flight: must NOT mutate c2 state or clear c2's inFlight.
  c1Gate.resolve(classroom({ id: "cls-1", notes: "c1 v1", revision: 2 }));
  assert.equal(await c1Save, true);
  assert.equal(savedEvents.length, 0);
  assert.equal(controller.getSnapshot().classroomId, "cls-2");
  assert.equal(controller.getSnapshot().draft, "c2 v1");
  assert.equal(controller.getSnapshot().savedNotes, "c2 v0");
  assert.equal(controller.getSnapshot().saveState, "saving");

  // Explicit saveNow on c2 joins c2's active in-flight save, not c1's.
  const c2Save = controller.saveNow();
  c2Gate.resolve(classroom({ id: "cls-2", notes: "c2 v1", revision: 2 }));
  assert.equal(await c2Save, true);

  assert.equal(savedEvents.length, 1);
  assert.equal(savedEvents[0].id, "cls-2");
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "saved");
  assert.equal(controller.getSnapshot().savedNotes, "c2 v1");
  assert.equal(controller.getSnapshot().revision, 2);
  assert.equal(controller.hasPendingWork(), false);
  controller.dispose();
});

test("Journal restore on a newly switched classroom triggers saveNow independently while prior classroom PATCH is in-flight", async () => {
  const c1Gate = deferred();
  const c2Gate = deferred();
  const patches = [];
  const savedDrafts = [];
  const cleared = [];
  const controller = new NotesAutosaveController({
    debounceMs: 500,
    journal: {
      loadDraft: async (id) =>
        id === "cls-2"
          ? { draft: "c2 recovered draft", baseRevision: 3, writeId: "w-c2" }
          : null,
      saveDraft: async (id, draft, baseRevision, writeId) => {
        savedDrafts.push({ id, draft, baseRevision, writeId });
        return true;
      },
      clearDraft: async (id, writeId) => {
        cleared.push({ id, writeId });
        return true;
      },
      awaitWrites: async () => {},
    },
    patchNotes: async (id, notes, revision) => {
      patches.push({ id, notes, revision });
      if (id === "cls-1") {
        return await c1Gate.promise;
      }
      return await c2Gate.promise;
    },
    fetchLatest: async (id) => ({
      classroom: classroom({ id, notes: "server", revision: 4 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ id: "cls-1", notes: "c1 v0", revision: 1 }));
  controller.setDraft("c1 v1");
  const c1Save = controller.saveNow();
  await Promise.resolve();
  assert.equal(patches.length, 1);

  // Switch to c2 while c1 PATCH is still running; c2 has a persisted journal draft.
  controller.loadClassroom(classroom({ id: "cls-2", notes: "c2 server", revision: 3 }));
  await new Promise((r) => setTimeout(r, 20));

  assert.equal(patches.length, 2);
  assert.deepEqual(patches[1], {
    id: "cls-2",
    notes: "c2 recovered draft",
    revision: 3,
  });
  assert.equal(controller.getSnapshot().classroomId, "cls-2");
  assert.equal(controller.getSnapshot().draft, "c2 recovered draft");
  assert.equal(controller.getSnapshot().saveState, "saving");

  // c1 settles first without disturbing c2, and clears only its own payloadWriteId.
  c1Gate.resolve(classroom({ id: "cls-1", notes: "c1 v1", revision: 2 }));
  assert.equal(await c1Save, true);
  assert.equal(controller.getSnapshot().saveState, "saving");
  assert.equal(controller.getSnapshot().dirty, true);
  assert.deepEqual(cleared, [
    { id: "cls-1", writeId: savedDrafts[0].writeId },
  ]);

  // c2 settles and clears its journal draft.
  c2Gate.resolve(
    classroom({ id: "cls-2", notes: "c2 recovered draft", revision: 4 }),
  );
  assert.equal(await controller.flush(), true);
  assert.equal(controller.getSnapshot().dirty, false);
  assert.equal(controller.getSnapshot().saveState, "saved");
  assert.equal(controller.getSnapshot().revision, 4);
  assert.deepEqual(cleared, [
    { id: "cls-1", writeId: savedDrafts[0].writeId },
    { id: "cls-2", writeId: "w-c2" },
  ]);
  controller.dispose();
});

test("Reloading the same classroom isolates stale PATCH and 409 handleConflict responses via loadSeq", async () => {
  const stalePatchGate = deferred();
  const staleConflictFetchGate = deferred();
  const patches = [];
  const savedEvents = [];
  const conflictEvents = [];
  let patchCount = 0;

  const controller = new NotesAutosaveController({
    debounceMs: 500,
    patchNotes: async (id, notes, revision) => {
      patchCount++;
      patches.push({ id, notes, revision });
      if (patchCount === 1) {
        return await stalePatchGate.promise;
      }
      if (patchCount === 2) {
        return classroom({ id, notes, revision: revision + 1 });
      }
      if (patchCount === 3) {
        throw new ApiError(409, "conflict");
      }
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async () => await staleConflictFetchGate.promise,
    onSaved: (saved) => savedEvents.push(saved),
    onConflictLoaded: (data) => conflictEvents.push(data),
  });

  // 1. Start a PATCH on c1 (loadSeq 1), then reload c1 (loadSeq 2) while it is in-flight.
  controller.loadClassroom(classroom({ id: "cls-1", notes: "v0", revision: 1 }));
  controller.setDraft("stale edit");
  const staleSave = controller.saveNow();
  assert.equal(patches.length, 1);

  controller.loadClassroom(classroom({ id: "cls-1", notes: "reloaded v1", revision: 5 }));
  assert.equal(controller.hasPendingWork(), false);
  assert.equal(controller.getSnapshot().draft, "reloaded v1");
  assert.equal(controller.getSnapshot().revision, 5);

  // Stale PATCH from loadSeq 1 resolves: must NOT overwrite loadSeq 2 state or trigger onSaved.
  stalePatchGate.resolve(classroom({ id: "cls-1", notes: "stale edit", revision: 2 }));
  assert.equal(await staleSave, true);
  assert.equal(savedEvents.length, 0);
  assert.equal(controller.getSnapshot().draft, "reloaded v1");
  assert.equal(controller.getSnapshot().savedNotes, "reloaded v1");
  assert.equal(controller.getSnapshot().revision, 5);
  assert.equal(controller.getSnapshot().saveState, "idle");

  // New edit on reloaded c1 saves independently.
  controller.setDraft("fresh edit");
  assert.equal(await controller.saveNow(), true);
  assert.deepEqual(patches[1], { id: "cls-1", notes: "fresh edit", revision: 5 });
  assert.equal(savedEvents.length, 1);
  assert.equal(controller.getSnapshot().revision, 6);
  assert.equal(controller.getSnapshot().saveState, "saved");

  // 2. Start a 409 conflict fetchLatest on c1 (loadSeq 2), then reload c1 (loadSeq 3) before fetchLatest resolves.
  controller.setDraft("conflict edit");
  const conflictSave = controller.saveNow();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(patches.length, 3);

  controller.loadClassroom(classroom({ id: "cls-1", notes: "reloaded v2", revision: 9 }));
  staleConflictFetchGate.resolve({
    classroom: classroom({ id: "cls-1", notes: "older server note", revision: 7 }),
    segments: [],
    analyses: [],
    nextCursor: null,
  });
  assert.equal(await conflictSave, true);
  assert.equal(conflictEvents.length, 0);
  assert.equal(controller.getSnapshot().draft, "reloaded v2");
  assert.equal(controller.getSnapshot().savedNotes, "reloaded v2");
  assert.equal(controller.getSnapshot().revision, 9);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().saveState, "idle");
  controller.dispose();
});

test("Synchronous loadClassroom inside onSaved or onConflictLoaded stops stale post-callback mutations", async () => {
  const savedDrafts = [];
  const cleared = [];
  let mode = "saved";
  const controller = new NotesAutosaveController({
    debounceMs: 500,
    journal: {
      loadDraft: async () => null,
      saveDraft: async (id, draft, baseRevision, writeId) => {
        savedDrafts.push({ id, draft, baseRevision, writeId });
        return true;
      },
      clearDraft: async (id, writeId) => {
        cleared.push({ id, writeId });
        return true;
      },
      awaitWrites: async () => {},
    },
    patchNotes: async (id, notes, revision) => {
      if (mode === "conflict") {
        throw new ApiError(409, "conflict");
      }
      return classroom({ id, notes, revision: revision + 1 });
    },
    fetchLatest: async (id) => ({
      classroom: classroom({ id, notes: "server newer", revision: 3 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
    onSaved: () => {
      controller.loadClassroom(
        classroom({ id: "cls-2", notes: "c2 fresh", revision: 1 }),
      );
    },
    onConflictLoaded: () => {
      controller.loadClassroom(
        classroom({ id: "cls-3", notes: "c3 fresh", revision: 1 }),
      );
    },
  });

  // 1. onSaved synchronously switches to cls-2.
  controller.loadClassroom(classroom({ id: "cls-1", notes: "c1 v0", revision: 1 }));
  controller.setDraft("c1 v1");
  assert.equal(await controller.saveNow(), true);
  assert.equal(controller.getSnapshot().classroomId, "cls-2");
  assert.equal(controller.getSnapshot().draft, "c2 fresh");
  assert.equal(controller.getSnapshot().savedNotes, "c2 fresh");
  assert.equal(controller.getSnapshot().saveState, "idle");
  assert.equal(controller.getSnapshot().dirty, false);
  assert.deepEqual(cleared, [{ id: "cls-1", writeId: savedDrafts[0].writeId }]);

  // 2. onConflictLoaded synchronously switches to cls-3.
  mode = "conflict";
  controller.setDraft("c2 conflicting edit");
  assert.equal(await controller.saveNow(), true);
  assert.equal(controller.getSnapshot().classroomId, "cls-3");
  assert.equal(controller.getSnapshot().draft, "c3 fresh");
  assert.equal(controller.getSnapshot().savedNotes, "c3 fresh");
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().saveState, "idle");
  controller.dispose();
});

test("dispose() invalidates in-flight PATCH and 409 handleConflict so callbacks do not fire after unmount", async () => {
  const patchGate = deferred();
  const conflictFetchGate = deferred();
  const savedEvents = [];
  const conflictEvents = [];
  let patchCount = 0;

  const controller = new NotesAutosaveController({
    debounceMs: 500,
    patchNotes: async () => {
      patchCount++;
      if (patchCount === 1) {
        return await patchGate.promise;
      }
      throw new ApiError(409, "conflict");
    },
    fetchLatest: async () => await conflictFetchGate.promise,
    onSaved: (saved) => savedEvents.push(saved),
    onConflictLoaded: (latest) => conflictEvents.push(latest),
  });

  // 1. Dispose during in-flight PATCH.
  controller.loadClassroom(classroom({ id: "cls-1", notes: "v0", revision: 1 }));
  controller.setDraft("v1");
  const save1 = controller.saveNow();
  controller.dispose();

  patchGate.resolve(classroom({ id: "cls-1", notes: "v1", revision: 2 }));
  assert.equal(await save1, true);
  assert.equal(savedEvents.length, 0);
  assert.equal(controller.getSnapshot().savedNotes, "v0");
  assert.equal(controller.getSnapshot().revision, 1);

  // 2. Dispose during in-flight 409 fetchLatest.
  controller.loadClassroom(classroom({ id: "cls-1", notes: "v0", revision: 1 }));
  controller.setDraft("v2");
  const save2 = controller.saveNow();
  await new Promise((r) => setTimeout(r, 10));
  controller.dispose();

  conflictFetchGate.resolve({
    classroom: classroom({ id: "cls-1", notes: "server v3", revision: 3 }),
    segments: [],
    analyses: [],
    nextCursor: null,
  });
  assert.equal(await save2, true);
  assert.equal(conflictEvents.length, 0);
  assert.equal(controller.getSnapshot().conflict, false);
  assert.equal(controller.getSnapshot().savedNotes, "v0");
});

test("Stale PATCH settlement clears journal only with its captured payloadWriteId and preserves newer edits", async () => {
  const c1Gate = deferred();
  const savedDrafts = [];
  const cleared = [];
  const controller = new NotesAutosaveController({
    debounceMs: 500,
    journal: {
      loadDraft: async () => null,
      saveDraft: async (id, draft, baseRevision, writeId) => {
        savedDrafts.push({ id, draft, baseRevision, writeId });
        return true;
      },
      clearDraft: async (id, writeId) => {
        cleared.push({ id, writeId });
        return true;
      },
      awaitWrites: async () => {},
    },
    patchNotes: async () => await c1Gate.promise,
    fetchLatest: async (id) => ({
      classroom: classroom({ id, notes: "server", revision: 2 }),
      segments: [],
      analyses: [],
      nextCursor: null,
    }),
  });

  controller.loadClassroom(classroom({ id: "cls-1", notes: "v0", revision: 1 }));
  controller.setDraft("v1");
  const firstWriteId = savedDrafts[0].writeId;
  const c1Save = controller.saveNow();
  await Promise.resolve();

  // User types a newer edit before switching away, writing a newer writeId to journal.
  controller.setDraft("v2");
  const secondWriteId = savedDrafts[1].writeId;
  assert.notEqual(secondWriteId, firstWriteId);

  controller.loadClassroom(classroom({ id: "cls-2", notes: "c2", revision: 1 }));
  c1Gate.resolve(classroom({ id: "cls-1", notes: "v1", revision: 2 }));
  assert.equal(await c1Save, true);

  // Only firstWriteId is passed to clearDraft, so the journal backend preserves secondWriteId.
  assert.deepEqual(cleared, [{ id: "cls-1", writeId: firstWriteId }]);
  controller.dispose();
});

function createFakeJournalIndexedDB() {
  const rows = new Map();
  const handles = [];
  let openCount = 0;
  let closeNewlyOpenedCount = 0;
  let nextTransactionError = null;
  let nextOpenMode = null;

  const makeClosedError = () =>
    Object.assign(new Error("The database connection is closing."), {
      name: "InvalidStateError",
      code: 11,
    });

  const createHandle = () => {
    const handle = {
      isClosed: false,
      closeCalls: 0,
      throwOnClose: false,
      onclose: null,
      onversionchange: null,
      objectStoreNames: {
        contains: () => true,
      },
      createObjectStore: () => ({}),
      close() {
        handle.closeCalls += 1;
        handle.isClosed = true;
        if (handle.throwOnClose) {
          throw new Error("close failed");
        }
      },
      simulateAbnormalClose({ emitOnClose = true } = {}) {
        handle.isClosed = true;
        if (emitOnClose) {
          handle.onclose?.();
        }
      },
      simulateVersionChange({ throwOnClose = false } = {}) {
        handle.throwOnClose = throwOnClose;
        handle.onversionchange?.();
      },
      transaction() {
        if (nextTransactionError) {
          const err = nextTransactionError;
          nextTransactionError = null;
          throw err;
        }
        if (handle.isClosed) {
          throw makeClosedError();
        }
        const tx = {
          error: null,
          oncomplete: null,
          onerror: null,
          onabort: null,
          objectStore() {
            return {
              get(key) {
                const req = {
                  result: undefined,
                  error: null,
                  onsuccess: null,
                  onerror: null,
                };
                queueMicrotask(() => {
                  const found = rows.get(key);
                  req.result = found ? { ...found } : undefined;
                  req.onsuccess?.();
                });
                return req;
              },
              put(entry) {
                rows.set(entry.classroomId, { ...entry });
                return {};
              },
              delete(key) {
                rows.delete(key);
                return {};
              },
            };
          },
        };
        setTimeout(() => {
          tx.oncomplete?.();
        }, 0);
        return tx;
      },
    };
    handles.push(handle);
    return handle;
  };

  const factory = {
    open() {
      openCount += 1;
      const mode = nextOpenMode;
      nextOpenMode = null;
      const handle = createHandle();
      if (closeNewlyOpenedCount > 0) {
        closeNewlyOpenedCount -= 1;
        handle.isClosed = true;
      }
      const req = {
        result: handle,
        error: null,
        onupgradeneeded: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
      };
      queueMicrotask(() => {
        if (mode === "blocked-then-late-success") {
          req.onblocked?.();
          queueMicrotask(() => {
            req.onsuccess?.();
          });
          return;
        }
        if (mode === "error-then-late-success") {
          req.error = Object.assign(new Error("open failed"), {
            name: "UnknownError",
          });
          req.onerror?.();
          queueMicrotask(() => {
            req.onsuccess?.();
          });
          return;
        }
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };

  return {
    factory,
    handles,
    rows,
    getOpenCount: () => openCount,
    setCloseNewlyOpenedCount: (n) => {
      closeNewlyOpenedCount = n;
    },
    setNextTransactionError: (err) => {
      nextTransactionError = err;
    },
    setNextOpenMode: (mode) => {
      nextOpenMode = mode;
    },
  };
}

test("createIndexedDbBackend reopens after db.onclose and db.onversionchange while ignoring stale handle callbacks", async () => {
  const idb = createFakeJournalIndexedDB();
  const backend = createIndexedDbBackend(idb.factory);

  await backend.putNote({
    classroomId: "cls-1",
    draft: "draft v1",
    baseRevision: 1,
    updatedAt: 100,
    writeId: "w-1",
  });
  assert.equal(idb.getOpenCount(), 1);
  assert.equal(typeof idb.handles[0].onclose, "function");

  // Browser closes the connection and fires onclose -> next op transparently reopens.
  idb.handles[0].simulateAbnormalClose({ emitOnClose: true });
  const loaded = await backend.getNote("cls-1");
  assert.equal(idb.getOpenCount(), 2);
  assert.equal(loaded?.draft, "draft v1");

  // Stale onclose from handle[0] must NOT invalidate active handle[1].
  idb.handles[0].onclose?.();
  assert.equal((await backend.getNote("cls-1"))?.draft, "draft v1");
  assert.equal(idb.getOpenCount(), 2);

  // db.onversionchange closes handle[1] safely (even if close() throws) and reopens on next op.
  idb.handles[1].simulateVersionChange({ throwOnClose: true });
  assert.equal(idb.handles[1].closeCalls, 1);
  await backend.putNote({
    classroomId: "cls-1",
    draft: "draft v2",
    baseRevision: 2,
    updatedAt: 200,
    writeId: "w-2",
  });
  assert.equal(idb.getOpenCount(), 3);
  assert.equal((await backend.getNote("cls-1"))?.draft, "draft v2");

  // Stale onversionchange from handle[0] must NOT invalidate active handle[2].
  idb.handles[0].simulateVersionChange();
  assert.equal((await backend.getNote("cls-1"))?.draft, "draft v2");
  assert.equal(idb.getOpenCount(), 3);
});

test("createIndexedDbBackend retries once on InvalidStateError across putNote, getNote, and deleteNote (including expectedWriteId)", async () => {
  const idb = createFakeJournalIndexedDB();
  const backend = createIndexedDbBackend(idb.factory);
  const journal = new LocalJournal(backend);

  assert.equal(await journal.saveNoteDraft("cls-1", "initial", 1, "w-1"), true);
  assert.equal(journal.getStorageState(), "available");
  assert.equal(idb.getOpenCount(), 1);

  // 1. Silent close before putNote -> retries once and succeeds.
  idb.handles[0].simulateAbnormalClose({ emitOnClose: false });
  assert.equal(await journal.saveNoteDraft("cls-1", "updated", 2, "w-2"), true);
  assert.equal(idb.getOpenCount(), 2);
  assert.equal(idb.handles[0].closeCalls, 1);
  assert.equal(journal.getStorageState(), "available");

  // 2. Silent close before getNote -> retries once and returns saved entry.
  idb.handles[1].simulateAbnormalClose({ emitOnClose: false });
  const loaded = await journal.loadNoteDraft("cls-1");
  assert.equal(idb.getOpenCount(), 3);
  assert.equal(loaded?.draft, "updated");
  assert.equal(loaded?.writeId, "w-2");
  assert.equal(journal.getStorageState(), "available");

  // 3. Silent close before conditional deleteNote with non-matching expectedWriteId -> preserves newer entry.
  idb.handles[2].simulateAbnormalClose({ emitOnClose: false });
  assert.equal(await journal.clearNoteDraft("cls-1", "w-1"), true);
  assert.equal(idb.getOpenCount(), 4);
  assert.equal((await backend.getNote("cls-1"))?.writeId, "w-2");

  // 4. Silent close before conditional deleteNote with matching expectedWriteId -> deletes entry.
  idb.handles[3].simulateAbnormalClose({ emitOnClose: false });
  assert.equal(await journal.clearNoteDraft("cls-1", "w-2"), true);
  assert.equal(idb.getOpenCount(), 5);
  assert.equal(await backend.getNote("cls-1"), null);

  // 5. Persistent InvalidStateError across both attempts stops after one retry and marks unavailable.
  idb.handles[4].simulateAbnormalClose({ emitOnClose: false });
  idb.setCloseNewlyOpenedCount(1);
  assert.equal(await journal.saveNoteDraft("cls-1", "fails", 3, "w-3"), false);
  assert.equal(idb.getOpenCount(), 6);
  assert.equal(journal.getStorageState(), "unavailable");
});

test("createIndexedDbBackend closes leaked handles on late onsuccess after onblocked/onerror and propagates non-closed errors without retry", async () => {
  const idb = createFakeJournalIndexedDB();
  const backend = createIndexedDbBackend(idb.factory);

  // 1. onblocked followed by late onsuccess closes the leaked handle and allows recovery.
  idb.setNextOpenMode("blocked-then-late-success");
  await assert.rejects(() => backend.getNote("cls-1"), /blocked/i);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(idb.handles[0].closeCalls, 1);
  assert.equal(idb.handles[0].isClosed, true);

  // 2. onerror followed by late onsuccess also closes the leaked handle.
  idb.setNextOpenMode("error-then-late-success");
  await assert.rejects(() => backend.getNote("cls-1"), /open failed/i);
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(idb.handles[1].closeCalls, 1);
  assert.equal(idb.handles[1].isClosed, true);

  // 3. Subsequent open succeeds cleanly.
  await backend.putNote({
    classroomId: "cls-1",
    draft: "recovered",
    baseRevision: 1,
    updatedAt: 300,
  });
  assert.equal(idb.getOpenCount(), 3);
  assert.equal((await backend.getNote("cls-1"))?.draft, "recovered");

  // 4. Non-closed error (QuotaExceededError) propagates immediately without reopening.
  const quotaError = Object.assign(new Error("Storage quota exceeded"), {
    name: "QuotaExceededError",
    code: 22,
  });
  idb.setNextTransactionError(quotaError);
  await assert.rejects(
    () =>
      backend.putNote({
        classroomId: "cls-1",
        draft: "too big",
        baseRevision: 1,
        updatedAt: 400,
      }),
    (err) => err === quotaError,
  );
  assert.equal(idb.getOpenCount(), 3);
  assert.equal(idb.handles[2].closeCalls, 0);
});


