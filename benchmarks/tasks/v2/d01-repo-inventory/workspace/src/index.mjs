import { fetchWithRetry } from "./http/retry.mjs";
import { dailyReport } from "./reports/daily.mjs";
import { weeklyReport } from "./reports/weekly.mjs";

export async function main(kind) {
  const data = await fetchWithRetry("/metrics");
  return kind === "weekly" ? weeklyReport(data) : dailyReport(data);
}
