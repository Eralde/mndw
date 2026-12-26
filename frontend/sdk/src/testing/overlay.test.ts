// @vitest-environment happy-dom
import {afterEach, describe, expect, it, vi} from 'vitest';
import {clearBody} from './dom.js';
import {createTestOverlay} from './overlay.js';

afterEach(() => {
  clearBody();
  vi.restoreAllMocks();
});

describe('createTestOverlay', () => {
  it('mounts open() content into the test DOM with its title and description', () => {
    const overlay = createTestOverlay();

    overlay.open({
      kind: 'modal',
      title: 'Edit host',
      description: 'Changes apply at once',
      mount: (target) => {
        target.innerHTML = '<input name="host" value="1.1.1.1"><button>Save</button>';
      },
    });

    const [layer] = overlay.openLayers;

    expect(overlay.root?.parentElement).toBe(document.body);
    expect(document.body.querySelector<HTMLInputElement>('input[name="host"]')?.value).toBe('1.1.1.1');
    expect(layer?.hostElement.getAttribute('role')).toBe('dialog');
    expect(layer?.hostElement.textContent).toContain('Edit host');
    expect(layer?.hostElement.textContent).toContain('Changes apply at once');
    expect(layer?.state).toBe('open');
    expect(layer?.options).toMatchObject({kind: 'modal', title: 'Edit host'});
  });

  it('lets the plugin close its own layer with a result after a click', async () => {
    const overlay = createTestOverlay();
    const session = overlay.open<{host: string}>({
      kind: 'modal',
      title: 'Edit',
      mount: (target, layer) => {
        const button = document.createElement('button');

        button.textContent = 'Save';

        button.addEventListener('click', () => layer.close({host: '8.8.8.8'}, 'action'));
        target.append(button);
      },
    });

    document.body.querySelector('button')?.click();

    await expect(session.closed).resolves.toEqual({reason: 'action', result: {host: '8.8.8.8'}});
    expect(overlay.openLayers).toEqual([]);
    expect(overlay.layers).toHaveLength(1);
    expect(overlay.layers[0]?.closeEvent?.reason).toBe('action');
    expect(document.body.querySelector('button')).toBeNull();
  });

  it('closes a layer from the test with a result, or cancels it', async () => {
    const overlay = createTestOverlay();
    const first = overlay.open<string>({kind: 'modal', mount: () => {}});
    const second = overlay.open<string>({kind: 'drawer', mount: () => {}});

    overlay.openLayers[0]?.close('done', 'action');
    overlay.openLayers[0]?.cancel();

    await expect(first.closed).resolves.toEqual({reason: 'action', result: 'done'});
    await expect(second.closed).resolves.toEqual({reason: 'escape', result: undefined});
  });

  it('cancels with another host reason', async () => {
    const overlay = createTestOverlay();
    const session = overlay.open({kind: 'modal', mount: () => {}});

    overlay.layers[0]?.cancel('outside-click');

    await expect(session.closed).resolves.toMatchObject({reason: 'outside-click'});
  });

  it('keeps createLayer layers opening until markReady and mounts into contentElement', () => {
    const overlay = createTestOverlay();
    const layer = overlay.createLayer({kind: 'popover', placement: 'bottom-start', className: 'menu'});

    layer.contentElement.textContent = 'Menu';

    expect(layer.state).toBe('opening');
    expect(layer.isOpen).toBe(true);
    expect(layer.hostElement.className).toBe('menu');
    expect(layer.hostElement.hasAttribute('role')).toBe(false);
    expect(document.body.textContent).toBe('Menu');

    layer.markReady();

    expect(layer.state).toBe('open');
    expect(overlay.layers[0]?.options.placement).toBe('bottom-start');
  });

  it('aborts the signal, runs the cleanup, then reports closed', async () => {
    const overlay = createTestOverlay();
    const order: string[] = [];
    const session = overlay.open({
      kind: 'modal',
      mount: (_target, layer, signal) => {
        layer.setCleanup(() => {
          order.push(`cleanup aborted=${signal.aborted}`);

          return Promise.resolve();
        });
        layer.onClose(() => order.push('listener'));
      },
    });

    session.close();
    expect(session.state).toBe('closing');

    await session.closed;
    order.push(`closed state=${session.state}`);

    expect(order).toEqual(['cleanup aborted=true', 'listener', 'closed state=closed']);
  });

  it('records update() titles and applies them to the shell', () => {
    const overlay = createTestOverlay();
    const session = overlay.open({kind: 'modal', title: 'Old', mount: () => {}});

    session.update({title: 'New', description: 'Why'});

    expect(overlay.layers[0]?.options).toMatchObject({title: 'New', description: 'Why'});
    expect(session.hostElement.textContent).toContain('New');
    expect(session.hostElement.textContent).toContain('Why');
  });

  it('closes a layer as mount-failed when mount throws or rejects, and records the error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});

    const overlay = createTestOverlay();
    const boom = new Error('boom');
    const sync = overlay.open({
      kind: 'modal',
      mount: () => {
        throw boom;
      },
    });
    const async = overlay.open({kind: 'modal', mount: () => Promise.reject(boom)});

    await expect(sync.closed).resolves.toMatchObject({reason: 'mount-failed'});
    await expect(async.closed).resolves.toMatchObject({reason: 'mount-failed'});
    expect(overlay.layers.map((layer) => layer.mountError)).toEqual([boom, boom]);
  });

  it('closeAll closes every open layer with reason api', async () => {
    const overlay = createTestOverlay();
    const a = overlay.open({kind: 'modal', mount: () => {}});
    const b = overlay.createLayer({kind: 'popover'});

    overlay.closeAll();

    await expect(a.closed).resolves.toMatchObject({reason: 'api'});
    await expect(b.closed).resolves.toMatchObject({reason: 'api'});
    expect(overlay.openLayers).toEqual([]);
  });

  it('keeps confirm pending until the test answers it', async () => {
    const overlay = createTestOverlay();
    const result = overlay.confirm({title: 'Remove?', danger: true});

    expect(overlay.confirms).toHaveLength(1);
    expect(overlay.confirms[0]?.options).toEqual({title: 'Remove?', danger: true});
    expect(overlay.confirms[0]?.settled).toBe(false);

    overlay.confirms[0]?.answer(true);

    await expect(result).resolves.toBe(true);
    expect(overlay.confirms[0]?.settled).toBe(true);
  });

  it('settles a pending confirm with false when its signal aborts', async () => {
    const overlay = createTestOverlay();
    const controller = new AbortController();
    const result = overlay.confirm({title: 'Delete?', signal: controller.signal});

    expect(overlay.confirms[0]?.settled).toBe(false);

    controller.abort();

    await expect(result).resolves.toBe(false);
    expect(overlay.confirms[0]?.settled).toBe(true);
  });

  it('settles a confirm with false at once when its signal is already aborted', async () => {
    const overlay = createTestOverlay();
    const controller = new AbortController();

    controller.abort();

    const result = overlay.confirm({title: 'Delete?', signal: controller.signal});

    expect(overlay.confirms[0]?.settled).toBe(true);

    await expect(result).resolves.toBe(false);
    expect(overlay.confirms).toHaveLength(1);
  });

  it('answers confirm from the preset and still records the call', async () => {
    const confirm = vi.fn(() => Promise.resolve(false));
    const overlay = createTestOverlay({confirm});

    await expect(overlay.confirm({title: 'Sure?'})).resolves.toBe(false);
    expect(confirm).toHaveBeenCalledWith({title: 'Sure?'});
    expect(overlay.confirms).toHaveLength(1);
  });

  it('settles a pending confirm with false on closeAll, like the host dismissing its confirm layer', async () => {
    const overlay = createTestOverlay();
    const answered = overlay.confirm({title: 'Delete?'});
    const kept = overlay.confirm({title: 'Keep?'});

    overlay.confirms[1]?.answer(true);
    overlay.closeAll();

    await expect(answered).resolves.toBe(false);
    await expect(kept).resolves.toBe(true);
    expect(overlay.confirms.map((entry) => entry.settled)).toEqual([true, true]);
    expect(overlay.layers).toEqual([]);
  });

  it('settles a pending confirm with false on dispose', async () => {
    const overlay = createTestOverlay();
    const answered = overlay.confirm({title: 'Delete?'});

    overlay.dispose();

    await expect(answered).resolves.toBe(false);
  });

  it('ignores answer() after the confirm settled', async () => {
    const overlay = createTestOverlay();
    const answered = overlay.confirm({title: 'Delete?'});

    overlay.closeAll();
    overlay.confirms[0]?.answer(true);

    await expect(answered).resolves.toBe(false);
  });

  it('rejects confirm() when the preset throws synchronously', async () => {
    const failure = new Error('preset broke');
    const overlay = createTestOverlay({
      confirm: () => {
        throw failure;
      },
    });

    await expect(overlay.confirm({title: 'Sure?'})).rejects.toBe(failure);
    expect(overlay.confirms[0]?.settled).toBe(true);
  });

  it('rejects confirm() when the preset rejects', async () => {
    const failure = new Error('preset rejected');
    const overlay = createTestOverlay({confirm: () => Promise.reject(failure)});

    await expect(overlay.confirm({title: 'Sure?'})).rejects.toBe(failure);
  });

  it('records showCloseButton as true by default, like the host', () => {
    const overlay = createTestOverlay();

    overlay.open({kind: 'modal', mount: () => {}});
    overlay.open({kind: 'modal', showCloseButton: false, mount: () => {}});

    expect(overlay.layers.map((layer) => layer.options.showCloseButton)).toEqual([true, false]);
  });

  it('re-attaches the container after the body was cleared', () => {
    const overlay = createTestOverlay();

    overlay.createLayer({kind: 'popover'});
    clearBody();

    overlay.createLayer({kind: 'popover'}).contentElement.textContent = 'again';

    expect(document.body.textContent).toBe('again');
  });

  it('dispose closes layers as plugin-unmount, removes the container and rejects new layers', async () => {
    const overlay = createTestOverlay();
    const session = overlay.open({kind: 'modal', mount: () => {}});

    overlay.dispose();

    await expect(session.closed).resolves.toMatchObject({reason: 'plugin-unmount'});
    expect(document.body.querySelector('[data-mndw-test-overlay]')).toBeNull();
    expect(() => overlay.open({kind: 'modal', mount: () => {}})).toThrow('disposed');
  });

  it('does not touch the DOM until a layer opens', () => {
    const overlay = createTestOverlay();

    expect(overlay.root).toBeUndefined();
    expect(document.body.children).toHaveLength(0);
  });
});
