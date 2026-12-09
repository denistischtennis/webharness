import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { createRuntime } from "../fixtures/runtime.ts";

test("streams through omp, restores history, and cancels a running turn", async ({
  page,
}) => {
  const runtime = await createRuntime();
  try {
    await page.goto(runtime.url);
    await page.getByRole("textbox", { name: "Message omp" }).fill("/");
    await expect(
      page.getByRole("listbox", { name: "Slash commands" }),
    ).toBeVisible();
    await expect(page.getByRole("option", { name: /\/review/ })).toBeVisible();
    const slashMenu = page.getByRole("listbox", { name: "Slash commands" });
    const prompt = page.getByRole("textbox", { name: "Message omp" });
    const composer = page.locator("form.composer");
    const [menuBox, promptBox, composerBox] = await Promise.all([
      slashMenu.boundingBox(),
      prompt.boundingBox(),
      composer.boundingBox(),
    ]);
    expect(menuBox && promptBox && composerBox).toBeTruthy();
    expect(
      Math.abs(
        (menuBox?.y ?? 0) + (menuBox?.height ?? 0) - (promptBox?.y ?? 0),
      ),
    ).toBeLessThan(0.5);
    expect(Math.abs((menuBox?.x ?? 0) - (promptBox?.x ?? 0))).toBeLessThan(0.5);
    expect(
      Math.abs((menuBox?.width ?? 0) - (promptBox?.width ?? 0)),
    ).toBeLessThan(0.5);
    const composerHeight = composerBox?.height;
    await prompt.fill("");
    await expect(slashMenu).toBeHidden();
    expect((await composer.boundingBox())?.height).toBe(composerHeight);
    await prompt.fill("/");
    await expect(slashMenu).toBeVisible();
    expect((await composer.boundingBox())?.height).toBe(composerHeight);
    await page.setViewportSize({ width: 390, height: 780 });
    const [mobileMenuBox, mobilePromptBox] = await Promise.all([
      slashMenu.boundingBox(),
      prompt.boundingBox(),
    ]);
    expect(
      Math.abs(
        (mobileMenuBox?.y ?? 0) +
          (mobileMenuBox?.height ?? 0) -
          (mobilePromptBox?.y ?? 0),
      ),
    ).toBeLessThan(0.5);
    expect(
      Math.abs((mobileMenuBox?.x ?? 0) - (mobilePromptBox?.x ?? 0)),
    ).toBeLessThan(0.5);
    expect(
      Math.abs((mobileMenuBox?.width ?? 0) - (mobilePromptBox?.width ?? 0)),
    ).toBeLessThan(0.5);
    await page.setViewportSize({ width: 1280, height: 720 });
    await page
      .getByRole("textbox", { name: "Message omp" })
      .fill("hello check");
    await page.getByLabel("Attach files").setInputFiles([
      {
        name: "notes.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("browser attachment"),
      },
      {
        name: "pixel.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mP8z8Dwn4GBgYGJAQoAHgQCAJjW4WQAAAAASUVORK5CYII=",
          "base64",
        ),
      },
    ]);
    await expect(
      page.getByRole("list", { name: "Files to send" }),
    ).toContainText("notes.txt");
    await expect(
      page.getByRole("list", { name: "Files to send" }).locator("img"),
    ).toBeVisible();
    await expect
      .poll(() =>
        page
          .getByRole("list", { name: "Files to send" })
          .getByRole("button", { name: /^Remove / })
          .count(),
      )
      .toBe(2);
    await page
      .getByRole("button", { name: "Open fullscreen composer" })
      .click();
    await expect(page.locator("form.composer")).toHaveClass(/fullscreen/);
    await page.getByRole("textbox", { name: "Message omp" }).press("Escape");
    await expect(page.locator("form.composer")).not.toHaveClass(/fullscreen/);
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Hello from the test provider.")).toBeVisible();
    const messages = page.getByLabel("Your message", { exact: true });
    await expect(messages).toHaveCount(1);
    await expect(page.getByRole("status")).toHaveText("Ready");
    await runtime.restartRunner();
    await page.reload();
    await expect(page.getByText("Hello from the test provider.")).toBeVisible();
    await page
      .getByRole("textbox", { name: "Message omp" })
      .fill("cancellation check");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(
      page.getByText("Streaming before cancellation."),
    ).toBeVisible();
    await page.getByRole("button", { name: "Stop turn" }).click();
    await expect(page.getByText("Turn stopped.")).toBeVisible();
    await expect(page.getByRole("status")).toHaveText("Ready");
  } finally {
    await runtime.close();
  }
});

test("keeps a real approval across browser disconnect and API restart", async ({
  page,
  browser,
}, info) => {
  const runtime = await createRuntime();
  const mobile = await browser.newContext({
    viewport: { width: 390, height: 780 },
    isMobile: true,
    hasTouch: true,
  });
  try {
    await page.goto(runtime.url);
    const id = randomUUID();
    const body = { id, text: "approval check" };
    expect(
      (await runtime.action("prompt", body, "https://outside.example")).status,
    ).toBe(403);
    expect((await runtime.action("prompt", body)).status).toBe(202);
    expect((await runtime.action("prompt", body)).status).toBe(202);
    expect(
      (
        await runtime.action("prompt", {
          id: randomUUID(),
          text: "must not run",
        })
      ).status,
    ).toBe(409);
    const panel = page.getByRole("region", { name: "Approval required" });
    await expect(panel).toBeVisible();
    await page.screenshot({ path: info.outputPath("desktop.png") });
    const permission = (await runtime.snapshot()).permission;
    expect(permission).not.toBeNull();
    if (!permission) throw new Error("Missing real ACP permission");
    const denied = permission.options.find(
      (option) => option.kind === "reject_once",
    );
    if (!denied) throw new Error("Missing reject-once option");
    await page.close();
    await runtime.restartApi();
    const phone = await mobile.newPage();
    await phone.goto(runtime.url);
    await phone.getByRole("button", { name: "Open navigation" }).click();
    await expect(
      phone.getByRole("navigation", { name: "Workspaces" }),
    ).toBeVisible();
    await phone
      .getByRole("button", { name: "Close navigation", exact: true })
      .click();
    const mobilePanel = phone.getByRole("region", {
      name: "Approval required",
    });
    await expect(mobilePanel).toBeVisible();
    await phone.screenshot({ path: info.outputPath("mobile.png") });
    await mobilePanel
      .getByRole("button", { name: denied.label, exact: true })
      .click();
    await expect(phone.getByRole("status")).toHaveText("Ready");
    await expect(
      phone.getByText("approval check", { exact: true }),
    ).toHaveCount(1);
    expect(
      (
        await runtime.action("permission", {
          id: permission.id,
          optionId: denied.id,
        })
      ).status,
    ).toBe(409);
    const marker = join(runtime.workspace, "approval.txt");
    await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
    await phone
      .getByRole("textbox", { name: "Message omp" })
      .fill("another approval check");
    await phone.getByRole("button", { name: "Send message" }).click();
    await expect(mobilePanel).toBeVisible();
    const allowed = (await runtime.snapshot()).permission?.options.find(
      (option) => option.kind === "allow_once",
    );
    if (!allowed) throw new Error("Missing allow-once option");
    await mobilePanel
      .getByRole("button", { name: allowed.label, exact: true })
      .click();
    await expect(phone.getByRole("status")).toHaveText("Ready");
    expect(await readFile(marker, "utf8")).toBe("approved");
  } finally {
    await mobile.close();
    await runtime.close();
  }
});

test("passes an operator-configured MCP server to omp", async ({ page }) => {
  const runtime = await createRuntime();
  try {
    await page.goto(runtime.url);
    await page.getByRole("textbox", { name: "Message omp" }).fill("MCP check");
    await page.getByRole("button", { name: "Send message" }).click();
    await expect(page.getByText("Received the MCP greeting.")).toBeVisible();
  } finally {
    await runtime.close();
  }
});

test("opens an interactive workspace terminal and streams command output", async ({
  page,
}) => {
  const runtime = await createRuntime({ fixtureAgent: true });
  try {
    await page.goto(runtime.url);
    await page.getByRole("button", { name: "Show terminal" }).click();
    const panel = page.getByRole("complementary", { name: "Workspace files" });
    await expect(panel).toBeVisible();
    await panel.getByRole("button", { name: "New terminal" }).click();
    await expect(panel.locator("[data-terminal-status=running]")).toBeVisible();
    const surface = panel.locator(".terminal-surface");
    await surface.click();
    await page.keyboard.type("printf 'terminal-ready\\n'");
    await page.keyboard.press("Enter");
    await expect(surface).toContainText("terminal-ready");
    await page.setViewportSize({ width: 390, height: 780 });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.documentElement.scrollWidth ===
            document.documentElement.clientWidth,
        ),
      )
      .toBe(true);
    await panel.getByRole("button", { name: "Close terminal" }).click();
    await expect(
      panel.getByRole("button", { name: "New terminal" }),
    ).toBeVisible();
  } finally {
    await runtime.close();
  }
});

test("highlights an active tool call until it completes", async ({ page }) => {
  const runtime = await createRuntime({
    fixtureAgent: true,
    fixtureToolDelayMs: 2_000,
  });
  try {
    await page.goto(runtime.url);
    await page
      .getByRole("textbox", { name: "Message omp" })
      .fill("run a visible tool");
    await page.getByRole("button", { name: "Send message" }).click();
    const running = page.locator(
      'details.activity-row.tool[data-status="in_progress"]',
    );
    await expect(running).toBeVisible();
    await expect(running).not.toHaveAttribute("open", "");
    await expect(running.locator(".activity-row-spinner")).toBeVisible();
    await expect(running.locator(".tool-status")).toHaveText("Running");
    const toolTitle = running.locator(".activity-row-tool");
    await expect(toolTitle).toHaveText("Run");
    await expect(running.locator(".activity-tool-icon")).toBeVisible();
    await expect(running.locator(".activity-row-preview")).toContainText(
      "model-gateway/v1/models",
    );
    await expect(running.locator(".activity-row-preview")).toContainText(
      "head -60",
    );
    await running.locator(".activity-row-trigger").click();
    await expect(running).toHaveAttribute("open", "");
    await expect(running.locator(".tool-call-command")).toContainText("$ cd");
    await expect(
      running.getByRole("button", { name: "Show full input" }),
    ).toBeVisible();
    await page.setViewportSize({ width: 390, height: 780 });
    await expect
      .poll(() =>
        running.locator(".activity-row-trigger").evaluate((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.height < 30 &&
            rect.left >= 0 &&
            rect.right <= document.documentElement.clientWidth + 0.5
          );
        }),
      )
      .toBe(true);
    const completed = page.locator(
      'details.activity-row.tool[data-status="completed"]',
    );
    await expect(completed).toBeVisible();
    await expect(completed.locator(".activity-row-spinner")).toHaveCount(0);
    await expect(completed.locator(".tool-status")).toHaveText("Completed");
  } finally {
    await runtime.close();
  }
});

test("renders structured assistant Markdown as readable content", async ({
  page,
}) => {
  const runtime = await createRuntime({ fixtureAgent: true });
  try {
    await page.goto(runtime.url);
    await page
      .getByRole("textbox", { name: "Message omp" })
      .fill("list workspace files");
    await page.getByRole("button", { name: "Send message" }).click();
    const response = page.getByRole("article", { name: "omp response" });
    const table = response.getByRole("table");
    await expect(table).toBeVisible();
    await expect(table.getByRole("columnheader")).toHaveText([
      "Datei",
      "Bytes",
    ]);
    await expect(table.getByRole("cell")).toHaveText([
      "AGENTS.md",
      "6 124",
      "bild.jpg",
      "43 436",
    ]);
    await expect(response.getByRole("listitem")).toHaveCount(2);
    await expect(
      response.locator("code").filter({ hasText: "AGENTS.md" }),
    ).toHaveText("AGENTS.md");
    await expect(response.getByRole("heading", { level: 2 })).toHaveText(
      "Workspace files",
    );
    await expect(response.getByRole("blockquote")).toContainText(
      "Größen sind in Bytes angegeben.",
    );
    const code = response.locator(".markdown-code-block");
    await expect(code.locator(".markdown-code-lang")).toHaveText("sh");
    await expect(code.locator("pre")).toContainText("printf");
    await expect(code.getByRole("button", { name: "Copy" })).toBeVisible();
    await expect(response).toContainText("sessioncontent");
    const contentFitsResponse = async () => {
      const [responseBox, paragraphBox, inlineCodeBox] = await Promise.all([
        response.boundingBox(),
        response.getByText(/Unbroken:/).boundingBox(),
        response.locator(".markdown-inline-code").last().boundingBox(),
      ]);
      return Boolean(
        responseBox &&
          paragraphBox &&
          inlineCodeBox &&
          paragraphBox.x >= responseBox.x &&
          paragraphBox.x + paragraphBox.width <=
            responseBox.x + responseBox.width + 0.5 &&
          inlineCodeBox.x >= responseBox.x &&
          inlineCodeBox.x + inlineCodeBox.width <=
            responseBox.x + responseBox.width + 0.5,
      );
    };
    await page.setViewportSize({ width: 390, height: 780 });
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.documentElement.scrollWidth ===
              document.documentElement.clientWidth &&
            document.body.scrollWidth === document.body.clientWidth,
        ),
      )
      .toBe(true);
    await expect.poll(contentFitsResponse).toBe(true);
    await page.evaluate(() => window.scrollTo(500, 0));
    expect(await page.evaluate(() => window.scrollX)).toBe(0);
    await expect(response.getByRole("table")).toBeVisible();
    await expect(response.locator(".markdown-code-block pre")).toBeVisible();
    expect(
      await response
        .locator(".markdown-code-block pre")
        .evaluate((element) => element.scrollWidth > element.clientWidth),
    ).toBe(true);
  } finally {
    await runtime.close();
  }
});

test("shows the live task plan and subagent roster", async ({ page }) => {
  const runtime = await createRuntime({ fixtureAgent: true });
  try {
    await page.goto(runtime.url);
    await page
      .getByRole("textbox", { name: "Message omp" })
      .fill("delegate check");
    await page.getByRole("button", { name: "Send message" }).click();
    const tasks = page.getByRole("region", { name: "Tasks" });
    await expect(tasks).toContainText("Inspect the fixture");
    await expect(tasks).toContainText("Finish the turn");
    const subagents = page.getByRole("region", { name: "Subagents" });
    await expect(subagents).toContainText("scout");
    await expect(subagents).toContainText("Inspect task visibility 1");
    await expect(subagents).toContainText("read");
    await expect(subagents.locator("li")).toHaveCount(4);
    const panelFillsComposer = async () => {
      const [subagentBox, composerBox] = await Promise.all([
        subagents.boundingBox(),
        page.locator("form.composer").boundingBox(),
      ]);
      return Boolean(
        subagentBox &&
          composerBox &&
          Math.abs(subagentBox.x - composerBox.x) < 0.5 &&
          Math.abs(subagentBox.width - composerBox.width) < 0.5,
      );
    };
    await expect.poll(panelFillsComposer).toBe(true);
    await subagents
      .getByLabel("Filter subagents by status")
      .selectOption("running");
    await expect(
      subagents.getByRole("region", { name: "Running agents" }),
    ).toContainText("scout");
    await subagents.getByRole("button").first().click();
    const detail = page.getByRole("dialog", { name: "scout" });
    await expect(detail).toContainText("Inspect task visibility 1");
    const contextButton = page.getByRole("button", {
      name: "Context information",
    });
    await expect(contextButton).toHaveAttribute("title", /25%/);
    await contextButton.click();
    const contextDialog = page.getByRole("dialog", {
      name: "Context information",
    });
    await expect(contextDialog).toContainText("2,000 / 8,000");
    await expect(contextDialog).toContainText("Session tokens");
    await expect(
      contextDialog.getByRole("button", { name: "Compact context" }),
    ).toBeEnabled();
    await contextButton.click();
    await expect(contextButton).toHaveAttribute("aria-expanded", "false");
    const sendButton = page.getByRole("button", { name: "Send message" });
    const contextBesideSend = async () => {
      const [contextBox, sendBox] = await Promise.all([
        contextButton.boundingBox(),
        sendButton.boundingBox(),
      ]);
      return Boolean(
        contextBox &&
          sendBox &&
          contextBox.x < sendBox.x &&
          sendBox.x - (contextBox.x + contextBox.width) >= 0 &&
          sendBox.x - (contextBox.x + contextBox.width) <= 8 &&
          Math.abs(
            contextBox.y +
              contextBox.height / 2 -
              (sendBox.y + sendBox.height / 2),
          ) < 1,
      );
    };
    await expect.poll(contextBesideSend).toBe(true);
    await page.setViewportSize({ width: 1280, height: 600 });
    const desktopComposer = page.getByRole("textbox", { name: "Message omp" });
    await expect(desktopComposer).toBeVisible();
    await expect
      .poll(async () => {
        const box = await desktopComposer.boundingBox();
        return box ? box.y + box.height <= 600 : false;
      })
      .toBe(true);
    await expect
      .poll(() =>
        page
          .locator(".compose-context")
          .evaluate((element) => element.scrollHeight > element.clientHeight),
      )
      .toBe(true);
    const collapse = page.locator(".compose-collapse");
    await expect(collapse).toHaveAccessibleName(
      "Hide task and subagent details",
    );
    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "false");
    await expect(collapse).toHaveAccessibleName(
      "Show task and subagent details",
    );
    await expect(page.locator(".compose-context")).toBeHidden();
    await expect(desktopComposer).toBeVisible();
    await collapse.click();
    await expect(collapse).toHaveAttribute("aria-expanded", "true");
    await page.setViewportSize({ width: 390, height: 500 });
    await expect.poll(contextBesideSend).toBe(true);
    await expect.poll(panelFillsComposer).toBe(true);
    const composer = page.getByRole("textbox", { name: "Message omp" });
    await expect(composer).toBeVisible();
    await expect
      .poll(async () => {
        const box = await composer.boundingBox();
        return box ? box.y + box.height <= 500 : false;
      })
      .toBe(true);
    await expect
      .poll(() =>
        page
          .locator(".compose-context")
          .evaluate((element) => element.scrollHeight > element.clientHeight),
      )
      .toBe(true);
    await contextButton.click();
    await expect(contextDialog).toBeVisible();
    await expect
      .poll(() =>
        page.evaluate(
          () =>
            document.documentElement.scrollWidth ===
              document.documentElement.clientWidth &&
            document.body.scrollWidth === document.body.clientWidth,
        ),
      )
      .toBe(true);
    const mobileDialog = await contextDialog.boundingBox();
    expect(mobileDialog).not.toBeNull();
    expect(mobileDialog?.x).toBeGreaterThanOrEqual(0);
    expect(
      (mobileDialog?.x ?? 0) + (mobileDialog?.width ?? 0),
    ).toBeLessThanOrEqual(390);
  } finally {
    await runtime.close();
  }
});

test("sends with Enter and inserts a newline with Shift+Enter", async ({
  page,
}) => {
  const runtime = await createRuntime({
    fixtureAgent: true,
    fixtureToolDelayMs: 1_500,
  });
  try {
    await page.goto(runtime.url);
    await expect(page.locator(".session-status")).toHaveText("Ready");
    const composer = page.getByRole("textbox", { name: "Message omp" });
    await composer.fill("first via enter");
    await page.keyboard.press("Enter");
    await expect(
      page.getByLabel("Your message", { exact: true }),
    ).toContainText("first via enter");
    // Wait for the first turn to actually start and finish. The initial
    // "Ready" label predates the prompt and would otherwise race the second
    // submission into the steering path.
    await expect(page.locator(".session-status")).toHaveText("Running");
    await expect(page.locator(".session-status")).toHaveText("Ready");
    await composer.fill("second line one");
    await page.keyboard.press("Shift+Enter");
    await expect(composer).toHaveValue("second line one\n");
    await page.keyboard.press("Enter");
    await expect(page.getByLabel("Your message", { exact: true })).toHaveCount(
      2,
    );
    await expect(
      page.getByLabel("Your message", { exact: true }).nth(1),
    ).toContainText("second line one");
  } finally {
    await runtime.close();
  }
});

test("attaches files dropped anywhere in the conversation", async ({
  page,
}) => {
  const runtime = await createRuntime();
  try {
    await page.goto(runtime.url);
    const conversation = page.locator("#conversation");
    const overlay = page.getByText("Drop files to attach");
    await conversation.evaluate((node) => {
      const transfer = new DataTransfer();
      transfer.setData("text/plain", "not a file");
      node.dispatchEvent(
        new DragEvent("dragenter", {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
    });
    await expect(overlay).toBeHidden();
    await conversation.evaluate((node) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["dropped attachment"], "dropped.txt", {
          type: "text/plain",
        }),
      );
      for (const type of ["dragenter", "dragover"]) {
        node.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: transfer,
          }),
        );
      }
    });
    await expect(overlay).toBeVisible();
    await page.locator("#conversation .conversation-ready").evaluate((node) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["dropped attachment"], "dropped.txt", {
          type: "text/plain",
        }),
      );
      node.dispatchEvent(
        new DragEvent("drop", {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
        }),
      );
    });
    await expect(
      page.getByRole("list", { name: "Files to send" }),
    ).toContainText("dropped.txt");
    await expect(overlay).toBeHidden();
    await page.setViewportSize({ width: 390, height: 780 });
    await conversation.evaluate((node) => {
      const transfer = new DataTransfer();
      transfer.items.add(
        new File(["mobile"], "mobile.txt", { type: "text/plain" }),
      );
      for (const type of ["dragenter", "dragover"]) {
        node.dispatchEvent(
          new DragEvent(type, {
            bubbles: true,
            cancelable: true,
            dataTransfer: transfer,
          }),
        );
      }
    });
    await expect(overlay).toBeVisible();
    await conversation.evaluate((node) => {
      node.dispatchEvent(
        new DragEvent("dragleave", {
          bubbles: true,
          relatedTarget: document.body,
        }),
      );
    });
    await expect(overlay).toBeHidden();
  } finally {
    await runtime.close();
  }
});
