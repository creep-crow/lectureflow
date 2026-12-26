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

export type UpdateTranscriptAnnouncementInput = {
  sessionKey: string | null;
  segments: readonly TranscriptAnnouncementSegment[];
  isLiveCapture: boolean;
  showTranslation?: boolean;
};

export type TranscriptAnnouncementTracker = {
  readonly initialized: boolean;
  readonly sessionKey: string | null;
  readonly lastSegmentId: string | null;
  readonly seenIds: ReadonlySet<string>;
  update(input: UpdateTranscriptAnnouncementInput): string | null;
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

function findUnseenTailStart(
  segments: readonly TranscriptAnnouncementSegment[],
  seenIds: ReadonlySet<string>,
): number {
  let firstNewIndex = segments.length - 1;
  while (firstNewIndex > 0 && !seenIds.has(segments[firstNewIndex - 1].id)) {
    firstNewIndex -= 1;
  }
  return firstNewIndex;
}

/**
 * Stateful incremental tracker that owns a mutable seenIds set and scans only
 * the unseen tail slice in O(k) time (and O(1) on in-place draft updates or
 * semantic merges where the tail segment ID is already known).
 */
export function createTranscriptAnnouncementTracker(): TranscriptAnnouncementTracker {
  let initialized = false;
  let currentSessionKey: string | null = null;
  let lastSegmentId: string | null = null;
  let lastSegmentCount = 0;
  let lastSegmentsRef: readonly TranscriptAnnouncementSegment[] | null = null;
  let wasLiveCapture = false;
  let nonLiveOutOfOrder = false;
  const seenIds = new Set<string>();

  return {
    get initialized() {
      return initialized;
    },
    get sessionKey() {
      return currentSessionKey;
    },
    get lastSegmentId() {
      return lastSegmentId;
    },
    get seenIds(): ReadonlySet<string> {
      return seenIds;
    },
    update({
      sessionKey,
      segments,
      isLiveCapture,
      showTranslation = false,
    }: UpdateTranscriptAnnouncementInput): string | null {
      const length = segments.length;
      const tailId = length > 0 ? segments[length - 1].id : null;

      if (!initialized || currentSessionKey !== sessionKey) {
        seenIds.clear();
        for (let i = 0; i < length; i += 1) {
          seenIds.add(segments[i].id);
        }
        initialized = true;
        currentSessionKey = sessionKey;
        lastSegmentId = tailId;
        lastSegmentCount = length;
        lastSegmentsRef = segments;
        wasLiveCapture = isLiveCapture;
        nonLiveOutOfOrder = false;
        return "";
      }

      if (!isLiveCapture) {
        wasLiveCapture = false;
        if (length === 0) {
          if (lastSegmentCount !== 0 || lastSegmentId !== null) {
            nonLiveOutOfOrder = true;
            lastSegmentId = null;
            lastSegmentCount = 0;
          }
          lastSegmentsRef = segments;
          return null;
        }

        if (!seenIds.has(tailId!)) {
          const firstNewIndex = findUnseenTailStart(segments, seenIds);
          if (
            firstNewIndex !== lastSegmentCount ||
            (firstNewIndex > 0 &&
              segments[firstNewIndex - 1].id !== lastSegmentId)
          ) {
            nonLiveOutOfOrder = true;
          }
          for (let i = firstNewIndex; i < length; i += 1) {
            seenIds.add(segments[i].id);
          }
          lastSegmentId = tailId;
          lastSegmentCount = length;
          lastSegmentsRef = segments;
          return null;
        }

        if (
          lastSegmentId !== tailId ||
          lastSegmentCount !== length ||
          lastSegmentsRef !== segments
        ) {
          nonLiveOutOfOrder = true;
          lastSegmentId = tailId;
          lastSegmentCount = length;
        }
        lastSegmentsRef = segments;
        return null;
      }

      const transitionedToLive = !wasLiveCapture;
      wasLiveCapture = true;
      const shouldReseedOnLiveTransition =
        transitionedToLive && nonLiveOutOfOrder;
      if (shouldReseedOnLiveTransition) {
        nonLiveOutOfOrder = false;
      }

      if (length === 0) {
        lastSegmentId = null;
        lastSegmentCount = 0;
        lastSegmentsRef = segments;
        return null;
      }

      if (seenIds.has(tailId!)) {
        if (shouldReseedOnLiveTransition) {
          for (let i = 0; i < length; i += 1) {
            seenIds.add(segments[i].id);
          }
        }
        lastSegmentId = tailId;
        lastSegmentCount = length;
        lastSegmentsRef = segments;
        return null;
      }

      const firstNewIndex = findUnseenTailStart(segments, seenIds);
      if (shouldReseedOnLiveTransition && firstNewIndex > 0) {
        for (let i = 0; i < firstNewIndex; i += 1) {
          seenIds.add(segments[i].id);
        }
      }

      let announcement = "";
      for (let i = firstNewIndex; i < length; i += 1) {
        const segment = segments[i];
        if (seenIds.has(segment.id)) continue;
        seenIds.add(segment.id);
        const formatted = formatTranscriptAnnouncement(
          segment,
          showTranslation,
        );
        if (formatted) {
          announcement = announcement
            ? `${announcement} ${formatted}`
            : formatted;
        }
      }

      lastSegmentId = tailId;
      lastSegmentCount = length;
      lastSegmentsRef = segments;
      return announcement || null;
    },
  };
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
  const length = segments.length;
  const tailId = length > 0 ? segments[length - 1].id : null;

  if (!state.initialized || state.sessionKey !== sessionKey) {
    const nextSeen = new Set<string>();
    for (let i = 0; i < length; i += 1) {
      nextSeen.add(segments[i].id);
    }
    return {
      nextState: {
        initialized: true,
        sessionKey,
        lastSegmentId: tailId,
        seenIds: nextSeen,
      },
      announcement: "",
    };
  }

  if (!isLiveCapture) {
    if (length === 0) {
      if (state.lastSegmentId === null) {
        return { nextState: state, announcement: null };
      }
      return {
        nextState: {
          initialized: true,
          sessionKey,
          lastSegmentId: null,
          seenIds: state.seenIds,
        },
        announcement: null,
      };
    }

    if (!state.seenIds.has(tailId!)) {
      const firstNewIndex = findUnseenTailStart(segments, state.seenIds);
      const nextSeen = new Set(state.seenIds);
      for (let i = firstNewIndex; i < length; i += 1) {
        nextSeen.add(segments[i].id);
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

    if (state.lastSegmentId === tailId) {
      return { nextState: state, announcement: null };
    }
    return {
      nextState: {
        initialized: true,
        sessionKey,
        lastSegmentId: tailId,
        seenIds: state.seenIds,
      },
      announcement: null,
    };
  }

  if (length === 0 || state.seenIds.has(tailId!)) {
    return { nextState: state, announcement: null };
  }

  const firstNewIndex = findUnseenTailStart(segments, state.seenIds);
  const nextSeen = new Set(state.seenIds);
  let announcement = "";
  for (let i = firstNewIndex; i < length; i += 1) {
    const segment = segments[i];
    if (nextSeen.has(segment.id)) continue;
    nextSeen.add(segment.id);
    const formatted = formatTranscriptAnnouncement(segment, showTranslation);
    if (formatted) {
      announcement = announcement ? `${announcement} ${formatted}` : formatted;
    }
  }

  return {
    nextState: {
      initialized: true,
      sessionKey,
      lastSegmentId: tailId,
      seenIds: nextSeen,
    },
    announcement: announcement || null,
  };
}
