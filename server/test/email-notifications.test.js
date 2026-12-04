import net from "node:net";
import { SMTPServer } from "smtp-server";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { buildEmail, sendEmail } from "../lib/notifications.js";

// Covers email delivery (docs/notifications.md, SPOOL-44). Tests send to a real
// local SMTP server (smtp-server) that accepts or rejects each message the way
// the test says. Retry timing is shared with webhooks and covered in
// notifications.test.js.

const FAST = { retryDelaysMs: [30, 60, 120], attemptTimeoutMs: 300 };
const PASSWORD = "S3cretMailPass";

const JOB_FAILED = {
  type: "job.failed",
  occurredAt: "2026-12-03T15:00:00.000Z",
  job: { id: "PAYROLL-JOB00042", jobId: "JOB00042", name: "PAYROLL", owner: "SHARIB", status: "OUTPUT", returnCode: "CC 0008" },
};

const openServers = [];
afterAll(() => Promise.all(openServers.map((server) => new Promise((resolve) => server.close(resolve)))));

let logSpy;
afterEach(() => {
  logSpy?.mockRestore();
  logSpy = undefined;
});

function captureLogs() {
  logSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  return () => logSpy.mock.calls.map((args) => args.join(" "));
}

// replies: one entry per message, in order; the last one repeats.
// "ok" accepts it; a number rejects it with that SMTP code.
async function startMailServer(replies = ["ok"]) {
  const received = [];
  const logins = [];
  let tries = 0;
  const server = new SMTPServer({
    disabledCommands: ["STARTTLS"],
    authOptional: true,
    logger: false,
    onAuth(auth, _session, callback) {
      logins.push({ username: auth.username, password: auth.password });
      if (auth.password !== PASSWORD) return callback(new Error("Invalid username or password"));
      callback(null, { user: auth.username });
    },
    onData(stream, session, callback) {
      let raw = "";
      stream.on("data", (chunk) => (raw += chunk));
      stream.on("end", () => {
        tries += 1;
        const reply = replies[Math.min(tries - 1, replies.length - 1)];
        if (reply !== "ok") {
          const err = new Error(`Try again later (${reply})`);
          err.responseCode = reply;
          return callback(err);
        }
        received.push({ from: session.envelope.mailFrom.address, to: session.envelope.rcptTo.map((r) => r.address), raw });
        callback();
      });
    },
  });
  openServers.push(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.server.address().port;
  return { port, received, logins, tries: () => tries };
}

const smtpUrlFor = (port, user = "") => (user ? `smtp://${encodeURIComponent(user)}:${PASSWORD}@127.0.0.1:${port}` : `smtp://127.0.0.1:${port}`);

describe("delivery", () => {
  it("sends one readable plain-text email straight away", async () => {
    const mail = await startMailServer();
    const started = Date.now();
    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(mail.port) });

    expect(result).toEqual({ status: "delivered", attempts: 1, lastError: null });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(mail.received).toHaveLength(1);
    const [email] = mail.received;
    expect(email.to).toEqual(["ops@example.test"]);
    expect(email.from).toBe("spoolify@localhost");
    expect(email.raw).toContain("Subject: Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)");
    expect(email.raw).toContain("Content-Type: text/plain");
    for (const line of ["Job failed: PAYROLL", "Job:          PAYROLL (JOB00042)", "Return code:  CC 0008", "Sent by Spoolify."]) {
      expect(email.raw).toContain(line);
    }
  });

  it("logs in with the SMTP_URL user and sends from that address", async () => {
    const mail = await startMailServer();
    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(mail.port, "alerts@example.test") });

    expect(result.status).toBe("delivered");
    expect(mail.logins).toEqual([{ username: "alerts@example.test", password: PASSWORD }]);
    expect(mail.received[0].from).toBe("alerts@example.test");
  });

  it("uses SMTP_FROM when it is set", async () => {
    const mail = await startMailServer();
    await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(mail.port), from: "Spoolify <noreply@example.test>" });
    expect(mail.received[0].from).toBe("noreply@example.test");
  });

  it("reads SMTP_URL and SMTP_FROM from the environment by default", async () => {
    const mail = await startMailServer();
    vi.stubEnv("SMTP_URL", smtpUrlFor(mail.port));
    vi.stubEnv("SMTP_FROM", "env-from@example.test");
    try {
      expect((await sendEmail("ops@example.test", JOB_FAILED, FAST)).status).toBe("delivered");
      expect(mail.received[0].from).toBe("env-from@example.test");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("failure after retries", () => {
  it("retries a temporary rejection and reports the attempt that worked", async () => {
    const getLogs = captureLogs();
    const mail = await startMailServer([451, 451, "ok"]);
    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(mail.port), targetId: "nt_552" });

    expect(result).toEqual({ status: "delivered", attempts: 3, lastError: null });
    expect(mail.received).toHaveLength(1);
    expect(getLogs()).toHaveLength(2);
    expect(getLogs()[0]).toMatch(/^Notification job\.failed to nt_552: attempt 1 failed \(.*451.*\), retrying$/);
  });

  it("a server that always rejects gets 1 try + 3 retries, then is marked failed", async () => {
    const getLogs = captureLogs();
    const mail = await startMailServer([550]);
    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(mail.port) });

    expect(result).toMatchObject({ status: "failed", attempts: 4 });
    expect(result.lastError).toContain("550");
    expect(mail.tries()).toBe(4);
    expect(getLogs().at(-1)).toMatch(/^Notification job\.failed to email: failed after 4 attempts \(.*550.*\)$/);
  });

  it("a mail server that never answers times out each attempt, then is marked failed", async () => {
    captureLogs();
    const connections = [];
    const silent = net.createServer((socket) => connections.push(socket));
    openServers.push(silent);
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));

    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl: smtpUrlFor(silent.address().port) });
    connections.forEach((socket) => socket.destroy());

    expect(result).toMatchObject({ status: "failed", attempts: 4 });
    expect(result.lastError).toMatch(/greeting|timeout/i);
    expect(connections).toHaveLength(4);
  });
});

describe("email not set up", () => {
  it.each([[undefined], [""], ["   "]])("SMTP_URL=%j fails at once with a clear error, not a silent drop", async (smtpUrl) => {
    const getLogs = captureLogs();
    vi.stubEnv("SMTP_URL", smtpUrl);
    try {
      const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl });
      expect(result).toEqual({ status: "failed", attempts: 0, lastError: "email is not set up: set SMTP_URL in server/.env" });
      expect(getLogs()).toEqual(["Notification job.failed to email: not sent (email is not set up: set SMTP_URL in server/.env)"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each([["not a url"], ["https://mail.example.test"], ["smtp://"]])(
    "SMTP_URL=%j fails at once with a clear error",
    async (smtpUrl) => {
      const getLogs = captureLogs();
      const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl });
      expect(result).toEqual({
        status: "failed",
        attempts: 0,
        lastError: "SMTP_URL in server/.env is not an smtp:// or smtps:// URL",
      });
      expect(getLogs()).toHaveLength(1);
    },
  );
});

describe("secrets (NFR-06)", () => {
  it("never puts the SMTP password in a log line or the result", async () => {
    const getLogs = captureLogs();
    const mail = await startMailServer();
    const wrongPassword = "Wr0ngButStillSecret";
    const smtpUrl = `smtp://alerts%40example.test:${wrongPassword}@127.0.0.1:${mail.port}`;
    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl, retryDelaysMs: [10] });

    // The server refused the login both times, so the password was really sent and refused.
    expect(result).toMatchObject({ status: "failed", attempts: 2 });
    expect(mail.logins).toEqual([
      { username: "alerts@example.test", password: wrongPassword },
      { username: "alerts@example.test", password: wrongPassword },
    ]);
    const everything = [...getLogs(), JSON.stringify(result)].join("\n");
    expect(getLogs()).toHaveLength(2);
    expect(everything).not.toContain(wrongPassword);
  });

  it("removes the password if an error message happens to contain it", async () => {
    const getLogs = captureLogs();
    const silent = net.createServer((socket) => socket.end(`500 bad password ${PASSWORD}\r\n`));
    openServers.push(silent);
    await new Promise((resolve) => silent.listen(0, "127.0.0.1", resolve));
    const smtpUrl = `smtp://alerts%40example.test:${PASSWORD}@127.0.0.1:${silent.address().port}`;

    const result = await sendEmail("ops@example.test", JOB_FAILED, { ...FAST, smtpUrl, retryDelaysMs: [] });
    expect(result.status).toBe("failed");
    expect(result.lastError).toContain("<secret>");
    expect([...getLogs(), result.lastError].join("\n")).not.toContain(PASSWORD);
  });
});

describe("email text", () => {
  it("lists the job's details one per line", () => {
    expect(buildEmail(JOB_FAILED)).toEqual({
      subject: "Spoolify: Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
      text: [
        "Job failed: PAYROLL (JOB00042, owner SHARIB, CC 0008)",
        "",
        "Job:          PAYROLL (JOB00042)",
        "Owner:        SHARIB",
        "Status:       OUTPUT",
        "Return code:  CC 0008",
        "When:         2026-12-03T15:00:00.000Z",
        "",
        "Sent by Spoolify.",
      ].join("\n"),
    });
  });

  it("leaves out missing details", () => {
    expect(buildEmail({ type: "chain.failed", chain: { name: "NIGHTLY" } })).toEqual({
      subject: "Spoolify: Chain failed: NIGHTLY",
      text: "Chain failed: NIGHTLY\n\nChain:        NIGHTLY\n\nSent by Spoolify.",
    });
    expect(buildEmail({ type: "schedule.failed", schedule: { name: "Daily backup" }, occurredAt: "2026-12-03T15:00:00.000Z" }).text).toBe(
      "Schedule failed: Daily backup\n\nSchedule:     Daily backup\nWhen:         2026-12-03T15:00:00.000Z\n\nSent by Spoolify.",
    );
  });
});
