export const REMOVAL_HOVER_GUARD_CLASS = 'mndw-dashboard-page--removal-guard';

// A browser repeats the last pointer position after a layout change, so only a move this
// far from where the removal happened counts as the user steering to another tile.
const RELEASE_DISTANCE_PX = 4;

interface PointerPosition {
  readonly clientX: number;
  readonly clientY: number;
  readonly pointerType: string;
}

export interface RemovalHoverGuard {
  /** Call right before a tile is removed; the class stays on `root` until the pointer moves or a key is pressed. */
  arm(): void;
  dispose(): void;
}

/**
 * Removing a tile reflows the grid, which can leave the next tile's remove button under
 * a resting pointer, already hovered (red) and one click from removing a second widget.
 * While armed, `root` carries {@link REMOVAL_HOVER_GUARD_CLASS}, which makes the remove
 * buttons ignore the pointer.
 */
export function createRemovalHoverGuard(root: HTMLElement): RemovalHoverGuard {
  let last: PointerPosition | undefined;
  let armedAt: PointerPosition | undefined;
  let armed = false;
  let disposed = false;

  const release = (): void => {
    armed = false;
    armedAt = undefined;

    root.classList.remove(REMOVAL_HOVER_GUARD_CLASS);
  };

  const onPointer = (event: Event): void => {
    const {clientX, clientY, pointerType} = event as PointerEvent;

    last = {clientX, clientY, pointerType};

    const moved = armedAt === undefined
      || Math.hypot(clientX - armedAt.clientX, clientY - armedAt.clientY) >= RELEASE_DISTANCE_PX;

    if (armed && moved) {
      release();
    }
  };

  window.addEventListener('pointerdown', onPointer, true);
  window.addEventListener('pointermove', onPointer, true);
  window.addEventListener('keydown', release, true);

  return {
    arm: (): void => {
      // Touch has no resting pointer, so there is no hover to guard.
      if (disposed || last?.pointerType === 'touch') {
        return;
      }

      armed = true;
      armedAt = last;

      root.classList.add(REMOVAL_HOVER_GUARD_CLASS);
    },
    dispose: (): void => {
      disposed = true;

      window.removeEventListener('pointerdown', onPointer, true);
      window.removeEventListener('pointermove', onPointer, true);
      window.removeEventListener('keydown', release, true);
      release();
    },
  };
}
