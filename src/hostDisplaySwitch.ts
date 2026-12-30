import { normalizeSharedDisplaySummary } from "./sharedDisplaySummary.ts";
import type { SharedDisplaySummary } from "./sharedDisplaySummary.ts";

export type SelectedHostDisplay = { inputEpoch: number };

export type HostDisplayCapture = { stream: MediaStream; stop(): void; setFrameRate(fps: number): void };

export interface HostDisplaySwitchPeer {
  switchDisplay<Result>(prepare: () => Promise<{ stream: MediaStream; displayEpoch: number; result: Result; sharedDisplay?: SharedDisplaySummary }>): Promise<Result>;
}

export async function switchHostDisplay<Display extends SelectedHostDisplay>(options: {
  peer: HostDisplaySwitchPeer;
  isLive(): boolean;
  stopCapture(): void;
  selectDisplay(): Promise<Display>;
  startCapture(): Promise<HostDisplayCapture>;
  adoptCapture(capture: HostDisplayCapture): void;
  wait?: (milliseconds: number) => Promise<void>;
}): Promise<Display> {
  return options.peer.switchDisplay(async () => {
    const ensureLive = () => { if (!options.isLive()) throw new Error("display_session_unavailable"); };
    ensureLive();
    options.stopCapture();
    let display: Display | undefined;
    for (let attempt = 0; attempt < 21; attempt++) {
      ensureLive();
      try {
        display = await options.selectDisplay();
        break;
      } catch (error) {
        if (error !== "capture_busy" && !(error instanceof Error && error.message === "capture_busy") || attempt === 20) throw error;
        await (options.wait ?? (milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))))(100);
      }
    }
    ensureLive();
    if (!display || !Number.isSafeInteger(display.inputEpoch) || display.inputEpoch < 1 || display.inputEpoch > 0xffff_ffff)
      throw new Error("invalid_display_epoch");
    const capture = await options.startCapture();
    if (!options.isLive()) {
      capture.stop();
      throw new Error("display_session_unavailable");
    }
    capture.setFrameRate(5);
    options.adoptCapture(capture);
    return { stream: capture.stream, displayEpoch: display.inputEpoch, result: display, sharedDisplay: normalizeSharedDisplaySummary(display) };
  });
}
