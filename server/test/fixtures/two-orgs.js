import bcrypt from "bcryptjs";
import { insertEnvironment, insertOrganization, saveUser } from "../../lib/db.js";
import { encryptCredentials } from "../../lib/environments.js";

// Two organizations sharing one deployment (SPOOL-41): each has one environment on
// its own mainframe host, and an admin, an operator and a viewer.
// Needs SPOOLIFY_SECRET_KEY, since environment credentials are encrypted.

export const PASSWORD = "two-orgs-pass-123";

const org = (letter) => ({
  id: `org_${letter}`,
  environmentId: `env_${letter}1`,
  host: `${letter}.zosmf.test`,
  admin: `ADM${letter.toUpperCase()}`,
  operator: `OPER${letter.toUpperCase()}`,
  viewer: `VIEW${letter.toUpperCase()}`,
});
export const ORG_A = org("a");
export const ORG_B = org("b");

export async function seedTwoOrgs() {
  const hash = bcrypt.hashSync(PASSWORD, 4);
  for (const { id, environmentId, host, ...users } of [ORG_A, ORG_B]) {
    await insertOrganization({ id, name: id });
    await insertEnvironment({
      id: environmentId,
      orgId: id,
      name: "main",
      zosmfBaseUrl: `https://${host}`,
      credentials: encryptCredentials(environmentId, { username: "Z1", password: "secret" }),
      status: "healthy",
      checkedAt: new Date().toISOString(),
    });
    for (const role of ["admin", "operator", "viewer"]) await saveUser(users[role], hash, { orgId: id, role });
  }
}
