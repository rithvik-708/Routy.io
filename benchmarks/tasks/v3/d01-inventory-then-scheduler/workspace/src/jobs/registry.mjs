const jobs = new Map();

export function registerJob(job) {
  jobs.set(job.id, job);
}

export function listJobs() {
  return [...jobs.values()];
}

export const clearJobs = () => jobs.clear();
