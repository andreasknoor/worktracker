/** How long a key must be held for a long press. */
export const LONG_PRESS_MS = 500;

/**
 * Tells short from long presses: `onLong` fires while the key is still held,
 * `onShort` on release before that.
 */
export class PressDetector {
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly onShort: () => void, private readonly onLong: () => void) {}

  down(): void {
    this.cancel();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.onLong();
    }, LONG_PRESS_MS);
  }

  up(): void {
    if (this.timer === undefined) return; // was a long press, or cancelled
    this.cancel();
    this.onShort();
  }

  cancel(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
  }
}
