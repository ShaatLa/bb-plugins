import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ExportCard, ExportManifest } from './types.d.ts';

const dir = dirname(fileURLToPath(import.meta.url));
const manifest: ExportManifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const cards: ExportCard[] = readFileSync(join(dir, 'cards.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
const selected = cards.filter(card => card.reviews.filter(review => review.kind === 'code').length === 3);
console.log(JSON.stringify({ coverage: manifest.coverage, cards: selected.map(card => ({ key: card.key, cost: card.economics?.directCost ?? null, gaps: card.gaps })) }));
