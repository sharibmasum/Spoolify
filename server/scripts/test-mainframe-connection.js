import "dotenv/config";
import https from "node:https";

// Tests credentials/host against z/OSMF's /zosmf/info endpoint, which requires
// auth but no other permissions - so a 200 here confirms the profile id,
// password, and host/port are all correct before anything else is built on top.
//
// Usage:
//   node test-mainframe-connection.js
//   node test-mainframe-connection.js --host myhost.example.com --port 443 --user ABC123 --password secret
//
// Values fall back to server/.env (MAINFRAME_HOST, MAINFRAME_PORT, MAINFRAME_USER,
// MAINFRAME_PASSWORD) when a flag isn't passed. Never pass --password on a shared
// machine or put it in shell history - prefer .env.

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--")) {
      args[arg.slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return args;
}

const args = parseArgs(process.argv.slice(2));

const host = args.host || process.env.MAINFRAME_HOST;
const port = args.port || process.env.MAINFRAME_PORT || "443";
const user = args.user || process.env.MAINFRAME_USER;
const password = args.password || process.env.MAINFRAME_PASSWORD;
const rejectUnauthorized =
  (args["reject-unauthorized"] || process.env.MAINFRAME_REJECT_UNAUTHORIZED || "true") !== "false";

if (!host || !user || !password) {
  console.error(
    "Missing required value(s). Provide --host --user --password (or MAINFRAME_HOST / " +
      "MAINFRAME_USER / MAINFRAME_PASSWORD in server/.env)."
  );
  process.exit(1);
}

const auth = Buffer.from(`${user}:${password}`).toString("base64");

console.log(`Checking z/OSMF at https://${host}:${port}/zosmf/info as ${user}...`);

function checkConnection() {
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: host,
        port,
        path: "/zosmf/info",
        method: "GET",
        rejectUnauthorized,
        headers: { Authorization: `Basic ${auth}` },
      },
      (res) => {
        let body = "";
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => resolve({ statusCode: res.statusCode, body }));
      }
    );
    req.on("error", reject);
    req.end();
  });
}

try {
  const { statusCode, body } = await checkConnection();

  if (statusCode === 200) {
    const info = JSON.parse(body);
    console.log(`Connected (HTTP ${statusCode}).`);
    console.log(`  z/OSMF version: ${info.zosmf_version}`);
    console.log(`  system:         ${info.zosmf_saf_realm || info.zosmf_full_version || "n/a"}`);
    process.exit(0);
  }

  if (statusCode === 401) {
    console.error(`Authentication failed (HTTP 401): wrong profile id or password for ${user}.`);
  } else {
    console.error(`Unexpected response (HTTP ${statusCode}): ${body}`);
  }
  process.exit(1);
} catch (err) {
  console.error(`Could not reach ${host}:${port} - ${err.message}`);
  console.error("Check the host/port, VPN connection, and that z/OSMF is enabled on that LPAR.");
  process.exit(1);
}
