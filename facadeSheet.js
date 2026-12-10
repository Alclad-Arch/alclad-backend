// THE FAÇADE AGENT LOOKS AT A SHEET (Jed 11 Dec 2026, phase 1 part 2 of the 3D façade models plan).
// In Claude Desktop Nathan's skill renders PDF pages with PyMuPDF and looks at them; the API's code container has no
// PyMuPDF and Claude can't see a picture its code makes. So the WORKER cuts the page out of the tender PDF - whole, or a
// zoomed region of it - as a one-page PDF and hands it back to Claude as a document: Claude reads it as an image AND
// its text. A region is set as the page's crop box, so the zoom is the vector drawing itself, not an enlarged picture.
import { PDFDocument, degrees } from "pdf-lib";

const PT_MM = 25.4 / 72;

// the page's box (unrotated PDF points) for a region given AS THE SHEET IS SEEN (rotation applied): fractions 0..1 of
// the shown width and height, measured from the TOP-LEFT. Rotation is the page's /Rotate (clockwise).
export function regionBox({ x0, y0, w, h, rot = 0 }, [u0, v0, u1, v1]) {
  const cl = (a) => Math.min(1, Math.max(0, Number(a) || 0));
  const us = [cl(u0), cl(u1)].sort((a, b) => a - b), vs = [cl(v0), cl(v1)].sort((a, b) => a - b);
  const r = ((Number(rot) || 0) % 360 + 360) % 360;
  const map = (u, v) => {
    if (r === 90) return [x0 + v * w, y0 + u * h];
    if (r === 180) return [x0 + (1 - u) * w, y0 + v * h];
    if (r === 270) return [x0 + (1 - v) * w, y0 + (1 - u) * h];
    return [x0 + u * w, y0 + (1 - v) * h];
  };
  const pts = [map(us[0], vs[0]), map(us[1], vs[1])];
  const X = pts.map((p) => p[0]).sort((a, b) => a - b), Y = pts.map((p) => p[1]).sort((a, b) => a - b);
  return { x: X[0], y: Y[0], width: Math.max(1, X[1] - X[0]), height: Math.max(1, Y[1] - Y[0]) };
}

// the pages of a PDF: shown size in mm (rotation applied) and rotation - for the file list Claude starts from
export async function pdfInfo(buf) {
  const doc = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  return doc.getPages().map((p) => {
    const { width, height } = p.getMediaBox();
    const rot = ((p.getRotation().angle % 360) + 360) % 360;
    const [W, H] = rot === 90 || rot === 270 ? [height, width] : [width, height];
    return { w_mm: Math.round(W * PT_MM), h_mm: Math.round(H * PT_MM), rot };
  });
}

/* One page (1-based) as its own PDF, optionally cut to a region [u0,v0,u1,v1] (fractions of the sheet as seen, from
   the top-left). Returns { bytes, pages, shown: {w_mm, h_mm}, region_mm } - region_mm = the region's size on paper, so
   a scale (1:100) turns it into real millimetres. */
export async function sheetPage(buf, page, region = null) {
  const src = await PDFDocument.load(buf, { ignoreEncryption: true, updateMetadata: false });
  const n = src.getPageCount();
  const i = Math.round(Number(page) || 1) - 1;
  if (i < 0 || i >= n) throw new Error(`page ${page} is not in this file (it has ${n} page${n === 1 ? "" : "s"})`);
  const out = await PDFDocument.create();
  const [p] = await out.copyPages(src, [i]);
  out.addPage(p);
  const mb = p.getMediaBox();
  const rot = ((p.getRotation().angle % 360) + 360) % 360;
  const shown = rot === 90 || rot === 270 ? { w_mm: Math.round(mb.height * PT_MM), h_mm: Math.round(mb.width * PT_MM) } : { w_mm: Math.round(mb.width * PT_MM), h_mm: Math.round(mb.height * PT_MM) };
  let region_mm = null;
  if (Array.isArray(region) && region.length === 4) {
    const b = regionBox({ x0: mb.x, y0: mb.y, w: mb.width, h: mb.height, rot }, region);
    p.setMediaBox(b.x, b.y, b.width, b.height);
    p.setCropBox(b.x, b.y, b.width, b.height);
    p.setRotation(degrees(rot));
    region_mm = rot === 90 || rot === 270 ? { w_mm: Math.round(b.height * PT_MM), h_mm: Math.round(b.width * PT_MM) } : { w_mm: Math.round(b.width * PT_MM), h_mm: Math.round(b.height * PT_MM) };
  }
  const bytes = await out.save({ useObjectStreams: false });
  return { bytes, pages: n, shown, region_mm, rot };
}
