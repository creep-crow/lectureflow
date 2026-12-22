export type TranscriptAnnouncementSegment = {
  id: string;
  english: string;
  chinese?: string;
};

export type TranscriptAnnouncementState = {
  initialized: boolean;
  sessionKey: string | null;
  lastSegmentId: string | null;
  seenIds: ReadonlySet<string>;
};

export type ResolveTranscriptAnnouncementInput = {
  state: TranscriptAnnouncementState;
  sessionKey: string | null;
  segments: readonly TranscriptAnnouncementSegment[];
  isLiveCapture: boolean;
  showTranslation?: boolean;
};

export type ResolveTranscriptAnnouncementResult = {
  nextState: TranscriptAnnouncementState;
  /**
   * Non-null string to write into the polite live status region ("" clears
   * stale announcements on session switches); null means leave unchanged.
   */
  announcement: string | null;
};

export function createTranscriptAnnouncementState(): TranscriptAnnouncementState {
  return {
    initialized: false,
    sessionKey: null,
    lastSegmentId: null,
    seenIds: new Set<string>(),
  };
}

export function formatTranscriptAnnouncement(
  segment: TranscriptAnnouncementSegment,
  showTranslation = false,
): string {
  const english = segment.english.trim();
  const chinese = showTranslation ? (segment.chinese?.trim() ?? "") : "";
  if (english && chinese) {
    return `${english} ${chinese}`;
  }
  return english || chinese;
}

/**
 * Tracks finalized transcript segment IDs per active classroom session and
 * returns a polite announcement only when a new finalized segment appends
 * during live capture. Initial hydration, classroom switches, demo loads,
 * idle refreshes, translation updates on already-seen segments, and scroll
 * virtualization never trigger re-announcements.
 */
export function resolveTranscriptAnnouncement({
  state,
  sessionKey,
  segments,
  isLiveCapture,
  showTranslation = false,
}: ResolveTranscriptAnnouncementInput): ResolveTranscriptAnnouncementResult {
  const tailId = segments.length ? segments[segments.length - 1].id : null;

  if (!state.initialized || state.sessionKey !== sessionKey) {
    return {
      nextState: {
        initialized: true,
        sessionKey,
        lastSegmentId: tailId,
        seenIds: new Set(segments.map((segment) => segment.id)),
      },
      announcement: "",
    };
  }

  if (!isLiveCapture) {
    let changed = state.lastSegmentId !== tailId;
    if (!changed) {
      for (const segment of segments) {
        if (!state.seenIds.has(segment.id)) {
          changed = true;
          break;
        }
      }
    }
    if (!changed) {
      return { nextState: state, announcement: null };
    }
    const nextSeen = new Set(state.seenIds);
    for (const segment of segments) {
      nextSeen.add(segment.id);
    }
    return {
      nextState: {
        initialized: true,
        sessionKey,
        lastSegmentId: tailId,
        seenIds: nextSeen,
      },
      announcement: null,
    };
  }

  const newlyAppended: TranscriptAnnouncementSegment[] = [];
  for (const segment of segments) {
    if (!state.seenIds.has(segment.id)) {
      newlyAppended.push(segment);
    }
  }

  if (!newlyAppended.length) {
    return { nextState: state, announcement: null };
  }

  const nextSeen = new Set(state.seenIds);
  for (const segment of newlyAppended) {
    nextSeen.add(segment.id);
  }

  const text = newlyAppended
    .map((segment) => formatTranscriptAnnouncement(segment, showTranslation))
    .filter(Boolean)
    .join(" ");

  return {
    nextState: {
      initialized: true,
      sessionKey,
      lastSegmentId: newlyAppended[newlyAppended.length - 1].id,
      seenIds: nextSeen,
    },
    announcement: text || null,
  };
}
