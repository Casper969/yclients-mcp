/**
 * Self-check: starts the built server, calls read tools and write tools in preview mode
 * (confirm=false never changes data). Needs the same env vars as the server.
 * Run: npm run build && npm run smoke
 */
import { strict as assert } from "node:assert";
import { Client } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";

const env: Record<string, string> = { ...getDefaultEnvironment() };
for (const k of ["YCLIENTS_PARTNER_TOKEN", "YCLIENTS_USER_TOKEN", "YCLIENTS_COMPANY_ID", "YCLIENTS_SNAPSHOT_DIR", "YCLIENTS_READ_ONLY", "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "NODE_USE_ENV_PROXY", "NODE_EXTRA_CA_CERTS"]) {
  if (process.env[k]) env[k] = process.env[k]!;
}
const client = new Client({ name: "smoke", version: "1.0.0" });
await client.connect(new StdioClientTransport({ command: "node", args: ["dist/index.js"], env }));

const { tools } = await client.listTools();
console.error("tools:", tools.map(t => t.name).join(", "));

const call = async (name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  const t = (r.content as { type: string; text: string }[]).map(c => c.text).join("\n");
  assert.ok(!r.isError, `${name} failed: ${t}`);
  console.error(`\n===== ${name} ${JSON.stringify(args)}\n${t.slice(0, 1800)}`);
  return t;
};

await call("yclients_get_company");
await call("yclients_list_categories");
await call("yclients_list_staff");
const svc = JSON.parse(await call("yclients_list_services", { online_only: true, response_format: "json" })) as { id: number; title: string }[];
await call("yclients_list_abonements");
const today = new Date().toISOString().slice(0, 10);
const week = new Date(Date.now() + 7 * 864e5).toISOString().slice(0, 10);
await call("yclients_get_schedule", { start_date: today, end_date: week });
await call("yclients_audit");
if (svc.length) await call("yclients_update_service", { service_id: svc[0].id, price_max: 99999 }); // preview only

const bad = await client.callTool({ name: "yclients_get_schedule", arguments: { start_date: "29.11.2026", end_date: week } });
assert.equal(bad.isError, true, "invalid date must be rejected");
await client.close();
console.error("\nSmoke test passed");
