import { expect, test } from "@playwright/test";

const loginHeading = "Log in to Spoolify";

async function login(page) {
  await page.getByLabel("Username").fill("SMOKE");
  await page.getByLabel("Password").fill("mock-only");
  await page.getByRole("button", { name: "Log in", exact: true }).click();
  await expect(page.getByRole("heading", { name: "Jobs", exact: true })).toBeVisible();
}

function jcl(name) {
  return `//${name} JOB (ACCT),'SMOKE TEST'\n//STEP1 EXEC PGM=IEFBR14`;
}

test("login gates the dashboard and logout restores the gate", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: loginHeading })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);

  await login(page);
  await page.reload();
  await expect(page.getByRole("heading", { name: "Jobs", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Log out" }).click();
  await expect(page.getByRole("heading", { name: loginHeading })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("submitted JCL advances through the live job list", async ({ page }) => {
  await page.goto("/");

  const stream = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/stream" &&
    response.headers()["content-type"]?.includes("text/event-stream")
  );

  await login(page);
  await stream;
  await expect(page.getByText("Job ID", { exact: true })).toBeVisible();

  const snapshots = [];
  page.on("request", (request) => {
    if (request.method() === "GET" && new URL(request.url()).pathname === "/api/jobs") {
      snapshots.push(request.url());
    }
  });

  await page.getByRole("textbox", { name: "JCL", exact: true }).fill(jcl("SMKJOB"));
  await page.getByRole("button", { name: "Submit", exact: true }).click();

  const job = page.getByRole("button", { name: /^View output for SMKJOB / });
  for (const status of ["INPUT", "ACTIVE", "OUTPUT · CC 0000"]) {
    await expect(job.getByText(status, { exact: true })).toBeVisible();
  }

  expect(snapshots).toEqual([]);
});

test("two-step chain advances in order and succeeds", async ({ page }) => {
  await page.goto("/");
  await login(page);
  await page.getByRole("link", { name: "Chains", exact: true }).click();
  await expect(page.getByText("No chains yet. Build one above.")).toBeVisible();

  await page.getByRole("button", { name: "Add step", exact: true }).click();

  const editors = page.getByRole("textbox", { name: "JCL", exact: true });
  await editors.nth(0).fill(jcl("SMKONE"));
  await editors.nth(1).fill(jcl("SMKTWO"));
  await page.getByRole("button", { name: "Run chain (2 steps)", exact: true }).click();

  const chain = page.getByRole("region", { name: /^Chain started / })
    .filter({ hasText: "SMKONE" });

  await expect(chain.getByLabel("Step 2, SMKTWO: Waiting", { exact: true })).toBeVisible();
  await expect(chain.getByRole("button", { name: /^Step 1, SMKONE: CC 0000/ })).toBeVisible();
  await expect(chain.getByRole("button", { name: /^Step 2, SMKTWO: CC 0000/ })).toBeVisible();
  await expect(chain.getByText("Succeeded", { exact: true })).toBeVisible();
});


test("a cron schedule is created and appears in the schedule list", async ({ page }) => {
  await page.goto("/");
  await login(page);
  await page.getByRole("link", { name: "Schedules", exact: true }).click();
  await expect(page.getByText("No schedules yet. Create one above.")).toBeVisible();

  const name = "Smoke test schedule";
  const cron = "0 12 * * *";

  await page.getByRole("textbox", { name: "JCL", exact: true }).fill(jcl("SMKSCHED"));
  await page.getByLabel("Name (optional)").fill(name);
  await page.getByText("Repeat on a schedule", { exact: true }).click();
  await page.getByLabel("Cron expression").fill(cron);
  await page.getByRole("button", { name: "Create schedule", exact: true }).click();

  await expect(page.getByRole("button", { name: `Show details for ${name}` })).toBeVisible();
  await expect(page.getByText(cron, { exact: true })).toBeVisible();
});