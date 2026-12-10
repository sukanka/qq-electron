"use strict";

const assert = require("node:assert/strict");
const { mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { messageFormats } = require("../clipboard-message-formats.js");

// Three encodings of the same 1x1 RGB pixel.
const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQrr8MAAIOAWYugpW1AAAAAElFTkSuQmCC",
  "base64",
);
const gif = Buffer.from(
  "R0lGODdhAQABAIEAABN/0wAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw==",
  "base64",
);
const webp = Buffer.from(
  "UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQv050uv+BiOh/AAA=",
  "base64",
);

const text = (content) => ({
  elementType: 1,
  textElement: { content, atType: 0 },
});
const picture = (sourcePath, fields) => ({
  elementType: 2,
  elementId: "0",
  picElement: { sourcePath, ...fields },
});
const file = (fileName, filePath) => ({
  elementType: 3,
  fileElement: { fileName, filePath, fileUuid: "private-file-id" },
});
const card = (data) => ({
  elementType: 10,
  arkElement: { bytesData: JSON.stringify(data) },
});
const dataURL = (mime, bytes) =>
  `data:${mime};base64,${bytes.toString("base64")}`;

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "qq-message-formats-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return (name, bytes) => {
    const path = join(dir, name);
    writeFileSync(path, bytes);
    return path;
  };
}

function decoder(...paths) {
  const decoded = [];
  const encoded = [];
  return {
    decoded,
    encoded,
    createFromPath(path) {
      decoded.push(path);
      return {
        isEmpty: () => !paths.includes(path),
        toPNG() {
          encoded.push(path);
          return png;
        },
      };
    },
  };
}

test("plain text runs and mention display text keep exact UTF-8 bytes, including whitespace-only text", () => {
  const mention = {
    elementType: 1,
    textElement: { content: "@阿青", atType: 2, atNtUid: "private-uid" },
  };
  const formats = messageFormats([
    text("  <你好>\r"),
    text("\n"),
    mention,
    text(" 👩🏽‍💻\n\t"),
  ]);
  assert.equal(Object.getPrototypeOf(formats), Object.prototype);
  assert.deepEqual(Object.keys(formats).sort(), [
    "text/plain",
    "text/plain;charset=utf-8",
  ]);
  assert.deepEqual(
    formats["text/plain"],
    Buffer.from("  <你好>\r\n@阿青 👩🏽‍💻\n\t"),
  );
  assert.equal(formats["text/plain;charset=utf-8"], formats["text/plain"]);
  assert.equal(messageFormats([text("\n")])["text/plain"].toString(), "\n");
  for (const elements of [
    undefined,
    [],
    [null, { elementType: 99, elementId: "private-id" }],
  ]) {
    assert.deepEqual(messageFormats(elements), {});
  }
});

test("a picture with QQ newline padding offers just one native PNG", (t) => {
  const path = fixture(t)("cache #% 蓝", gif);
  const nativeImage = decoder(path);
  const pic = picture(pathToFileURL(path).href, {
    thumbPath: { 720: "/unused" },
  });
  const pictures = [];
  const formats = messageFormats(
    [text("\r\n"), pic, text(" \n")],
    nativeImage,
    (index, image) => {
      pictures.push([index, image]);
    },
  );
  rmSync(path);
  assert.deepEqual(formats, { "image/png": png });
  assert.deepEqual(pictures, [[1, { path, mime: "image/png", bytes: png }]]);
  assert.equal(pictures[0][1].bytes, formats["image/png"]);
  assert.deepEqual(nativeImage.decoded, [path]);
  assert.deepEqual(nativeImage.encoded, [path]);
});

test("caption, picture and face stay in order with escaped HTML and one PNG encoding", (t) => {
  const path = fixture(t)("private-cache-name", gif);
  const nativeImage = decoder(path);
  const pic = picture(path, {
    summary: '一张 "A&B" <图>\'',
    md5HexStr: "private-hash",
    fileUuid: "private-uuid",
  });
  const caption = "  <b>标题</b> & 你好\r";
  const elements = [
    text(caption),
    text("\n"),
    pic,
    text("\n"),
    { elementType: 6, faceElement: { faceText: "[微笑]" } },
  ];
  const formats = messageFormats(elements, nativeImage);
  assert.deepEqual(formats["image/png"], png);
  assert.deepEqual(nativeImage.encoded, [path]);
  assert.equal(formats["text/plain"].toString(), caption + "\n\n[微笑]");
  assert.ok(
    formats["text/html"]
      .toString()
      .includes(
        "  &lt;b&gt;标题&lt;/b&gt; &amp; 你好<br>" +
          `<img src="${dataURL("image/png", png)}" alt="一张 &quot;A&amp;B&quot; &lt;图&gt;&#39;">` +
          "<br>[微笑]",
      ),
  );
  assert.doesNotMatch(formats["text/html"].toString(), /private-|file:\/\//);
});

test("multiple pictures use their own sources, largest available thumbnails and ordered data URLs", (t) => {
  const write = fixture(t);
  const large = write("larger #1", png);
  const small = write("smaller", png);
  const other = write("other cache", gif);
  const nativeImage = decoder(large, small);
  const appimg = pathToFileURL(large).href.replace("file:///", "appimg://");
  const first = picture("", {
    thumbPath: new Map([
      [198, small],
      [720, appimg],
    ]),
  });
  const second = picture("", {
    thumbPath: { 720: other + ".missing", 198: pathToFileURL(other).href },
  });
  const pictures = [];
  const formats = messageFormats(
    [first, text("\n"), picture(""), second, first],
    nativeImage,
    (index, image) => pictures.push([index, image]),
  );
  assert.deepEqual(Object.keys(formats), ["text/html"]);
  const sources = [
    ...formats["text/html"].toString().matchAll(/<img src="([^"]+)"/g),
  ].map((match) => match[1]);
  assert.deepEqual(pictures, [
    [0, { path: large, mime: "image/png", bytes: png }],
    [3, { path: other, mime: "image/gif", bytes: gif }],
    [4, { path: large, mime: "image/png", bytes: png }],
  ]);
  assert.deepEqual(
    sources,
    pictures.map(([, image]) => dataURL(image.mime, image.bytes)),
  );
  assert.equal(pictures[0][1].bytes, pictures[2][1].bytes);
  assert.deepEqual(nativeImage.decoded, [large, other + ".missing", other]);
  assert.deepEqual(nativeImage.encoded, [large]);
});

test("Electron can decode cached bytes when its path decoder fails", (t) => {
  const path = fixture(t)("no-extension", webp);
  const calls = [];
  const nativeImage = {
    createFromPath() {
      calls.push("path");
      throw new Error("unrecognized suffix");
    },
    createFromBuffer(bytes) {
      calls.push("buffer");
      assert.deepEqual(bytes, webp);
      return {
        isEmpty: () => false,
        toPNG() {
          calls.push("png");
          return png;
        },
      };
    },
  };
  assert.deepEqual(messageFormats([picture(path)], nativeImage), {
    "image/png": png,
  });
  assert.deepEqual(calls, ["path", "buffer", "png"]);
});

test("undecoded GIF and WebP retain their bytes and MIME in both standalone and HTML representations", (t) => {
  const write = fixture(t);
  const nativeImage = {
    createFromPath: () => ({ isEmpty: () => true }),
    createFromBuffer() {
      throw new Error("unsupported");
    },
  };
  for (const [mime, bytes] of [
    ["image/gif", gif],
    ["image/webp", webp],
  ]) {
    const path = write("misleading.png", bytes);
    const formats = messageFormats(
      [text("\n"), picture(path), text("\n")],
      nativeImage,
    );
    assert.deepEqual(Object.keys(formats).sort(), [mime, "text/html"]);
    assert.deepEqual(formats[mime], bytes);
    assert.ok(
      formats["text/html"].toString().includes(`src="${dataURL(mime, bytes)}"`),
    );
    assert.doesNotMatch(formats["text/html"].toString(), /<br>|image\/png/);
  }
});

test("files, including photos sent as files, offer CRLF-delimited URIs, names and escaped links", (t) => {
  const write = fixture(t);
  const one = write("猫 & #1.png", png);
  const two = write('file\n%".txt', "text");
  const name = `Tom & Jerry's "<猫>".png`;
  const urls = [one, two].map((path) => pathToFileURL(path).href);
  const nativeImage = decoder(one);
  const formats = messageFormats(
    [file(name, one), file("", urls[1]), file("pending.txt", "")],
    nativeImage,
    () => assert.fail("file attachment reported as a picture"),
  );
  assert.ok(Object.values(formats).every(Buffer.isBuffer));
  assert.deepEqual(
    formats["text/uri-list"],
    Buffer.from(urls.join("\r\n") + "\r\n"),
  );
  assert.equal(
    formats["text/plain"].toString(),
    [name, 'file\n%".txt', "pending.txt"].join("\n"),
  );
  const html = formats["text/html"].toString();
  assert.ok(
    html.includes(
      `<a href="${urls[0].replace("&", "&amp;")}">Tom &amp; Jerry&#39;s &quot;&lt;猫&gt;&quot;.png</a>`,
    ),
  );
  assert.ok(
    html.includes(
      `<a href="${urls[1]}">file<br>%&quot;.txt</a><br>pending.txt`,
    ),
  );
  assert.doesNotMatch(html, /private-file-id|<img/);
  assert.equal(formats["image/png"], undefined);
  assert.deepEqual(nativeImage.decoded, []);

  const mixed = messageFormats([picture(one), file(" ", two)], nativeImage);
  assert.equal(mixed["text/plain"].toString(), " ");
  assert.ok(
    mixed["text/html"].toString().includes(`<a href="${urls[1]}"> </a>`),
  );
});

test("public card links carry their label and HTTP(S) target, and rich text stays inert", () => {
  const target = "https://example.org/read?a=1&b=2";
  const linked = card({
    meta: {
      detail_1: { qqdocurl: target, title: "<读书>", appid: "private-app-id" },
    },
  });
  const unsafe = card({
    meta: {
      news: { title: "<script>title</script>", jumpUrl: "javascript:void(0)" },
    },
  });
  const formats = messageFormats([linked, text("\n"), unsafe]);
  assert.equal(
    formats["text/plain"].toString(),
    `<读书> (${target})\n<script>title</script>`,
  );
  assert.ok(
    formats["text/html"]
      .toString()
      .includes(
        '<a href="https://example.org/read?a=1&amp;b=2">&lt;读书&gt;</a>' +
          "<br>&lt;script&gt;title&lt;/script&gt;",
      ),
  );
  assert.doesNotMatch(
    formats["text/html"].toString(),
    /private-app-id|javascript:|<script>/,
  );
  assert.equal(formats["text/uri-list"], undefined);
  assert.equal(messageFormats([unsafe])["text/html"], undefined);
});

test("missing, nonlocal and disguised picture sources cannot turn padding or internal data into a public image", (t) => {
  const path = fixture(t)(
    "unrecognized.gif",
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  const nativeImage = decoder();
  const pic = picture("https://example.org/private-image", {
    thumbPath: new Map([
      [720, "file://remote/path"],
      [198, "file:///bad%00"],
      [0, path],
    ]),
  });
  assert.deepEqual(messageFormats([text("\n"), pic], nativeImage), {});
  assert.deepEqual(nativeImage.decoded, [path]);
  const formats = messageFormats([text("caption"), pic], nativeImage);
  assert.deepEqual(Object.keys(formats).sort(), [
    "text/plain",
    "text/plain;charset=utf-8",
  ]);
  assert.equal(formats["text/plain"].toString(), "caption");
  assert.deepEqual(
    messageFormats([file("visible name", "javascript:void(0)")]),
    {
      "text/plain": Buffer.from("visible name"),
      "text/plain;charset=utf-8": Buffer.from("visible name"),
    },
  );
});
