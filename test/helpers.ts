import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer } from "../src/mcp/server.js";
import { WhoopClient } from "../src/whoop/client.js";

type Row = Record<string, any>;

/** Fake WHOOP API: filters by start/end, pages by 25, keeps the given order. */
export function fakeWhoop(data: Record<string, Row[]>, dateOf: (r: Row) => string) {
  const calls: URL[] = [];
  globalThis.fetch = (async (input: URL) => {
    const url = new URL(input);
    calls.push(url);
    const q = url.searchParams;
    const path = url.pathname.replace("/developer", "");
    const lo = Date.parse(q.get("start") ?? "1970-01-01T00:00:00Z");
    const hi = Date.parse(q.get("end") ?? "2100-01-01T00:00:00Z");
    const hits = (data[path] ?? []).filter((r) => {
      const t = Date.parse(dateOf(r));
      return t >= lo && t <= hi;
    });
    const from = Number(q.get("nextToken") ?? 0);
    const next = from + 25 < hits.length ? String(from + 25) : undefined;
    return Response.json({ records: hits.slice(from, from + 25), next_token: next });
  }) as unknown as typeof fetch;
  return calls;
}

/** Calls a tool through a real MCP client and parses its JSON. */
export async function callTool(name: string, args: Row = {}): Promise<any> {
  const tokens = { access_token: "t", refresh_token: "r", expires_at: Date.now() + 3_600_000 };
  const whoop = new WhoopClient({ get: async () => tokens, set: async () => {}, withLock: (fn) => fn() });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = buildServer(whoop);
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const res = (await client.callTool({ name, arguments: args })) as any;
  await client.close();
  if (res.isError) throw new Error(res.content[0].text);
  return JSON.parse(res.content[0].text);
}

export const day = (iso: string, add: number) => new Date(Date.parse(iso) + add * 86_400_000).toISOString();
