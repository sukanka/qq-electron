'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { installNativeClipboardService } = require('../native-clipboard-service.js');

const elements = [{ elementType: 2, picElement: { sourcePath: '/image.png' } }];
const messages = [{ msgId: '42' }];
const source = { chatType: 2, peerUid: 'source' };
const requests = {
  writeClipboard: ['single', elements],
  writeBitmapToClipboard: ['/image.png'],
  writeMultiClipboard: ['multi', messages, source, 'text', '<p>text</p>'],
  wantParseClipboard: [],
  wantParseMultiClipboard: [],
};

function nativeFixture() {
  const sessions = new Map();
  const nativeCalls = [];
  const nativeReply = Promise.resolve({ result: 1 });

  class MiscService {
    unrelated() { return this; }
  }
  for (const name of Object.keys(requests)) {
    Object.defineProperty(MiscService.prototype, name, {
      value(...args) {
        nativeCalls.push([this, name, args]);
        return nativeReply;
      },
    });
  }

  class Session {
    constructor(service) {
      this.service = service;
      this.createdBy = new.target;
    }
  }
  Object.defineProperty(Session, 'getNTWrapperSession', {
    value(id) {
      assert.equal(this, Session);
      return sessions.get(id);
    },
  });
  Object.defineProperty(Session.prototype, 'getNodeMiscService', {
    value() { return this.service; },
  });
  return { addon: { NodeIQQNTWrapperSession: Session }, Session, MiscService, sessions, nativeCalls, nativeReply };
}

test('all five calls use the current backend, preserve positional arguments and return its promise', () => {
  const { addon, Session, MiscService, sessions, nativeCalls, nativeReply } = nativeFixture();
  const service = new MiscService();
  const session = new Session(service);
  sessions.set('nt', session);
  let backend = null;
  let lookups = 0;
  installNativeClipboardService(addon, () => { lookups++; return backend; });
  assert.equal(addon.NodeIQQNTWrapperSession.getNTWrapperSession('nt'), session);
  assert.equal(session.getNodeMiscService(), service);
  assert.equal(service.unrelated, MiscService.prototype.unrelated);
  assert.equal(service.unrelated(), service);
  assert.equal(lookups, 0);

  for (const [name, args] of Object.entries(requests)) {
    assert.equal(service[name](...args), nativeReply);
    assert.deepEqual(nativeCalls.pop(), [service, name, args]);
  }
  const reply = Promise.resolve({ result: 0 });
  backend = {};
  for (const [name, expected] of Object.entries(requests)) {
    backend[name] = function (...args) {
      assert.equal(this, backend);
      assert.equal(args.length, expected.length);
      args.forEach((arg, index) => assert.equal(arg, expected[index]));
      return reply;
    };
    assert.equal(service[name](...expected), reply);
  }
  assert.equal(lookups, 10);
  assert.deepEqual(nativeCalls, []);
  const failure = new Error('clipboard unavailable');
  backend.writeClipboard = () => { throw failure; };
  assert.throws(() => service.writeClipboard(...requests.writeClipboard), error => error === failure);
});

test('preserves native construction, subclassing, the static factory and repeated loads', () => {
  const { addon, Session, MiscService, sessions } = nativeFixture();
  const originalFactory = Object.getOwnPropertyDescriptor(Session, 'getNTWrapperSession');
  const getBackend = () => null;
  assert.equal(installNativeClipboardService(addon, getBackend), true);
  const Wrapped = addon.NodeIQQNTWrapperSession;
  assert.equal(installNativeClipboardService(addon, getBackend), false);
  const alias = { NodeIQQNTWrapperSession: Session };
  assert.equal(installNativeClipboardService(alias, getBackend), true);
  assert.equal(alias.NodeIQQNTWrapperSession, Wrapped);
  assert.deepEqual(Object.getOwnPropertyDescriptor(Session, 'getNTWrapperSession'), originalFactory);
  assert.equal(Wrapped.prototype, Session.prototype);
  assert.throws(() => Wrapped(), TypeError);
  assert.equal(Wrapped.getNTWrapperSession('unknown'), undefined);
  const session = new Wrapped(null);
  assert.equal(session.createdBy, Session);
  assert.equal(session.getNodeMiscService(), null);
  class Derived extends Wrapped {}
  const derived = new Derived(new MiscService());
  assert.equal(derived.createdBy, Derived);
  assert.ok(derived instanceof Derived && derived instanceof Session);

  const existing = new Session(new MiscService());
  sessions.set('existing', existing);
  const retrieved = Wrapped.getNTWrapperSession('existing');
  assert.equal(retrieved, existing);
  assert.ok(retrieved instanceof Wrapped);
  assert.equal(retrieved.constructor, Session);
  assert.equal(installNativeClipboardService({}, getBackend), false);
});

test('decorates each returned session and service once, including fresh and shared services', () => {
  const { addon, Session, MiscService, sessions } = nativeFixture();
  const shared = new MiscService();
  sessions.set('one', new Session(shared));
  sessions.set('two', new Session(shared));
  installNativeClipboardService(addon, () => null);
  const Wrapped = addon.NodeIQQNTWrapperSession;
  const first = Wrapped.getNTWrapperSession('one');
  const getter = first.getNodeMiscService;
  assert.equal(Wrapped.getNTWrapperSession('one').getNodeMiscService, getter);
  assert.equal(first.getNodeMiscService(), shared);
  const write = shared.writeClipboard;
  assert.equal(Wrapped.getNTWrapperSession('two').getNodeMiscService(), shared);
  assert.equal(shared.writeClipboard, write);
  first.service = new MiscService();
  assert.equal(first.getNodeMiscService(), first.service);
  assert.ok(Object.hasOwn(first.service, 'writeClipboard'));
  assert.equal(first.service.unrelated, shared.unrelated);
});
