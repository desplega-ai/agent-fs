import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import { AgentS3Client } from "../client.js";
import { parseListPage } from "../list-page.js";

// listObjects reads a plain list answer itself and leaves the rest to the SDK.
// The SDK on the same bytes is the reference for both.

let answers: Array<() => Response> = [];
let requests = 0;
const server = Bun.serve({ port: 0, fetch: () => answers[Math.min(requests++, answers.length - 1)]() });
afterAll(() => server.stop(true));
beforeEach(() => { requests = 0; });

const config = { region: "us-east-1", endpoint: `http://127.0.0.1:${server.port}` };
const keys = { accessKeyId: "test", secretAccessKey: "test" };
const ours = new AgentS3Client({ provider: "s3", bucket: "b", ...config, ...keys });
const sdk = new S3Client({ ...config, credentials: keys, forcePathStyle: true });

const xml = (body: string) => () => new Response(body, { headers: { "content-type": "application/xml" } });
const list = (inner: string) =>
  `<?xml version="1.0" encoding="UTF-8"?>\n<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>b</Name><Prefix>p/</Prefix><IsTruncated>false</IsTruncated>${inner}</ListBucketResult>`;
const entry = (key: string, extra = "") =>
  `<Contents><Key>${key}</Key><LastModified>2026-12-24T10:00:00.123Z</LastModified><ETag>&quot;abc&quot;</ETag><Size>12</Size>${extra}<StorageClass>STANDARD</StorageClass></Contents>`;

async function expectSameAsSdk(body: string) {
  answers = [xml(body)];
  const reference = await sdk.send(new ListObjectsV2Command({ Bucket: "b", Prefix: "p/" }));
  const listed = await ours.listObjects("p/");
  const { objects, prefixes } = listed;
  expect(objects).toEqual((reference.Contents ?? []).map((o) => ({ key: o.Key!, size: o.Size!, lastModified: o.LastModified!, etag: o.ETag })));
  expect(prefixes).toEqual([...new Set((reference.CommonPrefixes ?? []).map((p) => p.Prefix!))]);
  return listed;
}

describe("a list answer the reader knows", () => {
  const known = {
    "plain": list(entry("p/a.md") + entry("p/b.md")),
    "no entry": list(""),
    "escaped and non-ASCII names": list(["p/a &amp; b &lt;1&gt; &quot;q&quot; &apos;s&apos;.md", "p/&#38;#x26;&#x26;.md", "p/ héllo wörld 日本 🎉 .md", "p/100%25+x.md"].map((k) => entry(k)).join("")),
    "owner and checksum": list(entry("p/a.md", "<Owner><ID>1</ID><DisplayName>me</DisplayName></Owner><ChecksumAlgorithm>CRC32</ChecksumAlgorithm><ChecksumType>FULL_OBJECT</ChecksumType>")),
    "indented": list(entry("p/a.md")).replaceAll("><", ">\n  <"),
    "prefixes between, before and after entries": list(`<CommonPrefixes><Prefix>p/x/</Prefix></CommonPrefixes>${entry("p/a.md")}<CommonPrefixes><Prefix>p/y &amp; z/</Prefix></CommonPrefixes>${entry("p/b.md")}<CommonPrefixes><Prefix>p/z/</Prefix></CommonPrefixes>`),
    "a store that answers with encoding-type=url": list(`<EncodingType>url</EncodingType>${entry("p/a%20b%2Bc%26.md")}`),
    "control characters": list(entry("p/a&#1;b&#x7f;c&#13;d&#9;e&#10;f.md")),
    "CRLF between elements": list(entry("p/a.md")).replaceAll("><", ">\r\n<"),
    "no etag": list(entry("p/a.md").replace(/<ETag>.*<\/ETag>/, "")),
  };
  for (const [name, body] of Object.entries(known)) {
    test(name, async () => {
      expect(parseListPage(body)).toBeDefined();
      await expectSameAsSdk(body);
    });
  }
});

test("generated names", async () => {
  // Fixed seed: the names are the same in every run.
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % n;
  const alphabet = [..."ab/ +&<>\"'%#;=?\\.-_~", "\t", "\n", "\r", "\u0001", "\u007f", "é", "日", "\u200b", "\u2028", "🎉", "&amp;", "%2F", "]]"];
  const escapes: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" };
  const named = (c: string) => escapes[c] ?? c;
  const decimal = (c: string) => `&#${c.charCodeAt(0)};`;
  const hex = (c: string) => `&#x${c.charCodeAt(0).toString(16).toUpperCase()};`;
  for (let page = 0; page < 60; page++) {
    const names = Array.from({ length: random(40) }, () =>
      "p/" + Array.from({ length: 1 + random(20) }, () => alphabet[random(alphabet.length)]).join("") + "z");
    const escape = [named, decimal, hex][page % 3];
    const text = (name: string) => name.replace(/[&<>"'\u0000-\u001f\u007f]/g, (c) => (c < " " || c === "\u007f" ? decimal(c) : escape(c)));
    const inner = names.map((name) => random(4) === 0 ? `<CommonPrefixes><Prefix>${text(name)}</Prefix></CommonPrefixes>` : entry(text(name))).join("");
    const body = list(inner).replace("<IsTruncated>", `<KeyCount>${names.length}</KeyCount><IsTruncated>`);
    expect(parseListPage(body)).toBeDefined();
    const { objects, prefixes } = await expectSameAsSdk(body);
    expect([...objects.map((o) => o.key), ...prefixes].sort()).toEqual([...new Set(names)].sort());
  }
});

describe("anything else goes to the SDK", () => {
  const unknown = {
    "comment": list(`<!-- <Contents> -->${entry("p/a.md")}`),
    "CDATA": list(entry("<![CDATA[p/a & b.md]]>")),
    "attribute": list(entry("p/a.md").replace("<Key>", '<Key a="1">')),
    "date with an offset": list(entry("p/a.md").replace("10:00:00.123Z", "10:00:00+01:00")),
  };
  for (const [name, body] of Object.entries(unknown)) {
    test(name, async () => {
      expect(parseListPage(body)).toBeUndefined();
      expect((await expectSameAsSdk(body)).objects).toHaveLength(1);
    });
  }

  test("a cut-off answer is an error, not a short list", async () => {
    const cut = list(entry("p/a.md") + entry("p/b.md")).slice(0, -60);
    expect(parseListPage(cut)).toBeUndefined();
    answers = [xml(cut)];
    await expect(ours.listObjects("p/")).rejects.toThrow();
  });

  test("an error answer keeps its code, and a 503 is retried", async () => {
    const error = (status: number, code: string) => () =>
      new Response(`<Error><Code>${code}</Code><Message>no</Message></Error>`, { status, headers: { "content-type": "application/xml" } });
    answers = [error(403, "AccessDenied")];
    await expect(ours.listObjects("p/")).rejects.toMatchObject({ name: "AccessDenied" });

    requests = 0;
    answers = [error(503, "SlowDown"), xml(list(entry("p/a.md")))];
    expect((await ours.listObjects("p/")).objects).toHaveLength(1);
    expect(requests).toBe(2);
  });
});

test("a truncated answer asks for the next page", async () => {
  const first = list(entry("p/a.md")).replace("<IsTruncated>false</IsTruncated>", "<IsTruncated>true</IsTruncated><NextContinuationToken>a&amp;b==</NextContinuationToken>");
  expect(parseListPage(first)).toMatchObject({ isTruncated: true, nextToken: "a&b==" });
  answers = [xml(first), xml(list(entry("p/b.md")))];
  expect((await ours.listObjects("p/")).objects.map((o) => o.key)).toEqual(["p/a.md", "p/b.md"]);
  expect(requests).toBe(2);
});
