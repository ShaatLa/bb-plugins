type AnswerChoices = { options: string[]; failure?: string };

const cyrillic = /[а-яё]/iu;
const optionSeparator = /\s+(?:или|or)\s+/iu;
const choicePrefix = /^(?:(?:choose|pick|use|выберите|использовать)\s*[:—-]?\s+|(?:which option|что выбрать)\s*:\s*|(?:would you prefer|do you prefer|(?:should|shall)\s+we(?:\s+use)?|вы предпочитаете|вы хотите)\s+)/iu;
const englishValue = /^(?:please\s+)?(?:(?:can|could|would|will)\s+you\s+)?(?:send|give|provide|share|paste|enter|type|write|tell|reply with|let me know)\s+(?:me\s+)?(?:(?:the|a|an|your|fresh|new|current|verification)\s+)*(?:code|link|url|number|name|text|value|reason|details|time|date|address|email|username)\b/i;
const russianValue = /^(?:пожалуйста[,\s]+)?(?:(?:можете|можно|можешь)\s+)?(?:сообщите|скажите|пришлите|укажите|введите|напишите|отправьте|сообщить|прислать|указать|ввести|написать|отправить)\s+(?:(?:мне|пожалуйста|свежий|текущий|новый)\s+)*(?:код|ссылк[ауи]|номер|имя|название|текст|значение|причину|детали|дату|время)(?:[\s,.!?]|$)/iu;
const reportBack = /(?:^|\s)(?:(?:let me know|tell me|report back|confirm)\s+(?:when|once|whether|if)\s+|(?:сообщите|напишите|скажите|подтвердите)[,\s]+(?:когда|как только)\s+)(.+)$/iu;
const completion = /\b(?:done|finish(?:es|ed)?|complete[ds]?|succeed(?:s|ed)?|fails?|failed|failure|error|confirm(?:s|ed)?|works?|worked|ready|signed in|logged in|submitted)\b|готов[оыа]?|закончи|выполн|получил|успеш|ошибк|подтверд|не уда|провер[ея]/iu;
const resultReport = /(?:^|\s)(?:report back$|отпишитесь$|report\s+(?:the\s+)?(?:result|outcome)|(?:let me know|tell me)\s+(?:the\s+)?(?:result|outcome)|(?:сообщите|напишите|скажите)\s+(?:результат|итог))(?=[\s.!?]|$)/iu;
const openEnglish = /\b(?:which|what|where|when|how|why|who|whose)\b/i;
const openRussian = /(?:^|[\s,])(?:како(?:й|е|го|му|м|ю)|какая|какую|каки(?:е|х|м|ми)|что|где|куда|когда|как|почему|зачем|сколько|кто|чей|чья)(?=[\s,.!?]|$)/iu;
const statusConfirmation = /^(?:confirm\s+(?:that|if|whether)|(?:tell me|let me know)\s+(?:if|whether))\b/i;
const indirectStatusQuestion = /^(?:can|could|would|will)\s+you\s+(?:confirm|tell me|let me know)\b/i;
const yesNoEnglish = /^(?:(?:can|could|may|should|shall|do|does|did|is|are|was|were|will|would|have|has)\s+\S|(?:proceed|continue|ready|ship it|approve|confirm|accept)$)/i;
const yesNoRussian = /^(?:(?:можем|можно|нужно|стоит|следует|будем|будете|вы готовы|вы согласны|ты готов|ты согласен)(?:\s|$)|[а-яё-]+(?:ть|ти|чь|ете|ите|аем|яем|уем|им|ем)(?:\s|$))|(?:^|\s)ли(?:\s|$)/iu;

function alternatives(phrase: string): string[] {
  const clean = phrase.replace(choicePrefix, '');
  const options = clean.split(optionSeparator).map(option => option.trim());
  if (options.length !== 2 || options[0]!.toLowerCase() === options[1]!.toLowerCase()) return [];
  // A compound question can contain "or" without offering two labels the user can send verbatim.
  if (options.some(option => {
    const first = option.split(/\s+/, 1)[0]!;
    return !first || option.length > 80 || option.split(/\s+/).length > 8 ||
      /[?!,;:()\[\]]/.test(option) || openEnglish.test(first) || openRussian.test(first) ||
      /^(?:(?:should|can|will|would|could|do|is|are)\s+(?:we|you|it|I)\b|(?:можем|можно|стоит|нужно)\s+|(?:not|нет)$)/iu.test(option);
  })) return [];
  return options;
}

/** Infer response buttons only when the final ask has a recognizable shape. */
export function defaultChoices(question: string): AnswerChoices {
  const sentences = question.trim().split(/(?<=[.!?])\s+|\n+/u).map(sentence => sentence.trim()).filter(Boolean);
  const questionSentences = sentences.filter(sentence => sentence.endsWith('?'));
  if (questionSentences.length > 1) return { options: [] };
  const last = questionSentences.length === 1 ? questionSentences[0]! : (sentences.at(-1) ?? '');
  const russian = cyrillic.test(last);
  const phrase = last.replace(/[.!?]$/u, '').trim().replace(/^(?:please|пожалуйста)[,\s]+/iu, '');
  const tail = phrase.replace(/^.*[:,]\s*/u, '').replace(/^(?:please|пожалуйста)[,\s]+/iu, '');
  const part = reportBack.exec(phrase)?.[1];
  // A standalone question asking whether something worked is a yes/no question.
  const confirmsStatus = statusConfirmation.test(phrase) || statusConfirmation.test(tail);
  const asksForStatus = last.endsWith('?') && (confirmsStatus || indirectStatusQuestion.test(phrase) || indirectStatusQuestion.test(tail));
  if (!asksForStatus && ((part && completion.test(part)) || resultReport.test(phrase))) {
    const failure = russian ? 'Не получилось' : "Couldn't do it";
    return { options: [russian ? 'Готово' : 'Done', failure], failure };
  }
  if (englishValue.test(phrase) || englishValue.test(tail) || russianValue.test(phrase) || russianValue.test(tail)) return { options: [] };
  if (!last.endsWith('?')) return { options: [] };
  if (optionSeparator.test(phrase)) return { options: alternatives(phrase) };
  if (openEnglish.test(phrase) || openRussian.test(phrase)) return { options: [] };
  const yesNo = russian ? (yesNoRussian.test(phrase) || yesNoRussian.test(tail)) : (confirmsStatus || yesNoEnglish.test(phrase) || yesNoEnglish.test(tail));
  if (!yesNo) return { options: [] };
  return { options: russian ? ['Да', 'Нет'] : ['Yes', 'No'] };
}
