"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { fileURLToPath } = require("node:url");
const { messageFormats } = require("../clipboard-message-formats.js");
const {
  installClipboardPictureSource,
} = require("../clipboard-picture-source.js");

function picture(sourcePath, thumbPath) {
  return Object.freeze({
    elementType: 2,
    elementId: "0",
    picElement: Object.freeze({ sourcePath, thumbPath }),
  });
}

function fixture(argv = ["--ozone-platform=wayland"]) {
  const globalObject = { webpackChunkqq_chat: [] };
  const files = new Map();
  const writes = [];
  const success = { error: false };
  class ClipboardService {
    constructor() {
      this.msgElToMsgItem = {
        async getCorrectFilePath(source) {
          const path = await files.get(source);
          return { path: path || source, exist: Boolean(path) };
        },
      };
    }
    checkPicFilesExist() {}
    async resetPicSourcePath(elements) {
      const result = [];
      for (const element of elements) {
        if (element.elementType !== 2) result.push(element);
        else {
          const { exist, path } = await this.msgElToMsgItem.getCorrectFilePath(
            element.picElement.sourcePath,
          );
          if (exist)
            result.push({
              ...element,
              picElement: { ...element.picElement, sourcePath: path },
            });
        }
      }
      return result;
    }
  }
  const service = new ClipboardService();
  class CopyService {
    copyMsgs() {}
    copySingleMultiMsgs() {}
    async copyMsg(record, selected) {
      const elements = await service.resetPicSourcePath(
        selected ? [selected] : record.elements,
      );
      // QQ 44868.writeElements returns success even when reset filtered out every element.
      if (elements.length) writes.push(elements);
      return success;
    }
  }
  class MessageParser {
    getParser() {}
    removeBreakOfTextNextPic() {}
    async getMsgElements({ items }) {
      return items.map((item) =>
        item.type === "text"
          ? { elementType: 1, textElement: { content: item.text } }
          : picture(item.src),
      );
    }
  }
  const installed = installClipboardPictureSource({ globalObject, argv });
  function register(exports, requireQQ) {
    const chunk = [
      [1],
      {
        factory(module) {
          module.exports = exports;
        },
      },
    ];
    globalObject.webpackChunkqq_chat.push(chunk);
    chunk[1].factory({}, {}, requireQQ);
  }
  register({ default: ClipboardService });
  register({ Z: CopyService });
  register({ Z: MessageParser });
  return {
    register,
    actions: new CopyService(),
    parser: new MessageParser(),
    service,
    files,
    writes,
    success,
    globalObject,
    installed,
  };
}

test("stock empty-success branch and Wayland repair with the selected picture’s own thumbnail", async () => {
  const selected = picture(
    "",
    new Map([
      [198, "/thumb/small"],
      [720, "/thumb/large"],
    ]),
  );
  const record = { elements: [picture("/other"), selected] };
  for (const wayland of [false, true]) {
    const f = fixture([`--ozone-platform=${wayland ? "wayland" : "x11"}`]);
    for (const path of ["/thumb/small", "/thumb/large", "/other"])
      f.files.set(path, path);
    assert.equal(f.installed, wayland);
    assert.equal(await f.actions.copyMsg(record, selected), f.success);
    assert.deepEqual(
      f.writes.map((els) => els.map((el) => el.picElement.sourcePath)),
      wayland ? [["/thumb/large"]] : [],
    );
    assert.equal(selected.picElement.sourcePath, "");
    if (wayland)
      assert.equal(
        installClipboardPictureSource({
          globalObject: f.globalObject,
          argv: ["--ozone-platform=wayland"],
        }),
        false,
      );
  }
});

test("retains QQ resolution, element order and text when different pictures share an element ID", async () => {
  const f = fixture();
  f.files.set("/Ori/original.jpg", "/Thumb/qq-derived.jpg");
  f.files.set("/thumb/alternate", "/thumb/alternate");
  f.files.set("/cached/two words.jpg", "/cached/two words.jpg");
  const text = { elementType: 1, textElement: { content: "\n" } };
  const first = picture("/Ori/original.jpg", { 720: "/thumb/alternate" });
  const second = picture("", {
    720: "/missing",
    198: "appimg://cached/two%20words.jpg",
  });
  const third = picture("file:///thumb/alternate");
  const record = { elements: [first, text, second, third, picture("/gone")] };
  assert.equal(await f.actions.copyMsg(record), f.success);
  assert.deepEqual(
    f.writes[0].map(
      (el) => el.picElement?.sourcePath ?? el.textElement.content,
    ),
    [
      "/Thumb/qq-derived.jpg",
      "\n",
      "/cached/two words.jpg",
      "/thumb/alternate",
    ],
  );
  assert.equal(f.writes[0][1], text);
  assert.equal(first.picElement.sourcePath, "/Ori/original.jpg");
  assert.equal(second.picElement.sourcePath, "");
});

test("uses QQ's derived source before the original, file and single thumbnail paths", async () => {
  const f = fixture();
  const picElement = {
    sourcePath: "/Ori/photo",
    originalPath: "file:///original%20photo",
    filePath: "/file photo",
    thumbPath: "appimg://thumb%20photo",
  };
  const paths = [
    [picElement.sourcePath, "/Thumb/qq-derived"],
    ["/original photo", "/original photo"],
    ["/file photo", "/file photo"],
    ["/thumb photo", "/thumb photo"],
  ];
  for (const [source, path] of paths) f.files.set(source, path);
  for (const [source, path] of paths) {
    const [resolved] = await f.service.resetPicSourcePath([
      { elementType: 2, picElement },
    ]);
    assert.equal(resolved.picElement.sourcePath, path);
    f.files.delete(source);
  }
});

test("reports an unwritten picture only to its own copy action, including overlapping calls", async () => {
  const f = fixture();
  let finish;
  f.files.set(
    "/pending",
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  const pending = f.actions.copyMsg({ elements: [picture("/pending")] });
  const missing = picture("", { 720: "https://unrelated.invalid/image.png" });
  const record = { elements: [missing] };
  assert.deepEqual(await f.actions.copyMsg(record), { error: true });
  assert.deepEqual(await f.service.resetPicSourcePath(record.elements), []);
  assert.deepEqual(f.writes, []);
  finish("/pending");
  assert.equal(await pending, f.success);
  assert.equal(f.writes[0][0].picElement.sourcePath, "/pending");
});

test("editor copy reports a missing local picture and ignores unrelated window selections", async () => {
  const f = fixture();
  const req = { items: [{ type: "pic", src: "/unavailable" }], isCopy: true };
  const generated = await f.parser.getMsgElements(req);
  await assert.rejects(
    f.service.resetPicSourcePath(generated),
    /selected picture/,
  );
  assert.deepEqual(await f.service.resetPicSourcePath(generated), []);
  assert.deepEqual(
    await f.parser.getMsgElements({ items: [], isCopy: true }),
    [],
  );
  f.globalObject.getSelection = () =>
    assert.fail("looked outside the copy request");
  assert.deepEqual(
    await f.parser.getMsgElements({ items: [], isCopy: true }),
    [],
  );
  assert.deepEqual(
    await f.parser.getMsgElements({ items: [], isCopy: false }),
    [],
  );
  assert.deepEqual(f.writes, []);
});

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQrr8MAAIOAWYugpW1AAAAAElFTkSuQmCC",
  "base64",
);

function objectURL(t, bytes, type) {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  t.after(() => URL.revokeObjectURL(url));
  return url;
}

async function editorFixture(t, version) {
  const f = fixture();
  const dir = await mkdtemp(join(tmpdir(), "qq-selected-blob-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const saves = [];
  const loads = [];
  const requireQQ = (id) => {
    assert.equal(id, 47214);
    assert.ok(requireQQ.m[id]);
    return {
      async Me(blob) {
        const path = join(dir, `selected #${saves.length}`);
        saves.push(path);
        await writeFile(path, Buffer.from(await blob.arrayBuffer()));
        f.files.set(path, path);
        return path;
      },
    };
  };
  requireQQ.m = {};
  requireQQ.e = async (id) => {
    assert.equal(id, 17331);
    loads.push(id);
    requireQQ.m[47214] = true;
  };
  f.globalObject.fetch = fetch;
  f.globalObject.getSelection = () => assert.fail("used an ambient selection");

  // Both editors call their synchronous HTML parser from writeItems, then
  // pass its ordered items to the same write API. QQ drops blob URLs here.
  const clipboard = {
    htmlContentParser: {
      getPicItem(source, picSubType) {
        return source.startsWith("file:")
          ? [{ type: "pic", src: fileURLToPath(source), picSubType }]
          : [];
      },
      htmlToMsgItems(html) {
        const items = [];
        for (const [part, src] of html.matchAll(/<img src="([^"]+)">|[^<]+/g)) {
          if (src) items.push(...this.getPicItem(src, 7));
          else items.push({ type: "text", text: part });
        }
        return items;
      },
    },
    async writeItems(html) {
      const items = this.htmlContentParser.htmlToMsgItems(html);
      const parsed = await f.parser.getMsgElements({ isCopy: true, items });
      const elements = await f.service.resetPicSourcePath(parsed);
      if (elements.length) f.writes.push(elements);
      return !f.success.error;
    },
  };
  class Plugin {
    static pluginName = "QQClipboard";
    init() {
      this.qqClipboard = clipboard;
    }
    created() {
      this.qqClipboard = clipboard;
    }
  }
  const old = version === "Ct";
  f.register(old ? { wl: Plugin } : { ClipboardPlugin: Plugin }, requireQQ);
  new Plugin()[old ? "init" : "created"]();
  return { ...f, clipboard, loads, saves };
}

for (const version of ["Ct", "pc"]) {
  test(`${version} copies selected blob bytes with captions in one QQ write`, async (t) => {
    const f = await editorFixture(t, version);
    const url = objectURL(t, png, "image/png");
    assert.deepEqual(f.clipboard.htmlContentParser.getPicItem(url, 7), []);
    assert.equal(
      await f.clipboard.writeItems(`left<img src="${url}">right`),
      true,
    );
    assert.deepEqual(f.loads, [17331]);
    assert.equal(f.saves.length, 1);
    assert.equal(f.writes.length, 1);
    const [left, image, right] = f.writes[0];
    assert.equal(left.textElement.content, "left");
    assert.equal(right.textElement.content, "right");
    assert.equal(image.picElement.sourcePath, f.saves[0]);
    const formats = messageFormats(f.writes[0]);
    assert.deepEqual(formats["image/png"], png);
    assert.equal(formats["text/plain"].toString(), "leftright");
    assert.match(formats["text/html"].toString(), /left<img [^>]+>right/);
    assert.deepEqual(f.clipboard.htmlContentParser.getPicItem(url, 7), []);
  });
}

test("copies repeated blob URLs once per source and keeps overlapping selections independent", async (t) => {
  const f = await editorFixture(t, "pc");
  const first = objectURL(t, png, "image/png");
  const gif = Buffer.from(
    "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==",
    "base64",
  );
  const second = objectURL(t, gif, "image/gif");
  const gate = Promise.withResolvers();
  const fetches = [];
  f.globalObject.fetch = async (url) => {
    fetches.push(url);
    if (url === first) await gate.promise;
    return fetch(url);
  };
  const blocked = f.clipboard.writeItems(`<img src="${first}">`);
  assert.equal(
    await f.clipboard.writeItems(
      `<img src="${second}"> between <img src="${second}">`,
    ),
    true,
  );
  assert.equal(f.writes.length, 1);
  const [a, caption, b] = f.writes[0];
  assert.equal(a.picElement.sourcePath, b.picElement.sourcePath);
  assert.deepEqual(await readFile(a.picElement.sourcePath), gif);
  assert.equal(caption.textElement.content, " between ");
  gate.resolve();
  assert.equal(await blocked, true);
  assert.deepEqual(fetches, [first, second]);
  assert.equal(f.writes.length, 2);
  assert.deepEqual(await readFile(f.writes[1][0].picElement.sourcePath), png);
});

test("an unavailable selected blob never publishes a partial caption or another picture", async (t) => {
  const f = await editorFixture(t, "Ct");
  const revoked = objectURL(t, png, "image/png");
  URL.revokeObjectURL(revoked);
  const empty = objectURL(t, [], "image/png");
  for (const url of [revoked, empty]) {
    await assert.rejects(f.clipboard.writeItems(`caption<img src="${url}">`));
  }
  assert.deepEqual(f.saves, []);
  assert.deepEqual(f.writes, []);
  const valid = objectURL(t, png, "image/png");
  f.files.set = () => {}; // File disappeared before QQ's final path check.
  await assert.rejects(
    f.clipboard.writeItems(`caption<img src="${valid}">`),
    /all selected pictures/,
  );
  assert.deepEqual(f.writes, []);
});

test("retains QQ rejections", async () => {
  const f = fixture();
  const failure = new Error("QQ source lookup failed");
  f.service.msgElToMsgItem.getCorrectFilePath = async () => {
    throw failure;
  };
  await assert.rejects(
    f.actions.copyMsg({ elements: [picture("/fixture")] }),
    (e) => e === failure,
  );
  assert.deepEqual(f.writes, []);
});
