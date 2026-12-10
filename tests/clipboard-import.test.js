"use strict";

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { createHash } = require("node:crypto");
const {
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rm,
  stat,
  symlink,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const {
  publicReadTypes,
  importClipboardData,
} = require("../clipboard-import.js");

// 3 × 2 images, including two-frame GIF and WebP and both simple WebP codecs.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAMAAAACCAIAAAASFvFNAAAAFElEQVR4nGPUKHjHAAZMEIqBgQEAGuIBigA4jPMAAAAASUVORK5CYII=",
  "base64",
);
const jpeg = Buffer.from(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAMDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCQAoYs/9k=",
  "base64",
);
const gif = Buffer.from(
  "R0lGODlhAwACAIEAAChw7gAAAAAAAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACgAAACwAAAAAAwACAAAIBgABCBwYEAAh+QQBCgABACwAAAAAAwACAIHdiCIAAAAAAAAAAAAIBgABCBwYEAA7",
  "base64",
);
const webpLossy = Buffer.from(
  "UklGRjwAAABXRUJQVlA4IDAAAADwAQCdASoDAAIAAUAmJaACdLoB+AAETAAA/uxw3/3Bx7Bx7Bx+9b/87BsS7XgAAAA=",
  "base64",
);
const webpLossless = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAkAAAAdQuKLUvf+BiOh/AAA=",
  "base64",
);
const webpAnimated = Buffer.from(
  "UklGRsYAAABXRUJQVlA4WAoAAAACAAAAAgAAAQAAQU5JTQYAAAAAAAAAAABBTk1GSAAAAAAAAAAAAAIAAAEAAGQAAAJWUDggMAAAADABAJ0BKgMAAgABQCYloAADcAD+7HDf//uDj/+4OP/7g4/ZN//+dg/+9H/pj4zAAEFOTUZKAAAAAAAAAAAAAgAAAQAAZAAAAFZQOCAyAAAANAEAnQEqAwACAAAAJiWgAANwAP7pIh//9jN//07v/+nd/bo//+hJ//wSf/8En7gAAAA=",
  "base64",
);

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(), "qq-clipboard-import-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function text(content) {
  return {
    elementType: 1,
    elementId: "",
    textElement: { content, atType: 0, atUid: "", atTinyId: "", atNtUid: "" },
  };
}

function digest(algorithm, data) {
  return createHash(algorithm).update(data).digest("hex");
}

test("ordered read targets retain image encodings, file lists and visible text ahead of HTML", () => {
  assert.equal(new Set(publicReadTypes).size, publicReadTypes.length);
  const offered = (...types) =>
    publicReadTypes.find((type) => types.includes(type));
  assert.equal(offered("image/png", "image/gif"), "image/gif");
  assert.equal(offered("text/plain", "text/uri-list"), "text/uri-list");
  assert.equal(offered("text/html", "image/png", "text/plain"), "image/png");
  assert.equal(
    offered("text/html", "text/plain", "UTF8_STRING"),
    "UTF8_STRING",
  );
  assert.equal(offered("text/html"), "text/html");
  for (const type of [
    "image/jpeg",
    "image/webp",
    "text/plain;charset=utf-8",
    "text/unicode",
  ]) {
    assert.equal(offered(type), type);
  }
});

test("plain text keeps whitespace, line breaks, literals and Unicode across clipboard encodings", async () => {
  const visible = " \t@猫 <b>&</b> 👩🏽‍💻\r\nfile:///unrelated\n ";
  const utf16 = Buffer.from(visible + "\0", "utf16le");
  for (const [type, data] of [
    ["text/plain", Buffer.from(visible)],
    ["UTF8_STRING", Buffer.from(visible)],
    ["TEXT", Buffer.from(visible)],
    ['TEXT/PLAIN; Charset="UTF-8"', Buffer.from("\ufeff" + visible + "\0")],
    ["text/unicode", utf16],
    ["text/plain;charset=utf-16BE", Buffer.from(utf16).swap16()],
    [
      "text/plain",
      Buffer.concat([Buffer.from([0xfe, 0xff]), Buffer.from(utf16).swap16()]),
    ],
    ["text/plain", Buffer.concat([Buffer.from([0xff, 0xfe]), utf16])],
  ]) {
    assert.deepEqual(
      await importClipboardData({ type, data }),
      [text(visible)],
      type,
    );
  }
  assert.deepEqual(
    await importClipboardData({
      type: "STRING",
      data: Buffer.from([0xff, 0xfe, 0xe9, 0x85]),
    }),
    [text("ÿþé\x85")],
  );
  assert.deepEqual(
    await importClipboardData({
      type: "text/plain",
      data: Buffer.from(" \r\n\t"),
    }),
    [text(" \r\n\t")],
  );
});

test("a current empty, unknown, malformed or HTML-only offer leaves QQ its DOM fallback", async () => {
  await importClipboardData({
    type: "text/plain",
    data: Buffer.from("old text"),
  });
  const options = { getTempDir: () => assert.fail("unexpected image write") };
  for (const offer of [
    {
      type: "text/html; charset=utf-8",
      data: Buffer.from('<p>new <img src="current"></p>'),
    },
    { type: "QQ_Unicode_RichEdit_Format", data: Buffer.from("opaque") },
    { type: "application/octet-stream", data: Buffer.from("opaque") },
    { type: "text/plain", data: Buffer.alloc(0) },
    { type: "text/plain", data: Buffer.from([0xff]) },
    { type: "text/unicode", data: Buffer.from([1]) },
    { type: "text/plain;charset=unknown", data: Buffer.from("x") },
    { type: "text/plain", data: "string" },
    { type: "text/uri-list", data: Buffer.from("# comment\r\n\r\n") },
    null,
  ]) {
    assert.deepEqual(await importClipboardData(offer, options), []);
  }
});

test("URI lists attach readable regular files and retain interleaved URLs in order", async (t) => {
  const dir = await directory(t);
  const alias = join(dir, "alias");
  const parent = join(dir, "files");
  await mkdir(parent);
  await symlink(parent, alias);
  const name = "猫 #%\n.png";
  const path = join(parent, name);
  const empty = join(parent, "empty file");
  await writeFile(path, png);
  await writeFile(empty, "");
  const url = pathToFileURL(join(alias, name)).href;
  const external = "https://example.org/%E7%8C%AB#section";
  const lines = [
    "# copied files",
    url,
    "",
    external,
    "mailto:case@Example.org",
    "# skip",
    pathToFileURL(empty).href,
  ];
  const elements = await importClipboardData({
    type: "text/uri-list",
    data: Buffer.from(lines.join("\r\n") + "\r\n"),
  });
  assert.deepEqual(
    elements.map((el) => el.elementType),
    [3, 1, 3],
  );
  assert.deepEqual(elements[0].fileElement, {
    filePath: path,
    fileName: name,
    fileSize: String(png.length),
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
  });
  assert.deepEqual(elements[1], text(external + "\nmailto:case@Example.org"));
  assert.equal(elements[2].fileElement.filePath, empty);
  assert.equal(elements[2].fileElement.fileSize, "0");
  for (const literal of [url, path]) {
    assert.deepEqual(
      await importClipboardData({
        type: "text/plain",
        data: Buffer.from(literal),
      }),
      [text(literal)],
    );
  }
});

test("unusable or ambiguous file URIs stay visible and cannot supply attachment paths", async (t) => {
  const dir = await directory(t);
  const file = join(dir, "actual");
  const url = pathToFileURL(file).href;
  await writeFile(file, "regular");
  await symlink(file, join(dir, "link"));
  execFileSync("mkfifo", [join(dir, "pipe")]);
  const entries = [
    pathToFileURL(dir).href,
    url + "-missing",
    pathToFileURL(join(dir, "link")).href,
    pathToFileURL(join(dir, "pipe")).href,
    "file:///dev/null",
    url + "/",
    url + "#frag",
    url + "?query",
    url + "%00",
    url + "%",
    url.replace("/actual", "%2Factual"),
    "file://elsewhere" + file,
    "file:relative",
    "file:/" + file.replaceAll("/", "\\"),
    "file:///" + file,
    file,
    "  " + url,
    url + "\0",
  ];
  assert.deepEqual(
    await importClipboardData({
      type: "text/uri-list",
      data: Buffer.from(entries.join("\n")),
    }),
    [text(entries.join("\n"))],
  );
});

test("pictures retain their encoded bytes, QQ type, size, dimensions and MD5 in private files", async (t) => {
  const dir = await directory(t);
  const calls = [];
  const options = {
    getTempDir: async () => dir,
    nativeImage: {
      createFromBuffer(data) {
        calls.push(data);
        return {
          isEmpty: () => false,
          getSize: () => ({ width: 3, height: 2 }),
        };
      },
    },
  };
  for (const [type, data, ext, picType] of [
    ["image/png", png, "png", 1001],
    ["image/jpeg", jpeg, "jpg", 1000],
    ["image/gif", gif, "gif", 2000],
    ...[webpLossy, webpLossless, webpAnimated].map((bytes) => [
      "image/webp",
      bytes,
      "webp",
      1002,
    ]),
  ]) {
    const fileName = digest("sha256", data) + "." + ext;
    const sourcePath = join(dir, fileName);
    assert.deepEqual(await importClipboardData({ type, data }, options), [
      {
        elementType: 2,
        elementId: "",
        picElement: {
          fileName,
          sourcePath,
          md5HexStr: digest("md5", data),
          fileSize: String(data.length),
          picWidth: 3,
          picHeight: 2,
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
    ]);
    assert.deepEqual(await readFile(sourcePath), data);
    const metadata = await stat(sourcePath);
    assert.ok(metadata.isFile());
    assert.equal(metadata.mode & 0o777, 0o600);
  }
  assert.deepEqual(calls, [png, jpeg]);
});

test("invalid images and failed decodes leave the private directory unallocated", async () => {
  const getTempDir = () => assert.fail("unexpected temp directory");
  const headerOnlyWebp = Buffer.from(webpAnimated.subarray(0, 30));
  headerOnlyWebp.writeUInt32LE(headerOnlyWebp.length - 8, 4);
  const emptyImage = { isEmpty: () => true };
  const badSize = {
    isEmpty: () => false,
    getSize: () => ({ width: 0, height: 2 }),
  };
  for (const [type, data, createFromBuffer] of [
    ["image/png", gif],
    ["image/jpeg", png],
    ["image/gif", Buffer.from("GIF89a")],
    ["image/gif", gif.subarray(0, 13)],
    ["image/webp", headerOnlyWebp],
    ["image/webp", webpLossy.subarray(0, 29)],
    ["image/webp", Buffer.alloc(30)],
    ["image/png", png, () => emptyImage],
    ["image/jpeg", jpeg, () => badSize],
    [
      "image/png",
      png,
      () => {
        throw new Error("decoder failed");
      },
    ],
  ]) {
    assert.deepEqual(
      await importClipboardData(
        { type, data },
        { nativeImage: { createFromBuffer }, getTempDir },
      ),
      [],
    );
  }
});

test("overlapping imports publish one complete image and a repeat reuses the same file", async (t) => {
  const dir = await directory(t);
  const options = { getTempDir: () => dir };
  const input = Buffer.from(gif);
  const imports = Array.from({ length: 8 }, () =>
    importClipboardData({ type: "image/gif", data: input }, options),
  );
  input.fill(0);
  const results = await Promise.all(imports);
  const { fileName, sourcePath } = results[0][0].picElement;
  assert.ok(
    results.every(([element]) => element.picElement.sourcePath === sourcePath),
  );
  assert.deepEqual(await readdir(dir), [fileName]);
  assert.deepEqual(await readFile(sourcePath), gif);
  const before = await stat(sourcePath, { bigint: true });
  await importClipboardData({ type: "image/gif", data: gif }, options);
  const after = await stat(sourcePath, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs);
  await writeFile(sourcePath, Buffer.alloc(gif.length));
  await importClipboardData({ type: "image/gif", data: gif }, options);
  assert.deepEqual(await readFile(sourcePath), gif);
  assert.deepEqual(await readdir(dir), [fileName]);
});

test("a symlink at the image cache path cannot redirect a paste", async (t) => {
  const dir = await directory(t);
  const other = join(dir, "other");
  await writeFile(other, "untouched");
  await symlink(other, join(dir, digest("sha256", gif) + ".gif"));
  await assert.rejects(
    importClipboardData(
      { type: "image/gif", data: gif },
      { getTempDir: () => dir },
    ),
    { code: "ELOOP" },
  );
  assert.equal(await readFile(other, "utf8"), "untouched");
});

test("a partial write never appears at the published path, cleans up and allows a retry", async (t) => {
  const dir = await directory(t);
  const offer = { type: "image/gif", data: gif };
  const options = { getTempDir: () => dir };
  const sourcePath = join(dir, digest("sha256", gif) + ".gif");
  const handle = await open(dir, "r");
  const prototype = Object.getPrototypeOf(handle);
  await handle.close();
  t.mock.method(
    prototype,
    "writeFile",
    async function (data) {
      await this.write(data.subarray(0, 12));
      await assert.rejects(stat(sourcePath), { code: "ENOENT" });
      throw new Error("simulated write failure");
    },
    { times: 1 },
  );
  await assert.rejects(
    importClipboardData(offer, options),
    /simulated write failure/,
  );
  assert.deepEqual(await readdir(dir), []);
  await importClipboardData(offer, options);
  assert.deepEqual(await readFile(sourcePath), gif);
});
