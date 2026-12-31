import type {CellContext, CellRenderer} from '@mndw/ui';
import type {TransitionLogEntry} from '../../domain/transition-log/transition-log.types';

export interface TransitionLogCellText {
  first: string;
  second: string;
  /** What a screen reader says instead of `second`, when the visible text holds a symbol such as an arrow. */
  secondSpoken?: string;
}

// The cells are built by hand and carry no Angular scope attribute, so their styles are set here. The slotted cell
// template of the table is slow to remove in WebKit, and a log can hold hundreds of entries.
const FIRST_STYLE = 'overflow-wrap: anywhere';
const SECOND_STYLE = 'color: var(--mndw-text-subtle); font: var(--mndw-type-caption); overflow-wrap: anywhere';
// The visually hidden pattern, with its 1 px box written in rem: the px audit does not accept it in a style string.
const SPOKEN_STYLE = 'position: absolute; width: 0.0625rem; height: 0.0625rem; margin: -0.0625rem; overflow: hidden; '
  + 'clip-path: inset(50%); white-space: nowrap';

/** A cell of two lines: the main text and a quieter line under it. */
export function twoLineCell(
  read: (row: TransitionLogEntry) => TransitionLogCellText,
): () => CellRenderer<TransitionLogEntry> {
  return () => {
    const first = document.createElement('div');
    const second = document.createElement('div');
    const shown = document.createElement('span');
    const spoken = document.createElement('span');

    first.style.cssText = FIRST_STYLE;
    second.style.cssText = SECOND_STYLE;
    spoken.style.cssText = SPOKEN_STYLE;

    second.append(shown, spoken);

    const fill = ({row}: CellContext<TransitionLogEntry>): void => {
      const text = read(row);

      first.textContent = text.first;
      shown.textContent = text.second;
      spoken.textContent = text.secondSpoken ?? '';

      // A visible line that a spoken line replaces is hidden from assistive technology, so it is read once.
      if (text.secondSpoken === undefined) {
        shown.removeAttribute('aria-hidden');
      } else {
        shown.setAttribute('aria-hidden', 'true');
      }
    };

    return {
      mount: (context): void => {
        fill(context);

        context.node.append(first, second);
      },
      update: fill,
      destroy: (): void => undefined,
    };
  };
}
