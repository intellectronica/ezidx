import { basename, extname } from "node:path";
import ExifReader from "exifreader";
import { unzlibSync } from "fflate";
import { imageSize } from "image-size";
import { countWords, humanizeStem } from "./mime.ts";
import type { ExtractedDocument, RawExtractedChunk } from "./types.ts";

const NATIVE_GEMINI_IMAGE_MIMES = new Set(["image/png", "image/jpeg"]);

function readPngTextChunks(bytes: Uint8Array): Record<string, string> {
  const out: Record<string, string> = {};
  if (bytes.byteLength < 8) return out;
  // Verify PNG signature
  if (bytes[0] !== 0x89 || bytes[1] !== 0x50 || bytes[2] !== 0x4e || bytes[3] !== 0x47) {
    return out;
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const latin1 = new TextDecoder("latin1");
  const utf8 = new TextDecoder("utf-8", { fatal: false });
  let offset = 8;

  while (offset + 12 <= bytes.byteLength) {
    const length = view.getUint32(offset, false);
    const type = latin1.decode(bytes.subarray(offset + 4, offset + 8));
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.byteLength) break;
    const data = bytes.subarray(dataStart, dataEnd);

    if (type === "tEXt") {
      const nul = data.indexOf(0);
      if (nul > 0) {
        const key = latin1.decode(data.subarray(0, nul));
        const val = latin1.decode(data.subarray(nul + 1));
        if (val.trim().length > 0 && val.length <= 4096) out[key] = val.trim();
      }
    } else if (type === "zTXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 2 < data.length) {
        const key = latin1.decode(data.subarray(0, nul));
        try {
          const val = latin1.decode(unzlibSync(data.subarray(nul + 2)));
          if (val.trim().length > 0 && val.length <= 4096) out[key] = val.trim();
        } catch {
          // Ignore malformed compressed chunk
        }
      }
    } else if (type === "iTXt") {
      const nul = data.indexOf(0);
      if (nul > 0 && nul + 3 < data.length) {
        const key = latin1.decode(data.subarray(0, nul));
        const compFlag = data[nul + 1] ?? 0;
        let idx = nul + 3;
        const langEnd = data.indexOf(0, idx);
        if (langEnd >= 0) {
          idx = langEnd + 1;
          const transEnd = data.indexOf(0, idx);
          if (transEnd >= 0) {
            const payload = data.subarray(transEnd + 1);
            try {
              const rawVal = compFlag === 1 ? unzlibSync(payload) : payload;
              const val = utf8.decode(rawVal).trim();
              if (val.length > 0 && val.length <= 4096) out[key] = val;
            } catch {
              // Ignore malformed iTXt
            }
          }
        }
      }
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }
  return out;
}

function getTagDesc(tags: Record<string, unknown>, key: string): string | undefined {
  const entry = tags[key] as { description?: unknown } | undefined;
  if (!entry) return undefined;
  if (typeof entry.description === "string" && entry.description.trim().length > 0) {
    return entry.description.trim();
  }
  return undefined;
}

export interface ImageExtractionOptions {
  onCaptionImage?: ((bytes: Uint8Array, mimeType: string) => Promise<string>) | undefined;
}

export async function extractImageDocument(
  relPath: string,
  bytes: Uint8Array,
  mime: string,
  ext: string,
  options: ImageExtractionOptions = {},
): Promise<ExtractedDocument> {
  const warnings: string[] = [];
  const stem = basename(relPath, extname(relPath)) || relPath;
  const humanized = humanizeStem(stem);

  const imgMeta: Record<string, unknown> = {};
  const exifMeta: Record<string, unknown> = {};
  let rawExif: Record<string, unknown> = {};

  try {
    const dims = imageSize(bytes);
    if (dims.width) imgMeta.width = dims.width;
    if (dims.height) imgMeta.height = dims.height;
  } catch {
    // Unknown dimensions
  }

  try {
    const tags = ExifReader.load(bytes, { includeUnknown: false }) as unknown as Record<string, unknown>;
    rawExif = tags;
    const make = getTagDesc(tags, "Make");
    const model = getTagDesc(tags, "Model");
    const dt = getTagDesc(tags, "DateTimeOriginal") ?? getTagDesc(tags, "CreateDate");
    const orientation = getTagDesc(tags, "Orientation");
    if (make) exifMeta.camera_make = make;
    if (model) exifMeta.camera_model = model;
    if (dt) exifMeta.date_taken = dt;
    if (orientation) imgMeta.orientation = orientation;
    const gpsLat = tags.GPSLatitude as { description?: unknown } | undefined;
    const gpsLon = tags.GPSLongitude as { description?: unknown } | undefined;
    if (typeof gpsLat?.description === "number") exifMeta.gps_lat = gpsLat.description;
    if (typeof gpsLon?.description === "number") exifMeta.gps_lon = gpsLon.description;
  } catch {
    // Some minimal images have no EXIF
  }

  const pngText = mime === "image/png" ? readPngTextChunks(bytes) : {};
  const title =
    getTagDesc(rawExif, "title") ??
    getTagDesc(rawExif, "ObjectName") ??
    pngText.Title ??
    humanized;

  const captionParts: string[] = [];
  if (humanized) captionParts.push(humanized);
  const pathContext = relPath.split("/").slice(0, -1).join(" ");
  if (pathContext) captionParts.push(pathContext);

  for (const key of ["ImageDescription", "Caption/Abstract", "description", "Keywords", "subject"]) {
    const val = getTagDesc(rawExif, key);
    if (val) captionParts.push(val);
  }
  for (const [k, v] of Object.entries(pngText)) {
    captionParts.push(`${k}: ${v}`);
  }
  if (exifMeta.camera_model) captionParts.push(`Camera: ${String(exifMeta.camera_model)}`);
  if (exifMeta.date_taken) captionParts.push(`Taken: ${String(exifMeta.date_taken)}`);

  let heliumCaption = "";
  if (options.onCaptionImage && NATIVE_GEMINI_IMAGE_MIMES.has(mime)) {
    try {
      heliumCaption = (await options.onCaptionImage(bytes, mime)).trim();
      if (heliumCaption.length > 0) captionParts.push(heliumCaption);
    } catch (err) {
      warnings.push(
        `Helium image caption failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  const bodyText = captionParts.join("\n").trim() || stem;
  const preChunked: RawExtractedChunk[] = [];

  if (NATIVE_GEMINI_IMAGE_MIMES.has(mime)) {
    preChunked.push({
      modality: "image",
      textContent: bodyText,
      inlineMedia: { bytes, mimeType: mime },
      locator: {},
      charStart: 0,
      charEnd: bodyText.length,
    });
  } else {
    warnings.push(
      `Image MIME "${mime}" is indexed by filename/metadata/BM25 only; Gemini Developer API native embeddings accept image/png and image/jpeg.`,
    );
    preChunked.push({
      modality: "text",
      textContent: bodyText,
      locator: {},
      charStart: 0,
      charEnd: bodyText.length,
    });
  }

  return {
    title,
    aliases: [],
    kind: "image",
    mime,
    ext,
    bodyText,
    pageCount: null,
    wordCount: countWords(bodyText),
    rawMetadata: {
      img: { ...imgMeta, ...(Object.keys(pngText).length > 0 ? { png_text: pngText } : {}) },
      ...(Object.keys(exifMeta).length > 0 ? { exif: exifMeta } : {}),
    },
    formatMetadata: {
      img: imgMeta,
      ...(Object.keys(exifMeta).length > 0 ? { exif: exifMeta } : {}),
    },
    preChunked,
    warnings,
  };
}
