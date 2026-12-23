import path from 'node:path';
import { parseArgs } from './parser.ts';
import { loadNotes, nextId, saveNotes } from './store.ts';

const file = path.resolve('notes.json');
const args = parseArgs(process.argv.slice(2));
const notes = loadNotes(file);

if (args.command === 'help') {
  console.log('Usage: notes <list|add|search> [value]');
} else if (args.command === 'list') {
  for (const note of notes) console.log(`#${note.id} ${note.title}`);
} else if (args.command === 'add') {
  const [title, ...rest] = args.value.split(':');
  notes.push({ id: nextId(notes), title: title.trim(), body: rest.join(':').trim(), createdAt: new Date().toISOString() });
  saveNotes(file, notes);
  console.log(`Added note #${notes.at(-1)?.id}`);
} else {
  const needle = args.value.toLowerCase();
  for (const note of notes.filter((n) => `${n.title} ${n.body}`.toLowerCase().includes(needle))) console.log(`#${note.id} ${note.title}`);
}
