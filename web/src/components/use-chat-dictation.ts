import { useEffect, useRef, useState } from "react";
import type { RefObject } from "react";

export interface DictationRequest {
  signal: AbortSignal;
  isCurrent: () => boolean;
}

// Browser permission prompts cannot be aborted. Stop any late stream before
// creating a recorder, even if the original card or command no longer exists.
export async function requestMicrophone(signal: AbortSignal, isCurrent: () => boolean) {
  if (signal.aborted || !isCurrent()) return;
  const stream = navigator.mediaDevices.getUserMedia({ audio: true });
  let cancel!: () => void;
  const cancelled = new Promise<undefined>(resolve => { cancel = () => resolve(undefined); });
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await Promise.race([cancelled, stream.then(value => {
      if (!signal.aborted && isCurrent()) return value;
      value.getTracks().forEach(track => track.stop());
    })]);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}

type DictationPhase = "idle" | "starting" | "recording" | "transcribing";

type Recording = {
  controller: AbortController;
  recorder?: MediaRecorder;
  stream?: MediaStream;
  audioContext?: AudioContext;
  animation?: number;
  timer?: number;
};

let activeRecorder: symbol | null = null;

const audioTypes = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm"];

function releaseCapture(recording: Recording) {
  recording.stream?.getTracks().forEach(track => track.stop());
  window.clearInterval(recording.timer);
  if (recording.animation !== undefined) window.cancelAnimationFrame(recording.animation);
  if (recording.audioContext && recording.audioContext.state !== "closed") {
    void recording.audioContext.close().catch(() => undefined);
  }
  recording.stream = undefined;
  recording.audioContext = undefined;
  recording.animation = undefined;
  recording.timer = undefined;
}

function discard(recording: Recording) {
  recording.controller.abort();
  const recorder = recording.recorder;
  if (recorder) {
    recorder.ondataavailable = null;
    recorder.onstop = null;
    recorder.onerror = null;
    try {
      if (recorder.state !== "inactive") recorder.stop();
    } catch {
      // Stopping the stream below still releases the microphone.
    }
  }
  releaseCapture(recording);
}

function microphoneError(error: unknown) {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "SecurityError") return "Allow microphone access to use dictation.";
    if (error.name === "NotFoundError") return "No microphone was found.";
    if (error.name === "NotReadableError") return "The microphone is unavailable. Check whether another app is using it.";
  }
  return "Could not start recording from the microphone.";
}

function createAudioContext() {
  if (typeof AudioContext === "undefined") return;
  try {
    const context = new AudioContext();
    void context.resume().catch(() => undefined);
    return context;
  } catch {
    // Dictation also works when the browser cannot visualize the microphone input.
  }
}

function monitorLevel(recording: Recording, stream: MediaStream, indicator: () => HTMLElement | null) {
  const context = recording.audioContext;
  if (!context) return;
  try {
    const source = context.createMediaStreamSource(stream);
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    source.connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    let level = 0;
    function draw() {
      analyser.getFloatTimeDomainData(samples);
      let energy = 0;
      for (const sample of samples) energy += sample * sample;
      const target = Math.min(1, Math.sqrt(energy / samples.length) * 5);
      level = level * 0.65 + target * 0.35;
      indicator()?.style.setProperty("--signal", level.toFixed(3));
      recording.animation = window.requestAnimationFrame(draw);
    }
    draw();
  } catch {
    // Meter failures should never interrupt a recording.
  }
}

export function useChatDictation({ transcribe, insert, disabled, form }: {
  transcribe: (audio: Blob, signal: AbortSignal) => Promise<string>;
  insert: (text: string) => void;
  disabled: boolean;
  form: RefObject<Element | null>;
}) {
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [error, setError] = useState("");
  const [seconds, setSeconds] = useState(0);
  const waveform = useRef<HTMLSpanElement>(null);
  const active = useRef<Recording | null>(null);
  const owner = useRef<symbol>(Symbol()).current;

  function cancel() {
    if (!active.current) return;
    const recording = active.current;
    active.current = null;
    discard(recording);
    if (activeRecorder === owner) activeRecorder = null;
    setPhase("idle");
  }

  useEffect(() => {
    if (disabled) cancel();
  }, [disabled]);

  useEffect(() => {
    const dialog = form.current?.closest("dialog");
    dialog?.addEventListener("close", cancel);
    return () => {
      dialog?.removeEventListener("close", cancel);
      const recording = active.current;
      active.current = null;
      if (recording) {
        discard(recording);
        if (activeRecorder === owner) activeRecorder = null;
      }
    };
  }, [form]);

  async function start(request?: DictationRequest): Promise<boolean> {
    if (disabled || active.current) return false;
    if (activeRecorder !== null) {
      setError("Another dictation is already active. Stop or cancel it before starting another.");
      return false;
    }
    setError("");
    if (!window.isSecureContext) {
      setError("Microphone access requires localhost or HTTPS.");
      return false;
    }
    if (typeof MediaRecorder === "undefined" || !navigator.mediaDevices?.getUserMedia) {
      setError("This browser does not support microphone recording.");
      return false;
    }

    activeRecorder = owner;
    const recording: Recording = { controller: new AbortController(), audioContext: createAudioContext() };
    active.current = recording;
    setSeconds(0);
    setPhase("starting");
    const isCurrent = () => active.current === recording;
    const fail = (message: string) => {
      if (!isCurrent()) return;
      cancel();
      setError(message);
    };

    try {
      const signal = request ? AbortSignal.any([request.signal, recording.controller.signal]) : recording.controller.signal;
      const allowed = () => isCurrent() && (!request || request.isCurrent());
      const stream = await requestMicrophone(signal, allowed);
      if (!stream || signal.aborted || !allowed()) {
        stream?.getTracks().forEach(track => track.stop());
        fail("The dictation request expired or the question changed. Start dictation again.");
        return false;
      }
      recording.stream = stream;
      const mimeType = audioTypes.find(type => MediaRecorder.isTypeSupported?.(type));
      const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
      recording.recorder = recorder;
      const chunks: Blob[] = [];
      recorder.ondataavailable = event => {
        if (event.data.size) chunks.push(event.data);
      };
      recorder.onerror = () => fail("The microphone stopped recording. Try dictating again.");
      recorder.onstop = async () => {
        if (!isCurrent()) return;
        releaseCapture(recording);
        setPhase("transcribing");
        try {
          const audio = new Blob(chunks, { type: chunks.find(chunk => chunk.type)?.type || recorder.mimeType });
          if (!audio.size) throw new Error("No audio was recorded. Try dictating again.");
          const text = await transcribe(audio, recording.controller.signal);
          if (!isCurrent()) return;
          if (!text.trim()) throw new Error("No speech was recognized. Try dictating again.");
          insert(text);
          active.current = null;
          activeRecorder = null;
          setPhase("idle");
        } catch (error) {
          fail(error instanceof Error && error.message ? error.message : "Could not transcribe the recording.");
        }
      };
      recorder.start();
      const startTime = performance.now();
      recording.timer = window.setInterval(() => {
        const elapsed = performance.now() - startTime;
        setSeconds(Math.floor(elapsed / 1000));
        if (elapsed >= 299_000) stop();
      }, 250);
      monitorLevel(recording, stream, () => waveform.current);
      setPhase("recording");
      return true;
    } catch (error) {
      fail(microphoneError(error));
      return false;
    }
  }

  function stop() {
    const recording = active.current;
    if (!recording || recording.recorder?.state !== "recording") return;
    try {
      recording.recorder.stop();
      releaseCapture(recording);
      setPhase("transcribing");
    } catch {
      cancel();
      setError("Could not finish the recording. Try dictating again.");
    }
  }

  return { phase, seconds, error, waveform, start, stop, cancel, clearError: () => setError("") };
}
