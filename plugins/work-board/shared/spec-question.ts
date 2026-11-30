type SpecState = { options: readonly { id: string; label: string }[]; selectedOptionIds: readonly string[]; answerText: string | null };

/** Confirmed means the answer selects the question's first option, read by position and never by its label (a remark may come with it). */
export const specConfirmed = (question: SpecState): boolean => question.options.length > 0 && question.selectedOptionIds.includes(question.options[0]!.id);

/** What the owner answered, for the refusal text: the labels of the selected options, or "remark only". */
export const specAnswerLabels = (question: SpecState): string => {
  const labels = question.options.filter((option) => question.selectedOptionIds.includes(option.id)).map((option) => option.label);
  return labels.length ? labels.join(", ") : "remark only";
};
