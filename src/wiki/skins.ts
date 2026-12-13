/**
 * Choosing the skin for a request (MediaWiki's SkinFactory and $wgDefaultSkin / useskin).
 */
import { config, type SkinName } from './config';

export const SKIN_LABELS: Record<SkinName, string> = {
  vector: 'Vector (classic wiki)',
  docs: 'Docs (page tree and contents sidebar)',
};

export function isSkin(name: unknown): name is SkinName {
  return typeof name === 'string' && (config.skins as string[]).includes(name);
}

/**
 * ?useskin=… for this request, then the user's preference, then the site default. Unknown or
 * disabled names fall through to the next choice.
 */
export function chooseSkin(useskin: string | null, preference: string | undefined): SkinName {
  const requested = useskin?.toLowerCase();
  if (isSkin(requested)) return requested;
  if (isSkin(preference)) return preference;
  return config.defaultSkin;
}
