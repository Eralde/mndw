const STYLE_ID = 'mndw-reorder-styles';

const STYLE_TEXT = `
:where([data-mndw-reorder-root] [data-mndw-reorder-handle]) {
  cursor: grab;
  touch-action: none;
  user-select: none;
}
:where([data-mndw-reorder-root] [data-mndw-reorder-handle])::part(button) {
  cursor: grab;
}
:where([data-mndw-reorder-root][data-mndw-reorder-active] [data-mndw-reorder-dragging] [data-mndw-reorder-handle]) {
  cursor: grabbing;
}
:where([data-mndw-reorder-root][data-mndw-reorder-active] [data-mndw-reorder-dragging] [data-mndw-reorder-handle])::part(button) {
  cursor: grabbing;
}
:where([data-mndw-reorder-root][data-mndw-reorder-active]) {
  cursor: grabbing;
  user-select: none;
}
:where([data-mndw-reorder-root] [data-mndw-reorder-dragging]) {
  opacity: 0.4;
}
:where([data-mndw-reorder-root] [data-mndw-reorder-target]) {
  outline: var(--mndw-border-w) dashed var(--mndw-accent);
  outline-offset: var(--mndw-space-1);
  border-radius: var(--mndw-radius-md);
}
.mndw-reorder-layer {
  position: fixed;
  inset: 0;
  z-index: 2147483647;
  color: inherit;
  pointer-events: none;
  overflow: visible;
  border: 0;
  padding: 0;
  margin: 0;
  background: transparent;
}
.mndw-reorder-line {
  position: fixed;
  height: calc(var(--mndw-border-w) * 2);
  border-radius: var(--mndw-radius-sm);
  background: var(--mndw-accent);
  transform: translateY(-50%);
}
.mndw-reorder-preview {
  position: fixed;
  top: 0;
  left: 0;
  margin: 0;
  pointer-events: none;
  box-sizing: border-box;
  outline: var(--mndw-border-w) solid var(--mndw-accent);
  border-radius: var(--mndw-radius-md);
  box-shadow: var(--mndw-shadow-2);
  background: var(--mndw-surface-raised);
}
ul.mndw-reorder-preview {
  list-style: none;
  padding: 0;
}
.mndw-reorder-live-region {
  position: absolute;
  width: 1px;
  height: 1px;
  padding: 0;
  margin: -1px;
  overflow: hidden;
  clip: rect(0, 0, 0, 0);
  white-space: nowrap;
  border: 0;
}
@media (forced-colors: active) {
  .mndw-reorder-line {
    background: Highlight;
  }
}
`;

const installedRoots = new WeakSet<Document | ShadowRoot>();

const installStyles = (styleRoot: Document | ShadowRoot): void => {
  if (installedRoots.has(styleRoot) || styleRoot.querySelector(`#${STYLE_ID}`) !== null) {
    installedRoots.add(styleRoot);

    return;
  }

  const style = document.createElement('style');

  style.id = STYLE_ID;
  style.textContent = STYLE_TEXT;

  if (styleRoot.nodeType === Node.DOCUMENT_NODE) {
    const ownerDocument = styleRoot as Document;

    (ownerDocument.head ?? ownerDocument.documentElement).append(style);
  } else {
    styleRoot.append(style);
  }

  installedRoots.add(styleRoot);
};

export const ensureReorderStyles = (list: HTMLElement): void => {
  const root = list.getRootNode();
  const styleRoot = root instanceof ShadowRoot ? root : document;

  installStyles(styleRoot);

  if (styleRoot !== document) {
    installStyles(document);
  }
};
