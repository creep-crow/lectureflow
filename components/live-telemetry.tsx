"use client";
import { memo, useEffect, useState, useSyncExternalStore } from "react";
import { formatTime } from "@/lib/classroom-types";

export const LevelMeter = memo(function LevelMeter({
  subscribe,
  getLevel,
}: {
  subscribe: (listener: () => void) => () => void;
  getLevel: () => number;
}) {
  const level = useSyncExternalStore(subscribe, getLevel, () => 0);
  return (
    <div className="level-meter" aria-label="麦克风音量">
      <i style={{ width: level * 100 + "%" }} />
    </div>
  );
});

export const RecordingTimer = memo(function RecordingTimer({
  running,
  baseMs,
  startedAt,
}: {
  running: boolean;
  baseMs: number;
  startedAt: number;
}) {
  const [tick, setTick] = useState({ startedAt: 0, deltaMs: 0 });
  useEffect(() => {
    if (!running || !startedAt) return;
    const timer = setInterval(() => {
      setTick({ startedAt, deltaMs: Math.max(0, Date.now() - startedAt) });
    }, 500);
    return () => clearInterval(timer);
  }, [running, startedAt]);
  const deltaMs =
    running && startedAt && tick.startedAt === startedAt ? tick.deltaMs : 0;
  return <span className="timer">{formatTime(baseMs + deltaMs)}</span>;
});
