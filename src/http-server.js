import http from "node:http";
import { randomUUID } from "node:crypto";
import { parseEther } from "ethers";
import { MySqlTransactionStore } from "./mysql-store.js";
import { MongoAuditStore } from "./mongo-audit-store.js";
import { EthersBlockchainAdapter } from "./blockchain-adapter.js";
import {
  applySecurityHeaders,
  authenticate,
  createRateLimiter,
  resolveClientAddress,
  assertManualFailureAllowed
} from "./security.js";
import { parseTransactionId } from "./path-security.js";
import { toPublicHttpError } from "./http-errors.js";
import {
  requireNonEmptyString,
  validateTransactionInput
} from "./validation.js";
import { submitViaBlockchain } from "./blockchain-submission-service.js";
import { loadConfig } from "./config.js";
import { sanitizeError } from "./logging.js";
import { createApplicationMetrics, routeTemplate } from "./metrics.js";

const config = loadConfig();

const rateLimit = createRateLimiter({
  windowMs: config.rateLimitWindowMs,
  maxRequests: config.rateLimitMax,
  maxClients: config.rateLimitMaxClients
});

const metrics = createApplicationMetrics();

const mysqlStore = new MySqlTransactionStore({
  url: config.mysqlUrl,
  maxPoolSize: config.mysqlPoolMax,
  ssl: config.mysqlSsl
});

const mongoStore = new MongoAuditStore({
  url: config.mongoUrl,
  databaseName: config.mongoDatabase,
  maxPoolSize: config.mongoMaxPoolSize,
  tls: config.mongoTls
});

const blockchain = config.blockchainEnabled
  ? EthersBlockchainAdapter.fromConfig({
      rpcUrl: config.chainRpcUrl,
      rpcUrls: config.chainRpcUrls,
      privateKey: config.signerPrivateKey,
      contractAddress: config.anchorContractAddress,
      chainId: config.chainId,
      confirmationDepth: config.chainConfirmations
    })
  : null;

function json(response, requestId, statusCode, body, extraHeaders = {}) {
  response.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "X-Request-ID": requestId,
    ...extraHeaders
  });
  response.end(JSON.stringify(body));
}

function clientKey(request) {
  return resolveClientAddress(request, config.trustedProxyHops);
}

function assertJsonRequest(request) {
  const contentType = request.headers["content-type"] ?? "";

  if (!contentType.toLowerCase().startsWith("application/json")) {
    const error = new Error("content-type must be application/json");
    error.statusCode = 415;
    throw error;
  }
}

async function readJson(request) {
  let size = 0;
  const chunks = [];

  for await (const chunk of request) {
    size += chunk.length;

    if (size > 32 * 1024) {
      const error = new Error("request body too large");
      error.statusCode = 413;
      throw error;
    }

    chunks.push(chunk);
  }

  if (size === 0) return {};

  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      const error = new Error("request body must be a JSON object");
      error.statusCode = 400;
      throw error;
    }

    return body;
  } catch (error) {
    if (error?.statusCode) throw error;

    const invalidJson = new Error("invalid JSON");
    invalidJson.statusCode = 400;
    throw invalidJson;
  }
}

async function createTransaction(body, request) {
  const headerIdempotencyKey = request.headers["idempotency-key"];
  const bodyIdempotencyKey = body.idempotencyKey;

  if (
    headerIdempotencyKey !== undefined &&
    bodyIdempotencyKey !== undefined &&
    headerIdempotencyKey !== bodyIdempotencyKey
  ) {
    const error = new Error("idempotency key mismatch between header and body");
    error.code = "IDEMPOTENCY_KEY_MISMATCH";
    error.statusCode = 400;
    throw error;
  }

  const idempotencyKey = bodyIdempotencyKey ?? headerIdempotencyKey;

  const input = validateTransactionInput({
    idempotencyKey,
    from: body.from,
    to: body.to,
    amount: body.amount
  });

  return mysqlStore.createOrGet({
    id: randomUUID(),
    ...input
  });
}

async function getTransaction(id) {
  return mysqlStore.get(id);
}

async function transitionTransaction(id, nextStatus, patch = {}) {
  return mysqlStore.transition(id, nextStatus, patch);
}

const server = http.createServer(async (request, response) => {
  const requestStartedAt = process.hrtime.bigint();
  const requestRoute = routeTemplate(request.url ?? "/");
  let metricsRecorded = false;
  const originalEnd = response.end.bind(response);

  response.end = (...args) => {
    if (!metricsRecorded) {
      metricsRecorded = true;
      const durationSeconds = Number(process.hrtime.bigint() - requestStartedAt) / 1e9;
      metrics.increment("tx_service_http_requests_total", {
        method: request.method ?? "UNKNOWN",
        route: requestRoute,
        status: String(response.statusCode ?? 200)
      });
      metrics.observe("tx_service_http_request_duration_seconds", {
        method: request.method ?? "UNKNOWN",
        route: requestRoute
      }, durationSeconds);
    }
    return originalEnd(...args);
  };

  const incomingRequestId =
    request.headers["x-request-id"]?.toString() || randomUUID();

  if (
    incomingRequestId.length > 128 ||
    /[\x00-\x1F\x7F]/.test(incomingRequestId)
  ) {
    response.writeHead(400, {
      "Content-Type": "application/json; charset=utf-8"
    });
    response.end(JSON.stringify({ error: "invalid request id" }));
    return;
  }

  const requestId = incomingRequestId;
  const origin = request.headers.origin ?? "";

  applySecurityHeaders(
    response,
    config.corsOrigin && origin === config.corsOrigin
      ? config.corsOrigin
      : ""
  );

  if (request.method === "OPTIONS") {
    if (!config.corsOrigin) {
      response.writeHead(204, {
        "X-Request-ID": requestId
      });
      response.end();
      return;
    }

    if (origin !== config.corsOrigin) {
      json(response, requestId, 403, { error: "origin not allowed" });
      return;
    }

    response.writeHead(204, {
      "X-Request-ID": requestId,
      "Access-Control-Allow-Origin": config.corsOrigin,
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers":
        "Authorization, Content-Type, Idempotency-Key, X-Request-ID",
      "Access-Control-Max-Age": "600",
      "Vary": "Origin"
    });
    response.end();
    return;
  }

  try {
    const parsedUrl = new URL(request.url ?? "/", "http://localhost");
    const pathname = parsedUrl.pathname;

    if (request.method === "GET" && pathname === "/health") {
      json(response, requestId, 200, {
        status: "ok",
        blockchain: Boolean(blockchain)
      });
      return;
    }

    if (request.method === "GET" && pathname === "/ready") {
      await mysqlStore.healthCheck();
      await mongoStore.healthCheck();

      if (blockchain) {
        await blockchain.healthCheck(config.chainId);
      }

      json(response, requestId, 200, {
        status: "ready"
      });
      return;
    }

    const requestClientKey = clientKey(request);
    const localRate = rateLimit(requestClientKey);

    if (!localRate.allowed) {
      json(response, requestId, 429, { error: "rate limit exceeded" }, {
        "Retry-After": String(localRate.retryAfterSeconds)
      });
      return;
    }

    const distributedRate = await mysqlStore.consumeRateLimit(
      requestClientKey,
      {
        windowMs: config.rateLimitWindowMs,
        maxRequests: config.rateLimitMax,
        maxClients: config.rateLimitMaxClients
      }
    );

    if (!distributedRate.allowed) {
      json(response, requestId, 429, { error: "rate limit exceeded" }, {
        "Retry-After": String(distributedRate.retryAfterSeconds)
      });
      return;
    }

    if (request.method === "GET" && pathname === "/metrics") {
      authenticate(request, config.apiToken);
      response.writeHead(200, {
        "Content-Type": "text/plain; version=0.0.4; charset=utf-8",
        "X-Request-ID": requestId,
        "Cache-Control": "no-store"
      });
      response.end(metrics.renderPrometheus());
      return;
    }

    authenticate(request, config.apiToken);

    if (request.method === "POST" && pathname === "/v1/transactions") {
      assertJsonRequest(request);

      const body = await readJson(request);
      const transaction = await createTransaction(body, request);

      json(response, requestId, 201, transaction);
      return;
    }

    const submitMatch = pathname.match(
      /^\/v1\/transactions\/([^/]+)\/submit$/
    );

    if (request.method === "POST" && submitMatch) {
      assertJsonRequest(request);

      const body = await readJson(request);

      if (Object.keys(body).length > 0) {
        const error = new Error(
          "the /submit request body must be empty; blockchain submission is service-controlled"
        );
        error.code = "SUBMIT_BODY_NOT_ALLOWED";
        error.statusCode = 400;
        throw error;
      }

      const transaction = await getTransaction(
        parseTransactionId(submitMatch[1])
      );

      const result = await submitViaBlockchain({
        transaction,
        blockchain,
        transitionTransaction,
        getTransaction,
        withSubmissionLock: (operation) =>
          mysqlStore.withAdvisoryLock(
            `blockchain-signer:${config.chainId}`,
            config.chainSignerLockTimeoutSeconds,
            operation
          )
      });

      metrics.increment("tx_service_blockchain_broadcast_total", {
        outcome: result.reused ? "reused" : "submitted"
      });

      json(
        response,
        requestId,
        result.reused ? 200 : 202,
        {
          transaction: result.transaction,
          ...(result.blockchain ? { blockchain: result.blockchain } : {})
        }
      );
      return;
    }

    const confirmMatch = pathname.match(
      /^\/v1\/transactions\/([^/]+)\/confirm$/
    );

    if (request.method === "POST" && confirmMatch) {
      const transactionId = parseTransactionId(confirmMatch[1]);
      const transaction = await getTransaction(transactionId);
      let verification = null;

      if (blockchain) {
        if (!transaction.txHash) {
          const error = new Error("transaction must be SUBMITTED before blockchain confirmation");
          error.code = "TRANSACTION_NOT_SUBMITTED";
          error.statusCode = 409;
          throw error;
        }
        verification = await blockchain.verifySubmittedTransaction({
          transactionId,
          sender: transaction.from,
          receiver: transaction.to,
          amountWei: parseEther(transaction.amount),
          txHash: transaction.txHash
        });

        metrics.increment("tx_service_blockchain_verification_total", {
          outcome: verification.confirmed ? "confirmed" : verification.reverted ? "reverted" : "pending"
        });

        if (!verification.confirmed) {
          if (verification.reverted) {
            await transitionTransaction(transactionId, "FAILED", {
              failureReason: "blockchain transaction reverted"
            });
          }

          const error = new Error(
            verification.reverted
              ? "blockchain transaction reverted"
              : "blockchain transaction is not confirmed yet"
          );
          error.code = verification.reverted
            ? "BLOCKCHAIN_REVERTED"
            : "NOT_CONFIRMED";
          error.statusCode = 409;
          throw error;
        }
      }

      const confirmed = await transitionTransaction(
        transactionId,
        "CONFIRMED",
        blockchain
          ? {
              confirmedBlockNumber: verification.receipt.blockNumber,
              confirmedBlockHash: verification.receipt.blockHash
            }
          : {}
      );

      json(response, requestId, 200, confirmed);
      return;
    }

    const failMatch = pathname.match(
      /^\/v1\/transactions\/([^/]+)\/fail$/
    );

    if (request.method === "POST" && failMatch) {
      assertJsonRequest(request);

      const body = await readJson(request);
      const transactionId = parseTransactionId(failMatch[1]);
      const current = await getTransaction(transactionId);
      assertManualFailureAllowed(current);
      const transaction = await transitionTransaction(
        transactionId,
        "FAILED",
        {
          failureReason: body.reason
            ? requireNonEmptyString(body.reason, "reason", 500)
            : "transaction failed"
        }
      );

      json(response, requestId, 200, transaction);
      return;
    }

    const anchorMatch = pathname.match(
      /^\/v1\/transactions\/([^/]+)\/anchor$/
    );

    if (request.method === "POST" && anchorMatch) {
      const transaction = await getTransaction(
        parseTransactionId(anchorMatch[1])
      );

      const result = await submitViaBlockchain({
        transaction,
        blockchain,
        transitionTransaction,
        withSubmissionLock: (operation) =>
          mysqlStore.withAdvisoryLock(
            `blockchain-signer:${config.chainId}`,
            config.chainSignerLockTimeoutSeconds,
            operation
          )
      });

      metrics.increment("tx_service_blockchain_broadcast_total", {
        outcome: result.reused ? "reused" : "submitted"
      });

      const responseBody = {
        transaction: result.transaction,
        ...(result.blockchain ? { blockchain: result.blockchain } : {}),
        ...(result.transaction.status === "SUBMITTED"
          ? {
              nextStep: `POST /v1/transactions/${transaction.id}/confirm after the transaction is mined`
            }
          : {})
      };

      json(
        response,
        requestId,
        result.reused ? 200 : 202,
        responseBody
      );
      return;
    }

    const match = pathname.match(/^\/v1\/transactions\/([^/]+)$/);

    if (request.method === "GET" && match) {
      json(
        response,
        requestId,
        200,
        await getTransaction(parseTransactionId(match[1]))
      );
      return;
    }

    const eventsMatch = pathname.match(
      /^\/v1\/transactions\/([^/]+)\/events$/
    );

    if (request.method === "GET" && eventsMatch) {
      const transactionId = parseTransactionId(eventsMatch[1]);
      const events = await mongoStore.listEvents(transactionId);

      json(response, requestId, 200, { events });
      return;
    }

    json(response, requestId, 404, { error: "not found" });
  } catch (error) {
    if (error?.code === "BLOCKCHAIN_BROADCAST_UNKNOWN") {
      metrics.increment("tx_service_blockchain_broadcast_total", { outcome: "unknown" });
    } else if (error?.code === "BLOCKCHAIN_DISABLED") {
      metrics.increment("tx_service_blockchain_broadcast_total", { outcome: "disabled" });
    } else if (error?.code === "BLOCKCHAIN_VERIFICATION_FAILED") {
      metrics.increment("tx_service_blockchain_verification_total", { outcome: "rejected" });
    } else if (error?.code === "BLOCKCHAIN_FEE_POLICY_EXCEEDED") {
      metrics.increment("tx_service_blockchain_broadcast_total", { outcome: "fee_policy_rejected" });
    } else if (error?.code === "BLOCKCHAIN_SIGNER_LOCK_UNAVAILABLE") {
      metrics.increment("tx_service_blockchain_broadcast_total", { outcome: "signer_lock_unavailable" });
    }

    const publicError = toPublicHttpError(error);

    if (publicError.statusCode >= 500) {
      const logEntry = {
        event: "request_error",
        requestId,
        name: error?.name ?? "Error",
        code: error?.code ?? "INTERNAL"
      };

      if (error?.code === "BLOCKCHAIN_BROADCAST_UNKNOWN" && error?.cause) {
        logEntry.cause = sanitizeError(error.cause);
      }

      console.error(JSON.stringify(logEntry));
    }

    json(response, requestId, publicError.statusCode, {
      error: publicError.message
    });
  }
});

server.keepAliveTimeout = 5_000;
server.headersTimeout = 10_000;
server.requestTimeout = 15_000;

async function start() {
  await mysqlStore.healthCheck();
  await mongoStore.healthCheck();

  if (blockchain) {
    await blockchain.healthCheck(config.chainId);
  }

  server.listen(config.port, () => {
    console.log(JSON.stringify({
      event: "server_started",
      port: config.port,
      database: "mysql",
      auditStore: "mongodb",
      blockchain: Boolean(blockchain),
      environment: config.nodeEnv
    }));
  });
}

async function shutdown(signal) {
  console.log(JSON.stringify({ event: "shutdown_started", signal }));

  server.close(async () => {
    await Promise.allSettled([
      mysqlStore.close(),
      mongoStore.close()
    ]);

    process.exit(0);
  });
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await start();

export { server };
