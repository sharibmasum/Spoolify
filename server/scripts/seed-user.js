import bcrypt from "bcryptjs";
import { createInterface } from "node:readline";
import { normalizeUsername } from "../lib/auth.js";
import { saveUser } from "../lib/db.js";

// Creates a login user, or resets an existing user's password.
//
// Usage: npm run seed-user -- <username>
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

const username = normalizeUsername(process.argv[2]);
if (!username) {
  console.error(
    "Usage: npm run seed-user -- <username>\n" +
      "Usernames are 1-8 characters: a letter, @, # or $, then letters, digits, @, # or $."
  );
  process.exit(1);
}

const password = await askPassword(`Password for ${username}: `);
if (password.length < MIN_PASSWORD_LENGTH) {
  console.error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);
  process.exit(1);
}

const created = saveUser(username, bcrypt.hashSync(password, 10));
console.log(created ? `Created user ${username}.` : `Updated the password for ${username}.`);
