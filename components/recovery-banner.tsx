"use client";

import { AlertTriangle, X } from "lucide-react";
import {
  isAuthRecoveryError,
  type RecoveryError,
} from "@/lib/classroom-client";
import { shouldInterceptLinkClick } from "@/lib/navigation-guard";

export type RecoveryBannerProps = {
  error: RecoveryError | null;
  reconnectHref?: string;
  reconnectLabel?: string;
  reauthenticating?: boolean;
  onReconnect?: () => void;
  retryLabel?: string;
  retryDisabled?: boolean;
  onRetry?: () => void;
  secondaryLabel?: string;
  secondaryDisabled?: boolean;
  onSecondaryAction?: () => void;
  onDismiss?: () => void;
  className?: string;
};

export function RecoveryBanner({
  error,
  reconnectHref = "/signin-with-chatgpt?return_to=%2F",
  reconnectLabel = "重新连接本地课堂",
  reauthenticating = false,
  onReconnect,
  retryLabel = "重试",
  retryDisabled = false,
  onRetry,
  secondaryLabel,
  secondaryDisabled = false,
  onSecondaryAction,
  onDismiss,
  className,
}: RecoveryBannerProps) {
  if (!error) return null;

  const showReconnect = isAuthRecoveryError(error);
  const showSecondary = Boolean(onSecondaryAction && secondaryLabel);
  const bannerClassName = className
    ? `error-banner ${className}`
    : "error-banner";

  return (
    <div className={bannerClassName} role="alert">
      <div className="recovery-banner-message">
        <AlertTriangle
          size={17}
          className="recovery-banner-icon"
          aria-hidden="true"
        />
        <span>{error.message}</span>
      </div>
      {(showReconnect || onRetry || showSecondary || onDismiss) && (
        <div className="recovery-banner-actions">
          {showReconnect && (
            <a
              className="recovery-reconnect-link"
              href={reconnectHref}
              aria-disabled={reauthenticating ? "true" : undefined}
              onClick={(e) => {
                if (reauthenticating) {
                  e.preventDefault();
                  return;
                }
                if (onReconnect && shouldInterceptLinkClick(e)) {
                  e.preventDefault();
                  onReconnect();
                }
              }}
            >
              {reauthenticating ? "正在重新连接…" : reconnectLabel}
            </a>
          )}
          {onRetry && (
            <button
              type="button"
              className="outline-btn record-retry-btn"
              disabled={retryDisabled}
              onClick={onRetry}
            >
              {retryLabel}
            </button>
          )}
          {showSecondary && (
            <button
              type="button"
              className="outline-btn record-retry-btn recovery-secondary-btn"
              disabled={secondaryDisabled}
              onClick={onSecondaryAction}
            >
              {secondaryLabel}
            </button>
          )}
          {onDismiss && (
            <button
              type="button"
              className="icon-btn recovery-dismiss-btn"
              aria-label="关闭提示"
              onClick={onDismiss}
            >
              <X size={15} aria-hidden="true" />
            </button>
          )}
        </div>
      )}
    </div>
  );
}
