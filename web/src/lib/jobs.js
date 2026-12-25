const jesNumber = (job) => Number(/\d+$/.exec(job.jobId)?.[0] ?? 0);

// Newest first, by JES job number: jobs carry no submit time, and the servers list them
// in different orders (SPOOL-71). JES starts its numbers again once they run out, so
// around that point older jobs can sort first.
export function newestFirst(jobs) {
  return [...jobs].sort((a, b) => jesNumber(b) - jesNumber(a));
}
