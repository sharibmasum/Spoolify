import "dotenv/config"; // for DATABASE_URL
import bcrypt from "bcryptjs";
import { createInterface } from "node:readline";
import { ROLES, normalizeUsername } from "../lib/auth.js";
import { getOrganization, saveUser } from "../lib/db.js";

// Creates a login user, or resets an existing user's password.
//
// Usage: npm run seed-user -- <username> [--org <orgId>] [--role viewer|operator|admin]
//                                       [--platform-admin | --no-platform-admin]
//
// --org moves the user into that organization (and makes them a member); a new
// user without it joins the default one. --role sets their role in the
// organization they end up in; a new member without it is an operator
// (docs/auth.md). --platform-admin lets the user create organizations and
// register environments anywhere (docs/environments.md). Without these flags, an
// existing user's organization, roles and admin flag stay as they are.
//
// The password is prompted for and not echoed, so it never ends up in shell
// history. Piped input also works: echo <password> | npm run seed-user -- <username>

const MIN_PASSWORD_LENGTH = 8;

function askPassword(question) {
  return new Promise((resolve) => {
    const terminal = Boolean(process.stdin.isTTY);
    const rl = createInterface({ input: process.stdin, output: process.stdout, terminal });
    let muted = false;
    // Show the prompt, then hide what's typed.
    rl._writeToOutput = (text) => {
      if (!muted) rl.output.write(text);
    };
    rl.question(question, (answer) => {
      rl.close();
      if (terminal) process.stdout.write("\n");
      resolve(answer);
    });
    muted = true;
  });
}

const USAGE =
  "Usage: npm run seed-user -- <username> [--org <orgId>] [--role viewer|operator|admin]\n" +
  "                                       [--platform-admin | --no-platform-admin]\n" +
  "Usernames are 1-8 characters: a letter, @, # or $, then letters, digits, @, # or $.";

function parseArgs(args) {
  const options = { orgId: null, platformAdmin: null, role: null };
  const rest = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--org" && args[i + 1]) options.orgId = args[++i];
    else if (args[i] === "--role" && ROLES.includes(args[i + 1])) options.role = args[++i];
    else if (args[i] === "--platform-admin") options.platformAdmin = true;
    else if (args[i] === "--no-platform-admin") options.platformAdmin = false;
    else rest.push(args[i]);
  }
  return rest.length === 1 ? { username: normalizeUsername(rest[0]), options } : { username: null, options };
}

const { username, options } = parseArgs(process.argv.slice(2));
if (!username) {
  console.error(USAGE);
  process.exit(1);
}
if (options.orgId !== null && !(await getOrganization(options.orgId))) {
  console.error(`No organization with id ${options.orgId}.`);
  process.exit(1);
}

const password = await askPassword(`Password for ${username}: `);
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  process.exit(1);
}

const created = await saveUser(username, bcrypt.hashSync(password, 10), options);
console.log(created ? `Created user ${username}.` : `Updated the password for ${username}.`);
