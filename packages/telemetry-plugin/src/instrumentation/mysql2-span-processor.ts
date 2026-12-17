import type { Span, SpanProcessor } from '@opentelemetry/sdk-trace';

const MYSQL2_SCOPE = '@opentelemetry/instrumentation-mysql2';

/** Reduces mysql2 span names to a SQL verb and masks driver errors before export. */
export function mysql2SpanProcessor(
  config: Readonly<Record<string, unknown>> | undefined,
): SpanProcessor {
  const masking = config?.['maskStatement'] !== false;
  return {
    onStart(span: Span): void {
      if (span.instrumentationScope.name !== MYSQL2_SCOPE) return;
      // The driver can include SQL in its initial name when the verb is followed
      // by a line break. An indented statement can instead start with an empty name.
      const statement = span.name || span.attributes['db.query.text'];
      const word =
        typeof statement === 'string' ? /^\s*([a-z]+)\b/i.exec(statement)?.[1] : undefined;
      span.updateName(word?.toUpperCase() ?? 'mysql');
    },
    onEnding(span: Span): void {
      const { code, message } = span.status;
      if (
        span.instrumentationScope.name !== MYSQL2_SCOPE ||
        code !== 2 ||
        message === undefined ||
        !masking
      ) {
        return;
      }
      // A driver error can quote an entire SQL fragment with unescaped nested quotes.
      const quote = message.search(/['"`]/);
      if (quote !== -1) span.setStatus({ code, message: `${message.slice(0, quote)}?` });
    },
    onEnd(): void {},
    forceFlush: () => Promise.resolve(),
    shutdown: () => Promise.resolve(),
  };
}
