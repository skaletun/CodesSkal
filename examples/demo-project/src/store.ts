import fs from 'node:fs';

export interface Note {
  id: number;
  title: string;
  body: string;
  createdAt: string;
}

export function loadNotes(file: string): Note[] {
  if (!fs.existsSync(file)) return [];
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Note[];
}

export function saveNotes(file: string, notes: Note[]): void {
  fs.writeFileSync(file, `${JSON.stringify(notes, null, 2)}\n`, 'utf8');
}

export function nextId(notes: Note[]): number {
  return notes.reduce((max, note) => Math.max(max, note.id), 0) + 1;
}
