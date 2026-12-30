// @vitest-environment happy-dom
import {afterEach, beforeEach, describe, expect, it} from 'vitest';
import {SelectionClickGuard} from './selection-click.js';
import {clearSelection, pointerClick, pointerDown, selectText} from './selection-click.test-support.js';

// happy-dom has no layout, so no drag ever makes a selection here, and its `Selection.containsNode` answers yes for
// a node the range does not reach. The tests set the selection by hand to say what the drag made. What a real
// pointer does (hit testing, the target of the click after a drag, the highlight) is left to the e2e spec.

describe('SelectionClickGuard', () => {
  let host: HTMLElement;
  let label: Text;
  let other: Text;
  let verdicts: boolean[];

  // The guard is asked from a click listener, the way the controls ask it.
  const watch = (element: HTMLElement): void => {
    const guard = new SelectionClickGuard(element);
    const ask = (event: MouseEvent): void => {
      verdicts.push(guard.endsSelection(event, element));
    };

    element.addEventListener('click', ask);
  };

  beforeEach(() => {
    document.body.innerHTML = '<p id="other">Some other text</p><div id="host">Guest network</div>';

    host = document.getElementById('host') as HTMLElement;
    label = host.firstChild as Text;
    other = (document.getElementById('other') as HTMLElement).firstChild as Text;
    verdicts = [];

    watch(host);
  });

  afterEach(clearSelection);

  it('swallows the click that ends a drag over the label text', () => {
    pointerDown(host, 10, 10);
    selectText(label, 0, 5);
    pointerClick(host, 60, 10);

    expect(verdicts).toEqual([true]);
  });

  it('lets a click through when the pointer moved but selected nothing', () => {
    pointerDown(host, 10, 10);
    pointerClick(host, 40, 12);

    expect(verdicts).toEqual([false]);
  });

  it('counts only a distance of 3 pixels or more as a drag', () => {
    selectText(label, 0, 5);
    pointerDown(host, 10, 10);
    pointerClick(host, 12, 10);
    pointerDown(host, 10, 10);
    pointerClick(host, 12, 12);
    pointerDown(host, 10, 10);
    pointerClick(host, 13, 10);
    pointerDown(host, 10, 10);
    pointerClick(host, 10, 7);

    expect(verdicts).toEqual([false, false, true, true]);
  });

  it('does not take rounding between a fractional press and its click for a drag', () => {
    selectText(label, 0, 5);
    pointerDown(host, 10.5, 10.4);
    pointerClick(host, 10, 10);

    expect(verdicts).toEqual([false]);
  });

  it('lets a double click through although the browser selected a word', () => {
    pointerDown(host, 10, 10);
    pointerClick(host, 10, 10, 1);
    pointerDown(host, 10, 10);
    selectText(label, 0, 5);
    pointerClick(host, 10, 10, 2);

    expect(verdicts).toEqual([false, false]);
  });

  it('lets a double click through when the pointer moved during its second press', () => {
    pointerDown(host, 10, 10);
    pointerClick(host, 10, 10, 1);
    pointerDown(host, 10, 10);
    selectText(label, 0, 5);
    pointerClick(host, 60, 10, 2);

    expect(verdicts).toEqual([false, false]);
  });

  it('lets a click on the control through while the label keeps an older selection', () => {
    selectText(label, 0, 5);
    pointerDown(host, 10, 10);
    pointerClick(host, 10, 10);

    expect(verdicts).toEqual([false]);
  });

  it('lets a click through while other text of the page is selected', () => {
    pointerDown(host, 10, 10);
    selectText(other, 0, 4);
    pointerClick(host, 60, 10);

    expect(verdicts).toEqual([false]);
  });

  it('never swallows a click made from code, from the keyboard or by an outer label', () => {
    pointerDown(host, 10, 10);
    selectText(label, 0, 5);
    host.click();

    expect(verdicts).toEqual([false]);
  });

  it('forgets a press once its click has come', () => {
    pointerDown(host, 10, 10);
    selectText(label, 0, 5);
    pointerClick(host, 60, 10);
    pointerClick(host, 60, 10);

    expect(verdicts).toEqual([true, false]);
  });

  it('keeps the plain click for a touch', () => {
    pointerDown(host, 10, 10, 'touch');
    selectText(label, 0, 5);
    pointerClick(host, 60, 10);

    expect(verdicts).toEqual([false]);
  });

  it('asks the shadow root for the selection when the control lives in one', () => {
    const container = document.createElement('div');
    const root = container.attachShadow({mode: 'open'});
    const control = document.createElement('div');
    const range = document.createRange();

    control.textContent = 'inside';

    root.append(control);
    document.body.append(container);
    range.selectNodeContents(control);

    // The document reports nothing for text inside a shadow root, which is what Chrome does; the root has it.
    Object.defineProperty(
      root,
      'getSelection',
      {value: () => ({isCollapsed: false, rangeCount: 1, getRangeAt: () => range})},
    );

    watch(control);
    pointerDown(control, 10, 10);
    pointerClick(control, 60, 10);

    expect(verdicts).toEqual([true]);
  });
});
