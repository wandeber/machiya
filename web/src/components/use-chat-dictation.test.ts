import { afterEach, expect, it, vi } from "vitest";
import { requestMicrophone } from "./use-chat-dictation";

afterEach(() => { vi.unstubAllGlobals(); });

function permissionPrompt() {
  let allow!: (stream: MediaStream) => void;
  const prompt = new Promise<MediaStream>(resolve => { allow = resolve; });
  const stop = vi.fn();
  const stream = { getTracks: () => [{ stop }] } as unknown as MediaStream;
  const getUserMedia = vi.fn(() => prompt);
  vi.stubGlobal("navigator", { mediaDevices: { getUserMedia } });
  return { grant: () => allow(stream), stream, stop, getUserMedia };
}

it("does not start capture after the operator's command expires during a browser prompt", async () => {
  const { grant, stop } = permissionPrompt();
  const request = new AbortController();
  const capture = requestMicrophone(request.signal, () => true);
  request.abort();
  expect(await capture).toBeUndefined();
  grant();
  await Promise.resolve();
  expect(stop).toHaveBeenCalledOnce();
});

it("checks the visible question before asking and after permission is granted", async () => {
  const { grant, getUserMedia, stop } = permissionPrompt();
  const { signal } = new AbortController();
  let selected = false;
  expect(await requestMicrophone(signal, () => selected)).toBeUndefined();
  expect(getUserMedia).not.toHaveBeenCalled();
  selected = true;
  const capture = requestMicrophone(signal, () => selected);
  selected = false;
  grant();
  expect(await capture).toBeUndefined();
  expect(stop).toHaveBeenCalledOnce();
});
