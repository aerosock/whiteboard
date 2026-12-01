export type RecognizedShapeKind = "line" | "circle" | "ellipse" | "triangle" | "rectangle";

export type ShapeMeta =
  | { kind: "line"; x1: number; y1: number; x2: number; y2: number }
  | { kind: "circle"; cx: number; cy: number; r: number; startAngle: number; ccw: boolean }
  | {
      kind: "ellipse";
      cx: number;
      cy: number;
      rx: number;
      ry: number;
      angle: number;
      startAngle: number;
      ccw: boolean;
    }
  | {
      kind: "polygon";
      cx: number;
      cy: number;
      vertices: [number, number][];
      startFraction: number;
      ccw: boolean;
    };

export interface ShapeMatch {
  kind: RecognizedShapeKind;
  idealPoints: number[][];
  confidence: number;
  meta: ShapeMeta;
}

function clamp(v: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, v));
}

function dist2D(ax: number, ay: number, bx: number, by: number): number {
  return Math.hypot(bx - ax, by - ay);
}

export function pathLength(points: number[][]): number {
  let len = 0;
  for (let i = 1; i < points.length; i++) {
    len += dist2D(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]);
  }
  return len;
}

export function computeBBox(points: number[][]) {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const p of points) {
    if (p[0] < minX) minX = p[0];
    if (p[1] < minY) minY = p[1];
    if (p[0] > maxX) maxX = p[0];
    if (p[1] > maxY) maxY = p[1];
  }
  const w = maxX - minX;
  const h = maxY - minY;
  return { minX, minY, maxX, maxY, w, h, diag: Math.hypot(w, h) };
}

export function pointToSegmentDist(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const dx = bx - ax;
  const dy = by - ay;
  const lenSq = dx * dx + dy * dy;
  if (lenSq < 1e-9) return Math.hypot(px - ax, py - ay);
  const t = clamp(((px - ax) * dx + (py - ay) * dy) / lenSq, 0, 1);
  return Math.hypot(px - (ax + t * dx), py - (ay + t * dy));
}

export function resampleByCount(points: number[][], count: number): number[][] {
  if (points.length === 0 || count <= 0) return [];
  if (points.length === 1 || count === 1) return [[...points[0]]];

  const cum: number[] = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + dist2D(points[i - 1][0], points[i - 1][1], points[i][0], points[i][1]));
  }
  const total = cum[cum.length - 1];
  if (total < 1e-6) {
    return Array.from({ length: count }, () => [...points[0]]);
  }

  const out: number[][] = [];
  let seg = 0;
  for (let i = 0; i < count; i++) {
    const target = (i / (count - 1)) * total;
    while (seg < cum.length - 2 && cum[seg + 1] < target) seg++;
    const segStart = cum[seg];
    const segLen = Math.max(1e-9, cum[seg + 1] - segStart);
    const t = clamp((target - segStart) / segLen, 0, 1);
    const a = points[seg];
    const b = points[seg + 1];
    const p = (a[2] ?? 0.5) + ((b[2] ?? 0.5) - (a[2] ?? 0.5)) * t;
    out.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, p]);
  }
  return out;
}

export function rdpSimplify(points: number[][], epsilon: number): number[][] {
  if (points.length < 3) return points.map((p) => [...p]);
  let maxDist = -1;
  let maxIdx = 0;
  const first = points[0];
  const last = points[points.length - 1];
  for (let i = 1; i < points.length - 1; i++) {
    const d = pointToSegmentDist(points[i][0], points[i][1], first[0], first[1], last[0], last[1]);
    if (d > maxDist) {
      maxDist = d;
      maxIdx = i;
    }
  }
  if (maxDist > epsilon) {
    const left = rdpSimplify(points.slice(0, maxIdx + 1), epsilon);
    const right = rdpSimplify(points.slice(maxIdx), epsilon);
    return [...left.slice(0, -1), ...right];
  }
  return [[...first], [...last]];
}

export function generateLinePoints(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  count = 24,
  pressure = 0.5,
): number[][] {
  const out: number[][] = [];
  for (let i = 0; i < count; i++) {
    const t = i / (count - 1);
    out.push([x1 + (x2 - x1) * t, y1 + (y2 - y1) * t, pressure]);
  }
  return out;
}

export function generateEllipsePoints(
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  rotAngle: number,
  startAngle: number,
  ccw: boolean,
  count = 64,
  pressure = 0.5,
): number[][] {
  const cosR = Math.cos(rotAngle);
  const sinR = Math.sin(rotAngle);
  const dir = ccw ? 1 : -1;
  const out: number[][] = [];
  for (let i = 0; i <= count; i++) {
    const theta = startAngle + dir * (i / count) * Math.PI * 2;
    const lx = rx * Math.cos(theta);
    const ly = ry * Math.sin(theta);
    out.push([cx + lx * cosR - ly * sinR, cy + lx * sinR + ly * cosR, pressure]);
  }
  return out;
}

function polygonSignedArea(vertices: [number, number][]): number {
  let area = 0;
  for (let i = 0; i < vertices.length; i++) {
    const [x1, y1] = vertices[i];
    const [x2, y2] = vertices[(i + 1) % vertices.length];
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
}

export function generatePolygonPoints(
  vertices: [number, number][],
  startFraction: number,
  ccw: boolean,
  pressure = 0.5,
): number[][] {
  if (vertices.length < 3) return [];
  // Ensure vertex ring order matches user's drawing direction (ccw vs cw)
  const area = polygonSignedArea(vertices);
  const ordered =
    (ccw && area < 0) || (!ccw && area > 0) ? [...vertices].reverse() : [...vertices];

  const n = ordered.length;
  const edgeLens: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < n; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % n];
    const l = dist2D(a[0], a[1], b[0], b[1]);
    edgeLens.push(l);
    totalLen += l;
  }
  if (totalLen < 1e-6) return [];

  const cumStart: number[] = [0];
  for (let i = 0; i < n; i++) cumStart.push(cumStart[i] + edgeLens[i]);

  const sampleAtPerimeter = (s: number): [number, number] => {
    const wrapped = ((s % totalLen) + totalLen) % totalLen;
    for (let i = 0; i < n; i++) {
      if (wrapped <= cumStart[i + 1] || i === n - 1) {
        const t = clamp((wrapped - cumStart[i]) / Math.max(1e-9, edgeLens[i]), 0, 1);
        const a = ordered[i];
        const b = ordered[(i + 1) % n];
        return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      }
    }
    return ordered[0];
  };

  // Build sorted unique perimeter positions starting at startFraction * totalLen
  // Include ~16 samples per edge AND tight corner brackets so midpoint quadratic curves hold crisp corners.
  const startOffset = ((startFraction % 1) + 1) % 1 * totalLen;
  const relPositions: number[] = [0];
  const samplesPerEdge = 16;

  for (let i = 0; i < n; i++) {
    const cornerRel = ((cumStart[i] - startOffset) % totalLen + totalLen) % totalLen;
    const edgeLen = edgeLens[i];
    for (let j = 1; j < samplesPerEdge; j++) {
      const s = ((cumStart[i] + (j / samplesPerEdge) * edgeLen - startOffset) % totalLen + totalLen) % totalLen;
      relPositions.push(s);
    }
    const tight = Math.min(edgeLen * 0.015, 0.35);
    const prevTight = ((cornerRel - tight) % totalLen + totalLen) % totalLen;
    const nextTight = ((cornerRel + tight) % totalLen + totalLen) % totalLen;
    relPositions.push(prevTight, cornerRel, nextTight);
  }

  relPositions.sort((a, b) => a - b);
  const out: number[][] = [];
  for (const r of relPositions) {
    const [x, y] = sampleAtPerimeter(startOffset + r);
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(x - prev[0], y - prev[1]) > 1e-4) {
      out.push([x, y, pressure]);
    }
  }
  if (out.length > 0) {
    out.push([out[0][0], out[0][1], pressure]);
  }
  return out;
}

function projectToPolygonEdge(
  px: number,
  py: number,
  ordered: [number, number][],
  cumStart: number[],
  edgeLens: number[],
  totalLen: number,
): number {
  let bestDist = Infinity;
  let bestFrac = 0;
  const n = ordered.length;
  for (let i = 0; i < n; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % n];
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const lenSq = dx * dx + dy * dy;
    const t = lenSq < 1e-9 ? 0 : clamp(((px - a[0]) * dx + (py - a[1]) * dy) / lenSq, 0, 1);
    const qx = a[0] + t * dx;
    const qy = a[1] + t * dy;
    const d = Math.hypot(px - qx, py - qy);
    if (d < bestDist) {
      bestDist = d;
      bestFrac = (cumStart[i] + t * edgeLens[i]) / totalLen;
    }
  }
  return bestFrac;
}

function normalizeAngleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= Math.PI * 2;
  while (d < -Math.PI) d += Math.PI * 2;
  return d;
}

function evaluatePolygonFit(
  closedPts: number[][],
  diag: number,
  ccw: boolean,
): { kind: "triangle" | "rectangle"; vertices: [number, number][]; err: number; startFraction: number } | null {
  const nPts = closedPts.length;
  if (nPts < 6) return null;

  // Compute centroid to find farthest vertex as seam start (avoids false corner at start/end midpoint)
  let cx = 0;
  let cy = 0;
  for (const p of closedPts) {
    cx += p[0];
    cy += p[1];
  }
  cx /= nPts;
  cy /= nPts;

  let farIdx = 0;
  let maxR2 = -1;
  for (let i = 0; i < nPts; i++) {
    const dx = closedPts[i][0] - cx;
    const dy = closedPts[i][1] - cy;
    const r2 = dx * dx + dy * dy;
    if (r2 > maxR2) {
      maxR2 = r2;
      farIdx = i;
    }
  }

  const rotated = [...closedPts.slice(farIdx), ...closedPts.slice(0, farIdx), closedPts[farIdx]];
  const epsList = [diag * 0.075, diag * 0.06, diag * 0.095, diag * 0.115];

  let chosenVerts: [number, number][] | null = null;
  for (const eps of epsList) {
    const simp = rdpSimplify(rotated, eps);
    const verts: [number, number][] = simp.map((p) => [p[0], p[1]]);
    if (
      verts.length >= 2 &&
      dist2D(verts[0][0], verts[0][1], verts[verts.length - 1][0], verts[verts.length - 1][1]) < diag * 0.14
    ) {
      verts.pop();
    }
    // Remove collinear vertices
    const filtered: [number, number][] = [];
    for (let i = 0; i < verts.length; i++) {
      const prev = verts[(i - 1 + verts.length) % verts.length];
      const curr = verts[i];
      const next = verts[(i + 1) % verts.length];
      const v1x = curr[0] - prev[0];
      const v1y = curr[1] - prev[1];
      const v2x = next[0] - curr[0];
      const v2y = next[1] - curr[1];
      const l1 = Math.hypot(v1x, v1y);
      const l2 = Math.hypot(v2x, v2y);
      if (l1 < diag * 0.06 || l2 < diag * 0.06) continue;
      const cosA = clamp((v1x * v2x + v1y * v2y) / (l1 * l2), -1, 1);
      if (cosA > 0.965) continue; // nearly 180 deg straight edge
      filtered.push(curr);
    }
    if (filtered.length === 3 || filtered.length === 4) {
      chosenVerts = filtered;
      break;
    }
  }

  if (!chosenVerts) return null;

  let finalKind: "triangle" | "rectangle" = chosenVerts.length === 3 ? "triangle" : "rectangle";
  let finalVerts = chosenVerts;

  if (finalKind === "rectangle") {
    // Verify interior angles are reasonably rectangular (~62..118 deg)
    let longestLen = -1;
    let rectAngle = 0;
    for (let i = 0; i < 4; i++) {
      const prev = chosenVerts[(i + 3) % 4];
      const curr = chosenVerts[i];
      const next = chosenVerts[(i + 1) % 4];
      const ax = prev[0] - curr[0];
      const ay = prev[1] - curr[1];
      const bx = next[0] - curr[0];
      const by = next[1] - curr[1];
      const la = Math.hypot(ax, ay);
      const lb = Math.hypot(bx, by);
      if (la < 1e-4 || lb < 1e-4) return null;
      const cosT = clamp((ax * bx + ay * by) / (la * lb), -1, 1);
      const deg = (Math.acos(cosT) * 180) / Math.PI;
      if (deg < 58 || deg > 122) return null;

      if (lb > longestLen) {
        longestLen = lb;
        rectAngle = Math.atan2(by, bx);
      }
    }

    // Snap near-axis-aligned rectangles cleanly to 0 / 90 deg
    const snapped90 = Math.round(rectAngle / (Math.PI / 2)) * (Math.PI / 2);
    if (Math.abs(normalizeAngleDiff(rectAngle, snapped90)) <= (8 * Math.PI) / 180) {
      rectAngle = snapped90;
    }

    const cosR = Math.cos(-rectAngle);
    const sinR = Math.sin(-rectAngle);
    let minU = Infinity;
    let minV = Infinity;
    let maxU = -Infinity;
    let maxV = -Infinity;
    for (const p of closedPts) {
      const dx = p[0] - cx;
      const dy = p[1] - cy;
      const u = dx * cosR - dy * sinR;
      const v = dx * sinR + dy * cosR;
      if (u < minU) minU = u;
      if (u > maxU) maxU = u;
      if (v < minV) minV = v;
      if (v > maxV) maxV = v;
    }

    let w = maxU - minU;
    let h = maxV - minV;
    const midU = (minU + maxU) / 2;
    const midV = (minV + maxV) / 2;
    // Snap near-squares to exact 1:1
    if (Math.min(w, h) / Math.max(w, h) >= 0.86) {
      const side = (w + h) / 2;
      w = side;
      h = side;
    }

    const fCos = Math.cos(rectAngle);
    const fSin = Math.sin(rectAngle);
    const toWorld = (u: number, v: number): [number, number] => [
      cx + u * fCos - v * fSin,
      cy + u * fSin + v * fCos,
    ];
    finalVerts = [
      toWorld(midU - w / 2, midV - h / 2),
      toWorld(midU + w / 2, midV - h / 2),
      toWorld(midU + w / 2, midV + h / 2),
      toWorld(midU - w / 2, midV + h / 2),
    ];
  }

  // Order finalVerts to match user winding direction and compute RMS edge distance
  const area = polygonSignedArea(finalVerts);
  const ordered =
    (ccw && area < 0) || (!ccw && area > 0) ? [...finalVerts].reverse() : [...finalVerts];

  let sqErrSum = 0;
  const edgeLens: number[] = [];
  let totalLen = 0;
  const cumStart: number[] = [0];
  for (let i = 0; i < ordered.length; i++) {
    const a = ordered[i];
    const b = ordered[(i + 1) % ordered.length];
    const l = dist2D(a[0], a[1], b[0], b[1]);
    edgeLens.push(l);
    totalLen += l;
    cumStart.push(totalLen);
  }
  if (totalLen < 1e-6) return null;

  for (const p of closedPts) {
    let minD = Infinity;
    for (let i = 0; i < ordered.length; i++) {
      const a = ordered[i];
      const b = ordered[(i + 1) % ordered.length];
      const d = pointToSegmentDist(p[0], p[1], a[0], a[1], b[0], b[1]);
      if (d < minD) minD = d;
    }
    sqErrSum += minD * minD;
  }

  const rmsErr = Math.sqrt(sqErrSum / closedPts.length) / Math.max(1e-6, diag);
  const startFraction = projectToPolygonEdge(
    closedPts[0][0],
    closedPts[0][1],
    ordered,
    cumStart,
    edgeLens,
    totalLen,
  );

  return { kind: finalKind, vertices: ordered, err: rmsErr, startFraction };
}

export function recognizeShape(
  points: number[][],
  options: { zoom: number; size: number; mode: "passive" | "hold" },
): ShapeMatch | null {
  if (points.length < 4) return null;

  const { mode, zoom, size } = options;
  const arcLen = pathLength(points);
  if (arcLen < 1e-3) return null;

  const bbox = computeBBox(points);
  const diag = bbox.diag;
  if (diag < 1e-3) return null;

  const first = points[0];
  const last = points[points.length - 1];
  const chord = dist2D(first[0], first[1], last[0], last[1]);

  // 1. Line detection
  const minLineChord =
    mode === "passive" ? Math.max(42 / zoom, size * 3) : Math.max(16 / zoom, size * 1.5);
  if (chord >= minLineChord) {
    const straightness = chord / arcLen;
    let maxDev = 0;
    for (let i = 1; i < points.length - 1; i++) {
      const d = pointToSegmentDist(points[i][0], points[i][1], first[0], first[1], last[0], last[1]);
      if (d > maxDev) maxDev = d;
    }
    const maxDevRatio = maxDev / chord;
    const minStraight = mode === "passive" ? 0.945 : 0.9;
    const maxAllowedDev = mode === "passive" ? 0.065 : 0.11;

    if (straightness >= minStraight && maxDevRatio <= maxAllowedDev) {
      let x2 = last[0];
      let y2 = last[1];
      const angleDeg = (Math.atan2(y2 - first[1], x2 - first[0]) * 180) / Math.PI;
      const snapTol = mode === "hold" ? 6 : 3.5;
      const nearestAxis = Math.round(angleDeg / 90) * 90;
      if (Math.abs(angleDeg - nearestAxis) <= snapTol) {
        const rad = (nearestAxis * Math.PI) / 180;
        x2 = first[0] + chord * Math.cos(rad);
        y2 = first[1] + chord * Math.sin(rad);
      }
      const avgP = first[2] ?? 0.5;
      const conf = clamp((straightness - minStraight) / (1 - minStraight), 0.5, 1);
      return {
        kind: "line",
        idealPoints: generateLinePoints(first[0], first[1], x2, y2, 24, avgP),
        confidence: conf,
        meta: { kind: "line", x1: first[0], y1: first[1], x2, y2 },
      };
    }
  }

  // 2. Closed-shape detection
  const minClosedDiag =
    mode === "passive" ? Math.max(36 / zoom, size * 2.5) : Math.max(16 / zoom, size * 1.5);
  if (diag < minClosedDiag) return null;

  const closeDist = chord;
  const maxCloseGap = Math.max(diag * (mode === "hold" ? 0.35 : 0.24), size * 2.5);
  if (closeDist > maxCloseGap || arcLen < diag * 2.1) return null;

  const resampled = resampleByCount(points, 64);
  let cx = 0;
  let cy = 0;
  for (const p of resampled) {
    cx += p[0];
    cy += p[1];
  }
  cx /= resampled.length;
  cy /= resampled.length;

  let totalAngle = 0;
  for (let i = 1; i < resampled.length; i++) {
    const a1 = Math.atan2(resampled[i - 1][1] - cy, resampled[i - 1][0] - cx);
    const a2 = Math.atan2(resampled[i][1] - cy, resampled[i][0] - cx);
    totalAngle += normalizeAngleDiff(a2, a1);
  }
  const absAngle = Math.abs(totalAngle);
  if (absAngle < Math.PI * 1.5 || absAngle > Math.PI * 2.6) return null;
  const ccw = totalAngle > 0;

  // Candidate A: Circle / Ellipse via PCA covariance
  let covXX = 0;
  let covYY = 0;
  let covXY = 0;
  for (const p of resampled) {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    covXX += dx * dx;
    covYY += dy * dy;
    covXY += dx * dy;
  }
  covXX /= resampled.length;
  covYY /= resampled.length;
  covXY /= resampled.length;

  const theta = 0.5 * Math.atan2(2 * covXY, covXX - covYY);
  const cosT = Math.cos(-theta);
  const sinT = Math.sin(-theta);

  let u2Sum = 0;
  let v2Sum = 0;
  const localUV: [number, number][] = [];
  for (const p of resampled) {
    const dx = p[0] - cx;
    const dy = p[1] - cy;
    const u = dx * cosT - dy * sinT;
    const v = dx * sinT + dy * cosT;
    localUV.push([u, v]);
    u2Sum += u * u;
    v2Sum += v * v;
  }

  let rx = Math.sqrt((2 * u2Sum) / resampled.length);
  let ry = Math.sqrt((2 * v2Sum) / resampled.length);
  let ellipseMatch: {
    kind: "circle" | "ellipse";
    err: number;
    idealPoints: number[][];
    meta: ShapeMeta;
  } | null = null;

  if (rx > 1e-3 && ry > 1e-3) {
    let radSq = 0;
    for (const [u, v] of localUV) {
      const normR = Math.hypot(u / rx, v / ry);
      const diff = normR - 1;
      radSq += diff * diff;
    }
    const radialErr = Math.sqrt(radSq / resampled.length);
    const maxRadialErr = mode === "hold" ? 0.2 : 0.13;

    if (radialErr <= maxRadialErr) {
      const aspect = Math.min(rx, ry) / Math.max(rx, ry);
      const isCircle = aspect >= 0.84;
      const startAngle = Math.atan2(localUV[0][1] / ry, localUV[0][0] / rx);
      const avgP = first[2] ?? 0.5;

      if (isCircle) {
        const r = (rx + ry) / 2;
        ellipseMatch = {
          kind: "circle",
          err: radialErr,
          idealPoints: generateEllipsePoints(cx, cy, r, r, theta, startAngle, ccw, 64, avgP),
          meta: { kind: "circle", cx, cy, r, startAngle, ccw },
        };
      } else {
        ellipseMatch = {
          kind: "ellipse",
          err: radialErr,
          idealPoints: generateEllipsePoints(cx, cy, rx, ry, theta, startAngle, ccw, 64, avgP),
          meta: { kind: "ellipse", cx, cy, rx, ry, angle: theta, startAngle, ccw },
        };
      }
    }
  }

  // Candidate B: Triangle / Rectangle
  const polyFit = evaluatePolygonFit(resampled, diag, ccw);
  const maxPolyErr = mode === "hold" ? 0.085 : 0.055;
  const polyValid = polyFit && polyFit.err <= maxPolyErr ? polyFit : null;

  if (polyValid && (!ellipseMatch || polyValid.err * 1.6 < ellipseMatch.err)) {
    const avgP = first[2] ?? 0.5;
    let pCx = 0;
    let pCy = 0;
    for (const [vx, vy] of polyValid.vertices) {
      pCx += vx;
      pCy += vy;
    }
    pCx /= polyValid.vertices.length;
    pCy /= polyValid.vertices.length;

    return {
      kind: polyValid.kind,
      idealPoints: generatePolygonPoints(polyValid.vertices, polyValid.startFraction, ccw, avgP),
      confidence: clamp(1 - polyValid.err / maxPolyErr, 0.5, 1),
      meta: {
        kind: "polygon",
        cx: pCx,
        cy: pCy,
        vertices: polyValid.vertices,
        startFraction: polyValid.startFraction,
        ccw,
      },
    };
  }

  if (ellipseMatch) {
    const maxErr = mode === "hold" ? 0.2 : 0.13;
    return {
      kind: ellipseMatch.kind,
      idealPoints: ellipseMatch.idealPoints,
      confidence: clamp(1 - ellipseMatch.err / maxErr, 0.5, 1),
      meta: ellipseMatch.meta,
    };
  }

  return null;
}

export function regularizeStrokePoints(
  rawPoints: number[][],
  match: ShapeMatch,
  strength: number,
): number[][] {
  const s = clamp(strength, 0, 1);
  if (s <= 0) return rawPoints;
  if (s >= 0.99) return match.idealPoints.map((p) => [...p]);

  const resampledRaw = resampleByCount(rawPoints, match.idealPoints.length);
  const out: number[][] = [];
  for (let i = 0; i < match.idealPoints.length; i++) {
    const r = resampledRaw[i];
    const ideal = match.idealPoints[i];
    out.push([
      r[0] + (ideal[0] - r[0]) * s,
      r[1] + (ideal[1] - r[1]) * s,
      r[2] ?? ideal[2] ?? 0.5,
    ]);
  }
  return out;
}

export function transformSnappedShape(
  match: ShapeMatch,
  grabStart: { x: number; y: number },
  current: { x: number; y: number },
): number[][] {
  const m = match.meta;
  if (m.kind === "line") {
    let x2 = current.x;
    let y2 = current.y;
    const len = dist2D(m.x1, m.y1, x2, y2);
    if (len > 4) {
      const deg = (Math.atan2(y2 - m.y1, x2 - m.x1) * 180) / Math.PI;
      const nearestAxis = Math.round(deg / 90) * 90;
      if (Math.abs(deg - nearestAxis) <= 4) {
        const rad = (nearestAxis * Math.PI) / 180;
        x2 = m.x1 + len * Math.cos(rad);
        y2 = m.y1 + len * Math.sin(rad);
      }
    }
    return generateLinePoints(m.x1, m.y1, x2, y2);
  }

  const origDx = grabStart.x - m.cx;
  const origDy = grabStart.y - m.cy;
  const origR = Math.max(4, Math.hypot(origDx, origDy));
  const curDx = current.x - m.cx;
  const curDy = current.y - m.cy;
  const curR = Math.hypot(curDx, curDy);
  const scale = clamp(curR / origR, 0.15, 6);
  const dAngle = Math.atan2(curDy, curDx) - Math.atan2(origDy, origDx);

  if (m.kind === "circle") {
    return generateEllipsePoints(m.cx, m.cy, m.r * scale, m.r * scale, dAngle, m.startAngle, m.ccw);
  }
  if (m.kind === "ellipse") {
    return generateEllipsePoints(
      m.cx,
      m.cy,
      m.rx * scale,
      m.ry * scale,
      m.angle + dAngle,
      m.startAngle,
      m.ccw,
    );
  }

  const cosD = Math.cos(dAngle);
  const sinD = Math.sin(dAngle);
  const transformed: [number, number][] = m.vertices.map(([vx, vy]) => {
    const dx = (vx - m.cx) * scale;
    const dy = (vy - m.cy) * scale;
    return [m.cx + dx * cosD - dy * sinD, m.cy + dx * sinD + dy * cosD];
  });
  return generatePolygonPoints(transformed, m.startFraction, m.ccw);
}
