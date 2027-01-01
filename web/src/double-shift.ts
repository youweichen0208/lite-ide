export interface ShiftKeyInput {
	key: string;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
	repeat?: boolean;
	isComposing?: boolean;
	now: number;
}

const MAX_HOLD_MS = 350;
const DOUBLE_TAP_WINDOW_MS = 420;

/**
 * Pure detector for IntelliJ-style bare double-Shift taps (`Shift Shift`).
 * Rejects held Shift, Shift chords (`Shift+A`, `Shift+F12`), repeats, IME composition,
 * and pointer/wheel interruptions (`cancel()`).
 */
export class DoubleShiftDetector {
	private armedAt = 0;
	private lastShiftUpAt = 0;

	keydown(input: ShiftKeyInput): boolean {
		if (input.isComposing) {
			this.cancel();
			return false;
		}
		if (input.key === "Shift" && !input.ctrlKey && !input.metaKey && !input.altKey) {
			if (!input.repeat && this.armedAt === 0) {
				this.armedAt = input.now;
			}
			return false;
		}
		// Any non-Shift key or modifier chord invalidates the sequence.
		this.cancel();
		return false;
	}

	keyup(input: ShiftKeyInput): boolean {
		if (input.isComposing) {
			this.cancel();
			return false;
		}
		if (input.key !== "Shift" || input.ctrlKey || input.metaKey || input.altKey) {
			this.cancel();
			return false;
		}
		const armedAt = this.armedAt;
		this.armedAt = 0;
		if (armedAt === 0 || input.now - armedAt > MAX_HOLD_MS) {
			this.lastShiftUpAt = 0;
			return false;
		}
		if (this.lastShiftUpAt > 0 && input.now - this.lastShiftUpAt <= DOUBLE_TAP_WINDOW_MS) {
			this.lastShiftUpAt = 0;
			return true;
		}
		this.lastShiftUpAt = input.now;
		return false;
	}

	cancel(): void {
		this.armedAt = 0;
		this.lastShiftUpAt = 0;
	}
}
