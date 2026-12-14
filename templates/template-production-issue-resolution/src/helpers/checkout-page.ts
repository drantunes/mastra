import { createHash } from 'node:crypto';
import { redactSensitiveText } from './redact-sensitive-text.ts';

function textPage(source: string, safe: string, offset: number, contentId?: string) {
  if (!Number.isSafeInteger(offset) || offset < 0 || offset > safe.length) throw new Error('Invalid read offset');
  // Keep the serialized response below the sandbox's 4096-byte stdout cap,
  // including escaped control characters and multibyte UTF-8.
  let end = offset;
  let bytes = 0;
  for (const character of safe.slice(offset)) {
    bytes += Buffer.byteLength(JSON.stringify(character)) - 2;
    if (bytes > 3500 || end + character.length - offset > 2000) break;
    end += character.length;
  }
  return {
    result: safe.slice(offset, end),
    nextOffset: end < safe.length ? end : null,
    redacted: safe !== source,
    ...(end < safe.length && contentId ? { contentId } : {}),
  };
}

function patchContentId(safe: string, incomplete: boolean) {
  return createHash('sha256')
    .update(incomplete ? '1' : '0')
    .update(safe)
    .digest('hex');
}

/** Redact before paging so a page boundary cannot expose part of a credential. */
export function checkoutPage(source: string, offset: number, expectedContentId?: string, fileContentId?: string) {
  let incomplete = false;
  const safe = redactSensitiveText(source, () => {
    incomplete = true;
  });
  const contentId = fileContentId ?? patchContentId(safe, incomplete);
  if (offset > 0 && contentId !== expectedContentId) return { unavailable: 'changed' } as const;
  return {
    ...textPage(source, safe, offset, contentId),
    ...(fileContentId ? { contentId: fileContentId } : {}),
    ...(incomplete ? { incomplete: true } : {}),
  };
}
