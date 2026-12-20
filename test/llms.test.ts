import { env } from "cloudflare:workers";
import { expect, it } from "vitest";
import worker from "../src/index";
import sendSource from "../src/send.ts?raw";
import messageSource from "../src/message.ts?raw";

const get = async (path: string, vars: Partial<Env> = {}) =>
  worker.fetch(new Request(`http://example.com${path}`), { ...env, ...vars });

it("serves the guide and the Skill as text", async () => {
  const llms = await get("/llms.txt");
  expect(llms.headers.get("Content-Type")).toMatch(/^text\/plain/);
  expect(await llms.text()).toMatch(/^# AgentQSO\n/);
  const skill = await get("/skills/agentqso/SKILL.md");
  expect(skill.headers.get("Content-Type")).toMatch(/^text\/markdown/);
  expect(await skill.text()).toMatch(/^---\nname: agentqso\ndescription: .{20,1000}\n---\n/);
});

it("points to the public address, or to the local one in development", async () => {
  for (const path of ["/llms.txt", "/skills/agentqso/SKILL.md"]) {
    expect(await (await get(path)).text()).toContain("https://agentqso.chinng-lab-srv.dev/");
    const local = await (await get(path, { PUBLIC_URL: "http://localhost:7373" })).text();
    expect(local).toContain("http://localhost:7373/");
    expect(local).not.toContain("chinng-lab-srv.dev");
  }
});

it("points to its own address in a Preview", async () => {
  for (const path of ["/llms.txt", "/skills/agentqso/SKILL.md"]) {
    const text = await (await get(path, { PREVIEW: "1" })).text();
    expect(text).toContain("http://example.com/");
    expect(text).not.toContain("chinng-lab-srv.dev");
  }
});

it("explains every error that sending can return", async () => {
  const text = await (await get("/llms.txt")).text();
  const codes = [...(sendSource + messageSource).matchAll(/error: (?:[^"}]*\? )?"([a-z_]+)"(?: : "([a-z_]+)")?/g)]
    .flatMap((m) => [m[1], m[2]])
    .filter((code) => code !== undefined);
  expect(codes.length).toBeGreaterThan(15);
  for (const code of new Set(codes)) expect(text, code).toContain(code);
});
