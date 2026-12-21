import { ApiError } from "./classroom-client";
import type { Classroom, ClassroomData } from "./classroom-types";

export const MAX_NOTES_LENGTH = 100000;
export const DEFAULT_NOTES_DEBOUNCE_MS = 800;

export type NotesSaveState = "idle" | "saving" | "saved" | "error";

export type NotesAutosaveSnapshot = {
  classroomId: string | null;
  draft: string;
  savedNotes: string;
  revision: number;
  dirty: boolean;
  saveState: NotesSaveState;
  error: string;
  conflict: boolean;
};

export type NotesAutosaveOptions = {
  debounceMs?: number;
  maxLength?: number;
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
  private revision = 0;
  private saveState: NotesSaveState = "idle";
  private error = "";
  private conflict = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private inFlight: Promise<boolean> | null = null;
  private listeners = new Set<() => void>();
  private snapshot: NotesAutosaveSnapshot;
  private readonly debounceMs: number;
  private readonly maxLength: number;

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
      error: this.error,
      conflict: this.conflict,
    };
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
    this.classroomId = classroom?.id ?? null;
    this.savedNotes = classroom?.notes ?? "";
    this.revision = classroom?.revision ?? 0;
    this.draft = classroom?.notes ?? "";
    this.saveState = "idle";
    this.error = "";
    this.conflict = false;
    this.emit();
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
    if (this.hasPendingWork()) return false;
    if (classroom.revision < this.revision) return false;
    this.savedNotes = classroom.notes;
    this.revision = classroom.revision;
    this.draft = classroom.notes;
    if (this.saveState === "error") {
      this.saveState = "idle";
      this.error = "";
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
      this.conflict = false;
      if (!this.inFlight) {
        this.saveState = "idle";
      }
      this.emit();
      return;
    }

    if (this.draft.length > this.maxLength) {
      this.clearTimer();
      this.saveState = "error";
      this.error = lengthErrorMessage(this.draft.length, this.maxLength);
      this.emit();
      return;
    }

    // Clear previous error once the user resumes editing within bounds.
    if (this.saveState === "error" || this.error) {
      this.error = "";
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
        this.conflict = false;
        this.emit();
      }
      return Promise.resolve(true);
    }

    if (this.draft.length > this.maxLength) {
      this.saveState = "error";
      this.error = lengthErrorMessage(this.draft.length, this.maxLength);
      this.emit();
      return Promise.resolve(false);
    }

    if (this.inFlight) {
      return this.inFlight;
    }

    const activeId = this.classroomId;
    const run = async (): Promise<boolean> => {
      try {
        while (
          this.classroomId === activeId &&
          this.draft !== this.savedNotes
        ) {
          if (this.draft.length > this.maxLength) {
            this.saveState = "error";
            this.error = lengthErrorMessage(this.draft.length, this.maxLength);
            this.emit();
            return false;
          }

          const payloadNotes = this.draft;
          const payloadRevision = this.revision;
          this.saveState = "saving";
          this.error = "";
          this.emit();

          try {
            const saved = await this.options.patchNotes(
              activeId,
              payloadNotes,
              payloadRevision,
            );
            if (this.classroomId !== activeId) {
              return true;
            }
            this.savedNotes = saved.notes;
            this.revision = saved.revision;
            this.conflict = false;
            this.options.onSaved?.(saved);

            if (this.draft === this.savedNotes) {
              this.saveState = "saved";
              this.error = "";
              this.emit();
              return true;
            }
            // Draft changed while PATCH was in-flight: loop once more with the
            // returned revision and latest draft (serialized, no false 409).
          } catch (e) {
            if (this.classroomId !== activeId) {
              return true;
            }
            if (e instanceof ApiError && e.status === 409) {
              return await this.handleConflict(activeId);
            }
            this.saveState = "error";
            this.error =
              e instanceof Error ? e.message : "笔记保存失败，请重试。";
            this.emit();
            return false;
          }
        }
        if (this.classroomId === activeId && this.saveState === "saving") {
          this.saveState = "saved";
          this.error = "";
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

    this.inFlight = task;
    return task;
  }

  private async handleConflict(activeId: string): Promise<boolean> {
    try {
      const latest = await this.options.fetchLatest(activeId);
      if (this.classroomId !== activeId) {
        return true;
      }
      this.savedNotes = latest.classroom.notes;
      this.revision = latest.classroom.revision;
      this.options.onConflictLoaded?.(latest);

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
        this.emit();
        return false;
      }

      this.draft = server;
      this.conflict = false;
      this.saveState = "idle";
      this.error = "笔记已在其他窗口更新，已载入最新版本。";
      this.emit();
      return true;
    } catch (inner) {
      if (this.classroomId !== activeId) {
        return true;
      }
      this.saveState = "error";
      this.error =
        inner instanceof Error ? inner.message : "笔记同步冲突，请重试。";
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

  discard() {
    this.clearTimer();
    this.draft = this.savedNotes;
    this.error = "";
    this.conflict = false;
    if (!this.inFlight) {
      this.saveState = "idle";
    }
    this.emit();
  }

  dispose() {
    this.clearTimer();
  }
}
