import { afterEach, describe, expect, it } from "vitest";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { pathToFileURL } from "node:url";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createServer, SERVER_INSTRUCTIONS, type ServerOptions } from "../src/server.js";
import { dispatchIntent } from "../src/dispatch.js";
import { REFERENCE_NAMES } from "../src/skill.js";
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });
async function connect(options: ServerOptions = {}, clientRoots?: string[]) {
  const server = createServer(options);
  const client = new Client({ name: "test-client", version: "0.0.0" }, clientRoots ? { capabilities: { roots: {} } } : {});
  if (clientRoots) {
    // Paths become file: URIs; anything already carrying a scheme is passed through as-is.
    client.setRequestHandler('roots/list', async () => ({ roots: clientRoots.map((r) => ({ uri: /^[a-z]+:/.test(r) ? r : pathToFileURL(r).href })) }));
  }
  cleanup.push(() => server.close(), () => client.close());
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  // The client validates structuredContent only against output schemas it has listed.
  await client.listTools();
  return client;
}
function workspace() {
  const dir = mkdtempSync(join(tmpdir(), "designer-server-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true })); return dir;
}
function textOf(result: object): string {
  if (!("content" in result) || !Array.isArray(result.content)) return "";
  return result.content.map((b) => b.type === "text" ? b.text : "").join("\n");
}
const resourceText = ([first]: object[]) => ("text" in first ? String(first.text) : "");

describe("intent routing regressions", () => {
  const examples: Array<[string, string]> = [
    ["the hero is bland, make it pop", "amplify"], ["make this production-ready with real data and error states", "ship"],
    ["the spacing feels off on this card", "layout"], ["redesign this page without breaking it", "refresh"],
    ["rewrite this error message, the wording is off", "copy"], ["design the first run and empty states for activation", "onboard"],
    ["capture the design system and write DESIGN.md", "spec"], ["show me 3 versions of this hero", "options"],
    ["help me with form design and validation", "form"], ["which navigation pattern should I use", "nav"],
    ["model all ui states as a state machine", "states"], ["the interface feels flat and lifeless", "tone"],
    ["set up the design system and token architecture", "system"], ["do a visual critique and score the design", "review"],
    ["setup project and write PRODUCT.md", "setup"], ["craft this landing page end to end", "build"],
    ["iterate in live mode on the hero", "preview"], ["fix the css with flexbox", "css"],
  ];
  it.each(examples)("routes %s to %s", (request, verb) => {
    expect(dispatchIntent(request).matched.map((m) => m.verb)).toContain(verb);
  });
  it("keeps unknown natural-language requests non-authorizing", () => {
    expect(dispatchIntent("xyzzy").reason).toBe("no-match");
    expect(dispatchIntent("xyzzy").recommendedReads).toContain("command-playbook");
  });
});

describe("MCP contract", () => {
  it("advertises the eighteen supported tools and gate output schema", async () => {
    const tools = (await (await connect()).listTools()).tools;
    expect(tools.map((t) => t.name).sort()).toEqual([
      "check_contrast", "convert_design_tokens", "validate_design_direction", "detect_antipatterns", "dispatch_intent",
      "find_ui_materials", "find_ui_references", "get_command", "get_design_reference", "get_skill_contract", "get_palette_seed",
      "get_preflight_brief", "get_reference", "get_ui_component", "list_commands", "load_project_context", "review_and_gate", "verify_rendered",
    ].sort());
    // Every tool states its title and its read-only, non-destructive nature explicitly (spec defaults are the opposite).
    for (const t of tools) expect(t.annotations, t.name).toMatchObject({ title: expect.any(String), readOnlyHint: t.name !== "verify_rendered", destructiveHint: false });
    const hint = (name: string) => tools.find((t) => t.name === name)!.annotations!.idempotentHint;
    expect([hint("get_palette_seed"), hint("verify_rendered"), hint("check_contrast")]).toEqual([false, false, true]);
    expect(tools.find((t) => t.name === "review_and_gate")?.outputSchema).toBeDefined();
  });
  // Until 0.23 this server wrapped Niblet's REST API and could not serve components; it now bridges the hosted MCP, which can.
  it("passes Niblet's four catalogue tools through, component source included", async () => {
    const names = (await (await connect()).listTools()).tools.map((t) => t.name);
    for (const name of ["find_ui_references", "get_design_reference", "find_ui_materials", "get_ui_component"]) expect(names).toContain(name);
  });
  it("keeps instructions compact and context first", async () => {
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(700);
    const result = textOf(await (await connect()).callTool({ name: "get_preflight_brief" }));
    expect(result.indexOf("load_project_context")).toBeLessThan(result.indexOf("validate_design_direction"));
  });
  it("returns structured dispatch and valid CSS command guidance", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "dispatch_intent", arguments: { request: "css" } });
    expect(result.structuredContent).toMatchObject({ reason: "explicit", matched: [{ verb: "css" }] });
    const help = await client.callTool({ name: "get_command", arguments: { verb: "css" } });
    expect(help.isError).not.toBe(true); expect(help.structuredContent).toMatchObject({ references: ["css-techniques", "design-principles", "native-web"] });
  });
  it("supports aliases but rejects unknown explicit commands", async () => {
    const client = await connect();
    expect(textOf(await client.callTool({ name: "get_command", arguments: { verb: "init" } }))).toContain("alias");
    expect((await client.callTool({ name: "get_command", arguments: { verb: "unknown" } })).isError).toBe(true);
  });
  it("takes get_design_reference arguments in niblet's shape: screenId or packSlug, known sections", async () => {
    const saved = process.env.NIBLET_TOKEN;
    delete process.env.NIBLET_TOKEN; // guidance path: nothing leaves the process
    cleanup.push(() => { if (saved !== undefined) process.env.NIBLET_TOKEN = saved; });
    const client = await connect();
    const call = (args: Record<string, unknown>) => client.callTool({ name: "get_design_reference", arguments: args });
    expect((await call({ packSlug: "acme" })).isError).not.toBe(true);
    expect((await call({ screenId: "x", sections: ["colors", "provenance"] })).isError).not.toBe(true);
    expect((await call({ screenId: "x", sections: ["palette"] })).isError).toBe(true);
    expect((await call({ screenId: "x".repeat(161) })).isError).toBe(true);
  });
  it("enforces the discovered Niblet argument bounds on find_ui_references", async () => {
    const client = await connect();
    const call = (args: Record<string, unknown>) => client.callTool({ name: "find_ui_references", arguments: args });
    expect((await call({ selectedIds: ["screen"] })).isError).toBe(true);
    expect((await call({ query: "a" })).isError).not.toBe(true);            // contract floor: 1 character
    expect((await call({ query: "x".repeat(240) })).isError).not.toBe(true); // contract ceiling: 240
    expect((await call({ query: "x".repeat(241) })).isError).toBe(true);
    expect((await call({ query: "ok", selectedIds: ["a", "b", "c", "d"] })).isError).toBe(true);
    expect((await call({ query: "ok", selectedIds: ["id".repeat(80) + "x"] })).isError).toBe(true); // >160 chars
    expect((await call({ query: "ok", clientSkillVersion: "v".repeat(65) })).isError).toBe(true);
  });
  it("answers catalogue tools with setup guidance and refuses packs without NIBLET_TOKEN", async () => {
    const saved = process.env.NIBLET_TOKEN;
    delete process.env.NIBLET_TOKEN;
    cleanup.push(() => { if (saved !== undefined) process.env.NIBLET_TOKEN = saved; });
    const client = await connect();
    const materials = textOf(await client.callTool({ name: "find_ui_materials", arguments: { query: "outlined navigation icons", kind: "icon" } }));
    expect(materials).toContain("NIBLET_TOKEN");
    expect(materials).toContain("niblet.pymodel.com");
    expect(materials).toContain("the catalogue is optional");
    const component = await client.callTool({ name: "get_ui_component", arguments: { id: "accordion" } });
    expect(component.isError).not.toBe(true); // an unconfigured catalogue is guidance, never an error
    const references = textOf(await client.callTool({ name: "find_ui_references", arguments: { query: "settings" } }));
    expect(references).not.toContain("enable find_ui_references, get_design_reference and find_ui_materials");
    const refusal = textOf(await client.callTool({ name: "find_ui_materials", arguments: { query: "icons", kind: "pack" } }));
    expect(refusal).toContain("no packs");
  });
  it("does not eagerly include reference contents in command help", async () => {
    const result = textOf(await (await connect()).callTool({ name: "get_command", arguments: { verb: "build" } }));
    expect(result.length).toBeLessThan(1500); expect(result).toContain("craft-flow");
  });
  it("preserves DESIGN.md when PRODUCT.md is absent", async () => {
    const cwd = workspace(); writeFileSync(join(cwd, "DESIGN.md"), "Approved identity evidence");
    const result = textOf(await (await connect()).callTool({ name: "load_project_context", arguments: { cwd } }));
    expect(result).toContain("Approved identity evidence"); expect(result).toContain("NO_PRODUCT_MD");
  });
  it("rejects a missing or relative MCP project root", async () => {
    const client = await connect();
    for (const args of [{}, { cwd: "." }]) expect((await client.callTool({ name: "load_project_context", arguments: args })).isError).toBe(true);
  });
  it("reports empty scan failure as structured evidence", async () => {
    const result = await (await connect()).callTool({ name: "review_and_gate", arguments: { cwd: workspace(), target: "." } });
    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({ schemaVersion: 4, code: "NO_SCAN_COVERAGE", staticStatus: "FAIL", status: "FAIL" });
  });
  it("reports findings with positive line numbers and structured errors with codes", async () => {
    const cwd = workspace();
    writeFileSync(join(cwd, "index.html"), '<!doctype html><html><body>\n<img src="missing.png" alt="x">\n<p style="color:#777;background:#888">Low</p>\n</body></html>\n');
    const client = await connect();
    const scan = await client.callTool({ name: "detect_antipatterns", arguments: { cwd, target: "." } });
    expect(scan.isError).not.toBe(true);
    const findings = (scan.structuredContent as { findings: Array<{ antipattern: string; line?: number }> }).findings;
    expect(findings.map((f) => f.antipattern)).toEqual(expect.arrayContaining(["low-contrast"]));
    for (const f of findings) if (f.line !== undefined) expect(f.line).toBeGreaterThanOrEqual(1);
    const bad = await client.callTool({ name: "detect_antipatterns", arguments: { cwd, target: "nope.html" } });
    expect(bad.isError).toBe(true);
    expect(JSON.parse(textOf(bad))).toMatchObject({ code: "INPUT_INVALID" });
  });
  it("confines cwd to --root", async () => {
    const allowed = workspace(), other = workspace();
    const client = await connect({ allowedRoots: [allowed] });
    expect((await client.callTool({ name: "review_and_gate", arguments: { cwd: allowed, target: "." } })).isError).not.toBe(true);
    const denied = await client.callTool({ name: "review_and_gate", arguments: { cwd: other, target: "." } });
    expect(denied.isError).toBe(true);
    expect(JSON.parse(textOf(denied))).toMatchObject({ code: "SCOPE_VIOLATION" });
  });
  it("confines cwd to the client's MCP roots when no --root is given", async () => {
    const allowed = workspace(), other = workspace();
    const client = await connect({ useClientRoots: true }, [allowed]);
    expect((await client.callTool({ name: "load_project_context", arguments: { cwd: allowed } })).isError).not.toBe(true);
    const denied = await client.callTool({ name: "load_project_context", arguments: { cwd: other } });
    expect(JSON.parse(textOf(denied))).toMatchObject({ code: "SCOPE_VIOLATION" });
  });
  it("returns a structured error for an unknown palette seed and keeps serving", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_palette_seed", arguments: { id: "no-such-seed" } });
    expect(result.isError).toBe(true);
    expect(JSON.parse(textOf(result))).toMatchObject({ code: "UNKNOWN_SEED" });
    expect((await client.listTools()).tools.length).toBeGreaterThan(0);
  });
  it("validates preservation without requiring an invented aesthetic", async () => {
    const result = await (await connect()).callTool({ name: "validate_design_direction", arguments: {
      mode: "preserve", register: "product", designRead: "Repair existing account form spacing without changing identity.", contextSources: ["src/form.css"],
    } });
    expect(result.structuredContent).toMatchObject({ status: "PASS", scope: "input-validation" });
  });
  it("lists and reads the skill and reference resources", async () => {
    const client = await connect(); const uris = (await client.listResources()).resources.map((r) => r.uri);
    expect(uris).toContain("designer://skill");
    for (const name of REFERENCE_NAMES) expect(uris).toContain(`designer://reference/${name}`);
    const result = await client.readResource({ uri: "designer://reference/avoid-ai-slop" });
    expect(resourceText(result.contents)).toContain("Avoiding AI Slop");
    expect((await client.callTool({ name: "get_reference", arguments: { name: "unknown" } })).isError).toBe(true);
  });
  it("exposes a compact design prompt instead of the entire reference library", async () => {
    const prompt = await (await connect()).getPrompt({ name: "design", arguments: { task: "build a pricing page" } });
    const content = prompt.messages[0].content;
    expect(content.type).toBe("text");
    if (content.type === "text") { expect(content.text).toContain("Task: build a pricing page"); expect(content.text.length).toBeLessThan(5000); }
  });
  it("keeps the design prompt usable when routing rejects the task", async () => {
    const prompt = await (await connect()).getPrompt({ name: "design", arguments: { task: "/settings page needs spacing fixes" } });
    const content = prompt.messages[0].content;
    if (content.type !== "text") throw new Error("expected text");
    expect(content.text).toContain("Routing failed (UNKNOWN_COMMAND)");
    expect(content.text).toContain('without a leading "/"');
  });
  it("names client roots it cannot use instead of silently dropping them", async () => {
    const missing = join(workspace(), "moved-away");
    const result = await (await connect({ useClientRoots: true }, [missing]))
      .callTool({ name: "load_project_context", arguments: { cwd: workspace() } });
    expect(result.isError).toBe(true);
    const uri = pathToFileURL(missing).href;
    expect(JSON.parse(textOf(result))).toMatchObject({ code: "SCOPE_VIOLATION", message: expect.stringContaining(uri), details: { unusableRoots: [uri] } });
  });
  it("reports an invalid client roots list as a scope violation", async () => {
    const result = await (await connect({ useClientRoots: true }, ["https://example.com/repo"]))
      .callTool({ name: "load_project_context", arguments: { cwd: workspace() } });
    expect(JSON.parse(textOf(result))).toMatchObject({ code: "SCOPE_VIOLATION", message: expect.stringContaining("roots could not be listed") });
  });
  it("retains palette and router discovery", async () => {
    const client = await connect();
    expect(textOf(await client.callTool({ name: "get_palette_seed", arguments: { from: "test-brand" } })).toLowerCase()).toContain("oklch");
    expect(textOf(await client.callTool({ name: "get_skill_contract" }))).toContain("Overview & Execution Contract");
  });
});

describe("ux-designer and niblet catalogue integration", () => {
  it("serves namespaced ux references through get_reference", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "get_reference", arguments: { name: "ux/03-accessibility" } });
    expect(result.isError).not.toBe(true);
    expect(textOf(result).length).toBeGreaterThan(100);
  });
  it("lists ux references as resources", async () => {
    const client = await connect();
    const uris = (await client.listResources()).resources.map((r) => r.uri);
    expect(uris).toContain("designer://reference/ux/01-core-principles");
    for (const uri of uris) expect(resourceText((await client.readResource({ uri })).contents)).toBeTruthy();
  });
  it("degrades niblet catalogue calls to setup guidance without NIBLET_TOKEN", async () => {
    const client = await connect();
    const result = await client.callTool({ name: "find_ui_references", arguments: { query: "pricing page" } });
    expect(result.isError).not.toBe(true);
    expect(textOf(result).toLowerCase()).toContain("niblet");
  });
  it("omits the four Niblet proxy tools when NIBLET_DISABLED is set, preventing tool-name collisions", async () => {
    const saved = process.env.NIBLET_DISABLED;
    process.env.NIBLET_DISABLED = "1";
    cleanup.push(() => { if (saved === undefined) delete process.env.NIBLET_DISABLED; else process.env.NIBLET_DISABLED = saved; });
    const names = (await (await connect()).listTools()).tools.map((t) => t.name);
    expect(names).toHaveLength(14);
    expect(names).toEqual(expect.arrayContaining(["get_preflight_brief", "dispatch_intent", "review_and_gate"]));
    for (const tool of ["find_ui_references", "get_design_reference", "find_ui_materials", "get_ui_component"]) {
      expect(names).not.toContain(tool);
    }
  });
  it("detects workspace tooling in monorepo sub-apps during load_project_context", async () => {
    const cwd = workspace();
    mkdirSync(join(cwd, "apps/web"), { recursive: true });
    writeFileSync(join(cwd, "apps/web/package.json"), JSON.stringify({ devDependencies: { tailwindcss: "^4", "@playwright/test": "^1" } }));
    const res = await (await connect()).callTool({ name: "load_project_context", arguments: { cwd } });
    const structured = res.structuredContent as { integrations: Array<{ id: string; path: string }> };
    expect(structured.integrations).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "tailwind", path: "apps/web/package.json" }),
      expect.objectContaining({ id: "playwright", path: "apps/web/package.json" }),
    ]));
  });

  it("ignores external and oversized manifests and prefers explicit workspace config", async () => {
    const cwd = workspace();
    const external = workspace();
    const web = join(cwd, "apps", "web");
    mkdirSync(web, { recursive: true });
    writeFileSync(join(external, "package.json"), JSON.stringify({ dependencies: { storybook: "*" } }));
    symlinkSync(join(external, "package.json"), join(web, "package.json"), "file");
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ devDependencies: { tailwindcss: "*" } }));
    writeFileSync(join(web, "tailwind.config.ts"), "");
    mkdirSync(join(cwd, "packages", "docs"), { recursive: true });
    writeFileSync(join(cwd, "packages", "docs", "package.json"), JSON.stringify({
      dependencies: { playwright: "*" }, description: "x".repeat(1024 * 1024),
    }));
    const res = await (await connect()).callTool({ name: "load_project_context", arguments: { cwd } });
    expect((res.structuredContent as { integrations: unknown[] }).integrations).toEqual([
      expect.objectContaining({ id: "tailwind", path: "apps/web/tailwind.config.ts" }),
    ]);
  });

  it.each([
    ["Improve pricing page navigation", "ux/05-information-architecture"],
    ["Rewrite the docs landing page", "ux/09-ux-writing"],
    ["Polish the empty state", "ux/16-onboarding"],
  ])("routes %s to the relevant UX chapter", (request, reference) => {
    expect(dispatchIntent(request).recommendedReads).toContain(reference);
  });
});
