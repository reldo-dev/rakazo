// @vitest-environment jsdom

import type { HealthStatus } from "@rakazo/contracts";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const healthData = vi.hoisted(() => ({
  status: vi.fn(),
  setBotAccess: vi.fn(),
  deleteData: vi.fn(),
}));
vi.mock("../../lib/query/rpc", () => {
  const client = () => ({ healthData });
  return {
    rpc: client(),
    rpcForSpace: client,
    createSpaceRpc: client,
    selectedSpaceId: () => null,
  };
});
vi.mock("@rakazo/ui-web", () => {
  const Pass = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  const ButtonLike = ({
    children,
    onClick,
    disabled,
  }: ComponentProps<"button"> & { variant?: string; size?: string }) => (
    <button type="button" disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
  return {
    Button: ButtonLike,
    Label: Pass,
    SectionHeading: Pass,
    Switch: ({
      checked,
      onCheckedChange,
      ...props
    }: {
      checked: boolean;
      onCheckedChange: (checked: boolean) => void;
      "aria-labelledby"?: string;
    }) => (
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-labelledby={props["aria-labelledby"]}
        onClick={() => onCheckedChange(!checked)}
      />
    ),
    cn: (...classes: unknown[]) => classes.filter(Boolean).join(" "),
    toast: { error: vi.fn() },
    AlertDialog: ({ children }: { children?: ReactNode }) => (
      <div role="alertdialog">{children}</div>
    ),
    AlertDialogAction: ButtonLike,
    AlertDialogCancel: ButtonLike,
    AlertDialogContent: Pass,
    AlertDialogDescription: Pass,
    AlertDialogFooter: Pass,
    AlertDialogHeader: Pass,
    AlertDialogTitle: Pass,
  };
});

import { SpaceRpcProvider } from "../../lib/query/space-rpc";
import { AppleHealthSettings } from "./AppleHealthSettings";

/** Synthetic status only. */
const synced: HealthStatus = {
  phoneGranted: true,
  generation: 0,
  metrics: [
    {
      metric: "sleep",
      coveredFrom: "2026-03-01",
      coveredThrough: "2026-03-10",
      syncedAt: new Date(Date.now() - 2 * 3_600_000).toISOString(),
      latestSampleAt: null,
    },
  ],
  bots: [
    { botId: "bot-1", name: "Coach", allowed: false },
    { botId: "bot-2", name: "Planner", allowed: true },
  ],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.resetAllMocks();
});

async function render(status: HealthStatus) {
  healthData.status.mockResolvedValue(status);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () =>
    root.render(
      <QueryClientProvider client={client}>
        <SpaceRpcProvider spaceId={null}>
          <AppleHealthSettings />
        </SpaceRpcProvider>
      </QueryClientProvider>,
    ),
  );
  await act(async () => vi.waitFor(() => expect(healthData.status).toHaveBeenCalled()));
}

const switches = () => [...container.querySelectorAll<HTMLElement>('[role="switch"]')];
const button = (label: string) => {
  const found = [...container.querySelectorAll("button")].filter(
    (item) => item.textContent === label,
  );
  const last = found.at(-1);
  if (!last) throw new Error(`Missing ${label}`);
  return last;
};

it("shows nothing to an account with no sharing iPhone and no stored data", async () => {
  await render({ ...synced, phoneGranted: false, metrics: [] });
  expect(container.textContent).toBe("");
});

it("says what a bot needs when none can read Health yet", async () => {
  await render({ ...synced, bots: [] });
  await act(async () =>
    vi.waitFor(() => expect(container.textContent).toContain("only you can read it")),
  );
  expect(switches()).toHaveLength(0);
});

it("lets the owner allow one of their bots", async () => {
  await render(synced);
  await act(async () => vi.waitFor(() => expect(switches()).toHaveLength(2)));
  expect(switches().map((item) => item.getAttribute("aria-checked"))).toEqual(["false", "true"]);
  expect(container.textContent).toContain("Sleep");

  healthData.setBotAccess.mockResolvedValue({
    ...synced,
    bots: synced.bots.map((bot) => ({ ...bot, allowed: true })),
  });
  await act(async () => switches()[0]!.click());
  expect(healthData.setBotAccess).toHaveBeenCalledWith({ botId: "bot-1", allowed: true });
  await act(async () =>
    vi.waitFor(() =>
      expect(switches().map((item) => item.getAttribute("aria-checked"))).toEqual(["true", "true"]),
    ),
  );
});

it("deletes the synced data only after a confirmation", async () => {
  await render(synced);
  await act(async () => vi.waitFor(() => expect(button("Delete")).toBeTruthy()));
  healthData.deleteData.mockResolvedValue({ ...synced, metrics: [] });

  await act(async () => button("Delete").click());
  expect(container.querySelector('[role="alertdialog"]')?.textContent).toContain(
    "Delete synced Health data?",
  );
  expect(healthData.deleteData).not.toHaveBeenCalled();

  await act(async () => button("Delete").click());
  expect(healthData.deleteData).toHaveBeenCalledTimes(1);
  await act(async () =>
    vi.waitFor(() => expect(container.textContent).toContain("Nothing synced yet")),
  );
});
