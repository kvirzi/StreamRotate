// pg_cron schedules in UTC. US Eastern is UTC-5 (EST) or UTC-4 (EDT), so each
// daily job is scheduled at BOTH candidate UTC hours and the function runs
// only when it is actually the target hour in America/New_York. This keeps
// "3am / 9am Eastern" correct across daylight-saving changes.
export function easternHour(now = new Date()): number {
  const h = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: 'numeric', hourCycle: 'h23' }).format(now);
  return Number(h);
}
