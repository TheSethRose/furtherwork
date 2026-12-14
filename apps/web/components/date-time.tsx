import { formatDate, formatDateTime } from "../lib/format";

export function DateTime({
  value,
  dateOnly = false,
}: {
  value: string | Date;
  dateOnly?: boolean;
}) {
  const date = new Date(value);
  const text = dateOnly ? formatDate(value) : formatDateTime(value);
  if (Number.isNaN(date.getTime())) return <span>{text}</span>;
  // The server and the reader can be in different time zones.
  return (
    <time dateTime={date.toISOString()} suppressHydrationWarning>
      {text}
    </time>
  );
}
