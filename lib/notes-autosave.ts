import {
  ApiError,
  toRecoveryError,
  type RecoveryError,
} from "./classroom-client";
import type { Classroom, ClassroomData } from "./classroom-types";

export const MAX_NOTES_LENGTH = 100000;
export const DEFAULT_NOTES_DEBOUNCE_MS = 800;

export type NotesSaveState = "idle" | "saving" | "saved" | "error";
export type NotesLocalDraftState = "idle" | "persisted" | "unavailable";

export type NotesJournalEntry = {
  draft: string;
  baseRevision: number;
  writeId?: string;
};

export type NotesJournalAdapter = {
  loadDraft: (classroomId: string) => Promise<NotesJournalEntry | null>;
  saveDraft: (
    classroomId: string,
    draft: string,
    baseRevision: number,
    writeId?: string,
  ) => Promise<boolean>;
  clearDraft: (
    classroomId: string,
    expectedWriteId?: string | null,
  ) => Promise<boolean>;
  awaitWrites?: () => Promise<void>;
};

export type NotesAutosaveSnapshot = {
  classroomId: string | null;
  draft: string;
  savedNotes: string;
  revision: number;
  dirty: boolean;
  saveState: NotesSaveState;
  localDraftState: NotesLocalDraftState;
  error: string;
  errorInfo: RecoveryError | null;
  conflict: boolean;
};

export type NotesAutosaveOptions = {
  debounceMs?: number;
  maxLength?: number;
  journal?: NotesJournalAdapter;
  patchNotes: (
    classroomId: string,
    notes: string,
    revision: number,
  ) => Promise<Classroom>;
  fetchLatest: (classroomId: string) => Promise<ClassroomData>;
  onSaved?: (classroom: Classroom) => void;
  onConflictLoaded?: (data: ClassroomData) => void;
};

function lengthErrorMessage(length: number, maxLength: number): string {
  return (
    "笔记超过 " +
    maxLength.toLocaleString("zh-CN") +
    " 字符，草稿仍保留。请先导出备份，再精简 " +
    (length - maxLength).toLocaleString("zh-CN") +
    " 个字符后保存。"
  );
}

export class NotesAutosaveController {
  private classroomId: string | null = null;
  private draft = "";
  private savedNotes = "";
  private savedNotesRevision = 0;
  private revision = 0;
  private saveState: NotesSaveState = "idle";
  private localDraftState: NotesLocalDraftState = "idle";
  private error = "";
  private errorInfo: RecoveryError | null = null;
  private conflict = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<boolean> | null = null;
  private listeners = new Set<() => void>();
  private snapshot: NotesAutosaveSnapshot;
  private readonly debounceMs: number;
  private readonly maxLength: number;
  private loadSeq = 0;
  private journalWriteSeq = 0;
  private readonly instanceId =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  private activeJournalWriteId: string | null | undefined = undefined;

  constructor(private readonly options: NotesAutosaveOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_NOTES_DEBOUNCE_MS;
    this.maxLength = options.maxLength ?? MAX_NOTES_LENGTH;
    this.snapshot = this.buildSnapshot();
  }

  private buildSnapshot(): NotesAutosaveSnapshot {
    const dirty = this.classroomId !== null && this.draft !== this.savedNotes;
    return {
      classroomId: this.classroomId,
      draft: this.draft,
      savedNotes: this.savedNotes,
      revision: this.revision,
      dirty,
      saveState: this.saveState,
      localDraftState: this.localDraftState,
      error: this.error,
      errorInfo: this.errorInfo,
      conflict: this.conflict,
    };
  }

  private persistDraftToJournal(
    classroomId: string,
    draft: string,
    baseRevision: number,
  ) {
    const journal = this.options.journal;
    if (!journal) return;
    const seq = ++this.journalWriteSeq;
    const writeId = `${this.instanceId}:${seq}`;
    this.activeJournalWriteId = writeId;
    this.localDraftState = "idle";
    void journal
      .saveDraft(classroomId, draft, baseRevision, writeId)
      .then((ok) => {
        if (this.classroomId !== classroomId || this.journalWriteSeq !== seq) {
          return;
        }
        if (this.draft === this.savedNotes) return;
        this.localDraftState = ok ? "persisted" : "unavailable";
        this.emit();
      });
  }

  private clearDraftFromJournal(
    classroomId: string | null,
    expectedWriteId?: string | null,
  ) {
    const targetWriteId =
      expectedWriteId !== undefined
        ? expectedWriteId
        : this.activeJournalWriteId;
    this.activeJournalWriteId = undefined;
    this.journalWriteSeq++;
    this.localDraftState = "idle";
    if (!classroomId || !this.options.journal || targetWriteId === undefined) {
      return;
    }
    void this.options.journal.clearDraft(classroomId, targetWriteId);
  }

  private emit() {
    this.snapshot = this.buildSnapshot();
    for (const listener of this.listeners) {
      listener();
    }
  }

  private clearTimer() {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private isActiveLoad(activeId: string, activeLoadSeq: number): boolean {
    return this.classroomId === activeId && this.loadSeq === activeLoadSeq;
  }

  setCallbacks(callbacks: {
    onSaved?: (classroom: Classroom) => void;
    onConflictLoaded?: (data: ClassroomData) => void;
  }) {
    this.options.onSaved = callbacks.onSaved;
    this.options.onConflictLoaded = callbacks.onConflictLoaded;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): NotesAutosaveSnapshot => this.snapshot;

  hasPendingWork = (): boolean => {
    const dirty = this.classroomId !== null && this.draft !== this.savedNotes;
    return dirty || this.inFlight !== null || this.timer !== null;
  };

  loadClassroom(classroom: Classroom | null) {
    this.clearTimer();
    this.loadSeq++;
    const currentLoadSeq = this.loadSeq;
    this.inFlight = null;
    this.journalWriteSeq++;
    this.activeJournalWriteId = undefined;
    this.classroomId = classroom?.id ?? null;
    this.savedNotes = classroom?.notes ?? "";
    this.revision = classroom?.revision ?? 0;
    this.savedNotesRevision = this.revision;
    this.draft = classroom?.notes ?? "";
    this.saveState = "idle";
    this.localDraftState = "idle";
    this.error = "";
    this.errorInfo = null;
    this.conflict = false;
    this.emit();

    if (classroom && this.options.journal) {
      void this.restoreFromJournal(classroom, currentLoadSeq);
    }
  }

  private async restoreFromJournal(
    classroom: Classroom,
    expectedLoadSeq: number,
  ): Promise<void> {
    const journal = this.options.journal;
    if (!journal) return;
    const entry = await journal.loadDraft(classroom.id);
    if (
      this.loadSeq !== expectedLoadSeq ||
      this.classroomId !== classroom.id
    ) {
      return;
    }
    if (!entry) return;
    // If user already started editing before restore finished, keep their newer input.
    if (this.draft !== this.savedNotes) return;
    if (entry.draft === classroom.notes) {
      void journal.clearDraft(classroom.id, entry.writeId ?? null);
      return;
    }

    this.draft = entry.draft;
    this.revision = entry.baseRevision;
    this.activeJournalWriteId = entry.writeId ?? null;
    this.localDraftState = "persisted";
    this.conflict = false;
    if (this.draft.length > this.maxLength) {
      this.saveState = "error";
      this.error = lengthErrorMessage(this.draft.length, this.maxLength);
      this.errorInfo = { message: this.error };
      this.emit();
      return;
    }
    this.saveState = "idle";
    this.error = "";
    this.errorInfo = null;
    this.emit();
    void this.saveNow();
  }

  async flushAndLoadClassroom(classroom: Classroom | null): Promise<boolean> {
    while (this.hasPendingWork()) {
      const ok = await this.flush();
      if (!ok) {
        return false;
      }
    }
    this.loadClassroom(classroom);
    return true;
  }

  syncFromServer(classroom: Classroom): boolean {
    if (classroom.id !== this.classroomId) return false;
    if (classroom.revision < this.revision) return false;
    if (this.hasPendingWork()) {
      if (
        this.inFlight === null &&
        this.savedNotesRevision === this.revision &&
        classroom.notes === this.savedNotes &&
        classroom.revision > this.revision
      ) {
        this.revision = classroom.revision;
        this.savedNotesRevision = classroom.revision;
        if (this.draft !== this.savedNotes) {
          this.persistDraftToJournal(classroom.id, this.draft, this.revision);
        }
        this.emit();
        return true;
      }
      return false;
    }
    this.savedNotes = classroom.notes;
    this.revision = classroom.revision;
    this.savedNotesRevision = classroom.revision;
    this.draft = classroom.notes;
    if (this.saveState === "error") {
      this.saveState = "idle";
      this.error = "";
      this.errorInfo = null;
    }
    this.emit();
    return true;
  }

  setDraft(next: string) {
    if (next === this.draft) return;
    this.draft = next;

    if (this.classroomId === null) {
      this.emit();
      return;
    }

    if (this.draft === this.savedNotes) {
      this.clearTimer();
      this.error = "";
      this.errorInfo = null;
      this.conflict = false;
      this.clearDraftFromJournal(this.classroomId);
      if (!this.inFlight) {
        this.saveState = "idle";
      }
      this.emit();
      return;
    }

    this.persistDraftToJournal(this.classroomId, this.draft, this.revision);

    if (this.draft.length > this.maxLength) {
      this.clearTimer();
      this.saveState = "error";
      this.error = lengthErrorMessage(this.draft.length, this.maxLength);
      this.errorInfo = { message: this.error };
      this.emit();
      return;
    }

    // Clear previous error once the user resumes editing within bounds.
    if (this.saveState === "error" || this.error) {
      this.error = "";
      this.errorInfo = null;
      if (!this.inFlight) {
        this.saveState = "idle";
      }
    }
    if (this.conflict) {
      this.conflict = false;
    }

    this.emit();

    // If a save is already in-flight, the active loop will automatically
    // run one follow-up save with the returned revision and latest draft.
    if (!this.inFlight) {
      this.scheduleDebounce();
    }
  }

  private scheduleDebounce() {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.saveNow();
    }, this.debounceMs);
  }

  saveNow(): Promise<boolean> {
    this.clearTimer();
    if (this.classroomId === null) return Promise.resolve(true);

    if (this.draft === this.savedNotes) {
      if (this.inFlight) {
        return this.inFlight;
      }
      if (this.saveState === "error" || this.error || this.conflict) {
        this.saveState = "idle";
        this.error = "";
        this.errorInfo = null;
        this.conflict = false;
        this.emit();
      }
      return Promise.resolve(true);
    }

    if (this.draft.length > this.maxLength) {
      this.saveState = "error";
      this.error = lengthErrorMessage(this.draft.length, this.maxLength);
      this.errorInfo = { message: this.error };
      this.emit();
      return Promise.resolve(false);
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const activeId = this.classroomId;
    const activeLoadSeq = this.loadSeq;
    const run = async (): Promise<boolean> => {
      let retriedMetadataConflict = false;
      try {
        while (
          this.isActiveLoad(activeId, activeLoadSeq) &&
          this.draft !== this.savedNotes
        ) {
          if (this.draft.length > this.maxLength) {
            this.saveState = "error";
            this.error = lengthErrorMessage(this.draft.length, this.maxLength);
            this.errorInfo = { message: this.error };
            this.emit();
            return false;
          }

          const payloadNotes = this.draft;
          const payloadRevision = this.revision;
          const payloadWriteId = this.activeJournalWriteId;
          this.saveState = "saving";
          this.error = "";
          this.errorInfo = null;
          this.emit();

          try {
            if (this.options.journal?.awaitWrites) {
              await this.options.journal.awaitWrites();
            }
            if (!this.isActiveLoad(activeId, activeLoadSeq)) {
              return true;
            }
            const saved = await this.options.patchNotes(
              activeId,
              payloadNotes,
              payloadRevision,
            );
            if (!this.isActiveLoad(activeId, activeLoadSeq)) {
              if (this.options.journal && payloadWriteId !== undefined) {
                void this.options.journal.clearDraft(activeId, payloadWriteId);
              }
              return true;
            }
            this.savedNotes = saved.notes;
            this.revision = saved.revision;
            this.savedNotesRevision = saved.revision;
            this.conflict = false;
            retriedMetadataConflict = false;
            this.options.onSaved?.(saved);
            if (!this.isActiveLoad(activeId, activeLoadSeq)) {
              if (this.options.journal && payloadWriteId !== undefined) {
                void this.options.journal.clearDraft(activeId, payloadWriteId);
              }
              return true;
            }

            if (this.draft === this.savedNotes) {
              this.saveState = "saved";
              this.error = "";
              this.errorInfo = null;
              this.clearDraftFromJournal(activeId);
              this.emit();
              return true;
            }
            // Draft changed while PATCH was in-flight: update journal baseRevision
            // and loop once more with the returned revision and latest draft.
            this.persistDraftToJournal(activeId, this.draft, this.revision);
          } catch (e) {
            if (!this.isActiveLoad(activeId, activeLoadSeq)) {
              return true;
            }
            if (e instanceof ApiError && e.status === 409) {
              const conflictResult = await this.handleConflict(
                activeId,
                activeLoadSeq,
                payloadRevision,
                !retriedMetadataConflict,
              );
              if (conflictResult === "retry") {
                retriedMetadataConflict = true;
                continue;
              }
              return conflictResult;
            }
            const info = toRecoveryError(e, "笔记保存失败，请重试。");
            this.saveState = "error";
            this.error = info.message;
            this.errorInfo = info;
            this.emit();
            return false;
          }
        }
        if (
          this.isActiveLoad(activeId, activeLoadSeq) &&
          this.saveState === "saving"
        ) {
          this.saveState = "saved";
          this.error = "";
          this.errorInfo = null;
          this.emit();
        }
        return true;
      } finally {
        if (this.inFlight === task) {
          this.inFlight = null;
        }
      }
    };
    const task = run();

    if (this.isActiveLoad(activeId, activeLoadSeq)) {
      this.inFlight = task;
    }
    return task;
  }

  private async handleConflict(
    activeId: string,
    activeLoadSeq: number,
    payloadRevision: number,
    allowMetadataRetry: boolean,
  ): Promise<boolean | "retry"> {
    try {
      const latest = await this.options.fetchLatest(activeId);
      if (!this.isActiveLoad(activeId, activeLoadSeq)) {
        return true;
      }
      const previousSavedNotes = this.savedNotes;
      const previousSavedNotesRevision = this.savedNotesRevision;
      this.savedNotes = latest.classroom.notes;
      this.revision = latest.classroom.revision;
      this.savedNotesRevision = latest.classroom.revision;
      this.options.onConflictLoaded?.(latest);
      if (!this.isActiveLoad(activeId, activeLoadSeq)) {
        return true;
      }

      if (
        allowMetadataRetry &&
        previousSavedNotesRevision === payloadRevision &&
        latest.classroom.notes === previousSavedNotes &&
        latest.classroom.revision > payloadRevision
      ) {
        if (this.draft !== this.savedNotes) {
          this.persistDraftToJournal(activeId, this.draft, this.revision);
          return "retry";
        }
        this.conflict = false;
        this.saveState = "idle";
        this.error = "";
        this.errorInfo = null;
        this.clearDraftFromJournal(activeId);
        this.emit();
        return true;
      }

      const localDraft = this.draft;
      const server = latest.classroom.notes;
      const merge = server !== localDraft && !!localDraft.trim();
      if (merge) {
        this.draft =
          (server ? server + "\n\n" : "") +
          "--- 本窗口未保存的草稿 ---\n" +
          localDraft;
        this.conflict = true;
        this.saveState = "error";
        this.error =
          "笔记已在其他窗口更新。已载入最新版本，并将本窗口草稿附在末尾，请整理后再次保存。";
        this.errorInfo = { message: this.error, status: 409 };
        this.persistDraftToJournal(activeId, this.draft, this.revision);
        this.emit();
        return false;
      }

      this.draft = server;
      this.conflict = false;
      this.saveState = "idle";
      this.error = "笔记已在其他窗口更新，已载入最新版本。";
      this.errorInfo = { message: this.error };
      this.clearDraftFromJournal(activeId);
      this.emit();
      return true;
    } catch (inner) {
      if (!this.isActiveLoad(activeId, activeLoadSeq)) {
        return true;
      }
      const info = toRecoveryError(inner, "笔记同步冲突，请重试。");
      this.saveState = "error";
      this.error = info.message;
      this.errorInfo = info;
      this.emit();
      return false;
    }
  }

  async flush(): Promise<boolean> {
    this.clearTimer();
    if (this.classroomId === null) return true;
    if (this.inFlight) {
      const ok = await this.inFlight;
      if (!ok) return false;
    }
    if (this.conflict) {
      return false;
    }
    if (this.classroomId !== null && this.draft !== this.savedNotes) {
      return await this.saveNow();
    }
    return true;
  }

  retryPending(): Promise<boolean> {
    if (
      this.classroomId === null ||
      this.draft === this.savedNotes ||
      this.conflict ||
      this.saveState !== "error" ||
      this.draft.length > this.maxLength ||
      this.inFlight !== null ||
      this.timer !== null
    ) {
      return Promise.resolve(true);
    }
    return this.saveNow();
  }

  discard() {
    this.clearTimer();
    this.draft = this.savedNotes;
    this.error = "";
    this.errorInfo = null;
    this.conflict = false;
    this.clearDraftFromJournal(this.classroomId);
    if (!this.inFlight) {
      this.saveState = "idle";
    }
    this.emit();
  }

  dispose() {
    this.clearTimer();
    this.loadSeq++;
    this.journalWriteSeq++;
    this.inFlight = null;
  }
}
