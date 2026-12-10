"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const { isAbsolute } = require("node:path");
const { pathToFileURL } = require("node:url");
const { picturePaths } = require("./clipboard-image-paths.js");
const { observeRendererModules } = require("./renderer-modules.js");

const installed = Symbol.for("qq-electron.clipboard-picture-source");

async function resolvePicture(service, element) {
  const pic = element?.picElement;
  if (element?.elementType !== 2 || !pic) return element;
  const alternatives = picturePaths(pic);
  const hasAbsoluteSource = alternatives.delete(pic.sourcePath);
  if (!alternatives.size) return element;

  const resolver = service.msgElToMsgItem;
  // QQ also derives Ori/Thumb paths from a missing source. Give those the
  // same precedence they have in the stock resetPicSourcePath.
  if (
    hasAbsoluteSource &&
    (await resolver.getCorrectFilePath(pic.sourcePath)).exist
  )
    return element;
  for (const candidate of alternatives) {
    try {
      const { exist, path } = await resolver.getCorrectFilePath(candidate);
      if (exist && typeof path === "string" && isAbsolute(path)) {
        return { ...element, picElement: { ...pic, sourcePath: path } };
      }
    } catch {
      // An unavailable optional thumbnail must not discard other elements.
    }
  }
  return element;
}

async function saveSelectedBlob(globalObject, requireQQ, source) {
  const response = await globalObject.fetch(source);
  if (!response.ok) throw new Error("QQ could not fetch the selected picture");
  const blob = await response.blob();
  if (!blob.size) throw new Error("The selected picture is empty");

  // 21198.N (the viewer) calls 47214.Me to save the original ArrayBuffer,
  // then writes the clipboard. Only the file conversion belongs here.
  if (!requireQQ.m[47214]) await requireQQ.e(17331);
  const path = await requireQQ(47214).Me(blob);
  if (typeof path !== "string" || !isAbsolute(path) || path.includes("\0"))
    throw new Error("QQ could not save the selected picture");
  return path;
}

function patchEditorCopy(
  clipboard,
  globalObject,
  requireQQ,
  copyAttempt,
  patched,
) {
  const parser = clipboard?.htmlContentParser;
  if (
    typeof parser?.getPicItem !== "function" ||
    typeof parser.htmlToMsgItems !== "function" ||
    typeof clipboard.writeItems !== "function" ||
    patched.has(clipboard)
  )
    return;

  const getPicItem = parser.getPicItem;
  parser.getPicItem = function getCopyPicture(source, ...args) {
    const paths = copyAttempt.getStore()?.blobPaths;
    if (!paths || typeof source !== "string" || !source.startsWith("blob:"))
      return getPicItem.apply(this, arguments);
    const path = paths.get(source);
    if (path) {
      // QQ uses decodeURI on file URLs, which leaves escaped '#' and '?' in
      // a Linux filename. Keep the exact path returned by QQ's file service.
      return getPicItem
        .call(this, pathToFileURL(path).href, ...args)
        .map((item) => ({ ...item, src: path }));
    }
    const items = getPicItem.apply(this, arguments);
    if (!items.length) paths.set(source, undefined);
    return items;
  };

  const writeItems = clipboard.writeItems;
  clipboard.writeItems = function writeCopyFragment(html) {
    if (typeof html !== "string" || !html.includes("blob:"))
      return writeItems.apply(this, arguments);
    const blobPaths = new Map();
    return copyAttempt.run({ blobPaths }, async () => {
      // Ct and pc synchronously parse the copied fragment, then write its
      // ordered items. Discover dropped pictures with that same parser before
      // letting QQ parse and write once with all selected paths available.
      parser.htmlToMsgItems(html);
      await Promise.all(
        Array.from(blobPaths.keys(), async (source) => {
          blobPaths.set(
            source,
            await saveSelectedBlob(globalObject, requireQQ, source),
          );
        }),
      );
      return writeItems.apply(this, arguments);
    });
  };
  patched.add(clipboard);
}

function checkEditorPictures(attempt, items, elements, isPicture) {
  if (
    attempt?.blobPaths?.size &&
    elements.filter((el) => el?.elementType === 2).length <
      items.filter(isPicture).length
  )
    throw new Error("QQ could not resolve all selected pictures for copying");
}

function installClipboardPictureSource({
  globalObject = globalThis,
  argv = process.argv,
} = {}) {
  if (!argv.includes("--ozone-platform=wayland") || globalObject[installed])
    return false;

  const copyAttempt = new AsyncLocalStorage();
  const editorPictures = new WeakSet();
  const patched = new WeakSet();
  observeRendererModules({
    globalObject,
    onExports(exports, requireQQ) {
      const oldEditor = exports?.wl?.pluginName === "QQClipboard";
      const editor = (oldEditor ? exports.wl : exports?.ClipboardPlugin)
        ?.prototype;
      const initialize = oldEditor ? "init" : "created";
      if (typeof editor?.[initialize] === "function" && !patched.has(editor)) {
        const start = editor[initialize];
        editor[initialize] = function initializeClipboard() {
          const result = start.apply(this, arguments);
          patchEditorCopy(
            this.qqClipboard,
            globalObject,
            requireQQ,
            copyAttempt,
            patched,
          );
          return result;
        };
        patched.add(editor);
      }

      const service = exports?.default?.prototype;
      if (
        typeof service?.resetPicSourcePath === "function" &&
        typeof service.checkPicFilesExist === "function" &&
        !patched.has(service)
      ) {
        const reset = service.resetPicSourcePath;
        service.resetPicSourcePath = async function resetPictureSources(
          elements,
          ...args
        ) {
          if (
            !Array.isArray(elements) ||
            !elements.some((el) => el?.elementType === 2 && el.picElement)
          ) {
            return reset.call(this, elements, ...args);
          }
          const editorCopy =
            elements.length === 1 && editorPictures.delete(elements[0]);
          const prepared = await Promise.all(
            elements.map((el) => resolvePicture(this, el)),
          );
          const result = await reset.call(this, prepared, ...args);
          const attempt = copyAttempt.getStore();
          checkEditorPictures(
            attempt,
            prepared,
            result,
            (el) => el?.elementType === 2,
          );
          if (
            elements.length === 1 &&
            Array.isArray(result) &&
            result.length === 0
          ) {
            if (attempt?.missingPicture === false)
              attempt.missingPicture = true;
            else if (editorCopy)
              throw new Error(
                "QQ could not resolve the selected picture for copying",
              );
          }
          return result;
        };
        patched.add(service);
      }

      const actions = exports?.Z?.prototype;
      if (
        typeof actions?.getMsgElements === "function" &&
        typeof actions.getParser === "function" &&
        typeof actions.removeBreakOfTextNextPic === "function" &&
        !patched.has(actions)
      ) {
        const parse = actions.getMsgElements;
        actions.getMsgElements = function parseCopySource(request) {
          const items = request?.items;
          if (request?.isCopy !== true || !Array.isArray(items))
            return parse.apply(this, arguments);
          const attempt = copyAttempt.getStore();
          const singlePicture = items.length === 1 && items[0]?.type === "pic";
          if (!singlePicture && !attempt?.blobPaths?.size)
            return parse.apply(this, arguments);
          return parse.apply(this, arguments).then((elements) => {
            checkEditorPictures(
              attempt,
              items,
              elements,
              (item) => item?.type === "pic",
            );
            if (
              singlePicture &&
              elements.length === 1 &&
              elements[0]?.elementType === 2
            )
              editorPictures.add(elements[0]);
            return elements;
          });
        };
        patched.add(actions);
      }
      if (
        typeof actions?.copyMsg === "function" &&
        typeof actions.copyMsgs === "function" &&
        typeof actions.copySingleMultiMsgs === "function" &&
        !patched.has(actions)
      ) {
        const copy = actions.copyMsg;
        actions.copyMsg = function copyMessage(record, selected) {
          const target =
            selected ??
            (record?.elements?.length === 1 ? record.elements[0] : undefined);
          if (target?.elementType !== 2 || !target.picElement)
            return copy.apply(this, arguments);
          const attempt = { missingPicture: false };
          return copyAttempt.run(attempt, async () => {
            const reply = await copy.apply(this, arguments);
            // 44868 returns {error:false} when it filters out the only picture
            // and makes no write. This lets copyMsgs run QQ's record-specific
            // renderer fallback. Summary generation has no such failure signal.
            return attempt.missingPicture && reply?.error === false
              ? { ...reply, error: true }
              : reply;
          });
        };
        patched.add(actions);
      }
    },
  });
  Object.defineProperty(globalObject, installed, { value: true });
  return true;
}

module.exports = { installClipboardPictureSource };
