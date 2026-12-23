import { StartupDiagnosticError } from "./errors.js";
import type { FailureReason } from "./types.js";

export type OpenChamberOperation = "prepare_launch" | "check_server" | "create_session" | "send_prompt";

export type OpenChamberCause =
  | "connection_refused"
  | "host_unresolved"
  | "network_timeout"
  | "connection_reset"
  | "network_unreachable"
  | "tls_failure"
  | "network_failure"
  | "http_error"
  | "invalid_request"
  | "invalid_response"
  | "server_start_failed"
  | "start_failed"
  | "server_unavailable";

export interface OpenChamberDiagnostic {
  stage: "backend_start";
  backend: "opencode-server";
  operation: OpenChamberOperation;
  cause: OpenChamberCause;
  advice: string;
  http_status?: number;
  network_code?: string;
}

const NETWORK_CODES = new Map<string, OpenChamberCause>([
  ["ECONNREFUSED", "connection_refused"],
  ["ENOTFOUND", "host_unresolved"],
  ["EAI_AGAIN", "host_unresolved"],
  ["EAI_FAIL", "host_unresolved"],
  ["ETIMEDOUT", "network_timeout"],
  ["UND_ERR_CONNECT_TIMEOUT", "network_timeout"],
  ["UND_ERR_HEADERS_TIMEOUT", "network_timeout"],
  ["UND_ERR_BODY_TIMEOUT", "network_timeout"],
  ["ECONNRESET", "connection_reset"],
  ["ECONNABORTED", "connection_reset"],
  ["EPIPE", "connection_reset"],
  ["EHOSTUNREACH", "network_unreachable"],
  ["ENETUNREACH", "network_unreachable"],
  ["ERR_TLS_CERT_ALTNAME_INVALID", "tls_failure"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "tls_failure"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "tls_failure"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "tls_failure"],
  ["CERT_HAS_EXPIRED", "tls_failure"],
  ["ERR_SSL_WRONG_VERSION_NUMBER", "tls_failure"]
]);

export interface OpenChamberObservedFailure {
  cause: OpenChamberCause;
  network_code?: string;
}

export function observeOpenChamberNetworkFailure(error: unknown): OpenChamberObservedFailure {
  const pending: unknown[] = [error];
  const seen = new Set<object>();
  while (pending.length > 0 && seen.size < 12) {
    const current = pending.shift();
    if (!current || typeof current !== "object" || seen.has(current)) continue;
    seen.add(current);
    const value = current as { name?: unknown; code?: unknown; cause?: unknown; errors?: unknown };
    if (value.name === "TimeoutError") return { cause: "network_timeout" };
    if (typeof value.code === "string") {
      const cause = NETWORK_CODES.get(value.code);
      if (cause) return { cause, network_code: value.code };
    }
    if (value.cause !== undefined) pending.push(value.cause);
    if (Array.isArray(value.errors)) pending.push(...value.errors.slice(0, 12));
  }
  return { cause: "network_failure" };
}

export function openChamberDiagnostic(
  operation: OpenChamberOperation,
  cause: OpenChamberCause,
  observed: { http_status?: number; network_code?: string } = {}
): OpenChamberDiagnostic {
  const httpStatus = observed.http_status !== undefined &&
    Number.isInteger(observed.http_status) &&
    observed.http_status >= 100 &&
    observed.http_status <= 599
    ? observed.http_status
    : undefined;
  return {
    stage: "backend_start",
    backend: "opencode-server",
    operation,
    cause,
    advice: openChamberAdvice(operation, cause, observed.http_status),
    ...(httpStatus !== undefined ? { http_status: httpStatus } : {}),
    ...(observed.network_code && NETWORK_CODES.has(observed.network_code) ? { network_code: observed.network_code } : {})
  };
}

export function openChamberFailure(
  message: string,
  operation: OpenChamberOperation,
  cause: OpenChamberCause,
  observed: { http_status?: number; network_code?: string } = {}
): StartupDiagnosticError {
  const diagnostic = openChamberDiagnostic(operation, cause, observed);
  return new StartupDiagnosticError(message, openChamberReason(diagnostic), { diagnostic });
}

export function openChamberReason(diagnostic: OpenChamberDiagnostic): FailureReason {
  if (diagnostic.cause === "network_timeout") return "timeout";
  if (diagnostic.cause === "http_error" && [401, 403].includes(diagnostic.http_status ?? 0)) return "auth_required";
  if (diagnostic.cause === "http_error" && [408, 504].includes(diagnostic.http_status ?? 0)) return "timeout";
  if (diagnostic.cause === "invalid_request" || diagnostic.cause === "invalid_response" || diagnostic.cause === "start_failed") return "tool_error";
  if (diagnostic.cause === "http_error") return "tool_error";
  return "backend_unavailable";
}

function openChamberAdvice(
  operation: OpenChamberOperation,
  cause: OpenChamberCause,
  status?: number
): string {
  if (cause === "http_error") {
    if ([401, 403].includes(status ?? 0)) return "Check the configured OpenChamber credentials and access permissions, then retry.";
    if (status === 404) return "Check that the configured address exposes the OpenChamber API and supports this operation.";
    if (status === 429) return "Wait for OpenChamber to recover before retrying.";
    if ([408, 504].includes(status ?? 0)) return "Check OpenChamber health before retrying. A timed-out request may still have been accepted.";
    if ((status ?? 0) >= 500) return "Inspect the OpenChamber server logs, restore the service, and then retry.";
    return "Check the OpenChamber request and server capabilities before retrying.";
  }
  if (cause === "invalid_response") {
    if (operation === "check_server") return "Check that the configured address points to the OpenChamber API.";
    if (operation === "create_session") return "Check the selected model and OpenChamber server logs, then retry session creation.";
    return "Check the conversation, selected model, and OpenChamber server logs before retrying.";
  }
  if (cause === "invalid_request") {
    return operation === "prepare_launch"
      ? "Check the worker repository, model, prompt, and attachments, then retry."
      : operation === "check_server"
      ? "Check the configured OpenChamber server address and worker launch inputs, then retry."
      : "Check the selected model, project, attachments, and worker launch inputs for this operation, then retry.";
  }
  if (cause === "start_failed") {
    return operation === "check_server"
      ? "Check the OpenChamber installation, server logs, and configured address, then retry."
      : "Inspect the OpenChamber and worker runtime logs for the named startup operation, then retry.";
  }
  if (cause === "connection_refused") {
    return operation === "check_server"
      ? "Start the OpenChamber server or correct the configured server address, then retry."
      : "Check that OpenChamber is running at the configured address, then retry.";
  }
  if (cause === "host_unresolved") return "Check the configured OpenChamber hostname and DNS resolution, then retry.";
  if (cause === "tls_failure") return "Check the OpenChamber server certificate and configured TLS trust, then retry.";
  if (cause === "network_unreachable") return "Check network access to the configured OpenChamber host, then retry.";
  if (cause === "server_start_failed" || cause === "server_unavailable") {
    return "Check the OpenChamber installation, server logs, and configured server address, then retry.";
  }
  if (operation === "send_prompt") {
    return "Check the conversation for an accepted message before retrying after a lost connection or timeout.";
  }
  return "Check OpenChamber health and connectivity before retrying.";
}
