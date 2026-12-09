export type StylusButtonAction =
  | "eraser"
  | "pan"
  | "select"
  | "undo"
  | "toggle_eraser"
  | "none";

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
  stylusButton1: StylusButtonAction; // Secondary / Right barrel button (button=2, buttons&2)
  stylusButton2: StylusButtonAction; // Middle barrel button (button=1, buttons&4)
  stylusTailEraser: StylusButtonAction; // Tail eraser end (button=5, buttons&32)
}

export const KEYBIND_STORAGE_KEY = "wb_keybinds_v1";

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

export function loadKeybinds(): KeybindConfig {
  try {
    const raw = localStorage.getItem(KEYBIND_STORAGE_KEY);
    if (!raw) {
      return { ...DEFAULT_KEYBINDS, keyboard: { ...DEFAULT_KEYBINDS.keyboard } };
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

    return {
      keyboard: mergedKeyboard,
      stylusButton1: pickStylus(parsed.stylusButton1, DEFAULT_KEYBINDS.stylusButton1),
      stylusButton2: pickStylus(parsed.stylusButton2, DEFAULT_KEYBINDS.stylusButton2),
      stylusTailEraser: pickStylus(parsed.stylusTailEraser, DEFAULT_KEYBINDS.stylusTailEraser),
    };
  } catch {
    return { ...DEFAULT_KEYBINDS, keyboard: { ...DEFAULT_KEYBINDS.keyboard } };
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
