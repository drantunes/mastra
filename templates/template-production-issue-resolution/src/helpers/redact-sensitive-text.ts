/** Scrub the entire input before taking any excerpt. */
export function redactSensitiveText(value: string, onTruncate?: () => void): string {
  value = value.replace(/\bpostgres(?:ql)?:\/\/[^\s]+/gi, '[redacted]');
  // Credential text can be quoted, escaped, nested or truncated. Keep the
  // symptom prefix and discard the remainder of a credential assignment rather
  // than risk retaining a suffix after a misleading quote or delimiter.
  const assignment =
    /\b(?:password|passwd|pwd|secret|token|auth[ _-]?token|access[ _-]?token|refresh[ _-]?token|api[ _-]?key|authorization|client[ _-]?secret|private[ _-]?key|credentials?|cookie|set[ _-]?cookie)\b[\\"']*\s*[:=]/i.exec(
      value,
    );
  if (assignment) {
    let start = assignment.index;
    while (start > 0 && /[\\"']/.test(value[start - 1]!)) start--;
    onTruncate?.();
    value = value.slice(0, start) + '[redacted]';
  }
  return (
    value
      .replace(/-----BEGIN[^\n]*PRIVATE KEY-----[\s\S]*?(?:(-----END[^\n]*PRIVATE KEY-----)|$)/gi, (_match, end) => {
        if (!end) onTruncate?.();
        return '[redacted]';
      })
      // Ordinary phrases such as "basic validation" are not credentials.
      .replace(/\bBasic[ \t]+([A-Za-z0-9+/_-]+=*)/gi, (match, encoded: string) =>
        Buffer.from(encoded, 'base64').includes(0x3a) ? '[redacted]' : match,
      )
      .replace(/\bBearer\s+[-A-Za-z0-9._~+/]+=*/gi, '[redacted]')
      .replace(/\bsk-[-A-Za-z0-9_.]+/gi, '[redacted]')
      .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '[redacted-email]')
      .replace(/https?:\/\/[^\s]+/gi, '[provider-link]')
  );
}

export function redact(value: string): string {
  return redactSensitiveText(value).slice(0, 2000);
}
