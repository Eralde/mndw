/** A line with an icon on a card: a warning, a hint, a fact that has no place in the two lines above. */
export interface CardNote {
  kind: 'warning' | 'info' | 'plain';
  /** A name from the icon set. The icon is a picture; the words carry the meaning. */
  icon: string;
  text: string;
}
