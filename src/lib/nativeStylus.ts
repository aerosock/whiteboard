import { listen } from "@tauri-apps/api/event";
import { isDesktopApp } from "./storage";

export interface NativeStylusState {
  isEraser: boolean;
  toolType: string;
  inputSource: string;
  gtkButton: number;
  deviceName: string;
}

const EMPTY_STATE: NativeStylusState = {
  isEraser: false,
  toolType: "unknown",
  inputSource: "unknown",
  gtkButton: 0,
  deviceName: "",
};

type NativeStylusListener = (next: NativeStylusState, prev: NativeStylusState) => void;

let currentState: NativeStylusState = { ...EMPTY_STATE };
let initialized = false;
const listeners = new Set<NativeStylusListener>();

/**
 * Lazily attach a single process-wide listener for GTK3 `native-stylus-state` events
 * when running inside the Tauri desktop shell.
 */
export function initNativeStylusListener(): void {
  if (initialized || !isDesktopApp()) {
    return;
  }
  initialized = true;

  listen<NativeStylusState>("native-stylus-state", (event) => {
    const payload = event.payload;
    if (!payload) return;

    const prev = currentState;
    const next: NativeStylusState = {
      isEraser: Boolean(payload.isEraser),
      toolType: typeof payload.toolType === "string" ? payload.toolType : "unknown",
      inputSource: typeof payload.inputSource === "string" ? payload.inputSource : "unknown",
      gtkButton: typeof payload.gtkButton === "number" ? payload.gtkButton : 0,
      deviceName: typeof payload.deviceName === "string" ? payload.deviceName : "",
    };

    currentState = next;
    for (const cb of listeners) {
      cb(next, prev);
    }
  }).catch((err) => {
    initialized = false;
    console.warn("Failed to attach native-stylus-state listener:", err);
  });
}

export function getNativeStylusState(): NativeStylusState {
  return currentState;
}

export function subscribeNativeStylus(cb: NativeStylusListener): () => void {
  initNativeStylusListener();
  listeners.add(cb);
  return () => {
    listeners.delete(cb);
  };
}
