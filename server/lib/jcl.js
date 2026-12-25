// The one check for a JOB statement (SPOOL-65), used wherever JCL is accepted: job
// submits on both servers, chains, schedules and AI-suggested fixes. So JCL that a
// chain or schedule accepts is never refused later, when its job is submitted.
//
// Uppercase only, because z/OS rejects lowercase JCL. It isn't uppercased for the
// user, since that would also change in-stream data. The name and JOB must be on the
// same line. web/src/components/ChainBuilder.jsx has the same rule.
const JOB_STATEMENT = /^\/\/([A-Z@#$][A-Z0-9@#$]{0,7})[ \t]+JOB(?:[ \t]|$)/m;

export const JOB_STATEMENT_ERROR =
  "jcl must be a string containing a valid JOB statement, in uppercase, with a job name of 1 to 8 characters";

// The job name, or null if jcl isn't a string with a valid JOB statement.
export function jobNameOf(jcl) {
  return typeof jcl === "string" ? (JOB_STATEMENT.exec(jcl)?.[1] ?? null) : null;
}
