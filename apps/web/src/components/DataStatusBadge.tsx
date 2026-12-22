import {
  DATA_STATUS_LABEL,
  describeStatus,
  shortProvider,
  type DataStatusInfo,
} from "@/lib/dataStatus";

interface DataStatusBadgeProps {
  info: DataStatusInfo | null;
  /** Include the provider name after the status label. */
  showProvider?: boolean;
  /** Only render the dot and status label, for dense table rows. */
  compact?: boolean;
  className?: string;
}

/**
 * A status chip that never relies on colour alone: the status word is always
 * present, and the full provider/timestamp/fallback detail is in the tooltip
 * and the accessible label.
 */
export default function DataStatusBadge({
  info,
  showProvider = false,
  compact = false,
  className = "",
}: DataStatusBadgeProps) {
  if (!info) {
    return (
      <span
        className={`data-status is-pending ${compact ? "is-compact" : ""} ${className}`}
        title="Waiting for the first observation from this source."
      >
        <span className="data-status-dot" aria-hidden="true" />
        <span className="data-status-label">PENDING</span>
      </span>
    );
  }
  const provider = shortProvider(info.provider);
  const label = DATA_STATUS_LABEL[info.status];
  const accessible = `${label}${provider ? ` from ${provider}` : ""}. ${describeStatus(info)}`;
  return (
    <span
      className={`data-status is-${info.status} ${compact ? "is-compact" : ""} ${className}`}
      title={describeStatus(info)}
      aria-label={accessible}
      role="status"
    >
      <span className="data-status-dot" aria-hidden="true" />
      <span className="data-status-label">{label}</span>
      {showProvider && provider ? <span className="data-status-provider">{provider}</span> : null}
    </span>
  );
}
