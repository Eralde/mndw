// @vitest-environment happy-dom
import {mount, unmount} from 'svelte';
import {createTranslator} from '@mndw/sdk/svelte';
import {createTestI18n} from '@mndw/sdk/testing';
import {afterEach, describe, expect, it, vi} from 'vitest';
import enCatalog from '../../i18n/en.json';
import SettingsForm from './SettingsForm.svelte';

let app: ReturnType<typeof mount> | null = null;
let host: HTMLElement | null = null;

afterEach(() => {
  if (app !== null) {
    void unmount(app);
    app = null;
  }

  host?.remove();
  host = null;
});

describe('SettingsForm', () => {
  it('matches its scoped selectors when the overlay mounts it outside the widget root', () => {
    // The host overlay mounts the form into its own shell body, so the widget
    // root is not an ancestor; the form root carries the plugin class itself.
    host = document.createElement('div');
    document.body.append(host);
    app = mount(SettingsForm, {
      target: host,
      props: {
        hosts: [],
        selectedMac: '',
        translator: createTranslator(createTestI18n(enCatalog)),
        onSelect: vi.fn(),
        onClose: vi.fn(),
      },
    });

    expect(host.querySelector('.device-traffic-widget.settings-form')).not.toBeNull();
    expect(host.querySelector('.device-traffic-widget .actions')).not.toBeNull();
  });
});
