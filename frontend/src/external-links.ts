// The native shell routes external links through the same URL checks as SI.
// Leave normal navigation and clicks handled by the source itself alone.
export function externalLinkClick(event: MouseEvent): string | undefined {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.altKey) return;
  const link = event.composedPath().find((node) => node instanceof HTMLAnchorElement);
  if (!(link instanceof HTMLAnchorElement) || !link.href) return;
  if (link.target !== "_blank" && !event.ctrlKey && !event.shiftKey) return;
  event.preventDefault();
  return link.href;
}
