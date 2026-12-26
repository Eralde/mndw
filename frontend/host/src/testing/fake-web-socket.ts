export class FakeWebSocket {
  public static readonly OPEN = 1;
  public readonly sent: string[] = [];
  public readyState = 0;
  private readonly listeners = new Map<string, Array<(value: any) => void>>();

  public addEventListener(type: string, listener: (value: any) => void): void {
    const listeners = this.listeners.get(type) ?? [];

    listeners.push(listener);
    this.listeners.set(type, listeners);
  }

  public send(message: string): void {
    this.sent.push(message);
  }

  public close(): void {
    this.readyState = 3;

    this.emit('close', {});
  }

  public closeWith(code: number, reason = ''): void {
    this.readyState = 3;

    this.emit('close', {code, reason});
  }

  public open(): void {
    this.readyState = 1;

    this.emit('open', {});
  }

  public receive(message: unknown): void {
    this.emit('message', {data: JSON.stringify(message)});
  }

  private emit(type: string, value: any): void {
    for (const listener of this.listeners.get(type) ?? []) {
      listener(value);
    }
  }
}
