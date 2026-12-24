import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { MutationObserver, QueryClient, type MutationObserverOptions } from "@tanstack/react-query";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_TOWER_SETTINGS } from "../shared/contracts";
import { TowerSettingsScreen } from "./settings-screen";

const save = vi.fn();
const runTest = vi.fn();
let soundEnabled: boolean;
let client: QueryClient;
let observers: MutationObserver<unknown, Error, unknown>[];
let mutationIndex: number;

vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: () => ({
    status: "ready",
    values: { ...DEFAULT_TOWER_SETTINGS, soundEnabled },
    revision: "test-revision",
    saving: false,
    save,
  }),
  useRpc: () => runTest,
}));
vi.mock("./status-query", () => ({ useTowerStatusView: () => ({ status: null }) }));
vi.mock("react-native", () => ({ Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", View: "View" }));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useMemo: (read: () => unknown) => read(),
  useRef: (initial: unknown) => ({ current: initial }),
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  ...await importOriginal<typeof import("@tanstack/react-query")>(),
  useMutation: (options: MutationObserverOptions<unknown, Error, unknown>) => {
    const observer = observers[mutationIndex++] ??= new MutationObserver(client, options);
    observer.setOptions(options);
    return {
      ...observer.getCurrentResult(),
      mutate: (input: unknown) => { void observer.mutate(input).catch(() => {}); },
      reset: () => observer.reset(),
    };
  },
}));

type Control = { disabled?: boolean; onPress: () => void; children?: ReactNode };

function controls(node: ReactNode): Control[] {
  if (Array.isArray(node)) return node.flatMap(controls);
  if (!isValidElement<Control>(node)) return [];
  return node.type === "Pressable" ? [node.props] : controls(node.props.children);
}

function render() {
  mutationIndex = 0;
  return TowerSettingsScreen({ theme: { colors: {} }, layout: { compact: true } } as PluginSurfaceProps);
}

function control(label: string): Control {
  const item = controls(render()).find(({ children }) =>
    isValidElement<{ children?: ReactNode }>(children) && children.props.children === label,
  );
  if (!item) throw new Error(`Missing control: ${label}`);
  return item;
}

function containsText(node: ReactNode, text: string): boolean {
  if (Array.isArray(node)) return node.some((child: ReactNode) => containsText(child, text));
  return node === text || (isValidElement<{ children?: ReactNode }>(node)
    && containsText(node.props.children, text));
}

function deferredResult<T = { ok: boolean; message?: string }>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

beforeEach(() => {
  client = new QueryClient();
  observers = [];
  soundEnabled = true;
  save.mockReset().mockResolvedValue(true);
  runTest.mockReset().mockResolvedValue({ ok: true });
});

describe("Milestone Tune", () => {
  it("does not save or preview when the screen opens", async () => {
    render();
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(save).not.toHaveBeenCalled();
    expect(runTest).not.toHaveBeenCalled();
  });

  it("saves a changed tune before previewing that same tune", async () => {
    const saved = deferredResult<boolean>();
    save.mockReturnValue(saved.promise);
    control("Amaryllis").onPress();
    expect(save.mock.calls).toEqual([
      [{ ...DEFAULT_TOWER_SETTINGS, milestoneTune: "amaryllis" }, "test-revision"],
    ]);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();

    saved.resolve(true);
    await vi.waitFor(() => expect(runTest.mock.calls).toEqual([
      [{ action: "preview_tune", tune: "amaryllis" }],
    ]));
  });

  it("waits for the interrupted preview to settle after a successful Stop", async () => {
    const preview = deferredResult();
    const stop = deferredResult();
    runTest.mockImplementation(({ action }) => action === "preview_tune" ? preview.promise : stop.promise);

    control("Preview").onPress();
    await vi.waitFor(() => expect(runTest).toHaveBeenCalledWith({ action: "preview_tune", tune: "die-forelle" }));
    const tune = control("Amaryllis");
    expect(tune.disabled).toBe(true);
    tune.onPress();
    expect(save).not.toHaveBeenCalled();

    expect(control("Stop Preview").disabled).toBe(false);
    control("Stop Preview").onPress();
    expect(control("Stop Preview").disabled).toBe(true);
    expect(control("Amaryllis").disabled).toBe(true);
    expect(control("Preview").disabled).toBe(true);

    stop.resolve({ ok: true });
    await vi.waitFor(() => expect(control("Stop Preview").disabled).toBe(false));
    expect(runTest).toHaveBeenCalledWith({ action: "stop_preview" });
    expect(control("Amaryllis").disabled).toBe(true);
    expect(control("Preview").disabled).toBe(true);

    preview.resolve({ ok: false, message: "Preview interrupted" });
    await vi.waitFor(() => expect(control("Amaryllis").disabled).toBe(false));
    expect(control("Preview").disabled).toBe(false);
    expect(containsText(render(), "Preview interrupted")).toBe(false);

    runTest.mockResolvedValueOnce({ ok: false, message: "Preview interrupted" });
    control("Preview").onPress();
    await vi.waitFor(() => expect(containsText(render(), "Preview interrupted")).toBe(true));
  });

  it.each(["refused", "rejected"])("keeps the preview locked after Stop is %s", async (failure) => {
    const preview = deferredResult();
    const message = "Stop failed";
    runTest.mockImplementation(({ action }) => {
      if (action === "preview_tune") return preview.promise;
      return failure === "refused" ? Promise.resolve({ ok: false, message }) : Promise.reject(new Error(message));
    });
    control("Preview").onPress();
    control("Stop Preview").onPress();
    await vi.waitFor(() => expect(containsText(render(), message)).toBe(true));
    expect(control("Stop Preview").disabled).toBe(false);
    expect(control("Amaryllis").disabled).toBe(true);
    expect(control("Preview").disabled).toBe(true);

    preview.resolve({ ok: true });
    await vi.waitFor(() => expect(control("Amaryllis").disabled).toBe(false));
    expect(control("Preview").disabled).toBe(false);
  });

  it("keeps choices locked until Stop settles when the preview finishes first", async () => {
    const preview = deferredResult();
    const stop = deferredResult();
    runTest.mockImplementation(({ action }) => action === "preview_tune" ? preview.promise : stop.promise);
    control("Preview").onPress();
    control("Stop Preview").onPress();
    preview.resolve({ ok: false, message: "Preview interrupted" });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(control("Amaryllis").disabled).toBe(true);
    expect(control("Preview").disabled).toBe(true);
    stop.resolve({ ok: true });
    await vi.waitFor(() => expect(control("Amaryllis").disabled).toBe(false));
    expect(containsText(render(), "Preview interrupted")).toBe(false);
  });

  it.each(["muted", "save failed"])("does not preview a choice when %s", async (reason) => {
    soundEnabled = reason !== "muted";
    save.mockResolvedValue(reason !== "save failed");
    const tune = control("Amaryllis");
    expect(tune.disabled).toBe(false);
    tune.onPress();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ milestoneTune: "amaryllis" }), "test-revision");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
  });
});
