// Fake jobs in the same shape we expect GET /api/jobs to return,
// per docs/api.md. Swap this out once the real endpoint exists.
export const mockJobs = [
  { id: "JOB00001", name: "HELLOJOB", owner: "SHARIB", status: "OUTPUT", returnCode: "CC 0000" },
  { id: "JOB00002", name: "PAYROLL", owner: "ALEX", status: "ACTIVE", returnCode: null },
  { id: "JOB00003", name: "BADJCL", owner: "JORDAN", status: "OUTPUT", returnCode: "CC 0012" },
  { id: "JOB00004", name: "EODTOTALS", owner: "SHARIB", status: "INPUT", returnCode: null },
];
