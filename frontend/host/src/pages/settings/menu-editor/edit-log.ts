import type {MenuState} from '../../../layout/menu/menu-layout.js';

export interface EditNote {
  /** A short account of the change, as the live region said it. */
  text: string;
  /** The row the change was about, when there is one: focus goes back to it after an undo or a redo. */
  rowId: string | undefined;
}

/** More than the history can reach (50 steps back and as many forward), so a note outlives the step it belongs to. */
const MAX_NOTES = 100;

/**
 * What each step of the history was. The history keeps states, not edits, so an undo can say what it took back only if
 * the editor wrote the change down when it made it. A note belongs to a step, the pair of states on its two sides: the
 * same state can be reached by different edits, but the same pair only by the same change. States are matched by
 * value, because the store hands out reactive copies, never the same object twice. A step without a note is announced
 * in general words. The notes live on the store, which empties them with the history.
 */
export class EditLog {
  constructor(private readonly notes: Map<string, EditNote>) {}

  public note(before: MenuState, after: MenuState, note: EditNote): void {
    const key = JSON.stringify([before, after]);

    // Re-inserting keeps the newest notes last, so the oldest go first.
    this.notes.delete(key);
    this.notes.set(key, note);

    if (this.notes.size > MAX_NOTES) {
      const oldest = this.notes.keys().next();

      if (oldest.done !== true) {
        this.notes.delete(oldest.value);
      }
    }
  }

  public get(before: MenuState, after: MenuState): EditNote | undefined {
    return this.notes.get(JSON.stringify([before, after]));
  }
}
