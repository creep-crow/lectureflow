"use client";

import {
  createContext,
  useContext,
  useMemo,
  type ComponentProps,
  type ReactNode,
} from "react";
import {
  handleGuardedNavigation,
  type BeforeNavigateHandler,
} from "@/lib/navigation-guard";

export type NavigationGuardContextValue = {
  onBeforeNavigate?: BeforeNavigateHandler;
  locked?: boolean;
  lockedReason?: string;
  onLockedClick?: () => void;
};

const NavigationGuardContext = createContext<NavigationGuardContextValue>({});

export function NavigationGuardProvider({
  onBeforeNavigate,
  locked = false,
  lockedReason,
  onLockedClick,
  children,
}: {
  onBeforeNavigate?: BeforeNavigateHandler;
  locked?: boolean;
  lockedReason?: string;
  onLockedClick?: () => void;
  children: ReactNode;
}) {
  const value = useMemo(
    () => ({ onBeforeNavigate, locked, lockedReason, onLockedClick }),
    [onBeforeNavigate, locked, lockedReason, onLockedClick],
  );
  return (
    <NavigationGuardContext.Provider value={value}>
      {children}
    </NavigationGuardContext.Provider>
  );
}

export type ClassroomLinkProps = ComponentProps<"a"> & {
  locked?: boolean;
  lockedReason?: string;
};

// Use native navigation when unlocked: the pinned framework's production Link shim
// can lose dynamic navigation exports during bundling. All classroom data is persisted.
export default function ClassroomLink({
  onClick,
  href,
  className,
  title,
  locked: lockedProp,
  lockedReason: lockedReasonProp,
  "aria-disabled": ariaDisabledProp,
  ...props
}: ClassroomLinkProps) {
  const {
    onBeforeNavigate,
    locked: contextLocked,
    lockedReason: contextLockedReason,
    onLockedClick,
  } = useContext(NavigationGuardContext);
  const isLocked = Boolean(lockedProp ?? contextLocked);
  const resolvedTitle = isLocked
    ? lockedReasonProp || contextLockedReason || title
    : title;
  const resolvedClassName = isLocked
    ? className
      ? `${className} is-locked`
      : "is-locked"
    : className;

  return (
    <a
      {...props}
      href={href}
      className={resolvedClassName}
      title={resolvedTitle}
      aria-disabled={isLocked ? "true" : ariaDisabledProp}
      onClick={(e) => {
        if (isLocked) {
          e.preventDefault();
          if (onLockedClick) {
            onLockedClick();
          } else if (href && onBeforeNavigate) {
            void onBeforeNavigate(href);
          }
          return;
        }
        onClick?.(e);
        if (href && onBeforeNavigate) {
          void handleGuardedNavigation(e, href, onBeforeNavigate);
        }
      }}
    />
  );
}
