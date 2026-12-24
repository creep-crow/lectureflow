export type BeforeNavigateHandler = (
  href: string,
) => boolean | Promise<boolean>;

export type LinkClickEvent = {
  defaultPrevented?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  button?: number;
  preventDefault: () => void;
};

export function shouldInterceptLinkClick(e: LinkClickEvent): boolean {
  return (
    !e.defaultPrevented &&
    !e.metaKey &&
    !e.ctrlKey &&
    !e.shiftKey &&
    !e.altKey &&
    e.button === 0
  );
}

export async function handleGuardedNavigation(
  e: LinkClickEvent,
  href: string,
  onBeforeNavigate?: BeforeNavigateHandler,
  navigate: (target: string) => void = (target) => {
    window.location.assign(target);
  },
): Promise<boolean> {
  if (!onBeforeNavigate || !shouldInterceptLinkClick(e)) {
    return true;
  }

  const result = onBeforeNavigate(href);
  if (result === true) {
    return true;
  }

  e.preventDefault();
  if (result === false) {
    return false;
  }

  if (await result) {
    navigate(href);
    return true;
  }
  return false;
}

export type ClassroomLeaveGuardOptions = {
  recording: boolean;
  busy?: boolean;
  summaryGenerating?: boolean;
  unsaved: number;
  translationPending: number;
  hasPendingNotes: () => boolean;
  flushSaves: () => Promise<boolean>;
  flushNotes: () => Promise<boolean>;
  onBlocked?: (message: string) => void;
  onNotesFailed?: () => void;
};

export function guardClassroomLeave(
  options: ClassroomLeaveGuardOptions,
): boolean | Promise<boolean> {
  if (options.recording) {
    options.onBlocked?.("请先停止听讲，再离开当前课堂。");
    return false;
  }
  if (options.busy) {
    options.onBlocked?.("正在加载课堂数据，请稍候再离开当前课堂。");
    return false;
  }
  if (options.summaryGenerating) {
    options.onBlocked?.("正在生成课堂总结，请等待完成或停止后再离开当前课堂。");
    return false;
  }
  if (options.translationPending > 0) {
    options.onBlocked?.("正在等待翻译完成，请稍候再离开当前课堂。");
    return false;
  }
  const needsSaves = options.unsaved > 0;
  const needsNotes = options.hasPendingNotes();
  if (!needsSaves && !needsNotes) {
    return true;
  }
  return (async () => {
    if (needsSaves) {
      const saved = await options.flushSaves();
      if (!saved) {
        options.onBlocked?.(
          "仍有未保存的课堂转写，请等待同步完成或导出备份后再离开。",
        );
        return false;
      }
    }
    if (options.hasPendingNotes()) {
      const notesOk = await options.flushNotes();
      if (!notesOk) {
        options.onNotesFailed?.();
        return false;
      }
    }
    return true;
  })();
}
