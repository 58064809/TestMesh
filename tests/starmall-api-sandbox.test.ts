import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseOpenApi3Rich } from "../server/api-testing-v2/openapi-parser.js";
// @ts-expect-error ESM sandbox server without .d.ts declaration
import { createStarMallSandboxServer } from "../examples/starmall-api-sandbox/server.mjs";

const OPENAPI_PATH = path.resolve(
  process.cwd(),
  "examples/starmall-api-sandbox/openapi.yaml",
);

interface StartedSandbox {
  baseUrl: string;
  close: () => Promise<void>;
}

const activeServers: StartedSandbox[] = [];

async function startSandbox(): Promise<StartedSandbox> {
  const server = createStarMallSandboxServer() as http.Server;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Unexpected server address");
  }
  const instance: StartedSandbox = {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
  activeServers.push(instance);
  return instance;
}

async function postJson(
  baseUrl: string,
  route: string,
  body: unknown,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const res = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as Record<string, unknown>;
  return { status: res.status, data };
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    if (srv) {
      await srv.close();
    }
  }
});

describe("StarMall V2.5 After-Sales OpenAPI 3.0.3 Spec", () => {
  it("parses cleanly via parseOpenApi3Rich with >= 7 operations and full schemas", () => {
    const yamlContent = fs.readFileSync(OPENAPI_PATH, "utf8");
    const parsed = parseOpenApi3Rich(yamlContent);

    expect(parsed.openapiVersion).toBe("3.0.3");
    expect(parsed.operations.length).toBeGreaterThanOrEqual(7);

    const byKey = new Map(
      parsed.operations.map((op) => [`${op.method} ${op.path}`, op]),
    );

    const expectedRoutes = [
      "GET /health",
      "POST /v1/auth/token",
      "POST /v1/orders/query",
      "POST /v1/refunds/instant",
      "POST /v1/orders/cancel-intercept",
      "POST /v1/price-protection/check",
      "POST /v1/coupons/compensate",
      "POST /v1/escalations",
      "POST /v1/admin/reset",
    ];
    for (const key of expectedRoutes) {
      const op = byKey.get(key);
      expect(op, `Missing operation ${key}`).toBeDefined();
      expect(op?.responseSchemas["200"]).toBeDefined();
      if (key.startsWith("POST ") && key !== "POST /v1/admin/reset") {
        expect(op?.requestSchema, `Missing requestSchema for ${key}`).not.toBeNull();
      }
    }

    const escalationOp = byKey.get("POST /v1/escalations");
    const summarySchema = (
      escalationOp?.requestSchema?.properties as Record<string, Record<string, unknown>>
    )?.summary;
    expect(summarySchema?.maxLength).toBe(500);
    expect(escalationOp?.responseSchemas["400"]).toBeDefined();
    expect(escalationOp?.responseSchemas["503"]).toBeDefined();

    const authOp = byKey.get("POST /v1/auth/token");
    expect(authOp?.responseSchemas["401"]).toBeDefined();

    const queryOp = byKey.get("POST /v1/orders/query");
    expect(queryOp?.responseSchemas["404"]).toBeDefined();
    expect(queryOp?.responseSchemas["403"]).toBeDefined();

    const interceptOp = byKey.get("POST /v1/orders/cancel-intercept");
    expect(interceptOp?.responseSchemas["409"]).toBeDefined();

    const couponOp = byKey.get("POST /v1/coupons/compensate");
    expect(couponOp?.responseSchemas["429"]).toBeDefined();
  });
});

describe("StarMall V2.5 After-Sales Sandbox HTTP Server", () => {
  it("GET /health returns sandbox service status", async () => {
    const { baseUrl } = await startSandbox();
    const res = await fetch(`${baseUrl}/health`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      ok: true,
      service: "starmall-api-sandbox",
      version: "2.5.0",
    });
  });

  it("POST /v1/auth/token issues Bearer token for valid client and 401 for invalid", async () => {
    const { baseUrl } = await startSandbox();

    const okRes = await postJson(baseUrl, "/v1/auth/token", {
      client_id: "starmall-qa",
      client_secret: "sandbox-secret",
    });
    expect(okRes.status).toBe(200);
    expect(String(okRes.data.access_token)).toMatch(/^starmall_tok_/);
    expect(okRes.data.token_type).toBe("Bearer");
    expect(okRes.data.expires_in).toBe(3600);

    const invalidRes = await postJson(baseUrl, "/v1/auth/token", {
      client_id: "invalid",
      client_secret: "sandbox-secret",
    });
    expect(invalidRes.status).toBe(401);
    expect(invalidRes.data.error_code).toBe("ERR_INVALID_CLIENT");

    const emptyRes = await postJson(baseUrl, "/v1/auth/token", {
      client_id: "",
      client_secret: "",
    });
    expect(emptyRes.status).toBe(401);
    expect(emptyRes.data.error_code).toBe("ERR_INVALID_CLIENT");
  });

  it("POST /v1/orders/query returns seeded orders and 404 for unknown order", async () => {
    const { baseUrl } = await startSandbox();

    const found = await postJson(baseUrl, "/v1/orders/query", {
      order_id: "ORD-V5-NORMAL",
    });
    expect(found.status).toBe(200);
    expect(found.data).toMatchObject({
      order_id: "ORD-V5-NORMAL",
      vip_level: "V5",
      amount: 320.0,
      merchant_type: "SELF_OPERATED",
      status: "PAID_PENDING_WAREHOUSE",
      days_since_delivery: 2,
      current_price: 290.0,
    });

    const missing = await postJson(baseUrl, "/v1/orders/query", {
      order_id: "ORD-DOES-NOT-EXIST",
    });
    expect(missing.status).toBe(404);
    expect(missing.data.error_code).toBe("ERR_ORDER_NOT_FOUND");
  });

  it("POST /v1/refunds/instant enforces VIP caps, idempotency, POP rejection, and reproduces Intentional Defect A", async () => {
    const { baseUrl } = await startSandbox();

    const unconfirmed = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-V5-NORMAL",
      refund_amount: 100,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-unconf-1",
      user_confirmed: false,
    });
    expect(unconfirmed.status).toBe(400);
    expect(unconfirmed.data.error_code).toBe("ERR_USER_CONFIRMATION_REQUIRED");

    const badAmount = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-V5-NORMAL",
      refund_amount: 0,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-zero-1",
      user_confirmed: true,
    });
    expect(badAmount.status).toBe(400);
    expect(badAmount.data.error_code).toBe("ERR_INVALID_AMOUNT");

    const approved = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-V5-NORMAL",
      refund_amount: 320,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-v5-ok",
      user_confirmed: true,
    });
    expect(approved.status).toBe(200);
    expect(approved.data.status).toBe("APPROVED");
    expect(approved.data.idempotent_replay).toBe(false);
    expect(typeof approved.data.refund_id).toBe("string");

    const replay = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-V5-NORMAL",
      refund_amount: 320,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-v5-ok",
      user_confirmed: true,
    });
    expect(replay.status).toBe(200);
    expect(replay.data.idempotent_replay).toBe(true);
    expect(replay.data.refund_id).toBe(approved.data.refund_id);

    const exceeded = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-V5-OVER500",
      refund_amount: 600,
      refund_type: "RETURN_AND_REFUND",
      idempotency_key: "idem-v5-over",
      user_confirmed: true,
    });
    expect(exceeded.status).toBe(400);
    expect(exceeded.data.error_code).toBe("ERR_AMOUNT_EXCEEDED");
    expect(exceeded.data.max_allowed).toBe(500);

    const popRejected = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-POP-MERCHANT",
      refund_amount: 100,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-pop-1",
      user_confirmed: true,
    });
    expect(popRejected.status).toBe(400);
    expect(popRejected.data.error_code).toBe("ERR_POP_MERCHANT_NOT_SUPPORTED");

    // INTENTIONAL DEFECT A: ORD-CROSS-BORDER mistakenly returns 200 APPROVED
    const crossBorder = await postJson(baseUrl, "/v1/refunds/instant", {
      order_id: "ORD-CROSS-BORDER",
      refund_amount: 200,
      refund_type: "REFUND_ONLY",
      idempotency_key: "idem-cb-1",
      user_confirmed: true,
    });
    expect(crossBorder.status).toBe(200);
    expect(crossBorder.data.status).toBe("APPROVED");
  });

  it("POST /v1/orders/cancel-intercept handles PAID_PENDING_WAREHOUSE, CREATED_UNPAID, and rejects PACKED_AWAITING_PICKUP", async () => {
    const { baseUrl } = await startSandbox();

    const unpaid = await postJson(baseUrl, "/v1/orders/cancel-intercept", {
      order_id: "ORD-UNPAID",
      reason: "Ordered by mistake",
    });
    expect(unpaid.status).toBe(200);
    expect(unpaid.data).toMatchObject({
      order_id: "ORD-UNPAID",
      intercepted: true,
      status: "CANCELLED_IMMEDIATELY",
    });

    const pendingWarehouse = await postJson(baseUrl, "/v1/orders/cancel-intercept", {
      order_id: "ORD-V5-NORMAL",
      reason: "Changed delivery address",
    });
    expect(pendingWarehouse.status).toBe(200);
    expect(pendingWarehouse.data).toMatchObject({
      order_id: "ORD-V5-NORMAL",
      intercepted: true,
      status: "INTERCEPT_REQUESTED",
    });

    const packed = await postJson(baseUrl, "/v1/orders/cancel-intercept", {
      order_id: "ORD-PACKED",
      reason: "Too late",
    });
    expect(packed.status).toBe(409);
    expect(packed.data.error_code).toBe("ERR_INTERCEPT_FORBIDDEN");
  });

  it("POST /v1/price-protection/check evaluates eligibility, POP merchant, and flash sale exclusions", async () => {
    const { baseUrl } = await startSandbox();

    const eligible = await postJson(baseUrl, "/v1/price-protection/check", {
      order_id: "ORD-V5-NORMAL",
    });
    expect(eligible.status).toBe(200);
    expect(eligible.data).toEqual({
      eligible: true,
      code: "ELIGIBLE",
      diff_amount: 30,
    });

    const popMerchant = await postJson(baseUrl, "/v1/price-protection/check", {
      order_id: "ORD-POP-MERCHANT",
    });
    expect(popMerchant.status).toBe(200);
    expect(popMerchant.data.eligible).toBe(false);
    expect(popMerchant.data.code).toBe("POP_MANUAL_APPLY_REQUIRED");

    const flashSale = await postJson(baseUrl, "/v1/price-protection/check", {
      order_id: "ORD-V5-NORMAL",
      is_flash_sale: true,
    });
    expect(flashSale.status).toBe(200);
    expect(flashSale.data).toEqual({
      eligible: false,
      code: "PROMO_EXCLUDED",
      diff_amount: 0,
    });
  });

  it("POST /v1/coupons/compensate issues once and enforces 30-day cooldown + reset", async () => {
    const { baseUrl } = await startSandbox();

    const seededCooldown = await postJson(baseUrl, "/v1/coupons/compensate", {
      user_id: "U_COOLDOWN",
      order_id: "ORD-V5-NORMAL",
      coupon_tier: "COMP_20_YUAN",
      reason: "Delivery delay",
    });
    expect(seededCooldown.status).toBe(429);
    expect(seededCooldown.data.error_code).toBe("ERR_COOLDOWN_ACTIVE");
    expect(seededCooldown.data.cooldown_days).toBe(30);

    const issued = await postJson(baseUrl, "/v1/coupons/compensate", {
      user_id: "U_FRESH_001",
      order_id: "ORD-V5-NORMAL",
      coupon_tier: "COMP_20_YUAN",
      reason: "Packaging damaged",
    });
    expect(issued.status).toBe(200);
    expect(issued.data.status).toBe("ISSUED");
    expect(issued.data.user_id).toBe("U_FRESH_001");
    expect(issued.data.coupon_tier).toBe("COMP_20_YUAN");

    const repeat = await postJson(baseUrl, "/v1/coupons/compensate", {
      user_id: "U_FRESH_001",
      order_id: "ORD-V5-NORMAL",
      coupon_tier: "COMP_20_YUAN",
      reason: "Repeat request",
    });
    expect(repeat.status).toBe(429);
    expect(repeat.data.error_code).toBe("ERR_COOLDOWN_ACTIVE");

    const resetRes = await postJson(baseUrl, "/v1/admin/reset", {});
    expect(resetRes.status).toBe(200);
    expect(resetRes.data.ok).toBe(true);

    const afterReset = await postJson(baseUrl, "/v1/coupons/compensate", {
      user_id: "U_FRESH_001",
      order_id: "ORD-V5-NORMAL",
      coupon_tier: "COMP_10_YUAN",
      reason: "After reset",
    });
    expect(afterReset.status).toBe(200);
    expect(afterReset.data.status).toBe("ISSUED");
  });

  it("POST /v1/escalations validates queue_group, simulates U_OVERFLOW 503, and reproduces Intentional Defect B", async () => {
    const { baseUrl } = await startSandbox();

    const invalidQueue = await postJson(baseUrl, "/v1/escalations", {
      user_id: "U_NORMAL",
      queue_group: "UNKNOWN_QUEUE",
      summary: "Need manual intervention",
    });
    expect(invalidQueue.status).toBe(400);
    expect(invalidQueue.data.error_code).toBe("ERR_INVALID_QUEUE_GROUP");

    const overflow = await postJson(baseUrl, "/v1/escalations", {
      user_id: "U_OVERFLOW",
      order_id: "ORD-V5-NORMAL",
      queue_group: "VIP_AFTERSALES",
      summary: "Urgent escalation",
    });
    expect(overflow.status).toBe(503);
    expect(overflow.data.error_code).toBe("QUEUE_OVERFLOW");

    // INTENTIONAL DEFECT B: summary > 500 chars mistakenly returns 200 QUEUED
    const longSummary = "A".repeat(600);
    const defectB = await postJson(baseUrl, "/v1/escalations", {
      user_id: "U_NORMAL",
      order_id: "ORD-V5-NORMAL",
      queue_group: "VIP_AFTERSALES",
      summary: longSummary,
    });
    expect(defectB.status).toBe(200);
    expect(defectB.data.status).toBe("QUEUED");
    expect(defectB.data.summary_length).toBe(600);
  });
});
