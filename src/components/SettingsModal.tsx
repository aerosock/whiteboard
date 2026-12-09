import { useState, useEffect, useMemo, useRef } from "react";
import {
  X,
  Sun,
  Moon,
  Monitor,
  FileText,
  LayoutGrid,
  SunMedium,
  MoonStar,
  Search,
  Palette,
  Shapes,
  Keyboard,
  HardDrive,
  Cpu,
} from "lucide-react";
import { ThemeMode, useTheme } from "../hooks/useTheme";
import { PaperStyle, BoardMode, isDesktopApp, getLocalBoards } from "../lib/storage";
import { applyWindowDecorations, WindowDecorationsMode } from "../lib/window";
import {
  KEYBOARD_ACTION_META,
  KeyboardActionId,
  KeybindConfig,
  STYLUS_ACTION_OPTIONS,
  StylusButtonAction,
  StylusButtonSignature,
  StylusSlotId,
  areStylusSignaturesEqual,
  captureNativeStylusSignature,
  captureStylusSignature,
  cloneDefaultKeybinds,
  formatBindingDisplay,
  formatKeyboardEventToBinding,
  matchesStylusSignature,
} from "../lib/keybinds";
import { getNativeStylusState, subscribeNativeStylus } from "../lib/nativeStylus";

interface SettingsModalProps {
  isOpen: boolean;
  onClose: () => void;
  paperStyle: PaperStyle;
  onPaperStyleChange: (style: PaperStyle) => void;
  boardMode: BoardMode;
  onBoardModeChange: (mode: BoardMode) => void;
  clampToPages: boolean;
  onClampToPagesChange: (clamp: boolean) => void;
  shapeRegularization: number;
  onShapeRegularizationChange: (value: number) => void;
  holdToSnap: boolean;
  onHoldToSnapChange: (enabled: boolean) => void;
  palmRejection: boolean;
  onPalmRejectionChange: (enabled: boolean) => void;
  allowTouchDraw: boolean;
  onAllowTouchDrawChange: (enabled: boolean) => void;
  keybinds: KeybindConfig;
  onKeybindsChange: (next: KeybindConfig) => void;
}

type CategoryId = "appearance" | "canvas" | "ink" | "shortcuts" | "storage" | "ai";

interface CategoryDef {
  id: CategoryId;
  group: "WORKSPACE" | "PEN & INPUT" | "SYSTEM";
  label: string;
  icon: React.ReactNode;
  keywords: string;
}

const CATEGORIES: CategoryDef[] = [
  {
    id: "appearance",
    group: "WORKSPACE",
    label: "Appearance",
    icon: <Palette size={15} />,
    keywords: "theme light dark warm slate system ui scale zoom window frame decorations",
  },
  {
    id: "canvas",
    group: "WORKSPACE",
    label: "Canvas & Paper",
    icon: <FileText size={15} />,
    keywords: "board mode notebook infinite paper ruling lined grid dots blank clip clamp page",
  },
  {
    id: "ink",
    group: "PEN & INPUT",
    label: "Ink & Shapes",
    icon: <Shapes size={15} />,
    keywords: "shape recognition regularization blend smooth circle rectangle triangle line hold snap stabilization touch stylus pen palm rejection finger pinch zoom pan wacom eraser",
  },
  {
    id: "shortcuts",
    group: "PEN & INPUT",
    label: "Keybinds & Stylus",
    icon: <Keyboard size={15} />,
    keywords: "hotkeys keyboard keybinds rebind stylus barrel button eraser pan pen select undo redo paste zoom brush size",
  },
  {
    id: "storage",
    group: "SYSTEM",
    label: "Storage & Data",
    icon: <HardDrive size={15} />,
    keywords: "localstorage disk usage boards cache offline",
  },
  {
    id: "ai",
    group: "SYSTEM",
    label: "AI Assistant",
    icon: <Cpu size={15} />,
    keywords: "tutor study model provider prompt context",
  },
];

const GROUP_ORDER: CategoryDef["group"][] = ["WORKSPACE", "PEN & INPUT", "SYSTEM"];

const REGULARIZATION_ZONES = [
  { label: "Off", value: 0, min: 0, max: 0 },
  { label: "Subtle", value: 25, min: 1, max: 35 },
  { label: "Med", value: 50, min: 36, max: 65 },
  { label: "Strong", value: 75, min: 66, max: 85 },
  { label: "Exact", value: 100, min: 86, max: 100 },
];

const NAVIGATION_HINTS: { action: string; gesture: string }[] = [
  { action: "Pan Canvas", gesture: "Space + Drag  or  Middle Drag" },
  { action: "Focal Zoom", gesture: "Ctrl / Alt + Wheel" },
  { action: "Scroll Horizontally", gesture: "Shift + Wheel" },
  { action: "Brush Size (Wheel)", gesture: "Alt + Shift + Wheel" },
  { action: "Paste Image", gesture: "Ctrl + V" },
  { action: "Touch Navigation", gesture: "1-Finger Drag  /  2-Finger Pinch" },
];

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export default function SettingsModal({
  isOpen,
  onClose,
  paperStyle,
  onPaperStyleChange,
  boardMode,
  onBoardModeChange,
  clampToPages,
  onClampToPagesChange,
  shapeRegularization,
  onShapeRegularizationChange,
  holdToSnap,
  onHoldToSnapChange,
  palmRejection,
  onPalmRejectionChange,
  allowTouchDraw,
  onAllowTouchDrawChange,
  keybinds,
  onKeybindsChange,
}: SettingsModalProps) {
  const { mode, setMode } = useTheme();
  const [activeCategory, setActiveCategory] = useState<CategoryId>("appearance");
  const [searchQuery, setSearchQuery] = useState("");
  const [recordingAction, setRecordingAction] = useState<KeyboardActionId | null>(null);
  const [wizardStep, setWizardStep] = useState<0 | 1 | 2 | 3>(0);
  const [detectingSlot, setDetectingSlot] = useState<StylusSlotId | null>(null);
  const [wizardMessage, setWizardMessage] = useState<string | null>(null);
  const lastHoverNonPrimaryMaskRef = useRef<number>(0);
  const lastWizardCaptureAtRef = useRef<number>(0);
  const [stylusTestText, setStylusTestText] = useState<string>(
    "Tap, hover, or press barrel buttons here to test hardware signals",
  );
  const [uiScale, setUiScale] = useState<number>(() => {
    const saved = localStorage.getItem("wb_ui_scale");
    return saved ? Number(saved) : 100;
  });
  const [decorationsMode, setDecorationsMode] = useState<WindowDecorationsMode>(() => {
    return (localStorage.getItem("wb_window_decorations") as WindowDecorationsMode) || "auto";
  });
  const [storageStats, setStorageStats] = useState<{ boards: number; bytes: number }>({
    boards: 0,
    bytes: 0,
  });

  useEffect(() => {
    if (!isOpen) return;
    let totalBytes = 0;
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const key = localStorage.key(i);
        if (key && (key.startsWith("wb_") || key === "wb-theme-mode")) {
          const val = localStorage.getItem(key) || "";
          totalBytes += (key.length + val.length) * 2;
        }
      }
      setStorageStats({ boards: getLocalBoards().length, bytes: totalBytes });
    } catch {
      setStorageStats({ boards: 0, bytes: 0 });
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen) {
      setRecordingAction(null);
      setWizardStep(0);
      setDetectingSlot(null);
      setWizardMessage(null);
      return;
    }
    const onKey = (e: KeyboardEvent) => {
      if (recordingAction) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") {
          setRecordingAction(null);
          return;
        }
        const combo = formatKeyboardEventToBinding(e);
        if (!combo) return;
        onKeybindsChange({
          ...keybinds,
          keyboard: {
            ...keybinds.keyboard,
            [recordingAction]: combo,
          },
        });
        setRecordingAction(null);
        return;
      }
      if (e.key === "Escape") {
        if (detectingSlot) {
          setDetectingSlot(null);
          return;
        }
        if (wizardStep !== 0) {
          setWizardStep(0);
          return;
        }
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [isOpen, onClose, recordingAction, detectingSlot, wizardStep, keybinds, onKeybindsChange]);

  function assignSignatureToSlot(
    slot: StylusSlotId,
    sig: StylusButtonSignature,
    overrideAction?: StylusButtonAction,
  ) {
    const nextSigs: Record<StylusSlotId, StylusButtonSignature> = {
      stylusButton1: { ...keybinds.stylusSignatures.stylusButton1 },
      stylusButton2: { ...keybinds.stylusSignatures.stylusButton2 },
      stylusTailEraser: { ...keybinds.stylusSignatures.stylusTailEraser },
    };

    for (const other of ["stylusButton1", "stylusButton2", "stylusTailEraser"] as StylusSlotId[]) {
      if (other === slot) continue;
      if (areStylusSignaturesEqual(nextSigs[other], sig)) {
        nextSigs[other] = { button: -1, buttonsMask: 0, hwLabel: "Unassigned" };
      }
    }

    nextSigs[slot] = sig;
    onKeybindsChange({
      ...keybinds,
      ...(overrideAction ? { [slot]: overrideAction } : {}),
      stylusSignatures: nextSigs,
    });
  }

  function handleCapturedStylusSignature(sig: StylusButtonSignature) {
    if (detectingSlot) {
      assignSignatureToSlot(detectingSlot, sig);
      setWizardMessage(`Bound ${sig.hwLabel} to selected slot.`);
      setDetectingSlot(null);
      lastWizardCaptureAtRef.current = performance.now();
      return;
    }

    if (wizardStep === 1) {
      assignSignatureToSlot("stylusButton1", sig, "eraser");
      setWizardMessage(`Step 1 saved: ${sig.hwLabel} -> Hold Eraser.`);
      setWizardStep(2);
      lastWizardCaptureAtRef.current = performance.now();
      return;
    }

    if (wizardStep === 2) {
      if (
        performance.now() - lastWizardCaptureAtRef.current < 350 &&
        areStylusSignaturesEqual(sig, keybinds.stylusSignatures.stylusButton1)
      ) {
        return;
      }
      if (areStylusSignaturesEqual(sig, keybinds.stylusSignatures.stylusButton1)) {
        setWizardMessage(
          "Same button pressed as Eraser. Press your other barrel button or click Skip.",
        );
        return;
      }
      assignSignatureToSlot("stylusButton2", sig, "pan");
      setWizardMessage(`Setup complete: ${sig.hwLabel} -> Hold Pan / Hand.`);
      setWizardStep(3);
    }
  }

  const nativeStylusCallbackRef = useRef<
    (next: ReturnType<typeof getNativeStylusState>, prev: ReturnType<typeof getNativeStylusState>) => void
  >(() => {});
  nativeStylusCallbackRef.current = (next, prev) => {
    const transitionedEraser = next.isEraser && !prev.isEraser;
    const transitionedGtkBtn = next.gtkButton >= 8 && next.gtkButton !== prev.gtkButton;
    if (!transitionedEraser && !transitionedGtkBtn) {
      return;
    }
    const sig = captureNativeStylusSignature(next);
    if (!sig) return;

    setStylusTestText(
      `Detected: ${sig.hwLabel} (source=${next.inputSource}, tool=${next.toolType}, device="${next.deviceName}")`,
    );
    if (detectingSlot || wizardStep === 1 || wizardStep === 2) {
      handleCapturedStylusSignature(sig);
    }
  };

  useEffect(() => {
    if (!isOpen || activeCategory !== "shortcuts") return;
    return subscribeNativeStylus((next, prev) => {
      nativeStylusCallbackRef.current(next, prev);
    });
  }, [isOpen, activeCategory]);

  function formatDetectedSlot(e: React.PointerEvent): string {
    const sigs = keybinds.stylusSignatures;
    const native = getNativeStylusState();
    if (matchesStylusSignature(e, sigs.stylusButton1, native)) return "Stylus Slot 1";
    if (matchesStylusSignature(e, sigs.stylusButton2, native)) return "Stylus Slot 2";
    if (matchesStylusSignature(e, sigs.stylusTailEraser, native)) return "Tail Eraser End";
    const captured = captureStylusSignature(e, native);
    if (captured) return captured.hwLabel;
    return "Primary Tip";
  }

  function handleStylusPadPointer(e: React.PointerEvent, isMove: boolean) {
    const native = getNativeStylusState();
    const nonPrimaryMask = ((e.buttons || 0) & ~1) | (native.isEraser ? 32 : 0);
    if (isMove) {
      const prevMask = lastHoverNonPrimaryMaskRef.current;
      lastHoverNonPrimaryMaskRef.current = nonPrimaryMask;
      if (nonPrimaryMask === 0 || prevMask === nonPrimaryMask) {
        return;
      }
    } else {
      lastHoverNonPrimaryMaskRef.current = nonPrimaryMask;
    }

    e.preventDefault();
    const detectedName = formatDetectedSlot(e);
    setStylusTestText(
      `Detected: ${detectedName} (type=${e.pointerType}, button=${e.button}, buttons=${e.buttons}, gdkEraser=${native.isEraser})`,
    );

    if (!detectingSlot && wizardStep !== 1 && wizardStep !== 2) {
      return;
    }

    const sig = captureStylusSignature(e, native);
    if (!sig) {
      setWizardMessage(
        "Primary tip / touch ignored. Press or hold a side barrel button while hovering or tapping in the box.",
      );
      return;
    }

    handleCapturedStylusSignature(sig);
  }

  const filteredCategories = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return CATEGORIES;
    return CATEGORIES.filter(
      (c) => c.label.toLowerCase().includes(q) || c.keywords.includes(q),
    );
  }, [searchQuery]);

  useEffect(() => {
    if (
      filteredCategories.length > 0 &&
      !filteredCategories.some((c) => c.id === activeCategory)
    ) {
      setActiveCategory(filteredCategories[0].id);
    }
  }, [filteredCategories, activeCategory]);

  function handleScaleChange(scale: number) {
    setUiScale(scale);
    localStorage.setItem("wb_ui_scale", String(scale));
    document.documentElement.style.fontSize = `${(scale / 100) * 16}px`;
  }

  function handleDecorationsChange(newMode: WindowDecorationsMode) {
    setDecorationsMode(newMode);
    localStorage.setItem("wb_window_decorations", newMode);
    applyWindowDecorations(newMode);
  }

  if (!isOpen) return null;

  const isDesktop = isDesktopApp();
  const activeMeta = CATEGORIES.find((c) => c.id === activeCategory) || CATEGORIES[0];

  return (
    <div
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4 select-none"
    >
      <div
        className="w-full max-w-3xl h-[560px] max-h-[85vh] flex rounded-xl border shadow-2xl overflow-hidden"
        style={{
          backgroundColor: "var(--bg-panel)",
          borderColor: "var(--border-color)",
          color: "var(--text-primary)",
        }}
      >
        {/* Left Navigation Sidebar */}
        <aside
          className="w-56 flex-shrink-0 flex flex-col border-r"
          style={{
            backgroundColor: "var(--bg-app)",
            borderColor: "var(--border-color)",
          }}
        >
          {/* Search Bar */}
          <div className="p-3 border-b" style={{ borderColor: "var(--border-subtle)" }}>
            <div
              className="flex items-center gap-2 px-2.5 h-8 rounded-lg border"
              style={{
                backgroundColor: "var(--bg-panel)",
                borderColor: "var(--border-color)",
              }}
            >
              <Search size={13} style={{ color: "var(--text-muted)" }} />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search settings..."
                className="w-full bg-transparent text-xs outline-none"
                style={{ color: "var(--text-primary)" }}
              />
              {searchQuery && (
                <button
                  onClick={() => setSearchQuery("")}
                  className="hover:opacity-80"
                  style={{ color: "var(--text-muted)" }}
                  title="Clear search"
                >
                  <X size={12} />
                </button>
              )}
            </div>
          </div>

          {/* Grouped Category Navigation */}
          <nav className="flex-1 overflow-y-auto touch-pan-y p-2.5 space-y-4">
            {GROUP_ORDER.map((groupName) => {
              const items = filteredCategories.filter((c) => c.group === groupName);
              if (items.length === 0) return null;
              return (
                <div key={groupName} className="space-y-0.5">
                  <div
                    className="px-2 pb-1 text-[10px] font-mono font-semibold uppercase tracking-wider"
                    style={{ color: "var(--text-muted)" }}
                  >
                    {groupName}
                  </div>
                  {items.map((cat) => {
                    const isActive = activeCategory === cat.id;
                    return (
                      <button
                        key={cat.id}
                        onClick={() => setActiveCategory(cat.id)}
                        className="w-full flex items-center gap-2.5 px-2.5 h-8 rounded-lg text-xs text-left transition-colors"
                        style={{
                          backgroundColor: isActive ? "var(--bg-subtle)" : "transparent",
                          color: isActive ? "var(--text-primary)" : "var(--text-secondary)",
                          fontWeight: isActive ? 600 : 500,
                        }}
                      >
                        <span
                          style={{
                            color: isActive ? "var(--text-primary)" : "var(--text-muted)",
                          }}
                        >
                          {cat.icon}
                        </span>
                        <span className="truncate">{cat.label}</span>
                      </button>
                    );
                  })}
                </div>
              );
            })}

            {filteredCategories.length === 0 && (
              <div
                className="px-2 py-6 text-center text-xs"
                style={{ color: "var(--text-muted)" }}
              >
                No matching settings
              </div>
            )}
          </nav>
        </aside>

        {/* Right Content Area */}
        <div className="flex-1 flex flex-col min-w-0">
          {/* Category Header */}
          <div
            className="flex items-center justify-between px-5 py-3.5 border-b flex-shrink-0"
            style={{ borderColor: "var(--border-subtle)" }}
          >
            <div className="flex items-center gap-2">
              <span style={{ color: "var(--text-secondary)" }}>{activeMeta.icon}</span>
              <h2 className="text-sm font-semibold tracking-tight">{activeMeta.label}</h2>
            </div>
            <button
              onClick={onClose}
              className="w-7 h-7 rounded-lg flex items-center justify-center border transition-colors hover:opacity-80"
              style={{
                borderColor: "var(--border-subtle)",
                color: "var(--text-secondary)",
              }}
              title="Close (Esc)"
            >
              <X size={14} />
            </button>
          </div>

          {/* Scrollable Settings Body */}
          <div className="flex-1 overflow-y-auto touch-pan-y px-5 py-4 space-y-5">
            {activeCategory === "appearance" && (
              <>
                {/* Theme */}
                <section className="space-y-2">
                  <div>
                    <h3 className="text-xs font-semibold">Theme</h3>
                    <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Applies to workspace chrome, paper surfaces, and adaptive ink contrast.
                    </p>
                  </div>
                  <div className="grid grid-cols-5 gap-1.5">
                    {[
                      { id: "system" as ThemeMode, label: "System", icon: <Monitor size={14} /> },
                      { id: "light" as ThemeMode, label: "Light", icon: <Sun size={14} /> },
                      { id: "warm" as ThemeMode, label: "Warm", icon: <SunMedium size={14} /> },
                      { id: "charcoal" as ThemeMode, label: "Slate", icon: <MoonStar size={14} /> },
                      { id: "dark" as ThemeMode, label: "Dark", icon: <Moon size={14} /> },
                    ].map((t) => {
                      const active = mode === t.id;
                      return (
                        <button
                          key={t.id}
                          onClick={() => setMode(t.id)}
                          className="flex flex-col items-center justify-center gap-1 py-2.5 px-1 rounded-lg border text-center transition-colors"
                          style={{
                            backgroundColor: active ? "var(--bg-subtle)" : "var(--bg-app)",
                            borderColor: active ? "var(--text-primary)" : "var(--border-subtle)",
                            color: active ? "var(--text-primary)" : "var(--text-secondary)",
                            fontWeight: active ? 600 : 500,
                          }}
                        >
                          {t.icon}
                          <span className="text-[11px] leading-tight">{t.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* UI Scale */}
                <section
                  className="space-y-2 pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between">
                    <div>
                      <h3 className="text-xs font-semibold">UI Scale</h3>
                      <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Scales interface controls and typography without resizing canvas ink.
                      </p>
                    </div>
                    <span
                      className="text-xs font-mono tabular-nums"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {uiScale}%
                    </span>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {[85, 100, 115, 130].map((s) => {
                      const active = uiScale === s;
                      return (
                        <button
                          key={s}
                          onClick={() => handleScaleChange(s)}
                          className="h-8 rounded-lg border text-xs font-mono transition-colors"
                          style={{
                            backgroundColor: active ? "var(--bg-subtle)" : "var(--bg-app)",
                            borderColor: active ? "var(--text-primary)" : "var(--border-subtle)",
                            color: active ? "var(--text-primary)" : "var(--text-secondary)",
                            fontWeight: active ? 600 : 500,
                          }}
                        >
                          {s}%
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Window Frame (Desktop Only) */}
                {isDesktop && (
                  <section
                    className="space-y-2 pt-4 border-t"
                    style={{ borderColor: "var(--border-subtle)" }}
                  >
                    <div>
                      <h3 className="text-xs font-semibold">Window Frame</h3>
                      <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Desktop titlebar visibility behavior.
                      </p>
                    </div>
                    <div className="grid grid-cols-3 gap-1.5">
                      {[
                        { id: "auto", label: "Auto" },
                        { id: "decorations", label: "Framed" },
                        { id: "frameless", label: "Frameless" },
                      ].map((d) => {
                        const active = decorationsMode === d.id;
                        return (
                          <button
                            key={d.id}
                            onClick={() => handleDecorationsChange(d.id as WindowDecorationsMode)}
                            className="h-8 rounded-lg border text-xs transition-colors"
                            style={{
                              backgroundColor: active ? "var(--bg-subtle)" : "var(--bg-app)",
                              borderColor: active ? "var(--text-primary)" : "var(--border-subtle)",
                              color: active ? "var(--text-primary)" : "var(--text-secondary)",
                              fontWeight: active ? 600 : 500,
                            }}
                          >
                            {d.label}
                          </button>
                        );
                      })}
                    </div>
                  </section>
                )}
              </>
            )}

            {activeCategory === "canvas" && (
              <>
                {/* Board Mode */}
                <section className="space-y-2">
                  <div>
                    <h3 className="text-xs font-semibold">Board Mode</h3>
                    <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Switch active board between paginated A4 sheets and unbounded canvas.
                    </p>
                  </div>
                  <div className="grid grid-cols-2 gap-2">
                    {[
                      {
                        id: "notebook" as BoardMode,
                        label: "Notebook (A4)",
                        icon: <FileText size={14} />,
                      },
                      {
                        id: "infinite" as BoardMode,
                        label: "Infinite Canvas",
                        icon: <LayoutGrid size={14} />,
                      },
                    ].map((m) => {
                      const active = boardMode === m.id;
                      return (
                        <button
                          key={m.id}
                          onClick={() => onBoardModeChange(m.id)}
                          className="h-9 flex items-center justify-center gap-2 rounded-lg border text-xs transition-colors"
                          style={{
                            backgroundColor: active ? "var(--bg-subtle)" : "var(--bg-app)",
                            borderColor: active ? "var(--text-primary)" : "var(--border-subtle)",
                            color: active ? "var(--text-primary)" : "var(--text-secondary)",
                            fontWeight: active ? 600 : 500,
                          }}
                        >
                          {m.icon}
                          <span>{m.label}</span>
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Paper Ruling */}
                <section
                  className="space-y-2 pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <h3 className="text-xs font-semibold">Paper Ruling</h3>
                    <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Background guide pattern on pages or infinite canvas.
                    </p>
                  </div>
                  <div className="grid grid-cols-4 gap-1.5">
                    {[
                      { id: "lined" as PaperStyle, label: "Lined" },
                      { id: "grid" as PaperStyle, label: "Grid" },
                      { id: "dots" as PaperStyle, label: "Dots" },
                      { id: "blank" as PaperStyle, label: "Blank" },
                    ].map((p) => {
                      const active = paperStyle === p.id;
                      return (
                        <button
                          key={p.id}
                          onClick={() => onPaperStyleChange(p.id)}
                          className="h-8 rounded-lg border text-xs transition-colors"
                          style={{
                            backgroundColor: active ? "var(--bg-subtle)" : "var(--bg-app)",
                            borderColor: active ? "var(--text-primary)" : "var(--border-subtle)",
                            color: active ? "var(--text-primary)" : "var(--text-secondary)",
                            fontWeight: active ? 600 : 500,
                          }}
                        >
                          {p.label}
                        </button>
                      );
                    })}
                  </div>
                </section>

                {/* Page Boundary Clamping */}
                <section
                  className="pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    disabled={boardMode !== "notebook"}
                    onClick={() => onClampToPagesChange(!clampToPages)}
                    className={`w-full flex items-center justify-between px-3.5 py-3 rounded-lg border text-left transition-colors ${
                      boardMode !== "notebook" ? "opacity-50 cursor-not-allowed" : "cursor-pointer"
                    }`}
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div>
                      <div className="text-xs font-semibold">Clip strokes to page edges</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        {boardMode === "notebook"
                          ? "Prevents ink from spilling outside A4 sheet bounds."
                          : "Only applies when Board Mode is set to Notebook (A4)."}
                      </div>
                    </div>
                    <div
                      className="w-9 h-5 rounded-full flex items-center p-0.5 flex-shrink-0 transition-colors"
                      style={{
                        backgroundColor: clampToPages
                          ? "var(--btn-primary-bg)"
                          : "var(--border-color)",
                        justifyContent: clampToPages ? "flex-end" : "flex-start",
                      }}
                    >
                      <div
                        className="w-4 h-4 rounded-full"
                        style={{
                          backgroundColor: clampToPages
                            ? "var(--btn-primary-text)"
                            : "var(--bg-panel)",
                        }}
                      />
                    </div>
                  </button>
                </section>
              </>
            )}

            {activeCategory === "ink" && (
              <>
                {/* Shape Regularization (Passive Blend) */}
                <section className="space-y-2.5">
                  <div className="flex items-start justify-between gap-4">
                    <div>
                      <h3 className="text-xs font-semibold">Shape Regularization</h3>
                      <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Gently trues recognized lines, circles, ellipses, triangles, and rectangles
                        upon lift without altering normal handwriting.
                      </p>
                    </div>
                    <span
                      className="text-xs font-mono tabular-nums flex-shrink-0"
                      style={{ color: "var(--text-secondary)" }}
                    >
                      {shapeRegularization === 0 ? "Off" : `${shapeRegularization}%`}
                    </span>
                  </div>

                  {/* Zone-Based Preset Buttons */}
                  <div className="grid grid-cols-5 gap-1.5">
                    {REGULARIZATION_ZONES.map((zone) => {
                      const inZone =
                        shapeRegularization >= zone.min && shapeRegularization <= zone.max;
                      return (
                        <button
                          key={zone.label}
                          type="button"
                          onClick={() => onShapeRegularizationChange(zone.value)}
                          className="h-7 rounded-lg border text-[11px] transition-colors"
                          style={{
                            backgroundColor: inZone ? "var(--bg-subtle)" : "var(--bg-app)",
                            borderColor: inZone ? "var(--text-primary)" : "var(--border-subtle)",
                            color: inZone ? "var(--text-primary)" : "var(--text-secondary)",
                            fontWeight: inZone ? 600 : 500,
                          }}
                        >
                          {zone.label}
                        </button>
                      );
                    })}
                  </div>

                  {/* Custom Zero-Tail Range Slider */}
                  <div className="relative h-5 flex items-center">
                    <div
                      className="w-full h-1.5 rounded-full overflow-hidden"
                      style={{ backgroundColor: "var(--border-subtle)" }}
                    >
                      <div
                        className="h-full rounded-full"
                        style={{
                          width: `${shapeRegularization}%`,
                          backgroundColor: "var(--text-primary)",
                        }}
                      />
                    </div>
                    <div
                      className="w-4 h-4 rounded-full border-2 shadow-xs pointer-events-none absolute top-1/2 -translate-y-1/2"
                      style={{
                        left: `calc(${shapeRegularization}% - ${(shapeRegularization / 100) * 16}px)`,
                        backgroundColor: "var(--bg-panel)",
                        borderColor: "var(--text-primary)",
                      }}
                    />
                    <input
                      type="range"
                      min={0}
                      max={100}
                      step={5}
                      value={shapeRegularization}
                      onChange={(e) => onShapeRegularizationChange(Number(e.target.value))}
                      aria-label="Shape Regularization"
                      className="absolute inset-0 w-full h-full opacity-0 cursor-pointer m-0"
                    />
                  </div>
                </section>

                {/* Hold to Snap Toggle */}
                <section
                  className="pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <button
                    type="button"
                    onClick={() => onHoldToSnapChange(!holdToSnap)}
                    className="w-full flex items-center justify-between px-3.5 py-3 rounded-lg border text-left cursor-pointer transition-colors"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="pr-4">
                      <div className="text-xs font-semibold">Hold to Snap Shapes</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Pause ~400 ms at the end of a stroke to snap to exact geometry. Drag while
                        still holding to resize or rotate before lifting.
                      </div>
                    </div>
                    <div
                      className="w-9 h-5 rounded-full flex items-center p-0.5 flex-shrink-0 transition-colors"
                      style={{
                        backgroundColor: holdToSnap
                          ? "var(--btn-primary-bg)"
                          : "var(--border-color)",
                        justifyContent: holdToSnap ? "flex-end" : "flex-start",
                      }}
                    >
                      <div
                        className="w-4 h-4 rounded-full"
                        style={{
                          backgroundColor: holdToSnap
                            ? "var(--btn-primary-text)"
                            : "var(--bg-panel)",
                        }}
                      />
                    </div>
                  </button>
                </section>

                {/* Stylus & Touch Input */}
                <section
                  className="space-y-2.5 pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div>
                    <h3 className="text-xs font-semibold">Stylus & Touch Input</h3>
                    <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                      Separate active digitizer pens from capacitive finger touch on 2-in-1 displays.
                    </p>
                  </div>

                  {/* Palm Rejection Toggle */}
                  <button
                    type="button"
                    onClick={() => onPalmRejectionChange(!palmRejection)}
                    className="w-full flex items-center justify-between px-3.5 py-3 rounded-lg border text-left cursor-pointer transition-colors"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="pr-4">
                      <div className="text-xs font-semibold">Palm Rejection</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Ignores resting hand touch while the stylus is active or hovering near the
                        screen, and filters oversized palm contacts.
                      </div>
                    </div>
                    <div
                      className="w-9 h-5 rounded-full flex items-center p-0.5 flex-shrink-0 transition-colors"
                      style={{
                        backgroundColor: palmRejection
                          ? "var(--btn-primary-bg)"
                          : "var(--border-color)",
                        justifyContent: palmRejection ? "flex-end" : "flex-start",
                      }}
                    >
                      <div
                        className="w-4 h-4 rounded-full"
                        style={{
                          backgroundColor: palmRejection
                            ? "var(--btn-primary-text)"
                            : "var(--bg-panel)",
                        }}
                      />
                    </div>
                  </button>

                  {/* Draw with Touch Toggle */}
                  <button
                    type="button"
                    onClick={() => onAllowTouchDrawChange(!allowTouchDraw)}
                    className="w-full flex items-center justify-between px-3.5 py-3 rounded-lg border text-left cursor-pointer transition-colors"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div className="pr-4">
                      <div className="text-xs font-semibold">Draw with Touch</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        When off, touch only pans and pinch-zooms; only stylus and mouse draw. When
                        on, single-finger touch draws and two fingers pinch-zoom.
                      </div>
                    </div>
                    <div
                      className="w-9 h-5 rounded-full flex items-center p-0.5 flex-shrink-0 transition-colors"
                      style={{
                        backgroundColor: allowTouchDraw
                          ? "var(--btn-primary-bg)"
                          : "var(--border-color)",
                        justifyContent: allowTouchDraw ? "flex-end" : "flex-start",
                      }}
                    >
                      <div
                        className="w-4 h-4 rounded-full"
                        style={{
                          backgroundColor: allowTouchDraw
                            ? "var(--btn-primary-text)"
                            : "var(--bg-panel)",
                        }}
                      />
                    </div>
                  </button>
                </section>

                {/* Input Stabilization Status */}
                <section
                  className="pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div
                    className="flex items-center justify-between px-3.5 py-2.5 rounded-lg border"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div>
                      <div className="text-xs font-semibold">Input Stabilization</div>
                      <div className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                        Screen-space One-Euro filtering removes jitter at all zoom levels.
                      </div>
                    </div>
                    <span
                      className="text-[11px] font-mono px-2 py-0.5 rounded border"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-color)",
                        color: "var(--text-primary)",
                      }}
                    >
                      Hard (Fixed)
                    </span>
                  </div>
                </section>
              </>
            )}

            {activeCategory === "shortcuts" && (
              <>
                {/* Top Action Bar */}
                <div className="flex items-center justify-between gap-3">
                  <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                    Configure stylus barrel buttons and custom keyboard shortcuts.
                  </p>
                  <button
                    type="button"
                    onClick={() => {
                      setRecordingAction(null);
                      setDetectingSlot(null);
                      setWizardStep(0);
                      setWizardMessage(null);
                      onKeybindsChange(cloneDefaultKeybinds());
                    }}
                    className="px-2.5 h-7 rounded-lg border text-[11px] font-medium flex-shrink-0 transition-colors hover:opacity-80"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-color)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    Reset Defaults
                  </button>
                </div>

                {/* Stylus Barrel & Tail Button Bindings */}
                <section className="space-y-2.5">
                  <div className="flex items-center justify-between gap-2">
                    <h3 className="text-xs font-semibold">Stylus Buttons</h3>
                    <button
                      type="button"
                      onClick={() => {
                        setDetectingSlot(null);
                        if (wizardStep === 0 || wizardStep === 3) {
                          setWizardMessage(null);
                          setWizardStep(1);
                        } else {
                          setWizardStep(0);
                        }
                      }}
                      className="px-2.5 h-7 rounded-lg border text-[11px] font-medium transition-colors"
                      style={{
                        backgroundColor:
                          wizardStep === 1 || wizardStep === 2
                            ? "var(--btn-primary-bg)"
                            : "var(--bg-app)",
                        borderColor:
                          wizardStep === 1 || wizardStep === 2
                            ? "var(--text-primary)"
                            : "var(--border-color)",
                        color:
                          wizardStep === 1 || wizardStep === 2
                            ? "var(--btn-primary-text)"
                            : "var(--text-primary)",
                      }}
                    >
                      {wizardStep === 1 || wizardStep === 2 ? "Cancel Wizard" : "Setup Wizard"}
                    </button>
                  </div>

                  {/* Interactive Smart Stylus Wizard / Live Capture Pad */}
                  {(wizardStep > 0 || detectingSlot || wizardMessage) && (
                    <div
                      className="p-3 rounded-lg border space-y-2"
                      style={{
                        backgroundColor: "var(--bg-subtle)",
                        borderColor: "var(--border-color)",
                      }}
                    >
                      {wizardStep === 1 && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold">
                            Step 1 / 2: Press or hold your Eraser barrel button (hovering or tapping in the box below)
                          </div>
                          <button
                            type="button"
                            onClick={() => setWizardStep(2)}
                            className="text-[11px] px-2 py-0.5 rounded border"
                            style={{
                              backgroundColor: "var(--bg-panel)",
                              borderColor: "var(--border-color)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            Skip
                          </button>
                        </div>
                      )}
                      {wizardStep === 2 && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold">
                            Step 2 / 2: Press your Pan / Hand barrel button in the box below
                          </div>
                          <button
                            type="button"
                            onClick={() => setWizardStep(3)}
                            className="text-[11px] px-2 py-0.5 rounded border"
                            style={{
                              backgroundColor: "var(--bg-panel)",
                              borderColor: "var(--border-color)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            Skip
                          </button>
                        </div>
                      )}
                      {wizardStep === 3 && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold">
                            Stylus button calibration complete
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              setWizardStep(0);
                              setWizardMessage(null);
                            }}
                            className="text-[11px] px-2 py-0.5 rounded border"
                            style={{
                              backgroundColor: "var(--bg-panel)",
                              borderColor: "var(--border-color)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            Done
                          </button>
                        </div>
                      )}
                      {detectingSlot && (
                        <div className="flex items-center justify-between gap-2">
                          <div className="text-xs font-semibold">
                            Listening: press or tap with your stylus button inside the box below
                          </div>
                          <button
                            type="button"
                            onClick={() => setDetectingSlot(null)}
                            className="text-[11px] px-2 py-0.5 rounded border"
                            style={{
                              backgroundColor: "var(--bg-panel)",
                              borderColor: "var(--border-color)",
                              color: "var(--text-secondary)",
                            }}
                          >
                            Cancel
                          </button>
                        </div>
                      )}
                      {wizardMessage && (
                        <div className="text-[11px]" style={{ color: "var(--text-secondary)" }}>
                          {wizardMessage}
                        </div>
                      )}
                    </div>
                  )}

                  <div
                    className="rounded-lg border divide-y overflow-hidden"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    {(
                      [
                        {
                          key: "stylusButton1" as const,
                          label: "Stylus Barrel Slot 1",
                        },
                        {
                          key: "stylusButton2" as const,
                          label: "Stylus Barrel Slot 2",
                        },
                        {
                          key: "stylusTailEraser" as const,
                          label: "Tail Eraser End",
                        },
                      ] as const
                    ).map((slot) => {
                      const sig = keybinds.stylusSignatures[slot.key];
                      const isListening = detectingSlot === slot.key;
                      return (
                        <div
                          key={slot.key}
                          className="flex items-center justify-between gap-2 px-3.5 py-2.5"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <div className="min-w-0">
                            <div className="text-xs font-medium">{slot.label}</div>
                            <div className="text-[10px] font-mono" style={{ color: "var(--text-muted)" }}>
                              {sig?.hwLabel || "Unassigned"}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5 flex-shrink-0">
                            <button
                              type="button"
                              onClick={() => {
                                setWizardStep(0);
                                setWizardMessage(null);
                                setDetectingSlot(isListening ? null : slot.key);
                              }}
                              className="h-7 px-2 rounded-md border text-[11px] font-medium transition-colors"
                              style={{
                                backgroundColor: isListening
                                  ? "var(--btn-primary-bg)"
                                  : "var(--bg-panel)",
                                borderColor: isListening
                                  ? "var(--text-primary)"
                                  : "var(--border-color)",
                                color: isListening
                                  ? "var(--btn-primary-text)"
                                  : "var(--text-secondary)",
                              }}
                            >
                              {isListening ? "Press..." : "Detect"}
                            </button>
                            <select
                              value={keybinds[slot.key]}
                              onChange={(e) =>
                                onKeybindsChange({
                                  ...keybinds,
                                  [slot.key]: e.target.value as StylusButtonAction,
                                })
                              }
                              className="h-7 px-2 rounded-md border text-[11px] outline-none"
                              style={{
                                backgroundColor: "var(--bg-panel)",
                                borderColor: "var(--border-color)",
                                color: "var(--text-primary)",
                              }}
                            >
                              {STYLUS_ACTION_OPTIONS.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                  {opt.label}
                                </option>
                              ))}
                            </select>
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* Interactive Stylus Capture & Diagnostic Pad */}
                  <div
                    onPointerDown={(e) => handleStylusPadPointer(e, false)}
                    onPointerMove={(e) => handleStylusPadPointer(e, true)}
                    onPointerLeave={() => {
                      lastHoverNonPrimaryMaskRef.current = 0;
                    }}
                    onMouseDown={(e) => e.preventDefault()}
                    onContextMenu={(e) => e.preventDefault()}
                    className="px-3.5 py-3 rounded-lg border border-dashed text-[11px] font-mono text-center select-none"
                    style={{
                      backgroundColor:
                        detectingSlot || wizardStep === 1 || wizardStep === 2
                          ? "var(--bg-subtle)"
                          : "var(--bg-panel)",
                      borderColor:
                        detectingSlot || wizardStep === 1 || wizardStep === 2
                          ? "var(--text-primary)"
                          : "var(--border-color)",
                      color: "var(--text-secondary)",
                    }}
                  >
                    {stylusTestText}
                  </div>
                </section>

                {/* Customizable Keyboard Shortcuts */}
                <section
                  className="space-y-2 pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold">Keyboard Shortcuts</h3>
                    <span className="text-[10px]" style={{ color: "var(--text-muted)" }}>
                      Click any shortcut to rebind
                    </span>
                  </div>
                  <div
                    className="rounded-lg border divide-y overflow-hidden"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    {KEYBOARD_ACTION_META.map((item) => {
                      const isRec = recordingAction === item.id;
                      return (
                        <div
                          key={item.id}
                          className="flex items-center justify-between px-3.5 py-2 text-xs"
                          style={{ borderColor: "var(--border-subtle)" }}
                        >
                          <span>{item.label}</span>
                          <button
                            type="button"
                            data-keybind-recording={isRec ? "true" : undefined}
                            onClick={() => setRecordingAction(isRec ? null : item.id)}
                            className="font-mono text-[11px] px-2.5 py-0.5 rounded border transition-colors cursor-pointer"
                            style={{
                              backgroundColor: isRec ? "var(--btn-primary-bg)" : "var(--bg-panel)",
                              borderColor: isRec
                                ? "var(--text-primary)"
                                : "var(--border-color)",
                              color: isRec ? "var(--btn-primary-text)" : "var(--text-primary)",
                            }}
                          >
                            {isRec
                              ? "Press keys... (Esc)"
                              : formatBindingDisplay(keybinds.keyboard[item.id])}
                          </button>
                        </div>
                      );
                    })}
                  </div>
                </section>

                {/* Fixed Navigation Reference */}
                <section
                  className="space-y-2 pt-4 border-t"
                  style={{ borderColor: "var(--border-subtle)" }}
                >
                  <h3 className="text-xs font-semibold">Navigation Gestures</h3>
                  <div
                    className="rounded-lg border divide-y overflow-hidden"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    {NAVIGATION_HINTS.map((h) => (
                      <div
                        key={h.action}
                        className="flex items-center justify-between px-3.5 py-2 text-xs"
                        style={{ borderColor: "var(--border-subtle)" }}
                      >
                        <span style={{ color: "var(--text-secondary)" }}>{h.action}</span>
                        <kbd
                          className="font-mono text-[11px] px-2 py-0.5 rounded border"
                          style={{
                            backgroundColor: "var(--bg-panel)",
                            borderColor: "var(--border-color)",
                            color: "var(--text-muted)",
                          }}
                        >
                          {h.gesture}
                        </kbd>
                      </div>
                    ))}
                  </div>
                </section>
              </>
            )}

            {activeCategory === "storage" && (
              <section className="space-y-3">
                <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Boards, strokes, embedded images, and PDFs are stored locally on this device.
                </p>
                <div className="grid grid-cols-2 gap-2.5">
                  <div
                    className="p-3.5 rounded-lg border"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div
                      className="text-[10px] font-mono uppercase tracking-wider"
                      style={{ color: "var(--text-muted)" }}
                    >
                      Local Boards
                    </div>
                    <div className="text-lg font-mono font-semibold mt-1">
                      {storageStats.boards}
                    </div>
                  </div>
                  <div
                    className="p-3.5 rounded-lg border"
                    style={{
                      backgroundColor: "var(--bg-app)",
                      borderColor: "var(--border-subtle)",
                    }}
                  >
                    <div
                      className="text-[10px] font-mono uppercase tracking-wider"
                      style={{ color: "var(--text-muted)" }}
                    >
                      Browser Storage Used
                    </div>
                    <div className="text-lg font-mono font-semibold mt-1">
                      {formatBytes(storageStats.bytes)}
                    </div>
                  </div>
                </div>
              </section>
            )}

            {activeCategory === "ai" && (
              <section
                className="p-4 rounded-lg border space-y-1.5"
                style={{
                  backgroundColor: "var(--bg-app)",
                  borderColor: "var(--border-subtle)",
                }}
              >
                <div className="flex items-center justify-between">
                  <h3 className="text-xs font-semibold">AI Study Assistant</h3>
                  <span
                    className="text-[10px] font-mono uppercase px-2 py-0.5 rounded border"
                    style={{
                      backgroundColor: "var(--bg-subtle)",
                      borderColor: "var(--border-color)",
                      color: "var(--text-muted)",
                    }}
                  >
                    Planned
                  </span>
                </div>
                <p className="text-[11px]" style={{ color: "var(--text-muted)" }}>
                  Model provider, local API endpoint, and notebook context rules will live here once
                  the AI tutor module is enabled.
                </p>
              </section>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
