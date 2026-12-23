/** The push notification of one alert, in the plugin's language, and the message to a manager. */
import type { Criterion } from './detect';

export type Message = { title: string; body: string };
type Reason = { criterion: Criterion; value: number; threshold: number };

const tokens = (n: number) => (n >= 1000 ? Math.round(n / 1000) : n);
const TEXT = {
  en: {
    name: { duration: 'Long turn', context: 'Large context' },
    join: ' and ',
    line: {
      duration: (r: Reason) => `Turn has run ${r.value} min (limit ${r.threshold}).`,
      context: (r: Reason) => `Context ${tokens(r.value)}${r.value >= 1000 ? 'k' : ''} tokens (limit ${tokens(r.threshold)}${r.threshold >= 1000 ? 'k' : ''}).`,
    },
  },
  ru: {
    name: { duration: 'Долгий ход', context: 'Большой контекст' },
    join: ' и ',
    line: {
      duration: (r: Reason) => `Ход идёт ${r.value} мин (порог ${r.threshold}).`,
      context: (r: Reason) => `Контекст ${tokens(r.value)}${r.value >= 1000 ? ' тыс.' : ''} токенов (порог ${tokens(r.threshold)}${r.threshold >= 1000 ? ' тыс.' : ''}).`,
    },
  },
};

/** Cut to the lengths the push channels keep, so the journal stores what was shown. */
export function compose(language: string, threadTitle: string, reasons: Reason[]): Message {
  const t = language === 'ru' ? TEXT.ru : TEXT.en;
  const names = reasons.map((r, i) => (i ? t.name[r.criterion].toLowerCase() : t.name[r.criterion])).join(t.join);
  return {
    title: `${names}: ${threadTitle.replace(/\s+/g, ' ')}`.slice(0, 80),
    body: reasons.map(r => t.line[r.criterion](r)).join(' ').slice(0, 180),
  };
}

/** In English, as all messages between sessions; a session message is not cut. */
export function composeForManager(threadId: string, threadTitle: string, reasons: Reason[]): Message {
  return {
    title: `[tokenomos] Long session: ${threadTitle.replace(/\s+/g, ' ')}`,
    body: [`@thread:${threadId}`, ...reasons.map(r => TEXT.en.line[r.criterion](r))].join('\n'),
  };
}
