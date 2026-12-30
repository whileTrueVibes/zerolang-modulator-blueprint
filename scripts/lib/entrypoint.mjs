import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/**
 * Return true when the current process was invoked directly on the file
 * identified by `importMetaUrl`, resolving file and directory symlinks.
 */
export function isEntrypoint(importMetaUrl) {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(importMetaUrl));
  } catch {
    return false;
  }
}
