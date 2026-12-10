'use strict';

const path = require('node:path');
const installed = Symbol('qq-electron.wayland-clipboard-writer');

function writeImage(sourcePath, { clipboard, nativeImage }) {
  if (typeof sourcePath !== 'string' || !path.isAbsolute(sourcePath)) return;
  const image = nativeImage.createFromPath(sourcePath);
  if (image.isEmpty()) {
    // Chat Copy uses its browser image decoder when the native write fails.
    return { result: 0, errMsg: 'Could not decode the clipboard image' };
  }
  clipboard.writeImage(image);
  return { result: 1, errMsg: '' };
}

function writeMessageElements(elements, electron) {
  if (!Array.isArray(elements) || elements.length === 0) return;

  if (elements.every(element => element?.elementType === 1
    && typeof element.textElement?.content === 'string' && !element.textElement.atType)) {
    electron.clipboard.writeText(elements.map(element => element.textElement.content).join(''));
    return { result: 1, errMsg: '' };
  }

  if (elements.length === 1 && elements[0]?.elementType === 2) {
    return writeImage(elements[0].picElement?.sourcePath, electron);
  }
}

function installWaylandClipboardWriter(chunk, electron) {
  // In QQ 3.2.36 both ClipboardApi and direct ntApi writes from the editor and
  // image viewer go through this JS dispatcher before entering wrapper.node.
  const factory = chunk?.modules?.[99990];
  if (chunk?.id !== 86 || typeof factory !== 'function' || factory[installed]) return;

  function clipboardDispatchFactory(module, ...args) {
    const result = Reflect.apply(factory, this, [module, ...args]);
    const descriptors = Object.getOwnPropertyDescriptors(module.exports);
    if (typeof descriptors.Z?.get !== 'function') return result;
    const dispatcher = new Proxy(module.exports.Z, {
      get(target, name) {
        const service = Reflect.get(target, name);
        if (name !== 'nodeIKernelNodeMiscService') return service;
        return new Proxy(service, {
          get(target, name) {
            const invoke = Reflect.get(target, name);
            if (typeof invoke !== 'function' || (name !== 'writeClipboard' && name !== 'writeBitmapToClipboard')) {
              return invoke;
            }
            return function writeClipboard(request) {
              if (electron.app.commandLine.getSwitchValue('ozone-platform') === 'wayland') {
                try {
                  const reply = name === 'writeBitmapToClipboard'
                    ? writeImage(request?.picPath, electron)
                    : writeMessageElements(request?.msgElements, electron);
                  if (reply) return Promise.resolve(reply);
                } catch (error) {
                  return Promise.resolve({ result: 0, errMsg: error.message });
                }
              }
              return Reflect.apply(invoke, target, arguments);
            };
          },
        });
      },
    });
    // Webpack defines Z as a non-configurable getter on the original exports.
    descriptors.Z.get = () => dispatcher;
    module.exports = Object.create(Object.getPrototypeOf(module.exports), descriptors);
    return result;
  }

  Object.defineProperty(clipboardDispatchFactory, installed, { value: true });
  chunk.modules[99990] = clipboardDispatchFactory;
}

module.exports = { installWaylandClipboardWriter };
