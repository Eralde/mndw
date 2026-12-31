// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {type App as VueApp, createApp} from 'vue';
import {createTestI18n} from '@mndw/sdk/testing';
import {useTranslator} from '@mndw/sdk/vue';
import SectionSettings from './SectionSettings.vue';

type MndwSwitchHost = HTMLElement & {checked: boolean};

let host: HTMLElement;
let app: VueApp | null = null;

afterEach(() => {
  app?.unmount();

  app = null;

  host?.remove();
});

function mountSettings(onChange: ReturnType<typeof vi.fn>): void {
  host = document.createElement('div');

  document.body.append(host);

  app = createApp(
    SectionSettings,
    {
      visibility: {cpu: true, ram: false, identity: true},
      onChange,
      translator: useTranslator(createTestI18n({
        sections: 'Sections',
        cpu: 'CPU',
        ram: 'RAM',
        identity: 'Identity',
      })),
    },
  );

  app.mount(host);
}

describe('SectionSettings', () => {
  it('renders all section visibility controls', () => {
    mountSettings(vi.fn());

    expect(host.querySelectorAll('mndw-switch')).toHaveLength(3);
    expect(host.textContent).toContain('Sections');
  });

  it('forwards switch changes using section keys', () => {
    const onChange = vi.fn();

    mountSettings(onChange);

    const toggle = host.querySelector<MndwSwitchHost>('mndw-switch');

    if (toggle === null) {
      throw new Error('section switch was not rendered');
    }

    toggle.checked = false;

    toggle.dispatchEvent(new Event('change', {bubbles: true}));

    expect(onChange).toHaveBeenCalledWith('cpu', false);
  });
});
