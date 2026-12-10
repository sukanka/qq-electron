"use strict";

const { readFileSync, statSync } = require("node:fs");
const { basename } = require("node:path");
const { pathToFileURL } = require("node:url");
const { localPath, picturePaths } = require("./clipboard-image-paths.js");

function rasterMime(bytes) {
  const header = bytes.toString("latin1", 0, 12);
  if (header.startsWith("\x89PNG\r\n\x1a\n")) return "image/png";
  if (header.startsWith("\xff\xd8\xff")) return "image/jpeg";
  if (header.startsWith("GIF87a") || header.startsWith("GIF89a"))
    return "image/gif";
  if (header.startsWith("RIFF") && header.slice(8) === "WEBP")
    return "image/webp";
  if (
    header.startsWith("BM") &&
    bytes.length >= 26 &&
    bytes.readUInt32LE(10) >= 14
  )
    return "image/bmp";
  if (header.startsWith("II\x2a\0") || header.startsWith("MM\0\x2a"))
    return "image/tiff";
}

function decodedPNG(path, createImage) {
  try {
    const image = createImage();
    if (image && !image.isEmpty()) {
      const bytes = image.toPNG();
      if (Buffer.isBuffer(bytes) && bytes.length)
        return { path, mime: "image/png", bytes };
    }
  } catch {
    // A failed native decode can still leave a usable original or a thumbnail.
  }
}

function readImage(path, nativeImage) {
  try {
    const file = statSync(path, { throwIfNoEntry: false });
    if (file && !file.isFile()) return;
    const png = decodedPNG(path, () => nativeImage?.createFromPath?.(path));
    if (png || !file) return png;

    const bytes = readFileSync(path);
    // A temporary QQ filename need not have an extension recognized by Electron.
    const fromBytes = decodedPNG(path, () =>
      nativeImage?.createFromBuffer?.(bytes),
    );
    if (fromBytes) return fromBytes;
    const mime = rasterMime(bytes);
    if (mime) return { path, mime, bytes };
  } catch {
    // A cache file can disappear during a copy. Continue with the other candidates.
  }
}

function pictureImage(pic, nativeImage, cache) {
  for (const path of picturePaths(pic)) {
    if (!cache.has(path)) cache.set(path, readImage(path, nativeImage));
    const image = cache.get(path);
    if (image) return image;
  }
}

function displayText(value) {
  return typeof value === "string" ? value : "";
}

function cardPart(ark) {
  // Only the displayed card label and its public web link belong on the clipboard.
  try {
    const card = JSON.parse(ark.bytesData);
    const detail = card?.meta?.detail_1 ?? card?.meta?.news;
    const label =
      displayText(detail?.title) ||
      displayText(detail?.desc) ||
      displayText(card?.prompt);
    const target = detail?.qqdocurl || detail?.jumpUrl;
    if (typeof target === "string" && URL.canParse(target)) {
      const url = new URL(target);
      if (url.protocol === "https:" || url.protocol === "http:") {
        return { kind: "link", text: label || url.href, href: url.href };
      }
    }
    if (label) return { text: label };
  } catch {
    // Opaque QQ card data has no public text representation.
  }
}

function messagePart(element, nativeImage, cache) {
  switch (element?.elementType) {
    case 1:
      return { text: displayText(element.textElement?.content) };
    case 2: {
      const pic = element.picElement;
      if (!pic) break;
      return {
        kind: "picture",
        alt: displayText(pic.summary) || "[图片]",
        image: pictureImage(pic, nativeImage, cache),
      };
    }
    case 3: {
      const file = element.fileElement;
      if (!file) break;
      const path = localPath(file.filePath) || localPath(file.sourcePath);
      const text =
        basename(displayText(file.fileName)) ||
        (path && basename(path)) ||
        "[文件]";
      return { kind: "file", text, href: path && pathToFileURL(path).href };
    }
    case 4:
      if (element.pttElement) return { text: "[语音]" };
      break;
    case 5:
      if (element.videoElement) return { text: "[视频]" };
      break;
    case 6:
      if (element.faceElement)
        return { text: displayText(element.faceElement.faceText) || "[表情]" };
      break;
    case 7:
      if (element.replyElement)
        return {
          text: displayText(element.replyElement.sourceMsgText) || "[回复]",
        };
      break;
    case 10:
      if (element.arkElement) return cardPart(element.arkElement);
      break;
    case 11:
      if (element.marketFaceElement)
        return {
          text: displayText(element.marketFaceElement.faceName) || "[表情]",
        };
      break;
    default:
      if (element?.markdownElement)
        return { text: displayText(element.markdownElement.content) };
  }
}

const entities = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};
function escapeHTML(text) {
  return text.replace(/[&<>"']/g, (char) => entities[char]);
}

function htmlPart(part) {
  if (part.kind === "picture") {
    const alt = escapeHTML(part.alt);
    if (!part.image) return alt;
    const image = part.image;
    image.dataURL ??= `data:${image.mime};base64,${image.bytes.toString("base64")}`;
    return `<img src="${image.dataURL}" alt="${alt}">`;
  }
  const label = escapeHTML(part.text).replace(/\r\n|[\r\n]/g, "<br>");
  return part.href ? `<a href="${escapeHTML(part.href)}">${label}</a>` : label;
}

// onPicture receives each resolved element's original index and the same bytes used in the offer.
function messageFormats(elements, nativeImage, onPicture) {
  const formats = {};
  if (!Array.isArray(elements)) return formats;
  const cache = new Map();
  const parts = [];
  for (const [elementIndex, element] of elements.entries()) {
    const part = messagePart(element, nativeImage, cache);
    if (!part || (!part.kind && !part.text)) continue;
    if (part.image && onPicture) {
      const { path, mime, bytes } = part.image;
      onPicture(elementIndex, { path, mime, bytes });
    }
    const previous = parts.at(-1);
    if (previous && !previous.kind && !part.kind) {
      // CR and LF can arrive in separate text elements.
      previous.text += part.text;
      continue;
    }
    if (previous?.kind === "file" && part.kind === "file")
      parts.push({ text: "\n" });
    parts.push(part);
  }

  const pictures = parts.filter((part) => part.kind === "picture");
  const image = pictures.length === 1 && pictures[0].image;
  if (image) formats[image.mime] = image.bytes;

  const text = parts
    .map((part) => {
      if (part.kind === "link" && part.text !== part.href)
        return `${part.text} (${part.href})`;
      return part.text || "";
    })
    .join("");
  const onlyPictures =
    pictures.length > 0 &&
    parts.every(
      (part) => part.kind === "picture" || (!part.kind && !part.text.trim()),
    );
  if (text && !onlyPictures) {
    formats["text/plain"] = Buffer.from(text);
    formats["text/plain;charset=utf-8"] = formats["text/plain"];
  }
  const uris = parts
    .filter((part) => part.kind === "file" && part.href)
    .map((part) => part.href);
  if (uris.length)
    formats["text/uri-list"] = Buffer.from(uris.join("\r\n") + "\r\n");

  // QQ pads pictures with text runs containing line breaks. A lone PNG needs
  // neither that padding nor a second, base64-encoded copy of the pixels.
  const singlePicture = pictures.length === 1 && onlyPictures;
  if (singlePicture && image?.mime === "image/png") return formats;
  if (parts.some((part) => part.image || part.href)) {
    const html = (singlePicture ? pictures : parts).map(htmlPart).join("");
    formats["text/html"] = Buffer.from(
      `<div style="white-space: pre-wrap">${html}</div>`,
    );
  }
  return formats;
}

module.exports = { messageFormats };
