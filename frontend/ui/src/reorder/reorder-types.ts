export interface Point {
  clientX: number;
  clientY: number;
}

export interface Rect {
  top: number;
  bottom: number;
  left: number;
  right: number;
  width?: number;
  height?: number;
}

export interface ReorderPosition {
  parentId: string | null;
  index: number;
}

export interface ReorderMove {
  id: string;
  from: ReorderPosition;
  to: ReorderPosition;
  beforeId: string | null;
  via: 'pointer' | 'keyboard' | 'button';
}

export type ReorderAnnouncementKind = 'picked-up' | 'position' | 'moved' | 'canceled';

export interface ReorderLabelValues {
  label: string;
  pos: number;
  total: number;
  group: string;
}

export interface ReorderLabels {
  pickedUp: (values: ReorderLabelValues) => string;
  help: () => string;
  position: (values: ReorderLabelValues) => string;
  positionInGroup: (values: ReorderLabelValues) => string;
  moved: (values: ReorderLabelValues) => string;
  movedInGroup: (values: ReorderLabelValues) => string;
  canceled: (values: ReorderLabelValues) => string;
  itemFallback: (index: number) => string;
}

export interface ReorderPreviewResult {
  element: HTMLElement;
  remove?: () => void;
}

export type ReorderPreview = HTMLElement | ReorderPreviewResult;

export interface ReorderOptions {
  onMove: (move: ReorderMove) => boolean | void | Promise<boolean | void>;
  labels?: Partial<ReorderLabels>;
  announce?: (text: string, kind: ReorderAnnouncementKind) => void;
  scroller?: () => HTMLElement | undefined;
  preview?: (row: HTMLElement) => ReorderPreview;
  previewContainer?: () => Element | undefined;
  lineBounds?: () => Rect | undefined;
  reducedMotion?: () => boolean;
  disabled?: boolean;
}

export interface AttachedReorder {
  (): void;
  update(options: ReorderOptions): void;
  cancel(): void;
  detach(): void;
}
