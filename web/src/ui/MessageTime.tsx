import { useI18n } from "../lib/i18n";
import { formatMessageFullTime, formatMessageTime } from "../lib/messageTime";

export function MessageTime({
  iso,
  className,
}: {
  iso: string;
  className?: string;
}) {
  const { resolvedLocale } = useI18n();
  const timeText = formatMessageTime(iso, new Date(), resolvedLocale);
  if (!timeText) return null;
  const fullTime = formatMessageFullTime(iso, resolvedLocale);
  return (
    <time className={className} dateTime={iso} title={fullTime || undefined}>
      {timeText}
    </time>
  );
}
