import '@mndw/sdk/tokens.css';
import {defineMndwUi} from '@mndw/ui';
import iconSpriteUrl from '@mndw/ui/icons.svg?url&no-inline';
import '@mndw/ui/styles.css';
import '../src/styles/global.css';
import {mount} from 'svelte';
import {createHostServices} from '../src/host-services.js';
import {createHostServicesContext} from '../src/host-services-context.js';
import ServicesPanel from '../src/pages/opkg/ServicesPanel.svelte';
import {appState} from '../src/state/app.svelte.js';

// The panel decides its layout by its own width, so the test sets the width of the box and not of the window.
const params = new URLSearchParams(location.search);
const panel = document.getElementById('panel') as HTMLElement;

panel.style.width = `${params.get('width') ?? '360'}px`;
document.documentElement.style.fontSize = params.get('text') ?? '';
document.documentElement.dataset.mndwDensity = params.get('density') ?? 'touch';

const services = createHostServices();
const locale = services.locale.initLocale();

defineMndwUi({overlay: services.overlay, initialLocale: locale, iconSpriteUrl});
services.theme.initTheme();

appState.locale = services.locale.getLocale();

mount(ServicesPanel, {target: panel, context: createHostServicesContext(services)});
