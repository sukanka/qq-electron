'use strict';

const clipboardMethods = [
  'writeClipboard', 'writeBitmapToClipboard', 'writeMultiClipboard',
  'wantParseClipboard', 'wantParseMultiClipboard',
];
const sessionConstructors = new WeakMap();

function wrapSessionConstructor(NativeSession, getClipboardService) {
  const sessions = new WeakSet();
  const services = new WeakSet();

  function decorateService(service) {
    if (!service || typeof service !== 'object' || services.has(service)) return service;

    const methods = {};
    for (const name of clipboardMethods) {
      const nativeMethod = service[name];
      if (typeof nativeMethod !== 'function') continue;
      methods[name] = {
        configurable: true,
        writable: true,
        value(...args) {
          const clipboard = getClipboardService();
          return clipboard == null
            ? Reflect.apply(nativeMethod, this, args)
            : Reflect.apply(clipboard[name], clipboard, args);
        },
      };
    }
    Object.defineProperties(service, methods);
    services.add(service);
    return service;
  }

  function decorateSession(session) {
    const getMiscService = session?.getNodeMiscService;
    if (typeof getMiscService !== 'function' || sessions.has(session)) return session;

    Object.defineProperty(session, 'getNodeMiscService', {
      configurable: true,
      writable: true,
      value(...args) {
        return decorateService(Reflect.apply(getMiscService, this, args));
      },
    });
    sessions.add(session);
    return session;
  }

  function WrappedSession(...args) {
    const session = new.target
      ? Reflect.construct(NativeSession, args, new.target === WrappedSession ? NativeSession : new.target)
      : Reflect.apply(NativeSession, this, args);
    return decorateSession(session);
  }

  // QQ freezes the static factory and returns instances with its original prototype.
  Object.setPrototypeOf(WrappedSession, NativeSession);
  Object.defineProperties(WrappedSession, {
    name: { value: NativeSession.name },
    length: { value: NativeSession.length },
    prototype: Object.getOwnPropertyDescriptor(NativeSession, 'prototype'),
    getNTWrapperSession: {
      value(...args) {
        return decorateSession(NativeSession.getNTWrapperSession(...args));
      },
    },
  });
  return WrappedSession;
}

function installNativeClipboardService(addon, getClipboardService) {
  const NativeSession = addon?.NodeIQQNTWrapperSession;
  if (typeof NativeSession !== 'function' || typeof NativeSession.getNTWrapperSession !== 'function') {
    return false;
  }
  let wrapped = sessionConstructors.get(NativeSession);
  if (wrapped === NativeSession) return false;
  if (!wrapped) {
    if (typeof getClipboardService !== 'function') throw new TypeError('Expected getClipboardService');
    wrapped = wrapSessionConstructor(NativeSession, getClipboardService);
    sessionConstructors.set(NativeSession, wrapped);
    sessionConstructors.set(wrapped, wrapped);
  }
  addon.NodeIQQNTWrapperSession = wrapped;
  return true;
}

module.exports = { installNativeClipboardService };
