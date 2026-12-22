import { expect, test } from "@playwright/test";

/**
 * Browser smoke for the execution surface.
 *
 * It registers a throwaway account through the API (the browser context shares
 * its cookie jar), then verifies the two user-visible safety invariants:
 * mainnet is gated without an owner authorization, and the testnet ticket is
 * available. No wallet is involved and no order is created.
 */
test("mainnet gate and testnet ticket render without console errors", async ({
  page,
  context,
}) => {
  const apiUrl = process.env.E2E_API_URL ?? "http://127.0.0.1:8000";
  const email = `e2e-${Date.now()}@example.test`;
  const registration = await context.request.post(`${apiUrl}/api/v1/auth/register`, {
    data: {
      email,
      password: "E2e-password-2026!",
      display_name: "E2E Execution Audit",
    },
  });
  expect(registration.ok(), await registration.text()).toBeTruthy();

  const errors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(String(error)));

  await page.goto("/");
  await page.getByRole("tab", { name: "Trading", exact: true }).click();

  await expect(page.getByText("HYPERLIQUID TESTNET TICKET", { exact: true })).toBeVisible();
  await page.getByRole("button", { name: /MAINNET · REAL/ }).click();
  await expect(page.getByText("MAINNET NOT AUTHORIZED")).toBeVisible();
  await expect(page.getByText(/Admin Center → Mainnet authorization/)).toBeVisible();

  await page.getByRole("button", { name: /TESTNET · MOCK/ }).click();
  await expect(page.getByText("VERIFIED WALLET REQUIRED")).toBeVisible();

  expect(errors).toEqual([]);
});
