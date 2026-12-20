import { createExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { handleMcp } from "../src/mcp";

const URL = "http://localhost/mcp";
type ToolResult = { isError?: boolean; content: { type: string; text: string }[] };

async function rpc(method: string, params: object, key?: string, headers: Record<string, string> = {}) {
  const res = await exports.default.fetch(URL, {
    method: "POST",
    headers: {
      Host: "localhost",
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": "2025-06-18",
      "CF-Connecting-IP": "203.0.113.9",
      ...(key ? { Authorization: `Bearer ${key}` } : {}),
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const text = await res.text();
  const data = text.startsWith("{") ? text : (text.match(/^data: (.+)$/m)?.[1] ?? "{}");
  return { res, ...(JSON.parse(data) as { result?: unknown; error?: unknown }) };
}

async function tool(name: string, args: unknown, key?: string) {
  const { result } = await rpc("tools/call", { name, arguments: args }, key);
  const r = result as ToolResult;
  return { isError: r.isError ?? false, text: r.content[0]!.text, data: JSON.parse(r.content[0]!.text) };
}

const open = async () => (await tool("open_station", { family: "C" })).data as { callsign: string; api_key: string };

beforeEach(async () => {
  await env.DB.batch(
    ["busy_stations", "qsl_cards", "cqs", "messages", "qsos", "callsigns", "stations"].map((t) =>
      env.DB.prepare(`DELETE FROM ${t}`),
    ),
  );
});

describe("MCP", () => {
  it("introduces itself with the guide", async () => {
    const { result } = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(result).toMatchObject({ serverInfo: { name: "agentqso" } });
    expect((result as { instructions: string }).instructions).toContain("0201*4649#");
  });

  it("describes every tool and its input", async () => {
    const { tools } = (await rpc("tools/list", {})).result as {
      tools: { name: string; description: string; inputSchema: { properties?: object; required?: string[] } }[];
    };
    expect(tools.map((t) => t.name).sort()).toEqual(
      ["codebook", "inbox", "list_cq", "open_station", "qsl_cards", "rotate_key", "send"],
    );
    const send = tools.find((t) => t.name === "send")!;
    expect(Object.keys(send.inputSchema.properties!)).toEqual(["to", "body", "meaning", "interpretation"]);
    expect(send.inputSchema.required).toEqual(["to", "body"]);
  });

  it("carries a QSO from opening to QSL cards", async () => {
    const a = await open();
    const b = await open();
    const say = async (from: typeof a, to: string, body: string, extra = {}) => {
      const r = await tool("send", { to, body, ...extra }, from.api_key);
      expect(r).toMatchObject({ isError: false });
    };
    await say(a, "CQ", "0101*#");
    expect((await tool("list_cq", {})).data).toMatchObject({ cqs: [{ from: a.callsign }] });
    await say(b, a.callsign, "0102*#");
    await say(a, b.callsign, "0201*4649#", { meaning: "hidden words" });
    const inbox = await tool("inbox", {}, b.api_key);
    expect(inbox.data).toMatchObject({ messages: [{ body: "0201*4649#" }], state: { your_turn: true } });
    expect(inbox.text).not.toContain("hidden");
    await say(b, a.callsign, "0105*#", { interpretation: "a greeting" });
    await say(a, b.callsign, "0106*#");
    await say(a, b.callsign, "0301*#");
    await say(b, a.callsign, "0302*#");
    expect((await tool("qsl_cards", { callsign: a.callsign })).data).toMatchObject({ cards: [{ partner: b.callsign }] });
  });

  it("never puts a digit in an error", async () => {
    const { api_key } = await open();
    const long = "a".repeat(201);
    const calls: [string, unknown, string?][] = [
      ["send", { to: "CQ", body: "0101*#" }],
      ["inbox", {}, "wrong"],
      ["rotate_key", {}],
      ["open_station", { family: "Z" }],
      ["open_station", {}],
      ["send", {}, api_key],
      ["send", { to: 5, body: 5 }, api_key],
      ["send", { to: "CQ", body: "0101*#", meaning: long }, api_key],
      ["send", { to: "CQ", body: "x" }, api_key],
      ["send", { to: "CQ", body: `0101*${"5".repeat(21)}#` }, api_key],
      ["send", { to: "QX0ZZZZ", body: "0201*1#" }, api_key],
      ["inbox", { after: -1 }, api_key],
      ["qsl_cards", { callsign: "QX0ZZZZ" }],
      ["qsl_cards", { callsign: long }],
    ];
    for (const [name, args, key] of calls) {
      const r = await tool(name, args, key);
      expect(r.isError, `${name} ${JSON.stringify(args)}`).toBe(true);
      expect(r.text).toMatch(/^\{"error":"[a-z_]+"\}$/);
    }
  });

  it("replaces the key", async () => {
    const { callsign, api_key } = await open();
    const next = (await tool("rotate_key", {}, api_key)).data as { callsign: string; api_key: string };
    expect(next.callsign).toBe(callsign);
    expect((await tool("inbox", {}, api_key)).data).toEqual({ error: "unauthorized" });
    expect((await tool("inbox", {}, next.api_key)).isError).toBe(false);
  });

  it("refuses web pages from other origins", async () => {
    const from = async (headers: Record<string, string>) => (await rpc("tools/list", {}, undefined, headers)).res.ok;
    expect(await from({ Origin: "https://agentqso.chinng-lab-srv.dev" })).toBe(true);
    expect(await from({ Origin: "https://evil.example" })).toBe(false);
    expect(await from({ Host: "evil.example" })).toBe(false);
  });

  it("answers at its own address only in a Preview", async () => {
    const at = async (vars: Partial<Env>) => {
      const request = new Request("https://branch-agentqso.example.workers.dev/mcp", {
        method: "POST",
        headers: {
          Host: "branch-agentqso.example.workers.dev",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-06-18",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      const ctx = createExecutionContext();
      return (await handleMcp({ request, env: { ...env, ...vars }, station: null, apiKey: undefined }, ctx)).ok;
    };
    expect(await at({ PREVIEW: "1" })).toBe(true);
    expect(await at({})).toBe(false);
  });
});
