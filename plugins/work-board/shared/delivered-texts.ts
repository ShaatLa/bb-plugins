/** Text blocks of a request, including grouped inputs. Excludes params and mention metadata. */
export function deliveredTexts(data: unknown): string[] {
  const record = (data ?? {}) as { input?: unknown; inputGroups?: unknown };
  const blocks = [...(Array.isArray(record.input) ? record.input : []), ...(Array.isArray(record.inputGroups) ? record.inputGroups.flatMap((group) => (Array.isArray(group) ? group : [])) : [])];
  return blocks.flatMap((block) => (block && typeof block === "object" && (block as { type?: unknown }).type === "text" && typeof (block as { text?: unknown }).text === "string" ? [(block as { text: string }).text] : []));
}
