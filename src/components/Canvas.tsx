import { useRef, useEffect, forwardRef, useImperativeHandle } from "react";
import { BoardMode, PaperStyle, PageLayout, getLocalBoard, saveLocalBoard } from "../lib/storage";
import { EffectiveTheme } from "../hooks/useTheme";
import { getNativeClipboardImage } from "../lib/window";
import {
  recognizeShape,
  regularizeStrokePoints,
  transformSnappedShape,
  ShapeMatch,
} from "../lib/shapeRecognition";
import {
  DEFAULT_KEYBINDS,
  KeybindConfig,
  StylusButtonAction,
  matchesKeybind,
  matchesStylusSignature,
} from "../lib/keybinds";
import { getNativeStylusState, subscribeNativeStylus } from "../lib/nativeStylus";

function getDpr(): number {
  return Math.min(Math.max(window.devicePixelRatio || 1, 1), 2);
}

function oneEuroAlpha(dt: number, cutoffHz: number): number {
  const r = 2 * Math.PI * cutoffHz * dt;
  return r / (r + 1);
}

export interface StrokeData {
  id: string;
  points: number[][]; // [x, y, pressure]
  color: string;
  size: number;
  createdAt?: number;
  page?: number;
}

export interface ImageElement {
  id: string;
  src: string;
  x: number;
  y: number;
  width: number;
  height: number;
  createdAt?: number;
  page?: number;
}

// Unified action history for complete undo/redo
type HistoryAction =
  | { type: "add_stroke"; stroke: StrokeData }
  | { type: "delete"; strokes: StrokeData[]; images: ImageElement[] }
  | {
      type: "move";
      items: {
        id: string;
        kind: "stroke" | "image";
        prev: { x: number; y: number } | number[][];
        next: { x: number; y: number } | number[][];
      }[];
    }
  | {
      type: "resize_image";
      id: string;
      prev: { x: number; y: number; width: number; height: number };
      next: { x: number; y: number; width: number; height: number };
    }
  | { type: "add_image"; image: ImageElement }
  | { type: "clear"; strokes: StrokeData[]; images: ImageElement[] };

interface CanvasProps {
  tool: string;
  color: string;
  strokeWidth: number;
  shapeRegularization?: number;
  holdToSnap?: boolean;
  palmRejection?: boolean;
  allowTouchDraw?: boolean;
  keybinds?: KeybindConfig;
  theme: EffectiveTheme;
  mode: BoardMode;
  paperStyle: PaperStyle;
  pageCount: number;
  pageLayout: PageLayout;
  pageBackgrounds?: Record<number, string>;
  boardId?: string;
  clampToPages?: boolean;
  onToolChange?: (tool: string) => void;
  onBrushSizeChange?: (newSize: number) => void;
  onCurrentPageChange?: (page: number) => void;
  onThumbnailsUpdate?: (thumbnails: Record<number, string>) => void;
}

export interface CanvasHandle {
  undo: () => void;
  redo: () => void;
  clear: () => void;
  insertImage: (file: File) => void;
  focusPage: (pageIndex: number) => void;
  exportPng: () => string | null;
  getStrokes: () => StrokeData[];
  getImages: () => ImageElement[];
  setElements: (strokes: StrokeData[], images: ImageElement[]) => void;
}

// A4 Page dimensions & spacing in continuous world space
const PAGE_W = 800;
const PAGE_H = 1130;
const PAGE_GAP = 60;

export interface ThemePalette {
  deskBg: string;
  paperBg: string;
  paperBorder: string;
  lineColor: string;
  gridColor: string;
  dotColor: string;
  marginRed: string;
  pageLabel: string;
  shadowAlpha1: string;
  shadowAlpha2: string;
  spineShadow: string;
}

const LIGHT_FALLBACK_PALETTE: ThemePalette = {
  deskBg: "#d5dae2",
  paperBg: "#ffffff",
  paperBorder: "#bcc3cd",
  lineColor: "#94a3b8",
  gridColor: "#cbd5e1",
  dotColor: "#94a3b8",
  marginRed: "#ef4444",
  pageLabel: "#4b5668",
  shadowAlpha1: "rgba(0, 0, 0, 0.10)",
  shadowAlpha2: "rgba(0, 0, 0, 0.05)",
  spineShadow: "rgba(0, 0, 0, 0.14)",
};

const themePaletteCache = new Map<EffectiveTheme, ThemePalette>();
let themeProbeEl: HTMLDivElement | null = null;

export function invalidateThemePaletteCache() {
  themePaletteCache.clear();
}

function getThemeProbeEl(): HTMLDivElement | null {
  if (typeof document === "undefined") return null;
  if (!themeProbeEl || !themeProbeEl.isConnected) {
    themeProbeEl = document.createElement("div");
    themeProbeEl.setAttribute("aria-hidden", "true");
    themeProbeEl.style.cssText =
      "position:fixed;visibility:hidden;pointer-events:none;width:0;height:0;overflow:hidden;";
    document.documentElement.appendChild(themeProbeEl);
  }
  return themeProbeEl;
}

export function getThemeColors(t: EffectiveTheme): ThemePalette {
  const cached = themePaletteCache.get(t);
  if (cached) return cached;

  if (typeof document === "undefined") return LIGHT_FALLBACK_PALETTE;

  const activeTheme = document.documentElement.getAttribute("data-theme");
  let targetEl: Element | null = null;
  if (activeTheme === t || (!activeTheme && t === "light")) {
    targetEl = document.documentElement;
  } else {
    const probe = getThemeProbeEl();
    if (probe) {
      probe.setAttribute("data-theme", t);
      targetEl = probe;
    } else {
      targetEl = document.documentElement;
    }
  }

  const styles = getComputedStyle(targetEl);
  const readVar = (name: string, fallback: string) =>
    styles.getPropertyValue(name).trim() || fallback;

  const palette: ThemePalette = {
    deskBg: readVar("--bg-desk", LIGHT_FALLBACK_PALETTE.deskBg),
    paperBg: readVar("--paper-bg", LIGHT_FALLBACK_PALETTE.paperBg),
    paperBorder: readVar(
      "--paper-border",
      readVar("--border-color", LIGHT_FALLBACK_PALETTE.paperBorder),
    ),
    lineColor: readVar("--line-color", LIGHT_FALLBACK_PALETTE.lineColor),
    gridColor: readVar("--grid-color", LIGHT_FALLBACK_PALETTE.gridColor),
    dotColor: readVar("--dot-color", LIGHT_FALLBACK_PALETTE.dotColor),
    marginRed: readVar("--margin-red", LIGHT_FALLBACK_PALETTE.marginRed),
    pageLabel: readVar(
      "--page-label",
      readVar("--text-secondary", LIGHT_FALLBACK_PALETTE.pageLabel),
    ),
    shadowAlpha1: readVar("--shadow-alpha-1", LIGHT_FALLBACK_PALETTE.shadowAlpha1),
    shadowAlpha2: readVar("--shadow-alpha-2", LIGHT_FALLBACK_PALETTE.shadowAlpha2),
    spineShadow: readVar("--spine-shadow", LIGHT_FALLBACK_PALETTE.spineShadow),
  };

  themePaletteCache.set(t, palette);
  return palette;
}

// Color adaptation & inversion for theme switches (black <-> white, contrast optimization)
const colorAdaptCache = new Map<string, string>();

function parseColorToRgb(str: string): [number, number, number] {
  if (str.startsWith("#")) {
    let hex = str.slice(1);
    if (hex.length === 3) {
      hex = hex[0] + hex[0] + hex[1] + hex[1] + hex[2] + hex[2];
    }
    const num = parseInt(hex, 16);
    return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
  }
  const match = str.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/i);
  if (match) {
    return [parseInt(match[1]), parseInt(match[2]), parseInt(match[3])];
  }
  return [25, 32, 44];
}

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  r /= 255;
  g /= 255;
  b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r: h = (g - b) / d + (g < b ? 6 : 0); break;
      case g: h = (b - r) / d + 2; break;
      case b: h = (r - g) / d + 4; break;
    }
    h /= 6;
  }
  return [h * 360, s, l];
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  h = ((h % 360) + 360) % 360 / 360;
  let r: number, g: number, b: number;

  if (s === 0) {
    r = g = b = l;
  } else {
    const hue2rgb = (p: number, q: number, t: number) => {
      if (t < 0) t += 1;
      if (t > 1) t -= 1;
      if (t < 1 / 6) return p + (q - p) * 6 * t;
      if (t < 1 / 2) return q;
      if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
      return p;
    };
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function computeAdaptiveStrokeColor(rawColor: string, theme: EffectiveTheme): string {
  const [r, g, b] = parseColorToRgb(rawColor);
  const isDarkPaper = theme === "dark" || theme === "charcoal";
  const [h, s, l] = rgbToHsl(r, g, b);

  // Check if stroke is monochrome/grayscale (black, gray, white)
  const isMonochrome = s < 0.16 || Math.max(Math.abs(r - g), Math.abs(g - b), Math.abs(r - b)) < 22;

  if (isMonochrome) {
    if (isDarkPaper) {
      // In dark mode: black/dark strokes adapt to bright ink
      if (l < 0.45) {
        const newL = Math.max(0.88, 1 - l * 0.35);
        const [nr, ng, nb] = hslToRgb(h, 0, newL);
        return `rgb(${nr}, ${ng}, ${nb})`;
      }
      return rawColor;
    } else {
      // In light/warm mode: white/very light strokes adapt to dark ink
      if (l > 0.75) {
        const newL = Math.min(0.12, (1 - l) * 0.35);
        const [nr, ng, nb] = hslToRgb(h, 0, newL);
        return `rgb(${nr}, ${ng}, ${nb})`;
      }
      return rawColor;
    }
  }

  // Chromatic color (Red, Blue, Green, Violet, Amber, etc.):
  // Keep the user's selected hue and saturation, but ensure luminance is legible on the paper background.
  if (isDarkPaper) {
    // If a color is too dark, boost lightness so it pops against dark paper
    if (l < 0.58) {
      const newL = Math.min(0.72, Math.max(0.60, l * 1.35));
      const [nr, ng, nb] = hslToRgb(h, Math.min(1, s * 1.05), newL);
      return `rgb(${nr}, ${ng}, ${nb})`;
    }
  } else {
    // If a color is too pale on light/warm paper, pull lightness down
    if (l > 0.72) {
      const newL = Math.min(0.48, l * 0.7);
      const [nr, ng, nb] = hslToRgb(h, s, newL);
      return `rgb(${nr}, ${ng}, ${nb})`;
    }
  }

  return rawColor;
}

export function getAdaptiveStrokeColor(rawColor: string, theme: EffectiveTheme): string {
  const cacheKey = `${rawColor}_${theme}`;
  const cached = colorAdaptCache.get(cacheKey);
  if (cached) return cached;

  const res = computeAdaptiveStrokeColor(rawColor, theme);
  colorAdaptCache.set(cacheKey, res);
  return res;
}

const Canvas = forwardRef<CanvasHandle, CanvasProps>(
  (
    {
      tool,
      color,
      strokeWidth,
      shapeRegularization = 40,
      holdToSnap = true,
      palmRejection = true,
      allowTouchDraw = false,
      keybinds = DEFAULT_KEYBINDS,
      theme,
      mode,
      paperStyle,
      pageCount,
      pageLayout,
      pageBackgrounds = {},
      boardId,
      clampToPages = true,
      onToolChange,
      onBrushSizeChange,
      onCurrentPageChange,
      onThumbnailsUpdate,
    },
    ref,
  ) => {
    const containerRef = useRef<HTMLDivElement>(null);
    const bgRef = useRef<HTMLCanvasElement>(null);
    const mainRef = useRef<HTMLCanvasElement>(null);
    const drawRef = useRef<HTMLCanvasElement>(null);

    // Canvas state
    const isDrawing = useRef(false);
    const isPanning = useRef(false);
    const currentPoints = useRef<number[][]>([]);
    const strokes = useRef<StrokeData[]>([]);
    const images = useRef<ImageElement[]>([]);
    const imageCache = useRef<Map<string, HTMLImageElement>>(new Map());

    // Page background images cache (for PDF pages)
    const pageBgCache = useRef<Map<number, HTMLImageElement>>(new Map());

    // Unified undo / redo stacks
    const undoStack = useRef<HistoryAction[]>([]);
    const redoStack = useRef<HistoryAction[]>([]);

    // Camera
    const cam = useRef({ x: 0, y: 0, zoom: 1 });
    const panStart = useRef({ x: 0, y: 0 });
    const spaceDown = useRef(false);
    const rafId = useRef<number | null>(null);

    // Selection & Manipulation state
    const selection = useRef<Set<string>>(new Set());
    const isDragging = useRef(false);
    const isResizing = useRef(false);
    const isRubberBand = useRef(false);
    const resizeCorner = useRef<string | null>(null);
    const dragLast = useRef({ x: 0, y: 0 });
    const rubberStart = useRef({ x: 0, y: 0 });
    const rubberEnd = useRef({ x: 0, y: 0 });
    const resizeStart = useRef({ x: 0, y: 0 });
    const resizeOrig = useRef({ x: 0, y: 0, w: 0, h: 0 });

    const moveSnapshots = useRef<
      {
        id: string;
        kind: "stroke" | "image";
        prev: { x: number; y: number } | number[][];
      }[]
    >([]);

    // Mirror props into refs
    const toolRef = useRef(tool);
    const colorRef = useRef(color);
    const sizeRef = useRef(strokeWidth);
    const regularizationRef = useRef(shapeRegularization);
    const holdToSnapRef = useRef(holdToSnap);
    const palmRejectionRef = useRef(palmRejection);
    const allowTouchDrawRef = useRef(allowTouchDraw);
    const keybindsRef = useRef(keybinds);
    const themeRef = useRef(theme);
    const modeRef = useRef(mode);
    const paperRef = useRef(paperStyle);
    const countRef = useRef(pageCount);
    const layoutRef = useRef(pageLayout);
    const bgsRef = useRef(pageBackgrounds);
    const onToolChangeRef = useRef(onToolChange);
    const onBrushSizeChangeRef = useRef(onBrushSizeChange);
    const onCurrentPageChangeRef = useRef(onCurrentPageChange);
    const boardIdRef = useRef(boardId);
    const clampRef = useRef(clampToPages);
    const onThumbnailsUpdateRef = useRef(onThumbnailsUpdate);

    // One-Euro input stabilizer state for real-time continuous ink dampening
    const stabilizerRef = useRef<{
      x: number;
      y: number;
      dx: number;
      dy: number;
      lastTs: number;
    } | null>(null);

    // Hold-to-snap & live geometric adjustment refs
    const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const snappedMatchRef = useRef<ShapeMatch | null>(null);
    const snapGrabStartRef = useRef<{ x: number; y: number } | null>(null);
    const holdAnchorScreenRef = useRef<{ x: number; y: number } | null>(null);

    // Stylus/touch separation & industry-standard palm rejection refs
    const activePointerIdRef = useRef<number | null>(null);
    const activePointerTypeRef = useRef<string | null>(null);
    const tempPenActionRef = useRef<StylusButtonAction | null>(null);
    const isPenDownRef = useRef<boolean>(false);
    const isPenHoveringRef = useRef<boolean>(false);
    const lastPenTimeRef = useRef<number>(0);
    const rejectedTouchIdsRef = useRef<Set<number>>(new Set());
    const activeTouchPointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
    const touchGestureRef = useRef<{
      mode: "pan" | "pinch";
      lastX: number;
      lastY: number;
      lastDist: number;
    } | null>(null);

    // Dynamic brush-size dot/ring cursor overlay
    const cursorDotRef = useRef<HTMLDivElement>(null);
    const cursorInnerDotRef = useRef<HTMLDivElement>(null);
    const cursorRafRef = useRef<number | null>(null);
    const lastCursorVisualKeyRef = useRef<string>("");
    const lastTouchTimeRef = useRef<number>(0);
    const lastMousePosRef = useRef<{ x: number; y: number } | null>(null);
    const cursorStateRef = useRef<{
      x: number;
      y: number;
      visible: boolean;
      pointerType: string;
      hoverAction: StylusButtonAction | null;
    }>({
      x: 0,
      y: 0,
      visible: false,
      pointerType: "mouse",
      hoverAction: null,
    });

    // Performance Caching: Precomputed Path2D and Bounding Boxes
    const strokePathCache = useRef<Map<string, Path2D>>(new Map());
    const strokeBBoxCache = useRef<Map<string, { x: number; y: number; w: number; h: number }>>(new Map());
    const cachedThumbnails = useRef<Record<number, string>>({});
    const activeStrokePage = useRef<number>(1);
    const boundsCache = useRef<{ minX: number; minY: number; maxX: number; maxY: number } | null>(null);
    const lastReportedPage = useRef<number>(1);
    const lastContainerSizeRef = useRef<{ width: number; height: number } | null>(null);
    const cameraInitializedBoardIdRef = useRef<string | undefined>(undefined);
    const pendingNotebookCenterPageRef = useRef<number | null>(null);

    useEffect(() => { toolRef.current = tool; }, [tool]);
    useEffect(() => { colorRef.current = color; }, [color]);
    useEffect(() => { sizeRef.current = strokeWidth; }, [strokeWidth]);
    useEffect(() => { regularizationRef.current = shapeRegularization; }, [shapeRegularization]);
    useEffect(() => { holdToSnapRef.current = holdToSnap; }, [holdToSnap]);
    useEffect(() => { palmRejectionRef.current = palmRejection; }, [palmRejection]);
    useEffect(() => { allowTouchDrawRef.current = allowTouchDraw; }, [allowTouchDraw]);
    useEffect(() => { keybindsRef.current = keybinds; }, [keybinds]);
    useEffect(() => { onToolChangeRef.current = onToolChange; }, [onToolChange]);
    useEffect(() => { onBrushSizeChangeRef.current = onBrushSizeChange; }, [onBrushSizeChange]);
    useEffect(() => { onCurrentPageChangeRef.current = onCurrentPageChange; }, [onCurrentPageChange]);
    useEffect(() => { boardIdRef.current = boardId; }, [boardId]);
    useEffect(() => { clampRef.current = clampToPages; redrawAll(); }, [clampToPages]);
    useEffect(() => { onThumbnailsUpdateRef.current = onThumbnailsUpdate; }, [onThumbnailsUpdate]);

    useEffect(() => {
      themeRef.current = theme;
      invalidateThemePaletteCache();
      cachedThumbnails.current = {};
      redrawAll();
      scheduleThumbnailUpdate();
    }, [theme]);

    // Live CSS HMR repaint in dev mode when App.css is edited
    useEffect(() => {
      if (!import.meta.env.DEV || typeof document === "undefined") return;
      const observer = new MutationObserver((mutations) => {
        const hasAppCssUpdate = mutations.some((m) => {
          const targets = [
            m.target,
            ...Array.from(m.addedNodes),
            ...Array.from(m.removedNodes),
          ];
          return targets.some((node) => {
            const el = node instanceof HTMLStyleElement ? node : node.parentElement;
            const viteId = el?.getAttribute?.("data-vite-dev-id") || "";
            return viteId.includes("App.css");
          });
        });
        if (hasAppCssUpdate) {
          invalidateThemePaletteCache();
          cachedThumbnails.current = {};
          redrawAll();
          scheduleThumbnailUpdate();
        }
      });
      observer.observe(document.head, {
        childList: true,
        subtree: true,
        characterData: true,
      });
      return () => observer.disconnect();
    }, []);

    useEffect(() => {
      modeRef.current = mode;
      paperRef.current = paperStyle;
      countRef.current = pageCount;
      layoutRef.current = pageLayout;
      bgsRef.current = pageBackgrounds;
      boundsCache.current = null;
      cachedThumbnails.current = {};

      // Sync cached background images cleanly (handles re-import, reordering, deletion)
      const validNums = new Set(Object.keys(pageBackgrounds).map((k) => Number(k)));
      for (const existingKey of Array.from(pageBgCache.current.keys())) {
        if (!validNums.has(existingKey)) {
          pageBgCache.current.delete(existingKey);
        }
      }
      for (const [pageNumStr, dataUrl] of Object.entries(pageBackgrounds)) {
        const num = Number(pageNumStr);
        const existing = pageBgCache.current.get(num);
        if (!existing || existing.src !== dataUrl) {
          const img = new Image();
          img.src = dataUrl;
          img.onload = () => redrawAll();
          pageBgCache.current.set(num, img);
        }
      }

      redrawAll();
      scheduleThumbnailUpdate();
    }, [mode, paperStyle, pageCount, pageLayout, pageBackgrounds]);

    useEffect(() => {
      updateBrushCursor();
    }, [tool, strokeWidth, color, theme]);

    // -------------------------
    //  Page Geometry Calculations & Flexible Layouts
    // -------------------------

    function getPageRect(pageIndex: number): { x: number; y: number; w: number; h: number } {
      const idx = pageIndex - 1;
      const layout = layoutRef.current;

      if (layout === "double") {
        // Facing pages spread with realistic notebook crease
        const spreadGap = 16;
        const row = Math.floor(idx / 2);
        const col = idx % 2;
        const x = col === 0 ? -PAGE_W - spreadGap / 2 : spreadGap / 2;
        const y = row * (PAGE_H + PAGE_GAP);
        return { x, y, w: PAGE_W, h: PAGE_H };
      }

      if (layout === "horizontal") {
        // All sheets side-by-side in 1 horizontal line
        const x = idx * (PAGE_W + PAGE_GAP);
        const y = 0;
        return { x, y, w: PAGE_W, h: PAGE_H };
      }

      if (layout === "grid-3") {
        const cols = 3;
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const totalW = cols * PAGE_W + (cols - 1) * PAGE_GAP;
        const startX = -totalW / 2;
        const x = startX + col * (PAGE_W + PAGE_GAP);
        const y = row * (PAGE_H + PAGE_GAP);
        return { x, y, w: PAGE_W, h: PAGE_H };
      }

      if (layout === "grid-4") {
        const cols = 4;
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const totalW = cols * PAGE_W + (cols - 1) * PAGE_GAP;
        const startX = -totalW / 2;
        const x = startX + col * (PAGE_W + PAGE_GAP);
        const y = row * (PAGE_H + PAGE_GAP);
        return { x, y, w: PAGE_W, h: PAGE_H };
      }

      if (layout === "grid-6") {
        const cols = 6;
        const row = Math.floor(idx / cols);
        const col = idx % cols;
        const totalW = cols * PAGE_W + (cols - 1) * PAGE_GAP;
        const startX = -totalW / 2;
        const x = startX + col * (PAGE_W + PAGE_GAP);
        const y = row * (PAGE_H + PAGE_GAP);
        return { x, y, w: PAGE_W, h: PAGE_H };
      }

      // Default: "single" (1 column centered horizontally)
      const x = -PAGE_W / 2;
      const y = idx * (PAGE_H + PAGE_GAP);
      return { x, y, w: PAGE_W, h: PAGE_H };
    }

    function getNotebookBounds(): { minX: number; minY: number; maxX: number; maxY: number } {
      if (boundsCache.current) return boundsCache.current;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (let i = 1; i <= countRef.current; i++) {
        const p = getPageRect(i);
        if (p.x < minX) minX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.x + p.w > maxX) maxX = p.x + p.w;
        if (p.y + p.h > maxY) maxY = p.y + p.h;
      }
      boundsCache.current = { minX, minY, maxX, maxY };
      return boundsCache.current;
    }

    function clampCamera() {
      if (modeRef.current !== "notebook") return;
      const b = getNotebookBounds();
      if (b.minX === Infinity) return;
      const rect = getRect();
      const zoom = cam.current.zoom;

      // Allow comfortable padding around pages but clamp infinite scrolling
      const padX = Math.max(160, rect.width * 0.4);
      const padY = Math.max(160, rect.height * 0.4);

      const minCamX = rect.width - padX - b.maxX * zoom;
      const maxCamX = padX - b.minX * zoom;
      const minCamY = rect.height - padY - b.maxY * zoom;
      const maxCamY = padY - b.minY * zoom;

      cam.current.x = Math.max(minCamX, Math.min(maxCamX, cam.current.x));
      cam.current.y = Math.max(minCamY, Math.min(maxCamY, cam.current.y));
    }

    function getPageForWorldPoint(wx: number, wy: number): number | null {
      for (let i = 1; i <= countRef.current; i++) {
        const p = getPageRect(i);
        if (wx >= p.x && wx <= p.x + p.w && wy >= p.y && wy <= p.y + p.h) {
          return i;
        }
      }
      return null;
    }

    function saveLastViewedPage(page: number) {
      const id = boardIdRef.current;
      if (!id || modeRef.current !== "notebook" || cameraInitializedBoardIdRef.current !== id) {
        return;
      }
      const clamped = Math.max(1, Math.min(Math.max(1, countRef.current), page));
      try {
        localStorage.setItem(`wb_last_page_${id}`, String(clamped));
      } catch {}
    }

    function inferPageFromSavedCam(
      savedCam: { x: number; y: number; zoom: number },
      w: number,
      h: number,
    ): number {
      const total = Math.max(1, countRef.current);
      const zoom = Math.max(0.1, Number(savedCam.zoom) || 1);
      const worldX = (w / 2 - savedCam.x) / zoom;
      const worldY = (h / 2 - savedCam.y) / zoom;

      let closestPage = 1;
      let minDist = Infinity;
      for (let i = 1; i <= total; i++) {
        const pRect = getPageRect(i);
        const cx = pRect.x + pRect.w / 2;
        const cy = pRect.y + pRect.h / 2;
        const dist =
          layoutRef.current === "single"
            ? Math.abs(worldY - cy)
            : (worldX - cx) * (worldX - cx) + (worldY - cy) * (worldY - cy);
        if (dist < minDist) {
          minDist = dist;
          closestPage = i;
        }
      }
      return Math.max(1, Math.min(total, closestPage));
    }

    function centerNotebookOnPage(
      pageIndex: number,
      viewportW?: number,
      viewportH?: number,
    ) {
      const total = Math.max(1, countRef.current);
      const targetPage = Math.max(1, Math.min(total, pageIndex));
      const rect = getRect();
      const w = viewportW ?? rect.width;
      const h = viewportH ?? rect.height;

      if (w <= 0 || h <= 0) {
        pendingNotebookCenterPageRef.current = targetPage;
        return;
      }
      pendingNotebookCenterPageRef.current = null;

      const pRect = getPageRect(targetPage);
      const horizPad = Math.min(100, Math.max(32, w * 0.1));
      const fitZoom = Math.min(1.0, Math.max(0.35, (w - horizPad) / pRect.w));
      const x = w / 2 - (pRect.x + pRect.w / 2) * fitZoom;
      const y =
        pRect.h * fitZoom <= h - 48
          ? h / 2 - (pRect.y + pRect.h / 2) * fitZoom
          : 28 - pRect.y * fitZoom;

      cam.current = { x, y, zoom: fitZoom };
      lastContainerSizeRef.current = { width: w, height: h };
      clampCamera();
      lastReportedPage.current = targetPage;
      onCurrentPageChangeRef.current?.(targetPage);
      redrawAll();
    }

    function checkActivePage() {
      if (modeRef.current !== "notebook") return;
      const rect = getRect();
      if (rect.width === 0 || rect.height === 0) return;
      const centerWorld = screenToWorld(rect.width / 2, rect.height / 2);

      let closestPage = 1;
      let minDistance = Infinity;

      for (let i = 1; i <= countRef.current; i++) {
        const pRect = getPageRect(i);
        const pageCenterX = pRect.x + pRect.w / 2;
        const pageCenterY = pRect.y + pRect.h / 2;
        const dx = centerWorld.x - pageCenterX;
        const dy = centerWorld.y - pageCenterY;
        const dist = dx * dx + dy * dy;
        if (dist < minDistance) {
          minDistance = dist;
          closestPage = i;
        }
      }

      if (lastReportedPage.current !== closestPage) {
        lastReportedPage.current = closestPage;
        onCurrentPageChangeRef.current?.(closestPage);
        saveLastViewedPage(closestPage);
      }
    }

    // -------------------------
    //  Offline / Local Persistence & Camera State
    // -------------------------

    const persistTimer = useRef<any>(null);
    function persistLocalData(immediate = false) {
      if (!boardIdRef.current) return;
      const doPersist = () => {
        const id = boardIdRef.current;
        if (!id) return;
        try {
          if (undoStack.current.length > 100) {
            undoStack.current = undoStack.current.slice(-100);
          }
          if (redoStack.current.length > 50) {
            redoStack.current = redoStack.current.slice(-50);
          }
          localStorage.setItem(`wb_strokes_${id}`, JSON.stringify(strokes.current));
          localStorage.setItem(`wb_images_${id}`, JSON.stringify(images.current));
          localStorage.setItem(`wb_undo_${id}`, JSON.stringify(undoStack.current));
          localStorage.setItem(`wb_redo_${id}`, JSON.stringify(redoStack.current));
        } catch (e) {
          console.warn("Failed to persist board state, attempting trimmed fallback:", e);
          try {
            localStorage.setItem(`wb_strokes_${id}`, JSON.stringify(strokes.current));
            localStorage.setItem(`wb_images_${id}`, JSON.stringify(images.current));
            localStorage.setItem(`wb_undo_${id}`, JSON.stringify(undoStack.current.slice(-20)));
            localStorage.setItem(`wb_redo_${id}`, JSON.stringify([]));
          } catch (err2) {
            console.error("Failed to persist local elements:", err2);
          }
        }
      };

      if (immediate) {
        if (persistTimer.current) clearTimeout(persistTimer.current);
        doPersist();
        return;
      }
      if (persistTimer.current) clearTimeout(persistTimer.current);
      persistTimer.current = setTimeout(doPersist, 150);
    }

    const camTimer = useRef<any>(null);
    function debouncedSaveCam() {
      if (!boardIdRef.current) return;
      if (camTimer.current) clearTimeout(camTimer.current);
      camTimer.current = setTimeout(() => {
        if (boardIdRef.current) {
          localStorage.setItem(`wb_cam_${boardIdRef.current}`, JSON.stringify(cam.current));
        }
      }, 200);
    }

    const camRafId = useRef<number | null>(null);
    function scheduleCameraRedraw() {
      if (camRafId.current !== null) return;
      camRafId.current = requestAnimationFrame(() => {
        camRafId.current = null;
        clampCamera();
        redrawAll();
        debouncedSaveCam();
      });
    }

    function migrateStrokesAndImages(
      rawStrokes: StrokeData[],
      rawImages: ImageElement[],
      isNotebook: boolean,
    ): { strokes: StrokeData[]; images: ImageElement[]; migrated: boolean } {
      if (!isNotebook) {
        return { strokes: rawStrokes, images: rawImages, migrated: false };
      }

      let migrated = false;
      const newStrokes: StrokeData[] = [];
      const newImages: ImageElement[] = [];

      for (const s of rawStrokes) {
        if ((s as any)._relative && s.page !== undefined) {
          newStrokes.push(s);
          continue;
        }

        const firstPt = s.points[0];
        if (!firstPt) {
          newStrokes.push({ ...s, page: s.page ?? 1, _relative: true } as any);
          continue;
        }

        const avgX = s.points.reduce((acc, p) => acc + p[0], 0) / s.points.length;
        const avgY = s.points.reduce((acc, p) => acc + p[1], 0) / s.points.length;

        let page = s.page;
        let points = s.points;

        if (page === undefined) {
          migrated = true;
          page = Math.max(1, Math.floor(avgY / (PAGE_H + PAGE_GAP)) + 1);
          const oldOriginY = (page - 1) * (PAGE_H + PAGE_GAP);
          points = points.map((p) => [
            p[0],
            p[1] - oldOriginY,
            p[2] !== undefined ? p[2] : 0.5,
          ]);
        } else if (page > 1 && avgY > PAGE_H) {
          migrated = true;
          const oldOriginY = (page - 1) * (PAGE_H + PAGE_GAP);
          points = points.map((p) => [
            p[0],
            p[1] - oldOriginY,
            p[2] !== undefined ? p[2] : 0.5,
          ]);
        }

        const minX = Math.min(...points.map((p) => p[0]));
        if (minX < -20 || (avgX < 200 && minX < 50)) {
          migrated = true;
          points = points.map((p) => [
            p[0] + PAGE_W / 2,
            p[1],
            p[2] !== undefined ? p[2] : 0.5,
          ]);
        }

        newStrokes.push({
          ...s,
          points,
          page: page || 1,
          _relative: true,
        } as any);
      }

      for (const img of rawImages) {
        if ((img as any)._relative && img.page !== undefined) {
          newImages.push(img);
          continue;
        }

        let page = img.page;
        let x = img.x;
        let y = img.y;

        if (page === undefined) {
          migrated = true;
          const centerY = y + img.height / 2;
          page = Math.max(1, Math.floor(centerY / (PAGE_H + PAGE_GAP)) + 1);
          const oldOriginY = (page - 1) * (PAGE_H + PAGE_GAP);
          y -= oldOriginY;
        } else if (page > 1 && y > PAGE_H) {
          migrated = true;
          const oldOriginY = (page - 1) * (PAGE_H + PAGE_GAP);
          y -= oldOriginY;
        }

        if (x < -20) {
          migrated = true;
          x += PAGE_W / 2;
        }

        newImages.push({
          ...img,
          x,
          y,
          page: page || 1,
          _relative: true,
        } as any);
      }

      return { strokes: newStrokes, images: newImages, migrated };
    }

    useEffect(() => {
      if (boardId) {
        try {
          const rawStrokes = localStorage.getItem(`wb_strokes_${boardId}`);
          const parsedStrokes: StrokeData[] = rawStrokes ? JSON.parse(rawStrokes) : [];

          const rawImages = localStorage.getItem(`wb_images_${boardId}`);
          const parsedImages: ImageElement[] = rawImages ? JSON.parse(rawImages) : [];

          const rawUndo = localStorage.getItem(`wb_undo_${boardId}`);
          undoStack.current = rawUndo ? JSON.parse(rawUndo) : [];

          const rawRedo = localStorage.getItem(`wb_redo_${boardId}`);
          redoStack.current = rawRedo ? JSON.parse(rawRedo) : [];

          const { strokes: migratedStrokes, images: migratedImages, migrated } =
            migrateStrokesAndImages(parsedStrokes, parsedImages, modeRef.current === "notebook");

          strokes.current = migratedStrokes;
          images.current = migratedImages;

          for (const img of images.current) {
            if (!imageCache.current.has(img.src)) {
              const domImg = new Image();
              domImg.src = img.src;
              domImg.onload = () => redrawMain();
              imageCache.current.set(img.src, domImg);
            }
          }

          if (migrated) {
            persistLocalData(true);
          }

          strokePathCache.current.clear();
          strokeBBoxCache.current.clear();
          redrawMain();
          scheduleThumbnailUpdate();
        } catch (e) {
          console.error("Failed to load local board elements:", e);
        }
      } else {
        undoStack.current = [];
        redoStack.current = [];
      }
    }, [boardId]);

    // Initial Camera Load / Auto-center last viewed page in Notebook mode
    useEffect(() => {
      if (!boardId) return;
      cameraInitializedBoardIdRef.current = undefined;
      pendingNotebookCenterPageRef.current = null;

      const rect = containerRef.current?.getBoundingClientRect();
      const hasValidSize = Boolean(rect && rect.width > 0 && rect.height > 0);
      const w = rect && rect.width > 0 ? rect.width : window.innerWidth;
      const h = rect && rect.height > 0 ? rect.height : window.innerHeight;

      if (modeRef.current === "notebook") {
        let targetPage = 1;
        const savedLastPage = localStorage.getItem(`wb_last_page_${boardId}`);
        const parsedLastPage = savedLastPage ? parseInt(savedLastPage, 10) : NaN;
        if (Number.isFinite(parsedLastPage) && parsedLastPage >= 1) {
          targetPage = parsedLastPage;
        } else {
          const savedCamRaw = localStorage.getItem(`wb_cam_${boardId}`);
          if (savedCamRaw) {
            try {
              const parsedCam = JSON.parse(savedCamRaw);
              if (
                parsedCam &&
                typeof parsedCam.x === "number" &&
                typeof parsedCam.y === "number"
              ) {
                targetPage = inferPageFromSavedCam(parsedCam, w, h);
              }
            } catch {}
          }
        }

        cameraInitializedBoardIdRef.current = boardId;
        if (hasValidSize && rect) {
          centerNotebookOnPage(targetPage, rect.width, rect.height);
          saveLastViewedPage(targetPage);
        } else {
          pendingNotebookCenterPageRef.current = Math.max(
            1,
            Math.min(Math.max(1, countRef.current), targetPage),
          );
        }
        return;
      }

      const savedCam = localStorage.getItem(`wb_cam_${boardId}`);
      if (savedCam) {
        try {
          cam.current = JSON.parse(savedCam);
          if (hasValidSize && rect) {
            lastContainerSizeRef.current = { width: rect.width, height: rect.height };
          }
          cameraInitializedBoardIdRef.current = boardId;
          redrawAll();
          return;
        } catch (e) {}
      }

      cam.current = { x: w / 2, y: 100, zoom: 1 };
      if (hasValidSize && rect) {
        lastContainerSizeRef.current = { width: rect.width, height: rect.height };
      }
      cameraInitializedBoardIdRef.current = boardId;
      redrawAll();
    }, [boardId]);

    // -------------------------
    //  Live Thumbnail Generation (Debounced to Idle)
    // -------------------------

    const thumbnailTimer = useRef<any>(null);
    function scheduleThumbnailUpdate(targetPage?: number) {
      if (thumbnailTimer.current) clearTimeout(thumbnailTimer.current);
      thumbnailTimer.current = setTimeout(() => {
        generateThumbnails(targetPage);
      }, 1200);
    }

    function generateThumbnails(targetPage?: number) {
      // Previews are pegged to the clean bright paper theme
      const colors = getThemeColors("light");

      if (modeRef.current === "infinite") {
        if (!boardIdRef.current) return;
        if (strokes.current.length === 0 && images.current.length === 0) return;

        const thumbW = 320;
        const thumbH = 208;
        const canvas = document.createElement("canvas");
        canvas.width = thumbW;
        canvas.height = thumbH;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        for (const s of strokes.current) {
          const bb = getStrokeBBoxCached(s);
          minX = Math.min(minX, bb.x);
          minY = Math.min(minY, bb.y);
          maxX = Math.max(maxX, bb.x + bb.w);
          maxY = Math.max(maxY, bb.y + bb.h);
        }
        for (const img of images.current) {
          minX = Math.min(minX, img.x);
          minY = Math.min(minY, img.y);
          maxX = Math.max(maxX, img.x + img.width);
          maxY = Math.max(maxY, img.y + img.height);
        }

        ctx.fillStyle = colors.paperBg;
        ctx.fillRect(0, 0, thumbW, thumbH);

        const style = paperRef.current;
        if (style === "lined") {
          ctx.beginPath();
          ctx.strokeStyle = colors.lineColor;
          ctx.lineWidth = 1;
          for (let y = 0; y <= thumbH; y += 15) {
            ctx.moveTo(0, y - 0.5);
            ctx.lineTo(thumbW, y - 0.5);
          }
          ctx.stroke();
        } else if (style === "grid") {
          ctx.beginPath();
          ctx.strokeStyle = colors.gridColor;
          ctx.lineWidth = 1;
          for (let x = 0; x <= thumbW; x += 15) {
            ctx.moveTo(x - 0.5, 0);
            ctx.lineTo(x - 0.5, thumbH);
          }
          for (let y = 0; y <= thumbH; y += 15) {
            ctx.moveTo(0, y - 0.5);
            ctx.lineTo(thumbW, y - 0.5);
          }
          ctx.stroke();
        } else if (style === "dots") {
          ctx.fillStyle = colors.dotColor;
          for (let x = 8; x <= thumbW; x += 15) {
            for (let y = 8; y <= thumbH; y += 15) {
              ctx.fillRect(x, y, 1, 1);
            }
          }
        }

        if (minX !== Infinity) {
          const contentW = Math.max(100, maxX - minX);
          const contentH = Math.max(80, maxY - minY);
          const pad = 30;
          const fitScale = Math.min((thumbW - pad) / contentW, (thumbH - pad) / contentH);
          const centerX = (minX + maxX) / 2;
          const centerY = (minY + maxY) / 2;

          ctx.save();
          ctx.translate(thumbW / 2, thumbH / 2);
          ctx.scale(fitScale, fitScale);
          ctx.translate(-centerX, -centerY);

          for (const img of images.current) {
            const cached = imageCache.current.get(img.src);
            if (cached) ctx.drawImage(cached, img.x, img.y, img.width, img.height);
          }

          for (const stroke of strokes.current) {
            drawCommittedStroke(ctx, stroke, "light");
          }
          ctx.restore();
        }

        try {
          const thumbUrl = canvas.toDataURL("image/jpeg", 0.7);
          localStorage.setItem(`wb_thumb_${boardIdRef.current}`, thumbUrl);
          const local = getLocalBoard(boardIdRef.current);
          if (local) {
            saveLocalBoard({ ...local, thumbnail: thumbUrl });
          }
        } catch (e) {}
        return;
      }

      if (modeRef.current !== "notebook") return;
      const count = countRef.current;
      const thumbW = 280;
      const thumbH = Math.round(thumbW * (PAGE_H / PAGE_W)); // 396px
      const scale = thumbW / PAGE_W;

      const canvas = document.createElement("canvas");
      canvas.width = thumbW;
      canvas.height = thumbH;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const pagesToRender =
        targetPage !== undefined
          ? [targetPage]
          : Array.from({ length: count }, (_, idx) => idx + 1);

      for (const i of pagesToRender) {
        if (i < 1 || i > count) continue;
        ctx.clearRect(0, 0, thumbW, thumbH);

        // 1. Paper surface
        ctx.fillStyle = colors.paperBg;
        ctx.fillRect(0, 0, thumbW, thumbH);

        // 2. Background image or vector pattern
        const bgImg = pageBgCache.current.get(i);
        if (bgImg) {
          ctx.drawImage(bgImg, 0, 0, thumbW, thumbH);
        } else {
          const style = paperRef.current;
          if (style === "lined") {
            ctx.beginPath();
            ctx.strokeStyle = colors.lineColor;
            ctx.lineWidth = 1;
            const topMarginScaled = 40 * scale;
            const rowHeightScaled = 30 * scale;
            for (let r = 0; r <= 35; r++) {
              const ly = Math.round(topMarginScaled + r * rowHeightScaled) - 0.5;
              ctx.moveTo(0, ly);
              ctx.lineTo(thumbW, ly);
            }
            ctx.stroke();

            // Margin line
            ctx.strokeStyle = colors.marginRed;
            ctx.lineWidth = 1;
            ctx.beginPath();
            const marginX = Math.round(72 * scale) - 0.5;
            ctx.moveTo(marginX, 0);
            ctx.lineTo(marginX, thumbH);
            ctx.stroke();
          } else if (style === "grid") {
            const stepScaled = 25 * scale;
            const topMarginScaled = 15 * scale;
            ctx.beginPath();
            ctx.strokeStyle = colors.gridColor;
            ctx.lineWidth = 1;
            for (let r = 0; r <= 44; r++) {
              const ly = Math.round(topMarginScaled + r * stepScaled) - 0.5;
              ctx.moveTo(0, ly);
              ctx.lineTo(thumbW, ly);
            }
            for (let c = 0; c <= 32; c++) {
              const lx = Math.round(c * stepScaled) - 0.5;
              ctx.moveTo(lx, topMarginScaled);
              ctx.lineTo(lx, topMarginScaled + 44 * stepScaled);
            }
            ctx.stroke();
          } else if (style === "dots") {
            const stepScaled = 25 * scale;
            const topMarginScaled = 15 * scale;
            ctx.fillStyle = colors.dotColor;
            for (let r = 0; r <= 44; r++) {
              const ly = Math.round(topMarginScaled + r * stepScaled);
              for (let c = 1; c < 32; c++) {
                const lx = Math.round(c * stepScaled);
                ctx.fillRect(lx, ly, 1, 1);
              }
            }
          }
        }

        // 3. Render strokes & images on this page (page-relative coords)
        ctx.save();
        ctx.scale(scale, scale);

        for (const img of images.current) {
          if (img.page === i) {
            const cached = imageCache.current.get(img.src);
            if (cached) ctx.drawImage(cached, img.x, img.y, img.width, img.height);
          }
        }

        for (const stroke of strokes.current) {
          if (stroke.page === i) {
            drawCommittedStroke(ctx, stroke, "light");
          }
        }

        ctx.restore();

        try {
          const dataUrl = canvas.toDataURL("image/jpeg", 0.7);
          cachedThumbnails.current[i] = dataUrl;
          if (i === 1 && boardIdRef.current) {
            localStorage.setItem(`wb_thumb_${boardIdRef.current}`, dataUrl);
            const local = getLocalBoard(boardIdRef.current);
            if (local) {
              saveLocalBoard({ ...local, thumbnail: dataUrl });
            }
          }
        } catch (e) {}
      }

      onThumbnailsUpdateRef.current?.({ ...cachedThumbnails.current });
    }

    // -------------------------
    //  Coordinate and Hit Helpers
    // -------------------------

    function screenToWorld(sx: number, sy: number) {
      const c = cam.current;
      return { x: (sx - c.x) / c.zoom, y: (sy - c.y) / c.zoom };
    }

    function getRect() {
      return containerRef.current?.getBoundingClientRect() ?? {
        left: 0, top: 0, width: 0, height: 0,
      };
    }

    function makeId() {
      return Math.random().toString(36).slice(2) + Date.now().toString(36);
    }

    function rectsOverlap(
      ax: number, ay: number, aw: number, ah: number,
      bx: number, by: number, bw: number, bh: number,
    ) {
      return ax < bx + bw && ax + aw > bx && ay < by + bh && ay + ah > by;
    }

    // -------------------------
    //  Stroke Rendering & Path2D Caching
    // -------------------------

    /**
     * Build a C1-continuous midpoint quadratic Bézier centerline Path2D for the stroke.
     * Shared identically by live active preview and committed stroke rendering so zero desync occurs.
     */
    function createStrokePath(points: number[][]): Path2D | null {
      if (points.length < 2) return null;

      const path = new Path2D();
      path.moveTo(points[0][0], points[0][1]);
      if (points.length === 2) {
        path.lineTo(points[1][0], points[1][1]);
        return path;
      }

      for (let i = 1; i < points.length - 1; i++) {
        const p0 = points[i];
        const p1 = points[i + 1];
        const midX = (p0[0] + p1[0]) / 2;
        const midY = (p0[1] + p1[1]) / 2;
        path.quadraticCurveTo(p0[0], p0[1], midX, midY);
      }

      const last = points[points.length - 1];
      path.lineTo(last[0], last[1]);
      return path;
    }

    function getOrCreateStrokePath(stroke: StrokeData): Path2D | null {
      let cached = strokePathCache.current.get(stroke.id);
      if (!cached) {
        const p = createStrokePath(stroke.points);
        if (p) {
          strokePathCache.current.set(stroke.id, p);
          cached = p;
        }
      }
      return cached || null;
    }

    function drawStrokePath(
      ctx: CanvasRenderingContext2D,
      path: Path2D | null,
      points: number[][],
      strokeColor: string,
      size: number,
    ) {
      if (points.length === 0) return;
      if (
        points.length === 1 ||
        (points.length === 2 &&
          (points[1][0] - points[0][0]) ** 2 + (points[1][1] - points[0][1]) ** 2 < 0.0025)
      ) {
        const [x, y] = points[0];
        ctx.fillStyle = strokeColor;
        ctx.beginPath();
        ctx.arc(x, y, size / 2, 0, Math.PI * 2);
        ctx.fill();
        return;
      }

      if (path) {
        ctx.strokeStyle = strokeColor;
        ctx.lineWidth = size;
        ctx.lineCap = "round";
        ctx.lineJoin = "round";
        ctx.stroke(path);
      }
    }

    function renderStroke(
      ctx: CanvasRenderingContext2D,
      points: number[][],
      strokeColor: string,
      size: number,
    ) {
      const path = createStrokePath(points);
      drawStrokePath(ctx, path, points, strokeColor, size);
    }

    function isDocumentPage(pageNum?: number): boolean {
      return Boolean(modeRef.current === "notebook" && pageNum && bgsRef.current[pageNum]);
    }

    function resolveStrokeColor(
      rawColor: string,
      pageNum?: number,
      overrideTheme?: EffectiveTheme,
    ): string {
      if (isDocumentPage(pageNum)) {
        return rawColor;
      }
      return getAdaptiveStrokeColor(rawColor, overrideTheme ?? themeRef.current);
    }

    function drawCommittedStroke(
      ctx: CanvasRenderingContext2D,
      stroke: StrokeData,
      theme: EffectiveTheme = themeRef.current,
    ) {
      const resolvedColor = resolveStrokeColor(stroke.color, stroke.page, theme);
      const path = getOrCreateStrokePath(stroke);
      drawStrokePath(ctx, path, stroke.points, resolvedColor, stroke.size);
    }

    // -------------------------
    //  Bounding Box & Hit Testing
    // -------------------------

    function getStrokeBBox(stroke: StrokeData) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      for (const p of stroke.points) {
        if (p[0] < minX) minX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] > maxY) maxY = p[1];
      }
      const pad = stroke.size;
      return {
        x: minX - pad, y: minY - pad,
        w: maxX - minX + pad * 2, h: maxY - minY + pad * 2,
      };
    }

    function getStrokeBBoxCached(stroke: StrokeData) {
      let bb = strokeBBoxCache.current.get(stroke.id);
      if (!bb) {
        bb = getStrokeBBox(stroke);
        strokeBBoxCache.current.set(stroke.id, bb);
      }
      return bb;
    }

    function getClosestPage(x: number, y: number): number {
      let closestPage = 1;
      let minDistance = Infinity;
      for (let i = 1; i <= countRef.current; i++) {
        const p = getPageRect(i);
        if (x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) {
          return i;
        }
        const cx = Math.max(p.x, Math.min(x, p.x + p.w));
        const cy = Math.max(p.y, Math.min(y, p.y + p.h));
        const dx = x - cx;
        const dy = y - cy;
        const dist = dx * dx + dy * dy;
        if (dist < minDistance) {
          minDistance = dist;
          closestPage = i;
        }
      }
      return closestPage;
    }

    function getSelectionBBox() {
      if (selection.current.size === 0) return null;
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;

      for (const id of selection.current) {
        const stroke = strokes.current.find((s) => s.id === id);
        if (stroke) {
          const bb = getStrokeBBox(stroke);
          let bx = bb.x;
          let by = bb.y;
          if (modeRef.current === "notebook" && stroke.page) {
            const p = getPageRect(stroke.page);
            bx += p.x;
            by += p.y;
          }
          minX = Math.min(minX, bx);
          minY = Math.min(minY, by);
          maxX = Math.max(maxX, bx + bb.w);
          maxY = Math.max(maxY, by + bb.h);
        }
        const img = images.current.find((i) => i.id === id);
        if (img) {
          let ix = img.x;
          let iy = img.y;
          if (modeRef.current === "notebook" && img.page) {
            const p = getPageRect(img.page);
            ix += p.x;
            iy += p.y;
          }
          minX = Math.min(minX, ix);
          minY = Math.min(minY, iy);
          maxX = Math.max(maxX, ix + img.width);
          maxY = Math.max(maxY, iy + img.height);
        }
      }
      if (minX === Infinity) return null;
      return { x: minX, y: minY, w: maxX - minX, h: maxY - minY };
    }

    function hitTestStroke(wx: number, wy: number): string | null {
      const baseThreshold = 8 / cam.current.zoom;

      if (modeRef.current === "notebook") {
        const page = getPageForWorldPoint(wx, wy);
        if (!page) return null;
        const pRect = getPageRect(page);
        const lx = wx - pRect.x;
        const ly = wy - pRect.y;

        for (let i = strokes.current.length - 1; i >= 0; i--) {
          const stroke = strokes.current[i];
          if (stroke.page !== page) continue;
          const threshold = Math.max(baseThreshold, stroke.size / 2);
          const t2 = threshold * threshold;
          for (const p of stroke.points) {
            const dx = p[0] - lx;
            const dy = p[1] - ly;
            if (dx * dx + dy * dy < t2) return stroke.id;
          }
        }
        return null;
      }

      for (let i = strokes.current.length - 1; i >= 0; i--) {
        const stroke = strokes.current[i];
        const threshold = Math.max(baseThreshold, stroke.size / 2);
        const t2 = threshold * threshold;
        for (const p of stroke.points) {
          const dx = p[0] - wx;
          const dy = p[1] - wy;
          if (dx * dx + dy * dy < t2) return stroke.id;
        }
      }
      return null;
    }

    function hitTestImage(wx: number, wy: number): string | null {
      if (modeRef.current === "notebook") {
        const page = getPageForWorldPoint(wx, wy);
        if (!page) return null;
        const pRect = getPageRect(page);
        const lx = wx - pRect.x;
        const ly = wy - pRect.y;

        for (let i = images.current.length - 1; i >= 0; i--) {
          const img = images.current[i];
          if (img.page !== page) continue;
          if (
            lx >= img.x &&
            lx <= img.x + img.width &&
            ly >= img.y &&
            ly <= img.y + img.height
          ) {
            return img.id;
          }
        }
        return null;
      }

      for (let i = images.current.length - 1; i >= 0; i--) {
        const img = images.current[i];
        if (
          wx >= img.x &&
          wx <= img.x + img.width &&
          wy >= img.y &&
          wy <= img.y + img.height
        ) {
          return img.id;
        }
      }
      return null;
    }

    function hitTestElement(wx: number, wy: number): string | null {
      return hitTestImage(wx, wy) ?? hitTestStroke(wx, wy);
    }

    function hitTestHandle(wx: number, wy: number): string | null {
      if (selection.current.size !== 1) return null;
      const id = Array.from(selection.current)[0];
      const img = images.current.find((i) => i.id === id);
      if (!img) return null;

      let imgWorldX = img.x;
      let imgWorldY = img.y;
      if (modeRef.current === "notebook" && img.page) {
        const pRect = getPageRect(img.page);
        imgWorldX += pRect.x;
        imgWorldY += pRect.y;
      }

      const t = 10 / cam.current.zoom;
      const corners = [
        { id: "tl", x: imgWorldX, y: imgWorldY },
        { id: "tr", x: imgWorldX + img.width, y: imgWorldY },
        { id: "bl", x: imgWorldX, y: imgWorldY + img.height },
        { id: "br", x: imgWorldX + img.width, y: imgWorldY + img.height },
      ];
      for (const c of corners) {
        if (Math.abs(wx - c.x) < t && Math.abs(wy - c.y) < t) return c.id;
      }
      return null;
    }

    function elementsInRect(rx: number, ry: number, rw: number, rh: number) {
      const ids: string[] = [];

      if (modeRef.current === "notebook") {
        for (let pIdx = 1; pIdx <= countRef.current; pIdx++) {
          const p = getPageRect(pIdx);
          if (!rectsOverlap(rx, ry, rw, rh, p.x, p.y, p.w, p.h)) continue;

          const localRx = rx - p.x;
          const localRy = ry - p.y;

          for (const stroke of strokes.current) {
            if (stroke.page !== pIdx) continue;
            const bb = getStrokeBBoxCached(stroke);
            if (rectsOverlap(localRx, localRy, rw, rh, bb.x, bb.y, bb.w, bb.h)) {
              ids.push(stroke.id);
            }
          }

          for (const img of images.current) {
            if (img.page !== pIdx) continue;
            if (rectsOverlap(localRx, localRy, rw, rh, img.x, img.y, img.width, img.height)) {
              ids.push(img.id);
            }
          }
        }
        return ids;
      }

      for (const stroke of strokes.current) {
        const bb = getStrokeBBoxCached(stroke);
        if (rectsOverlap(rx, ry, rw, rh, bb.x, bb.y, bb.w, bb.h)) {
          ids.push(stroke.id);
        }
      }
      for (const img of images.current) {
        if (rectsOverlap(rx, ry, rw, rh, img.x, img.y, img.width, img.height)) {
          ids.push(img.id);
        }
      }
      return ids;
    }

    // -------------------------
    //  Background & Multi-Page Render
    // -------------------------

    function drawPaperSheetContent(
      ctx: CanvasRenderingContext2D,
      px: number,
      py: number,
      pw: number,
      ph: number,
      themeKey: EffectiveTheme,
      pageCol?: number,
      isDoubleSpread?: boolean,
    ) {
      const style = paperRef.current;
      const colors = getThemeColors(themeKey);

      if (style === "lined") {
        ctx.save();
        // Page-anchored ruled lines: 35 full-height rows of 30px, with 40px top and 40px bottom margins (40 + 35 * 30 + 40 = 1130).
        // Produces identical, full-height rows at both top and bottom on every page.
        ctx.beginPath();
        ctx.strokeStyle = colors.lineColor;
        ctx.lineWidth = 1;
        const topMargin = 40;
        const rowHeight = 30;
        for (let r = 0; r <= 35; r++) {
          const ly = Math.round(py + topMargin + r * rowHeight) - 0.5;
          ctx.moveTo(px, ly);
          ctx.lineTo(px + pw, ly);
        }
        ctx.stroke();

        // Notebook vertical red margin line
        ctx.beginPath();
        ctx.strokeStyle = colors.marginRed;
        ctx.lineWidth = 1.5;
        let marginX = Math.round(px + 72) - 0.5;
        if (isDoubleSpread && pageCol === 1) {
          marginX = Math.round(px + pw - 72) - 0.5;
        }
        ctx.moveTo(marginX, py);
        ctx.lineTo(marginX, py + ph);
        ctx.stroke();
        ctx.restore();
      } else if (style === "grid") {
        ctx.save();
        ctx.beginPath();
        ctx.strokeStyle = colors.gridColor;
        ctx.lineWidth = 1;
        const step = 25;
        const topMargin = 15;
        for (let r = 0; r <= 44; r++) {
          const ly = Math.round(py + topMargin + r * step) - 0.5;
          ctx.moveTo(px, ly);
          ctx.lineTo(px + pw, ly);
        }
        for (let c = 0; c <= 32; c++) {
          const lx = Math.round(px + c * step) - 0.5;
          ctx.moveTo(lx, py + topMargin - 0.5);
          ctx.lineTo(lx, py + topMargin + 44 * step - 0.5);
        }
        ctx.stroke();
        ctx.restore();
      } else if (style === "dots") {
        ctx.save();
        ctx.fillStyle = colors.dotColor;
        const step = 25;
        const topMargin = 15;
        for (let r = 0; r <= 44; r++) {
          const ly = Math.round(py + topMargin + r * step);
          for (let c = 1; c < 32; c++) {
            const lx = Math.round(px + c * step);
            ctx.fillRect(lx - 0.75, ly - 0.75, 1.5, 1.5);
          }
        }
        ctx.restore();
      }

      if (isDoubleSpread) {
        ctx.save();
        if (pageCol === 0) {
          const spineW = 28;
          const grad = ctx.createLinearGradient(px + pw - spineW, 0, px + pw, 0);
          grad.addColorStop(0, "transparent");
          grad.addColorStop(1, colors.spineShadow);
          ctx.fillStyle = grad;
          ctx.fillRect(px + pw - spineW, py, spineW, ph);
        } else if (pageCol === 1) {
          const spineW = 28;
          const grad = ctx.createLinearGradient(px, 0, px + spineW, 0);
          grad.addColorStop(0, colors.spineShadow);
          grad.addColorStop(1, "transparent");
          ctx.fillStyle = grad;
          ctx.fillRect(px, py, spineW, ph);
        }
        ctx.restore();
      }
    }

    function drawInfiniteCanvasContent(
      ctx: CanvasRenderingContext2D,
      worldLeft: number,
      worldTop: number,
      worldWidth: number,
      worldHeight: number,
      themeKey: EffectiveTheme,
    ) {
      const style = paperRef.current;
      const colors = getThemeColors(themeKey);

      if (style === "lined") {
        const rowHeight = 30;
        const startY = Math.floor(worldTop / rowHeight) * rowHeight;
        const endY = worldTop + worldHeight;
        ctx.strokeStyle = colors.lineColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let y = startY; y <= endY; y += rowHeight) {
          const ly = Math.round(y) - 0.5;
          ctx.moveTo(worldLeft, ly);
          ctx.lineTo(worldLeft + worldWidth, ly);
        }
        ctx.stroke();
      } else if (style === "grid") {
        const step = 25;
        const startX = Math.floor(worldLeft / step) * step;
        const endX = worldLeft + worldWidth;
        const startY = Math.floor(worldTop / step) * step;
        const endY = worldTop + worldHeight;
        ctx.strokeStyle = colors.gridColor;
        ctx.lineWidth = 1;
        ctx.beginPath();
        for (let y = startY; y <= endY; y += step) {
          const ly = Math.round(y) - 0.5;
          ctx.moveTo(worldLeft, ly);
          ctx.lineTo(worldLeft + worldWidth, ly);
        }
        for (let x = startX; x <= endX; x += step) {
          const lx = Math.round(x) - 0.5;
          ctx.moveTo(lx, worldTop);
          ctx.lineTo(lx, worldTop + worldHeight);
        }
        ctx.stroke();
      } else if (style === "dots") {
        const step = 25;
        const startX = Math.floor(worldLeft / step) * step;
        const endX = worldLeft + worldWidth;
        const startY = Math.floor(worldTop / step) * step;
        const endY = worldTop + worldHeight;
        ctx.fillStyle = colors.dotColor;
        for (let y = startY; y <= endY; y += step) {
          const ly = Math.round(y);
          for (let x = startX; x <= endX; x += step) {
            const lx = Math.round(x);
            ctx.fillRect(lx - 0.75, ly - 0.75, 1.5, 1.5);
          }
        }
      }
    }

    function drawBackground() {
      const canvas = bgRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const currentTheme = themeRef.current;
      const colors = getThemeColors(currentTheme);
      const dpr = getDpr();
      const c = cam.current;

      ctx.clearRect(0, 0, canvas.width, canvas.height);

      if (modeRef.current === "notebook") {
        ctx.fillStyle = colors.deskBg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        ctx.save();
        ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);

        const viewLeft = -c.x / c.zoom;
        const viewTop = -c.y / c.zoom;
        const viewW = canvas.width / dpr / c.zoom;
        const viewH = canvas.height / dpr / c.zoom;

        const isDoubleSpread = layoutRef.current === "double";

        // Pass 1: Render all paper sheets and drop shadows
        for (let i = 1; i <= countRef.current; i++) {
          const p = getPageRect(i);

          if (!rectsOverlap(viewLeft, viewTop, viewW, viewH, p.x, p.y, p.w, p.h)) {
            continue;
          }

          const pageCol = isDoubleSpread ? (i - 1) % 2 : 0;

          // Fast hardware-accelerated drop shadow
          ctx.fillStyle = colors.shadowAlpha2;
          ctx.fillRect(p.x - 3, p.y + 2, p.w + 6, p.h + 8);
          ctx.fillStyle = colors.shadowAlpha1;
          ctx.fillRect(p.x - 1, p.y + 1, p.w + 2, p.h + 4);

          // Paper surface
          ctx.fillStyle = colors.paperBg;
          ctx.fillRect(p.x, p.y, p.w, p.h);

          ctx.strokeStyle = colors.paperBorder;
          ctx.lineWidth = 1 / c.zoom;
          ctx.strokeRect(p.x, p.y, p.w, p.h);

          // Clip to paper interior
          ctx.save();
          ctx.beginPath();
          ctx.rect(p.x, p.y, p.w, p.h);
          ctx.clip();

          // Render PDF background image if present
          const bgImg = pageBgCache.current.get(i);
          if (bgImg) {
            ctx.drawImage(bgImg, p.x, p.y, p.w, p.h);
          } else {
            drawPaperSheetContent(ctx, p.x, p.y, p.w, p.h, currentTheme, pageCol, isDoubleSpread);
          }

          ctx.restore();
        }

        // Pass 2: Render page number labels in desk margin, perfectly centered in gap
        ctx.fillStyle = colors.pageLabel;
        const fontSize = Math.min(16, Math.max(11, 13 / Math.max(c.zoom, 0.7)));
        ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";

        for (let i = 1; i <= countRef.current; i++) {
          const p = getPageRect(i);
          const labelY = p.y + p.h + PAGE_GAP / 2;

          if (!rectsOverlap(viewLeft, viewTop, viewW, viewH, p.x, labelY - 20, p.w, 40)) {
            continue;
          }

          ctx.fillText(`Page ${i}`, p.x + p.w / 2, labelY);
        }

        ctx.restore();
      } else {
        ctx.fillStyle = colors.paperBg;
        ctx.fillRect(0, 0, canvas.width, canvas.height);

        const worldLeft = -c.x / c.zoom;
        const worldTop = -c.y / c.zoom;
        const worldWidth = canvas.width / dpr / c.zoom;
        const worldHeight = canvas.height / dpr / c.zoom;

        ctx.save();
        ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);
        drawInfiniteCanvasContent(ctx, worldLeft, worldTop, worldWidth, worldHeight, currentTheme);
        ctx.restore();
      }
    }

    function redrawMain() {
      const canvas = mainRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = getDpr();
      const c = cam.current;
      const rect = getRect();
      const currentTheme = themeRef.current;

      const viewL = -c.x / c.zoom;
      const viewT = -c.y / c.zoom;
      const viewR = (rect.width - c.x) / c.zoom;
      const viewB = (rect.height - c.y) / c.zoom;
      const viewW = viewR - viewL;
      const viewH = viewB - viewT;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.save();
      ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      if (modeRef.current === "notebook") {
        for (let i = 1; i <= countRef.current; i++) {
          const p = getPageRect(i);
          if (!rectsOverlap(viewL, viewT, viewW, viewH, p.x, p.y, p.w, p.h)) {
            continue;
          }

          ctx.save();
          ctx.translate(p.x, p.y);

          if (clampRef.current) {
            ctx.beginPath();
            ctx.rect(0, 0, p.w, p.h);
            ctx.clip();
          }

          // Images on this page (page-relative)
          for (const img of images.current) {
            if (img.page === i) {
              const cached = imageCache.current.get(img.src);
              if (cached) ctx.drawImage(cached, img.x, img.y, img.width, img.height);
            }
          }

          // Strokes on this page (page-relative)
          for (const stroke of strokes.current) {
            if (stroke.page === i) {
              drawCommittedStroke(ctx, stroke, currentTheme);
            }
          }

          ctx.restore();
        }
      } else {
        for (const img of images.current) {
          if (
            img.x + img.width < viewL ||
            img.x > viewR ||
            img.y + img.height < viewT ||
            img.y > viewB
          ) {
            continue;
          }
          const cached = imageCache.current.get(img.src);
          if (cached) ctx.drawImage(cached, img.x, img.y, img.width, img.height);
        }

        for (const stroke of strokes.current) {
          const bb = getStrokeBBoxCached(stroke);
          if (
            bb.x + bb.w < viewL ||
            bb.x > viewR ||
            bb.y + bb.h < viewT ||
            bb.y > viewB
          ) {
            continue;
          }

          drawCommittedStroke(ctx, stroke, currentTheme);
        }
      }

      ctx.restore();
    }

    function drawActiveStroke() {
      const canvas = drawRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = getDpr();
      const c = cam.current;

      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (currentPoints.current.length === 0) return;

      ctx.save();
      ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";

      if (modeRef.current === "notebook") {
        const pRect = getPageRect(activeStrokePage.current);
        ctx.translate(pRect.x, pRect.y);

        if (clampRef.current) {
          ctx.beginPath();
          ctx.rect(0, 0, PAGE_W, PAGE_H);
          ctx.clip();
        }
      }

      const activeColor = resolveStrokeColor(
        colorRef.current,
        modeRef.current === "notebook" ? activeStrokePage.current : undefined,
      );
      renderStroke(ctx, currentPoints.current, activeColor, sizeRef.current);

      ctx.restore();
    }

    function scheduleActiveDraw() {
      if (rafId.current !== null) return;
      rafId.current = requestAnimationFrame(() => {
        rafId.current = null;
        drawActiveStroke();
      });
    }

    function redrawAll() {
      drawBackground();
      redrawMain();
      if (selection.current.size > 0) drawSelectionOverlay();
      checkActivePage();
    }

    // -------------------------
    //  Selection Overlay with Individual Stroke Highlight Glow
    // -------------------------

    function drawSelectionOverlay() {
      const canvas = drawRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = getDpr();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      if (selection.current.size === 0) return;

      const isDark = themeRef.current === "dark";
      const c = cam.current;

      ctx.save();
      ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);

      // 1. INDIVIDUAL STROKE HIGHLIGHT GLOW (User requirement)
      for (const id of selection.current) {
        const stroke = strokes.current.find((s) => s.id === id);
        if (stroke && stroke.points.length > 0) {
          ctx.save();
          let ox = 0;
          let oy = 0;
          if (modeRef.current === "notebook" && stroke.page) {
            const p = getPageRect(stroke.page);
            ox = p.x;
            oy = p.y;
          }

          ctx.translate(ox, oy);
          const sPath = getOrCreateStrokePath(stroke);
          ctx.lineCap = "round";
          ctx.lineJoin = "round";
          if (sPath) {
            ctx.strokeStyle = isDark ? "rgba(96, 165, 250, 0.45)" : "rgba(37, 99, 235, 0.35)";
            ctx.lineWidth = stroke.size + 8 / c.zoom;
            ctx.stroke(sPath);

            // Stroke inner accent highlight line
            ctx.strokeStyle = isDark ? "#60a5fa" : "#2563eb";
            ctx.lineWidth = 1.5 / c.zoom;
            ctx.stroke(sPath);
          } else {
            const [px, py] = stroke.points[0];
            ctx.fillStyle = isDark ? "rgba(96, 165, 250, 0.45)" : "rgba(37, 99, 235, 0.35)";
            ctx.beginPath();
            ctx.arc(px, py, (stroke.size + 8 / c.zoom) / 2, 0, Math.PI * 2);
            ctx.fill();
          }

          ctx.restore();
        }
      }

      // 2. Global Bounding Box
      const bbox = getSelectionBBox();
      if (bbox) {
        ctx.strokeStyle = isDark ? "#a3a3a3" : "#525252";
        ctx.lineWidth = 1.2 / c.zoom;
        ctx.setLineDash([4 / c.zoom, 4 / c.zoom]);
        ctx.strokeRect(bbox.x, bbox.y, bbox.w, bbox.h);
        ctx.setLineDash([]);

        // Resize handles for single image
        if (selection.current.size === 1) {
          const id = Array.from(selection.current)[0];
          const img = images.current.find((i) => i.id === id);
          if (img) {
            let imgWorldX = img.x;
            let imgWorldY = img.y;
            if (modeRef.current === "notebook" && img.page) {
              const p = getPageRect(img.page);
              imgWorldX += p.x;
              imgWorldY += p.y;
            }

            const hs = 7 / c.zoom;
            ctx.fillStyle = isDark ? "#171717" : "#ffffff";
            ctx.strokeStyle = isDark ? "#ffffff" : "#171717";
            ctx.lineWidth = 1.2 / c.zoom;
            for (const corner of [
              { x: imgWorldX, y: imgWorldY },
              { x: imgWorldX + img.width, y: imgWorldY },
              { x: imgWorldX, y: imgWorldY + img.height },
              { x: imgWorldX + img.width, y: imgWorldY + img.height },
            ]) {
              ctx.fillRect(corner.x - hs / 2, corner.y - hs / 2, hs, hs);
              ctx.strokeRect(corner.x - hs / 2, corner.y - hs / 2, hs, hs);
            }
          }
        }
      }

      ctx.restore();
    }

    function drawRubberBand() {
      const canvas = drawRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      const dpr = getDpr();
      ctx.clearRect(0, 0, canvas.width, canvas.height);

      const s = rubberStart.current;
      const e = rubberEnd.current;
      const rx = Math.min(s.x, e.x);
      const ry = Math.min(s.y, e.y);
      const rw = Math.abs(e.x - s.x);
      const rh = Math.abs(e.y - s.y);

      const isDark = themeRef.current === "dark";
      const c = cam.current;

      ctx.save();
      ctx.setTransform(c.zoom * dpr, 0, 0, c.zoom * dpr, c.x * dpr, c.y * dpr);

      ctx.fillStyle = isDark ? "rgba(255, 255, 255, 0.05)" : "rgba(0, 0, 0, 0.04)";
      ctx.fillRect(rx, ry, rw, rh);
      ctx.strokeStyle = isDark ? "#737373" : "#a3a3a3";
      ctx.lineWidth = 1 / c.zoom;
      ctx.strokeRect(rx, ry, rw, rh);

      ctx.restore();
    }

    // -------------------------
    //  Image Insertion
    // -------------------------

    function handleInsertImageFile(file: File) {
      // Read file as base64 data URL so it can be saved offline and exported
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === "string") {
          loadAndInsertImage(reader.result);
        }
      };
      reader.readAsDataURL(file);
    }

    function loadAndInsertImage(url: string) {
      const img = new Image();
      img.onload = () => {
        let w = img.naturalWidth;
        let h = img.naturalHeight;
        const maxDisplayDim = modeRef.current === "notebook" ? Math.min(PAGE_W * 0.85, 680) : 900;
        if (w > maxDisplayDim || h > maxDisplayDim) {
          const scale = maxDisplayDim / Math.max(w, h);
          w = Math.round(w * scale);
          h = Math.round(h * scale);
        }
        const rect = getRect();
        const center = screenToWorld(rect.width / 2, rect.height / 2);

        let targetPage: number | undefined = undefined;
        let imgX = center.x - w / 2;
        let imgY = center.y - h / 2;

        if (modeRef.current === "notebook") {
          targetPage = getPageForWorldPoint(center.x, center.y) || 1;
          const p = getPageRect(targetPage);
          imgX = center.x - p.x - w / 2;
          imgY = center.y - p.y - h / 2;
        }

        const element: ImageElement = {
          id: makeId(),
          src: url,
          x: imgX,
          y: imgY,
          width: w,
          height: h,
          createdAt: Date.now(),
          page: targetPage,
          _relative: true,
        } as any;

        images.current.push(element);
        imageCache.current.set(url, img);

        undoStack.current.push({ type: "add_image", image: element });
        redoStack.current = [];

        redrawMain();
        persistLocalData();
        scheduleThumbnailUpdate(targetPage);
      };
      img.src = url;
    }

    // -------------------------
    //  Eraser
    // -------------------------

    function eraseAt(clientX: number, clientY: number) {
      const rect = getRect();
      const world = screenToWorld(clientX - rect.left, clientY - rect.top);
      const radius = 12 / cam.current.zoom;
      const radiusSq = radius * radius;
      const erasedStrokes: StrokeData[] = [];

      if (modeRef.current === "notebook") {
        const page = getPageForWorldPoint(world.x, world.y);
        if (!page) return;
        const p = getPageRect(page);
        const lx = world.x - p.x;
        const ly = world.y - p.y;

        strokes.current = strokes.current.filter((s) => {
          if (s.page !== page) return true;
          const bb = getStrokeBBoxCached(s);
          if (
            lx < bb.x - radius ||
            lx > bb.x + bb.w + radius ||
            ly < bb.y - radius ||
            ly > bb.y + bb.h + radius
          ) {
            return true;
          }
          const hit = s.points.some((pt) => {
            const dx = pt[0] - lx;
            const dy = pt[1] - ly;
            return dx * dx + dy * dy < radiusSq;
          });
          if (hit) erasedStrokes.push(s);
          return !hit;
        });
      } else {
        strokes.current = strokes.current.filter((s) => {
          const bb = getStrokeBBoxCached(s);
          if (
            world.x < bb.x - radius ||
            world.x > bb.x + bb.w + radius ||
            world.y < bb.y - radius ||
            world.y > bb.y + bb.h + radius
          ) {
            return true;
          }
          const hit = s.points.some((p) => {
            const dx = p[0] - world.x;
            const dy = p[1] - world.y;
            return dx * dx + dy * dy < radiusSq;
          });
          if (hit) erasedStrokes.push(s);
          return !hit;
        });
      }

      if (erasedStrokes.length > 0) {
        for (const s of erasedStrokes) {
          strokePathCache.current.delete(s.id);
          strokeBBoxCache.current.delete(s.id);
        }

        undoStack.current.push({
          type: "delete",
          strokes: erasedStrokes,
          images: [],
        });
        redoStack.current = [];

        redrawMain();
        persistLocalData();
        scheduleThumbnailUpdate(activeStrokePage.current);
      }
    }

    // -------------------------
    //  Move Selection
    // -------------------------

    function moveSelectionBy(dx: number, dy: number) {
      for (const id of selection.current) {
        const stroke = strokes.current.find((s) => s.id === id);
        if (stroke) {
          for (const p of stroke.points) {
            p[0] += dx;
            p[1] += dy;
          }
          strokePathCache.current.delete(stroke.id);
          strokeBBoxCache.current.delete(stroke.id);
        }
        const img = images.current.find((i) => i.id === id);
        if (img) {
          img.x += dx;
          img.y += dy;
        }
      }
    }

    function commitSelectionMove() {
      if (moveSnapshots.current.length === 0) return;

      const items: {
        id: string;
        kind: "stroke" | "image";
        prev: { x: number; y: number } | number[][];
        next: { x: number; y: number } | number[][];
      }[] = [];

      for (const snap of moveSnapshots.current) {
        if (snap.kind === "stroke") {
          const stroke = strokes.current.find((s) => s.id === snap.id);
          if (stroke) {
            if (modeRef.current === "notebook" && stroke.points.length > 0 && stroke.page) {
              const oldPageRect = getPageRect(stroke.page);
              const currentWorldX = stroke.points[0][0] + oldPageRect.x;
              const currentWorldY = stroke.points[0][1] + oldPageRect.y;
              const targetPage = getPageForWorldPoint(currentWorldX, currentWorldY);
              if (targetPage && targetPage !== stroke.page) {
                const targetRect = getPageRect(targetPage);
                stroke.points = stroke.points.map((pt) => [
                  pt[0] + oldPageRect.x - targetRect.x,
                  pt[1] + oldPageRect.y - targetRect.y,
                  pt[2],
                ]);
                stroke.page = targetPage;
              }
            }
            items.push({
              id: stroke.id,
              kind: "stroke",
              prev: snap.prev,
              next: stroke.points.map((p) => [...p]),
            });
          }
        } else {
          const img = images.current.find((i) => i.id === snap.id);
          if (img) {
            if (modeRef.current === "notebook" && img.page) {
              const oldPageRect = getPageRect(img.page);
              const currentWorldX = img.x + oldPageRect.x + img.width / 2;
              const currentWorldY = img.y + oldPageRect.y + img.height / 2;
              const targetPage = getPageForWorldPoint(currentWorldX, currentWorldY);
              if (targetPage && targetPage !== img.page) {
                const targetRect = getPageRect(targetPage);
                img.x = img.x + oldPageRect.x - targetRect.x;
                img.y = img.y + oldPageRect.y - targetRect.y;
                img.page = targetPage;
              }
            }
            items.push({
              id: img.id,
              kind: "image",
              prev: snap.prev,
              next: { x: img.x, y: img.y },
            });
          }
        }
      }

      if (items.length > 0) {
        undoStack.current.push({ type: "move", items });
        redoStack.current = [];
        persistLocalData();
        scheduleThumbnailUpdate();
      }
      moveSnapshots.current = [];
    }

    function initStabilizer(px: number, py: number, ts: number) {
      stabilizerRef.current = { x: px, y: py, dx: 0, dy: 0, lastTs: ts };
    }

    function stabilizePoint(
      rawX: number,
      rawY: number,
      dt: number,
      zoom: number,
    ): [number, number] {
      const stab = stabilizerRef.current;
      if (!stab) {
        return [rawX, rawY];
      }

      const safeDt = Math.max(0.001, Math.min(0.05, dt));
      const rawDx = (rawX - stab.x) / safeDt;
      const rawDy = (rawY - stab.y) / safeDt;

      const ad = oneEuroAlpha(safeDt, 2.0);
      stab.dx += ad * (rawDx - stab.dx);
      stab.dy += ad * (rawDy - stab.dy);

      // Locked to Hard input dampening (k = 1.0), normalized to screen pixels/sec
      const speedScreen = Math.hypot(stab.dx, stab.dy) * zoom;
      const minCutoff = 13.5 * 0.052;
      const beta = 0.028 * 0.28;
      const cutoff = minCutoff + beta * speedScreen;

      const a = oneEuroAlpha(safeDt, cutoff);
      stab.x += a * (rawX - stab.x);
      stab.y += a * (rawY - stab.y);
      return [stab.x, stab.y];
    }

    function cancelHoldTimer() {
      if (holdTimerRef.current !== null) {
        clearTimeout(holdTimerRef.current);
        holdTimerRef.current = null;
      }
    }

    function scheduleHoldSnapCheck() {
      cancelHoldTimer();
      if (!holdToSnapRef.current || !isDrawing.current || toolRef.current !== "pen" || snappedMatchRef.current) {
        return;
      }
      holdTimerRef.current = setTimeout(() => {
        holdTimerRef.current = null;
        if (!isDrawing.current || toolRef.current !== "pen" || snappedMatchRef.current) return;
        const match = recognizeShape(currentPoints.current, {
          zoom: cam.current.zoom,
          size: sizeRef.current,
          mode: "hold",
        });
        if (!match) return;
        const tip = currentPoints.current[currentPoints.current.length - 1];
        snappedMatchRef.current = match;
        snapGrabStartRef.current = tip ? { x: tip[0], y: tip[1] } : null;
        currentPoints.current = match.idealPoints.map((p) => [...p]);
        drawActiveStroke();
      }, 400);
    }

    // -------------------------
    //  Stylus / Touch Separation & Palm Rejection
    // -------------------------

    const PALM_COOLDOWN_MS = 650;
    const PALM_CONTACT_DOWN_PX = 40;
    const PALM_CONTACT_MOVE_PX = 48;
    const PALM_CONTACT_AREA_PX2 = 1400;

    function safeSetPointerCapture(target: EventTarget | null, pointerId: number) {
      try {
        (target as Element | null)?.setPointerCapture?.(pointerId);
      } catch {}
    }

    function safeReleasePointerCapture(target: EventTarget | null, pointerId: number) {
      try {
        const el = target as Element | null;
        if (el?.hasPointerCapture?.(pointerId)) {
          el.releasePointerCapture(pointerId);
        }
      } catch {}
    }

    function isPalmContact(e: React.PointerEvent, isMove: boolean): boolean {
      if (!palmRejectionRef.current) return false;
      const w = e.width || 0;
      const h = e.height || 0;
      if (w <= 1 || h <= 1) return false;
      const maxDim = isMove ? PALM_CONTACT_MOVE_PX : PALM_CONTACT_DOWN_PX;
      return Math.max(w, h) > maxDim || w * h > PALM_CONTACT_AREA_PX2;
    }

    function isPenProximityLocked(): boolean {
      if (!palmRejectionRef.current) return false;
      if (isPenDownRef.current || isPenHoveringRef.current) return true;
      return performance.now() - lastPenTimeRef.current < PALM_COOLDOWN_MS;
    }

    function syncNativeCursor(effectiveAction: StylusButtonAction | null = tempPenActionRef.current) {
      if (!drawRef.current) return;
      if (isPanning.current || effectiveAction === "pan") {
        drawRef.current.style.cursor = "grabbing";
        return;
      }
      if (spaceDown.current) {
        drawRef.current.style.cursor = "grab";
        return;
      }
      if ((toolRef.current === "select" || effectiveAction === "select") && effectiveAction !== "eraser") {
        drawRef.current.style.cursor = "default";
        return;
      }
      drawRef.current.style.cursor = "none";
    }

    function flushBrushCursor() {
      const st = cursorStateRef.current;
      const effectiveAction = tempPenActionRef.current ?? st.hoverAction;
      syncNativeCursor(effectiveAction);

      const dotEl = cursorDotRef.current;
      const innerEl = cursorInnerDotRef.current;
      if (!dotEl) return;

      const isEraserMode = toolRef.current === "eraser" || effectiveAction === "eraser";
      const isSelectOnly =
        (toolRef.current === "select" || effectiveAction === "select") && !isEraserMode;

      if (
        !st.visible ||
        st.pointerType === "touch" ||
        activeTouchPointersRef.current.size > 0 ||
        isPanning.current ||
        spaceDown.current ||
        effectiveAction === "pan" ||
        isSelectOnly
      ) {
        if (dotEl.style.opacity !== "0") {
          dotEl.style.opacity = "0";
        }
        return;
      }

      let diameter = 24;
      let visualKey = "";
      if (isEraserMode) {
        diameter = 24;
        visualKey = "eraser";
        if (lastCursorVisualKeyRef.current !== visualKey) {
          lastCursorVisualKeyRef.current = visualKey;
          dotEl.style.width = `${diameter}px`;
          dotEl.style.height = `${diameter}px`;
          dotEl.style.border = "1.5px solid rgba(24, 24, 27, 0.85)";
          dotEl.style.backgroundColor = "rgba(255, 255, 255, 0.14)";
          dotEl.style.boxShadow = "0 0 0 1px rgba(255, 255, 255, 0.82)";
          if (innerEl) {
            innerEl.style.width = "2.5px";
            innerEl.style.height = "2.5px";
            innerEl.style.backgroundColor = "rgba(24, 24, 27, 0.9)";
            innerEl.style.opacity = "1";
          }
        }
      } else {
        diameter = Math.round(Math.max(4, Math.min(180, sizeRef.current * cam.current.zoom)));
        let pageNum: number | undefined;
        if (modeRef.current === "notebook") {
          const world = screenToWorld(st.x, st.y);
          pageNum = getPageForWorldPoint(world.x, world.y) ?? undefined;
        }
        const inkColor = resolveStrokeColor(colorRef.current, pageNum);
        const solid = diameter <= 11;
        visualKey = `pen|${diameter}|${inkColor}|${solid ? 1 : 0}`;

        if (lastCursorVisualKeyRef.current !== visualKey) {
          lastCursorVisualKeyRef.current = visualKey;
          dotEl.style.width = `${diameter}px`;
          dotEl.style.height = `${diameter}px`;
          if (solid) {
            dotEl.style.border = "none";
            dotEl.style.backgroundColor = inkColor;
            dotEl.style.boxShadow =
              "0 0 0 1px rgba(255, 255, 255, 0.85), 0 0 0 2px rgba(0, 0, 0, 0.32)";
            if (innerEl) {
              innerEl.style.opacity = "0";
            }
          } else {
            dotEl.style.border = `1.5px solid ${inkColor}`;
            dotEl.style.backgroundColor = "transparent";
            dotEl.style.boxShadow = "0 0 0 1px rgba(255, 255, 255, 0.78)";
            if (innerEl) {
              innerEl.style.width = "3px";
              innerEl.style.height = "3px";
              innerEl.style.backgroundColor = inkColor;
              innerEl.style.opacity = "1";
            }
          }
        }
      }

      dotEl.style.transform = `translate3d(${st.x - diameter / 2}px, ${st.y - diameter / 2}px, 0)`;
      if (dotEl.style.opacity !== "1") {
        dotEl.style.opacity = "1";
      }
    }

    function updateBrushCursor(
      clientX?: number,
      clientY?: number,
      pointerType?: string,
      hoverAction?: StylusButtonAction | null,
    ) {
      const st = cursorStateRef.current;
      if (clientX !== undefined && clientY !== undefined) {
        const rect = getRect();
        st.x = clientX - rect.left;
        st.y = clientY - rect.top;
        st.visible = true;
      }
      if (pointerType !== undefined) {
        st.pointerType = pointerType;
      }
      if (hoverAction !== undefined) {
        st.hoverAction = hoverAction;
      }

      syncNativeCursor(tempPenActionRef.current ?? st.hoverAction);

      if (cursorRafRef.current === null) {
        cursorRafRef.current = requestAnimationFrame(() => {
          cursorRafRef.current = null;
          flushBrushCursor();
        });
      }
    }

    function resolvePenButtonAction(e: React.PointerEvent | null): StylusButtonAction | null {
      const kb = keybindsRef.current;
      const sigs = kb.stylusSignatures;
      const native = getNativeStylusState();
      const ev = e ?? { button: 0, buttons: 0 };

      if (sigs) {
        if (matchesStylusSignature(ev, sigs.stylusButton1, native)) {
          return kb.stylusButton1;
        }
        if (matchesStylusSignature(ev, sigs.stylusButton2, native)) {
          return kb.stylusButton2;
        }
        if (matchesStylusSignature(ev, sigs.stylusTailEraser, native)) {
          return kb.stylusTailEraser;
        }
      }
      if (native.isEraser || ev.button === 5 || (ev.buttons & 32) !== 0) {
        return kb.stylusTailEraser;
      }
      if (ev.button === 2 || (ev.buttons & 2) !== 0) {
        return kb.stylusButton1;
      }
      if (ev.button === 1 || (ev.buttons & 4) !== 0) {
        return kb.stylusButton2;
      }
      return null;
    }

    /**
     * Dispatch configured stylus/hardware barrel-button action uniformly for both
     * `pen` and WebKitGTK-emulated `mouse` events. Returns true if pointerdown was consumed.
     */
    function tryHandleHardwareButtonDown(e: React.PointerEvent, pType: string): boolean {
      const btnAction = resolvePenButtonAction(e);
      if (btnAction === null) {
        tempPenActionRef.current = null;
        return false;
      }
      if (btnAction === "none") {
        updateBrushCursor(e.clientX, e.clientY, pType, btnAction);
        return true;
      }
      if (btnAction === "undo") {
        performUndo();
        updateBrushCursor(e.clientX, e.clientY, pType, null);
        return true;
      }
      if (btnAction === "toggle_eraser") {
        onToolChangeRef.current?.(toolRef.current === "eraser" ? "pen" : "eraser");
        updateBrushCursor(e.clientX, e.clientY, pType, null);
        return true;
      }
      if (btnAction === "eraser") {
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = pType;
        tempPenActionRef.current = "eraser";
        isDrawing.current = true;
        safeSetPointerCapture(e.target, e.pointerId);
        updateBrushCursor(e.clientX, e.clientY, pType, "eraser");
        eraseAt(e.clientX, e.clientY);
        return true;
      }
      if (btnAction === "pan") {
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = pType;
        tempPenActionRef.current = "pan";
        isPanning.current = true;
        panStart.current = { x: e.clientX - cam.current.x, y: e.clientY - cam.current.y };
        safeSetPointerCapture(e.target, e.pointerId);
        updateBrushCursor(e.clientX, e.clientY, pType, "pan");
        return true;
      }
      if (btnAction === "select") {
        tempPenActionRef.current = "select";
        updateBrushCursor(e.clientX, e.clientY, pType, "select");
        return false; // falls through into Select tool handler
      }
      return false;
    }

    function resetActiveToolState() {
      isDrawing.current = false;
      isPanning.current = false;
      isDragging.current = false;
      isResizing.current = false;
      isRubberBand.current = false;
      tempPenActionRef.current = null;
      activePointerIdRef.current = null;
      activePointerTypeRef.current = null;
      cancelHoldTimer();
      snappedMatchRef.current = null;
      snapGrabStartRef.current = null;
      holdAnchorScreenRef.current = null;
      stabilizerRef.current = null;
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }
      currentPoints.current = [];
      clearOverlay();
      if (selection.current.size > 0) drawSelectionOverlay();
      updateBrushCursor();
    }

    function abortActiveTouchInteractions(markAsRejected: boolean) {
      if (markAsRejected) {
        for (const tid of activeTouchPointersRef.current.keys()) {
          rejectedTouchIdsRef.current.add(tid);
        }
      }
      activeTouchPointersRef.current.clear();
      touchGestureRef.current = null;
      if (activePointerTypeRef.current === "touch") {
        resetActiveToolState();
      }
    }

    function syncTouchGestureFromPointers() {
      const pts = Array.from(activeTouchPointersRef.current.values());
      if (pts.length >= 2) {
        const [p1, p2] = pts;
        touchGestureRef.current = {
          mode: "pinch",
          lastX: (p1.x + p2.x) / 2,
          lastY: (p1.y + p2.y) / 2,
          lastDist: Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y)),
        };
      } else if (pts.length === 1 && !allowTouchDrawRef.current) {
        touchGestureRef.current = {
          mode: "pan",
          lastX: pts[0].x,
          lastY: pts[0].y,
          lastDist: 0,
        };
      } else {
        touchGestureRef.current = null;
      }
    }

    function applyTouchGesture(rect: DOMRect | { left: number; top: number; width: number; height: number }) {
      const gesture = touchGestureRef.current;
      if (!gesture) return;
      const pts = Array.from(activeTouchPointersRef.current.values());

      if (gesture.mode === "pinch" && pts.length >= 2) {
        const [p1, p2] = pts;
        const midX = (p1.x + p2.x) / 2;
        const midY = (p1.y + p2.y) / 2;
        const dist = Math.max(1, Math.hypot(p2.x - p1.x, p2.y - p1.y));
        const dx = midX - gesture.lastX;
        const dy = midY - gesture.lastY;
        const factor = dist / Math.max(1, gesture.lastDist);

        const focalX = midX - rect.left;
        const focalY = midY - rect.top;
        const c = cam.current;
        const newZoom = Math.max(0.1, Math.min(10, c.zoom * factor));
        const ratio = newZoom / c.zoom;

        cam.current = {
          x: focalX - (focalX - (c.x + dx)) * ratio,
          y: focalY - (focalY - (c.y + dy)) * ratio,
          zoom: newZoom,
        };
        gesture.lastX = midX;
        gesture.lastY = midY;
        gesture.lastDist = dist;
        clampCamera();
        scheduleCameraRedraw();
      } else if (gesture.mode === "pan" && pts.length === 1) {
        const p = pts[0];
        const dx = p.x - gesture.lastX;
        const dy = p.y - gesture.lastY;
        cam.current.x += dx;
        cam.current.y += dy;
        gesture.lastX = p.x;
        gesture.lastY = p.y;
        clampCamera();
        scheduleCameraRedraw();
      }
    }

    function isSyntheticMouseAfterTouch(e: React.PointerEvent): boolean {
      if (activeTouchPointersRef.current.size > 0) return true;
      if (performance.now() - lastTouchTimeRef.current < 700) {
        if (!lastMousePosRef.current) {
          // Record the post-touch warped coordinate silently without flashing the cursor
          lastMousePosRef.current = { x: e.clientX, y: e.clientY };
          return true;
        }
        const moved = Math.hypot(
          e.clientX - lastMousePosRef.current.x,
          e.clientY - lastMousePosRef.current.y,
        );
        if (moved < 8) return true;
      }
      return false;
    }

    function handlePointerEnter(e: React.PointerEvent) {
      if (e.pointerType === "pen") {
        isPenHoveringRef.current = true;
        lastPenTimeRef.current = performance.now();
        if (palmRejectionRef.current) {
          abortActiveTouchInteractions(true);
        }
        updateBrushCursor(e.clientX, e.clientY, e.pointerType, resolvePenButtonAction(e));
        return;
      }
      if (e.pointerType === "touch") {
        lastTouchTimeRef.current = performance.now();
        lastMousePosRef.current = null;
        cursorStateRef.current.visible = false;
        cursorStateRef.current.pointerType = "touch";
        updateBrushCursor();
        return;
      }
      if (isSyntheticMouseAfterTouch(e)) {
        return;
      }
      lastMousePosRef.current = { x: e.clientX, y: e.clientY };
      updateBrushCursor(e.clientX, e.clientY, e.pointerType, resolvePenButtonAction(e));
    }

    function handlePointerLeave(e: React.PointerEvent) {
      if (e.pointerType === "pen") {
        isPenHoveringRef.current = false;
        isPenDownRef.current = false;
        lastPenTimeRef.current = performance.now();
      }
      cursorStateRef.current.visible = false;
      cursorStateRef.current.hoverAction = null;
      updateBrushCursor();
    }

    // -------------------------
    //  Pointer Handlers
    // -------------------------

    function handlePointerDown(e: React.PointerEvent) {
      const rect = getRect();
      const sx = e.clientX - rect.left;
      const sy = e.clientY - rect.top;
      const world = screenToWorld(sx, sy);

      // 1. Stylus / Active Pen: prioritize immediately, resolve barrel buttons, and reject resting palm
      if (e.pointerType === "pen") {
        isPenDownRef.current = true;
        isPenHoveringRef.current = true;
        lastPenTimeRef.current = performance.now();
        if (palmRejectionRef.current) {
          abortActiveTouchInteractions(true);
        }

        if (tryHandleHardwareButtonDown(e, "pen")) {
          return;
        }
        updateBrushCursor(e.clientX, e.clientY, "pen", tempPenActionRef.current);
      } else if (e.pointerType === "touch") {
        // 2. Touch Input: enforce palm rejection + separate touch navigation from drawing
        lastTouchTimeRef.current = performance.now();
        lastMousePosRef.current = null;
        cursorStateRef.current.visible = false;
        cursorStateRef.current.pointerType = "touch";
        updateBrushCursor();
        if (isPenProximityLocked() || isPalmContact(e, false)) {
          rejectedTouchIdsRef.current.add(e.pointerId);
          return;
        }

        activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
        safeSetPointerCapture(e.target, e.pointerId);

        if (!allowTouchDrawRef.current) {
          // Industry standard: finger touch navigates (1-finger pan, 2-finger pinch zoom) and never draws
          syncTouchGestureFromPointers();
          updateBrushCursor(e.clientX, e.clientY, "touch", null);
          return;
        }

        // If finger drawing is explicitly enabled, adding a 2nd finger transitions cleanly to pinch-zoom
        if (activeTouchPointersRef.current.size >= 2) {
          if (activePointerTypeRef.current === "touch") {
            resetActiveToolState();
          }
          syncTouchGestureFromPointers();
          updateBrushCursor(e.clientX, e.clientY, "touch", null);
          return;
        }
      } else {
        // 3. Mouse / Trackpad / WebKitGTK-emulated Stylus Buttons:
        if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
          return;
        }
        lastMousePosRef.current = { x: e.clientX, y: e.clientY };
        if (tryHandleHardwareButtonDown(e, e.pointerType)) {
          return;
        }
        if (!isSyntheticMouseAfterTouch(e)) {
          updateBrushCursor(e.clientX, e.clientY, e.pointerType, tempPenActionRef.current);
        }
      }

      // Middle click or space+click = Pan
      if (e.button === 1 || (e.button === 0 && spaceDown.current)) {
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = e.pointerType;
        isPanning.current = true;
        panStart.current = { x: e.clientX - cam.current.x, y: e.clientY - cam.current.y };
        safeSetPointerCapture(e.target, e.pointerId);
        updateBrushCursor(e.clientX, e.clientY, e.pointerType);
        return;
      }
      if (e.button !== 0 && tempPenActionRef.current !== "select") return;

      // Select tool (or stylus button bound to Hold Select)
      if (toolRef.current === "select" || tempPenActionRef.current === "select") {
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = e.pointerType;
        safeSetPointerCapture(e.target, e.pointerId);

        const handle = hitTestHandle(world.x, world.y);
        if (handle) {
          isResizing.current = true;
          resizeCorner.current = handle;
          resizeStart.current = { x: world.x, y: world.y };
          const id = Array.from(selection.current)[0];
          const img = images.current.find((i) => i.id === id)!;
          resizeOrig.current = { x: img.x, y: img.y, w: img.width, h: img.height };
          return;
        }

        const hitId = hitTestElement(world.x, world.y);
        if (hitId) {
          if (e.shiftKey) {
            if (selection.current.has(hitId)) {
              selection.current.delete(hitId);
            } else {
              selection.current.add(hitId);
            }
            drawSelectionOverlay();
            return;
          }

          if (!selection.current.has(hitId)) {
            selection.current = new Set([hitId]);
            drawSelectionOverlay();
          }

          isDragging.current = true;
          dragLast.current = { x: world.x, y: world.y };
          moveSnapshots.current = Array.from(selection.current).map((id) => {
            const s = strokes.current.find((str) => str.id === id);
            if (s) {
              return { id, kind: "stroke" as const, prev: s.points.map((p) => [...p]) };
            }
            const im = images.current.find((img) => img.id === id)!;
            return { id, kind: "image" as const, prev: { x: im.x, y: im.y } };
          });
          return;
        }

        isRubberBand.current = true;
        rubberStart.current = { x: world.x, y: world.y };
        rubberEnd.current = { x: world.x, y: world.y };
        return;
      }

      // Pen tool (single dot fix + notebook page check)
      if (toolRef.current === "pen") {
        let ox = 0;
        let oy = 0;
        if (modeRef.current === "notebook") {
          const pageNum = getPageForWorldPoint(world.x, world.y);
          if (!pageNum) {
            if (clampRef.current) return;
            activeStrokePage.current = getClosestPage(world.x, world.y);
          } else {
            activeStrokePage.current = pageNum;
          }
          const pRect = getPageRect(activeStrokePage.current);
          ox = pRect.x;
          oy = pRect.y;
        }
        const px = world.x - ox;
        const py = world.y - oy;
        cancelHoldTimer();
        snappedMatchRef.current = null;
        snapGrabStartRef.current = null;
        holdAnchorScreenRef.current = { x: e.clientX, y: e.clientY };
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = e.pointerType;
        isDrawing.current = true;
        safeSetPointerCapture(e.target, e.pointerId);
        initStabilizer(px, py, e.timeStamp || performance.now());
        currentPoints.current = [[px, py, e.pressure || 0.5]];
        scheduleActiveDraw();
        return;
      }

      // Eraser tool
      if (toolRef.current === "eraser") {
        activePointerIdRef.current = e.pointerId;
        activePointerTypeRef.current = e.pointerType;
        isDrawing.current = true;
        safeSetPointerCapture(e.target, e.pointerId);
        eraseAt(e.clientX, e.clientY);
      }
    }

    function handlePointerMove(e: React.PointerEvent) {
      if (e.pointerType === "pen") {
        isPenHoveringRef.current = true;
        lastPenTimeRef.current = performance.now();
        if (
          palmRejectionRef.current &&
          (activeTouchPointersRef.current.size > 0 || activePointerTypeRef.current === "touch")
        ) {
          abortActiveTouchInteractions(true);
        }
        updateBrushCursor(e.clientX, e.clientY, "pen", resolvePenButtonAction(e));
        if (activePointerIdRef.current !== e.pointerId) {
          return;
        }
        if (tempPenActionRef.current === "eraser" && isDrawing.current) {
          eraseAt(e.clientX, e.clientY);
          return;
        }
      } else if (e.pointerType === "touch") {
        lastTouchTimeRef.current = performance.now();
        lastMousePosRef.current = null;
        cursorStateRef.current.visible = false;
        cursorStateRef.current.pointerType = "touch";
        updateBrushCursor();
        if (rejectedTouchIdsRef.current.has(e.pointerId)) {
          return;
        }
        if (isPenProximityLocked() || isPalmContact(e, true)) {
          rejectedTouchIdsRef.current.add(e.pointerId);
          activeTouchPointersRef.current.delete(e.pointerId);
          if (activePointerIdRef.current === e.pointerId) {
            resetActiveToolState();
          }
          if (activeTouchPointersRef.current.size === 0) {
            touchGestureRef.current = null;
          } else {
            syncTouchGestureFromPointers();
          }
          return;
        }

        if (activeTouchPointersRef.current.has(e.pointerId)) {
          activeTouchPointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
          if (touchGestureRef.current) {
            applyTouchGesture(getRect());
            return;
          }
        }
        if (activePointerIdRef.current !== e.pointerId) {
          return;
        }
      } else {
        if (!isSyntheticMouseAfterTouch(e)) {
          lastMousePosRef.current = { x: e.clientX, y: e.clientY };
          updateBrushCursor(
            e.clientX,
            e.clientY,
            e.pointerType,
            tempPenActionRef.current ?? resolvePenButtonAction(e),
          );
        }
        if (activePointerIdRef.current !== e.pointerId) {
          return;
        }
        if (tempPenActionRef.current === "eraser" && isDrawing.current) {
          eraseAt(e.clientX, e.clientY);
          return;
        }
      }

      const rect = getRect();
      const world = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);

      if (isPanning.current) {
        cam.current = {
          ...cam.current,
          x: e.clientX - panStart.current.x,
          y: e.clientY - panStart.current.y,
        };
        clampCamera();
        scheduleCameraRedraw();
        return;
      }

      if (isDragging.current) {
        const dx = world.x - dragLast.current.x;
        const dy = world.y - dragLast.current.y;
        dragLast.current = { x: world.x, y: world.y };
        moveSelectionBy(dx, dy);
        redrawMain();
        drawSelectionOverlay();
        return;
      }

      if (isResizing.current) {
        const id = Array.from(selection.current)[0];
        const img = images.current.find((i) => i.id === id);
        if (img) {
          const dx = world.x - resizeStart.current.x;
          const dy = world.y - resizeStart.current.y;
          const o = resizeOrig.current;

          switch (resizeCorner.current) {
            case "br": {
              img.width = Math.max(20, o.w + dx);
              img.height = Math.max(20, o.h + dy);
              break;
            }
            case "bl": {
              const nw = Math.max(20, o.w - dx);
              img.x = o.x + o.w - nw;
              img.width = nw;
              img.height = Math.max(20, o.h + dy);
              break;
            }
            case "tr": {
              const nh = Math.max(20, o.h - dy);
              img.y = o.y + o.h - nh;
              img.width = Math.max(20, o.w + dx);
              img.height = nh;
              break;
            }
            case "tl": {
              const nw = Math.max(20, o.w - dx);
              const nh = Math.max(20, o.h - dy);
              img.x = o.x + o.w - nw;
              img.y = o.y + o.h - nh;
              img.width = nw;
              img.height = nh;
              break;
            }
          }
          redrawMain();
          drawSelectionOverlay();
        }
        return;
      }

      if (isRubberBand.current) {
        rubberEnd.current = { x: world.x, y: world.y };
        drawRubberBand();
        return;
      }

      if (!isDrawing.current) return;

      if (toolRef.current === "pen") {
        const pRect = modeRef.current === "notebook" ? getPageRect(activeStrokePage.current) : null;
        const ox = pRect ? pRect.x : 0;
        const oy = pRect ? pRect.y : 0;

        // If already snapped during Hold-to-Snap, dragging scales/rotates or adjusts the snapped primitive live
        if (snappedMatchRef.current && snapGrabStartRef.current) {
          const w = screenToWorld(e.clientX - rect.left, e.clientY - rect.top);
          currentPoints.current = transformSnappedShape(
            snappedMatchRef.current,
            snapGrabStartRef.current,
            { x: w.x - ox, y: w.y - oy },
          );
          scheduleActiveDraw();
          return;
        }

        const coalesced = (e.nativeEvent as PointerEvent).getCoalescedEvents?.();
        const events = coalesced && coalesced.length > 0 ? coalesced : [e.nativeEvent];
        const zoom = Math.max(0.1, cam.current.zoom);
        const minStepScreen = 0.65;
        const minDistSq = (minStepScreen * minStepScreen) / (zoom * zoom);

        const stab = stabilizerRef.current;
        const nowTs = e.timeStamp || performance.now();
        const frameDt = stab
          ? Math.max(0.001, Math.min(0.05, (nowTs - stab.lastTs) / 1000))
          : 1 / 60;
        const fallbackDt = frameDt / events.length;

        let added = false;
        for (const ev of events) {
          const w = screenToWorld(ev.clientX - rect.left, ev.clientY - rect.top);
          const rawX = w.x - ox;
          const rawY = w.y - oy;
          const pr = ev.pressure || 0.5;

          const evTs = ev.timeStamp || nowTs;
          const evDt =
            stab && events.length > 1 && evTs > stab.lastTs
              ? Math.max(0.001, Math.min(0.033, (evTs - stab.lastTs) / 1000))
              : fallbackDt;
          if (stab) stab.lastTs = Math.max(stab.lastTs, evTs);

          const [px, py] = stabilizePoint(rawX, rawY, evDt, zoom);
          const last = currentPoints.current[currentPoints.current.length - 1];
          if (last) {
            const dx = px - last[0];
            const dy = py - last[1];
            if (dx * dx + dy * dy < minDistSq) continue;
          }
          currentPoints.current.push([px, py, pr]);
          added = true;
        }
        if (added) scheduleActiveDraw();

        if (holdToSnapRef.current) {
          const anchor = holdAnchorScreenRef.current;
          if (!anchor || Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) >= 3.5) {
            holdAnchorScreenRef.current = { x: e.clientX, y: e.clientY };
            scheduleHoldSnapCheck();
          }
        }
        return;
      }

      if (toolRef.current === "eraser") {
        eraseAt(e.clientX, e.clientY);
      }
    }

    function handlePointerUp(e: React.PointerEvent) {
      rejectedTouchIdsRef.current.delete(e.pointerId);
      safeReleasePointerCapture(e.target, e.pointerId);

      if (e.pointerType === "pen") {
        lastPenTimeRef.current = performance.now();
        isPenDownRef.current = false;
      } else if (e.pointerType === "touch") {
        lastTouchTimeRef.current = performance.now();
        lastMousePosRef.current = null;
        cursorStateRef.current.visible = false;
        cursorStateRef.current.pointerType = "touch";
        if (activeTouchPointersRef.current.has(e.pointerId)) {
          activeTouchPointersRef.current.delete(e.pointerId);
          if (touchGestureRef.current) {
            syncTouchGestureFromPointers();
            updateBrushCursor();
            if (activePointerIdRef.current !== e.pointerId) {
              return;
            }
          }
        }
        updateBrushCursor();
      }

      if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
        return;
      }

      const clearActivePointer = () => {
        activePointerIdRef.current = null;
        activePointerTypeRef.current = null;
        tempPenActionRef.current = null;
      };

      if (tempPenActionRef.current === "eraser") {
        isDrawing.current = false;
        clearActivePointer();
        clearOverlay();
        updateBrushCursor(
          e.clientX,
          e.clientY,
          e.pointerType,
          e.pointerType === "touch" ? null : resolvePenButtonAction(e),
        );
        return;
      }

      if (isPanning.current) {
        isPanning.current = false;
        clearActivePointer();
        updateBrushCursor(
          e.clientX,
          e.clientY,
          e.pointerType,
          e.pointerType === "touch" ? null : resolvePenButtonAction(e),
        );
        return;
      }

      if (isRubberBand.current) {
        isRubberBand.current = false;
        clearActivePointer();
        const s = rubberStart.current;
        const end = rubberEnd.current;
        const rw = Math.abs(end.x - s.x);
        const rh = Math.abs(end.y - s.y);
        const minSize = 5 / cam.current.zoom;

        if (rw > minSize && rh > minSize) {
          const rx = Math.min(s.x, end.x);
          const ry = Math.min(s.y, end.y);
          const ids = elementsInRect(rx, ry, rw, rh);
          selection.current = new Set(ids);
          drawSelectionOverlay();
        } else {
          selection.current.clear();
          clearOverlay();
        }
        return;
      }

      if (isDragging.current) {
        isDragging.current = false;
        clearActivePointer();
        commitSelectionMove();
        return;
      }

      if (isResizing.current) {
        isResizing.current = false;
        resizeCorner.current = null;
        clearActivePointer();
        const id = Array.from(selection.current)[0];
        const img = images.current.find((i) => i.id === id);
        if (img) {
          const o = resizeOrig.current;
          undoStack.current.push({
            type: "resize_image",
            id: img.id,
            prev: { x: o.x, y: o.y, width: o.w, height: o.h },
            next: { x: img.x, y: img.y, width: img.width, height: img.height },
          });
          redoStack.current = [];
          persistLocalData();
          scheduleThumbnailUpdate(img.page);
        }
        return;
      }

      if (!isDrawing.current) {
        clearActivePointer();
        return;
      }
      isDrawing.current = false;
      clearActivePointer();
      cancelHoldTimer();
      stabilizerRef.current = null;
      if (rafId.current !== null) {
        cancelAnimationFrame(rafId.current);
        rafId.current = null;
      }

      // Single click dot fix + passive shape regularization (if not already snapped on hold)
      if (toolRef.current === "pen" && currentPoints.current.length >= 1) {
        if (currentPoints.current.length === 1) {
          const [px, py, pr] = currentPoints.current[0];
          currentPoints.current.push([px + 0.1, py + 0.1, pr || 0.5]);
        } else if (!snappedMatchRef.current && regularizationRef.current > 0 && currentPoints.current.length >= 4) {
          const match = recognizeShape(currentPoints.current, {
            zoom: cam.current.zoom,
            size: sizeRef.current,
            mode: "passive",
          });
          if (match) {
            currentPoints.current = regularizeStrokePoints(
              currentPoints.current,
              match,
              regularizationRef.current / 100,
            );
          }
        }

        const newStroke: StrokeData = {
          id: makeId(),
          points: [...currentPoints.current],
          color: colorRef.current,
          size: sizeRef.current,
          createdAt: Date.now(),
          page: modeRef.current === "notebook" ? activeStrokePage.current : undefined,
          _relative: true,
        } as any;

        strokes.current.push(newStroke);
        undoStack.current.push({ type: "add_stroke", stroke: newStroke });
        redoStack.current = [];

        redrawMain();
        persistLocalData();
        scheduleThumbnailUpdate(activeStrokePage.current);
      }

      snappedMatchRef.current = null;
      snapGrabStartRef.current = null;
      holdAnchorScreenRef.current = null;
      currentPoints.current = [];
      clearOverlay();
    }

    function handlePointerCancel(e: React.PointerEvent) {
      rejectedTouchIdsRef.current.delete(e.pointerId);
      safeReleasePointerCapture(e.target, e.pointerId);

      if (e.pointerType === "pen") {
        isPenDownRef.current = false;
        isPenHoveringRef.current = false;
        lastPenTimeRef.current = performance.now();
      } else if (e.pointerType === "touch") {
        lastTouchTimeRef.current = performance.now();
        lastMousePosRef.current = null;
        cursorStateRef.current.visible = false;
        cursorStateRef.current.pointerType = "touch";
        activeTouchPointersRef.current.delete(e.pointerId);
        if (touchGestureRef.current) {
          syncTouchGestureFromPointers();
          updateBrushCursor();
          if (activePointerIdRef.current !== e.pointerId) {
            return;
          }
        }
        updateBrushCursor();
      }

      if (activePointerIdRef.current !== null && activePointerIdRef.current !== e.pointerId) {
        return;
      }
      resetActiveToolState();
    }

    function clearOverlay() {
      const canvas = drawRef.current;
      if (canvas) {
        const ctx = canvas.getContext("2d");
        ctx?.clearRect(0, 0, canvas.width, canvas.height);
      }
    }

    // -------------------------
    //  Unified Undo / Redo
    // -------------------------

    function performUndo() {
      if (undoStack.current.length === 0) return;
      const action = undoStack.current.pop()!;
      redoStack.current.push(action);

      switch (action.type) {
        case "add_stroke": {
          strokes.current = strokes.current.filter((s) => s.id !== action.stroke.id);
          break;
        }
        case "add_image": {
          images.current = images.current.filter((i) => i.id !== action.image.id);
          break;
        }
        case "delete": {
          for (const s of action.strokes) {
            strokes.current.push(s);
          }
          for (const img of action.images) {
            images.current.push(img);
          }
          break;
        }
        case "move": {
          for (const item of action.items) {
            if (item.kind === "stroke") {
              const s = strokes.current.find((str) => str.id === item.id);
              if (s) {
                s.points = (item.prev as number[][]).map((p) => [...p]);
              }
            } else {
              const im = images.current.find((img) => img.id === item.id);
              if (im) {
                const prev = item.prev as { x: number; y: number };
                im.x = prev.x;
                im.y = prev.y;
              }
            }
          }
          break;
        }
        case "resize_image": {
          const im = images.current.find((img) => img.id === action.id);
          if (im) {
            im.x = action.prev.x;
            im.y = action.prev.y;
            im.width = action.prev.width;
            im.height = action.prev.height;
          }
          break;
        }
        case "clear": {
          strokes.current = [...action.strokes];
          images.current = [...action.images];
          break;
        }
      }

      selection.current.clear();
      clearOverlay();
      strokePathCache.current.clear();
      strokeBBoxCache.current.clear();
      redrawMain();
      persistLocalData();
      scheduleThumbnailUpdate();
    }

    function performRedo() {
      if (redoStack.current.length === 0) return;
      const action = redoStack.current.pop()!;
      undoStack.current.push(action);

      switch (action.type) {
        case "add_stroke": {
          strokes.current.push(action.stroke);
          break;
        }
        case "add_image": {
          images.current.push(action.image);
          break;
        }
        case "delete": {
          const strokeIds = new Set(action.strokes.map((s) => s.id));
          const imageIds = new Set(action.images.map((i) => i.id));
          strokes.current = strokes.current.filter((s) => !strokeIds.has(s.id));
          images.current = images.current.filter((i) => !imageIds.has(i.id));
          break;
        }
        case "move": {
          for (const item of action.items) {
            if (item.kind === "stroke") {
              const s = strokes.current.find((str) => str.id === item.id);
              if (s) {
                s.points = (item.next as number[][]).map((p) => [...p]);
              }
            } else {
              const im = images.current.find((img) => img.id === item.id);
              if (im) {
                const next = item.next as { x: number; y: number };
                im.x = next.x;
                im.y = next.y;
              }
            }
          }
          break;
        }
        case "resize_image": {
          const im = images.current.find((img) => img.id === action.id);
          if (im) {
            im.x = action.next.x;
            im.y = action.next.y;
            im.width = action.next.width;
            im.height = action.next.height;
          }
          break;
        }
        case "clear": {
          strokes.current = [];
          images.current = [];
          break;
        }
      }

      selection.current.clear();
      clearOverlay();
      strokePathCache.current.clear();
      strokeBBoxCache.current.clear();
      redrawMain();
      persistLocalData();
      scheduleThumbnailUpdate();
    }

    // -------------------------
    //  Imperative Handle
    // -------------------------

    useImperativeHandle(ref, () => ({
      undo() {
        performUndo();
      },
      redo() {
        performRedo();
      },
      clear() {
        if (strokes.current.length === 0 && images.current.length === 0) return;
        undoStack.current.push({
          type: "clear",
          strokes: [...strokes.current],
          images: [...images.current],
        });
        redoStack.current = [];

        strokes.current = [];
        images.current = [];
        selection.current.clear();
        clearOverlay();
        cachedThumbnails.current = {};
        strokePathCache.current.clear();
        strokeBBoxCache.current.clear();
        redrawMain();
        persistLocalData();
        scheduleThumbnailUpdate();
      },
      insertImage(file: File) {
        handleInsertImageFile(file);
      },
      focusPage(pageIndex: number) {
        const total = Math.max(1, countRef.current);
        const targetPage = Math.max(1, Math.min(total, pageIndex));
        const pRect = getPageRect(targetPage);
        const rect = getRect();
        const zoom = cam.current.zoom;
        const y =
          pRect.h * zoom <= rect.height - 48
            ? rect.height / 2 - (pRect.y + pRect.h / 2) * zoom
            : 28 - pRect.y * zoom;

        cam.current = {
          x: rect.width / 2 - (pRect.x + pRect.w / 2) * zoom,
          y,
          zoom,
        };
        clampCamera();
        lastReportedPage.current = targetPage;
        onCurrentPageChangeRef.current?.(targetPage);
        saveLastViewedPage(targetPage);
        redrawAll();
        debouncedSaveCam();
      },
      exportPng(): string | null {
        const bgCanvas = bgRef.current;
        const mainCanvas = mainRef.current;
        if (!bgCanvas || !mainCanvas) return null;

        const offscreen = document.createElement("canvas");
        offscreen.width = bgCanvas.width;
        offscreen.height = bgCanvas.height;
        const oCtx = offscreen.getContext("2d");
        if (!oCtx) return null;

        oCtx.drawImage(bgCanvas, 0, 0);
        oCtx.drawImage(mainCanvas, 0, 0);
        return offscreen.toDataURL("image/png");
      },
      getStrokes() {
        return [...strokes.current];
      },
      getImages() {
        return [...images.current];
      },
      setElements(newStrokes: StrokeData[], newImages: ImageElement[]) {
        strokes.current = newStrokes;
        images.current = newImages;
        cachedThumbnails.current = {};
        strokePathCache.current.clear();
        strokeBBoxCache.current.clear();
        redrawMain();
        persistLocalData();
        scheduleThumbnailUpdate();
      },
    }));

    // -------------------------
    //  Resize & Window Listeners (HiDPI ResizeObserver)
    // -------------------------

    useEffect(() => {
      const container = containerRef.current;
      if (!container) return;

      function resize() {
        const ctn = containerRef.current;
        if (!ctn) return;
        const rect = ctn.getBoundingClientRect();
        if (rect.width === 0 || rect.height === 0) return;
        const dpr = getDpr();
        const targetW = Math.round(rect.width * dpr);
        const targetH = Math.round(rect.height * dpr);

        for (const c of [bgRef.current, mainRef.current, drawRef.current]) {
          if (!c) continue;
          if (c.width !== targetW || c.height !== targetH) {
            c.width = targetW;
            c.height = targetH;
          }
          c.style.width = rect.width + "px";
          c.style.height = rect.height + "px";
        }

        if (pendingNotebookCenterPageRef.current !== null) {
          const p = pendingNotebookCenterPageRef.current;
          centerNotebookOnPage(p, rect.width, rect.height);
          saveLastViewedPage(p);
          return;
        }

        const prev = lastContainerSizeRef.current;
        if (prev && (prev.width !== rect.width || prev.height !== rect.height)) {
          cam.current = {
            x: cam.current.x + (rect.width - prev.width) / 2,
            y: cam.current.y + (rect.height - prev.height) / 2,
            zoom: cam.current.zoom,
          };
          clampCamera();
        }
        lastContainerSizeRef.current = { width: rect.width, height: rect.height };

        redrawAll();
      }

      resize();

      const ro = new ResizeObserver(() => {
        resize();
      });
      ro.observe(container);

      window.addEventListener("resize", resize);
      let mq: MediaQueryList | null = null;
      try {
        mq = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
        mq.addEventListener("change", resize);
      } catch (e) {}

      return () => {
        ro.disconnect();
        cancelHoldTimer();
        if (cursorRafRef.current !== null) {
          cancelAnimationFrame(cursorRafRef.current);
          cursorRafRef.current = null;
        }
        snappedMatchRef.current = null;
        snapGrabStartRef.current = null;
        holdAnchorScreenRef.current = null;
        window.removeEventListener("resize", resize);
        try {
          if (mq) mq.removeEventListener("change", resize);
        } catch (e) {}
      };
    }, []);

    // Sync hover brush dot / ring immediately when native GTK3 eraser state changes
    useEffect(() => {
      return subscribeNativeStylus((next, prev) => {
        if (next.isEraser === prev.isEraser && next.gtkButton === prev.gtkButton) {
          return;
        }
        const st = cursorStateRef.current;
        if (st.visible && st.pointerType !== "touch" && tempPenActionRef.current === null) {
          updateBrushCursor(undefined, undefined, undefined, resolvePenButtonAction(null));
        }
      });
    }, []);

    // -------------------------
    //  Keyboard Shortcuts & Native Paste (Desktop Fix)
    // -------------------------

    useEffect(() => {
      // Native window paste event handler (vital for Tauri on Linux / WebKitGTK!)
      function onPaste(e: ClipboardEvent) {
        const items = e.clipboardData?.items;
        if (!items) return;
        for (const item of Array.from(items)) {
          if (item.type.startsWith("image/")) {
            e.preventDefault();
            const file = item.getAsFile();
            if (file) handleInsertImageFile(file);
            return;
          }
        }
      }

      function onKeyDown(e: KeyboardEvent) {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.tagName === "INPUT" ||
            target.tagName === "TEXTAREA" ||
            target.tagName === "SELECT" ||
            target.isContentEditable ||
            target.getAttribute("data-keybind-recording") === "true")
        ) {
          return;
        }
        if (document.querySelector('[data-keybind-recording="true"]')) return;

        if (e.code === "Space" && !e.repeat) {
          e.preventDefault();
          spaceDown.current = true;
          updateBrushCursor();
          return;
        }

        const kb = keybindsRef.current.keyboard;
        const hasCustomBackspace = Object.values(kb).some(
          (val) => val.toLowerCase() === "backspace",
        );

        // Undo / Redo (customizable)
        if (matchesKeybind(e, kb.redo)) {
          e.preventDefault();
          performRedo();
          return;
        }
        if (matchesKeybind(e, kb.undo)) {
          e.preventDefault();
          performUndo();
          return;
        }

        // Brush size step (customizable)
        if (matchesKeybind(e, kb.brushDecrease)) {
          e.preventDefault();
          const newSize = Math.max(1, sizeRef.current - 2);
          onBrushSizeChangeRef.current?.(newSize);
          return;
        }
        if (matchesKeybind(e, kb.brushIncrease)) {
          e.preventDefault();
          const newSize = Math.min(64, sizeRef.current + 2);
          onBrushSizeChangeRef.current?.(newSize);
          return;
        }

        // Native & Web Clipboard paste (Ctrl+V / Cmd+V)
        if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === "v" || e.code === "KeyV")) {
          e.preventDefault();

          // 1. Try native desktop clipboard first (wl-paste / xclip via Tauri)
          getNativeClipboardImage()
            .then((dataUrl) => {
              if (dataUrl) {
                loadAndInsertImage(dataUrl);
                return;
              }
              // 2. Fallback to standard web clipboard
              if (navigator.clipboard?.read) {
                navigator.clipboard
                  .read()
                  .then((items) => {
                    for (const item of items) {
                      const imgType = item.types.find((t) => t.startsWith("image/"));
                      if (imgType) {
                        item.getType(imgType).then((blob) => {
                          const file = new File([blob], "pasted.png", { type: imgType });
                          handleInsertImageFile(file);
                        });
                        return;
                      }
                    }
                  })
                  .catch(() => {});
              }
            })
            .catch(() => {});
          return;
        }

        // Delete selection (customizable)
        if (
          matchesKeybind(e, kb.deleteSelection, !hasCustomBackspace) &&
          selection.current.size > 0
        ) {
          e.preventDefault();
          const delStrokes = strokes.current.filter((s) => selection.current.has(s.id));
          const delImages = images.current.filter((i) => selection.current.has(i.id));

          undoStack.current.push({
            type: "delete",
            strokes: delStrokes,
            images: delImages,
          });
          redoStack.current = [];

          strokes.current = strokes.current.filter((s) => !selection.current.has(s.id));
          images.current = images.current.filter((i) => !selection.current.has(i.id));
          selection.current.clear();
          clearOverlay();
          redrawMain();
          persistLocalData();
          return;
        }

        // Tool shortcuts (customizable)
        if (matchesKeybind(e, kb.penTool)) {
          e.preventDefault();
          onToolChangeRef.current?.("pen");
          return;
        }
        if (matchesKeybind(e, kb.selectTool)) {
          e.preventDefault();
          onToolChangeRef.current?.("select");
          return;
        }
        if (matchesKeybind(e, kb.eraserTool)) {
          e.preventDefault();
          onToolChangeRef.current?.("eraser");
        }
      }

      function onKeyUp(e: KeyboardEvent) {
        if (e.code === "Space") {
          spaceDown.current = false;
          updateBrushCursor();
        }
      }

      document.addEventListener("paste", onPaste, true);
      window.addEventListener("keydown", onKeyDown);
      window.addEventListener("keyup", onKeyUp);
      return () => {
        document.removeEventListener("paste", onPaste, true);
        window.removeEventListener("keydown", onKeyDown);
        window.removeEventListener("keyup", onKeyUp);
      };
    }, []);

    // -------------------------
    //  Photoshop-Style Modifier Keys Navigation Wheel Handler
    // -------------------------

    useEffect(() => {
      const el = containerRef.current;
      if (!el) return;

      function onWheel(e: WheelEvent) {
        e.preventDefault();

        // 1. Alt + Shift + Wheel OR Ctrl + Alt + Wheel: Brush Size
        if ((e.altKey && e.shiftKey) || (e.ctrlKey && e.altKey)) {
          const delta = Math.sign(e.deltaY);
          const newSize = Math.max(1, Math.min(64, sizeRef.current - delta * 2));
          onBrushSizeChangeRef.current?.(newSize);
          return;
        }

        // 2. Ctrl + Wheel OR Alt + Wheel: Focal Zoom
        if (e.ctrlKey || e.metaKey || e.altKey) {
          const rect = el!.getBoundingClientRect();
          const mouseX = e.clientX - rect.left;
          const mouseY = e.clientY - rect.top;
          const factor = e.deltaY < 0 ? 1.1 : 0.9;
          const c = cam.current;
          const newZoom = Math.max(0.1, Math.min(c.zoom * factor, 10));

          cam.current = {
            x: mouseX - (mouseX - c.x) * (newZoom / c.zoom),
            y: mouseY - (mouseY - c.y) * (newZoom / c.zoom),
            zoom: newZoom,
          };
          clampCamera();
          scheduleCameraRedraw();
          updateBrushCursor();
          return;
        }

        // 3. Shift + Wheel: Horizontal Pan (Photoshop style)
        if (e.shiftKey) {
          const delta = e.deltaY !== 0 ? e.deltaY : e.deltaX;
          cam.current.x -= delta;
          clampCamera();
          scheduleCameraRedraw();
          return;
        }

        // 4. Normal Wheel: Vertical Pan (Page scrolling in Notebook & canvas)
        cam.current.y -= e.deltaY;
        if (e.deltaX !== 0) {
          cam.current.x -= e.deltaX;
        }
        clampCamera();
        scheduleCameraRedraw();
      }

      function onTouchPrevent(e: TouchEvent) {
        e.preventDefault();
      }

      el.addEventListener("wheel", onWheel, { passive: false });
      el.addEventListener("touchstart", onTouchPrevent, { passive: false });
      el.addEventListener("touchmove", onTouchPrevent, { passive: false });
      return () => {
        el.removeEventListener("wheel", onWheel);
        el.removeEventListener("touchstart", onTouchPrevent);
        el.removeEventListener("touchmove", onTouchPrevent);
      };
    }, []);

    // -------------------------
    //  Drag and Drop Images & Files
    // -------------------------

    function handleDragOver(e: React.DragEvent) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    }

    function handleDrop(e: React.DragEvent) {
      e.preventDefault();
      const file = e.dataTransfer.files[0];
      if (file && file.type.startsWith("image/")) {
        handleInsertImageFile(file);
      }
    }

    return (
      <div
        ref={containerRef}
        className="relative flex-1 overflow-hidden select-none"
        style={{ contain: "strict", touchAction: "none" }}
        onDragOver={handleDragOver}
        onDrop={handleDrop}
      >
        <canvas
          ref={bgRef}
          className="absolute inset-0 pointer-events-none"
        />
        <canvas
          ref={mainRef}
          className="absolute inset-0 pointer-events-none"
        />
        <canvas
          ref={drawRef}
          className="absolute inset-0"
          style={{ touchAction: "none" }}
          onPointerEnter={handlePointerEnter}
          onPointerLeave={handlePointerLeave}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerCancel}
          onContextMenu={(e) => e.preventDefault()}
        />
        <div
          ref={cursorDotRef}
          aria-hidden="true"
          className="pointer-events-none absolute top-0 left-0 rounded-full z-20 flex items-center justify-center"
          style={{ opacity: 0, willChange: "transform, width, height, opacity" }}
        >
          <div
            ref={cursorInnerDotRef}
            className="rounded-full"
            style={{ opacity: 0 }}
          />
        </div>
      </div>
    );
  },
);

Canvas.displayName = "Canvas";
export default Canvas;
