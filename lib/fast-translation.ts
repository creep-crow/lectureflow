import type { Segment } from "./classroom-types";
import { parseRetryAfterMs } from "./retry-after";
import {
  checkTranslationFidelity,
  joinEnglishFragments,
  validateGroups,
  type Fragment,
  type TranslationGroup,
} from "./semantic-translation";

export type CompletedTranslation = { english: string; chinese: string };
export type DraftContext = {
  completed: CompletedTranslation[];
  lookback: string[];
};
export type TranslationSnapshot = Pick<
  Segment,
  "id" | "english" | "chinese" | "translation_group"
> & {
  speaker?: string | null;
};
export type RefinementWindow = {
  fragments: Fragment[];
  expected: TranslationSnapshot[];
  drafts: { id: string; ids: string[]; translation: string }[];
  context: CompletedTranslation[];
};

function normalizeSnapshotSpeaker(speaker?: string | null): string | null {
  const trimmed = speaker?.trim();
  return trimmed ? trimmed : null;
}

function sameGroup(a?: string[], b?: string[]) {
  const left = a || [];
  const right = b || [];
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

function findAnchorIndex(
  rows: Segment[],
  index: number,
  rejectedDrafts?: ReadonlyMap<string, string>,
) {
  const row = rows[index];
  if (!row) return -1;
  if (row.chinese.trim()) return index;
  for (let k = index - 1; k >= 0; k--) {
    const candidate = rows[k];
    if (!candidate.chinese.trim()) continue;
    const ids = candidate.translation_group;
    if (ids?.length && ids[0] === candidate.id && ids.includes(row.id))
      return k;
    break;
  }
  return rejectedDrafts?.has(row.id) ? index : -1;
}

function previousDisplayUnit(rows: Segment[], targetId: string) {
  let targetIndex = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === targetId) {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex <= 0) return undefined;
  const anchorIndex = findAnchorIndex(rows, targetIndex);
  const currentStart = anchorIndex >= 0 ? anchorIndex : targetIndex;
  if (currentStart <= 0) return undefined;
  const prevIndex = currentStart - 1;
  const prevAnchor = findAnchorIndex(rows, prevIndex);
  if (prevAnchor < 0) {
    const row = rows[prevIndex];
    return {
      english: row.english,
      chinese: row.chinese,
      ids: [row.id],
      manuallyEdited: Boolean(row.manually_edited),
    };
  }
  const anchor = rows[prevAnchor];
  const ids = anchor.translation_group?.length
    ? anchor.translation_group
    : [anchor.id];
  const byId = new Map<string, Segment>();
  for (let i = prevAnchor; i <= prevIndex; i++) {
    byId.set(rows[i].id, rows[i]);
  }
  const english =
    ids[0] === anchor.id && ids.every((id) => byId.has(id))
      ? joinEnglishFragments(ids.map((id) => byId.get(id)!.english))
      : anchor.english;
  const manuallyEdited =
    Boolean(anchor.manually_edited) ||
    ids.some((id) => Boolean(byId.get(id)?.manually_edited));
  return {
    english,
    chinese: anchor.chinese,
    ids,
    manuallyEdited,
  };
}

function isAlreadyRefinedInRows(rows: Segment[], targetId: string): boolean {
  let targetIndex = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === targetId) {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex < 0) return false;
  const target = rows[targetIndex];
  if (target.translation_group?.length && target.chinese.trim()) return true;
  for (let k = targetIndex - 1; k >= 0; k--) {
    const candidate = rows[k];
    if (!candidate.chinese.trim()) continue;
    const ids = candidate.translation_group;
    return Boolean(
      ids?.length && ids[0] === candidate.id && ids.includes(targetId),
    );
  }
  return false;
}

function nextDisplayUnit(rows: Segment[], targetId: string) {
  let targetIndex = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === targetId) {
      targetIndex = i;
      break;
    }
  }
  if (targetIndex < 0) return undefined;
  let nextIndex = targetIndex + 1;
  const anchorIndex = findAnchorIndex(rows, targetIndex);
  if (anchorIndex >= 0) {
    const anchor = rows[anchorIndex];
    const ids = anchor.translation_group;
    if (ids?.length && ids[0] === anchor.id) {
      const covered = new Set(ids);
      while (nextIndex < rows.length && covered.has(rows[nextIndex].id)) {
        nextIndex++;
      }
    }
  }
  if (nextIndex >= rows.length) return undefined;
  const nextRow = rows[nextIndex];
  if (!nextRow.chinese) return undefined;
  const ids =
    nextRow.translation_group?.length &&
    nextRow.translation_group[0] === nextRow.id
      ? nextRow.translation_group
      : [nextRow.id];
  let manuallyEdited = Boolean(nextRow.manually_edited);
  if (!manuallyEdited && ids.length > 1) {
    const covered = new Set(ids);
    const scanEnd = Math.min(rows.length, nextIndex + 20);
    for (let i = nextIndex; i < scanEnd; i++) {
      if (covered.has(rows[i].id) && rows[i].manually_edited) {
        manuallyEdited = true;
        break;
      }
    }
  }
  return {
    chinese: nextRow.chinese,
    ids,
    manuallyEdited,
  };
}

function collectRefinementSlice(
  rows: Segment[],
  startAnchorIndex: number,
  dirty: Set<string>,
  rejectedDrafts?: ReadonlyMap<string, string>,
  failedRefines?: ReadonlySet<string>,
  pinnedEdited?: ReadonlySet<string>,
) {
  const sliceEnd = Math.min(rows.length, startAnchorIndex + 20);
  const byId = new Map<string, Segment>();
  for (let i = startAnchorIndex; i < sliceEnd; i++) {
    byId.set(rows[i].id, rows[i]);
  }
  const covered = new Set<string>();
  const selected: Segment[] = [];
  let englishSize = 0;
  let chineseSize = 0;
  let hasDirty = false;
  const sliceSpeaker = rows[startAnchorIndex]?.speaker ?? "";
  for (let pos = startAnchorIndex; pos < rows.length; ) {
    const unit = rows[pos];
    if (covered.has(unit.id)) {
      pos++;
      continue;
    }
    if (selected.length > 0 && (unit.speaker ?? "") !== sliceSpeaker) break;
    if (
      failedRefines?.has(unit.id) ||
      pinnedEdited?.has(unit.id) ||
      unit.manually_edited
    )
      break;
    const unitChinese = unit.chinese.trim()
      ? unit.chinese
      : rejectedDrafts?.get(unit.id) || "";
    if (!unitChinese) break;
    const ids = unit.translation_group?.length
      ? unit.translation_group
      : [unit.id];
    if (
      ids.some(
        (id) =>
          failedRefines?.has(id) ||
          pinnedEdited?.has(id) ||
          byId.get(id)?.manually_edited,
      )
    )
      break;
    if (selected.length + ids.length > 20) break;
    const sources: Segment[] = [];
    let nextEnglishSize = 0;
    let nextChineseSize = 0;
    let unitHasDirty = false;
    let complete = true;
    const isMergedAnchor =
      Boolean(unit.chinese.trim()) && ids.length > 1 && ids[0] === unit.id;
    for (const id of ids) {
      const src = byId.get(id);
      if (!src) {
        complete = false;
        break;
      }
      sources.push(src);
      nextEnglishSize += src.english.length;
      const isCoveredMember = isMergedAnchor && src.id !== unit.id;
      const srcChinese = src.chinese.trim()
        ? src.chinese
        : isCoveredMember
          ? ""
          : rejectedDrafts?.get(src.id) || "";
      nextChineseSize += srcChinese.length;
      if (dirty.has(src.id)) unitHasDirty = true;
    }
    if (!complete) break;
    if (
      !unitHasDirty &&
      (unit.translation_group?.length || isStandaloneSentence(unit.english))
    )
      break;
    if (
      englishSize + nextEnglishSize > 12000 ||
      chineseSize + nextChineseSize > 32000
    )
      break;
    for (const src of sources) selected.push(src);
    englishSize += nextEnglishSize;
    chineseSize += nextChineseSize;
    hasDirty = hasDirty || unitHasDirty;
    if (ids[0] === unit.id && ids.length > 1) {
      for (let k = 1; k < ids.length; k++) covered.add(ids[k]);
    }
    pos++;
    if (hasDirty && selected.length >= 12) break;
  }
  return { selected, hasDirty };
}

/** Only completed nearby translations are sent; never notes, credentials or another classroom. */
export function completedContext(rows: Segment[], beforeId: string) {
  let before = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === beforeId) {
      before = i;
      break;
    }
  }
  if (before <= 0) return [];
  const visited = new Map<string, Segment>();
  const result: CompletedTranslation[] = [];
  let size = 0;
  for (let i = before - 1; i >= 0; i--) {
    const row = rows[i];
    visited.set(row.id, row);
    if (!row.chinese) continue;
    const ids = row.translation_group;
    const english =
      ids?.length && ids[0] === row.id && ids.every((id) => visited.has(id))
        ? joinEnglishFragments(ids.map((id) => visited.get(id)!.english))
        : row.english;
    const item = { english, chinese: row.chinese };
    const length = JSON.stringify(item).length;
    if (size + length > 11000 || result.length === 8) break;
    result.push(item);
    size += length;
    if (result.length === 8) break;
  }
  return result.reverse();
}

// Kept in sync with RETRANSLATE_CONTEXT_BUDGET in lib/segment-edit.ts (server cap: 12000).
export const DRAFT_CONTEXT_BUDGET = 11000;

/** Collect recent completed bilingual pairs and in-flight English lookback in source order within a shared budget. */
export function draftContext(
  rows: Segment[],
  beforeId: string,
  glossary?: string,
): DraftContext {
  let before = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === beforeId) {
      before = i;
      break;
    }
  }
  if (before <= 0) return { completed: [], lookback: [] };
  const trimmedGlossary = glossary?.trim() || "";
  const glossarySize = trimmedGlossary
    ? JSON.stringify(trimmedGlossary).length
    : 0;
  const budget = Math.max(0, DRAFT_CONTEXT_BUDGET - glossarySize);
  const visited = new Map<string, Segment>();
  const covered = new Set<string>();
  const completed: CompletedTranslation[] = [];
  const lookback: string[] = [];
  let checkedDownTo = before;
  let size = 4; // Reserve brackets for JSON.stringify(completed) + JSON.stringify(lookback).
  for (let i = before - 1; i >= 0; i--) {
    const row = rows[i];
    visited.set(row.id, row);
    if (!row.chinese) {
      if (i < checkedDownTo) {
        let k = i - 1;
        while (k >= 0 && !rows[k].chinese) k--;
        if (k >= 0) {
          const ids = rows[k].translation_group;
          if (ids?.length && ids[0] === rows[k].id) {
            for (const id of ids) covered.add(id);
          }
        }
        checkedDownTo = k;
      }
      if (covered.has(row.id)) continue;
      const english = row.english.trim();
      if (!english) continue;
      const length = JSON.stringify(english).length + 1;
      if (size + length > budget || completed.length + lookback.length === 8)
        break;
      lookback.push(english);
      size += length;
      if (completed.length + lookback.length === 8) break;
      continue;
    }
    const ids = row.translation_group;
    const english =
      ids?.length && ids[0] === row.id && ids.every((id) => visited.has(id))
        ? joinEnglishFragments(ids.map((id) => visited.get(id)!.english))
        : row.english;
    const item = { english, chinese: row.chinese };
    const length = JSON.stringify(item).length + 1;
    if (size + length > budget || completed.length + lookback.length === 8)
      break;
    completed.push(item);
    size += length;
    if (completed.length + lookback.length === 8) break;
  }
  return { completed: completed.reverse(), lookback: lookback.reverse() };
}

const TRAILING_ABBREVIATION =
  /(?:^|\s)(?:e\.g|i\.e|vs|etc|dr|mr|mrs|ms|prof|fig|eq|eqs|thm|sec|ch|no|vol|pp|st|jr|sr|inc|ltd|al)\.$/i;

/** Returns true when a unit ends cleanly as a complete sentence rather than an unfinished tail. */
export function hasCompleteSentenceEnding(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  if (/(?:\.\.\.|…)\s*$/.test(trimmed)) return false;
  if (TRAILING_ABBREVIATION.test(trimmed)) return false;
  return /[.!?。！？]["')\]”’）]*$/.test(trimmed);
}

/** Returns true when a single fragment already forms a complete standalone sentence. */
export function isStandaloneSentence(text: string): boolean {
  const trimmed = text.trim();
  if (!hasCompleteSentenceEnding(trimmed)) return false;
  if (!/\s/.test(trimmed)) return false;
  if (/^[a-z,;:—–-]/.test(trimmed)) return false;
  if (/^\.{2,}|^…/.test(trimmed)) return false;
  return true;
}

/** Refine dirty units only; keep already-refined preceding units in read-only context. */
export function refinementWindow(
  rows: Segment[],
  dirty: Set<string>,
  rejectedDrafts?: ReadonlyMap<string, string>,
  failedRefines?: ReadonlySet<string>,
  pinnedEdited?: ReadonlySet<string>,
): RefinementWindow | undefined {
  if (!dirty.size || !rows.length) return;
  const dirtyIndices: number[] = [];
  for (let i = rows.length - 1; i >= 0 && dirtyIndices.length < dirty.size; i--) {
    const row = rows[i];
    const id = row.id;
    if (
      dirty.has(id) &&
      !failedRefines?.has(id) &&
      !pinnedEdited?.has(id) &&
      !row.manually_edited
    )
      dirtyIndices.push(i);
  }
  if (!dirtyIndices.length) return;
  dirtyIndices.reverse();
  let lastAnchorIndex = -1;
  for (const idx of dirtyIndices) {
    const anchor = findAnchorIndex(rows, idx, rejectedDrafts);
    if (anchor < 0 || anchor === lastAnchorIndex) continue;
    lastAnchorIndex = anchor;
    const anchorRow = rows[anchor];
    const anchorIds = anchorRow.translation_group?.length
      ? anchorRow.translation_group
      : [anchorRow.id];
    if (
      anchorRow.manually_edited ||
      anchorIds.some((id) => failedRefines?.has(id) || pinnedEdited?.has(id))
    )
      continue;
    const { selected, hasDirty } = collectRefinementSlice(
      rows,
      anchor,
      dirty,
      rejectedDrafts,
      failedRefines,
      pinnedEdited,
    );
    if (!selected.length || !hasDirty) continue;
    const coveredMembers = new Set<string>();
    for (const r of selected) {
      if (
        r.chinese.trim() &&
        r.translation_group?.length &&
        r.translation_group[0] === r.id
      ) {
        for (let k = 1; k < r.translation_group.length; k++) {
          coveredMembers.add(r.translation_group[k]);
        }
      }
    }
    return {
      fragments: selected.map((r) => ({
        id: r.id,
        text: r.english,
        ...(r.speaker ? { speaker: r.speaker } : {}),
      })),
      expected: selected.map((r) => ({
        id: r.id,
        english: r.english,
        chinese: r.chinese,
        translation_group: r.translation_group || [],
        speaker: normalizeSnapshotSpeaker(r.speaker),
      })),
      drafts: selected
        .filter((r) =>
          Boolean(
            r.chinese.trim() ||
              (!coveredMembers.has(r.id) && rejectedDrafts?.has(r.id)),
          ),
        )
        .map((r) => ({
          id: r.id,
          ids: r.translation_group?.length ? r.translation_group : [r.id],
          translation: r.chinese.trim()
            ? r.chinese
            : rejectedDrafts!.get(r.id)!,
        })),
      context: completedContext(rows, selected[0].id),
    };
  }
  return;
}
export function snapshotMatches(
  rows: Segment[],
  expected: TranslationSnapshot[],
) {
  if (!expected.length) return true;
  const needed = new Set(expected.map((prior) => prior.id));
  const byId = new Map<string, Segment>();
  for (let i = rows.length - 1; i >= 0 && byId.size < needed.size; i--) {
    const row = rows[i];
    if (needed.has(row.id) && !byId.has(row.id)) byId.set(row.id, row);
  }
  if (byId.size < needed.size) return false;
  return expected.every((prior) => {
    const row = byId.get(prior.id);
    return (
      !!row &&
      !row.manually_edited &&
      row.english === prior.english &&
      row.chinese === prior.chinese &&
      sameGroup(row.translation_group, prior.translation_group) &&
      (prior.speaker === undefined ||
        normalizeSnapshotSpeaker(row.speaker) ===
          normalizeSnapshotSpeaker(prior.speaker))
    );
  });
}

function snapshotBarrierChanged(
  rows: Segment[],
  expected: TranslationSnapshot[],
): boolean {
  if (!expected.length) return false;
  const needed = new Set(expected.map((prior) => prior.id));
  const byId = new Map<string, Segment>();
  for (let i = rows.length - 1; i >= 0 && byId.size < needed.size; i--) {
    const row = rows[i];
    if (needed.has(row.id) && !byId.has(row.id)) byId.set(row.id, row);
  }
  return expected.some((prior) => {
    const row = byId.get(prior.id);
    if (!row) return false;
    if (row.manually_edited) return true;
    return (
      prior.speaker !== undefined &&
      normalizeSnapshotSpeaker(row.speaker) !==
        normalizeSnapshotSpeaker(prior.speaker)
    );
  });
}
export function applyRefinement(
  rows: Segment[],
  expected: TranslationSnapshot[],
  groups: TranslationGroup[],
) {
  if (!snapshotMatches(rows, expected)) return rows;
  validateGroups(
    expected.map((r) => ({ id: r.id, text: "" })),
    groups,
    true,
  );
  const affected = new Set(expected.map((r) => r.id));
  const anchors = new Map(groups.map((g) => [g.ids[0], g]));
  return rows.map((row) => {
    if (!affected.has(row.id)) return row;
    const group = anchors.get(row.id);
    return {
      ...row,
      chinese: group?.translation || "",
      translation_group: group?.ids || [],
      translationError: false,
      refinementError: false,
    };
  });
}

export type DraftTranslationResult =
  | string
  | { translation: string; fidelityPassed?: boolean };

type Callbacks = {
  concurrency: () => number;
  snapshot: () => Segment[];
  glossary?: () => string | undefined;
  translate: (
    fragment: Fragment,
    context: CompletedTranslation[],
    lookback: string[],
    glossary?: string,
  ) => Promise<DraftTranslationResult>;
  refine: (window: RefinementWindow) => Promise<TranslationGroup[]>;
  onDraft: (fragment: Fragment, translation: string) => void;
  onRefined: (
    window: RefinementWindow,
    groups: TranslationGroup[],
  ) => Promise<boolean>;
  onPending: (drafts: number, refining: boolean) => void;
  onError: (message: string, ids: string[], stage: "draft" | "refine") => void;
};

export type FastTranslatorTiming = {
  debounce: number;
  maxWait: number;
  recoveryBaseMs?: number;
  recoveryMaxMs?: number;
  maxAutoRetries?: number;
  finishDrainBudgetMs?: number;
  now?: () => number;
};

type PendingItem = {
  fragment: Fragment;
  state: "queued" | "active" | "retrying" | "failed";
  retries: number;
  retryAt: number;
  attempt: number;
  recovering: boolean;
  task?: Promise<void>;
  lastError?: string;
};

function isRetryableDraftError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { status?: unknown; retryable?: unknown };
  if (typeof record.retryable === "boolean") return record.retryable;
  if (typeof record.status === "number") {
    return record.status === 0 || record.status === 429 || record.status >= 500;
  }
  return false;
}

/** Dispatch primary translation immediately. Polish only after drafts are visible. */
const MAX_STALLED_REFINES = 3;

export class FastTranslator {
  private pending = new Map<string, PendingItem>();
  private tasks = new Set<Promise<void>>();
  private dirty = new Map<string, number>();
  private rejectedDrafts = new Map<string, string>();
  private dirtySeq = 0;
  private refineTask?: Promise<boolean>;
  private refiningIds = new Set<string>();
  private invalidatedDuringRefine = new Set<string>();
  private pinnedEdited = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private recoveryTimer?: ReturnType<typeof setTimeout>;
  private recoveryAt = 0;
  private recoveryWaiters = new Set<() => void>();
  private dirtySince = 0;
  private failedRefines = new Set<string>();
  private stalledRefines = 0;
  private disposed = false;
  private finishing?: Promise<void>;
  private finishDeadline?: number;
  private finishGeneration = 0;
  private readonly recoveryBaseMs: number;
  private readonly recoveryMaxMs: number;
  private readonly maxAutoRetries: number;
  private readonly finishDrainBudgetMs: number;
  private readonly now: () => number;
  constructor(
    private callbacks: Callbacks,
    private timing: FastTranslatorTiming = { debounce: 1500, maxWait: 6000 },
  ) {
    this.recoveryBaseMs = Math.max(0, timing.recoveryBaseMs ?? 2_000);
    this.recoveryMaxMs = Math.max(
      this.recoveryBaseMs,
      timing.recoveryMaxMs ?? 30_000,
    );
    this.maxAutoRetries = Math.max(0, Math.floor(timing.maxAutoRetries ?? 4));
    this.finishDrainBudgetMs = Math.max(
      0,
      timing.finishDrainBudgetMs ?? 15_000,
    );
    this.now = timing.now ?? (() => Date.now());
  }
  has(id: string) {
    return this.pending.has(id);
  }
  isPinned(id: string) {
    return this.pinnedEdited.has(id);
  }
  unpin(ids: readonly string[]) {
    if (this.disposed || !ids.length) return;
    let changed = false;
    for (const id of ids) {
      if (this.pinnedEdited.delete(id)) changed = true;
    }
    if (!changed) return;
    this.scheduleRefinement();
    this.notify();
  }
  getRefiningIds(): ReadonlySet<string> {
    return new Set(this.refiningIds);
  }
  hasInvalidatedDuringRefine(ids: readonly string[]): boolean {
    return ids.some((id) => this.invalidatedDuringRefine.has(id));
  }
  invalidateSpeakers(ids: readonly string[]): void {
    if (this.disposed || !ids.length) return;
    let affectedActiveRefine = false;
    if (this.refineTask) {
      for (const id of ids) {
        this.invalidatedDuringRefine.add(id);
        if (this.refiningIds.has(id)) {
          affectedActiveRefine = true;
        }
      }
    }
    if (affectedActiveRefine) {
      this.stalledRefines = 0;
    }
  }
  invalidate(ids: readonly string[]): string[] {
    if (this.disposed || !ids.length) return [];
    let changed = false;
    const cancelledDraftIds: string[] = [];
    for (const id of ids) {
      this.pinnedEdited.add(id);
      if (this.refineTask) {
        this.invalidatedDuringRefine.add(id);
      }
      let cancelledDraft = false;
      const item = this.pending.get(id);
      if (item) {
        if (item.state !== "failed") {
          cancelledDraft = true;
        }
        item.attempt++;
        if (item.task) {
          this.tasks.delete(item.task);
          item.task = undefined;
        }
        this.pending.delete(id);
        changed = true;
      }
      if (this.dirty.delete(id)) changed = true;
      if (this.rejectedDrafts.delete(id)) {
        cancelledDraft = true;
        changed = true;
      }
      if (this.failedRefines.delete(id)) changed = true;
      if (cancelledDraft) {
        cancelledDraftIds.push(id);
      }
    }
    if (!changed) return cancelledDraftIds;
    if (!this.hasActiveDirty()) {
      this.dirtySince = 0;
    }
    if (!this.hasRecoveringItems()) {
      this.finishDeadline = undefined;
    }
    this.scheduleRecovery();
    this.wakeRecoveryWaiters();
    this.pump();
    this.scheduleRefinement();
    this.notify();
    return cancelledDraftIds;
  }
  append(fragment: Fragment) {
    if (this.disposed || this.has(fragment.id)) return;
    this.resume();
    this.rejectedDrafts.delete(fragment.id);
    this.dirty.delete(fragment.id);
    this.failedRefines.delete(fragment.id);
    this.pinnedEdited.delete(fragment.id);
    this.pending.set(fragment.id, {
      fragment,
      state: "queued",
      retries: 0,
      retryAt: 0,
      attempt: 0,
      recovering: false,
    });
    this.pump();
    if (this.hasActiveDirty()) this.scheduleRefinement();
  }
  private markDirty(id: string) {
    this.dirty.set(id, ++this.dirtySeq);
  }
  private hasActiveDirty() {
    if (!this.dirty.size) return false;
    let candidateCount = 0;
    let singleCandidateId: string | undefined;
    for (const id of this.dirty.keys()) {
      if (!this.failedRefines.has(id) && !this.pinnedEdited.has(id)) {
        candidateCount++;
        singleCandidateId = id;
      }
    }
    if (!candidateCount) return false;
    const rows = this.callbacks.snapshot();
    if (candidateCount === 1) {
      for (let i = rows.length - 1; i >= 0; i--) {
        if (rows[i].id === singleCandidateId) {
          return !rows[i].manually_edited;
        }
      }
      return true;
    }
    let seenEdited: Set<string> | undefined;
    for (let i = rows.length - 1; i >= 0; i--) {
      const row = rows[i];
      if (
        !this.dirty.has(row.id) ||
        this.failedRefines.has(row.id) ||
        this.pinnedEdited.has(row.id) ||
        seenEdited?.has(row.id)
      ) {
        continue;
      }
      if (!row.manually_edited) return true;
      seenEdited ??= new Set<string>();
      seenEdited.add(row.id);
      if (seenEdited.size >= candidateCount) return false;
    }
    return (seenEdited?.size ?? 0) < candidateCount;
  }
  private activeDirtySet() {
    const active = new Set<string>();
    if (!this.dirty.size) return active;
    for (const id of this.dirty.keys()) {
      if (!this.failedRefines.has(id) && !this.pinnedEdited.has(id))
        active.add(id);
    }
    if (!active.size) return active;
    const rows = this.callbacks.snapshot();
    let remaining = active.size;
    for (let i = rows.length - 1; i >= 0 && remaining > 0; i--) {
      const row = rows[i];
      if (active.has(row.id)) {
        remaining--;
        if (row.manually_edited) {
          active.delete(row.id);
        }
      }
    }
    return active;
  }
  private quarantineFailedRefine(
    ids: string[],
    dirtyVersions: ReadonlyMap<string, number>,
  ) {
    for (const id of ids) {
      if (this.dirty.get(id) === dirtyVersions.get(id)) {
        this.failedRefines.add(id);
      }
    }
    this.dirtySince = this.hasActiveDirty() ? this.now() : 0;
  }
  private resolveRetryIds(ids: string[]) {
    const clearFailed = new Set<string>();
    const toMarkDirty = new Set<string>();
    const rows = this.callbacks.snapshot();
    if (!rows.length) {
      for (const id of ids) {
        clearFailed.add(id);
        toMarkDirty.add(id);
      }
      return { clearFailed, toMarkDirty };
    }
    const indexById = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      indexById.set(rows[i].id, i);
    }
    for (const id of ids) {
      const idx = indexById.get(id);
      if (idx === undefined) {
        clearFailed.add(id);
        toMarkDirty.add(id);
        continue;
      }
      if (rows[idx].manually_edited) continue;
      const anchorIdx = findAnchorIndex(rows, idx, this.rejectedDrafts);
      if (anchorIdx < 0) {
        clearFailed.add(id);
        toMarkDirty.add(id);
        continue;
      }
      const anchor = rows[anchorIdx];
      const groupIds = anchor.translation_group?.length
        ? anchor.translation_group
        : [anchor.id];
      const groupHasManuallyEdited =
        Boolean(anchor.manually_edited) ||
        groupIds.some((memberId) => {
          const memberIdx = indexById.get(memberId);
          return (
            memberIdx !== undefined && Boolean(rows[memberIdx].manually_edited)
          );
        });
      if (groupHasManuallyEdited) continue;
      clearFailed.add(id);
      toMarkDirty.add(id);
      for (const memberId of groupIds) {
        clearFailed.add(memberId);
        if (indexById.has(memberId)) {
          toMarkDirty.add(memberId);
        }
      }
    }
    return { clearFailed, toMarkDirty };
  }
  private notify() {
    if (this.disposed) return;
    this.callbacks.onPending(
      [...this.pending.values()].filter((r) => r.state !== "failed").length,
      !!this.refineTask || this.hasActiveDirty(),
    );
  }
  private clearRecoveryTimer() {
    if (this.recoveryTimer !== undefined) {
      clearTimeout(this.recoveryTimer);
      this.recoveryTimer = undefined;
      this.recoveryAt = 0;
    }
  }
  private wakeRecoveryWaiters() {
    if (!this.recoveryWaiters.size) return;
    const waiters = [...this.recoveryWaiters];
    this.recoveryWaiters.clear();
    for (const resolve of waiters) resolve();
  }
  private computeRetryAt(error: unknown, retries: number): number {
    const currentTime = this.now();
    if (error && typeof error === "object") {
      const record = error as { retryAt?: unknown };
      if (
        typeof record.retryAt === "number" &&
        Number.isFinite(record.retryAt)
      ) {
        return Math.min(
          currentTime + this.recoveryMaxMs,
          Math.max(currentTime, record.retryAt),
        );
      }
    }
    const retryAfterMs = parseRetryAfterMs(error, currentTime);
    if (retryAfterMs !== undefined) {
      return currentTime + Math.min(this.recoveryMaxMs, Math.max(0, retryAfterMs));
    }
    const delay = Math.min(
      this.recoveryMaxMs,
      this.recoveryBaseMs * 2 ** Math.max(0, retries - 1),
    );
    return currentTime + delay;
  }
  private scheduleRecovery() {
    if (this.disposed) {
      this.clearRecoveryTimer();
      return;
    }
    let earliest = Infinity;
    for (const item of this.pending.values()) {
      if (item.state === "retrying" && item.retryAt < earliest) {
        earliest = item.retryAt;
      }
    }
    if (earliest === Infinity) {
      this.clearRecoveryTimer();
      return;
    }
    if (this.recoveryTimer !== undefined && this.recoveryAt <= earliest) {
      return;
    }
    this.clearRecoveryTimer();
    const delay = Math.max(0, earliest - this.now());
    this.recoveryAt = earliest;
    this.recoveryTimer = setTimeout(() => {
      this.recoveryTimer = undefined;
      this.recoveryAt = 0;
      this.flushRecovery();
    }, delay);
  }
  private flushRecovery() {
    if (this.disposed) return;
    const currentTime = this.now();
    if (this.finishDeadline !== undefined && currentTime >= this.finishDeadline) {
      this.wakeRecoveryWaiters();
      return;
    }
    let requeued = false;
    for (const item of this.pending.values()) {
      if (item.state === "retrying" && item.retryAt <= currentTime) {
        item.state = "queued";
        requeued = true;
      }
    }
    this.wakeRecoveryWaiters();
    if (requeued) {
      this.pump();
    }
    this.scheduleRecovery();
  }
  private hasQueuedItems() {
    for (const item of this.pending.values()) {
      if (item.state === "queued") return true;
    }
    return false;
  }
  private isRecoveringItem(item: PendingItem) {
    return (
      item.state !== "failed" &&
      (item.recovering || item.state === "retrying" || item.retries > 0)
    );
  }
  private hasRecoveringItems() {
    for (const item of this.pending.values()) {
      if (this.isRecoveringItem(item)) {
        return true;
      }
    }
    return false;
  }
  private waitForTasks(): Promise<void> {
    const pendingTasks = [...this.tasks];
    if (!pendingTasks.length) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        this.recoveryWaiters.delete(onWake);
        resolve();
      };
      const onWake = () => {
        if (
          this.disposed ||
          !this.finishing ||
          this.hasRecoveringItems() ||
          this.tasks.size === 0
        )
          done();
      };
      this.recoveryWaiters.add(onWake);
      Promise.all(pendingTasks).then(done, done);
    });
  }
  private waitForAnyTaskUntil(deadline: number): Promise<"settled" | "timeout"> {
    const pendingTasks = [...this.tasks];
    if (!pendingTasks.length) return Promise.resolve("settled");
    const remaining = deadline - this.now();
    if (remaining <= 0) return Promise.resolve("timeout");
    return new Promise((resolve) => {
      let settled = false;
      const done = (outcome: "settled" | "timeout") => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.recoveryWaiters.delete(onWake);
        resolve(outcome);
      };
      const onWake = () => {
        if (this.disposed || !this.finishing || !this.hasRecoveringItems())
          done("settled");
      };
      this.recoveryWaiters.add(onWake);
      const timer = setTimeout(() => done("timeout"), remaining);
      Promise.race(pendingTasks).then(
        () => done("settled"),
        () => done("settled"),
      );
    });
  }
  private waitForRecoveryStep(targetAt: number): Promise<void> {
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(guardTimer);
        this.recoveryWaiters.delete(done);
        resolve();
      };
      this.recoveryWaiters.add(done);
      const delay = Math.max(0, targetAt - this.now());
      const guardTimer = setTimeout(done, delay);
    });
  }
  private pump() {
    if (this.disposed) return;
    const limit = Math.max(1, Math.min(6, this.callbacks.concurrency()));
    for (const item of this.pending.values()) {
      if (this.tasks.size >= limit) break;
      if (item.state !== "queued") continue;
      item.state = "active";
      const attempt = ++item.attempt;
      const glossary = this.callbacks.glossary?.();
      const { completed, lookback } = draftContext(
        this.callbacks.snapshot(),
        item.fragment.id,
        glossary,
      );
      // Invocation precedes any segmentation timer, including for unfinished clauses.
      const request = this.callbacks.translate(
        item.fragment,
        completed,
        lookback,
        glossary,
      );
      const isStale = () =>
        this.disposed ||
        this.pending.get(item.fragment.id) !== item ||
        item.attempt !== attempt;
      const task = (async () => {
        try {
          const rawResult = await request;
          if (isStale()) return;
          const translation =
            typeof rawResult === "string" ? rawResult : rawResult.translation;
          const reportedFidelityFailed =
            typeof rawResult !== "string" && rawResult.fidelityPassed === false;
          if (!translation.trim() || translation.length > 16000)
            throw new Error("初译内容为空或过长。");
          const standalone = isStandaloneSentence(item.fragment.text);
          const draftFidelityFailed =
            reportedFidelityFailed ||
            (standalone &&
              typeof rawResult === "string" &&
              checkTranslationFidelity(
                [item.fragment],
                [{ ids: [item.fragment.id], translation }],
              ).some((issue) => issue.code !== "untranslated_passthrough"));
          const preDraftRows = this.callbacks.snapshot();
          if (isAlreadyRefinedInRows(preDraftRows, item.fragment.id)) {
            this.pending.delete(item.fragment.id);
            this.rejectedDrafts.delete(item.fragment.id);
            return;
          }
          for (let i = preDraftRows.length - 1; i >= 0; i--) {
            if (preDraftRows[i].id === item.fragment.id) {
              if (
                preDraftRows[i].manually_edited &&
                preDraftRows[i].chinese.trim()
              ) {
                this.pending.delete(item.fragment.id);
                this.rejectedDrafts.delete(item.fragment.id);
                return;
              }
              break;
            }
          }
          if (draftFidelityFailed) {
            // Withhold fidelity-rejected drafts from normal saves, UI display, and exports
            // until /api/translate/segments produces a validated translation.
            this.rejectedDrafts.set(item.fragment.id, translation);
          } else {
            this.rejectedDrafts.delete(item.fragment.id);
            this.callbacks.onDraft(item.fragment, translation);
          }
          this.pending.delete(item.fragment.id);
          const rows = this.callbacks.snapshot();
          if (isAlreadyRefinedInRows(rows, item.fragment.id)) {
            this.rejectedDrafts.delete(item.fragment.id);
            return;
          }
          let currentManuallyEdited = false;
          for (let i = rows.length - 1; i >= 0; i--) {
            if (rows[i].id === item.fragment.id) {
              currentManuallyEdited = Boolean(rows[i].manually_edited);
              break;
            }
          }
          const prev = previousDisplayUnit(rows, item.fragment.id);
          const prevUnfinished = Boolean(
            prev && !hasCompleteSentenceEnding(prev.english),
          );
          const currentUnfinished = !hasCompleteSentenceEnding(
            item.fragment.text,
          );
          const next = currentUnfinished
            ? nextDisplayUnit(rows, item.fragment.id)
            : undefined;
          let dirtied = false;
          if (prevUnfinished) {
            if (
              prev?.chinese &&
              !prev.manuallyEdited &&
              !prev.ids.some((id) => this.pinnedEdited.has(id))
            ) {
              prev.ids.forEach((id) => this.markDirty(id));
            }
            if (
              !currentManuallyEdited &&
              !this.pinnedEdited.has(item.fragment.id)
            ) {
              this.markDirty(item.fragment.id);
              dirtied = true;
            }
          } else if (currentUnfinished || !standalone || draftFidelityFailed) {
            if (
              !currentManuallyEdited &&
              !this.pinnedEdited.has(item.fragment.id)
            ) {
              this.markDirty(item.fragment.id);
              dirtied = true;
            }
          }
          if (
            next?.chinese &&
            !next.manuallyEdited &&
            !next.ids.some((id) => this.pinnedEdited.has(id))
          ) {
            next.ids.forEach((id) => this.markDirty(id));
            dirtied = true;
          }
          if (dirtied) {
            if (this.hasActiveDirty()) {
              this.dirtySince ||= this.now();
            }
            this.stalledRefines = 0;
          }
        } catch (error) {
          if (isStale()) return;
          const message = error instanceof Error ? error.message : "翻译失败。";
          item.lastError = message;
          const retryable = isRetryableDraftError(error);
          if (retryable && item.retries < this.maxAutoRetries) {
            const nextRetries = item.retries + 1;
            const retryAt = this.computeRetryAt(error, nextRetries);
            if (this.finishing && this.finishDeadline === undefined) {
              this.finishDeadline = this.now() + this.finishDrainBudgetMs;
            }
            if (
              this.finishDeadline === undefined ||
              (this.now() < this.finishDeadline &&
                retryAt <= this.finishDeadline)
            ) {
              item.retries = nextRetries;
              item.retryAt = retryAt;
              item.recovering = true;
              item.state = "retrying";
              this.scheduleRecovery();
              this.wakeRecoveryWaiters();
              return;
            }
          }
          item.state = "failed";
          item.recovering = false;
          this.callbacks.onError(message, [item.fragment.id], "draft");
        }
      })().finally(() => {
        const wasCurrent = item.attempt === attempt;
        if (item.task === task) item.task = undefined;
        this.tasks.delete(task);
        if (!this.hasRecoveringItems()) {
          this.finishDeadline = undefined;
          this.wakeRecoveryWaiters();
        }
        if (!this.disposed && (wasCurrent || this.hasQueuedItems())) {
          this.pump();
          this.scheduleRefinement();
          this.notify();
        }
      });
      item.task = task;
      this.tasks.add(task);
    }
    this.notify();
  }
  private scheduleRefinement() {
    clearTimeout(this.timer);
    this.timer = undefined;
    if (
      this.disposed ||
      this.finishing ||
      this.refineTask ||
      !this.hasActiveDirty()
    )
      return;
    const elapsed = this.now() - this.dirtySince;
    const maxWaitRemaining = this.timing.maxWait - elapsed;
    if (this.tasks.size) {
      if (maxWaitRemaining <= 0) {
        void this.polish();
        return;
      }
      this.timer = setTimeout(() => void this.polish(), maxWaitRemaining);
      return;
    }
    this.timer = setTimeout(
      () => void this.polish(),
      Math.max(0, Math.min(this.timing.debounce, maxWaitRemaining)),
    );
  }
  private polish(): Promise<boolean> {
    if (this.refineTask) return this.refineTask;
    if (this.disposed || !this.hasActiveDirty()) return Promise.resolve(false);
    const window = refinementWindow(
      this.callbacks.snapshot(),
      this.activeDirtySet(),
      this.rejectedDrafts,
      this.failedRefines,
      this.pinnedEdited,
    );
    if (!window) return Promise.resolve(false); // A failed initial translation separates windows.
    const ids = window.fragments.map((f) => f.id);
    const dirtyVersions = new Map<string, number>();
    for (const id of ids) {
      const version = this.dirty.get(id);
      if (version !== undefined) dirtyVersions.set(id, version);
    }
    this.invalidatedDuringRefine.clear();
    this.refiningIds = new Set(ids);
    const task = (async () => {
      try {
        const groups = await this.callbacks.refine(window);
        if (this.disposed) return false;
        if (ids.some((id) => this.invalidatedDuringRefine.has(id))) {
          return false;
        }
        validateGroups(window.fragments, groups, true);
        const latestRows = this.callbacks.snapshot();
        if (!snapshotMatches(latestRows, window.expected)) {
          if (snapshotBarrierChanged(latestRows, window.expected)) {
            this.stalledRefines = 0;
            return false;
          }
          this.handleStalledRefine(ids, dirtyVersions);
          return false;
        }
        const applied = await this.callbacks.onRefined(window, groups);
        if (this.disposed) return false;
        if (ids.some((id) => this.invalidatedDuringRefine.has(id))) {
          return false;
        }
        if (!applied) {
          if (snapshotBarrierChanged(this.callbacks.snapshot(), window.expected)) {
            this.stalledRefines = 0;
            return false;
          }
          this.handleStalledRefine(ids, dirtyVersions);
          return false;
        }
        for (const id of ids) {
          // Safe to clear unconditionally after commit because the committed
          // refinement covers the current expected.english; if a future path
          // force-retranslates identical English and writes a new rejectedDraft
          // while polish() is in flight, version rejectedDrafts like dirty.
          this.rejectedDrafts.delete(id);
          const version = dirtyVersions.get(id);
          if (version !== undefined && this.dirty.get(id) === version) {
            this.dirty.delete(id);
          }
        }
        this.dirtySince = this.hasActiveDirty() ? this.now() : 0;
        this.stalledRefines = 0;
        return true;
      } catch (error) {
        if (this.disposed) return false;
        if (ids.some((id) => this.invalidatedDuringRefine.has(id))) {
          return false;
        }
        this.stalledRefines = 0;
        this.quarantineFailedRefine(ids, dirtyVersions);
        this.reportRefineFailure(
          error instanceof Error ? error.message : "译文整理失败。",
          ids,
        );
        return false;
      }
    })().finally(() => {
      this.invalidatedDuringRefine.clear();
      this.refiningIds.clear();
      this.refineTask = undefined;
      this.scheduleRefinement();
      this.notify();
    });
    this.refineTask = task;
    this.notify();
    return task;
  }
  private reportRefineFailure(message: string, ids: string[]) {
    const rejectedIds = ids.filter((id) => this.rejectedDrafts.has(id));
    const normalIds = ids.filter((id) => !this.rejectedDrafts.has(id));
    if (rejectedIds.length) {
      this.callbacks.onError(message, rejectedIds, "draft");
    }
    if (normalIds.length) {
      this.callbacks.onError(message, normalIds, "refine");
    }
  }
  private handleStalledRefine(
    ids: string[],
    dirtyVersions: ReadonlyMap<string, number>,
  ) {
    if (++this.stalledRefines >= MAX_STALLED_REFINES) {
      this.stalledRefines = 0;
      this.quarantineFailedRefine(ids, dirtyVersions);
      this.reportRefineFailure("译文内容持续变化，暂未应用整理结果。", ids);
    }
  }
  retryRefinement(id: string) {
    this.retryRefinements([id]);
  }
  retryRefinements(ids: string[]) {
    if (this.disposed || !ids.length) return;
    const { clearFailed, toMarkDirty } = this.resolveRetryIds(ids);
    for (const id of clearFailed) {
      this.failedRefines.delete(id);
      this.pinnedEdited.delete(id);
    }
    for (const id of toMarkDirty) {
      this.markDirty(id);
    }
    if (!this.hasActiveDirty()) {
      this.notify();
      return;
    }
    this.dirtySince ||= this.now();
    this.stalledRefines = 0;
    void this.polish();
  }
  resume() {
    if (
      this.disposed ||
      (this.finishing === undefined && this.finishDeadline === undefined)
    ) {
      return;
    }
    this.finishGeneration++;
    this.finishing = undefined;
    this.finishDeadline = undefined;
    this.wakeRecoveryWaiters();
    this.scheduleRecovery();
    this.scheduleRefinement();
    this.notify();
  }
  finish() {
    if (this.finishing) return this.finishing;
    const generation = ++this.finishGeneration;
    clearTimeout(this.timer);
    this.timer = undefined;
    const currentTime = this.now();
    for (const item of this.pending.values()) {
      if (item.state === "failed") {
        item.state = "queued";
        item.retries = 0;
        item.retryAt = 0;
        item.recovering = true;
      } else if (item.state === "retrying" && item.retryAt <= currentTime) {
        item.state = "queued";
      }
    }
    this.finishDeadline = this.hasRecoveringItems()
      ? currentTime + this.finishDrainBudgetMs
      : undefined;
    this.pump();
    this.finishing = (async () => {
      const isCancelled = () =>
        this.disposed || this.finishGeneration !== generation;
      const failRecoveringOnDeadline = () => {
        if (isCancelled()) return;
        this.clearRecoveryTimer();
        const remainingIds: string[] = [];
        let lastMessage = "翻译冷却等待超时，部分译文未能完成。";
        for (const item of this.pending.values()) {
          if (this.isRecoveringItem(item)) {
            item.state = "failed";
            item.recovering = false;
            item.attempt++;
            if (item.task) {
              this.tasks.delete(item.task);
              item.task = undefined;
            }
            remainingIds.push(item.fragment.id);
            if (item.lastError) lastMessage = item.lastError;
          }
        }
        this.finishDeadline = undefined;
        if (remainingIds.length) {
          this.callbacks.onError(lastMessage, remainingIds, "draft");
        }
        if (!this.disposed && this.hasQueuedItems()) {
          this.pump();
        }
        this.notify();
      };
      while (!isCancelled()) {
        if (!this.hasRecoveringItems()) {
          this.finishDeadline = undefined;
        }
        if (this.tasks.size) {
          if (this.hasRecoveringItems()) {
            const deadline = (this.finishDeadline ??=
              this.now() + this.finishDrainBudgetMs);
            const outcome = await this.waitForAnyTaskUntil(deadline);
            if (isCancelled()) break;
            if (outcome === "timeout") {
              failRecoveringOnDeadline();
            }
          } else {
            await this.waitForTasks();
            if (isCancelled()) break;
          }
          continue;
        }
        let hasQueued = false;
        let hasRecoveringQueued = false;
        let earliestRetryAt = Infinity;
        for (const item of this.pending.values()) {
          if (item.state === "queued") {
            hasQueued = true;
            if (this.isRecoveringItem(item)) hasRecoveringQueued = true;
          } else if (
            item.state === "retrying" &&
            item.retryAt < earliestRetryAt
          ) {
            earliestRetryAt = item.retryAt;
          }
        }
        if (hasQueued) {
          if (
            hasRecoveringQueued &&
            this.finishDeadline !== undefined &&
            this.now() >= this.finishDeadline
          ) {
            failRecoveringOnDeadline();
            continue;
          }
          this.pump();
          continue;
        }
        if (earliestRetryAt < Infinity) {
          const deadline = (this.finishDeadline ??=
            this.now() + this.finishDrainBudgetMs);
          const now = this.now();
          if (earliestRetryAt > deadline || now >= deadline) {
            failRecoveringOnDeadline();
            continue;
          }
          this.scheduleRecovery();
          await this.waitForRecoveryStep(Math.min(earliestRetryAt, deadline));
          if (isCancelled()) break;
          this.flushRecovery();
          continue;
        }
        break;
      }
      if (isCancelled()) return;
      await this.refineTask;
      // Failed initial translations and failed polishing are retried explicitly.
      while (this.hasActiveDirty() && !isCancelled()) {
        if (
          !refinementWindow(
            this.callbacks.snapshot(),
            this.activeDirtySet(),
            this.rejectedDrafts,
            this.failedRefines,
            this.pinnedEdited,
          )
        )
          break;
        await this.polish();
      }
    })().finally(() => {
      if (this.finishGeneration === generation) {
        this.finishDeadline = undefined;
        this.finishing = undefined;
        if (!this.disposed) {
          this.scheduleRefinement();
          this.scheduleRecovery();
        }
        this.notify();
      }
    });
    return this.finishing;
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.clearRecoveryTimer();
    this.wakeRecoveryWaiters();
  }
}
