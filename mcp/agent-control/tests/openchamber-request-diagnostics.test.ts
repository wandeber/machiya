import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import { Readable } from "node:stream";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ControllerError } from "../src/core/errors.js";

const requestMock = vi.hoisted(() => vi.fn());
vi.mock("node:http", async importOriginal => {
  const actual = await importOriginal<typeof import("node:http")>();
  return { ...actual, request: requestMock };
});

import { chamberRequest } from "../src/activity/chamber-chat.js";

function mockResponse(status: number, body: string) {
  requestMock.mockImplementationOnce((_url: URL, _options: unknown, receive: (response: IncomingMessage) => void) => {
    const request = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    request.end = () => {
      const response = Readable.from([body]) as IncomingMessage;
      response.statusCode = status;
      receive(response);
    };
    return request;
  });
}

function mockNetworkFailure(error: Error) {
  requestMock.mockImplementationOnce((_url: URL, _options: unknown, _receive: unknown) => {
    const request = new EventEmitter() as EventEmitter & { end: (body?: string) => void };
    request.end = () => queueMicrotask(() => request.emit("error", error));
    return request;
  });
}

test("records a recognized OpenChamber network code without exposing error text", async () => {
  const networkError = Object.assign(new Error("private transport text"), {
    cause: { code: "ECONNRESET", message: "private cause text" }
  });
  mockNetworkFailure(networkError);
  mockNetworkFailure(networkError);

  let failure: unknown;
  try {
    await chamberRequest("session", {
      failure: "OpenChamber could not confirm that it created the conversation.",
      operation: "create_session",
      retryOnDisconnect: true
    });
  } catch (error) {
    failure = error;
  }

  expect(failure).toBeInstanceOf(ControllerError);
  expect(failure).toMatchObject({
    reason: "backend_unavailable",
    details: {
      diagnostic: {
        operation: "create_session",
        cause: "connection_reset",
        network_code: "ECONNRESET"
      }
    }
  });
  expect(JSON.stringify(failure)).not.toMatch(/private transport text|private cause text/);
  expect(requestMock).toHaveBeenCalledTimes(2);
});

test("retains an HTTP rejection status and prompt advice without retaining the response body", async () => {
  mockResponse(429, "private prompt response");

  let failure: unknown;
  try {
    await chamberRequest("session/ses_current/prompt", {
      failure: "OpenChamber could not confirm the message. Check the conversation before sending it again.",
      operation: "send_prompt"
    });
  } catch (error) {
    failure = error;
  }

  expect(failure).toMatchObject({
    reason: "tool_error",
    details: {
      diagnostic: {
        operation: "send_prompt",
        cause: "http_error",
        http_status: 429
      }
    }
  });
  expect(JSON.stringify(failure)).not.toContain("private prompt response");
  expect(requestMock).toHaveBeenCalledTimes(1);
});

beforeEach(() => requestMock.mockClear());
afterEach(() => requestMock.mockReset());
