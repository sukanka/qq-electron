"use strict";

const { createHash, randomUUID } = require("node:crypto");
const { constants } = require("node:fs");
const {
  access,
  lstat,
  open,
  realpath,
  rename,
  unlink,
} = require("node:fs/promises");
const { basename, dirname, isAbsolute, join } = require("node:path");
const { fileURLToPath } = require("node:url");
const { MIMEType, TextDecoder } = require("node:util");

const pictures = new Map([
  ["image/gif", { ext: "gif", picType: 2000 }],
  ["image/webp", { ext: "webp", picType: 1002 }],
  ["image/png", { ext: "png", picType: 1001 }],
  ["image/jpeg", { ext: "jpg", picType: 1000 }],
]);

// A transport can pick the first target advertised by the current owner. Keep
// animated encodings ahead of flattened previews and file lists ahead of labels.
const publicReadTypes = Object.freeze([
  ...pictures.keys(),
  "text/uri-list",
  "text/plain;charset=utf-8",
  "text/plain;charset=UTF-8",
  "text/plain; charset=utf-8",
  "text/plain; charset=UTF-8",
  "UTF8_STRING",
  "text/plain",
  "text/unicode",
  "text/plain;charset=utf-16",
  "text/plain;charset=utf-16le",
  "text/plain;charset=utf-16be",
  "text/plain;charset=UTF-16",
  "text/plain;charset=UTF-16LE",
  "text/plain;charset=UTF-16BE",
  "text/plain;charset=iso-8859-1",
  "TEXT",
  "STRING",
  "text/html",
]);

const textTargets = new Map([
  ["utf8_string", "text/plain;charset=utf-8"],
  ["text", "text/plain;charset=utf-8"],
  ["string", "text/plain;charset=iso-8859-1"],
]);

function decodeText(data, mime) {
  const charset = mime.params.get("charset")?.toLowerCase();
  // X11 STRING is ISO-8859-1. The WHATWG decoder aliases it to Windows-1252.
  if (charset === "iso-8859-1") return data.toString("latin1");
  let encoding =
    charset || (mime.essence === "text/unicode" ? "utf-16le" : "utf-8");
  if (!charset || charset === "utf-16") {
    if (data[0] === 0xff && data[1] === 0xfe) encoding = "utf-16le";
    if (data[0] === 0xfe && data[1] === 0xff) encoding = "utf-16be";
    if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf)
      encoding = "utf-8";
  }
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(data);
  } catch {
    return "";
  }
}

function textElement(content) {
  return {
    elementType: 1,
    elementId: "",
    textElement: { content, atType: 0, atUid: "", atTinyId: "", atNtUid: "" },
  };
}

async function localFileElement(uri) {
  // The URL parser normalizes backslashes, strips controls and discards a
  // query/fragment on conversion to a path. Such entries can still be pasted as text.
  if (
    !/^file:\//i.test(uri) ||
    /[\\?#\x00-\x1f\x7f]/.test(uri) ||
    uri !== uri.trimEnd()
  )
    return;
  try {
    const url = new URL(uri);
    if (url.hostname) return;
    const path = fileURLToPath(url);
    if (
      !isAbsolute(path) ||
      path.startsWith("//") ||
      path.endsWith("/") ||
      path.includes("\0")
    )
      return;
    const fileName = basename(path);
    const filePath = join(await realpath(dirname(path)), fileName);
    const stat = await lstat(filePath, { bigint: true });
    if (!stat.isFile()) return;
    await access(filePath, constants.R_OK);
    return {
      elementType: 3,
      elementId: "",
      fileElement: {
        filePath,
        fileName,
        fileSize: String(stat.size),
        fileMd5: "",
        file10MMd5: "",
        fileSha: "",
        fileSha3: "",
        fileUuid: "",
        fileSubId: "",
        picWidth: 0,
        picHeight: 0,
        picThumbPath: new Map(),
        thumbFileSize: 0,
      },
    };
  } catch {
    // Includes remote hosts, invalid escapes and files that have disappeared.
  }
}

async function uriElements(text) {
  const elements = [];
  const lines = [];
  function flushText() {
    if (lines.length) elements.push(textElement(lines.join("\n")));
    lines.length = 0;
  }
  for (const [uri] of text.matchAll(/[^\r\n]+/g)) {
    if (!uri.trim() || uri.startsWith("#")) continue;
    const file = await localFileElement(uri);
    if (file) {
      flushText();
      elements.push(file);
    } else {
      lines.push(uri);
    }
  }
  flushText();
  return elements;
}

// Electron's buffer decoder supports PNG and JPEG. GIF and WebP expose the
// canvas size in their container headers, including for animated images.
function webpSize(data) {
  if (
    data.length < 25 ||
    data.toString("latin1", 0, 4) !== "RIFF" ||
    data.toString("latin1", 8, 12) !== "WEBP"
  )
    return;
  const end = 8 + data.readUInt32LE(4);
  const size = data.readUInt32LE(16);
  if (end > data.length || end < 20 + size + (size % 2)) return;
  switch (data.toString("latin1", 12, 16)) {
    case "VP8X":
      // The ten-byte extended header is followed by at least one RIFF chunk.
      if (size === 10 && end >= 38)
        return {
          width: 1 + data.readUIntLE(24, 3),
          height: 1 + data.readUIntLE(27, 3),
        };
      break;
    case "VP8L":
      if (size > 5 && data[20] === 0x2f && data[24] >>> 5 === 0) {
        const bits = data.readUInt32LE(21);
        return {
          width: 1 + (bits & 0x3fff),
          height: 1 + ((bits >>> 14) & 0x3fff),
        };
      }
      break;
    case "VP8 ":
      if (size > 10 && !(data[20] & 1) && data.readUIntBE(23, 3) === 0x9d012a) {
        return {
          width: data.readUInt16LE(26) & 0x3fff,
          height: data.readUInt16LE(28) & 0x3fff,
        };
      }
  }
}

function pictureSize(mime, data, nativeImage) {
  switch (mime) {
    case "image/gif": {
      const header = data.toString("latin1", 0, 6);
      if (header !== "GIF87a" && header !== "GIF89a") return;
      // The logical screen descriptor and optional global color table precede
      // the first image descriptor (0x2c) or extension (0x21).
      const flags = data[10];
      const tableBytes = flags & 0x80 ? 3 * (2 << (flags & 7)) : 0;
      const block = data[13 + tableBytes];
      if (block !== 0x2c && block !== 0x21) return;
      return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
    }
    case "image/webp":
      return webpSize(data);
    case "image/png":
      if (data.toString("latin1", 0, 8) !== "\x89PNG\r\n\x1a\n") return;
      break;
    case "image/jpeg":
      if (data[0] !== 0xff || data[1] !== 0xd8 || data[2] !== 0xff) return;
      break;
  }
  try {
    const image = nativeImage.createFromBuffer(data);
    if (!image.isEmpty()) return image.getSize();
  } catch {
    // A failed decode leaves the current paste event available to QQ.
  }
}

async function matchesImage(path, data) {
  let file;
  try {
    file = await open(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
    );
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  try {
    const stat = await file.stat();
    if (!stat.isFile())
      throw new Error("Expected a regular file at the clipboard image path");
    if (stat.size !== data.length || stat.mode & 0o077) return false;
    let offset = 0;
    for await (const chunk of file.createReadStream({ autoClose: false })) {
      if (!data.subarray(offset, offset + chunk.length).equals(chunk))
        return false;
      offset += chunk.length;
    }
    return offset === data.length;
  } finally {
    await file.close();
  }
}

async function storeImage(path, data) {
  if (await matchesImage(path, data)) return;
  const temporary = join(dirname(path), "." + randomUUID() + ".tmp");
  const file = await open(temporary, "wx", 0o600);
  try {
    try {
      await file.writeFile(data);
    } finally {
      await file.close();
    }
    await rename(temporary, path);
  } catch (error) {
    await unlink(temporary);
    throw error;
  }
}

const pendingImages = new Map();

async function pictureElements(mime, data, { nativeImage, getTempDir }) {
  const size = pictureSize(mime, data, nativeImage);
  if (
    !Number.isSafeInteger(size?.width) ||
    size.width <= 0 ||
    !Number.isSafeInteger(size.height) ||
    size.height <= 0
  )
    return [];
  const { ext, picType } = pictures.get(mime);
  // Snapshot before yielding to the directory provider or a concurrent paste.
  const bytes = Buffer.from(data);
  const fileName = createHash("sha256").update(bytes).digest("hex") + "." + ext;
  const md5HexStr = createHash("md5").update(bytes).digest("hex");
  const dir = await getTempDir();
  if (!isAbsolute(dir))
    throw new Error("Expected an absolute clipboard temp directory");
  const sourcePath = join(dir, fileName);
  let pending = pendingImages.get(sourcePath);
  if (!pending) {
    pending = storeImage(sourcePath, bytes).finally(() =>
      pendingImages.delete(sourcePath),
    );
    pendingImages.set(sourcePath, pending);
  }
  await pending;
  return [
    {
      elementType: 2,
      elementId: "",
      picElement: {
        sourcePath,
        fileName,
        fileSize: String(bytes.length),
        md5HexStr,
        picWidth: size.width,
        picHeight: size.height,
        picType,
        picSubType: 0,
        original: true,
        fileUuid: "",
        fileSubId: "",
        thumbPath: new Map(),
        thumbFileSize: 0,
        summary: "",
      },
    },
  ];
}

/**
 * Resolve one { type, data: Buffer } offer to wantParseClipboard's msgElements array.
 * An empty array lets QQ parse the current DOM paste (including HTML-only data).
 * File elements reference the original file. Pictures use the original encoded
 * bytes in the caller's private directory. getTempDir() may return a path or a
 * promise and is called only for a usable image. PNG and JPEG require nativeImage.
 * Storage errors reject the promise. The caller owns the directory's lifetime.
 */
async function importClipboardData(offer, options = {}) {
  if (
    typeof offer?.type !== "string" ||
    !Buffer.isBuffer(offer.data) ||
    !offer.data.length
  )
    return [];
  let mime;
  try {
    mime = new MIMEType(
      textTargets.get(offer.type.toLowerCase()) || offer.type,
    );
  } catch {
    return [];
  }
  if (pictures.has(mime.essence))
    return pictureElements(mime.essence, offer.data, options);
  switch (mime.essence) {
    case "text/uri-list":
      return uriElements(decodeText(offer.data, mime));
    case "text/unicode":
    case "text/plain": {
      const text = decodeText(offer.data, mime).replace(/\0+$/, "");
      return text ? [textElement(text)] : [];
    }
    default:
      return [];
  }
}

module.exports = { publicReadTypes, importClipboardData };
