/** `2026-11-29 02:00 (UTC)`. */
export const formatStartTime = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} (UTC)`;

/** Splits builder arguments like a shell would, without expanding anything: quotes group, a backslash escapes the next character. */
export function splitArgs(text: string): string[] {
  const args: string[] = [];
  let current = "", quote: string | null = null, started = false;
  for (let index = 0; index < text.length; index++) {
    const char = text[index]!;
    if (quote) {
      if (char === quote) quote = null;
      else if (char === "\\" && quote === '"' && index + 1 < text.length) current += text[++index]!;
      else current += char;
    } else if (char === '"' || char === "'") { quote = char; started = true; }
    else if (char === "\\" && index + 1 < text.length) { current += text[++index]!; started = true; }
    else if (/\s/.test(char)) { if (started || current) args.push(current); current = ""; started = false; }
    else { current += char; started = true; }
  }
  if (quote) throw new Error("Unclosed quote in the launch arguments");
  if (started || current) args.push(current);
  return args;
}

/** The reverse of `splitArgs`: an argument that is empty or holds anything but plain characters is single-quoted (a quote becomes `'\\''`). */
export function joinArgs(args: readonly string[]): string {
  return args.map((arg) => (/^[\w\-./:=@%+,{}]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\\''")}'`)).join(" ");
}

/** An error text ready to sit before a sentence's own period: trailing periods and spaces dropped. */
export const withoutFinalPeriod = (text: string) => text.replace(/[.\s]+$/, "");
