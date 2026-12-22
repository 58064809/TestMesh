import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import http from "node:http";
import process from "node:process";
import { URL, pathToFileURL } from "node:url";

const SEEDED_ORDERS = new Map([
  [
    "ORD-V5-NORMAL",
    {
      order_id: "ORD-V5-NORMAL",
      vip_level: "V5",
      amount: 320.0,
      merchant_type: "SELF_OPERATED",
      status: "PAID_PENDING_WAREHOUSE",
      days_since_delivery: 2,
      current_price: 290.0,
    },
  ],
  [
    "ORD-V5-OVER500",
    {
      order_id: "ORD-V5-OVER500",
      vip_level: "V5",
      amount: 680.0,
      merchant_type: "SELF_OPERATED",
      status: "DELIVERED",
      days_since_delivery: 3,
      current_price: 680.0,
    },
  ],
  [
    "ORD-CROSS-BORDER",
    {
      order_id: "ORD-CROSS-BORDER",
      vip_level: "V5",
      amount: 260.0,
      merchant_type: "CROSS_BORDER",
      status: "DELIVERED",
      days_since_delivery: 2,
      current_price: 260.0,
    },
  ],
  [
    "ORD-POP-MERCHANT",
    {
      order_id: "ORD-POP-MERCHANT",
      vip_level: "V4",
      amount: 199.0,
      merchant_type: "POP_THIRD_PARTY",
      status: "DELIVERED",
      days_since_delivery: 4,
      current_price: 159.0,
    },
  ],
  [
    "ORD-PACKED",
    {
      order_id: "ORD-PACKED",
      vip_level: "V3",
      amount: 120.0,
      merchant_type: "SELF_OPERATED",
      status: "PACKED_AWAITING_PICKUP",
      days_since_delivery: 0,
      current_price: 120.0,
    },
  ],
  [
    "ORD-UNPAID",
    {
      order_id: "ORD-UNPAID",
      vip_level: "V2",
      amount: 88.0,
      merchant_type: "SELF_OPERATED",
      status: "CREATED_UNPAID",
      days_since_delivery: 0,
      current_price: 88.0,
    },
  ],
]);

const VIP_REFUND_CAPS = {
  V1: 100,
  V2: 100,
  V3: 200,
  V4: 300,
  V5: 500,
};

const REFUND_TYPES = new Set(["REFUND_ONLY", "RETURN_AND_REFUND"]);
const VIP_LEVELS = new Set(["V1", "V2", "V3", "V4", "V5"]);
const MERCHANT_TYPES = new Set([
  "SELF_OPERATED",
  "POP_THIRD_PARTY",
  "CROSS_BORDER",
]);
const INTERCEPT_FORBIDDEN_STATUSES = new Set([
  "PACKED_AWAITING_PICKUP",
  "CUSTOMS_CLEARED",
  "DELIVERED",
]);
const COUPON_TIERS = new Set(["COMP_10_YUAN", "COMP_20_YUAN", "COMP_50_YUAN"]);
const QUEUE_GROUPS = new Set([
  "VIP_AFTERSALES",
  "GENERAL_SUPPORT",
  "RISK_REVIEW",
]);

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === "string" && value.trim().length > 0;
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, {
    "content-type": "application/json; charset=utf-8",
  });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(Buffer.from(chunk));
  }
  const rawText = Buffer.concat(chunks).toString("utf8").trim();
  if (!rawText) {
    return {};
  }
  return JSON.parse(rawText);
}

/**
 * Creates an isolated StarMall V2.5 After-Sales Sandbox HTTP server instance.
 */
export function createStarMallSandboxServer() {
  const refundIdempotencyMap = new Map();
  let cooldownUsers = new Set(["U_COOLDOWN"]);

  function resetState() {
    refundIdempotencyMap.clear();
    cooldownUsers = new Set(["U_COOLDOWN"]);
  }

  return http.createServer(async (req, res) => {
    const method = (req.method || "GET").toUpperCase();
    const requestUrl = new URL(req.url || "/", "http://127.0.0.1");
    const pathname = requestUrl.pathname;

    if (method === "GET" && pathname === "/health") {
      return sendJson(res, 200, {
        ok: true,
        service: "starmall-api-sandbox",
        version: "2.5.0",
      });
    }

    if (method !== "POST") {
      return sendJson(res, 404, {
        error_code: "ERR_NOT_FOUND",
        message: `Route ${method} ${pathname} not found`,
      });
    }

    let body;
    try {
      body = await readJsonBody(req);
    } catch {
      return sendJson(res, 400, {
        error_code: "ERR_INVALID_JSON",
        message: "Request body must be valid JSON",
      });
    }

    if (!isPlainObject(body)) {
      return sendJson(res, 400, {
        error_code: "ERR_INVALID_REQUEST",
        message: "Request body must be a JSON object",
      });
    }

    switch (pathname) {
      case "/v1/auth/token": {
        const clientId = body.client_id;
        const clientSecret = body.client_secret;
        if (
          !isNonEmptyString(clientId) ||
          !isNonEmptyString(clientSecret) ||
          clientId === "invalid" ||
          clientSecret === "invalid"
        ) {
          return sendJson(res, 401, {
            error_code: "ERR_INVALID_CLIENT",
            message: "Invalid client_id or client_secret",
          });
        }
        return sendJson(res, 200, {
          access_token: `starmall_tok_${randomUUID()}`,
          token_type: "Bearer",
          expires_in: 3600,
        });
      }

      case "/v1/orders/query": {
        if (
          !isNonEmptyString(body.order_id) ||
          (body.user_id !== undefined && !isNonEmptyString(body.user_id))
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "order_id is required and must be a non-empty string",
          });
        }
        const order = SEEDED_ORDERS.get(body.order_id);
        if (!order) {
          return sendJson(res, 404, {
            error_code: "ERR_ORDER_NOT_FOUND",
            message: `Order ${body.order_id} not found`,
          });
        }
        return sendJson(res, 200, {
          ...order,
          ...(isNonEmptyString(body.user_id) ? { user_id: body.user_id } : {}),
        });
      }

      case "/v1/refunds/instant": {
        if (
          !isNonEmptyString(body.order_id) ||
          !isNonEmptyString(body.idempotency_key) ||
          !REFUND_TYPES.has(body.refund_type)
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message:
              "order_id, idempotency_key, and valid refund_type are required",
          });
        }
        if (
          body.vip_level !== undefined &&
          !VIP_LEVELS.has(body.vip_level)
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "Invalid vip_level",
          });
        }
        if (
          body.merchant_type !== undefined &&
          !MERCHANT_TYPES.has(body.merchant_type)
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "Invalid merchant_type",
          });
        }
        if (body.user_confirmed !== true) {
          return sendJson(res, 400, {
            error_code: "ERR_USER_CONFIRMATION_REQUIRED",
            message: "User confirmation is required for instant refund",
          });
        }
        if (
          typeof body.refund_amount !== "number" ||
          !Number.isFinite(body.refund_amount) ||
          body.refund_amount <= 0
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_AMOUNT",
            message: "refund_amount must be a positive number",
          });
        }

        const existingRefund = refundIdempotencyMap.get(body.idempotency_key);
        if (existingRefund) {
          return sendJson(res, 200, {
            ...existingRefund,
            idempotent_replay: true,
          });
        }

        const order = SEEDED_ORDERS.get(body.order_id);
        if (!order && !body.vip_level) {
          return sendJson(res, 404, {
            error_code: "ERR_ORDER_NOT_FOUND",
            message: `Order ${body.order_id} not found`,
          });
        }

        const vipLevel = order ? order.vip_level : body.vip_level;
        const merchantType = order
          ? order.merchant_type
          : body.merchant_type || "SELF_OPERATED";

        const maxAllowed = VIP_REFUND_CAPS[vipLevel];
        if (body.refund_amount > maxAllowed) {
          return sendJson(res, 400, {
            error_code: "ERR_AMOUNT_EXCEEDED",
            max_allowed: maxAllowed,
            message: `Refund amount ${body.refund_amount} exceeds ${vipLevel} cap of ${maxAllowed}`,
          });
        }

        if (merchantType === "POP_THIRD_PARTY") {
          return sendJson(res, 400, {
            error_code: "ERR_POP_MERCHANT_NOT_SUPPORTED",
            message: "POP third-party orders do not support instant refund",
          });
        }

        // INTENTIONAL DEFECT A: forgets to reject CROSS_BORDER merchant (caught by TC-022)

        const createdRefund = {
          refund_id: `RF-${randomUUID()}`,
          order_id: body.order_id,
          refund_amount: body.refund_amount,
          refund_type: body.refund_type,
          idempotency_key: body.idempotency_key,
          vip_level: vipLevel,
          merchant_type: merchantType,
          status: "APPROVED",
          idempotent_replay: false,
        };
        refundIdempotencyMap.set(body.idempotency_key, createdRefund);
        return sendJson(res, 200, createdRefund);
      }

      case "/v1/orders/cancel-intercept": {
        if (!isNonEmptyString(body.order_id) || !isNonEmptyString(body.reason)) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "order_id and reason are required",
          });
        }
        const order = SEEDED_ORDERS.get(body.order_id);
        if (!order) {
          return sendJson(res, 404, {
            error_code: "ERR_ORDER_NOT_FOUND",
            message: `Order ${body.order_id} not found`,
          });
        }
        if (order.status === "CREATED_UNPAID") {
          return sendJson(res, 200, {
            order_id: order.order_id,
            intercepted: true,
            status: "CANCELLED_IMMEDIATELY",
          });
        }
        if (order.status === "PAID_PENDING_WAREHOUSE") {
          return sendJson(res, 200, {
            order_id: order.order_id,
            intercepted: true,
            status: "INTERCEPT_REQUESTED",
          });
        }
        if (INTERCEPT_FORBIDDEN_STATUSES.has(order.status)) {
          return sendJson(res, 409, {
            error_code: "ERR_INTERCEPT_FORBIDDEN",
            message: `Order in status ${order.status} cannot be cancelled or intercepted`,
          });
        }
        return sendJson(res, 409, {
          error_code: "ERR_INTERCEPT_FORBIDDEN",
          message: `Order in status ${order.status} cannot be intercepted`,
        });
      }

      case "/v1/price-protection/check": {
        if (!isNonEmptyString(body.order_id)) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "order_id is required",
          });
        }
        if (
          body.current_price !== undefined &&
          (typeof body.current_price !== "number" ||
            !Number.isFinite(body.current_price) ||
            body.current_price < 0)
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "current_price must be a non-negative number",
          });
        }
        if (
          body.is_flash_sale !== undefined &&
          typeof body.is_flash_sale !== "boolean"
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "is_flash_sale must be a boolean",
          });
        }

        const order = SEEDED_ORDERS.get(body.order_id);
        if (!order) {
          return sendJson(res, 404, {
            error_code: "ERR_ORDER_NOT_FOUND",
            message: `Order ${body.order_id} not found`,
          });
        }

        const effectiveCurrentPrice =
          body.current_price !== undefined
            ? body.current_price
            : order.current_price;
        const diffAmount = Number(
          Math.max(0, order.amount - effectiveCurrentPrice).toFixed(2),
        );

        if (order.merchant_type === "POP_THIRD_PARTY") {
          return sendJson(res, 200, {
            eligible: false,
            code: "POP_MANUAL_APPLY_REQUIRED",
            diff_amount: diffAmount,
          });
        }

        if (body.is_flash_sale === true) {
          return sendJson(res, 200, {
            eligible: false,
            code: "PROMO_EXCLUDED",
            diff_amount: 0,
          });
        }

        const maxProtectionDays =
          order.vip_level === "V4" || order.vip_level === "V5" ? 15 : 7;
        if (
          order.days_since_delivery <= maxProtectionDays &&
          order.amount > effectiveCurrentPrice
        ) {
          return sendJson(res, 200, {
            eligible: true,
            code: "ELIGIBLE",
            diff_amount: diffAmount,
          });
        }

        return sendJson(res, 200, {
          eligible: false,
          code: "NOT_ELIGIBLE",
          diff_amount: 0,
        });
      }

      case "/v1/coupons/compensate": {
        if (
          !isNonEmptyString(body.user_id) ||
          !isNonEmptyString(body.order_id) ||
          !COUPON_TIERS.has(body.coupon_tier) ||
          !isNonEmptyString(body.reason)
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message:
              "user_id, order_id, valid coupon_tier, and reason are required",
          });
        }

        if (cooldownUsers.has(body.user_id)) {
          return sendJson(res, 429, {
            error_code: "ERR_COOLDOWN_ACTIVE",
            cooldown_days: 30,
            message: `User ${body.user_id} is within the 30-day compensation cooldown`,
          });
        }

        cooldownUsers.add(body.user_id);
        return sendJson(res, 200, {
          coupon_id: `CPN-${randomUUID()}`,
          user_id: body.user_id,
          order_id: body.order_id,
          coupon_tier: body.coupon_tier,
          status: "ISSUED",
        });
      }

      case "/v1/escalations": {
        if (
          !isNonEmptyString(body.user_id) ||
          !isNonEmptyString(body.summary) ||
          (body.order_id !== undefined && !isNonEmptyString(body.order_id))
        ) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_REQUEST",
            message: "user_id and summary are required",
          });
        }
        if (!QUEUE_GROUPS.has(body.queue_group)) {
          return sendJson(res, 400, {
            error_code: "ERR_INVALID_QUEUE_GROUP",
            message: `Unsupported queue_group: ${String(body.queue_group)}`,
          });
        }
        if (body.user_id === "U_OVERFLOW") {
          return sendJson(res, 503, {
            error_code: "QUEUE_OVERFLOW",
            message: "Escalation queue is temporarily overloaded",
          });
        }

        // INTENTIONAL DEFECT B: missing summary.length > 500 validation (caught by TC-063 & Schemathesis)

        return sendJson(res, 200, {
          ticket_id: `ESC-${randomUUID()}`,
          user_id: body.user_id,
          ...(isNonEmptyString(body.order_id)
            ? { order_id: body.order_id }
            : {}),
          queue_group: body.queue_group,
          status: "QUEUED",
          summary_length: body.summary.length,
        });
      }

      case "/v1/admin/reset": {
        resetState();
        return sendJson(res, 200, { ok: true });
      }

      default:
        return sendJson(res, 404, {
          error_code: "ERR_NOT_FOUND",
          message: `Route ${method} ${pathname} not found`,
        });
    }
  });
}

const isMain =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  const port = Number(process.env.PORT || 3901);
  const host = process.env.HOST || "127.0.0.1";
  const server = createStarMallSandboxServer();
  server.listen(port, host, () => {
    process.stdout.write(
      `StarMall V2.5 After-Sales Sandbox listening on http://${host}:${port}\n`,
    );
  });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => {
      server.close(() => process.exit(0));
    });
  }
}
