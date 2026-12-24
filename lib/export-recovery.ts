import {
  toRecoveryError,
  type ClassroomExportData,
  type ClassroomExportOptions,
  type RecoveryError,
} from "./classroom-client";

export type ExportPreparedPayload = {
  data: ClassroomExportData;
  options?: ClassroomExportOptions;
  markBackupExported?: () => void;
};

export type ExportDeliveryHandler = (payload: ExportPreparedPayload) => void;

export type ExportRefreshHandler = (
  isCurrent: () => boolean,
) => Promise<ExportPreparedPayload>;

export type ClassroomExportRequest = {
  classroomId: string;
  fallback: ExportPreparedPayload;
  refresh: ExportRefreshHandler;
  deliver: ExportDeliveryHandler;
};

export type ExportRecoverySnapshot = {
  exporting: boolean;
  error: RecoveryError | null;
  errorClassroomId: string | null;
  canExportLocalSnapshot: boolean;
};

type BoundRecoveryEntry = {
  classroomId: string;
  token: number;
  fallback: ExportPreparedPayload;
  refresh: ExportRefreshHandler;
  deliver: ExportDeliveryHandler;
};

export function formatExportRecoveryError(error: unknown): RecoveryError {
  const parsed = toRecoveryError(error);
  const detail =
    parsed.message && parsed.message !== "操作未完成，请重试。"
      ? `（${parsed.message}）`
      : "";
  return {
    ...parsed,
    message: `同步最新课堂数据失败${detail}，尚未导出文件。可重试同步，或直接导出当前本地快照（将注明可能非最新）。`,
  };
}

export class ClassroomExportController {
  private scopeClassroomId: string | null = null;
  private getActiveClassroomId?: () => string | null;
  private token = 0;
  private activeToken: number | null = null;
  private recovery: BoundRecoveryEntry | null = null;
  private snapshot: ExportRecoverySnapshot = {
    exporting: false,
    error: null,
    errorClassroomId: null,
    canExportLocalSnapshot: false,
  };
  private listeners = new Set<() => void>();

  constructor(options?: {
    initialScopeId?: string | null;
    getActiveClassroomId?: () => string | null;
  }) {
    this.scopeClassroomId = options?.initialScopeId ?? null;
    this.getActiveClassroomId = options?.getActiveClassroomId;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ExportRecoverySnapshot => {
    return this.snapshot;
  };

  isExporting = (): boolean => {
    return this.activeToken !== null;
  };

  private emit(next: ExportRecoverySnapshot) {
    if (
      this.snapshot.exporting === next.exporting &&
      this.snapshot.error === next.error &&
      this.snapshot.errorClassroomId === next.errorClassroomId &&
      this.snapshot.canExportLocalSnapshot === next.canExportLocalSnapshot
    ) {
      return;
    }
    this.snapshot = next;
    for (const listener of this.listeners) {
      listener();
    }
  }

  private resolveActiveClassroomId(): string | null {
    if (this.getActiveClassroomId) {
      return this.getActiveClassroomId();
    }
    return this.scopeClassroomId;
  }

  private isScopeMatching(classroomId: string): boolean {
    if (this.scopeClassroomId !== classroomId) return false;
    return this.resolveActiveClassroomId() === classroomId;
  }

  setScope = (classroomId: string | null): void => {
    this.scopeClassroomId = classroomId;
    this.token += 1;
    this.activeToken = null;
    this.recovery = null;
    this.emit({
      exporting: false,
      error: null,
      errorClassroomId: null,
      canExportLocalSnapshot: false,
    });
  };

  clearError = (): void => {
    if (!this.snapshot.error && !this.recovery) return;
    this.recovery = null;
    this.emit({
      exporting: this.activeToken !== null,
      error: null,
      errorClassroomId: null,
      canExportLocalSnapshot: false,
    });
  };

  runExport = async (
    request: ClassroomExportRequest,
  ): Promise<ExportPreparedPayload | null> => {
    const activeId = this.resolveActiveClassroomId();
    if (activeId !== this.scopeClassroomId) {
      this.setScope(activeId);
    }
    if (this.activeToken !== null) return null;
    if (activeId !== request.classroomId) {
      return null;
    }
    this.scopeClassroomId = request.classroomId;
    const attemptToken = ++this.token;
    this.activeToken = attemptToken;
    this.recovery = null;
    this.emit({
      exporting: true,
      error: null,
      errorClassroomId: null,
      canExportLocalSnapshot: false,
    });

    const isCurrent = () =>
      this.token === attemptToken &&
      this.activeToken === attemptToken &&
      this.isScopeMatching(request.classroomId);

    try {
      const prepared = await request.refresh(isCurrent);
      if (!isCurrent()) return null;
      request.deliver(prepared);
      return prepared;
    } catch (error) {
      if (!isCurrent()) return null;
      const recoveryError = formatExportRecoveryError(error);
      this.recovery = {
        classroomId: request.classroomId,
        token: attemptToken,
        fallback: request.fallback,
        refresh: request.refresh,
        deliver: request.deliver,
      };
      this.emit({
        exporting: false,
        error: recoveryError,
        errorClassroomId: request.classroomId,
        canExportLocalSnapshot: true,
      });
      return null;
    } finally {
      if (this.activeToken === attemptToken) {
        this.activeToken = null;
        this.emit({
          exporting: false,
          error: this.snapshot.error,
          errorClassroomId: this.snapshot.errorClassroomId,
          canExportLocalSnapshot: this.recovery !== null,
        });
      }
    }
  };

  retryExport = async (): Promise<ExportPreparedPayload | null> => {
    if (this.activeToken !== null) return null;
    const bound = this.recovery;
    if (!bound || !this.isScopeMatching(bound.classroomId)) {
      this.clearError();
      return null;
    }
    return this.runExport({
      classroomId: bound.classroomId,
      fallback: bound.fallback,
      refresh: bound.refresh,
      deliver: bound.deliver,
    });
  };

  exportLocalSnapshot = (): boolean => {
    if (this.activeToken !== null) return false;
    const bound = this.recovery;
    if (!bound || !this.isScopeMatching(bound.classroomId)) {
      this.clearError();
      return false;
    }
    this.recovery = null;
    this.emit({
      exporting: false,
      error: null,
      errorClassroomId: null,
      canExportLocalSnapshot: false,
    });
    bound.deliver(bound.fallback);
    return true;
  };
}
