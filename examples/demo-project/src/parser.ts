export interface ParsedArgs {
  command: 'list' | 'add' | 'search' | 'help';
  value: string;
}

/** Parse a minimal command line: notes <list|add|search> [value]. */
export function parseArgs(argv: string[]): ParsedArgs {
  const command = argv[0] ?? 'help';
  if (command === 'list' || command === 'help') return { command, value: '' };
  if (command === 'add' || command === 'search') {
    const value = argv.slice(1).join(' ').trim();
    if (!value) throw new Error(`Command "${command}" requires a value.`);
    return { command, value };
  }
  throw new Error(`Unknown command: ${command}`);
}
