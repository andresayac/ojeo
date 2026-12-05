import { t, type MessageKey } from './i18n';

/**
 * Notices the assistant sends while it answers (it stopped, the conversation got
 * long, another model answered…), by the server's code. The interface has its own
 * text for each, in every language; a notice it does not know yet (from a newer
 * server) shows as the server wrote it. The chat and the creation wizard both use it.
 */
const NOTICES = new Set(['refusal', 'limit', 'max_steps', 'truncated', 'stopped', 'fallback', 'budget', 'model_changed', 'long_conversation', 'compacted', 'context_full']);

/** A notice of the assistant in the interface language, when there is a text for its code. */
export function noticeText(code: string, message: string): string {
  return NOTICES.has(code) ? t(`chat.notice.${code}` as MessageKey) : message;
}
