import installerScriptRaw from "./installer-script.sh" with { type: "text" };

/**
 * The remote installer script, inlined into the bundle at build time and
 * uploaded to the target server over SSH by remoteInstall(). Using a build-
 * time import (instead of reading the file from disk at runtime) keeps the
 * script available inside a Bun --compile single-file executable.
 */
// Defensive: a Windows checkout may carry CRLF line endings; sh on the remote
// chokes on them (`set: Illegal option -\r`). Normalize to LF no matter what.
export const INSTALL_SCRIPT: string = installerScriptRaw.replace(/\r\n/g, "\n");
