export type Span = {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  traceState?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  status: { code?: number; message?: string };
  attributes: Record<string, unknown>;
  events: Array<{ name: string; attributes: Record<string, unknown> }>;
};
export type Point = { count?: number; sum?: number; asDouble?: number; attributes: Record<string, unknown> };

export const SERVER = 2; // SPAN_KIND_SERVER in OTLP
export const CLIENT = 3; // SPAN_KIND_CLIENT
export const ERROR = 2; // STATUS_CODE_ERROR

const attributes = (list: Array<{ key: string; value: Record<string, unknown> }> = []) =>
  Object.fromEntries(list.map(({ key, value }) => [key, Object.values(value)[0]]));

/** A loopback OTLP/HTTP receiver that keeps what arrives. */
export function startOtlpCollector() {
  const spans: Span[] = [];
  const points = new Map<string, Point[]>();
  let payload = "";
  let resource: Record<string, unknown> = {};
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const text = await req.text();
      payload += text;
      const { resourceSpans = [], resourceMetrics = [] } = JSON.parse(text);
      for (const { resource: r, scopeSpans } of resourceSpans) {
        resource = attributes(r.attributes);
        for (const s of scopeSpans.flatMap((scope: any) => scope.spans)) {
          spans.push({
            ...s,
            attributes: attributes(s.attributes),
            events: (s.events ?? []).map((e: any) => ({ name: e.name, attributes: attributes(e.attributes) })),
          });
        }
      }
      for (const { scopeMetrics } of resourceMetrics) {
        for (const m of scopeMetrics.flatMap((scope: any) => scope.metrics)) {
          points.set(m.name, (m.histogram ?? m.gauge).dataPoints.map((p: any) => ({ ...p, attributes: attributes(p.attributes) })));
        }
      }
      return Response.json({});
    },
  });
  return {
    endpoint: server.url.origin,
    spans,
    /** The newest export of a metric. Histograms are cumulative. */
    points: (metric: string) => points.get(metric) ?? [],
    metrics: () => [...points.keys()].sort(),
    payload: () => payload,
    resource: () => resource,
    stop: () => void server.stop(true),
  };
}
