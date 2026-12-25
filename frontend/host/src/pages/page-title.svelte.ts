export interface PageTitleOverride {
  readonly pluginName: string;
  readonly title: string;
}

let pageTitleOverride = $state<PageTitleOverride | null>(null);

export function getPageTitleOverride(): PageTitleOverride | null {
  return pageTitleOverride;
}

export function setPageTitleOverride(pluginName: string, title: string): void {
  pageTitleOverride = {pluginName, title};
}

export function clearPageTitleOverride(pluginName: string): void {
  if (pageTitleOverride?.pluginName === pluginName) {
    pageTitleOverride = null;
  }
}
