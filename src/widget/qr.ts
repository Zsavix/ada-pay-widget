import qrcode from "qrcode-generator";

/** QR-matrise bygget lokalt (feilkorreksjon M). true = mørk modul. */
export function qrMatrix(text: string): boolean[][] {
  const qr = qrcode(0, "M");
  qr.addData(text, "Byte");
  qr.make();
  const n = qr.getModuleCount();
  return Array.from({ length: n }, (_, row) => Array.from({ length: n }, (_, col) => qr.isDark(row, col)));
}

export function qrSvg(text: string, label = "QR-kode for betaling"): string {
  const matrix = qrMatrix(text);
  const size = matrix.length + 8; // 4 moduler stille sone
  let path = "";
  matrix.forEach((row, y) => row.forEach((dark, x) => { if (dark) path += "M" + (x + 4) + " " + (y + 4) + "h1v1h-1z"; }));
  return "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 " + size + " " + size + "\" role=\"img\" aria-label=\"" + label.replace(/[&<>"]/g, "") +
    "\" shape-rendering=\"crispEdges\"><rect width=\"100%\" height=\"100%\" fill=\"#fff\"/><path fill=\"#000\" d=\"" + path + "\"/></svg>";
}
