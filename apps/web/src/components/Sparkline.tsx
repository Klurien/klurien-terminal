interface SparklineProps {
  values: number[];
  width?: number;
  height?: number;
  tone?: "up" | "down" | "auto";
}

export default function Sparkline({
  values,
  width = 120,
  height = 32,
  tone = "auto",
}: SparklineProps) {
  if (values.length < 2) return <span className="sparkline-empty">—</span>;
  const minimum = Math.min(...values);
  const maximum = Math.max(...values);
  const span = maximum - minimum || 1;
  const points = values
    .map((value, index) => {
      const x = (index / (values.length - 1)) * (width - 2) + 1;
      const y = height - 2 - ((value - minimum) / span) * (height - 4);
      return `${x.toFixed(2)},${y.toFixed(2)}`;
    })
    .join(" ");
  const direction = tone === "auto" ? (values[values.length - 1] >= values[0] ? "up" : "down") : tone;
  return (
    <svg
      className={`sparkline is-${direction}`}
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
      aria-hidden="true"
      preserveAspectRatio="none"
    >
      <polyline
        points={points}
        fill="none"
        stroke="currentColor"
        strokeWidth="1.4"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}
