export function quantizeMicLevel(level: number): number {
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  return Math.min(100, Math.max(0, Math.round((clamped * 100) / 5) * 5));
}

export type MicLevelMeterProps = {
  level: number;
  label?: string;
};

export function MicLevelMeter({
  level,
  label = "麦克风音量",
}: MicLevelMeterProps) {
  const clamped = Number.isFinite(level) ? Math.min(1, Math.max(0, level)) : 0;
  const valueNow = quantizeMicLevel(clamped);

  return (
    <div
      className="level-meter"
      role="meter"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={valueNow}
    >
      <i style={{ width: `${clamped * 100}%` }} />
    </div>
  );
}
