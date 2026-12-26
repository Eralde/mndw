const VIEWS = [
  {label: 'Show chart', icon: 'activity', pressed: true},
  {label: 'Show details', icon: 'info', pressed: false},
] as const;

const VARIANTS = ['ghost', 'raised'] as const;

/**
 * The page owns the toggle state: each click computes the next value from `shown` and writes it back to the host as
 * `aria-pressed`. The button only draws what it is told.
 */
export function mount(root: HTMLElement): void {
  const toolbar = document.createElement('div');

  toolbar.style.display = 'flex';
  toolbar.style.flexWrap = 'wrap';
  toolbar.style.gap = 'var(--mndw-space-2)';

  for (const variant of VARIANTS) {
    for (const view of VIEWS) {
      const button = document.createElement('mndw-button');
      const icon = document.createElement('mndw-icon');
      let shown: boolean = view.pressed;

      button.setAttribute('variant', variant);
      button.setAttribute('size', 'sm');
      button.setAttribute('aria-label', view.label);
      button.setAttribute('aria-pressed', String(shown));
      icon.setAttribute('name', view.icon);
      button.appendChild(icon);
      button.addEventListener(
        'click',
        () => {
          shown = !shown;

          button.setAttribute('aria-pressed', String(shown));
        },
      );
      toolbar.appendChild(button);
    }
  }

  root.appendChild(toolbar);
}
