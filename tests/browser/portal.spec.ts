import { expect, type Page, test } from "@playwright/test";
import JSZip from "jszip";
import { workspaceRegistrationInput } from "../../src/shared/runtime.ts";
import { createPortalRuntime } from "../fixtures/portal-runtime.ts";

const password = "correct-horse-battery";
const ownerUsername = "owner";

async function redeem(page: Page, code: string) {
  await page.getByRole("tab", { name: "Redeem invitation" }).click();
  await page.getByLabel("Invitation code").fill(code);
  await page.getByLabel("Choose a password").fill(password);
  await page.getByRole("button", { name: "Redeem invitation" }).click();
  await expect(
    page.getByRole("heading", { name: "Workspaces", exact: true, level: 1 }),
  ).toBeVisible();
}

test("shows real workspace provisioning progress before opening", async ({
  page,
}) => {
  const runtime = await createPortalRuntime({ provisioningDelayMs: 1_500 });
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Provisioned project");
    await page.getByRole("button", { name: "New workspace" }).click();
    const progress = page.getByRole("region", {
      name: "Creating Provisioned project",
    });
    await expect(progress).toBeVisible();
    await expect(progress).toHaveCount(1);
    const card = progress.locator("xpath=ancestor-or-self::li");
    await expect(progress).toContainText("Preparing the workspace runtime");
    await expect(progress.getByRole("progressbar")).toHaveAttribute(
      "value",
      "20",
    );
    await page.reload();
    await expect(progress).toBeVisible();
    await expect(progress).toHaveCount(1);
    await expect(progress).toContainText("Provisioned project");
    await expect(
      page.getByText("Preparing the workspace runtime", { exact: true }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("button", { name: "Creating…" }),
    ).toBeDisabled();
    await expect(progress.getByRole("progressbar")).not.toHaveAttribute(
      "value",
      "20",
    );
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(async () => {
        const box = await card.boundingBox();
        return box ? box.x >= 0 && box.x + box.width <= 390 : false;
      })
      .toBe(true);
    await expect(
      page.getByRole("button", { name: "Creating…" }),
    ).toBeDisabled();
    await expect(progress).toHaveCount(0);
    const completed = page
      .getByRole("listitem")
      .filter({ hasText: "Provisioned project" });
    await expect(completed).toHaveCount(1);
    await expect(completed.getByRole("button", { name: "Open" })).toBeEnabled();
    await expect(
      page.getByRole("button", { name: "New workspace" }),
    ).toBeEnabled();
  } finally {
    await runtime.close();
  }
});

test("selects container isolation, warns accessibly, and fits mobile", async ({
  page,
}) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    const select = page.getByLabel("Isolation");
    const topbarHeight = () =>
      page.evaluate(
        () => document.querySelector(".topbar")?.getBoundingClientRect().height,
      );
    const sandboxTopbarHeight = await topbarHeight();
    await select.selectOption("container");
    await expect.poll(topbarHeight).toBe(sandboxTopbarHeight);
    const warning = page.getByRole("note");
    await expect(warning).toContainText("weaker isolation");
    const warningId = await warning.getAttribute("id");
    if (warningId === null) throw new Error("Isolation warning has no id.");
    await expect(select).toHaveAttribute("aria-describedby", warningId);
    await page.getByLabel("Workspace name").fill("Container project");
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    const mobileContainerTopbarHeight = await topbarHeight();
    await select.selectOption("sandbox");
    await expect.poll(topbarHeight).toBe(mobileContainerTopbarHeight);
    await select.selectOption("container");
    await expect.poll(topbarHeight).toBe(mobileContainerTopbarHeight);
    await page.getByRole("button", { name: "New workspace" }).click();
    await expect(
      page.getByRole("textbox", { name: "Message omp" }),
    ).toBeVisible();
    await page.goto(runtime.url);
    const card = page
      .getByRole("listitem")
      .filter({ hasText: "Container project" });
    await expect(card).toHaveCount(1);
    await expect(card.locator(".workspace-isolation")).toHaveText("Container");
    await page.setViewportSize({ width: 1280, height: 800 });
    await expect(card.locator(".workspace-isolation")).toBeVisible();
    await page.setViewportSize({ width: 390, height: 844 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        ),
      )
      .toBe(true);
    await expect
      .poll(async () => {
        const box = await card.boundingBox();
        return box ? box.x >= 0 && box.x + box.width <= 390 : false;
      })
      .toBe(true);
    await expect
      .poll(() => {
        const forwarded = runtime.forwarded.find((entry) =>
          entry.startsWith("registration:"),
        );
        if (forwarded === undefined) return false;
        const registration = workspaceRegistrationInput.safeParse(
          JSON.parse(forwarded.slice("registration:".length)),
        );
        return (
          registration.success && registration.data.isolation === "container"
        );
      })
      .toBe(true);
  } finally {
    await runtime.close();
  }
});

test("diagnostics shows api, runtime, and web build versions", async ({
  page,
}) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByRole("button", { name: "Diagnostics" }).click();
    await expect(
      page.getByRole("heading", { name: "Diagnostics", exact: true, level: 1 }),
    ).toBeVisible();
    await expect(page.getByText("API version")).toBeVisible();
    await expect(page.getByText("Runtime version")).toBeVisible();
    await expect(page.getByText("Web version")).toBeVisible();
    await expect(page.getByText("HTTP requests")).toBeVisible();
    const cards = page.locator(".operation-card");
    await expect(cards.filter({ hasText: "API version" })).toContainText(
      "0.1.0",
    );
    await expect(cards.filter({ hasText: "Web version" })).toContainText(
      "0.1.0",
    );
  } finally {
    await runtime.close();
  }
});

test("does not request an extension preview when no bundle update exists", async ({
  page,
}) => {
  const runtime = await createPortalRuntime({
    extensionUpdateAvailable: false,
  });
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await expect(
      page.getByRole("heading", { name: "Workspaces", exact: true, level: 1 }),
    ).toBeVisible();
    await page.getByLabel("Workspace name").fill("No update project");
    await page.getByRole("button", { name: "New workspace" }).click();
    await expect(
      page.getByRole("textbox", { name: "Message omp" }),
    ).toBeVisible();
    await expect(page.getByText("Pinned v1").first()).toBeVisible();
    expect(
      runtime.forwarded.some((path) =>
        path.endsWith("/extensions-upgrade-preview"),
      ),
    ).toBe(false);
  } finally {
    await runtime.close();
  }
});
test("shows a loading state until an existing session snapshot arrives", async ({
  page,
}) => {
  const runtime = await createPortalRuntime({ eventDelayMs: 800 });
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Loading project");
    await page.getByRole("button", { name: "New workspace" }).click();
    const loading = page.getByRole("status", { name: "Loading conversation" });
    await expect(loading).toContainText(
      "Restoring the session and its transcript.",
    );
    await expect(
      page.getByRole("textbox", { name: "Message omp" }),
    ).toHaveCount(0);
    await expect(page.getByText(runtime.privateText).last()).toBeVisible();
    await expect(loading).toHaveCount(0);
    await expect(
      page.getByRole("textbox", { name: "Message omp" }),
    ).toBeVisible();
    for (const { width, height } of [
      { width: 1365, height: 600 },
      { width: 390, height: 500 },
    ]) {
      await page.setViewportSize({ width, height });
      const prompt = page.getByRole("textbox", { name: "Message omp" });
      await expect
        .poll(async () => {
          const box = await prompt.boundingBox();
          return box
            ? {
                inside: box.y >= 0 && box.y + box.height <= height,
                usable: box.height >= 58,
              }
            : null;
        })
        .toEqual({ inside: true, usable: true });
    }
  } finally {
    await runtime.close();
  }
});

test("workspace cards stop and permanently delete a workspace", async ({
  page,
}) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Lifecycle project");
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/workspaces") &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "New workspace" }).click();
    expect((await created).status()).toBe(202);
    await page.goto(`${runtime.url}/`);
    await expect(
      page.getByRole("heading", { name: "Workspaces", exact: true, level: 1 }),
    ).toBeVisible();
    const card = page
      .getByRole("listitem")
      .filter({ hasText: "Lifecycle project" });
    await expect(card.getByText("stopped", { exact: true })).toBeVisible();
    await expect(card.getByRole("button", { name: "Stop" })).toBeDisabled();
    page.once("dialog", (dialog) => dialog.accept());
    await card.getByRole("button", { name: "Delete" }).click();
    await expect(card).toHaveCount(0);
  } finally {
    await runtime.close();
  }
});

test("deleting the last session creates a fresh replacement", async ({
  page,
}) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Session lifecycle");
    const created = page.waitForResponse(
      (response) =>
        response.url().endsWith("/api/workspaces") &&
        response.request().method() === "POST",
    );
    await page.getByRole("button", { name: "New workspace" }).click();
    expect((await created).status()).toBe(202);
    await page.goto(`${runtime.url}/`);
    const workspace = page
      .locator(".workspace-nav")
      .filter({ hasText: "Session lifecycle" });
    await workspace.getByLabel("Manage Session 1").click();
    await expect(workspace.getByRole("button", { name: "Stop" })).toBeVisible();
    page.once("dialog", (dialog) => dialog.accept());
    await workspace.getByRole("button", { name: "Stop" }).click();
    await expect(page.getByRole("alert")).toHaveCount(0);
    page.once("dialog", (dialog) => dialog.accept());
    await workspace.getByRole("button", { name: "Delete" }).click();
    await expect(
      workspace.getByRole("link", { name: "Session 1", exact: true }),
    ).toBeVisible();
    await expect(page.getByRole("alert")).toHaveCount(0);
  } finally {
    await runtime.close();
  }
});

test("file viewer switches modes, scrolls source, and resizes", async ({
  page,
}) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("File viewer project");
    await page.getByRole("button", { name: "New workspace" }).click();
    await page.getByRole("button", { name: "Show file panel" }).click();
    runtime.addImage("pixel.png");
    await page.getByRole("button", { name: "README.md", exact: true }).click();
    const viewer = page.getByRole("tabpanel", { name: "README.md" });
    const source = viewer.getByRole("button", { name: "Source" });
    const preview = viewer.getByRole("button", { name: "Preview" });
    await source.click();
    const viewport = viewer.locator(".file-viewer-content");
    await expect
      .poll(() =>
        viewport.evaluate(
          (element) => element.scrollWidth > element.clientWidth,
        ),
      )
      .toBe(true);
    await viewport.evaluate((element) => {
      element.scrollLeft = element.scrollWidth;
    });
    await expect
      .poll(() => viewport.evaluate((element) => element.scrollLeft))
      .toBeGreaterThan(0);
    await preview.click();
    await expect(viewer.getByRole("table")).toContainText("Files");
    await source.click();
    await preview.click();
    await expect(viewer.getByRole("table")).toContainText("Files");
    await page.getByRole("tab", { name: "Explorer", exact: true }).click();
    await page.getByRole("button", { name: "pixel.png", exact: true }).click();
    const imageViewer = page.getByRole("tabpanel", { name: "pixel.png" });
    const image = imageViewer.getByRole("img", { name: "pixel.png" });
    await imageViewer.getByRole("button", { name: "Preview" }).click();
    await expect(image).toBeVisible();
    await imageViewer.getByRole("button", { name: "Source" }).click();
    await expect(image).toBeHidden();
    await imageViewer.getByRole("button", { name: "Preview" }).click();
    await expect(image).toBeVisible();
    await expect
      .poll(() =>
        image.evaluate(
          (element) =>
            element instanceof HTMLImageElement &&
            element.complete &&
            element.naturalWidth,
        ),
      )
      .toBeGreaterThan(0);
    const panel = page.getByRole("complementary", { name: "Workspace files" });
    const before = await panel.evaluate(
      (element) => element.getBoundingClientRect().width,
    );
    const resize = page.getByRole("button", { name: "Resize file panel" });
    const handle = await resize.boundingBox();
    if (!handle) throw new Error("File panel resize handle is unavailable.");
    await page.mouse.move(handle.x + handle.width / 2, handle.y + 200);
    await page.mouse.down();
    await page.mouse.move(handle.x - 60, handle.y + 200);
    const during = await panel.evaluate(
      (element) => element.getBoundingClientRect().width,
    );
    expect(during).toBeGreaterThan(before);
    expect(
      await panel.evaluate((element) => element.classList.contains("resizing")),
    ).toBe(true);
    await page.mouse.move(handle.x - 120, handle.y + 200);
    await page.mouse.up();
    await expect
      .poll(() =>
        panel.evaluate((element) => element.getBoundingClientRect().width),
      )
      .toBeGreaterThan(before);
    await expect
      .poll(() =>
        page.evaluate(() =>
          Number(
            window.localStorage.getItem("workspace-harness:file-panel-width"),
          ),
        ),
      )
      .toBeGreaterThan(before);
  } finally {
    await runtime.close();
  }
});

test("uploads a file into the workspace", async ({ page }) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Upload project");
    await page.getByRole("button", { name: "New workspace" }).click();
    await page.getByRole("button", { name: "Show file panel" }).click();
    await page
      .locator("#workspace-file-panel .file-upload-input")
      .setInputFiles({
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("uploaded via e2e\n"),
      });
    await expect(
      page.getByRole("button", { name: "notes.txt", exact: true }),
    ).toBeVisible();
  } finally {
    await runtime.close();
  }
});

test("uploads a file via the explorer context menu", async ({ page }) => {
  const runtime = await createPortalRuntime();
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await page.getByLabel("Workspace name").fill("Context upload");
    await page.getByRole("button", { name: "New workspace" }).click();
    await page.getByRole("button", { name: "Show file panel" }).click();
    await page
      .locator("#workspace-file-panel .file-tree-row.directory")
      .first()
      .click({ button: "right" });
    const chooserPromise = page.waitForEvent("filechooser");
    await page.getByRole("menuitem", { name: "Upload files…" }).click();
    const chooser = await chooserPromise;
    await chooser.setFiles({
      name: "context.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("context menu upload\n"),
    });
    await expect(
      page.getByRole("button", { name: "context.txt", exact: true }),
    ).toBeVisible();
  } finally {
    await runtime.close();
  }
});

test("admin invites an owner who can reopen their own workspace on mobile", async ({
  page,
  browser,
}) => {
  const runtime = await createPortalRuntime();
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  await mobile.addInitScript(() => {
    const notifications: { title: string; body: string | undefined }[] = [];
    class TestNotification {
      static permission: NotificationPermission = "default";
      static async requestPermission(): Promise<NotificationPermission> {
        TestNotification.permission = "granted";
        return "granted";
      }
      constructor(title: string, options?: NotificationOptions) {
        notifications.push({ title, body: options?.body });
      }
    }
    Object.defineProperty(window, "Notification", {
      configurable: true,
      value: TestNotification,
    });
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => "hidden",
    });
    Object.defineProperty(window, "__testNotifications", {
      configurable: true,
      value: notifications,
    });
  });
  try {
    await page.goto(runtime.url);
    await redeem(page, runtime.invitation);
    await expect
      .poll(() =>
        page.evaluate(async () => ({
          manifest: document
            .querySelector('link[rel="manifest"]')
            ?.getAttribute("href"),
          registrations: (await navigator.serviceWorker.getRegistrations())
            .length,
          caches: await caches.keys(),
        })),
      )
      .toEqual({
        manifest: "/api/manifest.webmanifest",
        registrations: 1,
        caches: ["workspace-harness-shell-v4"],
      });
    await page.reload();
    await expect
      .poll(() =>
        page.evaluate(() => navigator.serviceWorker.controller !== null),
      )
      .toBe(true);
    const cachedRequests = await page.evaluate(async () => {
      const cache = await caches.open("workspace-harness-shell-v4");
      return (await cache.keys()).map(({ url }) => new URL(url).pathname);
    });
    expect(cachedRequests).not.toContain("/api/portal");
    expect(cachedRequests).not.toContain("/api/manifest.webmanifest");
    await page.context().setOffline(true);
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(page.getByRole("alert")).toContainText(
      "The portal request failed",
    );
    await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
    await expect(page.getByText(runtime.privateText)).toHaveCount(0);
    await page.context().setOffline(false);
    await page.reload();
    await expect(
      page.getByRole("heading", { name: "Workspaces", exact: true, level: 1 }),
    ).toBeVisible();
    await expect(page.getByLabel("Harness")).toHaveValue("omp");
    await expect(page.getByLabel("Harness")).toContainText("Oh My Pi");
    await expect(page.getByLabel("Harness")).toContainText("Grok Build");
    await page.getByLabel("Harness").selectOption("grok");
    await page.getByLabel("Workspace name").fill("Grok project");
    await page.getByRole("button", { name: "New workspace" }).click();
    await expect(
      page.getByRole("textbox", { name: "Message Grok" }),
    ).toBeVisible();
    await expect(page.getByLabel("Model")).toHaveValue("fixture/model");
    await page.getByLabel("Model").selectOption("fixture/second");
    await expect(page.getByLabel("Model")).toHaveValue("fixture/second");
    await expect(
      page.getByRole("textbox", { name: "Message Grok" }),
    ).toHaveCount(1);
    await expect(
      page.getByRole("article", { name: "Grok response" }).first(),
    ).toContainText("Grok");
    await expect(
      page.getByRole("button", { name: "Copy Grok response" }).first(),
    ).toBeVisible();
    const grokWorkspaceToggle = page.getByRole("button", {
      name: "Collapse Grok project",
    });
    const grokWorkspaceGroup = page
      .locator(".workspace-nav")
      .filter({ has: grokWorkspaceToggle });
    await expect(grokWorkspaceToggle).toHaveAttribute("aria-expanded", "true");
    await grokWorkspaceToggle.click();
    await expect(
      grokWorkspaceGroup.getByRole("link", {
        name: "Session 1",
        exact: true,
      }),
    ).toBeHidden();
    await page.reload();
    const grokWorkspaceExpand = page.getByRole("button", {
      name: "Expand Grok project",
    });
    await expect(grokWorkspaceExpand).toHaveAttribute("aria-expanded", "false");
    await grokWorkspaceExpand.click();
    await expect(
      page
        .locator(".workspace-nav")
        .filter({ has: page.getByText("Grok project", { exact: true }) })
        .getByRole("link", { name: "Session 1", exact: true }),
    ).toBeVisible();
    const grokHeading = page.getByRole("button", {
      name: "Collapse Grok project",
    });
    const grokSessions = page.getByRole("group", {
      name: "Grok project sessions",
    });
    await expect(grokSessions).toContainText("Sessions");
    const grokSessionLink = grokSessions.getByRole("link", {
      name: "Session 1",
      exact: true,
    });
    const grokSessionsLabel = grokSessions.getByText("Sessions", {
      exact: true,
    });
    await expect
      .poll(async () => {
        const [headingBox, groupBox, labelBox, sessionBox] = await Promise.all([
          grokHeading.boundingBox(),
          grokSessions.boundingBox(),
          grokSessionsLabel.boundingBox(),
          grokSessionLink.boundingBox(),
        ]);
        return Boolean(
          headingBox &&
            groupBox &&
            labelBox &&
            sessionBox &&
            groupBox.x > headingBox.x &&
            sessionBox.x > headingBox.x &&
            sessionBox.height < headingBox.height &&
            labelBox.y - (headingBox.y + headingBox.height) >= 6 &&
            sessionBox.y - (labelBox.y + labelBox.height) <= 4,
        );
      })
      .toBe(true);
    await expect
      .poll(() =>
        page.evaluate(() => {
          const styles = getComputedStyle(document.documentElement);
          return {
            bg: styles.getPropertyValue("--bg").trim(),
            panel: styles.getPropertyValue("--bg-panel").trim(),
            selected: styles.getPropertyValue("--bg-selected").trim(),
            accent: styles.getPropertyValue("--accent").trim(),
            success: styles.getPropertyValue("--status-success").trim(),
          };
        }),
      )
      .toEqual({
        bg: "#000",
        panel: "#0a0a0c",
        selected: "#202024",
        accent: "#ec5bab",
        success: "#6ee7b7",
      });
    await page.getByRole("button", { name: "All workspaces" }).click();
    await expect(
      page.getByRole("listitem").getByText("Grok Build", { exact: true }),
    ).toBeVisible();
    const grokCard = page
      .getByRole("listitem")
      .filter({ hasText: "Grok project" });
    await grokCard.getByRole("button", { name: "Settings" }).click();
    const grokSettings = page.getByRole("dialog", { name: "Grok project" });
    const grokAutoStop = grokSettings.getByRole("checkbox", {
      name: "Auto-stop when idle",
    });
    await expect(grokAutoStop).toBeChecked();
    await grokAutoStop.uncheck();
    await expect(grokAutoStop).not.toBeChecked();
    await expect
      .poll(() =>
        runtime.forwarded.some(
          (entry) =>
            entry.startsWith("registration:") &&
            entry.includes('"autoStop":false'),
        ),
      )
      .toBe(true);
    await grokSettings.getByRole("button", { name: "Close settings" }).click();
    await expect(grokSettings).toHaveCount(0);
    const reopenedGrok = page
      .getByRole("listitem")
      .filter({ hasText: "Grok project" });
    await reopenedGrok.getByRole("button", { name: "Settings" }).click();
    const reopenedSettings = page.getByRole("dialog", {
      name: "Grok project",
    });
    await expect(
      reopenedSettings.getByRole("checkbox", {
        name: "Auto-stop when idle",
      }),
    ).not.toBeChecked();
    await reopenedSettings
      .getByRole("button", { name: "Close settings" })
      .click();
    await page.getByLabel("Harness").selectOption("omp");
    await page.getByLabel("Workspace name").fill("Admin project");
    await page.getByRole("button", { name: "New workspace" }).click();
    await expect(
      page.getByRole("heading", { name: "Conversation", exact: true }),
    ).toBeVisible();
    await page.setViewportSize({ width: 1568, height: 850 });
    await expect
      .poll(() =>
        page.locator("#conversation").evaluate((element) => ({
          height: element.getBoundingClientRect().height,
          viewport: window.innerHeight,
        })),
      )
      .toEqual({ height: 850, viewport: 850 });
    await expect
      .poll(async () => {
        const box = await page
          .getByRole("textbox", { name: "Message omp" })
          .boundingBox();
        return box ? box.y + box.height <= 850 : false;
      })
      .toBe(true);
    await page.getByRole("button", { name: "All workspaces" }).click();
    await expect(
      page.getByRole("listitem").getByText("Admin project", { exact: true }),
    ).toBeVisible();
    await expect(
      page
        .getByRole("listitem")
        .filter({ hasText: "Admin project" })
        .getByText("Oh My Pi", { exact: true }),
    ).toBeVisible();
    await page
      .getByRole("navigation", { name: "Workspaces" })
      .getByRole("button", { name: "Settings", exact: true })
      .click();
    await expect(
      page.getByRole("heading", { name: "Interface & Behavior" }),
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Oh My Pi" })).toBeVisible();
    const settingsPage = page.locator(".settings-page");
    const settingsBody = settingsPage.locator(".settings-body");
    await expect
      .poll(async () => {
        const [pageBox, bodyBox] = await Promise.all([
          settingsPage.boundingBox(),
          settingsBody.boundingBox(),
        ]);
        return Boolean(
          pageBox &&
            bodyBox &&
            Math.abs(
              bodyBox.y + bodyBox.height - (pageBox.y + pageBox.height),
            ) < 0.5,
        );
      })
      .toBe(true);
    const desktopSettingsContent = settingsPage.locator(".settings-content");
    await expect
      .poll(() =>
        desktopSettingsContent.evaluate((element) => ({
          maxScrollTop: element.scrollHeight - element.clientHeight,
          rootOverflow:
            document.documentElement.scrollHeight - window.innerHeight,
        })),
      )
      .toEqual({ maxScrollTop: 0, rootOverflow: 0 });
    await page.getByRole("button", { name: "Accounts", exact: true }).click();
    const administrationToggle = page.getByRole("button", {
      name: "Administration",
    });
    await administrationToggle.click();
    await expect(
      page.getByRole("button", { name: "Accounts", exact: true }),
    ).toBeHidden();
    await page.reload();
    await expect(
      page.getByRole("button", { name: "Administration" }),
    ).toHaveAttribute("aria-expanded", "false");
    await page.getByRole("button", { name: "Administration" }).click();
    await page.getByLabel("Username", { exact: true }).fill(ownerUsername);
    await page.getByRole("button", { name: "Create invitation" }).click();
    const invitation = page.getByText(/^[\w-]{43}$/);
    await expect(invitation).toBeVisible();
    const owner = await mobile.newPage();
    await owner.goto(runtime.url);
    await redeem(owner, (await invitation.textContent()) ?? "");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner
      .getByRole("navigation", { name: "Workspaces" })
      .getByRole("button", { name: "Settings", exact: true })
      .click();
    const mobileSettingsPage = owner.locator(".settings-page");
    const mobileSettingsBody = mobileSettingsPage.locator(".settings-body");
    await expect
      .poll(async () => {
        const [pageBox, bodyBox] = await Promise.all([
          mobileSettingsPage.boundingBox(),
          mobileSettingsBody.boundingBox(),
        ]);
        return Boolean(
          pageBox &&
            bodyBox &&
            Math.abs(
              bodyBox.y + bodyBox.height - (pageBox.y + pageBox.height),
            ) < 0.5,
        );
      })
      .toBe(true);
    const mobileSettingsContent =
      mobileSettingsPage.locator(".settings-content");
    await expect
      .poll(() =>
        mobileSettingsContent.evaluate(() => ({
          bodyOverflow: document.body.scrollHeight - window.innerHeight,
          rootOverscroll: getComputedStyle(document.documentElement)
            .overscrollBehavior,
        })),
      )
      .toEqual({ bodyOverflow: 0, rootOverscroll: "none" });
    await owner.getByLabel("Show tool calls outside Process details").uncheck();
    await owner.getByLabel("Hide tool activity while working").check();
    await owner
      .getByRole("button", { name: "Tool Safety & Approvals" })
      .click();
    await owner
      .getByRole("combobox", { name: "Approval Mode" })
      .selectOption("yolo");
    await expect(
      owner.getByRole("combobox", { name: "Approval Mode" }),
    ).toHaveValue("yolo");
    await owner.getByRole("button", { name: "Oh My Pi" }).click();
    await expect(
      owner.getByRole("combobox", { name: "Bash Override" }),
    ).toHaveCount(0);
    await expect(owner.getByLabel("Default model")).toHaveCount(0);
    await owner.getByRole("button", { name: "API Keys & Providers" }).click();
    const settingsNavigation = owner.getByRole("navigation", {
      name: "Settings",
    });
    await expect
      .poll(() =>
        settingsNavigation.evaluate(
          (element) => element.scrollWidth <= element.clientWidth,
        ),
      )
      .toBe(true);
    await owner.getByRole("button", { name: "Add custom provider" }).click();
    await owner.getByLabel("Provider ID").fill("local-browser");
    await owner
      .getByLabel("Display name", { exact: true })
      .fill("Local browser");
    await owner.getByLabel("Base URL").fill("http://127.0.0.1:11434/");
    await owner.getByRole("button", { name: "Add model" }).click();
    await owner.getByLabel("Model ID").fill("coder");
    await owner
      .getByLabel("Display name", { exact: true })
      .last()
      .fill("Coder");
    await owner.getByLabel("Upstream model").fill("qwen-coder");
    await owner.getByLabel("Reasoning model").check();
    await owner.getByLabel("Image input").check();
    await owner.getByLabel("Context window (tokens)").fill("131072");
    await owner.getByLabel("Max output tokens").fill("16384");
    await owner.getByLabel("Add effort levels").fill("low, medium, high");
    await owner.getByRole("button", { name: "Add", exact: true }).click();
    await expect(owner.getByLabel("Configured effort levels")).toContainText(
      "lowmediumhigh",
    );
    await owner.getByRole("button", { name: "Save provider" }).click();
    await expect(
      owner.getByText("Local browser", { exact: true }),
    ).toBeVisible();
    await owner
      .getByRole("article")
      .filter({ hasText: "Local browser" })
      .getByRole("button", { name: "Manage" })
      .click();
    await expect(owner.getByLabel("Context window (tokens)")).toHaveValue(
      "131072",
    );
    await expect(owner.getByLabel("Max output tokens")).toHaveValue("16384");
    await expect(owner.getByLabel("Configured effort levels")).toContainText(
      "lowmediumhigh",
    );
    await owner.getByRole("button", { name: "Save provider" }).click();
    await expect(
      owner.getByText("Local browser", { exact: true }),
    ).toBeVisible();
    await owner.getByRole("button", { name: "Set key" }).click();
    await owner
      .getByLabel("API key", { exact: true })
      .fill("owner-provider-secret");
    await owner.getByRole("button", { name: "Connect provider" }).click();
    await expect(owner.getByText("Connected", { exact: true })).toBeVisible();
    await owner.getByRole("button", { name: "Back to providers" }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await page
      .getByRole("row")
      .filter({ hasText: ownerUsername })
      .getByLabel(`Lifetime budget for ${ownerUsername}`)
      .fill("2.50");
    await page
      .getByRole("row")
      .filter({ hasText: ownerUsername })
      .getByRole("button", { name: "Save budget" })
      .click();
    await expect(
      page.getByRole("row").filter({ hasText: ownerUsername }),
    ).toContainText("$0.0000 / $2.50");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("button", { name: "All workspaces" }).click();
    await expect(
      owner.getByRole("main").getByText(ownerUsername),
    ).toBeVisible();
    await owner.getByRole("button", { name: "Open", exact: true }).click();
    await expect(
      owner.getByRole("heading", { name: "Conversation", exact: true }),
    ).toBeVisible();
    await owner.getByRole("button", { name: "Open navigation" }).click();
    const mobileWorkspaceToggle = owner
      .getByRole("button", { name: /^Collapse / })
      .first();
    await expect(mobileWorkspaceToggle).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    const mobileWorkspaceName =
      (await mobileWorkspaceToggle.getAttribute("aria-label"))?.replace(
        /^Collapse /,
        "",
      ) ?? "";
    expect(mobileWorkspaceName).not.toBe("");
    await mobileWorkspaceToggle.click();
    const mobileWorkspaceExpand = owner.getByRole("button", {
      name: `Expand ${mobileWorkspaceName}`,
    });
    await expect(mobileWorkspaceExpand).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    await mobileWorkspaceExpand.click();
    const mobileWorkspaceHeading = owner.getByRole("button", {
      name: `Collapse ${mobileWorkspaceName}`,
    });
    const mobileSessions = owner.getByRole("group", {
      name: `${mobileWorkspaceName} sessions`,
    });
    await expect(mobileSessions).toContainText("Sessions");
    const mobileSessionsLabel = mobileSessions.getByText("Sessions", {
      exact: true,
    });
    await expect
      .poll(async () => {
        const [headingBox, labelBox, sessionBox] = await Promise.all([
          mobileWorkspaceHeading.boundingBox(),
          mobileSessionsLabel.boundingBox(),
          mobileSessions.getByRole("link").first().boundingBox(),
        ]);
        return Boolean(
          headingBox &&
            labelBox &&
            sessionBox &&
            sessionBox.x > headingBox.x &&
            sessionBox.height < headingBox.height &&
            labelBox.y - (headingBox.y + headingBox.height) >= 6 &&
            sessionBox.y - (labelBox.y + labelBox.height) <= 4,
        );
      })
      .toBe(true);
    const prompt = owner.getByRole("textbox", { name: "Message omp" });
    await prompt.fill("Keep this draft in the first session");
    await owner.getByLabel("Attach files").setInputFiles({
      name: "draft.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("draft attachment"),
    });
    await expect(
      owner.getByRole("list", { name: "Files to send" }),
    ).toContainText("draft.txt");
    const firstSessionUrl = owner.url();
    await owner
      .getByRole("button", { name: "New Session", exact: true })
      .click();
    const newSession = owner.getByRole("dialog", { name: "New session" });
    await newSession
      .getByLabel("Name", { exact: true })
      .fill("Parallel review");
    await newSession.getByRole("button", { name: "Create session" }).click();
    await expect(owner).not.toHaveURL(firstSessionUrl);
    await expect(prompt).toHaveValue("");
    await prompt.fill("Draft for the parallel session");
    await owner.goBack();
    await expect(owner).toHaveURL(firstSessionUrl);
    await expect(prompt).toHaveValue("Keep this draft in the first session");
    await expect(
      owner.getByRole("list", { name: "Files to send" }),
    ).toContainText("draft.txt");
    await owner.goForward();
    await expect(prompt).toHaveValue("Draft for the parallel session");
    const sent = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const promptRoute = "**/api/workspaces/*/sessions/*/prompt";
    await owner.route(promptRoute, async (route) => {
      const response = await route.fetch();
      sent.resolve();
      await release.promise;
      await route.fulfill({ response });
    });
    try {
      const acknowledged = owner.waitForResponse(
        (response) =>
          response.url().endsWith("/prompt") &&
          response.request().method() === "POST",
      );
      await owner.getByRole("button", { name: "Send message" }).click();
      await sent.promise;
      await owner.goBack();
      await expect(prompt).toHaveValue("Keep this draft in the first session");
      await owner.goForward();
      await expect(prompt).toHaveValue("Draft for the parallel session");
      release.resolve();
      expect((await acknowledged).status()).toBe(202);
      await expect(prompt).toHaveValue("");
    } finally {
      release.resolve();
      await owner.unroute(promptRoute);
    }
    const parallelUrl = owner.url();
    await owner.reload();
    await expect(prompt).toHaveValue("");
    await expect(owner).toHaveURL(parallelUrl);
    await owner.getByRole("button", { name: "Open navigation" }).click();
    const parallelLink = owner.getByRole("link", { name: "Parallel review" });
    await expect(parallelLink).toHaveAttribute("aria-current", "page");
    await parallelLink.click();
    await prompt.fill("/");
    await expect(
      owner.getByRole("listbox", { name: "Slash commands" }),
    ).toBeVisible();
    await expect(
      owner.getByRole("region", { name: "Built-in", exact: true }),
    ).toBeVisible();
    await expect(
      owner.getByRole("region", { name: "Prompts", exact: true }),
    ).toBeVisible();
    await expect(
      owner.getByRole("region", { name: "Skills", exact: true }),
    ).toBeVisible();
    await expect(owner.getByRole("option", { name: /\/review/ })).toBeVisible();
    await expect(owner.getByRole("option", { name: /\/init/ })).toBeVisible();
    await expect(
      owner.getByRole("option", { name: /\/skill:pdf/ }),
    ).toBeVisible();
    await prompt.fill("/rev");
    await prompt.press("Enter");
    await expect(prompt).toHaveValue("/review ");
    await prompt.fill("");
    await owner.getByLabel("Attach files").setInputFiles({
      name: "pixel.png",
      mimeType: "image/png",
      buffer: Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        "base64",
      ),
    });
    await expect(
      owner.getByRole("list", { name: "Files to send" }),
    ).toContainText("pixel.png");
    await owner.getByRole("button", { name: "Remove pixel.png" }).click();
    await prompt.fill("Start it");
    await expect(
      owner.getByRole("button", { name: "Send message" }),
    ).toBeEnabled();
    await owner.getByRole("button", { name: "Send message" }).click();
    await expect(owner.getByText(runtime.privateText).last()).toBeVisible();
    await expect(
      owner.getByRole("button", { name: "Show settings" }),
    ).toHaveCount(0);
    const contextButton = owner.getByRole("button", {
      name: "Context information",
    });
    await contextButton.click();
    const context = owner.getByRole("dialog", { name: "Context information" });
    await expect(context).toContainText("Session tokens");
    await expect(context).toContainText("Window 131,072 tokens");
    await expect(context).toContainText("Max output 16,384");
    await expect(context).toContainText("Budget remaining");
    const summary = owner.getByRole("region", {
      name: "Managed Skills and MCP",
    });
    await expect(summary).toContainText("Pinned v1");
    await expect(summary).toContainText("Available v2");
    await expect(summary).toContainText("2 of 6 enabled");
    const workspaceUrl = owner.url();
    await summary.getByRole("button", { name: "Manage extensions" }).click();
    await expect(owner).toHaveURL(workspaceUrl);
    const extensions = owner.getByRole("region", {
      name: "Workspace bundle extensions",
    });
    await expect(extensions).toContainText("Pinned v1");
    await expect(extensions).toContainText("MCP · omp");
    await extensions
      .getByRole("button", { name: "Test MCP connections" })
      .click();
    await expect(extensions).toContainText("Connection test passed");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner
      .getByRole("navigation", { name: "Workspaces" })
      .getByRole("button", { name: "Settings", exact: true })
      .click();
    await owner.getByRole("button", { name: "Global Integrations" }).click();
    await expect(
      owner.getByRole("heading", { name: "Global Skills, MCPs & Tools" }),
    ).toBeVisible();
    const globalSkillsPanel = owner.getByRole("region", {
      name: "Global Skills",
      exact: true,
    });
    await expect(globalSkillsPanel).toContainText("PRELOADED ZIP");
    for (const name of ["docx", "pdf", "pptx", "xlsx"])
      await expect(
        globalSkillsPanel.getByText(name, { exact: true }),
      ).toBeVisible();
    await expect(globalSkillsPanel).toContainText("PRELOADED ZIP · OMP");
    const uploadedZip = new JSZip();
    uploadedZip.file(
      "uploaded/SKILL.md",
      "---\nname: uploaded\ndescription: Uploaded Skill\n---\n",
    );
    const globalInstall = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/skills") &&
        request.method() === "POST",
    );
    await owner.getByLabel("Global Skill ZIP").setInputFiles({
      name: "uploaded.zip",
      mimeType: "application/zip",
      buffer: await uploadedZip.generateAsync({ type: "nodebuffer" }),
    });
    await globalInstall;
    await expect(globalSkillsPanel).toContainText(
      "Global Skill installed in every workspace.",
    );
    const skillDownload = await owner.request.get(
      `${runtime.url}/api/account/skills/uploaded/download`,
    );
    expect(skillDownload.status()).toBe(200);
    expect(skillDownload.headers()["content-disposition"]).toContain(
      'filename="uploaded.zip"',
    );
    await expect(
      globalSkillsPanel.getByRole("link", { name: "Download uploaded" }),
    ).toBeVisible();
    const globalRemove = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/skills/remove") &&
        request.method() === "POST",
    );
    owner.once("dialog", (dialog) => dialog.accept());
    await globalSkillsPanel
      .getByRole("button", { name: "Remove uploaded" })
      .click();
    await globalRemove;
    await expect(globalSkillsPanel).toContainText(
      "Global Skill removed from every workspace.",
    );
    const globalMcpsPanel = owner.getByRole("region", {
      name: "Global MCPs",
      exact: true,
    });
    await expect(globalMcpsPanel).toContainText("PubMed");
    await expect(globalMcpsPanel).toContainText("PRELOADED MCP ZIP · omp");
    const globalMcpUpdate = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/mcps") &&
        request.method() === "POST" &&
        (request.postDataJSON() as { enabled: string[] }).enabled.includes(
          "pubmed",
        ),
    );
    await globalMcpsPanel
      .getByRole("button", { name: "Apply global MCPs" })
      .click();
    await globalMcpUpdate;
    await expect(globalMcpsPanel).toContainText(
      "Global MCPs updated in every workspace.",
    );
    const uploadedMcp = new JSZip();
    uploadedMcp.file(
      "uploaded/mcp.json",
      JSON.stringify({
        id: "uploaded-mcp",
        name: "Uploaded MCP",
        description: "Uploaded server",
        harnesses: ["omp"],
        entry: "server.mjs",
      }),
    );
    uploadedMcp.file("uploaded/server.mjs", "console.log('uploaded')\n");
    const globalMcpInstall = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/mcps/install") &&
        request.method() === "POST",
    );
    await owner.getByLabel("Global MCP ZIP").setInputFiles({
      name: "uploaded-mcp.zip",
      mimeType: "application/zip",
      buffer: await uploadedMcp.generateAsync({ type: "nodebuffer" }),
    });
    await globalMcpInstall;
    await expect(globalMcpsPanel).toContainText("CUSTOM MCP ZIP");
    await expect(globalMcpsPanel).toContainText(
      "Global MCP ZIP installed in every workspace.",
    );
    const mcpDownload = await owner.request.get(
      `${runtime.url}/api/account/mcps/pubmed/download`,
    );
    expect(mcpDownload.status()).toBe(200);
    await expect(
      globalMcpsPanel.getByRole("link", { name: "Download Uploaded MCP" }),
    ).toBeVisible();
    const globalMcpRemove = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/mcps/remove") &&
        request.method() === "POST",
    );
    owner.once("dialog", (dialog) => dialog.accept());
    await globalMcpsPanel
      .getByRole("button", { name: "Remove Uploaded MCP" })
      .click();
    await globalMcpRemove;
    await expect(globalMcpsPanel).toContainText(
      "Global MCP removed from every workspace.",
    );
    const globalToolsPanel = owner.getByRole("region", {
      name: "Global Tools",
      exact: true,
    });
    const uploadedTool = new JSZip();
    uploadedTool.file(
      "tool.json",
      JSON.stringify({
        id: "custom-tool",
        name: "Custom Tool",
        description: "Custom executable",
        version: "1.0.0",
        commands: [{ name: "custom-tool", path: "bin/custom-tool" }],
      }),
    );
    uploadedTool.file("bin/custom-tool", "#!/bin/sh\necho custom\n");
    const globalToolInstall = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/tools/install") &&
        request.method() === "PUT",
    );
    await owner.getByLabel("Global Tool ZIP").setInputFiles({
      name: "custom-tool.zip",
      mimeType: "application/zip",
      buffer: await uploadedTool.generateAsync({ type: "nodebuffer" }),
    });
    await globalToolInstall;
    await expect(globalToolsPanel).toContainText("CUSTOM TOOL ZIP · v1.0.0");
    const toolDownload = await owner.request.get(
      `${runtime.url}/api/account/tools/custom-tool/download`,
    );
    expect(toolDownload.status()).toBe(200);
    await expect(
      globalToolsPanel.getByRole("link", { name: "Download Custom Tool" }),
    ).toBeVisible();
    const globalToolRemove = owner.waitForRequest(
      (request) =>
        request.url().endsWith("/api/account/tools/remove") &&
        request.method() === "POST",
    );
    owner.once("dialog", (dialog) => dialog.accept());
    await globalToolsPanel
      .getByRole("button", { name: "Remove Custom Tool" })
      .click();
    await globalToolRemove;
    await expect(globalToolsPanel).toContainText(
      "Global Tool removed from every workspace.",
    );
    await expect(
      owner.getByText("Select the workspace to manage.", { exact: true }),
    ).toHaveCount(0);
    const activityResponse = await owner.request.get(
      `${runtime.url}/api/activity`,
    );
    expect(activityResponse.status()).toBe(200);
    expect(await activityResponse.text()).toContain(
      "Review workspace activity",
    );
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("button", { name: "Activity", exact: true }).click();
    const activityItems = owner.locator("details.activity-card");
    await expect(activityItems).toHaveCount(2);
    await expect(activityItems.nth(0)).toHaveAttribute("open", "");
    await activityItems.nth(0).locator("summary").press("Enter");
    await expect(activityItems.nth(0)).not.toHaveAttribute("open", "");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("button", { name: "Diagnostics" }).click();
    await expect(
      owner.getByRole("region", { name: "System health" }),
    ).toContainText("database");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("button", { name: "Usage", exact: true }).click();
    await expect(
      owner.getByRole("heading", { name: "Persistent usage" }),
    ).toBeVisible();
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("button", { name: "Tests & builds" }).click();
    await expect(
      owner.getByRole("button", { name: "Run Tests" }),
    ).toBeVisible();
    const taskRuns = owner.locator("details.task-run");
    await expect(taskRuns).toHaveCount(2);
    await expect(taskRuns.nth(0)).toHaveAttribute("open", "");
    await expect(taskRuns.nth(1)).not.toHaveAttribute("open", "");
    await taskRuns.nth(1).locator("summary").press("Enter");
    await expect(taskRuns.nth(1)).toHaveAttribute("open", "");
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("link", { name: "Parallel review" }).click();
    const userMessage = owner
      .getByLabel("Your message", { exact: true })
      .filter({ hasText: "Fork this request" });
    owner.once("dialog", (dialog) => dialog.accept("Forked review"));
    await userMessage
      .getByRole("button", { name: "New session from this message" })
      .focus();
    await userMessage
      .getByRole("button", { name: "New session from this message" })
      .press("Enter");
    await expect(prompt).toHaveValue("Fork this request");
    const process = owner.locator("details.process").last();
    await expect(process.locator(".process-details-label")).toHaveText(
      "Completed 2 steps · 1 tool call",
    );
    await expect(
      owner.getByText("Fixture tool output", { exact: true }),
    ).toBeHidden();
    await process.locator(":scope > summary").focus();
    await process.locator(":scope > summary").press("Enter");
    const tool = process.locator("details.tool");
    await expect(tool.locator(".activity-row-tool")).toHaveText("Read");
    await expect(tool.locator(".activity-row-preview")).toHaveText("README.md");
    await expect(tool.locator(".activity-tool-icon")).toBeVisible();
    await expect(
      owner.getByText("Fixture tool output", { exact: true }),
    ).toBeHidden();
    await tool.locator(":scope > summary").focus();
    await tool.locator(":scope > summary").press("Enter");
    await expect(
      owner.getByText("Fixture tool output", { exact: true }),
    ).toBeVisible();
    await owner.getByRole("button", { name: "Enable notifications" }).click();
    await expect(
      owner.getByRole("button", { name: "Disable notifications" }),
    ).toHaveAttribute("aria-pressed", "true");
    await tool.getByRole("button", { name: "README.md:2" }).click();
    const linkedFile = owner.getByRole("tabpanel", { name: "README.md" });
    await expect(linkedFile).toBeVisible();
    await expect(
      linkedFile.getByRole("button", { name: "Source" }),
    ).toHaveAttribute("aria-pressed", "true");
    await expect(linkedFile.locator('[data-file-line="2"]')).toBeInViewport();
    await owner.getByRole("button", { name: "Close README.md" }).click();
    await owner.getByRole("button", { name: "Hide file panel" }).click();

    const oldest = owner.getByText("Oldest stored message", { exact: true });
    const history = owner.locator(".transcript");
    await expect(
      owner.getByText("Stored message 301", { exact: true }),
    ).toBeAttached();
    await expect(oldest).toHaveCount(0);
    const search = owner.getByRole("searchbox", {
      name: "Search stored history",
    });
    await search.fill("Oldest stored message");
    await search.press("Enter");
    await expect(oldest).toBeVisible();
    await search.fill("");
    await expect(oldest).toHaveCount(0);
    await history.evaluate((viewport) => {
      viewport.scrollTop = 0;
    });
    await expect(
      owner.getByText("Stored message 101", { exact: true }),
    ).toBeAttached();
    await expect
      .poll(() => history.evaluate((viewport) => viewport.scrollTop))
      .toBeGreaterThan(0);
    await history.evaluate((viewport) => {
      viewport.scrollTop = 0;
    });
    await expect(oldest).toBeAttached();

    runtime.setTurnRunning(crypto.randomUUID());
    await expect(
      owner.getByRole("button", { name: "Steer active turn" }),
    ).toBeVisible();
    await owner
      .getByRole("textbox", { name: "Message omp" })
      .fill("Use the smaller scope");
    await owner.getByRole("button", { name: "Steer active turn" }).click();
    await expect(
      owner.getByText("Use the smaller scope", { exact: true }),
    ).toBeVisible();
    await owner
      .getByRole("combobox", { name: "Active turn delivery" })
      .selectOption("followUp");
    await expect(
      owner.getByRole("button", { name: "Queue after active turn" }),
    ).toBeVisible();
    const activeTurn = crypto.randomUUID();
    runtime.setApprovalPending(activeTurn);
    await expect(
      owner.getByRole("region", { name: "Approval required" }),
    ).toBeVisible();
    runtime.setTurnReady();
    await expect(owner.getByRole("status")).toContainText("Ready");
    await expect
      .poll(() =>
        owner.evaluate(
          () =>
            (
              window as typeof window & {
                __testNotifications: { title: string; body?: string }[];
              }
            ).__testNotifications,
        ),
      )
      .toEqual([
        {
          title: "Approval required",
          body: "Workspace needs your approval.",
        },
        {
          title: "Turn finished",
          body: "A turn finished in Workspace.",
        },
      ]);
    await expect(owner.getByLabel("Model")).toHaveValue("fixture/model");
    await expect(owner.getByLabel("Model").locator("option")).toHaveCount(3);
    await expect(owner.getByLabel("Effort")).toHaveValue("high");
    await owner.getByRole("button", { name: "Show Git changes" }).click();
    await expect(
      owner.getByRole("tab", { name: "Changes", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    const changes = owner.getByRole("region", { name: "Git changes" });
    await expect(changes).toContainText("main");
    await expect(changes).toContainText("01234567");
    await expect(
      changes.getByRole("heading", { name: "Staged" }),
    ).toBeVisible();
    await changes.getByRole("button", { name: "README.md" }).click();
    await expect(
      changes.getByRole("region", { name: "Diff for README.md" }),
    ).toContainText("Fixture workspace");
    await owner.getByRole("button", { name: "Hide file panel" }).click();
    await owner.getByRole("button", { name: "Show file panel" }).click();
    await expect(
      owner.getByRole("complementary", { name: "Workspace files" }),
    ).toBeVisible();
    await expect(
      owner.getByRole("region", { name: "Workspace files", exact: true }),
    ).toHaveCSS("height", /[1-9][0-9]*px/);
    await expect(owner.getByRole("region", { name: "Terminal" })).toBeHidden();
    runtime.setTreeDelay(500);
    runtime.addFile("NEW.md");
    await expect(
      owner.getByRole("button", { name: "README.md", exact: true }),
    ).toBeVisible();
    await expect(
      owner.getByRole("button", { name: "NEW.md", exact: true }),
    ).toBeVisible();
    runtime.setTreeDelay(0);
    runtime.setFileDelay(500);
    await owner.getByRole("button", { name: "README.md", exact: true }).click();
    await expect(
      owner.getByRole("status", { name: "Loading file" }),
    ).toContainText("Opening README.md");
    runtime.setFileDelay(0);
    await expect(
      owner.getByRole("tab", { name: "README.md", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      owner.getByRole("tab", { name: "Explorer", exact: true }),
    ).toHaveAttribute("aria-selected", "false");
    await expect(
      owner.getByText("Fixture workspace", { exact: true }),
    ).toBeVisible();
    await owner.getByRole("tab", { name: "Explorer", exact: true }).click();
    await owner.getByRole("button", { name: "NEW.md", exact: true }).click();
    await expect(
      owner.getByRole("tab", { name: "NEW.md", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await owner.getByRole("tab", { name: "README.md", exact: true }).click();
    const readmeViewer = owner.getByRole("tabpanel", { name: "README.md" });
    await readmeViewer.getByRole("button", { name: "Source" }).click();
    await expect(
      readmeViewer.getByText("# Fixture workspace", { exact: false }),
    ).toBeVisible();
    const download = owner.waitForEvent("download");
    await owner.getByRole("button", { name: "Download README.md" }).click();
    expect((await download).suggestedFilename()).toBe("README.md");
    await owner.getByRole("button", { name: "Close README.md" }).click();
    await expect(
      owner.getByRole("tab", { name: "NEW.md", exact: true }),
    ).toHaveAttribute("aria-selected", "true");
    await owner.getByRole("button", { name: "Hide file panel" }).click();

    await owner.getByRole("button", { name: "Open navigation" }).click();
    await expect(
      owner.getByRole("button", { name: "Accounts", exact: true }),
    ).toHaveCount(0);
    await owner.getByRole("button", { name: "Sign out" }).press("Enter");
    await expect(owner.getByText(runtime.privateText)).toHaveCount(0);
    await expect
      .poll(() =>
        owner.evaluate(async () => ({
          manifest: document.querySelector('link[rel="manifest"]'),
          registrations: (await navigator.serviceWorker.getRegistrations())
            .length,
          caches: await caches.keys(),
        })),
      )
      .toEqual({ manifest: null, registrations: 0, caches: [] });
    await owner.getByLabel("Username", { exact: true }).fill(ownerUsername);
    await owner.getByLabel("Password", { exact: true }).fill(password);
    await owner.getByRole("button", { name: "Sign in" }).click();
    await owner.getByRole("button", { name: "Open", exact: true }).click();
    await owner.getByRole("button", { name: "Open navigation" }).click();
    await owner.getByRole("link", { name: "Parallel review" }).click();
    await expect(owner.getByText(runtime.privateText).first()).toBeVisible();

    await page.getByRole("button", { name: "Accounts", exact: true }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    const ownerRow = page.getByRole("row").filter({ hasText: ownerUsername });
    await expect(
      ownerRow.getByRole("spinbutton", {
        name: `Workspace limit for ${ownerUsername}`,
      }),
    ).toBeVisible();
    await expect(
      ownerRow.getByRole("button", { name: "Save limit" }),
    ).toBeVisible();
    // The last active owner is protected from disablement. Add a second
    // owner through the admin API so the UI guard is exercised on a
    // disposable account instead of the only workspace owner.
    const backupInvite = await page.evaluate(async () => {
      const response = await fetch("/api/admin/invites", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "backup-owner" }),
      });
      return {
        status: response.status,
        body: (await response.json()) as { code?: string },
      };
    });
    expect(backupInvite.status).toBe(201);
    const backupCode = backupInvite.body.code ?? "";
    const backupContext = await browser.newContext();
    const backupPage = await backupContext.newPage();
    await backupPage.goto(runtime.url);
    await redeem(backupPage, backupCode);
    await backupContext.close();
    page.once("dialog", (dialog) => dialog.accept());
    await page
      .getByRole("row")
      .filter({ hasText: ownerUsername })
      .getByRole("button", { name: "Disable", exact: true })
      .click();
    // Sessions are revoked server-side; a fresh portal read observes the
    // disabled account and returns to the sign-in surface.
    await owner.reload();
    await expect(owner.getByRole("tab", { name: "Sign in" })).toBeVisible();
    await expect(owner.getByText(runtime.privateText)).toHaveCount(0);
    await page.getByRole("button", { name: "All workspaces" }).click();
    await page.getByRole("button", { name: "Refresh", exact: true }).click();
    await expect(
      page.getByRole("main").getByText(ownerUsername, { exact: true }),
    ).toBeVisible();
  } finally {
    await mobile.close();
    await runtime.close();
  }
});
