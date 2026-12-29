// @vitest-environment happy-dom
import {describe, expect, it, vi} from 'vitest';
import {InvalidAnnouncement} from './invalid-announcement.js';

function create(options: {ignored?: () => boolean} = {}) {
  const host = document.createElement('div');
  const requestUpdate = vi.fn();
  const announcement = new InvalidAnnouncement(
    host,
    {
      requestUpdate,
      isFocusOutIgnored: options.ignored,
    },
  );

  document.body.append(host);

  return {host, requestUpdate, announcement};
}

describe('InvalidAnnouncement touch', () => {
  it.each(['input', 'change', 'invalid'])('is touched by a %s event on the host', (type) => {
    const {host, announcement, requestUpdate} = create();

    expect(announcement.isTouched).toBe(false);

    host.dispatchEvent(new Event(type));

    expect(announcement.isTouched).toBe(true);
    expect(requestUpdate).toHaveBeenCalledTimes(1);

    host.dispatchEvent(new Event(type));

    expect(requestUpdate).toHaveBeenCalledTimes(1);
  });

  it('is touched when focus leaves the host, and not when it moves inside', () => {
    const {host, announcement} = create();
    const inside = document.createElement('button');
    const outside = document.createElement('button');

    host.append(inside);
    document.body.append(outside);

    host.dispatchEvent(new FocusEvent('focusout', {relatedTarget: inside}));
    host.dispatchEvent(new FocusEvent('focusout', {relatedTarget: host}));

    expect(announcement.isTouched).toBe(false);

    host.dispatchEvent(new FocusEvent('focusout', {relatedTarget: outside}));

    expect(announcement.isTouched).toBe(true);
  });

  it('treats focus going nowhere as leaving', () => {
    const {host, announcement} = create();

    host.dispatchEvent(new FocusEvent('focusout', {relatedTarget: null}));

    expect(announcement.isTouched).toBe(true);
  });

  it('ignores a focus move the control marks as not leaving', () => {
    const {host, announcement} = create({ignored: () => true});

    host.dispatchEvent(new FocusEvent('focusout', {relatedTarget: null}));

    expect(announcement.isTouched).toBe(false);
  });

  it('starts over on reset', () => {
    const {host, announcement, requestUpdate} = create();

    host.dispatchEvent(new Event('invalid'));
    announcement.reset();

    expect(announcement.isTouched).toBe(false);
    expect(requestUpdate).toHaveBeenCalledTimes(2);
  });

  it('keeps listening after the host moved in the tree', () => {
    const {host, announcement} = create();

    host.remove();
    document.body.append(host);
    host.dispatchEvent(new Event('change'));

    expect(announcement.isTouched).toBe(true);
  });
});

describe('InvalidAnnouncement author word', () => {
  it.each([
    [null, null],
    ['true', true],
    ['false', false],
    ['', true],
  ])('reads aria-invalid=%s as %s', (attribute, expected) => {
    const {host, announcement} = create();

    if (attribute !== null) {
      host.setAttribute('aria-invalid', attribute);
    }

    expect(announcement.authored).toBe(expected);
  });
});
