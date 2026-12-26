import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import iconSpriteUrl from '../../src/icon/generated/sprite.svg?url&no-inline';
import {defineMndwUi} from '../../src/index';

defineMndwUi({iconSpriteUrl});

await Promise.all(
  [...document.querySelectorAll<HTMLElement & {updateComplete: Promise<boolean>}>(
    'mndw-accordion, mndw-accordion-item',
  )]
    .map(async (element) => element.updateComplete),
);

document.documentElement.dataset.ready = 'true';
