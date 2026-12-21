export function dispatchNativeInput(host: HTMLElement): void {
  host.dispatchEvent(new InputEvent('input', {bubbles: true, composed: true}));
}

export function dispatchNativeChange(host: HTMLElement): void {
  host.dispatchEvent(new Event('change', {bubbles: true}));
}

export function dispatchNativeCommit(host: HTMLElement): void {
  dispatchNativeInput(host);
  dispatchNativeChange(host);
}
