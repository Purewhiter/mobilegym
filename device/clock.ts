/** Format an injected epoch at a fixed device offset, independently of the server's timezone. */
const utcMinute = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
});

export function localMinute(epochMs: number, offsetMinutes: number): string {
  return utcMinute.format(epochMs + offsetMinutes * 60_000).replace(' ', 'T');
}
