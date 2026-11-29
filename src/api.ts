/**
 * YClients REST API client (https://api.yclients.com/api/v1).
 * Auth header: "Bearer <partner_token>, User <user_token>".
 */
import { mkdir, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

export const API_BASE = "https://api.yclients.com/api/v1";

export interface Config {
  partnerToken: string;
  userToken: string;
  companyId: number;
  snapshotDir: string;
  readOnly: boolean;
}

export function loadConfig(): Config {
  const partnerToken = process.env.YCLIENTS_PARTNER_TOKEN ?? "";
  const userToken = process.env.YCLIENTS_USER_TOKEN ?? "";
  const companyId = Number(process.env.YCLIENTS_COMPANY_ID ?? "");
  const missing = [
    !partnerToken && "YCLIENTS_PARTNER_TOKEN",
    !userToken && "YCLIENTS_USER_TOKEN",
    !companyId && "YCLIENTS_COMPANY_ID"
  ].filter(Boolean);
  if (missing.length) {
    console.error(`yclients-mcp-server: set ${missing.join(", ")} (see README).`);
    process.exit(1);
  }
  return {
    partnerToken,
    userToken,
    companyId,
    snapshotDir: process.env.YCLIENTS_SNAPSHOT_DIR ?? join(homedir(), ".yclients-mcp", "snapshots"),
    readOnly: /^(1|true|yes)$/i.test(process.env.YCLIENTS_READ_ONLY ?? "")
  };
}

export class YClientsError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

function explain(status: number, apiMessage: string, path: string): string {
  const tail = apiMessage ? ` YClients says: "${apiMessage}".` : "";
  switch (status) {
    case 401:
      return `YClients rejected the tokens (401).${tail} Check YCLIENTS_PARTNER_TOKEN and YCLIENTS_USER_TOKEN; a user token may stop working after the user password changes — get a new one (docs/get-tokens.md).`;
    case 403:
      return `Permission denied for ${path} (403).${tail} The YClients user behind YCLIENTS_USER_TOKEN lacks this right in the branch settings.`;
    case 404:
      return `Not found: ${path} (404).${tail} Check the ID with yclients_list_services / yclients_list_staff.`;
    case 422:
      return `YClients refused the data (422).${tail}`;
    case 429:
      return `Rate limit hit (429). Wait a minute and retry.`;
    default:
      return `YClients returned HTTP ${status} for ${path}.${tail}`;
  }
}

export class YClients {
  constructor(readonly cfg: Config) {}

  async request<T = unknown>(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    signal?: AbortSignal
  ): Promise<T> {
    const url = `${API_BASE}/${path}`;
    const signals = [AbortSignal.timeout(30_000)];
    if (signal) signals.push(signal);
    let res: Response;
    try {
      res = await fetch(url, {
        method,
        headers: {
          Accept: "application/vnd.yclients.v2+json",
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.cfg.partnerToken}, User ${this.cfg.userToken}`
        },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any(signals)
      });
    } catch (e) {
      if (e instanceof DOMException && e.name === "TimeoutError") {
        throw new Error("YClients did not answer within 30 seconds. Try again later.");
      }
      throw e;
    }
    const text = await res.text();
    let json: { success?: boolean; data?: unknown; meta?: { message?: string; errors?: unknown } } = {};
    try {
      json = text ? JSON.parse(text) : {};
    } catch {
      /* non-JSON body */
    }
    if (!res.ok || json.success === false) {
      const msg = json.meta?.message ?? "";
      const errs = json.meta?.errors ? ` Details: ${JSON.stringify(json.meta.errors).slice(0, 600)}` : "";
      throw new YClientsError(res.status, explain(res.status, msg, path) + errs);
    }
    return (json.data ?? null) as T;
  }

  c(path = ""): string {
    return `company/${this.cfg.companyId}${path}`;
  }

  /** Saves a JSON snapshot to the snapshot dir and returns the file path. */
  async snapshot(label: string, data: unknown): Promise<string> {
    await mkdir(this.cfg.snapshotDir, { recursive: true });
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const file = join(this.cfg.snapshotDir, `${stamp}_${label.replace(/[^a-z0-9_-]/gi, "_")}.json`);
    await writeFile(file, JSON.stringify(data, null, 2), "utf8");
    return file;
  }
}

// ---------- Types (only fields this server uses) ----------

export interface StaffLink {
  id: number;
  seance_length: number | null;
  price?: number | null;
  name?: string;
}
export interface Service {
  id: number;
  title: string;
  booking_title?: string;
  category_id: number;
  price_min: number;
  price_max: number;
  comment?: string;
  active?: number;
  service_type?: number;
  is_online?: boolean;
  duration?: number;
  staff?: StaffLink[];
  [k: string]: unknown;
}
export interface Category {
  id: number;
  title: string;
  staff?: number[];
}
export interface Staff {
  id: number;
  name: string;
  specialization?: string;
  bookable?: boolean;
  is_bookable?: boolean;
  schedule_till?: string;
  hidden?: number;
  fired?: number;
  [k: string]: unknown;
}
export interface ScheduleDay {
  staff_id: number;
  date: string;
  slots: { from: string; to: string }[];
}
export interface AbonementType {
  id: number;
  title: string;
  cost?: number;
  period?: number;
  period_unit_id?: number;
  is_archived?: boolean;
  is_allow_online_sale?: boolean;
  online_sale_price?: number;
  [k: string]: unknown;
}
