export function reflectionDateKey(timeZone?: string) {
  const date = { year: 'numeric', month: '2-digit', day: '2-digit' } as const;
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat('sv-SE', { ...date, timeZone: timeZone || 'UTC' });
  } catch {
    formatter = new Intl.DateTimeFormat('sv-SE', { ...date, timeZone: 'UTC' });
  }
  return (at: number) => formatter.format(at);
}
