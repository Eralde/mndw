import {type MenuState, layoutsEqual} from './menu-layout.js';

export const MENU_HISTORY_LIMIT = 50;

/**
 * Undo and redo over whole menu states. The menu is small, so storing states is simpler and safer than inverse
 * operations. `present` is the value the editor shows; every change goes through `record`.
 */
export class MenuHistory {
  private past: MenuState[] = [];
  private future: MenuState[] = [];
  private current: MenuState;

  constructor(
    initial: MenuState,
    private readonly limit: number = MENU_HISTORY_LIMIT,
  ) {
    this.current = initial;
  }

  public get present(): MenuState {
    return this.current;
  }

  public get canUndo(): boolean {
    return this.past.length > 0;
  }

  public get canRedo(): boolean {
    return this.future.length > 0;
  }

  /** Makes `next` the present state. An edit that changes nothing adds no step; a real one drops the redo branch. */
  public record(next: MenuState): boolean {
    if (layoutsEqual(this.current, next)) {
      return false;
    }

    this.past.push(this.current);

    if (this.past.length > this.limit) {
      this.past.shift();
    }

    this.future = [];
    this.current = next;

    return true;
  }

  /** Steps back and returns the state to apply, or `undefined` when there is nothing to undo. */
  public undo(): MenuState | undefined {
    if (this.past.length === 0) {
      return undefined;
    }

    this.future.push(this.current);

    this.current = this.past.pop() as MenuState;

    return this.current;
  }

  /** Steps forward and returns the state to apply, or `undefined` when there is nothing to redo. */
  public redo(): MenuState | undefined {
    if (this.future.length === 0) {
      return undefined;
    }

    this.past.push(this.current);

    this.current = this.future.pop() as MenuState;

    return this.current;
  }

  /** Forgets every step and starts again from `state`: the value changed under the history (another browser). */
  public reset(state: MenuState): void {
    this.past = [];
    this.future = [];
    this.current = state;
  }
}
