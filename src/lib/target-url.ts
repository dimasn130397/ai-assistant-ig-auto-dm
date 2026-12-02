export const DEFAULT_TARGET_URL = 'https://www.englishaidol.com/go/dimas-70a3dc1a';

/**
 * Mengecek apakah URL mengarah ke domain Instagram (profil/postingan),
 * agar tombol "Open Link" di DM tidak pernah salah mengarah ke profil IG.
 */
export function isInstagramHostname(hostname: string): boolean {
  const normalized = hostname.toLowerCase();
  return (
    normalized === 'instagram.com' ||
    normalized.endsWith('.instagram.com') ||
    normalized === 'instagr.am' ||
    normalized.endsWith('.instagr.am')
  );
}

/**
 * Memvalidasi bahwa nilai adalah URL HTTP(S) eksternal yang valid dan bukan domain Instagram.
 */
export function isValidExternalTargetUrl(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }

  const trimmed = value.trim();
  if (!trimmed) {
    return false;
  }

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }

    return !isInstagramHostname(parsed.hostname);
  } catch {
    return false;
  }
}

/**
 * Mengambil URL tujuan dari record automasi Supabase, dengan fallback ke DEFAULT_TARGET_URL
 * apabila kolom URL kosong, tidak valid, atau masih berisi URL profil Instagram.
 */
export function resolveAutomationTargetUrl(
  automation: Record<string, unknown>
): string {
  const candidates = [
    automation.target_url,
    automation.url,
    automation.link_url,
    automation.redirect_url,
  ];

  for (const candidate of candidates) {
    if (isValidExternalTargetUrl(candidate)) {
      return candidate.trim();
    }
  }

  return DEFAULT_TARGET_URL;
}
