// Fake jobs in the same shape we expect GET /api/jobs to return,
// per docs/api.md. Swap this out once the real endpoint exists.
export const mockJobs = [
  { id: "JOB00001", name: "HELLOJOB", owner: "SHARIB", status: "OUTPUT", returnCode: "CC 0000" },
  { id: "JOB00002", name: "PAYROLL", owner: "ALEX", status: "ACTIVE", returnCode: null },
  { id: "JOB00003", name: "BADJCL", owner: "JORDAN", status: "OUTPUT", returnCode: "CC 0012" },
  { id: "JOB00004", name: "EODTOTALS", owner: "SHARIB", status: "INPUT", returnCode: null },
  { id: "JOB00005", name: "BACKUP01", owner: "PRIYA", status: "OUTPUT", returnCode: "CC 0000" },
  { id: "JOB00006", name: "LEDGERUPD", owner: "ALEX", status: "OUTPUT", returnCode: "CC 0004" },
  { id: "JOB00007", name: "INVPURGE", owner: "MORGAN", status: "ACTIVE", returnCode: null },
  { id: "JOB00008", name: "TAPEDUMP", owner: "JORDAN", status: "OUTPUT", returnCode: "CC 0016" },
  { id: "JOB00009", name: "CUSTEXTR", owner: "PRIYA", status: "INPUT", returnCode: null },
  { id: "JOB00010", name: "AUDITLOG", owner: "SHARIB", status: "OUTPUT", returnCode: "CC 0000" },
  { id: "JOB00011", name: "SORTBIG", owner: "MORGAN", status: "OUTPUT", returnCode: "CC 0008" },
  { id: "JOB00012", name: "FXRATES", owner: "ALEX", status: "ACTIVE", returnCode: null },
  { id: "JOB00013", name: "STMTPRNT", owner: "JORDAN", status: "INPUT", returnCode: null },
  { id: "JOB00014", name: "ARCHIVE99", owner: "PRIYA", status: "OUTPUT", returnCode: "CC 0000" },
  { id: "JOB00015", name: "COBOLCMP", owner: "MORGAN", status: "OUTPUT", returnCode: "ABEND S0C7" },
];
