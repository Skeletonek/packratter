export function formatBytes(n: number): string {
  if (n === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log10(n) / 3);
  const value = n / Math.pow(1000, i);
  return `${value.toFixed(1)} ${units[i]}`;
}

// API rows carry epoch milliseconds.
export function formatDate(ts: number): string {
  return new Date(ts).toLocaleString(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  });
}

/** Warning/danger badge for a signing key's expiry, from its status. */
export function keyExpiryBadge(
  status: string,
  expiresAt: number | null,
): { cls: string; text: string } | null {
  if (status === 'expired') return { cls: 'text-bg-danger', text: 'expired' };
  if (status === 'expiring')
    return { cls: 'text-bg-warning', text: `expires ${formatDate(expiresAt)}` };
  return null;
}
