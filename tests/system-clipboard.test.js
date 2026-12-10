"use strict";

const assert = require("node:assert/strict");
const {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  loadProfileKey,
  openSystemClipboard,
} = require("../system-clipboard.js");

const elementsType = "application/x-qq-electron-elements-v1";
const messagesType = "application/x-qq-electron-messages-v1";
const unsupported = { publish: async () => false, read: async () => false };
const noMessages = { result: 0, errMsg: "", msgInfos: [], text: "" };
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQrr8MAAIOAWYugpW1AAAAAElFTkSuQmCC",
  "base64",
);
const replacementPng = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGPUKHjHAAZMEIqBgQEAGuIBigA4jPMAAAAASUVORK5CYII=",
  "base64",
);
const nativeImage = {
  createFromBuffer(bytes) {
    const image = [png, replacementPng].find((fixture) =>
      fixture.equals(bytes),
    );
    return {
      isEmpty: () => !image,
      getSize: () => ({
        width: image?.readUInt32BE(16) ?? 0,
        height: image?.readUInt32BE(20) ?? 0,
      }),
      toPNG: () => Buffer.from(image ?? []),
    };
  },
};

function text(content, elementId = "") {
  return {
    elementType: 1,
    elementId,
    textElement: { content, atType: 0, atUid: "", atTinyId: "", atNtUid: "" },
  };
}

function copyFormats(formats) {
  const copy = {};
  for (const [type, bytes] of Object.entries(formats)) {
    assert.ok(Buffer.isBuffer(bytes), `${type} must be a Buffer`);
    copy[type] = Buffer.from(bytes);
  }
  return copy;
}

function rawOffer(selection, afterRead) {
  return {
    async publish(formats) {
      selection.formats = copyFormats(formats);
      return true;
    },
    async read(preferred) {
      const type = preferred.find((type) =>
        Object.hasOwn(selection.formats, type),
      );
      const entry = type
        ? { type, data: Buffer.from(selection.formats[type]) }
        : null;
      afterRead?.(type);
      return entry;
    },
  };
}

function electronClipboard(selection) {
  const readBuffer = (type) => Buffer.from(selection.formats[type] ?? []);
  return {
    has: (type) => Object.hasOwn(selection.formats, type),
    // Chromium exposes the private MIME names through has() even when it omits them from this list.
    availableFormats: () =>
      Object.keys(selection.formats).filter(
        (type) => !type.startsWith("application/x-qq-"),
      ),
    readBuffer,
    readText: () => readBuffer("text/plain").toString(),
    readHTML: () => readBuffer("text/html").toString(),
    readImage: () => nativeImage.createFromBuffer(readBuffer("image/png")),
    writeBuffer(type, bytes) {
      selection.formats = copyFormats({ [type]: bytes });
    },
    write({ text, html, image }) {
      const formats = {};
      if (text !== undefined) formats["text/plain"] = Buffer.from(text);
      if (html !== undefined)
        formats["text/html"] = Buffer.from(`<meta charset='utf-8'>${html}`);
      if (image) formats["image/png"] = image.toPNG();
      selection.formats = formats;
    },
  };
}

function tempDirectory(t) {
  const dir = mkdtempSync(join(tmpdir(), "qq-system-clipboard-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture(t) {
  const dir = tempDirectory(t);
  const sourcePath = join(dir, "private-cache.png");
  writeFileSync(sourcePath, png);
  const picture = {
    elementType: 2,
    elementId: "17",
    picElement: { sourcePath, thumbPath: new Map([[720, sourcePath]]) },
  };
  const selection = { formats: {} };
  function open({ electron = false, profile = "profile", afterRead } = {}) {
    const transport = electron
      ? { offer: unsupported, clipboard: electronClipboard(selection) }
      : { offer: rawOffer(selection, afterRead) };
    return openSystemClipboard({
      ...transport,
      nativeImage,
      key: loadProfileKey(join(dir, profile)),
      getTempDir: () => dir,
    });
  }
  return {
    dir,
    selection,
    open,
    picture,
    padded: [text("\r\n"), picture, text(" \n")],
  };
}

async function expectElements(service, elements) {
  assert.deepEqual(await service.wantParseClipboard(), {
    result: elements.length ? 1 : 0,
    errMsg: "",
    msgElements: elements,
  });
}

test("a padded QQ image replaces external text for another QQ instance", async (t) => {
  const { selection, open, padded } = fixture(t);
  const writer = open(),
    reader = open();
  selection.formats = { "text/plain": Buffer.from("before QQ") };
  await expectElements(reader, [text("before QQ")]);

  assert.deepEqual(await writer.writeClipboard("image", padded), {
    callId: "image",
    result: 1,
    errMsg: "",
  });
  const { [elementsType]: record, ...visible } = selection.formats;
  assert.ok(Buffer.isBuffer(record));
  assert.deepEqual(visible, { "image/png": png });
  await expectElements(reader, padded);
});

test("external text replaces a padded QQ image, then history restores the original offer", async (t) => {
  const { selection, open, padded } = fixture(t);
  const writer = open(),
    reader = open();
  await writer.writeClipboard("first", padded);
  await expectElements(reader, padded);
  const saved = copyFormats(selection.formats);

  selection.formats = { "text/plain;charset=utf-8": Buffer.from("外部 text") };
  await expectElements(writer, [text("外部 text")]);
  await expectElements(reader, [text("外部 text")]);
  await writer.writeClipboard("later", [text("new QQ copy")]);
  selection.formats = saved;
  await expectElements(open(), padded);
});

test("text and mixed copies keep QQ element IDs and order while exposing the caption and image", async (t) => {
  const { selection, open, picture } = fixture(t);
  const writer = open(),
    reader = open();
  const caption = text("Look here", "18");
  await writer.writeClipboard("text", [caption]);
  assert.equal(selection.formats["text/plain"].toString(), "Look here");
  await expectElements(reader, [caption]);

  const mixed = [caption, picture, text("!", "19")];
  await writer.writeClipboard("mixed", mixed);
  await expectElements(reader, mixed);
  assert.deepEqual(await reader.wantParseMultiClipboard(), noMessages);
  assert.equal(selection.formats["text/plain"].toString(), "Look here!");
  assert.deepEqual(selection.formats["image/png"], png);
  assert.ok(
    selection.formats["text/html"].includes(
      `data:image/png;base64,${png.toString("base64")}`,
    ),
  );
  for (const [type, bytes] of Object.entries(selection.formats)) {
    if (type !== elementsType)
      assert.ok(!bytes.includes(picture.picElement.sourcePath), type);
  }
});

for (const backend of ["raw offer", "Electron"]) {
  test(`${backend} preserves both messages for a multi-message read and the summary for an ordinary paste`, async (t) => {
    const { selection, open } = fixture(t);
    const electron = backend === "Electron";
    const writer = open({ electron });
    const readers = [open(), open({ electron: true })];
    const msgInfos = [
      { msgId: "21", msgSeq: 21n },
      { msgId: "22", msgSeq: 22n },
    ];
    const srcContact = { chatType: 2, peerUid: "group", guildId: "" };
    const summary = "two messages";
    const html = "<p>two messages</p>";
    const reply = await writer.writeMultiClipboard(
      "multi",
      msgInfos,
      srcContact,
      summary,
      html,
    );
    assert.deepEqual(reply, { callId: "multi", result: 1, errMsg: "" });
    assert.equal(Object.hasOwn(selection.formats, messagesType), !electron);
    assert.equal(selection.formats["text/plain"].toString(), summary);
    assert.ok(selection.formats["text/html"].includes(html));
    for (const reader of readers) {
      assert.deepEqual(await reader.wantParseMultiClipboard(), {
        result: 1,
        errMsg: "",
        msgInfos,
        srcContact,
        text: summary,
      });
      await expectElements(reader, [text(summary)]);
    }
    selection.formats = { "text/plain": Buffer.from(summary) };
    for (const reader of readers)
      assert.deepEqual(await reader.wantParseMultiClipboard(), noMessages);
  });
}

for (const change of ["deleted", "overwritten"]) {
  test(`both readers restore the copied PNG after its QQ source is ${change}`, async (t) => {
    const { open, picture } = fixture(t);
    const { sourcePath } = picture.picElement;
    const caption = text("original caption", "42");
    const reply = await open().writeClipboard("picture", [caption, picture]);
    assert.equal(reply.result, 1, reply.errMsg);
    if (change === "deleted") rmSync(sourcePath);
    else writeFileSync(sourcePath, replacementPng);

    for (const reader of [open(), open({ electron: true })]) {
      const { result, errMsg, msgElements } = await reader.wantParseClipboard();
      assert.equal(result, 1, errMsg);
      assert.equal(msgElements.length, 2);
      assert.deepEqual(msgElements[0], caption);
      const restored = msgElements[1];
      assert.equal(restored.elementId, picture.elementId);
      assert.notEqual(restored.picElement.sourcePath, sourcePath);
      assert.deepEqual(readFileSync(restored.picElement.sourcePath), png);
    }
  });
}

test("an external PNG replacing the offer during restoration pastes with its own pixels and no QQ caption", async (t) => {
  const { selection, open, picture } = fixture(t);
  const reply = await open().writeClipboard("picture", [
    text("old caption"),
    picture,
  ]);
  assert.equal(reply.result, 1, reply.errMsg);
  rmSync(picture.picElement.sourcePath);
  const reader = open({
    afterRead(type) {
      if (type === elementsType)
        selection.formats = { "image/png": replacementPng };
    },
  });
  const { result, errMsg, msgElements } = await reader.wantParseClipboard();
  assert.equal(result, 1, errMsg);
  assert.equal(msgElements.length, 1);
  assert.equal(msgElements[0].elementId, "");
  assert.deepEqual(
    readFileSync(msgElements[0].picElement.sourcePath),
    replacementPng,
  );
});

test("the bitmap viewer gets 0 on success and -1 for a missing image", async (t) => {
  const { selection, open, picture } = fixture(t);
  const writer = open();
  const { sourcePath } = picture.picElement;
  assert.deepEqual(await writer.writeBitmapToClipboard(sourcePath), {
    callId: "",
    result: 0,
    errMsg: "",
  });
  assert.deepEqual(selection.formats["image/png"], png);
  await expectElements(open(), [
    {
      elementId: "0",
      elementType: 2,
      picElement: { sourcePath, picSubType: 0 },
    },
  ]);
  const saved = copyFormats(selection.formats);
  const failure = await writer.writeBitmapToClipboard(sourcePath + ".missing");
  assert.equal(failure.result, -1);
  assert.match(failure.errMsg, /\S/);
  assert.deepEqual(selection.formats, saved);
});

test("foreign-profile and damaged private records fall back to the current public data", async (t) => {
  const { selection, open } = fixture(t);
  const writer = open();
  await writer.writeClipboard("text", [text("visible", "private-id")]);
  await expectElements(open({ profile: "other" }), [text("visible")]);

  const damaged = Buffer.from(selection.formats[elementsType]);
  damaged[damaged.length - 1] ^= 1;
  selection.formats = {
    [elementsType]: damaged,
    "text/plain": Buffer.from("restored label"),
  };
  await expectElements(writer, [text("restored label")]);
  selection.formats = { [elementsType]: damaged };
  await expectElements(writer, []);
});

test("raw and Electron readers recover mixed copies across backends and from history", async (t) => {
  const { selection, open, picture } = fixture(t);
  const writer = open({ electron: true });
  const reader = open({ electron: true });
  const rawMixed = [text("raw caption", "41"), picture];
  await open().writeClipboard("raw", rawMixed);
  await expectElements(reader, rawMixed);
  const mixed = [text("caption", "42"), picture];
  await writer.writeClipboard("electron", mixed);
  const saved = copyFormats(selection.formats);
  assert.deepEqual(Object.keys(saved).sort(), [
    "image/png",
    "text/html",
    "text/plain",
  ]);
  assert.deepEqual(saved["image/png"], png);
  assert.equal(saved["text/plain"].toString(), "caption");
  assert.ok(!saved["text/html"].includes(picture.picElement.sourcePath));

  selection.formats = { "text/plain": Buffer.from("outside") };
  await expectElements(reader, [text("outside")]);
  selection.formats = saved;
  await expectElements(reader, mixed);
  await expectElements(open(), mixed);
  const foreign = open({ electron: true, profile: "other" });
  const { result, msgElements } = await foreign.wantParseClipboard();
  assert.equal(result, 1);
  assert.equal(msgElements.length, 1);
  const imported = msgElements[0].picElement.sourcePath;
  assert.notEqual(imported, picture.picElement.sourcePath);
  assert.deepEqual(readFileSync(imported), png);
});

test("Electron publishes a padded file-only selection as a URI list", async (t) => {
  const { dir, selection, open } = fixture(t);
  const filePath = join(dir, "receipt #1.txt");
  writeFileSync(filePath, "receipt");
  const file = { elementType: 3, fileElement: { filePath } };
  selection.formats = { "text/plain": Buffer.from("previous selection") };
  const reply = await open({ electron: true }).writeClipboard("file", [
    text("\n"),
    file,
  ]);
  assert.equal(reply.result, 1, reply.errMsg);
  assert.deepEqual(selection.formats, {
    "text/uri-list": Buffer.from(`${pathToFileURL(filePath).href}\r\n`),
  });
  const { msgElements } = await open().wantParseClipboard();
  assert.deepEqual(
    msgElements.map((el) => el.fileElement.filePath),
    [filePath],
  );
});

test("editing either the visible Electron HTML or its companion text invalidates the private record", async (t) => {
  const { selection, open } = fixture(t);
  const reader = open({ electron: true });
  const original = [text("original", "private-id")];
  await open({ electron: true }).writeClipboard("text", original);
  await expectElements(reader, original);
  const saved = copyFormats(selection.formats);
  selection.formats = { ...saved, "text/plain": Buffer.from("changed") };
  await expectElements(reader, [text("changed")]);
  const edited = saved["text/html"]
    .toString()
    .replace(">original<", ">edited<");
  selection.formats = { ...saved, "text/html": Buffer.from(edited) };
  await expectElements(reader, [text("original")]);
});

test("a new profile persists a private 32-byte key for subsequent opens", (t) => {
  const profile = join(tempDirectory(t), "new-profile");
  const file = join(profile, "clipboard.key");
  const key = loadProfileKey(profile);
  assert.equal(key.length, 32);
  assert.equal(statSync(profile).mode & 0o777, 0o700);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.deepEqual(readFileSync(file), key);
  assert.deepEqual(loadProfileKey(profile), key);
});
