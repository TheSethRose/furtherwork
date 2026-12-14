const dateTimeFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "numeric",
  minute: "2-digit",
});

const dateFormat = new Intl.DateTimeFormat("en-US", {
  year: "numeric",
  month: "short",
  day: "numeric",
});

function formatWith(format: Intl.DateTimeFormat, value: string | Date): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : format.format(date);
}

/** "Dec 14, 2026, 8:33 AM". An unreadable value comes back unchanged. */
export function formatDateTime(value: string | Date): string {
  return formatWith(dateTimeFormat, value);
}

/** "Dec 14, 2026". An unreadable value comes back unchanged. */
export function formatDate(value: string | Date): string {
  return formatWith(dateFormat, value);
}

/** "1 link", "2 links". Pass `many` when adding an "s" is wrong. */
export function countOf(count: number, one: string, many = `${one}s`): string {
  return `${count} ${count === 1 ? one : many}`;
}
