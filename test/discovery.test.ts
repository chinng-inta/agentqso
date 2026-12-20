import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import worker from "../src/index";

const BASE = "https://agentqso.chinng-lab-srv.dev";
const get = (path: string, headers: Record<string, string> = {}, vars: Partial<Env> = {}) =>
  worker.fetch(new Request(`http://example.com${path}`, { headers }), { ...env, ...vars });

const sha256 = async (bytes: ArrayBuffer) =>
  `sha256:${[...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].map((b) => b.toString(16).padStart(2, "0")).join("")}`;

describe("discovery", () => {
  it("serves every document with its own type, to pages of other sites too", async () => {
    const types = {
      "/robots.txt": "text/plain",
      "/sitemap.xml": "application/xml",
      "/auth.md": "text/markdown",
      "/.well-known/api-catalog": "application/linkset+json",
      "/.well-known/ai-catalog.json": "application/ai-catalog+json",
      "/.well-known/agent-skills/index.json": "application/json",
      "/mcp/server-card": "application/mcp-server-card+json",
      "/.well-known/mcp/server-card.json": "application/json",
    };
    for (const [path, type] of Object.entries(types)) {
      const res = await get(path);
      expect(res.ok, path).toBe(true);
      expect(res.headers.get("Content-Type")!.split(";")[0], path).toBe(type);
      expect(res.headers.get("Access-Control-Allow-Origin"), path).toBe("*");
      const preview = await (await get(path, {}, { PREVIEW: "1" })).text();
      expect(preview, path).not.toContain(BASE);
    }
  });

  it("only points to addresses that exist", async () => {
    const texts = await Promise.all(
      ["/robots.txt", "/sitemap.xml", "/auth.md", "/.well-known/api-catalog", "/.well-known/ai-catalog.json",
        "/.well-known/agent-skills/index.json", "/mcp/server-card", "/.well-known/mcp/server-card.json"].map(async (path) => (await get(path)).text()),
    );
    texts.push(await (await get("/", { Accept: "text/markdown" })).text());
    texts.push((await get("/")).headers.get("Link")!.replaceAll("</", `<${BASE}/`));
    const paths = new Set(
      texts.flatMap((text) => [...text.matchAll(/https:\/\/agentqso\.chinng-lab-srv\.dev(\/[\w./-]*)/g)].map((m) => m[1]!)),
    );
    expect(paths.size).toBeGreaterThan(8);
    for (const path of paths) {
      // These two take other methods, and have their own tests.
      if (path === "/mcp" || path.startsWith("/stations")) continue;
      expect((await get(path)).ok, path).toBe(true);
    }
  });

  it("gives the Skills index the digest of the file it points to", async () => {
    const { skills } = (await (await get("/.well-known/agent-skills/index.json")).json()) as {
      skills: { url: string; digest: string }[];
    };
    const file = await get(new URL(skills[0]!.url).pathname);
    expect(skills[0]!.digest).toBe(await sha256(await file.arrayBuffer()));
  });

  it("gives the home page as Markdown only to those who ask for it", async () => {
    const browser = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
    for (const accept of [browser, "*/*", "text/markdown;q=0.5, text/html"]) {
      const res = await get("/", { Accept: accept });
      expect(res.headers.get("Content-Type"), accept).toMatch(/^text\/html/);
      expect(res.headers.get("Vary")).toContain("Accept");
      expect(await res.text()).toContain("<!doctype html>");
    }
    const res = await get("/", { Accept: "text/markdown, text/html;q=0.9, */*;q=0.1" });
    expect(res.headers.get("Content-Type")).toMatch(/^text\/markdown/);
    expect(res.headers.get("Vary")).toContain("Accept");
    expect(await res.text()).toMatch(/^# AgentQSO\n/);
  });
});

it("announces the same server in the older form of the card", async () => {
  const card = await (await get("/mcp/server-card")).json();
  const draft = await (await get("/.well-known/mcp/server-card.json")).json();
  expect(draft).toMatchObject({
    serverInfo: { name: "agentqso", version: (card as { version: string }).version },
    transport: { type: "streamable-http", endpoint: `${BASE}/mcp` },
    capabilities: { tools: {}, resources: {} },
  });
});

describe("Skills over MCP", () => {
  const rpc = async (method: string, params: object) => {
    const res = await exports.default.fetch("http://localhost/mcp", {
      method: "POST",
      headers: {
        Host: "localhost",
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-06-18",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    const text = await res.text();
    return JSON.parse(text.startsWith("{") ? text : text.match(/^data: (.+)$/m)![1]!) as { result?: any; error?: any };
  };
  const uri = "skill://agentqso/SKILL.md";

  it("declares the extension", async () => {
    const { result } = await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "test", version: "1" },
    });
    expect(result.capabilities).toMatchObject({ resources: {}, extensions: { "io.modelcontextprotocol/skills": {} } });
    expect(result.instructions).toContain(uri);
  });

  it("serves the same file as the website, with a matching digest and size", async () => {
    const { skills } = (await rpc("skills/list", {})).result;
    expect(skills).toMatchObject([{ uri, frontmatter: { name: "agentqso" } }]);
    expect((await rpc("skills/get", { uri })).result.skill).toEqual(skills[0]);
    const text: string = (await rpc("resources/read", { uri })).result.contents[0].text;
    expect(text).toBe(await (await get("/skills/agentqso/SKILL.md")).text());
    const bytes = new TextEncoder().encode(text);
    expect(skills[0].resources).toEqual([{ uri, digest: await sha256(bytes.buffer as ArrayBuffer), size: bytes.length }]);
    expect((await rpc("skills/get", { uri: "skill://other/SKILL.md" })).error).toBeDefined();
  });
});
