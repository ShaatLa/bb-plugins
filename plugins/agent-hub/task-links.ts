import { createContext, useContext } from 'react';
import { experimental_useRpcQuery as useQuery } from '@get-bb/plugin-sdk/app';
import { rpcContract } from './contract';

/** Match only task keys from connected Work Board projects; keep model/version lookalikes as text. */
export function taskKeyRegex(prefixes: string[]) {
  return prefixes.length ? new RegExp(`(?<![\\w-])((?:${prefixes.map(p => p.replace(/[^A-Za-z0-9]/g, '')).join('|')})-\\d+)(?![\\w-])`) : null;
}

// A chat shares one workBoardProjects query: a query of its own in every card and mention re-renders each on every fetch.
export const useWorkBoardQuery = () => useQuery({ contract: rpcContract, method: 'workBoardProjects', input: {} }).data;
// The context is undefined only outside a chat; null means the chat's query has no data yet.
export const WorkBoardContext = createContext<ReturnType<typeof useWorkBoardQuery> | null | undefined>(undefined);
export const useWorkBoard = () => { const shared = useContext(WorkBoardContext), own = shared === undefined ? useWorkBoardQuery() : undefined; return shared === undefined ? own : shared ?? undefined; };

const FENCE = /^\s*(`{3,}|~{3,})/, LIST = /^\s*(?:[-*+]|\d+[.)])\s/;
// Code spans, links, reference definitions, autolinks and HTML tags, URLs: keys inside them stay as written.
const KEEP = /(?<!`)(`+)(?!`)(?:(?!\n\s*\n)[\s\S])*?(?<!`)\1(?!`)|!?\[(?:[^[\]\n]|\[[^[\]\n]*\])*\](?:\([^)\n]*\)|\[[^\]\n]*\])|^ {0,3}\[[^\]\n]+\]:.*$|<[A-Za-z/!][^>\n]*>|\b[a-z][\w+.-]*:\/\/[^\s<>]*|\bwww\.[^\s<>]*/gim;

/** An agent's Markdown with the bare task keys of connected Work Board projects as task links; code, links and URLs stay as written. */
export function linkTaskKeys(markdown: string, prefixes: string[]) {
  const key = taskKeyRegex(prefixes);
  if (!key) return markdown;
  const all = new RegExp(key.source, 'g');
  // A key inside a path (…/task/EXA-1/plan) stays text.
  const gap = (text: string) => text.replace(all, (k: string, _: string, at: number) => text[at - 1] === '/' || text[at + k.length] === '/' ? k : `[${k}](/plugins/work-board/work-board/task/${k})`);
  const prose = (text: string) => {
    let out = '', at = 0;
    for (const keep of text.matchAll(KEEP)) { out += gap(text.slice(at, keep.index)) + keep[0]; at = keep.index + keep[0].length; }
    return out + gap(text.slice(at));
  };
  const out: string[] = [];
  let run: string[] = [], fence: RegExp | null = null, code = false, list = false, blank = true;
  const flush = () => { if (run.length) out.push(prose(run.join('\n'))); run = []; };
  for (const line of markdown.split('\n')) {
    const open: RegExpExecArray | null | false = !fence && FENCE.exec(line);
    // Fenced code, and indented code: after a blank line outside a list, it runs while the lines stay indented.
    if (fence || open || /^(?: {4}|\t)/.test(line) && (code || blank && !list)) {
      flush(); out.push(line);
      if (open) fence = new RegExp(`^\\s*${open[1]![0]}{${open[1]!.length},}\\s*$`);
      else if (fence?.test(line)) fence = null;
      else if (!fence) code = true;
    } else {
      run.push(line); code = false;
      if (line.trim()) list = LIST.test(line) || list && /^\s/.test(line);
    }
    blank = !line.trim();
  }
  flush();
  return out.join('\n');
}
