import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import iconSpriteUrl from '../../src/icon/generated/sprite.svg?url&no-inline';
import {defineMndwUi} from '../../src/index';

defineMndwUi({iconSpriteUrl});

// The spec reads how often a control reported a change from `data-changes`.
for (const control of document.querySelectorAll<HTMLElement>('mndw-switch, mndw-checkbox, mndw-radio-group')) {
  const count = (): void => {
    control.dataset.changes = String(Number(control.dataset.changes) + 1);
  };

  control.dataset.changes = '0';

  control.addEventListener('change', count);
}

document.documentElement.dataset.ready = 'true';
