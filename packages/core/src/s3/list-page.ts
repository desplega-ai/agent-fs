import { ListObjectsV2Command, type ListObjectsV2CommandInput, type S3Client } from "@aws-sdk/client-s3";
import type { S3Object } from "../storage/adapter.js";

export interface ListPage {
  objects: S3Object[];
  prefixes: string[];
  isTruncated: boolean;
  nextToken?: string;
}

const EMPTY_PAGE = Buffer.from("<ListBucketResult></ListBucketResult>");
const ISO_DATE = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/;
const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

/** Text of the first `<tag>` in `xml`, or undefined. No list field contains another element. */
function field(xml: string, tag: string): string | undefined {
  const start = xml.indexOf(`<${tag}>`);
  if (start === -1) return undefined;
  const end = xml.indexOf(`</${tag}>`, start);
  if (end === -1) return undefined;
  const text = xml.slice(start + tag.length + 2, end);
  if (!text.includes("&")) return text;
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|(\w+));/gi, (_, hex, dec, name) =>
    name ? ENTITIES[name] ?? "" : String.fromCharCode(hex ? parseInt(hex, 16) : Number(dec)));
}

/**
 * Reads a ListObjectsV2 answer. The SDK's own XML parser (`parseXML` in
 * @aws-sdk/xml-builder) takes one step per character: about 20 ms of CPU for a
 * full page of 1,000 keys, on the thread that answers requests. The SDK has no
 * setting to replace it.
 *
 * Returns undefined for anything a plain list answer does not have (comments,
 * CDATA, namespace prefixes, attributes, an entry without its fields), so that
 * the SDK's parser reads it.
 */
export function parseListPage(answer: string): ListPage | undefined {
  const xml = answer.replace(/\r\n?/g, "\n"); // XML line ends; a real CR in a name arrives as &#13;
  if (!xml.trimEnd().endsWith("</ListBucketResult>")) return undefined;
  if (/<!|<\/?\w+:|<(?:Contents|CommonPrefixes|IsTruncated|NextContinuationToken|Key|LastModified|ETag|Size)[\s/]/.test(xml)) return undefined;

  const objects: S3Object[] = [];
  const [head, ...entries] = xml.split("<Contents>");
  let rest = head;
  for (const entry of entries) {
    const end = entry.indexOf("</Contents>");
    const key = field(entry, "Key");
    const size = field(entry, "Size");
    const modified = field(entry, "LastModified");
    if (end === -1 || !key?.trim() || !size || !/^\d+$/.test(size) || !modified || !ISO_DATE.test(modified)) return undefined;
    objects.push({ key, size: Number(size), lastModified: new Date(modified), etag: field(entry, "ETag") });
    rest += entry.slice(end);
  }
  const prefixes: string[] = [];
  for (const entry of rest.split("<CommonPrefixes>").slice(1)) {
    const prefix = field(entry, "Prefix");
    if (!prefix?.trim()) return undefined;
    prefixes.push(prefix);
  }
  return { objects, prefixes, isTruncated: field(rest, "IsTruncated") === "true", nextToken: field(rest, "NextContinuationToken") };
}

/** One list request. The SDK signs, sends and retries it, and reads every error and every page `parseListPage` refuses. */
export async function sendListPage(
  client: S3Client,
  input: ListObjectsV2CommandInput,
  abortSignal: AbortSignal
): Promise<ListPage> {
  let page: ListPage | undefined;
  const command = new ListObjectsV2Command(input);
  // Between the HTTP handler and the SDK's deserializer, which then gets an empty answer to read.
  command.middlewareStack.add((next) => async (args) => {
    page = undefined;
    const result = await next(args);
    const response = result.response as { statusCode: number; body: AsyncIterable<Uint8Array> | Uint8Array };
    if (response.statusCode === 200) {
      const chunks: Uint8Array[] = [];
      for await (const chunk of response.body as AsyncIterable<Uint8Array>) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      page = parseListPage(body.toString("utf8"));
      response.body = page ? EMPTY_PAGE : body;
    }
    return result;
  }, { step: "deserialize", priority: "low" });

  const result = await client.send(command, { abortSignal });
  return page ?? {
    objects: (result.Contents ?? []).map((obj) => ({
      key: obj.Key!,
      size: obj.Size ?? 0,
      lastModified: obj.LastModified ?? new Date(),
      etag: obj.ETag,
    })),
    prefixes: (result.CommonPrefixes ?? []).flatMap(({ Prefix }) => Prefix || []),
    isTruncated: result.IsTruncated ?? false,
    nextToken: result.NextContinuationToken,
  };
}
