export interface HistoryPositionStamp {
  readonly segment: string;
  readonly position: number;
}

export interface HistoryPositionAdapter {
  readonly state: unknown;
  replaceState(state: unknown, unused: string): void;
  go(delta: number): void;
}

export interface HistoryPositionLoad {
  readonly replace: boolean;
  readonly traversal: boolean;
}

export interface HistoryTraversal {
  readonly destination: HistoryPositionStamp;
  readonly delta: number;
}

const STAMP_KEY = 'mndwHistory';

function readStamp(state: unknown): HistoryPositionStamp | undefined {
  if (typeof state !== 'object' || state === null || Array.isArray(state)) {
    return undefined;
  }

  const stamp = (state as Record<string, unknown>)[STAMP_KEY];

  if (typeof stamp !== 'object' || stamp === null || Array.isArray(stamp)) {
    return undefined;
  }

  const {segment, position} = stamp as Record<string, unknown>;

  if (typeof segment !== 'string' || segment.length === 0 || !Number.isInteger(position) || (position as number) < 0) {
    return undefined;
  }

  return {segment, position: position as number};
}

function stateWithStamp(state: unknown, stamp: HistoryPositionStamp): Record<string, unknown> {
  const rest = typeof state === 'object' && state !== null && !Array.isArray(state)
    ? state as Record<string, unknown>
    : {};

  return {...rest, [STAMP_KEY]: stamp};
}

export class HistoryPosition {
  private current: HistoryPositionStamp | undefined;

  constructor(
    private readonly history: HistoryPositionAdapter,
    private readonly createSegment: () => string = () => {
      const timestamp = Date.now().toString(36);
      const randomPart = Math.random().toString(36);

      return `${timestamp}-${randomPart.slice(2)}`;
    },
  ) {}

  public traversal(): HistoryTraversal | undefined {
    const destination = readStamp(this.history.state);

    if (destination === undefined || destination.segment !== this.current?.segment) {
      return undefined;
    }

    return {destination, delta: destination.position - (this.current?.position ?? destination.position)};
  }

  public go(delta: number): void {
    this.history.go(delta);
  }

  public deltaTo(destination: HistoryPositionStamp): number | undefined {
    const current = this.current;

    if (current?.segment !== destination.segment) {
      return undefined;
    }

    return destination.position - current.position;
  }

  public syncCurrentEntry(): void {
    this.current = readStamp(this.history.state);
  }

  public afterLoad({replace, traversal}: HistoryPositionLoad): void {
    const stampedEntry = readStamp(this.history.state);

    if (traversal) {
      this.current = stampedEntry;

      return;
    }

    const current = this.current;

    if (
      stampedEntry?.segment !== undefined
      && stampedEntry.segment === current?.segment
      && stampedEntry.position === current?.position
    ) {
      return;
    }

    if (this.current === undefined) {
      if (stampedEntry !== undefined) {
        this.current = stampedEntry;

        return;
      }

      if (replace) {
        return;
      }

      this.current = {segment: this.createSegment(), position: 0};

      this.writeCurrent();

      return;
    }

    if (!replace) {
      this.current = {segment: this.current.segment, position: this.current.position + 1};
    }

    this.writeCurrent();
  }

  private writeCurrent(): void {
    if (this.current !== undefined) {
      this.history.replaceState(stateWithStamp(this.history.state, this.current), '');
    }
  }
}
