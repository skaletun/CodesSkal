export function truncateText(text: string, max: number, suffix = '…'): string {
  if (!text) return '';
  if (text.length <= max) return text;
  return text.slice(0, Math.max(0, max - suffix.length)) + suffix;
}
