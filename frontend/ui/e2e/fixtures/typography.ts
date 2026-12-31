import '@mndw/sdk/tokens.css';
import '../../src/styles/kit.css';
import {defineMndwUi} from '../../src/index';

defineMndwUi();

await Promise.all(
  [...document.querySelectorAll<HTMLElement & {updateComplete: Promise<boolean>}>(
    'mndw-checkbox, mndw-input, mndw-textarea',
  )]
    .map(async (element) => element.updateComplete),
);

document.documentElement.dataset.ready = 'true';
