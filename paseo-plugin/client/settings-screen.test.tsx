import type { PluginSurfaceProps } from "@getpaseo/plugin/client";
import { MutationObserver, QueryClient, type MutationObserverOptions } from "@tanstack/react-query";
import { isValidElement, type ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BLOCKED_CHIME_OPTIONS, SUCCESS_CHIME_OPTIONS } from "../shared/chimes";
import { DEFAULT_TOWER_SETTINGS, type TowerSettingsValues } from "../shared/contracts";
import { TowerSettingsScreen } from "./settings-screen";

const save = vi.fn();
const runTest = vi.fn();
let values: TowerSettingsValues;
let revision: string;
let thresholdDraft: unknown;
let previewRef: { current: unknown } | undefined;
let client: QueryClient;
let observers: MutationObserver<unknown, Error, unknown>[];
let mutationIndex: number;

vi.mock("@getpaseo/plugin/client", () => ({
  useSettings: () => ({
    status: "ready",
    values,
    revision,
    saving: false,
    save,
  }),
  useRpc: () => runTest,
}));
vi.mock("./status-query", () => ({ useTowerStatusView: () => ({ status: null, refetch: vi.fn() }) }));
vi.mock("react-native", () => ({
  Pressable: "Pressable", ScrollView: "ScrollView", Text: "Text", TextInput: "TextInput", View: "View",
}));
vi.mock("react", async (importOriginal) => ({
  ...await importOriginal<typeof import("react")>(),
  useMemo: (read: () => unknown) => read(),
  useState: (initial: unknown) => [thresholdDraft ?? initial, (next: unknown) => {
    thresholdDraft = typeof next === "function" ? next(thresholdDraft ?? initial) : next;
  }],
  useRef: (initial: unknown) => (previewRef ??= { current: initial }),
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

type ElementProps = { children?: ReactNode; accessibilityLabel?: string; accessibilityRole?: string };
type Control = ElementProps & {
  disabled?: boolean;
  accessibilityState?: { checked?: boolean };
  onPress: () => void;
};
function elements<Props extends ElementProps>(node: ReactNode, type: string): Props[] {
  if (Array.isArray(node)) return node.flatMap((child) => elements<Props>(child, type));
  if (!isValidElement<Props>(node)) return [];
  if (typeof node.type === "function") {
    return elements<Props>((node.type as (props: Props) => ReactNode)(node.props), type);
  }
  const descendants = elements<Props>(node.props.children, type);
  return node.type === type ? [node.props, ...descendants] : descendants;
}

function render() {
  mutationIndex = 0;
  return TowerSettingsScreen({ theme: { colors: {} }, layout: { compact: true } } as PluginSurfaceProps);
}

function control(label: string, group?: string): Control {
  const tree = render();
  const parent = group === undefined ? tree : elements(tree, "View").find((view) =>
    view.accessibilityRole === "radiogroup" && view.accessibilityLabel === group,
  )?.children;
  const item = elements<Control>(parent, "Pressable").find(({ accessibilityLabel, children }) =>
    accessibilityLabel === label ||
    (isValidElement<ElementProps>(children) && children.props.children === label),
  );
  if (!item) throw new Error(`Missing control: ${group ? `${group} / ` : ""}${label}`);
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
  values = { ...DEFAULT_TOWER_SETTINGS };
  revision = "test-revision";
  thresholdDraft = undefined;
  previewRef = undefined;
  save.mockReset().mockResolvedValue(true);
  runTest.mockReset().mockResolvedValue({ ok: true });
});

it("offers only the three tested brightness presets at their existing levels", () => {
  const group = elements(render(), "View").find(({ accessibilityRole, accessibilityLabel }) =>
    accessibilityRole === "radiogroup" && accessibilityLabel === "Brightness");
  const radios = elements<Control>(group?.children, "Pressable");
  expect(radios.map(({ accessibilityLabel, accessibilityState }) => [accessibilityLabel, accessibilityState?.checked]))
    .toEqual([["Low", true], ["Medium", false], ["High", false]]);
  for (const [label, brightness] of [["Low", 28], ["Medium", 52], ["High", 128]] as const) {
    control(label, "Brightness").onPress();
    expect(save).toHaveBeenLastCalledWith({ ...values, brightness }, revision);
  }
  expect(save).toHaveBeenCalledTimes(3);
  expect(runTest).not.toHaveBeenCalled();
});

it("renders every settings switch with just its label and On/Off", () => {
  const switches = elements<Control>(render(), "Pressable").filter(({ accessibilityRole }) => accessibilityRole === "switch");
  expect(switches).toHaveLength(8);
  for (const item of switches) {
    expect(elements(item.children, "Text").map(({ children }) => children)).toEqual([
      item.accessibilityLabel, item.accessibilityState?.checked ? "On" : "Off",
    ]);
  }
});

it("saves physical LED orientation without changing brightness", () => {
  const invert = control("Invert LED Order");
  expect(invert.accessibilityState?.checked).toBe(false);
  invert.onPress();
  expect(save).toHaveBeenLastCalledWith({ ...values, invertLedOrder: true }, revision);
  expect(runTest).not.toHaveBeenCalled();
});

const chimes = [
  {
    group: "Success Chime", options: SUCCESS_CHIME_OPTIONS, choice: "rise",
    field: "successChime", previewAction: "preview_success",
  },
  {
    group: "Blocked Chime", options: BLOCKED_CHIME_OPTIONS, choice: "drop",
    field: "blockedChime", previewAction: "preview_blocked",
  },
] as const;

for (const { group, options, choice, field, previewAction } of chimes) {
  const label = options.find(({ id }) => id === choice)!.label;
  describe(group, () => {
    it("saves the selected chime before previewing it", async () => {
      const saved = deferredResult<boolean>();
      save.mockReturnValue(saved.promise);
      control(label, group).onPress();
      expect(save.mock.calls).toEqual([[{ ...values, [field]: choice }, "test-revision"]]);
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(runTest).not.toHaveBeenCalled();

      saved.resolve(true);
      await vi.waitFor(() => expect(runTest.mock.calls).toEqual([
        [{ action: previewAction, [field]: choice }],
      ]));
    });

    it("replays the selected chime without saving", async () => {
      values = { ...values, [field]: choice };
      expect(control(label, group).accessibilityState?.checked).toBe(true);
      control(`Preview ${group}`).onPress();
      await vi.waitFor(() => expect(runTest.mock.calls).toEqual([
        [{ action: previewAction, [field]: choice }],
      ]));
      expect(save).not.toHaveBeenCalled();
    });

    it.each(["muted", "save failed"])("does not preview a choice when %s", async (reason) => {
      values = { ...values, soundEnabled: reason !== "muted" };
      save.mockResolvedValue(reason !== "save failed");
      expect(control(label, group).disabled).toBe(false);
      control(label, group).onPress();
      expect(save).toHaveBeenCalledWith({ ...values, [field]: choice }, "test-revision");
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(runTest).not.toHaveBeenCalled();
    });

    it("does not save or preview when reselecting the current chime", async () => {
      values = { ...values, [field]: choice };
      control(label, group).onPress();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(save).not.toHaveBeenCalled();
      expect(runTest).not.toHaveBeenCalled();
    });
  });
}

it("sends only one replay for two taps before the pending render", async () => {
  const playing = deferredResult();
  runTest.mockReturnValueOnce(playing.promise);
  const replay = control("Preview Success Chime");
  replay.onPress();
  replay.onPress();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runTest.mock.calls).toEqual([[{ action: "preview_success", successChime: "stock" }]]);

  playing.resolve({ ok: true });
  await vi.waitFor(() => expect(control("Preview Success Chime").disabled).toBe(false));
  control("Preview Success Chime").onPress();
  await vi.waitFor(() => expect(runTest).toHaveBeenCalledTimes(2));
});

it.each(["before", "after"])("ignores a stale replay tap %s the selected chime's save resolves", async (timing) => {
  const saved = deferredResult<boolean>();
  const playing = deferredResult();
  save.mockReturnValue(saved.promise);
  runTest.mockReturnValue(playing.promise);
  const replay = control("Preview Blocked Chime");
  control("Rise", "Success Chime").onPress();
  if (timing === "before") replay.onPress();
  saved.resolve(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  if (timing === "after") replay.onPress();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runTest.mock.calls).toEqual([[{ action: "preview_success", successChime: "rise" }]]);
  playing.resolve({ ok: true });
  await vi.waitFor(() => expect(control("Preview Blocked Chime").disabled).toBe(false));
});

it("ignores a stale sound choice tap once a replay starts", async () => {
  const playing = deferredResult();
  runTest.mockReturnValue(playing.promise);
  const choice = control("Rise", "Success Chime");
  control("Preview Blocked Chime").onPress();
  choice.onPress();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(save).not.toHaveBeenCalled();
  expect(runTest.mock.calls).toEqual([[{ action: "preview_blocked", blockedChime: "stock" }]]);

  playing.resolve({ ok: true });
  await vi.waitFor(() => expect(control("Rise", "Success Chime").disabled).toBe(false));
});

it("lets Stop through before the preview's pending render without sending it twice", async () => {
  const preview = deferredResult();
  const stop = deferredResult();
  runTest.mockImplementation(({ action }) => action === "stop_preview" ? stop.promise : preview.promise);
  const replayControl = control("Preview Success Chime");
  const stopControl = control("Stop Preview");
  replayControl.onPress();
  stopControl.onPress();
  stopControl.onPress();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runTest.mock.calls).toEqual([
    [{ action: "preview_success", successChime: "stock" }],
    [{ action: "stop_preview" }],
  ]);

  stop.resolve({ ok: true });
  await vi.waitFor(() => expect(control("Stop Preview").disabled).toBe(false));
  replayControl.onPress();
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runTest).toHaveBeenCalledTimes(2);
  preview.resolve({ ok: false, message: "Preview interrupted" });
  await vi.waitFor(() => expect(control("Preview Success Chime").disabled).toBe(false));
});

it("keeps exactly one Stop Preview outside the scrolling settings", () => {
  const tree = render();
  const [scroll] = elements(tree, "ScrollView");
  const stopControls = (node: ReactNode) => elements<Control>(node, "Pressable").filter(({ children }) =>
    isValidElement<ElementProps>(children) && children.props.children === "Stop Preview",
  );
  expect(stopControls(tree)).toHaveLength(1);
  expect(stopControls(scroll.children)).toHaveLength(0);
});

it("locks every choice and replay until a stopped chime preview settles", async () => {
  const preview = deferredResult();
  runTest.mockImplementation(({ action }) => action === "preview_success" ? preview.promise : { ok: true });
  control("Preview Success Chime").onPress();
  control("Stop Preview").onPress();
  await vi.waitFor(() => expect(control("Stop Preview").disabled).toBe(false));
  expect(runTest.mock.calls).toEqual([
    [{ action: "preview_success", successChime: "stock" }],
    [{ action: "stop_preview" }],
  ]);
  for (const { group, options } of chimes) {
    expect(control(options[0].label, group).disabled).toBe(true);
    expect(control(`Preview ${group}`).disabled).toBe(true);
  }
  expect(control("Amaryllis").disabled).toBe(true);
  expect(control("Preview").disabled).toBe(true);

  preview.resolve({ ok: false, message: "Preview interrupted" });
  await vi.waitFor(() => expect(control("Preview Blocked Chime").disabled).toBe(false));
});

it.each(["stop", "mute"])("does not preview a chime when %s happens before its save completes", async (event) => {
  const saved = deferredResult<boolean>();
  save.mockReturnValue(saved.promise);
  control("Rise", "Success Chime").onPress();
  expect(save).toHaveBeenCalledTimes(1);

  if (event === "stop") {
    control("Stop Preview").onPress();
  } else {
    values = { ...values, soundEnabled: false };
    expect(control("Preview Success Chime").disabled).toBe(true);
  }
  saved.resolve(true);
  await new Promise<void>(resolve => setImmediate(resolve));
  expect(runTest.mock.calls).toEqual(event === "stop" ? [[{ action: "stop_preview" }]] : []);
});

it("keeps All On available as a hardware test", async () => {
  control("All On").onPress();
  await vi.waitFor(() => expect(runTest.mock.calls).toEqual([[{ action: "all_on" }]]));
});

function thresholdInput() {
  const input = elements<ElementProps & { value: string; onChangeText: (text: string) => void; onBlur?: () => void }>(
    render(), "TextInput",
  ).find(({ accessibilityLabel }) => accessibilityLabel === "Threshold (minutes)");
  if (!input) throw new Error("Missing threshold input");
  return input;
}

describe("Milestone settings", () => {
  it.each([true, false])("toggles milestoneEnabled from %s without unmuting completion", (enabled) => {
    values = { ...values, chirpOnFinished: false, milestoneEnabled: enabled };
    const toggle = control("Milestone Tunes");
    expect(toggle.accessibilityRole).toBe("switch");
    expect(toggle.accessibilityState?.checked).toBe(enabled);
    expect(toggle.disabled).toBe(false);
    toggle.onPress();
    expect(save.mock.calls).toEqual([[{ ...values, milestoneEnabled: !enabled }, "test-revision"]]);
    expect(runTest).not.toHaveBeenCalled();
  });

  it("shows the host default of 30 without saving", () => {
    expect(thresholdInput().value).toBe("30");
    expect(control("Save Threshold").disabled).toBe(true);
    expect(save).not.toHaveBeenCalled();
  });

  it.each([["0005", 5], ["30", 30], ["1440", 1440]] as const)(
    "saves threshold %s as %i and displays the normalized host value",
    (draft, minutes) => {
      values = { ...values, milestoneMinutes: 60 };
      thresholdInput().onChangeText(draft);
      expect(thresholdInput().value).toBe(draft);
      expect(save).not.toHaveBeenCalled();
      const submit = control("Save Threshold");
      expect(submit.disabled).toBe(false);
      submit.onPress();
      expect(save.mock.calls).toEqual([[{ ...values, milestoneMinutes: minutes }, "test-revision"]]);

      values = { ...values, milestoneMinutes: minutes };
      revision = "updated-revision";
      expect(thresholdInput().value).toBe(String(minutes));
      expect(control("Save Threshold").disabled).toBe(true);
      expect(runTest).not.toHaveBeenCalled();
    },
  );

  it.each(["", " ", "four", "4", "1441", "5.5", "5e1"])("does not save invalid threshold %j", (draft) => {
    thresholdInput().onChangeText(draft);
    const submit = control("Save Threshold");
    expect(submit.disabled).toBe(true);
    submit.onPress();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps Save disabled when 05 represents the saved 5 minutes", () => {
    values = { ...values, milestoneMinutes: 5 };
    thresholdInput().onChangeText("05");
    const submit = control("Save Threshold");
    expect(submit.disabled).toBe(true);
    submit.onPress();
    expect(save).not.toHaveBeenCalled();
  });

  it("restores the host format for an equivalent threshold on blur", () => {
    values = { ...values, milestoneMinutes: 5 };
    thresholdInput().onChangeText("05");
    thresholdInput().onBlur?.();
    expect(thresholdInput().value).toBe("5");
    expect(save).not.toHaveBeenCalled();
  });

  it("preserves a changed threshold when change and blur occur before rerender", () => {
    const input = thresholdInput();
    input.onChangeText("45");
    input.onBlur?.();
    expect(thresholdInput().value).toBe("45");
  });

  it("shows a new host threshold even when a stale draft exists", () => {
    thresholdInput().onChangeText("45");
    values = { ...values, milestoneMinutes: 50 };
    revision = "updated-revision";
    expect(thresholdInput().value).toBe("50");
    expect(control("Save Threshold").disabled).toBe(true);
  });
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
    values = { ...values, soundEnabled: reason !== "muted" };
    save.mockResolvedValue(reason !== "save failed");
    const tune = control("Amaryllis");
    expect(tune.disabled).toBe(false);
    tune.onPress();
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ milestoneTune: "amaryllis" }), "test-revision");
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(runTest).not.toHaveBeenCalled();
  });
});
