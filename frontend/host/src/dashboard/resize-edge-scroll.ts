import {GridStack} from 'gridstack';

interface GridStackRevision {
  GDRev?: string;
}

interface TemporaryBottomRoom {
  originalInlinePaddingBottom: string;
  basePaddingBottom: number;
  extraPaddingBottom: number;
}

interface PendingResizeStart {
  handle: HTMLElement;
  room: TemporaryBottomRoom;
}

interface ActiveResizeScroll {
  el: HTMLElement;
  pointerX: number;
  pointerY: number;
  frame: number | null;
  previousFrameTime: number | null;
  fractionalScroll: number;
  previousScrollBehavior: string;
  bottomRoom: TemporaryBottomRoom | null;
}

interface RegisteredScroller {
  scroller: HTMLElement;
  distance: number;
  nativeScrollBy: HTMLElement['scrollBy'];
  wrappedScrollBy: HTMLElement['scrollBy'];
  activeResizeScroll: ActiveResizeScroll | null;
  pendingResizeStart: PendingResizeStart | null;
  pointerX: number;
  pointerY: number;
  references: number;
  trackPointer: (event: MouseEvent) => void;
  prepareResizeStart: (event: Event) => void;
  releasePointer: () => void;
  suspendResizeScroll: () => void;
  handleVisibilityChange: () => void;
}

export const DASHBOARD_CELL_HEIGHT = 60;

const GRIDSTACK_REVISION = '12.6.0';
const MIN_SCROLL_PER_SECOND = 45;
const MAX_SCROLL_PER_SECOND = 840;
const MAX_FRAME_DELTA_MS = 50;
const RESIZE_SCROLL_SELECTOR = '.mndw-grid-scroll';
const RESIZE_HANDLE_SELECTOR = '.ui-resizable-handle';
const registeredScrollers = new Map<HTMLElement, RegisteredScroller>();
const noop = (): void => {};
let warnedUnsupportedGridStackRevision = false;

function getGridStackRevision(): string | undefined {
  return (GridStack as unknown as GridStackRevision).GDRev;
}

export function getResizeEdgeScrollSpeed(pointerY: number, height: number, distance = DASHBOARD_CELL_HEIGHT): number {
  const top = pointerY < distance;
  const bottom = pointerY > height - distance;

  if (!top && !bottom) {
    return 0;
  }

  const penetration = top ? distance - pointerY : distance - (height - pointerY);
  const progress = Math.max(0, Math.min(1, penetration / distance));
  const speed = MIN_SCROLL_PER_SECOND + (MAX_SCROLL_PER_SECOND - MIN_SCROLL_PER_SECOND) * progress ** 2;

  return top ? -speed : speed;
}

function applyTemporaryBottomRoom(scroller: HTMLElement, room: TemporaryBottomRoom): void {
  scroller.style.paddingBottom = `${room.basePaddingBottom + room.extraPaddingBottom}px`;
}

function createTemporaryBottomRoom(scroller: HTMLElement, distance: number): TemporaryBottomRoom {
  const originalInlinePaddingBottom = scroller.style.paddingBottom;
  const computedPaddingBottom = Number.parseFloat(getComputedStyle(scroller).paddingBottom);
  const basePaddingBottom = Number.isFinite(computedPaddingBottom) ? computedPaddingBottom : 0;
  const room: TemporaryBottomRoom = {
    originalInlinePaddingBottom,
    basePaddingBottom,
    extraPaddingBottom: Math.max(distance + 1, scroller.clientHeight - scroller.scrollHeight + distance + 1),
  };

  applyTemporaryBottomRoom(scroller, room);

  return room;
}

function removeTemporaryBottomRoom(scroller: HTMLElement, room: TemporaryBottomRoom): void {
  scroller.style.paddingBottom = room.originalInlinePaddingBottom;
}

function growTemporaryBottomRoom(registered: RegisteredScroller, room: TemporaryBottomRoom): void {
  room.extraPaddingBottom += registered.distance;

  applyTemporaryBottomRoom(registered.scroller, room);
}

function cancelScrollFrame(state: ActiveResizeScroll): void {
  if (state.frame !== null) {
    cancelAnimationFrame(state.frame);

    state.frame = null;
  }

  state.previousFrameTime = null;
}

function clearPendingResizeStart(registered: RegisteredScroller): void {
  const pending = registered.pendingResizeStart;

  if (pending === null) {
    return;
  }

  removeTemporaryBottomRoom(registered.scroller, pending.room);

  registered.pendingResizeStart = null;
}

function stopResizeScroll(registered: RegisteredScroller): void {
  const state = registered.activeResizeScroll;

  if (state === null) {
    return;
  }

  cancelScrollFrame(state);

  registered.scroller.style.scrollBehavior = state.previousScrollBehavior;

  if (state.bottomRoom !== null) {
    removeTemporaryBottomRoom(registered.scroller, state.bottomRoom);
  }

  registered.activeResizeScroll = null;
}

function applyScrollRequest(
  registered: RegisteredScroller,
  state: ActiveResizeScroll,
  requestedScroll: number,
): number | null {
  const scroller = registered.scroller;
  const scrollTop = scroller.scrollTop;
  let scrollLimit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);

  if (requestedScroll > 0 && state.bottomRoom !== null && scrollTop + requestedScroll >= scrollLimit) {
    growTemporaryBottomRoom(registered, state.bottomRoom);

    scrollLimit = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
  }

  if ((requestedScroll < 0 && scrollTop <= 0) || (requestedScroll > 0 && scrollTop >= scrollLimit)) {
    return null;
  }

  scroller.scrollTop = Math.max(0, Math.min(scrollLimit, scrollTop + requestedScroll));

  return scroller.scrollTop - scrollTop;
}

function dispatchResizeScrollEvents(state: ActiveResizeScroll): void {
  document.dispatchEvent(
    new MouseEvent(
      'mousemove',
      {
        bubbles: true,
        cancelable: true,
        buttons: 1,
        clientX: state.pointerX,
        clientY: state.pointerY,
      },
    ),
  );

  // GridStack hides resize handles after mouseout; re-enter the tile after each scroll to show its handle.
  state.el.dispatchEvent(
    new MouseEvent(
      'mouseover',
      {
        bubbles: true,
        clientX: state.pointerX,
        clientY: state.pointerY,
      },
    ),
  );
}

function scheduleScrollFrame(
  registered: RegisteredScroller,
  callback: FrameRequestCallback,
): void {
  const state = registered.activeResizeScroll;

  if (state === null) {
    return;
  }

  if (state.frame !== null) {
    return;
  }

  state.frame = requestAnimationFrame(callback);
}

function runResizeScrollFrame(registered: RegisteredScroller, state: ActiveResizeScroll, timestamp: number): void {
  if (registered.activeResizeScroll !== state) {
    return;
  }

  state.frame = null;

  if (!state.el.isConnected || !registered.scroller.isConnected) {
    stopResizeScroll(registered);

    return;
  }

  const pointerY = state.pointerY - registered.scroller.getBoundingClientRect().top;
  const speed = getResizeEdgeScrollSpeed(pointerY, registered.scroller.clientHeight, registered.distance);

  if (speed === 0) {
    return;
  }

  const frameDelta = state.previousFrameTime === null
    ? 1000 / 60
    : Math.min(MAX_FRAME_DELTA_MS, Math.max(0, timestamp - state.previousFrameTime));

  state.previousFrameTime = timestamp;

  const requestedScroll = speed * frameDelta / 1000 + state.fractionalScroll;

  if (requestedScroll === 0) {
    scheduleScrollFrame(registered, (nextTimestamp) => runResizeScrollFrame(registered, state, nextTimestamp));

    return;
  }

  const appliedScroll = applyScrollRequest(registered, state, requestedScroll);

  if (appliedScroll === null) {
    state.fractionalScroll = 0;

    return;
  }

  state.fractionalScroll = requestedScroll - appliedScroll;

  if (appliedScroll !== 0) {
    dispatchResizeScrollEvents(state);
  }

  scheduleScrollFrame(registered, (nextTimestamp) => runResizeScrollFrame(registered, state, nextTimestamp));
}

function updateResizeScroll(registered: RegisteredScroller, event: MouseEvent, el: HTMLElement): void {
  const state = registered.activeResizeScroll;

  if (state === null) {
    return;
  }

  if (state.el !== el) {
    return;
  }

  state.pointerX = event.clientX;
  state.pointerY = event.clientY;

  const pointerY = event.clientY - registered.scroller.getBoundingClientRect().top;

  if (getResizeEdgeScrollSpeed(pointerY, registered.scroller.clientHeight, registered.distance) === 0) {
    cancelScrollFrame(state);

    return;
  }

  scheduleScrollFrame(registered, (timestamp) => runResizeScrollFrame(registered, state, timestamp));
}

function prepareResizeStart(registered: RegisteredScroller, event: Event): void {
  if (event.type === 'mousedown' && (event as MouseEvent).button !== 0) {
    return;
  }

  const target = event.target;

  if (!(target instanceof Element)) {
    return;
  }

  const handle = target.closest<HTMLElement>(RESIZE_HANDLE_SELECTOR);

  if (handle === null || !registered.scroller.contains(handle)) {
    return;
  }

  const active = registered.activeResizeScroll;

  if (active?.el.isConnected === true) {
    return;
  }

  if (active !== null) {
    stopResizeScroll(registered);
  }

  if (registered.pendingResizeStart?.handle === handle) {
    return;
  }

  clearPendingResizeStart(registered);

  registered.pendingResizeStart = {handle, room: createTemporaryBottomRoom(registered.scroller, registered.distance)};
}

function releasePointer(registered: RegisteredScroller): void {
  clearPendingResizeStart(registered);

  const state = registered.activeResizeScroll;

  if (state !== null) {
    queueMicrotask(() => {
      if (registered.activeResizeScroll === state) {
        stopResizeScroll(registered);
      }
    });
  }
}

function suspendResizeScroll(registered: RegisteredScroller): void {
  clearPendingResizeStart(registered);

  const state = registered.activeResizeScroll;

  if (state !== null) {
    cancelScrollFrame(state);
  }
}

function createRegisteredScroller(scroller: HTMLElement, distance: number): RegisteredScroller {
  const nativeScrollBy: HTMLElement['scrollBy'] = Reflect.get(scroller, 'scrollBy');
  const registered: RegisteredScroller = {
    scroller,
    distance,
    nativeScrollBy,
    wrappedScrollBy: nativeScrollBy,
    activeResizeScroll: null,
    pendingResizeStart: null,
    pointerX: 0,
    pointerY: 0,
    references: 0,
    trackPointer: (): void => {},
    prepareResizeStart: (): void => {},
    releasePointer: (): void => {},
    suspendResizeScroll: (): void => {},
    handleVisibilityChange: (): void => {},
  };

  registered.trackPointer = (event): void => {
    registered.pointerX = event.clientX;
    registered.pointerY = event.clientY;

    const active = registered.activeResizeScroll;

    if (active !== null) {
      updateResizeScroll(registered, event, active.el);
    }
  };
  registered.prepareResizeStart = (event): void => prepareResizeStart(registered, event);
  registered.releasePointer = (): void => releasePointer(registered);
  registered.suspendResizeScroll = (): void => suspendResizeScroll(registered);
  registered.handleVisibilityChange = (): void => {
    if (document.hidden) {
      registered.suspendResizeScroll();
    }
  };
  // GridStack 12.6.0 requests smooth scrolling once per resize event; let this frame loop own active resize scrolling.
  registered.wrappedScrollBy = ((...args: unknown[]): void => {
    const active = registered.activeResizeScroll;

    if (active !== null) {
      scheduleScrollFrame(registered, (timestamp) => runResizeScrollFrame(registered, active, timestamp));

      return;
    }

    Reflect.apply(nativeScrollBy, scroller, args);
  }) as HTMLElement['scrollBy'];
  scroller.scrollBy = registered.wrappedScrollBy;

  scroller.addEventListener('mousedown', registered.prepareResizeStart, true);
  scroller.addEventListener('touchstart', registered.prepareResizeStart, true);
  document.addEventListener('mousemove', registered.trackPointer, true);
  document.addEventListener('mouseup', registered.releasePointer, true);
  document.addEventListener('touchend', registered.releasePointer, true);
  document.addEventListener('touchcancel', registered.releasePointer, true);
  document.addEventListener('visibilitychange', registered.handleVisibilityChange);
  window.addEventListener('blur', registered.suspendResizeScroll);
  registeredScrollers.set(scroller, registered);

  return registered;
}

/** Registers host-controlled resize scrolling for one GridStack dashboard scroller. */
export function installResizeEdgeScroll(scroller: HTMLElement, distance = DASHBOARD_CELL_HEIGHT): () => void {
  const gridStackRevision = getGridStackRevision();

  if (gridStackRevision !== GRIDSTACK_REVISION) {
    if (!warnedUnsupportedGridStackRevision) {
      console.warn(
        `Dashboard resize scrolling is disabled for GridStack ${gridStackRevision ?? 'unknown'}; `
          + `GridStack ${GRIDSTACK_REVISION} is the verified version.`,
      );

      warnedUnsupportedGridStackRevision = true;
    }

    return noop;
  }

  if (!scroller.matches(RESIZE_SCROLL_SELECTOR)) {
    throw new Error('Dashboard resize scrolling requires the dashboard scroller element');
  }

  if (!Number.isFinite(distance) || distance <= 0) {
    throw new Error('Dashboard resize scroll distance must be a positive number');
  }

  let registered = registeredScrollers.get(scroller);

  if (registered === undefined) {
    registered = createRegisteredScroller(scroller, distance);
  } else if (registered.distance !== distance) {
    throw new Error('Dashboard resize scroll distance changed while the scroller is registered');
  }

  registered.references += 1;

  let disposed = false;

  return (): void => {
    if (disposed) {
      return;
    }

    disposed = true;
    registered.references -= 1;

    if (registered.references === 0) {
      clearPendingResizeStart(registered);
      stopResizeScroll(registered);
      scroller.removeEventListener('mousedown', registered.prepareResizeStart, true);
      scroller.removeEventListener('touchstart', registered.prepareResizeStart, true);
      document.removeEventListener('mousemove', registered.trackPointer, true);
      document.removeEventListener('mouseup', registered.releasePointer, true);
      document.removeEventListener('touchend', registered.releasePointer, true);
      document.removeEventListener('touchcancel', registered.releasePointer, true);
      document.removeEventListener('visibilitychange', registered.handleVisibilityChange);
      window.removeEventListener('blur', registered.suspendResizeScroll);

      if (scroller.scrollBy === registered.wrappedScrollBy) {
        scroller.scrollBy = registered.nativeScrollBy;
      }

      registeredScrollers.delete(scroller);
    }
  };
}

/** Starts edge tracking when GridStack begins resizing one of this scroller's tiles. */
export function beginResizeEdgeScroll(el: HTMLElement): void {
  const scroller = el.closest<HTMLElement>(RESIZE_SCROLL_SELECTOR);
  const registered = scroller === null ? undefined : registeredScrollers.get(scroller);

  if (registered === undefined) {
    return;
  }

  const current = registered.activeResizeScroll;

  if (current !== null && current.el === el && current.el.isConnected) {
    return;
  }

  if (current !== null) {
    stopResizeScroll(registered);
  }

  let bottomRoom: TemporaryBottomRoom | null = null;
  const pending = registered.pendingResizeStart;

  if (pending !== null && pending.handle.closest('.grid-stack-item') === el) {
    bottomRoom = pending.room;
    registered.pendingResizeStart = null;
  } else if (pending !== null) {
    clearPendingResizeStart(registered);
  }

  const state: ActiveResizeScroll = {
    el,
    pointerX: registered.pointerX,
    pointerY: registered.pointerY,
    frame: null,
    previousFrameTime: null,
    fractionalScroll: 0,
    previousScrollBehavior: registered.scroller.style.scrollBehavior,
    bottomRoom,
  };

  registered.activeResizeScroll = state;
  registered.scroller.style.scrollBehavior = 'auto';

  updateResizeScroll(
    registered,
    new MouseEvent('mousemove', {clientX: state.pointerX, clientY: state.pointerY}),
    el,
  );
}

/** Ends edge scrolling for the item whose resize just stopped. */
export function stopResizeEdgeScroll(el: HTMLElement): void {
  const scroller = el.closest<HTMLElement>(RESIZE_SCROLL_SELECTOR);
  const registered = scroller === null ? undefined : registeredScrollers.get(scroller);

  if (registered === undefined) {
    return;
  }

  if (registered.activeResizeScroll?.el === el) {
    stopResizeScroll(registered);
  }

  const pending = registered.pendingResizeStart;

  if (pending?.handle.closest('.grid-stack-item') === el) {
    clearPendingResizeStart(registered);
  }
}
