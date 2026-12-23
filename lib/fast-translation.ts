import type { Segment } from "./classroom-types";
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
  "id" | "chinese" | "translation_group"
>;
export type RefinementWindow = {
  fragments: Fragment[];
  expected: TranslationSnapshot[];
  drafts: { id: string; ids: string[]; translation: string }[];
  context: CompletedTranslation[];
};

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
  if (row.chinese || rejectedDrafts?.has(row.id)) return index;
  for (let k = index - 1; k >= 0; k--) {
    const candidate = rows[k];
    if (!candidate.chinese) continue;
    const ids = candidate.translation_group;
    if (ids?.length && ids[0] === candidate.id && ids.includes(row.id))
      return k;
    return -1;
  }
  return -1;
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
  return {
    english,
    chinese: anchor.chinese,
    ids,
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
  if (target.translation_group?.length) return true;
  const anchorIndex = findAnchorIndex(rows, targetIndex);
  if (anchorIndex < 0 || anchorIndex === targetIndex) return false;
  const anchor = rows[anchorIndex];
  return Boolean(
    anchor.chinese &&
      anchor.translation_group?.length &&
      anchor.translation_group[0] === anchor.id &&
      anchor.translation_group.includes(targetId),
  );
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
  return {
    chinese: nextRow.chinese,
    ids,
  };
}

function collectRefinementSlice(
  rows: Segment[],
  startAnchorIndex: number,
  dirty: Set<string>,
  rejectedDrafts?: ReadonlyMap<string, string>,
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
  for (let pos = startAnchorIndex; pos < rows.length; ) {
    const unit = rows[pos];
    if (covered.has(unit.id)) {
      pos++;
      continue;
    }
    const unitChinese = unit.chinese || rejectedDrafts?.get(unit.id) || "";
    if (!unitChinese) break;
    const ids = unit.translation_group?.length
      ? unit.translation_group
      : [unit.id];
    if (selected.length + ids.length > 20) break;
    const sources: Segment[] = [];
    let nextEnglishSize = 0;
    let nextChineseSize = 0;
    let unitHasDirty = false;
    let complete = true;
    for (const id of ids) {
      const src = byId.get(id);
      if (!src) {
        complete = false;
        break;
      }
      sources.push(src);
      nextEnglishSize += src.english.length;
      nextChineseSize += (src.chinese || rejectedDrafts?.get(src.id) || "").length;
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

/** Collect recent completed bilingual pairs and in-flight English lookback in source order within a shared budget. */
export function draftContext(rows: Segment[], beforeId: string): DraftContext {
  let before = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i].id === beforeId) {
      before = i;
      break;
    }
  }
  if (before <= 0) return { completed: [], lookback: [] };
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
      if (size + length > 11000 || completed.length + lookback.length === 8)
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
    if (size + length > 11000 || completed.length + lookback.length === 8)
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
): RefinementWindow | undefined {
  if (!dirty.size || !rows.length) return;
  const dirtyIndices: number[] = [];
  for (let i = rows.length - 1; i >= 0 && dirtyIndices.length < dirty.size; i--) {
    if (dirty.has(rows[i].id)) dirtyIndices.push(i);
  }
  if (!dirtyIndices.length) return;
  dirtyIndices.reverse();
  let firstAnchorIndex = -1;
  for (const idx of dirtyIndices) {
    const anchor = findAnchorIndex(rows, idx, rejectedDrafts);
    if (anchor >= 0) {
      firstAnchorIndex = anchor;
      break;
    }
  }
  if (firstAnchorIndex < 0) return;
  const { selected, hasDirty } = collectRefinementSlice(
    rows,
    firstAnchorIndex,
    dirty,
    rejectedDrafts,
  );
  if (!selected.length || !hasDirty) return;
  return {
    fragments: selected.map((r) => ({ id: r.id, text: r.english })),
    expected: selected.map((r) => ({
      id: r.id,
      chinese: r.chinese,
      translation_group: r.translation_group || [],
    })),
    drafts: selected
      .filter((r) => Boolean(r.chinese || rejectedDrafts?.has(r.id)))
      .map((r) => ({
        id: r.id,
        ids: r.translation_group?.length ? r.translation_group : [r.id],
        translation: r.chinese || rejectedDrafts!.get(r.id)!,
      })),
    context: completedContext(rows, selected[0].id),
  };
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
      row.chinese === prior.chinese &&
      sameGroup(row.translation_group, prior.translation_group)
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
  translate: (
    fragment: Fragment,
    context: CompletedTranslation[],
    lookback: string[],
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

/** Dispatch primary translation immediately. Polish only after drafts are visible. */
const MAX_STALLED_REFINES = 3;

export class FastTranslator {
  private pending = new Map<
    string,
    { fragment: Fragment; state: "queued" | "active" | "failed" }
  >();
  private tasks = new Set<Promise<void>>();
  private dirty = new Map<string, number>();
  private rejectedDrafts = new Map<string, string>();
  private dirtySeq = 0;
  private refineTask?: Promise<boolean>;
  private timer?: ReturnType<typeof setTimeout>;
  private dirtySince = 0;
  private refineFailed = false;
  private stalledRefines = 0;
  private disposed = false;
  private finishing?: Promise<void>;
  constructor(
    private callbacks: Callbacks,
    private timing = { debounce: 1500, maxWait: 6000 },
  ) {}
  has(id: string) {
    return this.pending.has(id);
  }
  append(fragment: Fragment) {
    if (this.disposed || this.has(fragment.id)) return;
    this.rejectedDrafts.delete(fragment.id);
    this.dirty.delete(fragment.id);
    this.pending.set(fragment.id, { fragment, state: "queued" });
    this.pump();
    if (this.dirty.size) this.scheduleRefinement();
  }
  private markDirty(id: string) {
    this.dirty.set(id, ++this.dirtySeq);
  }
  private notify() {
    if (this.disposed) return;
    this.callbacks.onPending(
      [...this.pending.values()].filter((r) => r.state !== "failed").length,
      !!this.refineTask || (!!this.dirty.size && !this.refineFailed),
    );
  }
  private pump() {
    if (this.disposed) return;
    const limit = Math.max(1, Math.min(6, this.callbacks.concurrency()));
    for (const item of this.pending.values()) {
      if (this.tasks.size >= limit) break;
      if (item.state !== "queued") continue;
      item.state = "active";
      const { completed, lookback } = draftContext(
        this.callbacks.snapshot(),
        item.fragment.id,
      );
      // Invocation precedes any segmentation timer, including for unfinished clauses.
      const request = this.callbacks.translate(
        item.fragment,
        completed,
        lookback,
      );
      const task = (async () => {
        try {
          const rawResult = await request;
          if (this.disposed) return;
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
            if (prev?.chinese) {
              prev.ids.forEach((id) => this.markDirty(id));
            }
            this.markDirty(item.fragment.id);
            dirtied = true;
          } else if (currentUnfinished || !standalone || draftFidelityFailed) {
            this.markDirty(item.fragment.id);
            dirtied = true;
          }
          if (next?.chinese) {
            next.ids.forEach((id) => this.markDirty(id));
            dirtied = true;
          }
          if (dirtied) {
            this.dirtySince ||= Date.now();
            this.refineFailed = false;
            this.stalledRefines = 0;
          }
        } catch (error) {
          if (this.disposed) return;
          item.state = "failed";
          this.callbacks.onError(
            error instanceof Error ? error.message : "翻译失败。",
            [item.fragment.id],
            "draft",
          );
        }
      })().finally(() => {
        this.tasks.delete(task);
        if (!this.disposed) {
          this.pump();
          this.scheduleRefinement();
          this.notify();
        }
      });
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
      this.refineFailed ||
      !this.dirty.size
    )
      return;
    const elapsed = Date.now() - this.dirtySince;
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
    if (this.disposed || !this.dirty.size) return Promise.resolve(false);
    const window = refinementWindow(
      this.callbacks.snapshot(),
      new Set(this.dirty.keys()),
      this.rejectedDrafts,
    );
    if (!window) return Promise.resolve(false); // A failed initial translation separates windows.
    const ids = window.fragments.map((f) => f.id);
    const dirtyVersions = new Map<string, number>();
    for (const id of ids) {
      const version = this.dirty.get(id);
      if (version !== undefined) dirtyVersions.set(id, version);
    }
    const task = (async () => {
      try {
        const groups = await this.callbacks.refine(window);
        if (this.disposed) return false;
        validateGroups(window.fragments, groups, true);
        if (!snapshotMatches(this.callbacks.snapshot(), window.expected)) {
          this.handleStalledRefine(ids);
          return false;
        }
        const applied = await this.callbacks.onRefined(window, groups);
        if (this.disposed) return false;
        if (!applied) {
          this.handleStalledRefine(ids);
          return false;
        }
        for (const id of ids) {
          const version = dirtyVersions.get(id);
          if (version !== undefined && this.dirty.get(id) === version) {
            this.dirty.delete(id);
            this.rejectedDrafts.delete(id);
          }
        }
        this.dirtySince = this.dirty.size ? Date.now() : 0;
        this.stalledRefines = 0;
        return true;
      } catch (error) {
        if (this.disposed) return false;
        this.refineFailed = true;
        this.reportRefineFailure(
          error instanceof Error ? error.message : "译文整理失败。",
          ids,
        );
        return false;
      }
    })().finally(() => {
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
  private handleStalledRefine(ids: string[]) {
    if (++this.stalledRefines >= MAX_STALLED_REFINES) {
      this.refineFailed = true;
      this.reportRefineFailure("译文内容持续变化，暂未应用整理结果。", ids);
    }
  }
  retryRefinement(id: string) {
    this.retryRefinements([id]);
  }
  retryRefinements(ids: string[]) {
    if (this.disposed || !ids.length) return;
    ids.forEach((id) => this.markDirty(id));
    this.dirtySince ||= Date.now();
    this.refineFailed = false;
    this.stalledRefines = 0;
    void this.polish();
  }
  finish() {
    if (this.finishing) return this.finishing;
    clearTimeout(this.timer);
    for (const item of this.pending.values())
      if (item.state === "failed") item.state = "queued";
    this.pump();
    this.finishing = (async () => {
      while (this.tasks.size && !this.disposed)
        await Promise.all([...this.tasks]);
      await this.refineTask;
      // Failed initial translations and failed polishing are retried explicitly.
      while (this.dirty.size && !this.refineFailed && !this.disposed) {
        if (
          !refinementWindow(
            this.callbacks.snapshot(),
            new Set(this.dirty.keys()),
            this.rejectedDrafts,
          )
        )
          break;
        await this.polish();
      }
    })().finally(() => {
      this.finishing = undefined;
      if (!this.disposed) this.scheduleRefinement();
      this.notify();
    });
    return this.finishing;
  }
  dispose() {
    this.disposed = true;
    clearTimeout(this.timer);
  }
}
