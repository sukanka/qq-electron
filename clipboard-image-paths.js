"use strict";

const { isAbsolute } = require("node:path");
const { fileURLToPath } = require("node:url");

function localPath(source) {
  if (typeof source !== "string" || !source || source.includes("\0")) return;
  if (isAbsolute(source)) return source;
  // Chromium can canonicalize QQ's hostless appimg:///home/... to appimg://home/...
  if (source.startsWith("appimg://")) {
    source = "file:///" + source.slice("appimg://".length).replace(/^\/+/, "");
  }
  if (!source.startsWith("file://")) return;
  try {
    const path = fileURLToPath(source);
    if (!path.includes("\0")) return path;
  } catch {
    // Ignore remote file hosts, encoded separators and malformed URLs.
  }
}

function picturePaths({ sourcePath, originalPath, filePath, thumbPath }) {
  // QQ may already have resolved sourcePath to an Ori or Thumb file.
  const candidates = [sourcePath, originalPath, filePath];
  if (typeof thumbPath === "string") {
    candidates.push(thumbPath);
  } else if (thumbPath && typeof thumbPath === "object") {
    const entries = typeof thumbPath.entries === "function"
      ? Array.from(thumbPath.entries())
      : Object.entries(thumbPath);
    entries.sort(([a], [b]) => Number(b) - Number(a));
    for (const [, path] of entries) candidates.push(path);
  }
  return new Set(candidates.map(localPath).filter(Boolean));
}

module.exports = { localPath, picturePaths };
