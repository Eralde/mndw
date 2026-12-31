export type UploadStatus = 'idle' | 'uploading' | 'busy' | 'success';

/**
 * What the person sees of a chosen file: its progress and its refusal. `PluginUpload` runs the file and writes here;
 * the line is drawn by `UploadLine`, in the window "Add plugin" while that is open and on the page otherwise, never in
 * both.
 */
export class UploadView {
  public status = $state<UploadStatus>('idle');
  /** An install started from outside shows its own progress and errors where the person clicked: the line stays quiet. */
  public callerOwnsStatus = $state(false);
  /** The file that is on its way or that was refused: its name leads the progress line and the error line. */
  public fileName = $state('');
  public error = $state('');
  /** True while the window "Add plugin" is open: the line stands there and not on the page. */
  public inDialog = $state(false);
  /**
   * The line is new in the place where it stands: a screen reader is told, it may take focus and it scrolls into view.
   * A line that only moved to the other place does none of that again.
   */
  public fresh = $state(false);

  public get sending(): boolean {
    return this.status === 'uploading' && !this.callerOwnsStatus;
  }

  /** The window opens or closes: the line changes its place and stays quiet there. */
  public moveTo(inDialog: boolean): void {
    this.inDialog = inDialog;
    this.fresh = false;
  }

  public refuse(message: string): void {
    this.error = message;
    this.fresh = true;
    this.status = 'idle';
  }
}
