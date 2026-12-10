'use strict';

const { observeRendererModules } = require('./renderer-modules.js');

const installed = Symbol.for('qq-electron.wayland-clipboard');
const textTypes = ['text/plain', 'text/html', 'text/uri-list'];

function installWaylandClipboard({
  clipboard,
  globalObject = globalThis,
  argv = process.argv,
}) {
  // Chromium passes the selected Ozone backend to the renderer, including when
  // the browser selected it automatically in a mixed Wayland/X11 session.
  if (!argv.includes('--ozone-platform=wayland') || globalObject[installed]) return;

  const patchedPlugins = new WeakSet();
  const patchedClipboards = new WeakSet();

  function hasQQFormat() {
    // Chromium filters these names out of both DataTransfer.types and
    // availableFormats(). Electron can query the exact Wayland offer by name.
    return (
      clipboard.has('QQ_Unicode_RichEdit_Format') ||
      clipboard.has('QQ_MultiMsg_RichEdit_Format')
    );
  }

  function patchClipboard(editorClipboard) {
    if (
      typeof editorClipboard?.readApi !== 'function' ||
      patchedClipboards.has(editorClipboard)
    ) {
      return;
    }
    const readApi = editorClipboard.readApi;
    editorClipboard.readApi = function readWaylandClipboard(data) {
      if (data?.originalData) {
        // QQ snapshots text before awaiting the reader. Chromium can revoke
        // access to the original DataTransfer when the paste listener returns.
        const hasText = textTypes.some(
          (type) => typeof data[type] === 'string' && data[type].length,
        );
        const hasTextTransfer = hasText && !data.Files?.length && !data.isFolder
          && !data.originalData.types?.includes('Files');
        const hasPastedImage = data.hasMemImg || Array.from(data.originalData.items || [])
          .some(item => item.kind === 'file' && item.type === 'image/png');
        if ((hasTextTransfer || hasPastedImage) && !hasQQFormat()) {
          // An empty native result makes QQ parse this paste event itself,
          // including HTML, line breaks and the editor's text length checks.
          return Promise.resolve({ error: false, items: [] });
        }
      } else if (data == null) {
        // The editor can also request a paste without a DOM event.
        const formats = clipboard.availableFormats();
        if (formats.includes('image/png') && !hasQQFormat()) {
          const png = clipboard.readImage().toPNG();
          if (png.length) {
            const transfer = new globalObject.DataTransfer();
            transfer.items.add(new globalObject.File([png], 'image.png', { type: 'image/png' }));
            return editorClipboard.read(transfer);
          }
        }
        if (
          formats.includes('text/plain') &&
          formats.every((type) => textTypes.includes(type)) &&
          !hasQQFormat()
        ) {
          const text = clipboard.readText();
          return Promise.resolve({
            error: false,
            items: text ? [{ type: 'text', text }] : [],
          });
        }
      }
      return Reflect.apply(readApi, this, arguments);
    };
    patchedClipboards.add(editorClipboard);
  }

  function patchPlugin(plugin, lifecycle) {
    const prototype = plugin?.prototype;
    const initialize = prototype?.[lifecycle];
    if (typeof initialize !== 'function' || patchedPlugins.has(prototype)) return;
    prototype[lifecycle] = function initializeClipboard(...args) {
      const result = Reflect.apply(initialize, this, args);
      patchClipboard(this.qqClipboard);
      return result;
    };
    patchedPlugins.add(prototype);
  }

  observeRendererModules({
    globalObject,
    onExports(exports) {
      // Both chat editors capture the native read callback at initialization.
      if (exports?.wl?.pluginName === 'QQClipboard') {
        patchPlugin(exports.wl, 'init');
      }
      if (
        typeof exports?.ClipboardPlugin?.prototype?.handlePaste === 'function'
      ) {
        patchPlugin(exports.ClipboardPlugin, 'created');
      }
    },
  });
  Object.defineProperty(globalObject, installed, { value: true });
}

module.exports = { installWaylandClipboard };
