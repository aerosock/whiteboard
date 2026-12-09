export type StylusButtonAction =
  | "eraser"
  | "pan"
  | "select"
  | "undo"
  | "toggle_eraser"
  | "none";

export type StylusSlotId = "stylusButton1" | "stylusButton2" | "stylusTailEraser";

export interface StylusButtonSignature {
  button: number; // PointerEvent.button (2=right/secondary, 1=middle, 5=eraser, -1 if native-only)
  buttonsMask: number; // Non-primary PointerEvent.buttons bit (2, 4, 8, 16, 32, or 0)
  hwLabel: string; // Human-readable label shown in Settings
  nativeEraser?: boolean; // Matches GTK GDK_SOURCE_ERASER / GDK_DEVICE_TOOL_TYPE_ERASER
  nativeGtkButton?: number; // Matches extra GTK button >= 8 dropped by WebKitGTK
}

export type KeyboardActionId =
  | "penTool"
  | "selectTool"
  | "eraserTool"
  | "brushDecrease"
  | "brushIncrease"
  | "undo"
  | "redo"
  | "deleteSelection"
  | "toggleSidebar";

export interface KeybindConfig {
  keyboard: Record<KeyboardActionId, string>;
  stylusButton1: StylusButtonAction;
  stylusButton2: StylusButtonAction;
  stylusTailEraser: StylusButtonAction;
  stylusSignatures: Record<StylusSlotId, StylusButtonSignature>;
}

export const KEYBIND_STORAGE_KEY = "wb_keybinds_v1";

export const DEFAULT_STYLUS_SIGNATURES: Record<StylusSlotId, StylusButtonSignature> = {
  stylusButton1: {
    button: 2,
    buttonsMask: 2,
    hwLabel: "Button 2 (Secondary / Bottom)",
  },
  stylusButton2: {
    button: 1,
    buttonsMask: 4,
    hwLabel: "Button 1 (Middle / Top)",
  },
  stylusTailEraser: {
    button: 5,
    buttonsMask: 32,
    nativeEraser: true,
    hwLabel: "Button 5 / Native Eraser Tool",
  },
};

export const DEFAULT_KEYBINDS: KeybindConfig = {
  keyboard: {
    penTool: "p",
    selectTool: "v",
    eraserTool: "e",
    brushDecrease: "[",
    brushIncrease: "]",
    undo: "Ctrl+Z",
    redo: "Ctrl+Shift+Z",
    deleteSelection: "Delete",
    toggleSidebar: "Ctrl+\\",
  },
  stylusButton1: "eraser",
  stylusButton2: "pan",
  stylusTailEraser: "eraser",
  stylusSignatures: {
    stylusButton1: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton1 },
    stylusButton2: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton2 },
    stylusTailEraser: { ...DEFAULT_STYLUS_SIGNATURES.stylusTailEraser },
  },
};

export const STYLUS_ACTION_OPTIONS: { value: StylusButtonAction; label: string }[] = [
  { value: "eraser", label: "Hold Eraser" },
  { value: "pan", label: "Hold Pan / Hand" },
  { value: "select", label: "Hold Select / Lasso" },
  { value: "undo", label: "Undo (Single Tap)" },
  { value: "toggle_eraser", label: "Toggle Pen / Eraser" },
  { value: "none", label: "Disabled" },
];

export const KEYBOARD_ACTION_META: { id: KeyboardActionId; label: string }[] = [
  { id: "penTool", label: "Pen Tool" },
  { id: "selectTool", label: "Select Tool" },
  { id: "eraserTool", label: "Eraser Tool" },
  { id: "brushDecrease", label: "Decrease Brush Size" },
  { id: "brushIncrease", label: "Increase Brush Size" },
  { id: "undo", label: "Undo" },
  { id: "redo", label: "Redo" },
  { id: "deleteSelection", label: "Delete Selection" },
  { id: "toggleSidebar", label: "Toggle Pages Sidebar" },
];

const VALID_STYLUS_ACTIONS = new Set<StylusButtonAction>([
  "eraser",
  "pan",
  "select",
  "undo",
  "toggle_eraser",
  "none",
]);

function buttonToMask(button: number): number {
  switch (button) {
    case 1:
      return 4;
    case 2:
      return 2;
    case 3:
      return 8;
    case 4:
      return 16;
    case 5:
      return 32;
    default:
      return 0;
  }
}

function maskToButton(mask: number): number {
  if (mask & 32) return 5;
  if (mask & 2) return 2;
  if (mask & 4) return 1;
  if (mask & 8) return 3;
  if (mask & 16) return 4;
  return -1;
}

function firstNonPrimaryMask(buttons: number): number {
  for (const bit of [32, 2, 4, 8, 16]) {
    if ((buttons & bit) !== 0) return bit;
  }
  return 0;
}

function describeSignature(button: number, buttonsMask: number): string {
  if (button === 5 || (buttonsMask & 32) !== 0) return "Button 5 (Eraser)";
  if (button === 2 || (buttonsMask & 2) !== 0) return "Button 2 (Secondary)";
  if (button === 1 || (buttonsMask & 4) !== 0) return "Button 1 (Middle)";
  if (button === 3 || (buttonsMask & 8) !== 0) return "Button 3 (Side / Back)";
  if (button === 4 || (buttonsMask & 16) !== 0) return "Button 4 (Side / Fwd)";
  if (button > 0) return `Button ${button}`;
  return `Mask ${buttonsMask}`;
}

export interface NativeStylusHint {
  isEraser: boolean;
  gtkButton: number;
}

export function captureNativeStylusSignature(
  native: NativeStylusHint,
): StylusButtonSignature | null {
  if (native.isEraser) {
    return {
      button: 5,
      buttonsMask: 32,
      nativeEraser: true,
      hwLabel: "Native Eraser Button (GDK Eraser)",
    };
  }
  if (native.gtkButton >= 8) {
    return {
      button: -1,
      buttonsMask: 0,
      nativeGtkButton: native.gtkButton,
      hwLabel: `Native GTK Button ${native.gtkButton}`,
    };
  }
  return null;
}

export function captureStylusSignature(
  e: {
    button: number;
    buttons: number;
    pointerType?: string;
  },
  native?: NativeStylusHint,
): StylusButtonSignature | null {
  let btn = e.button > 0 ? e.button : -1;
  let mask = firstNonPrimaryMask(e.buttons || 0);

  if (native) {
    const nativeSig = captureNativeStylusSignature(native);
    if (nativeSig && (native.isEraser || (btn <= 0 && mask === 0))) {
      return nativeSig;
    }
  }

  if (btn <= 0 && mask === 0) {
    return null;
  }

  if (btn > 0 && mask === 0) {
    mask = buttonToMask(btn);
  } else if (btn <= 0 && mask > 0) {
    btn = maskToButton(mask);
  }

  return {
    button: btn,
    buttonsMask: mask,
    hwLabel: describeSignature(btn, mask),
  };
}

export function matchesStylusSignature(
  e: { button: number; buttons: number },
  sig: StylusButtonSignature | undefined,
  native?: NativeStylusHint,
): boolean {
  if (!sig) return false;
  if (sig.nativeEraser && native?.isEraser) return true;
  if (sig.nativeGtkButton && sig.nativeGtkButton >= 8 && native?.gtkButton === sig.nativeGtkButton) {
    return true;
  }
  if (sig.button > 0 && e.button === sig.button) return true;
  if (sig.buttonsMask > 1 && ((e.buttons || 0) & sig.buttonsMask) !== 0) return true;
  return false;
}

export function areStylusSignaturesEqual(
  a?: StylusButtonSignature,
  b?: StylusButtonSignature,
): boolean {
  if (!a || !b) return false;
  if (a.nativeEraser && b.nativeEraser) return true;
  if (
    a.nativeGtkButton &&
    a.nativeGtkButton >= 8 &&
    b.nativeGtkButton === a.nativeGtkButton
  ) {
    return true;
  }
  if (a.button > 0 && b.button === a.button) return true;
  if (a.buttonsMask > 1 && (b.buttonsMask & a.buttonsMask) !== 0) return true;
  return false;
}

export function cloneDefaultKeybinds(): KeybindConfig {
  return {
    keyboard: { ...DEFAULT_KEYBINDS.keyboard },
    stylusButton1: DEFAULT_KEYBINDS.stylusButton1,
    stylusButton2: DEFAULT_KEYBINDS.stylusButton2,
    stylusTailEraser: DEFAULT_KEYBINDS.stylusTailEraser,
    stylusSignatures: {
      stylusButton1: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton1 },
      stylusButton2: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton2 },
      stylusTailEraser: { ...DEFAULT_STYLUS_SIGNATURES.stylusTailEraser },
    },
  };
}

export function loadKeybinds(): KeybindConfig {
  try {
    const raw = localStorage.getItem(KEYBIND_STORAGE_KEY);
    if (!raw) {
      return cloneDefaultKeybinds();
    }
    const parsed = JSON.parse(raw) as Partial<KeybindConfig>;
    const mergedKeyboard: Record<KeyboardActionId, string> = {
      ...DEFAULT_KEYBINDS.keyboard,
    };
    if (parsed.keyboard && typeof parsed.keyboard === "object") {
      for (const meta of KEYBOARD_ACTION_META) {
        const val = parsed.keyboard[meta.id];
        if (typeof val === "string" && val.trim().length > 0) {
          mergedKeyboard[meta.id] = val.trim();
        }
      }
    }
    const pickStylus = (val: unknown, fallback: StylusButtonAction): StylusButtonAction =>
      typeof val === "string" && VALID_STYLUS_ACTIONS.has(val as StylusButtonAction)
        ? (val as StylusButtonAction)
        : fallback;

    const mergedSigs: Record<StylusSlotId, StylusButtonSignature> = {
      stylusButton1: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton1 },
      stylusButton2: { ...DEFAULT_STYLUS_SIGNATURES.stylusButton2 },
      stylusTailEraser: { ...DEFAULT_STYLUS_SIGNATURES.stylusTailEraser },
    };

    if (parsed.stylusSignatures && typeof parsed.stylusSignatures === "object") {
      for (const slot of ["stylusButton1", "stylusButton2", "stylusTailEraser"] as StylusSlotId[]) {
        const s = parsed.stylusSignatures[slot];
        if (s && typeof s.button === "number" && typeof s.buttonsMask === "number") {
          mergedSigs[slot] = {
            button: s.button,
            buttonsMask: s.buttonsMask,
            ...(typeof s.nativeEraser === "boolean" ? { nativeEraser: s.nativeEraser } : {}),
            ...(typeof s.nativeGtkButton === "number"
              ? { nativeGtkButton: s.nativeGtkButton }
              : {}),
            hwLabel:
              typeof s.hwLabel === "string" && s.hwLabel.trim()
                ? s.hwLabel
                : describeSignature(s.button, s.buttonsMask),
          };
        }
      }
    }

    // Backward-compatible upgrade for existing configs saved before nativeEraser existed
    const anyNativeEraser = (["stylusButton1", "stylusButton2", "stylusTailEraser"] as StylusSlotId[]).some(
      (slot) => Boolean(mergedSigs[slot].nativeEraser),
    );
    if (
      !anyNativeEraser &&
      mergedSigs.stylusTailEraser.button === 5 &&
      mergedSigs.stylusTailEraser.buttonsMask === 32 &&
      parsed.stylusSignatures?.stylusTailEraser?.nativeEraser === undefined
    ) {
      mergedSigs.stylusTailEraser.nativeEraser = true;
      mergedSigs.stylusTailEraser.hwLabel = DEFAULT_STYLUS_SIGNATURES.stylusTailEraser.hwLabel;
    }

    return {
      keyboard: mergedKeyboard,
      stylusButton1: pickStylus(parsed.stylusButton1, DEFAULT_KEYBINDS.stylusButton1),
      stylusButton2: pickStylus(parsed.stylusButton2, DEFAULT_KEYBINDS.stylusButton2),
      stylusTailEraser: pickStylus(parsed.stylusTailEraser, DEFAULT_KEYBINDS.stylusTailEraser),
      stylusSignatures: mergedSigs,
    };
  } catch {
    return cloneDefaultKeybinds();
  }
}

export function saveKeybinds(config: KeybindConfig): void {
  try {
    localStorage.setItem(KEYBIND_STORAGE_KEY, JSON.stringify(config));
  } catch {}
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "OS"]);

function normalizeMainKey(e: KeyboardEvent): string {
  if (e.code === "Space" || e.key === " ") return "Space";
  if (e.code === "BracketLeft") return "[";
  if (e.code === "BracketRight") return "]";
  if (e.code === "Backslash") return "\\";
  if (e.code === "Slash") return "/";
  if (e.code === "Comma") return ",";
  if (e.code === "Period") return ".";
  if (e.code === "Minus") return "-";
  if (e.code === "Equal") return "=";
  if (e.code.startsWith("Key") && e.code.length === 4) {
    return e.code.slice(3).toUpperCase();
  }
  if (e.code.startsWith("Digit") && e.code.length === 6) {
    return e.code.slice(5);
  }
  if (e.key.length === 1) {
    return e.key.toUpperCase();
  }
  return e.key;
}

export function formatKeyboardEventToBinding(e: KeyboardEvent): string | null {
  if (MODIFIER_KEYS.has(e.key)) return null;

  const hasCtrl = e.ctrlKey || e.metaKey;
  const hasAlt = e.altKey;
  const hasShift = e.shiftKey;
  const mainKey = normalizeMainKey(e);

  const parts: string[] = [];
  if (hasCtrl) parts.push("Ctrl");
  if (hasAlt) parts.push("Alt");

  const isSymbolKey =
    mainKey.length === 1 && !/[A-Z0-9]/.test(mainKey) && mainKey !== "Space";

  if (hasCtrl || hasAlt) {
    if (hasShift && !isSymbolKey) parts.push("Shift");
    parts.push(mainKey);
    return parts.join("+");
  }

  // Unmodified single key
  if (mainKey.length === 1 && /[A-Z]/.test(mainKey)) {
    return mainKey.toLowerCase();
  }
  if (hasShift && mainKey.length > 1) {
    return `Shift+${mainKey}`;
  }
  return mainKey;
}

export function matchesKeybind(
  e: KeyboardEvent,
  binding: string,
  allowBackspaceFallback = false,
): boolean {
  if (!binding) return false;
  const parts = binding.split("+").filter(Boolean);
  const wantCtrl = parts.includes("Ctrl");
  const wantAlt = parts.includes("Alt");
  const wantShift = parts.includes("Shift");
  const targetKey = parts[parts.length - 1] || "";

  const hasCtrl = e.ctrlKey || e.metaKey;
  if (hasCtrl !== wantCtrl) return false;
  if (e.altKey !== wantAlt) return false;

  const isSymbolKey =
    targetKey.length === 1 && !/[A-Za-z0-9]/.test(targetKey) && targetKey !== "Space";
  if (!isSymbolKey && e.shiftKey !== wantShift) {
    return false;
  }

  const actualKey = normalizeMainKey(e);
  if (
    allowBackspaceFallback &&
    targetKey.toLowerCase() === "delete" &&
    !wantCtrl &&
    !wantAlt &&
    !wantShift &&
    (actualKey === "Delete" || actualKey === "Backspace")
  ) {
    return true;
  }

  return actualKey.toLowerCase() === targetKey.toLowerCase();
}

export function formatBindingDisplay(binding: string): string {
  if (!binding) return "Unbound";
  const parts = binding.split("+").filter(Boolean);
  const last = parts[parts.length - 1];
  if (parts.length === 1 && last.length === 1 && /[a-z]/i.test(last)) {
    return last.toUpperCase();
  }
  if (last === "Delete") {
    return parts.length === 1 ? "Del / Backspace" : binding;
  }
  return binding.replace(/\+/g, " + ");
}
