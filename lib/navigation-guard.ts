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
