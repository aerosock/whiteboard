import * as pdfjsLib from "pdfjs-dist";
import {
  PDFDocument,
  PDFImage,
  PDFPage,
  LineCapStyle,
  LineJoinStyle,
  degrees,
  popGraphicsState,
  pushGraphicsState,
  rgb,
  setLineJoin,
} from "pdf-lib";
import { LocalBoard, PaperStyle } from "./storage";
import { StrokeData, ImageElement, getAdaptiveStrokeColor } from "../components/Canvas";

// Configure PDF.js worker with standard worker URL
pdfjsLib.GlobalWorkerOptions.workerSrc = `https://unpkg.com/pdfjs-dist@${pdfjsLib.version}/build/pdf.worker.min.mjs`;

const CANVAS_PAGE_W = 800;
const CANVAS_PAGE_H = 1130;
const PDF_A4_W = 595.28;
const PDF_A4_H = 841.89;
const MAX_PDF_DIM = 14400;

export interface BoardExportPackage {
  format: "whiteboard_wnb";
  version: 1;
  board: LocalBoard;
  strokes: StrokeData[];
  images: ImageElement[];
  pageBackgrounds?: Record<number, string>; // pageIndex -> dataUrl (from PDF or imported document)
}

// -------------------------
//  Portable File Export / Import (.wnb)
// -------------------------

export function exportBoardPackage(
  board: LocalBoard,
  strokes: StrokeData[],
  images: ImageElement[],
  pageBackgrounds: Record<number, string> = {},
): void {
  const pkg: BoardExportPackage = {
    format: "whiteboard_wnb",
    version: 1,
    board,
    strokes,
    images,
    pageBackgrounds,
  };

  const json = JSON.stringify(pkg, null, 2);
  const blob = new Blob([json], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const filename = `${board.title.toLowerCase().replace(/[^a-z0-9_-]/g, "_")}.wnb`;
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

export async function importBoardPackage(
  file: File,
): Promise<{
  board: LocalBoard;
  strokes: StrokeData[];
  images: ImageElement[];
  pageBackgrounds: Record<number, string>;
}> {
  const text = await file.text();
  const data = JSON.parse(text) as BoardExportPackage;

  if (data.format !== "whiteboard_wnb" && !data.board) {
    throw new Error("Invalid whiteboard file format");
  }

  // Generate a new fresh ID so importing doesn't accidentally overwrite an existing board with same ID
  const newId = "b_" + Math.random().toString(36).slice(2, 10);
  const board: LocalBoard = {
    ...data.board,
    id: newId,
    title: data.board.title || file.name.replace(/\.[^/.]+$/, ""),
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };

  return {
    board,
    strokes: data.strokes || [],
    images: data.images || [],
    pageBackgrounds: data.pageBackgrounds || {},
  };
}

// -------------------------
//  PDF Document Import to Notebook
// -------------------------

export async function loadPdfPagesAsImages(
  file: File,
  onProgress?: (current: number, total: number) => void,
): Promise<{ pageImages: string[]; pageCount: number; pdfBytes: ArrayBuffer }> {
  const rawBuffer = await file.arrayBuffer();
  // Pass an independent copy to PDF.js because its worker transfers/detaches the ArrayBuffer
  const workerData = new Uint8Array(rawBuffer.slice(0));
  const loadingTask = pdfjsLib.getDocument({ data: workerData });
  const pdf = await loadingTask.promise;
  const numPages = pdf.numPages;
  const pageImages: string[] = [];

  // Render each PDF page to image for fast canvas background rendering
  for (let i = 1; i <= numPages; i++) {
    onProgress?.(i, numPages);
    const page = await pdf.getPage(i);

    // Render at 2x scale for high DPI sharpness on screen
    const viewport = page.getViewport({ scale: 2.0 });
    const canvas = document.createElement("canvas");
    canvas.width = viewport.width;
    canvas.height = viewport.height;
    const ctx = canvas.getContext("2d")!;

    await (page.render({
      canvasContext: ctx,
      viewport,
      canvas,
    }) as any).promise;

    const dataUrl = canvas.toDataURL("image/png");
    pageImages.push(dataUrl);
  }

  return {
    pageImages,
    pageCount: numPages,
    pdfBytes: rawBuffer,
  };
}

// -------------------------
//  Vector PDF Export
// -------------------------

function parseCssColorToPdf(cssColor: string): {
  color: ReturnType<typeof rgb>;
  opacity: number;
} {
  const trimmed = cssColor.trim();
  if (trimmed.startsWith("#")) {
    let hex = trimmed.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      hex = hex
        .split("")
        .map((c) => c + c)
        .join("");
    }
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length >= 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    if (!Number.isNaN(r) && !Number.isNaN(g) && !Number.isNaN(b)) {
      return {
        color: rgb(r / 255, g / 255, b / 255),
        opacity: Number.isNaN(a) ? 1 : Math.max(0, Math.min(1, a)),
      };
    }
  }

  const rgbaMatch = trimmed.match(
    /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i,
  );
  if (rgbaMatch) {
    const r = Math.max(0, Math.min(255, Number(rgbaMatch[1])));
    const g = Math.max(0, Math.min(255, Number(rgbaMatch[2])));
    const b = Math.max(0, Math.min(255, Number(rgbaMatch[3])));
    const a = rgbaMatch[4] !== undefined ? Number(rgbaMatch[4]) : 1;
    return {
      color: rgb(r / 255, g / 255, b / 255),
      opacity: Number.isFinite(a) ? Math.max(0, Math.min(1, a)) : 1,
    };
  }

  return { color: rgb(0.09, 0.09, 0.09), opacity: 1 };
}

function dataUrlToUint8Array(dataUrl: string): { mime: string; bytes: Uint8Array } {
  const commaIdx = dataUrl.indexOf(",");
  if (commaIdx === -1) {
    throw new Error("Invalid data URL");
  }
  const header = dataUrl.slice(0, commaIdx);
  const body = dataUrl.slice(commaIdx + 1);
  const mimeMatch = header.match(/data:([^;]+)/i);
  const mime = (mimeMatch?.[1] || "image/png").toLowerCase();

  if (header.includes(";base64")) {
    const binary = atob(body);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return { mime, bytes };
  }

  const decoded = decodeURIComponent(body);
  const bytes = new Uint8Array(decoded.length);
  for (let i = 0; i < decoded.length; i++) {
    bytes[i] = decoded.charCodeAt(i);
  }
  return { mime, bytes };
}

async function convertDataUrlToPngDataUrl(dataUrl: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = img.naturalWidth || img.width || 1;
      canvas.height = img.naturalHeight || img.height || 1;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("Canvas context unavailable for image conversion"));
        return;
      }
      ctx.drawImage(img, 0, 0);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => reject(new Error("Failed to decode embedded image"));
    img.src = dataUrl;
  });
}

async function embedImageFromDataUrl(
  pdfDoc: PDFDocument,
  dataUrl: string,
  cache: Map<string, PDFImage>,
): Promise<PDFImage> {
  const cached = cache.get(dataUrl);
  if (cached) return cached;

  let embedded: PDFImage;
  const { mime, bytes } = dataUrlToUint8Array(dataUrl);
  if (mime === "image/png") {
    embedded = await pdfDoc.embedPng(bytes);
  } else if (mime === "image/jpeg" || mime === "image/jpg") {
    embedded = await pdfDoc.embedJpg(bytes);
  } else {
    const pngDataUrl = await convertDataUrlToPngDataUrl(dataUrl);
    const png = dataUrlToUint8Array(pngDataUrl);
    embedded = await pdfDoc.embedPng(png.bytes);
  }

  cache.set(dataUrl, embedded);
  return embedded;
}

function fmtNum(n: number): string {
  return Number.isFinite(n) ? n.toFixed(2) : "0";
}

/**
 * Build the exact C1-continuous midpoint quadratic Bézier SVG path matching Canvas.tsx.
 */
function buildScaledStrokeSvgPath(
  points: number[][],
  originX: number,
  originY: number,
  scaleX: number,
  scaleY: number,
): string | null {
  if (points.length < 2) return null;

  const tx = (x: number) => fmtNum((x - originX) * scaleX);
  const ty = (y: number) => fmtNum((y - originY) * scaleY);

  const parts: string[] = [`M ${tx(points[0][0])} ${ty(points[0][1])}`];
  if (points.length === 2) {
    parts.push(`L ${tx(points[1][0])} ${ty(points[1][1])}`);
    return parts.join(" ");
  }

  for (let i = 1; i < points.length - 1; i++) {
    const p0 = points[i];
    const p1 = points[i + 1];
    const midX = (p0[0] + p1[0]) / 2;
    const midY = (p0[1] + p1[1]) / 2;
    parts.push(`Q ${tx(p0[0])} ${ty(p0[1])} ${tx(midX)} ${ty(midY)}`);
  }

  const last = points[points.length - 1];
  parts.push(`L ${tx(last[0])} ${ty(last[1])}`);
  return parts.join(" ");
}

interface PageBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

function normalizeRotation(angle: number): 0 | 90 | 180 | 270 {
  const norm = ((angle % 360) + 360) % 360;
  if (norm === 90 || norm === 180 || norm === 270) return norm;
  return 0;
}

function visualToPdfPoint(
  vx: number,
  vy: number,
  box: PageBox,
  angle: 0 | 90 | 180 | 270,
): { x: number; y: number } {
  switch (angle) {
    case 90:
      return { x: box.x + vy, y: box.y + vx };
    case 180:
      return { x: box.x + box.width - vx, y: box.y + vy };
    case 270:
      return { x: box.x + box.width - vy, y: box.y + box.height - vx };
    default:
      return { x: box.x + vx, y: box.y + box.height - vy };
  }
}

function svgAnchorForBox(box: PageBox, angle: 0 | 90 | 180 | 270): { x: number; y: number } {
  switch (angle) {
    case 90:
      return { x: box.x, y: box.y };
    case 180:
      return { x: box.x + box.width, y: box.y };
    case 270:
      return { x: box.x + box.width, y: box.y + box.height };
    default:
      return { x: box.x, y: box.y + box.height };
  }
}

function drawNotebookPaperRuling(
  page: PDFPage,
  style: PaperStyle,
  pageW: number,
  pageH: number,
): void {
  if (style === "blank") return;

  const scaleX = pageW / CANVAS_PAGE_W;
  const scaleY = pageH / CANVAS_PAGE_H;
  const lineCol = rgb(0.58, 0.64, 0.72);
  const gridCol = rgb(0.8, 0.84, 0.88);
  const marginRed = rgb(0.94, 0.27, 0.27);

  if (style === "lined") {
    const topMargin = 40;
    const rowHeight = 30;
    for (let r = 0; r <= 35; r++) {
      const y = pageH - (topMargin + r * rowHeight) * scaleY;
      page.drawLine({
        start: { x: 0, y },
        end: { x: pageW, y },
        thickness: 0.75 * scaleY,
        color: lineCol,
        opacity: 0.65,
      });
    }
    const marginX = 72 * scaleX;
    page.drawLine({
      start: { x: marginX, y: 0 },
      end: { x: marginX, y: pageH },
      thickness: 1.1 * scaleX,
      color: marginRed,
      opacity: 0.75,
    });
  } else if (style === "grid") {
    const step = 25;
    const topMargin = 15;
    for (let r = 0; r <= 44; r++) {
      const y = pageH - (topMargin + r * step) * scaleY;
      page.drawLine({
        start: { x: 0, y },
        end: { x: pageW, y },
        thickness: 0.7 * scaleY,
        color: gridCol,
        opacity: 0.8,
      });
    }
    for (let c = 0; c <= 32; c++) {
      const x = c * step * scaleX;
      page.drawLine({
        start: { x, y: pageH - (topMargin + 44 * step) * scaleY },
        end: { x, y: pageH - topMargin * scaleY },
        thickness: 0.7 * scaleX,
        color: gridCol,
        opacity: 0.8,
      });
    }
  } else if (style === "dots") {
    const step = 25;
    const topMargin = 15;
    const radius = 0.75 * ((scaleX + scaleY) / 2);
    for (let r = 0; r <= 44; r++) {
      const y = pageH - (topMargin + r * step) * scaleY;
      for (let c = 1; c < 32; c++) {
        const x = c * step * scaleX;
        page.drawCircle({
          x,
          y,
          size: radius,
          color: lineCol,
          opacity: 0.75,
        });
      }
    }
  }
}

async function drawElementsOnPage(
  pdfDoc: PDFDocument,
  page: PDFPage,
  pageStrokes: StrokeData[],
  pageImages: ImageElement[],
  originX: number,
  originY: number,
  canvasSpanW: number,
  canvasSpanH: number,
  imageCache: Map<string, PDFImage>,
  hasDocumentBg: boolean,
): Promise<void> {
  const box = page.getCropBox() || page.getMediaBox();
  const angle = normalizeRotation(page.getRotation().angle);
  const visW = angle === 90 || angle === 270 ? box.height : box.width;
  const visH = angle === 90 || angle === 270 ? box.width : box.height;
  const scaleX = visW / canvasSpanW;
  const scaleY = visH / canvasSpanH;
  const strokeScale = (scaleX + scaleY) / 2;

  // Draw pasted/imported images beneath ink (supporting arbitrary image rotation)
  for (const img of pageImages) {
    try {
      const embedded = await embedImageFromDataUrl(pdfDoc, img.src, imageCache);
      const vw = img.width * scaleX;
      const vh = img.height * scaleY;
      const rotRad = img.rotation || 0;
      const vcx = (img.x + img.width / 2 - originX) * scaleX;
      const vcy = (img.y + img.height / 2 - originY) * scaleY;
      const cosR = Math.cos(rotRad);
      const sinR = Math.sin(rotRad);
      const blVx = vcx + (-vw / 2) * cosR - (vh / 2) * sinR;
      const blVy = vcy + (-vw / 2) * sinR + (vh / 2) * cosR;
      const anchor = visualToPdfPoint(blVx, blVy, box, angle);
      page.drawImage(embedded, {
        x: anchor.x,
        y: anchor.y,
        width: vw,
        height: vh,
        rotate: degrees(angle - (rotRad * 180) / Math.PI),
      });
    } catch (err) {
      console.warn("Skipping unembeddable image during PDF export:", err);
    }
  }

  if (pageStrokes.length === 0) return;

  const svgAnchor = svgAnchorForBox(box, angle);

  // Set round line joins across all stroked SVG paths in this batch
  page.pushOperators(pushGraphicsState(), setLineJoin(LineJoinStyle.Round));

  for (const stroke of pageStrokes) {
    const pts = stroke.points;
    if (!pts || pts.length === 0) continue;

    // Document/PDF pages preserve raw chosen ink colors; standard dark-mode boards adapt to light paper
    const exportCssColor = hasDocumentBg ? stroke.color : getAdaptiveStrokeColor(stroke.color, "light");
    const { color: pdfColor, opacity } = parseCssColorToPdf(exportCssColor);
    const widthPts = Math.max(0.25, stroke.size * strokeScale);

    if (
      pts.length === 1 ||
      (pts.length === 2 &&
        (pts[1][0] - pts[0][0]) ** 2 + (pts[1][1] - pts[0][1]) ** 2 < 0.0025)
    ) {
      const vx = (pts[0][0] - originX) * scaleX;
      const vy = (pts[0][1] - originY) * scaleY;
      const center = visualToPdfPoint(vx, vy, box, angle);
      page.drawCircle({
        x: center.x,
        y: center.y,
        size: widthPts / 2,
        color: pdfColor,
        opacity,
      });
      continue;
    }

    const svgPath = buildScaledStrokeSvgPath(pts, originX, originY, scaleX, scaleY);
    if (!svgPath) continue;

    page.drawSvgPath(svgPath, {
      x: svgAnchor.x,
      y: svgAnchor.y,
      rotate: degrees(angle),
      borderColor: pdfColor,
      borderWidth: widthPts,
      borderLineCap: LineCapStyle.Round,
      borderOpacity: opacity,
    });
  }

  page.pushOperators(popGraphicsState());
}

/**
 * Export a board (Notebook or Infinite) into a vector-ink PDF document.
 * If originalPdfBytes are present (saved on PDF import), strokes and images are overlaid
 * directly onto copied pages from the original vector PDF. Otherwise falls back cleanly to
 * pageBackgrounds images (for previously imported PDFs) or crisp vector A4 sheets.
 */
export async function exportBoardAsPdf(
  board: LocalBoard,
  strokes: StrokeData[],
  images: ImageElement[],
  pageBackgrounds: Record<number, string> = {},
  originalPdfBytes?: ArrayBuffer | null,
): Promise<Uint8Array> {
  const outPdf = await PDFDocument.create();
  const imageCache = new Map<string, PDFImage>();

  if (board.mode === "notebook") {
    let srcPdf: PDFDocument | null = null;
    if (originalPdfBytes && originalPdfBytes.byteLength > 0) {
      try {
        srcPdf = await PDFDocument.load(originalPdfBytes, { ignoreEncryption: true });
      } catch (err) {
        console.warn("Could not load cached original PDF; falling back to rendered page backgrounds:", err);
        srcPdf = null;
      }
    }

    const totalPages = Math.max(1, board.pageCount || 1);
    const pageMap = board.pdfPageMap;

    for (let p = 1; p <= totalPages; p++) {
      const pageStrokes = strokes.filter((s) => (s.page || 1) === p);
      const pageImages = images.filter((i) => (i.page || 1) === p);

      let srcIndex: number | null = null;
      if (pageMap && p in pageMap) {
        srcIndex = pageMap[p];
      } else if (srcPdf && p - 1 < srcPdf.getPageCount()) {
        srcIndex = p - 1;
      }

      if (srcPdf && srcIndex !== null && srcIndex >= 0 && srcIndex < srcPdf.getPageCount()) {
        const [copiedPage] = await outPdf.copyPages(srcPdf, [srcIndex]);
        const page = outPdf.addPage(copiedPage);
        await drawElementsOnPage(
          outPdf,
          page,
          pageStrokes,
          pageImages,
          0,
          0,
          CANVAS_PAGE_W,
          CANVAS_PAGE_H,
          imageCache,
          true,
        );
        continue;
      }

      const bgUrl = pageBackgrounds[p] || board.pageBackgrounds?.[p];
      if (bgUrl) {
        try {
          const bgImg = await embedImageFromDataUrl(outPdf, bgUrl, imageCache);
          const aspectH = bgImg.width > 0 ? (PDF_A4_W * bgImg.height) / bgImg.width : PDF_A4_H;
          const pageW = PDF_A4_W;
          const pageH = Math.max(100, Math.min(MAX_PDF_DIM, aspectH));
          const page = outPdf.addPage([pageW, pageH]);
          page.drawImage(bgImg, { x: 0, y: 0, width: pageW, height: pageH });
          await drawElementsOnPage(
            outPdf,
            page,
            pageStrokes,
            pageImages,
            0,
            0,
            CANVAS_PAGE_W,
            CANVAS_PAGE_H,
            imageCache,
            true,
          );
          continue;
        } catch (err) {
          console.warn(`Failed to embed background for page ${p}, falling back to blank sheet:`, err);
        }
      }

      const page = outPdf.addPage([PDF_A4_W, PDF_A4_H]);
      drawNotebookPaperRuling(page, board.paperStyle, PDF_A4_W, PDF_A4_H);
      await drawElementsOnPage(
        outPdf,
        page,
        pageStrokes,
        pageImages,
        0,
        0,
        CANVAS_PAGE_W,
        CANVAS_PAGE_H,
        imageCache,
        false,
      );
    }

    return outPdf.save();
  }

  // Infinite canvas mode: fit bounding box of all strokes and images onto one clean page
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const s of strokes) {
    const pad = Math.max(4, s.size);
    for (const pt of s.points) {
      if (pt[0] - pad < minX) minX = pt[0] - pad;
      if (pt[1] - pad < minY) minY = pt[1] - pad;
      if (pt[0] + pad > maxX) maxX = pt[0] + pad;
      if (pt[1] + pad > maxY) maxY = pt[1] + pad;
    }
  }
  for (const im of images) {
    if (im.x < minX) minX = im.x;
    if (im.y < minY) minY = im.y;
    if (im.x + im.width > maxX) maxX = im.x + im.width;
    if (im.y + im.height > maxY) maxY = im.y + im.height;
  }

  let originX = 0;
  let originY = 0;
  let spanW = CANVAS_PAGE_W;
  let spanH = CANVAS_PAGE_H;
  if (minX !== Infinity) {
    const margin = 40;
    originX = minX - margin;
    originY = minY - margin;
    spanW = Math.max(200, maxX - minX + margin * 2);
    spanH = Math.max(200, maxY - minY + margin * 2);
  }

  const baseScale = PDF_A4_W / CANVAS_PAGE_W;
  let pageW = spanW * baseScale;
  let pageH = spanH * baseScale;
  if (pageW > MAX_PDF_DIM || pageH > MAX_PDF_DIM) {
    const clampFactor = MAX_PDF_DIM / Math.max(pageW, pageH);
    pageW *= clampFactor;
    pageH *= clampFactor;
  }

  const page = outPdf.addPage([pageW, pageH]);
  await drawElementsOnPage(outPdf, page, strokes, images, originX, originY, spanW, spanH, imageCache, false);
  return outPdf.save();
}

export async function downloadBoardAsPdf(
  board: LocalBoard,
  strokes: StrokeData[],
  images: ImageElement[],
  pageBackgrounds: Record<number, string> = {},
  originalPdfBytes?: ArrayBuffer | null,
): Promise<void> {
  const bytes = await exportBoardAsPdf(board, strokes, images, pageBackgrounds, originalPdfBytes);
  const blob = new Blob([bytes as unknown as BlobPart], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeBase = (board.title || "whiteboard").toLowerCase().replace(/[^a-z0-9_-]/g, "_");
  a.href = url;
  a.download = `${safeBase}.pdf`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
