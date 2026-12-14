import { signalSchema, type Signal } from '../core/contracts/signal-contracts.ts';
import { redact } from './redact-sensitive-text.ts';

export function safeSignal(signal: Signal): Signal {
  return signalSchema.parse({ ...signal, summary: redact(signal.summary) });
}
